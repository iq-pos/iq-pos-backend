/**
 * Product Inventory, including Bulk Add.
 *
 * Two ways in, one definition of a product. The single Add Product dialog and
 * every row of the bulk grid render from Portal.ProductForm.FIELDS, validate
 * with Portal.ProductForm.validate and post Portal.ProductForm.toPayload — so
 * a rule lives in one place and cannot hold for one path and not the other.
 *
 * Bulk is the only genuinely new capability here. It is deliberately not a new
 * creation endpoint: every row goes through the same POST /api/products the
 * single form uses, one request per product, so bulk and single cannot drift
 * in what they actually write. That costs requests and buys the guarantee.
 *
 * Pagination: 20 products per page, server-side. Search is debounced and
 * also server-side. The combo picker uses a search bar that calls the API
 * with debouncing — no full product load.
 */

(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;
  var Form = Portal.ProductForm;

  if (!Portal.initPage('products')) return;

  // ── Pagination state ──────────────────────────────────
  var productsState = {
    page: 1,
    limit: 20,
    search: '',
    category_id: '',
    total: 0,
    totalPages: 1,
  };

  var products = [];   // current page of products
  var categories = [];
  var productTaxAllowed = false;
  var productTaxLocationEnabled = false;
  var availableTaxes = [];
  var availableTaxGroups = [];

  var host = document.getElementById('table-host');
  var paginationHost = document.getElementById('pagination-host');

  // ══════════════════════════════════════════════════════
  //  SHARED FIELD RENDERING
  // ══════════════════════════════════════════════════════

  function categoryOptions(selected) {
    return '<option value="">No category</option>' + categories.map(function (c) {
      var isSel = String(selected) === String(c.id) ? ' selected' : '';
      return '<option value="' + c.id + '"' + isSel + '>' + escapeHtml(c.name) + '</option>';
    }).join('');
  }

  function selectOptions(options, selected) {
    return options.map(function (o) {
      return '<option value="' + o.value + '"' +
        (o.value === selected ? ' selected' : '') + '>' + escapeHtml(o.label) + '</option>';
    }).join('');
  }

  function fieldControl(field, draft, compact) {
    return Form.fieldControl(field, draft, compact);
  }

  function injectCategoryOptions(container, draft) {
    var selects = container.querySelectorAll('select[data-field="category_id"]');
    for (var i = 0; i < selects.length; i++) {
      selects[i].innerHTML = categoryOptions(draft.category_id);
    }
  }

  function fieldBlock(field, draft) {
    var isStock = field.key === 'stock';
    var isTracked = draft.track_stock === 'true' || draft.track_stock === true;
    var labelHtml = escapeHtml(field.label);
    if (isStock && isTracked) {
      labelHtml += ' <span style="color:var(--red,#ef4444);">*</span>';
    } else if (field.required) {
      labelHtml += ' *';
    }

    var hintHtml = '';
    if (isStock) {
      hintHtml = '<span class="hint stock-hint">' +
        (isTracked ? 'Deducted automatically on every sale.' : 'Disabled — product has unlimited stock.') +
        '</span>';
    } else if (field.key === 'track_stock') {
      hintHtml = '<span class="hint">Toggle between unlimited and quantity tracking.</span>';
    } else if (field.key === 'label_printer_enabled') {
      hintHtml = '<span class="hint">Default OFF (0). Enable (1) to print product sticker labels when a USB Label Printer is active.</span>';
    }

    return (
      '<div class="field">' +
        '<label>' + labelHtml + '</label>' +
        fieldControl(field, draft, false) +
        hintHtml +
      '</div>'
    );
  }

  function updateStockFieldState(container, isTracked) {
    var stockInput = container.querySelector('input[data-field="stock"]');
    if (!stockInput) return;
    var stockField = stockInput.closest('.field');
    var stockLabel = stockField ? stockField.querySelector('label') : null;
    var hint = stockField ? stockField.querySelector('.stock-hint') : null;

    if (isTracked) {
      stockInput.disabled = false;
      stockInput.style.background = '';
      stockInput.style.cursor = '';
      stockInput.placeholder = '0';
      if (stockLabel) stockLabel.innerHTML = 'Stock Quantity <span style="color:var(--red,#ef4444);">*</span>';
      if (hint) {
        hint.textContent = 'Deducted automatically on every sale.';
      }
    } else {
      stockInput.disabled = true;
      stockInput.style.background = 'var(--bg-card, #f3f4f6)';
      stockInput.style.cursor = 'not-allowed';
      stockInput.placeholder = '∞ Unlimited';
      stockInput.value = '';
      if (stockLabel) stockLabel.textContent = 'Stock Quantity';
      if (hint) {
        hint.textContent = 'Disabled — product has unlimited stock.';
      }
    }
  }

  function servingScheduleHtml(draft, compact) {
    var selectedDays = Form.normalizeDaysList(draft.serving_days);
    var daysHtml = Form.WEEKDAYS.map(function (day) {
      var checked = selectedDays.indexOf(day) >= 0;
      return (
        '<label class="weekday-chip' + (checked ? ' checked' : '') + '">' +
          '<input type="checkbox" data-schedule-day="' + day + '"' + (checked ? ' checked' : '') + ' />' +
          '<span>' + day + '</span>' +
        '</label>'
      );
    }).join('');

    return (
      '<div class="schedule-panel' + (compact ? ' compact' : '') + '">' +
        '<div class="schedule-head">' +
          '<div>' +
            '<div class="schedule-title">Serving Schedule (Optional)</div>' +
            (!compact ? '<div class="schedule-sub">Restrict Dine-In &amp; Quick Sale visibility by date, time, weekday, and display sequence.</div>' : '') +
          '</div>' +
          '<button type="button" class="btn-link danger" data-act="clear-schedule">Remove</button>' +
        '</div>' +
        '<div class="schedule-grid">' +
          '<div class="field"><label>Start Date</label><input type="date" data-field="serving_start_date" value="' + escapeHtml(draft.serving_start_date || '') + '" /></div>' +
          '<div class="field"><label>End Date</label><input type="date" data-field="serving_end_date" value="' + escapeHtml(draft.serving_end_date || '') + '" /></div>' +
          '<div class="field"><label>Start Time</label><input type="time" data-field="serving_start_time" value="' + escapeHtml(draft.serving_start_time || '') + '" /></div>' +
          '<div class="field"><label>End Time</label><input type="time" data-field="serving_end_time" value="' + escapeHtml(draft.serving_end_time || '') + '" /></div>' +
          '<div class="field"><label>Sequence</label><input type="number" min="0" step="1" placeholder="e.g. 1" data-field="serving_sequence" value="' + escapeHtml(draft.serving_sequence === null || draft.serving_sequence === undefined ? '' : draft.serving_sequence) + '" /></div>' +
        '</div>' +
        '<div class="field" style="margin-bottom:0;">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">' +
            '<label style="margin:0;">Serving Days</label>' +
            '<span class="schedule-day-actions">' +
              '<button type="button" class="btn-link" data-act="days-all">All Days</button>' +
              '<button type="button" class="btn-link" data-act="days-weekdays">Weekdays</button>' +
            '</span>' +
          '</div>' +
          '<div class="weekday-chips">' + daysHtml + '</div>' +
        '</div>' +
      '</div>'
    );
  }

  function clearScheduleOn(target) {
    target.serving_start_date = '';
    target.serving_end_date = '';
    target.serving_start_time = '';
    target.serving_end_time = '';
    target.serving_days = '';
    target.serving_sequence = '';
  }

  function applyScheduleDayToggle(container, target) {
    var checks = container.querySelectorAll('input[data-schedule-day]');
    var picked = [];
    for (var i = 0; i < checks.length; i++) {
      var chip = checks[i].closest('.weekday-chip');
      if (checks[i].checked) {
        picked.push(checks[i].getAttribute('data-schedule-day'));
        if (chip) chip.classList.add('checked');
      } else if (chip) {
        chip.classList.remove('checked');
      }
    }
    target.serving_days = Form.normalizeDaysList(picked).join(',');
  }

  function formatPctTrim(val) {
    var n = Number(val);
    if (!isFinite(n)) return '0';
    return String(parseFloat(n.toFixed(4)));
  }

  function findTaxById(id) {
    var numId = Number(id);
    if (!(numId > 0)) return null;
    for (var i = 0; i < availableTaxes.length; i++) {
      if (Number(availableTaxes[i].id) === numId) return availableTaxes[i];
    }
    return null;
  }

  function findTaxGroupById(id) {
    var numId = Number(id);
    if (!(numId > 0)) return null;
    for (var i = 0; i < availableTaxGroups.length; i++) {
      if (Number(availableTaxGroups[i].id) === numId) return availableTaxGroups[i];
    }
    return null;
  }

  function loadProductTaxMeta(locationId) {
    var opts = locationId ? { locationId: locationId } : undefined;
    return Api.get('/api/taxes', opts)
      .then(function (res) {
        if (!res) return;
        productTaxAllowed = Boolean(res.product_based_tax_allowed);
        productTaxLocationEnabled = Boolean(res.product_based_tax_enabled);
        availableTaxes = Array.isArray(res.taxes) ? res.taxes : [];
        availableTaxGroups = Array.isArray(res.tax_groups) ? res.tax_groups : [];
      })
      .catch(function () {});
  }

  function productTaxBadgeHtml(p) {
    var enabled =
      p.product_tax_enabled === true ||
      p.product_tax_enabled === 1 ||
      p.product_tax_enabled === '1' ||
      p.product_tax_enabled === 'true';
    if (!enabled) return '';
    var pct = p.product_tax_percentage !== null && p.product_tax_percentage !== undefined
      ? Number(p.product_tax_percentage)
      : 0;
    var pctStr = isFinite(pct) ? formatPctTrim(pct) + '%' : '0%';
    var label = '';
    if (p.product_tax_type === 'tax' && p.product_tax_id) {
      var tx = findTaxById(p.product_tax_id);
      label = (p.product_tax_name || (tx ? tx.name : 'Tax')) + ' (' + pctStr + ')';
    } else if (p.product_tax_type === 'tax_group' && p.product_tax_group_id) {
      var grp = findTaxGroupById(p.product_tax_group_id);
      label = (p.product_tax_name || (grp ? grp.name : 'Tax Group')) + ' (' + pctStr + ')';
    } else if (isFinite(pct) && pct === 0) {
      label = (p.product_tax_name ? p.product_tax_name + ' ' : '') + '(0% Exempt)';
    } else {
      label = (p.product_tax_name ? p.product_tax_name + ' ' : '') + '(' + pctStr + ')';
    }
    var mutedStyle = productTaxLocationEnabled
      ? 'background:#ecfeff;color:#0e7490;border:1px solid #a5f3fc;'
      : 'background:#f3f4f6;color:#6b7280;border:1px solid #e5e7eb;';
    var titleAttr = productTaxLocationEnabled
      ? 'Product-Based Tax Active'
      : 'Product-Based Tax configured (Enable toggle in Business Settings to apply)';
    return ' <span class="badge" style="' + mutedStyle + '" title="' + escapeHtml(titleAttr) + '">Tax: ' + escapeHtml(label) + '</span>';
  }

  function taxOptionHtml(selectedId) {
    var html = '<option value="">Select Tax Rate…</option>';
    availableTaxes.forEach(function (t) {
      var isActive = t.status !== 'Inactive';
      var isSelected = String(selectedId || '') === String(t.id);
      if (!isActive && !isSelected) return;
      html += '<option value="' + t.id + '"' + (isSelected ? ' selected' : '') + '>' +
        escapeHtml((t.name || 'Tax') + ' (' + formatPctTrim(t.percentage) + '%)') +
        (!isActive ? ' [Inactive]' : '') +
      '</option>';
    });
    return html;
  }

  function taxGroupOptionHtml(selectedId) {
    var html = '<option value="">Select Tax Group…</option>';
    availableTaxGroups.forEach(function (g) {
      var isActive = g.status !== 'Inactive';
      var isSelected = String(selectedId || '') === String(g.id);
      if (!isActive && !isSelected) return;
      var pct = g.total_percentage != null ? g.total_percentage : g.percentage;
      html += '<option value="' + g.id + '"' + (isSelected ? ' selected' : '') + '>' +
        escapeHtml((g.name || 'Tax Group') + ' (' + formatPctTrim(pct) + '%)') +
        (!isActive ? ' [Inactive]' : '') +
      '</option>';
    });
    return html;
  }

  function productTaxSectionHtml(targetDraft, compact) {
    if (!productTaxAllowed) return '';
    var enabled =
      targetDraft.product_tax_enabled === true ||
      targetDraft.product_tax_enabled === 'true' ||
      targetDraft.product_tax_enabled === 1 ||
      targetDraft.product_tax_enabled === '1';
    var taxType = targetDraft.product_tax_type || 'custom';
    if (taxType !== 'tax' && taxType !== 'tax_group') taxType = 'custom';

    var bodyHtml = '';
    if (enabled) {
      var detailHtml = '';
      if (taxType === 'tax') {
        detailHtml =
          '<div class="field"><label>Select Existing Tax *</label>' +
            '<select data-field="product_tax_id">' + taxOptionHtml(targetDraft.product_tax_id) + '</select>' +
          '</div>';
      } else if (taxType === 'tax_group') {
        detailHtml =
          '<div class="field"><label>Select Existing Tax Group *</label>' +
            '<select data-field="product_tax_group_id">' + taxGroupOptionHtml(targetDraft.product_tax_group_id) + '</select>' +
          '</div>';
      } else {
        detailHtml =
          '<div class="field"><label>Custom Tax Name (Optional)</label>' +
            '<input type="text" maxlength="100" data-field="product_tax_name" placeholder="e.g. Beverage GST or Exempt" value="' +
              escapeHtml(targetDraft.product_tax_name || '') + '" />' +
          '</div>' +
          '<div class="field"><label>Tax Percentage (0–100) *</label>' +
            '<input type="number" step="0.01" min="0" max="100" data-field="product_tax_percentage" placeholder="0 = Exempt" value="' +
              escapeHtml(targetDraft.product_tax_percentage === null || targetDraft.product_tax_percentage === undefined ? '' : targetDraft.product_tax_percentage) + '" />' +
          '</div>';
      }

      bodyHtml =
        '<div class="schedule-grid" style="margin-top:8px;">' +
          '<div class="field"><label>Tax Configuration Type</label>' +
            '<select data-field="product_tax_type">' +
              '<option value="custom"' + (taxType === 'custom' ? ' selected' : '') + '>Custom Percentage</option>' +
              '<option value="tax"' + (taxType === 'tax' ? ' selected' : '') + '>Existing Individual Tax</option>' +
              '<option value="tax_group"' + (taxType === 'tax_group' ? ' selected' : '') + '>Existing Tax Group</option>' +
            '</select>' +
          '</div>' +
          detailHtml +
        '</div>';
    }

    var statusNote = !productTaxLocationEnabled
      ? '<div style="font-size:11.5px;color:#b45309;margin-top:4px;">Location Product-Based Tax switch is currently OFF in Business Settings (global Tax Group / Overall Tax applies until enabled).</div>'
      : '';

    return (
      '<div class="schedule-panel' + (compact ? ' compact' : '') + '" data-role="product-tax-panel">' +
        '<div class="schedule-head">' +
          '<div>' +
            '<div class="schedule-title">Product-Based Tax (Optional)</div>' +
            (!compact ? '<div class="schedule-sub">Overrides global Tax Group / Overall Tax only for this product when enabled. Disabled uses global tax.</div>' : '') +
            statusNote +
          '</div>' +
          '<select data-field="product_tax_enabled" style="width:auto;min-width:140px;">' +
            '<option value="false"' + (!enabled ? ' selected' : '') + '>Disabled</option>' +
            '<option value="true"' + (enabled ? ' selected' : '') + '>Enabled</option>' +
          '</select>' +
        '</div>' +
        bodyHtml +
      '</div>'
    );
  }

  function handleProductTaxChange(target, targetDraft, scopeContainer, compact) {
    var key = target.getAttribute('data-field');
    if (!key || key.indexOf('product_tax_') !== 0) return false;
    if (key === 'product_tax_enabled') {
      targetDraft.product_tax_enabled = target.value === 'true' ? 'true' : 'false';
      if (targetDraft.product_tax_enabled === 'true' && !targetDraft.product_tax_type) {
        targetDraft.product_tax_type = 'custom';
      }
    } else if (key === 'product_tax_type') {
      targetDraft.product_tax_type = target.value;
      targetDraft.product_tax_id = '';
      targetDraft.product_tax_group_id = '';
    } else if (key === 'product_tax_id') {
      targetDraft.product_tax_id = target.value;
      var tx = findTaxById(target.value);
      if (tx) {
        targetDraft.product_tax_name = tx.name || '';
        targetDraft.product_tax_percentage = tx.percentage != null ? String(tx.percentage) : '';
      }
      return true;
    } else if (key === 'product_tax_group_id') {
      targetDraft.product_tax_group_id = target.value;
      var grp = findTaxGroupById(target.value);
      if (grp) {
        targetDraft.product_tax_name = grp.name || '';
        var gp = grp.total_percentage != null ? grp.total_percentage : grp.percentage;
        targetDraft.product_tax_percentage = gp != null ? String(gp) : '';
      }
      return true;
    } else {
      return false;
    }

    var panel = scopeContainer ? scopeContainer.querySelector('[data-role="product-tax-panel"]') : null;
    if (panel) {
      panel.outerHTML = productTaxSectionHtml(targetDraft, compact);
    }
    return true;
  }

  function renderFields(container, draft) {
    var html = '';
    for (var i = 0; i < Form.FIELDS.length; i += 2) {
      var a = Form.FIELDS[i];
      var b = Form.FIELDS[i + 1];
      html += '<div class="field-row">' + fieldBlock(a, draft) +
        (b ? fieldBlock(b, draft) : '') + '</div>';
    }
    html += productTaxSectionHtml(draft, false);
    html += servingScheduleHtml(draft, false);
    container.innerHTML = html;
    injectCategoryOptions(container, draft);
    updateStockFieldState(container, draft.track_stock === 'true' || draft.track_stock === true);
  }

  function applyChange(target, into) {
    var key = target.getAttribute('data-field');
    if (!key) return;
    into[key] = target.value;
  }

  // ── Type-specific extras ──────────────────────────────

  // ── Combo Picker: server-side search ─────────────────
  // State: selected items stored as { id, name, price, category_name }
  // so chips can be rendered without a second lookup.

  var comboSearchTimer = null;
  var comboSearchResults = [];    // last API result

  function comboPickerHtml(draft) {
    var selectedItems = draft._combo_items || [];   // [{id,name,price,category_name}]
    var selectedIds = selectedItems.map(function (i) { return i.id; });

    var chipsHtml;
    if (selectedItems.length === 0) {
      chipsHtml = '<span class="combo-chips-empty">No items selected yet.</span>';
    } else {
      chipsHtml = selectedItems.map(function (item) {
        return (
          '<span class="combo-chip">' +
            '<span class="combo-chip-name">' + escapeHtml(item.name) + '</span>' +
            '<button type="button" class="combo-chip-remove" data-combo-remove="' + item.id + '" title="Remove">×</button>' +
          '</span>'
        );
      }).join('');
    }

    var resultsHtml = '<div class="combo-search-state">Type to search for products to add.</div>';

    return (
      '<div class="extras-block combo-picker-v2">' +
        '<label>Combo items *</label>' +
        '<span class="hint">Search and select the products inside this bundle. At least one is required.</span>' +
        '<div class="combo-selected-chips" id="combo-chips">' + chipsHtml + '</div>' +
        '<div class="combo-search-wrap">' +
          '<input type="text" class="combo-search-input" id="combo-search-input" placeholder="Search non-combo products to add…" autocomplete="off" />' +
        '</div>' +
        '<div class="combo-search-results" id="combo-search-results">' + resultsHtml + '</div>' +
      '</div>'
    );
  }

  function renderTypeExtras(container, draft) {
    if (draft.product_type === 'combo') {
      container.innerHTML = comboPickerHtml(draft);
      wireComboSearch(container, draft);
    } else {
      container.innerHTML = '';
    }
  }

  /** Wire the combo picker search input inside `container` to the given draft. */
  function wireComboSearch(container, draft) {
    var searchInput = container.querySelector('#combo-search-input');
    var resultsEl = container.querySelector('#combo-search-results');
    var chipsEl = container.querySelector('#combo-chips');

    if (!searchInput) return;

    // Chip remove — delegated on the chips container
    if (chipsEl) {
      chipsEl.addEventListener('click', function (event) {
        var removeId = event.target.getAttribute('data-combo-remove');
        if (removeId === null) return;
        var id = parseInt(removeId, 10);
        draft.combo_item_ids = (draft.combo_item_ids || []).filter(function (i) { return i !== id; });
        draft._combo_items = (draft._combo_items || []).filter(function (i) { return i.id !== id; });
        refreshComboChips(chipsEl, draft);
        refreshComboResults(resultsEl, draft, comboSearchResults);
      });
    }

    searchInput.addEventListener('input', function () {
      clearTimeout(comboSearchTimer);
      var query = searchInput.value.trim();
      if (!query) {
        resultsEl.innerHTML = '<div class="combo-search-state">Type to search for products to add.</div>';
        comboSearchResults = [];
        return;
      }
      resultsEl.innerHTML = '<div class="combo-search-state">Searching…</div>';
      comboSearchTimer = setTimeout(function () {
        Api.get('/api/products?page=1&limit=20&product_type_not=combo&search=' + encodeURIComponent(query))
          .then(function (payload) {
            comboSearchResults = payload.products || [];
            refreshComboResults(resultsEl, draft, comboSearchResults);
          })
          .catch(function (err) {
            resultsEl.innerHTML = '<div class="combo-search-state">Could not load results: ' + escapeHtml(err.message) + '</div>';
          });
      }, 250);
    });
  }

  function refreshComboChips(chipsEl, draft) {
    var selectedItems = draft._combo_items || [];
    if (selectedItems.length === 0) {
      chipsEl.innerHTML = '<span class="combo-chips-empty">No items selected yet.</span>';
      return;
    }
    chipsEl.innerHTML = selectedItems.map(function (item) {
      return (
        '<span class="combo-chip">' +
          '<span class="combo-chip-name">' + escapeHtml(item.name) + '</span>' +
          '<button type="button" class="combo-chip-remove" data-combo-remove="' + item.id + '" title="Remove">×</button>' +
        '</span>'
      );
    }).join('');
  }

  function refreshComboResults(resultsEl, draft, results) {
    if (results.length === 0) {
      resultsEl.innerHTML = '<div class="combo-search-state">No matching products found.</div>';
      return;
    }
    var selectedIds = (draft.combo_item_ids || []);
    resultsEl.innerHTML = results.map(function (p) {
      var isSelected = selectedIds.indexOf(p.id) >= 0;
      return (
        '<div class="combo-result-item' + (isSelected ? ' selected' : '') + '" data-combo-id="' + p.id + '">' +
          '<div class="combo-result-info">' +
            '<div class="combo-result-name">' + escapeHtml(p.name) + '</div>' +
            '<div class="combo-result-meta">' +
              (p.category_name ? escapeHtml(p.category_name) + ' · ' : '') +
              escapeHtml(p.product_type || 'normal') +
            '</div>' +
          '</div>' +
          '<div class="combo-result-price">' + Number(p.price || 0).toFixed(2) + '</div>' +
          '<button type="button" class="combo-result-action' + (isSelected ? ' added' : '') + '" ' +
            'data-combo-toggle="' + p.id + '" ' +
            'data-combo-name="' + escapeHtml(p.name) + '" ' +
            'data-combo-price="' + Number(p.price || 0).toFixed(2) + '" ' +
            'data-combo-cat="' + escapeHtml(p.category_name || '') + '"' +
            (isSelected ? ' disabled' : '') + '>' +
            (isSelected ? 'Added' : 'Add') +
          '</button>' +
        '</div>'
      );
    }).join('');

    // Wire add buttons
    resultsEl.querySelectorAll('[data-combo-toggle]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = parseInt(btn.getAttribute('data-combo-toggle'), 10);
        var name = btn.getAttribute('data-combo-name');
        var price = parseFloat(btn.getAttribute('data-combo-price')) || 0;
        var catName = btn.getAttribute('data-combo-cat');

        if ((draft.combo_item_ids || []).indexOf(id) >= 0) return;
        draft.combo_item_ids = draft.combo_item_ids || [];
        draft.combo_item_ids.push(id);
        draft._combo_items = draft._combo_items || [];
        draft._combo_items.push({ id: id, name: name, price: price, category_name: catName });

        // Update chips and result styles
        var chipsEl = document.querySelector('#combo-chips');
        if (chipsEl) refreshComboChips(chipsEl, draft);
        refreshComboResults(resultsEl, draft, comboSearchResults);
      });
    });
  }

  function typePickerHtml(selected) {
    return Form.PRODUCT_TYPES.map(function (t) {
      return (
        '<button type="button" class="type-option' + (t.value === selected ? ' on' : '') +
          '" data-type="' + t.value + '">' +
          '<span class="type-name">' + escapeHtml(t.label) + '</span>' +
          '<span class="type-hint">' + escapeHtml(t.hint) + '</span>' +
        '</button>'
      );
    }).join('');
  }

  // ══════════════════════════════════════════════════════
  //  LIST & PAGINATION
  // ══════════════════════════════════════════════════════

  function typeBadge(type) {
    var isCombo = type === 'combo';
    var cls = isCombo ? 'badge-primary' : 'badge-inactive';
    var label = isCombo ? 'Combo' : 'Product';
    return '<span class="badge ' + cls + '">' + label + '</span>';
  }

  function renderStats(stats) {
    if (stats) {
      document.getElementById('stat-total').textContent = stats.totalProducts || 0;
      document.getElementById('stat-normal').textContent =
        (stats.totalProducts || 0) - (stats.comboCount || 0);
      document.getElementById('stat-combo').textContent = stats.comboCount || 0;
    }
  }

  function categoryName(id) {
    var match = categories.filter(function (c) { return c.id === id; })[0];
    return match ? match.name : '—';
  }

  function renderTable() {
    if (productsState.total === 0 && !productsState.search) {
      host.innerHTML =
        '<div class="state"><h4>No products yet</h4>' +
        '<p>Add a product, or use Bulk Add to enter many at once.</p></div>';
      paginationHost.innerHTML = '';
      return;
    }

    if (products.length === 0) {
      host.innerHTML = '<div class="state"><h4>No matches</h4><p>Nothing matches that search.</p></div>';
      paginationHost.innerHTML = '';
      return;
    }

    host.innerHTML =
      '<div class="table-wrap"><table><thead><tr>' +
        '<th>Product</th><th>Type</th><th>Category</th><th>Price</th>' +
        '<th>Stock</th><th>Availability</th><th>Status</th><th class="actions-col">Actions</th>' +
      '</tr></thead><tbody>' +
      products.map(function (p) {
        var outOfStock = p.stock_status === 'OutOfStock';
        var isTracked = p.track_stock === true || p.track_stock === 1 || p.track_stock === '1' || p.track_stock === 'true';
        var stockBadge = '';
        if (isTracked) {
          var stockQty = p.stock !== null && p.stock !== undefined ? parseInt(p.stock, 10) : 0;
          if (stockQty <= 0 || outOfStock) {
            stockBadge = '<span class="badge badge-admin">0 in stock</span>';
          } else if (stockQty <= 5) {
            stockBadge = '<span class="badge badge-admin" style="background:#fef3c7;color:#b45309;border-color:#fde68a;">' + stockQty + ' left (low)</span>';
          } else {
            stockBadge = '<span class="badge badge-active">' + stockQty + ' in stock</span>';
          }
        } else {
          stockBadge = '<span class="badge badge-staff" style="background:#f3f4f6;color:#6b7280;border:1px solid #e5e7eb;">∞ Unlimited</span>';
        }
        var imgHtml = p.image_url
          ? '<img src="' + escapeHtml(Form.normalizeImageUrl(p.image_url)) + '" class="table-product-thumb" alt="" onerror="this.style.display=\'none\'" style="width:34px;height:34px;border-radius:6px;object-fit:cover;border:1px solid var(--border-soft);flex-shrink:0;" />'
          : '<div class="table-product-thumb-placeholder" style="width:34px;height:34px;border-radius:6px;background:var(--bg-card,#f3f4f6);display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--border-soft,#e5e7eb);flex-shrink:0;color:var(--text-light,#9ca3af);"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg></div>';
        var rowClass = p.product_type === 'combo' ? 'row-combo' : '';
        var rowStyle = p.product_type === 'combo'
          ? 'background:#fffbeb;border-left:4px solid #f59e0b;'
          : '';
        var isLabelOn = p.label_printer_enabled === true ||
          p.label_printer_enabled === 1 ||
          p.label_printer_enabled === '1' ||
          p.label_printer_enabled === 'true';
        var labelBadge = isLabelOn
          ? ' <span class="badge badge-primary" title="USB Label Printing Enabled">Label ON</span>'
          : '';
        var prodTaxBadge = productTaxBadgeHtml(p);
        var varCount = Array.isArray(p.variations) ? p.variations.length : 0;
        var varBadge = (p.has_variations || varCount > 0)
          ? ' <span class="badge var-badge-purple" style="margin-left:2px;">' + (varCount || 'Var') + ' Variations</span>'
          : '';
        return '<tr class="' + rowClass + '" style="' + rowStyle + '">' +
          '<td>' +
            '<div style="display:flex;align-items:center;gap:10px;">' +
              imgHtml +
              '<div>' +
                '<div class="cell-strong">' + escapeHtml(p.name) + '</div>' +
                (p.sku ? '<div class="cell-sub">' + escapeHtml(p.sku) + '</div>' : '') +
                ((p.locations || p.location_ids) ? '<div style="margin-top:4px;">' + Portal.renderLocationBadges(p, 2) + '</div>' : '') +
              '</div>' +
            '</div>' +
          '</td>' +
          '<td>' + typeBadge(p.product_type || 'normal') + varBadge + labelBadge + prodTaxBadge + '</td>' +
          '<td>' + escapeHtml(p.category_name || categoryName(p.category_id)) + '</td>' +
          '<td>' + Number(p.price || 0).toFixed(2) + '</td>' +
          '<td>' + stockBadge + '</td>' +
          '<td><span class="badge ' + (outOfStock ? 'badge-admin' : 'badge-active') + '">' +
            (outOfStock ? 'Out of Stock' : 'In Stock') + '</span></td>' +
          '<td><span class="badge ' + (p.status === 'Inactive' ? 'badge-inactive' : 'badge-active') +
            '"><span class="dot"></span>' + (p.status === 'Inactive' ? 'Inactive' : 'Active') +
            '</span></td>' +
          '<td class="actions-col"><div class="row-actions">' +
            '<button class="btn-link edit" data-act="edit" data-id="' + p.id + '">Edit</button>' +
            '<button class="btn-link danger" data-act="delete" data-id="' + p.id + '">Delete</button>' +
          '</div></td>' +
        '</tr>';
      }).join('') +
      '</tbody></table></div>';

    renderPagination();
  }

  /**
   * Renders pagination controls into paginationHost.
   * Shows: Prev | page numbers | Next, and "Showing X–Y of Z products".
   */
  function renderPagination() {
    var total = productsState.total;
    var page = productsState.page;
    var limit = productsState.limit;
    var totalPages = productsState.totalPages;

    if (totalPages <= 1) {
      paginationHost.innerHTML = '';
      return;
    }

    var from = (page - 1) * limit + 1;
    var to = Math.min(page * limit, total);

    var btns = '';
    // Previous button
    btns += '<button class="pagination-btn" data-page="' + (page - 1) + '"' +
      (page <= 1 ? ' disabled' : '') + '>&#8592; Prev</button>';

    // Page number buttons (smart window)
    var pages = pageWindow(page, totalPages);
    var prev = null;
    pages.forEach(function (p) {
      if (prev !== null && p - prev > 1) {
        btns += '<span class="pagination-ellipsis">…</span>';
      }
      btns += '<button class="pagination-btn' + (p === page ? ' active' : '') + '" data-page="' + p + '">' + p + '</button>';
      prev = p;
    });

    // Next button
    btns += '<button class="pagination-btn" data-page="' + (page + 1) + '"' +
      (page >= totalPages ? ' disabled' : '') + '>Next &#8594;</button>';

    paginationHost.innerHTML =
      '<div class="pagination-wrap">' +
        '<span class="pagination-info">Showing ' + from + '–' + to + ' of ' + total + ' products</span>' +
        '<div class="pagination-controls">' + btns + '</div>' +
      '</div>';

    paginationHost.querySelectorAll('[data-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        var p = parseInt(btn.getAttribute('data-page'), 10);
        if (p < 1 || p > totalPages) return;
        productsState.page = p;
        load();
      });
    });
  }

  /** Returns a compact set of page numbers around `current`. */
  function pageWindow(current, total) {
    var pages = [];
    var delta = 2;
    for (var p = 1; p <= total; p++) {
      if (p === 1 || p === total || (p >= current - delta && p <= current + delta)) {
        pages.push(p);
      }
    }
    return pages;
  }

  var searchDebounce = null;

  function syncCategoryFilterDropdown(allCats) {
    var selectEl = document.getElementById('category-filter');
    if (!selectEl) return;
    var currentVal = productsState.category_id || '';
    var optionsHtml = '<option value="">All Categories</option>' + (allCats || []).map(function (c) {
      var isSel = String(currentVal) === String(c.id) ? ' selected' : '';
      var countSuffix = c.product_count !== undefined ? ' (' + c.product_count + ')' : '';
      return '<option value="' + c.id + '"' + isSel + '>' + escapeHtml(c.name) + countSuffix + '</option>';
    }).join('');
    selectEl.innerHTML = optionsHtml;

    var badgeEl = document.getElementById('selected-category-badge');
    if (badgeEl) {
      if (currentVal) {
        var matched = (allCats || []).filter(function (c) { return String(c.id) === String(currentVal); })[0];
        badgeEl.textContent = matched ? matched.name : 'Category #' + currentVal;
        badgeEl.style.display = 'inline-block';
      } else {
        badgeEl.style.display = 'none';
      }
    }
  }

  function load() {
    host.innerHTML = '<div class="state"><div class="spinner"></div><p>Loading products…</p></div>';
    paginationHost.innerHTML = '';

    var catParam = productsState.category_id ? encodeURIComponent(productsState.category_id) : 'all';
    var url = '/api/category-products?category_id=' + catParam + '&page=' + productsState.page + '&limit=' + productsState.limit;
    if (productsState.search) url += '&search=' + encodeURIComponent(productsState.search);

    return Promise.all([Api.get(url), loadProductTaxMeta(null)])
      .then(function (pair) {
        var result = pair[0];
        categories = result.categories || [];
        products = result.products || [];
        var pagination = result.pagination || {};
        productsState.total = pagination.total || 0;
        productsState.totalPages = pagination.totalPages || 1;

        syncCategoryFilterDropdown(categories);
        if (document.getElementById('product-fields') && document.getElementById('product-modal')?.classList.contains('open')) {
          injectCategoryOptions(document.getElementById('product-fields'), draft);
        }

        // Update stats
        var apiStats = result.stats || {};
        document.getElementById('stat-total').textContent = apiStats.totalProducts || pagination.total || 0;
        document.getElementById('stat-normal').textContent = '…';
        document.getElementById('stat-combo').textContent = '…';

        // Fetch type counts separately (lightweight queries)
        Promise.all([
          Api.get('/api/products?page=1&limit=1&product_type=normal'),
          Api.get('/api/products?page=1&limit=1&product_type=combo'),
        ]).then(function (counts) {
          document.getElementById('stat-normal').textContent = counts[0].pagination ? counts[0].pagination.total : '—';
          document.getElementById('stat-combo').textContent = counts[1].pagination ? counts[1].pagination.total : '—';
        }).catch(function () {});

        renderTable();
      })
      .catch(function (error) {
        host.innerHTML = '<div class="state"><h4>Could not load products</h4><p>' +
          escapeHtml(error.message) + '</p></div>';
      });
  }

  // ══════════════════════════════════════════════════════
  //  SINGLE ADD / EDIT
  // ══════════════════════════════════════════════════════

  var draft = Form.emptyProduct('normal');
  var editingId = null;
  var editingProductLoc = null;
  var initialMasterJson = '';

  var modalAlert = document.getElementById('modal-alert');
  var fieldsHost = document.getElementById('product-fields');
  var extrasHost = document.getElementById('type-extras');
  var variationHost = document.getElementById('product-variation-section');
  var variationBuilderInstance = null;
  var typePicker = document.getElementById('type-picker');

  function masterFieldsSnapshot(payload) {
    payload = payload || {};
    var comboIds = Array.isArray(payload.combo_item_ids)
      ? payload.combo_item_ids.map(Number).filter(function (n) { return !isNaN(n); }).sort(function (a, b) { return a - b; })
      : [];
    var varSig = payload.has_variations
      ? (payload.variations || []).map(function (v) {
          return {
            id: v.id || null,
            k: v.variation_key || '',
            sku: v.sku || '',
            barcode: v.barcode || null,
            is_default: Boolean(v.is_default),
          };
        })
      : [];
    return JSON.stringify({
      name: payload.name || '',
      subtitle: payload.subtitle || null,
      category_id: payload.category_id || null,
      sku: payload.sku || null,
      brand: payload.brand || null,
      label_printer_enabled: payload.label_printer_enabled ? 1 : 0,
      image_url: payload.image_url || null,
      product_type: payload.product_type === 'combo' ? 'combo' : 'normal',
      combo_item_ids: comboIds,
      has_variations: Boolean(payload.has_variations),
      variation_attributes: payload.variation_attributes || [],
      varSig: varSig,
    });
  }

  function showModalAlert(message) {
    modalAlert.innerHTML = message;
    modalAlert.className = 'alert alert-error show';
  }

  function clearModalAlert() {
    modalAlert.className = 'alert alert-error';
  }

  var productLocPicker = null;
  var addingProductLocIds = null;
  var bulkLocPicker = null;

  function renderAddLocationsBanner() {
    var bannerHost = document.getElementById('prod-edit-loc-banner');
    if (!bannerHost) return;
    if (!Array.isArray(addingProductLocIds) || addingProductLocIds.length === 0) {
      bannerHost.innerHTML = '';
      bannerHost.style.display = 'none';
      return;
    }
    var allLocs = Portal.Location ? Portal.Location.list() : [];
    var activeLocs = allLocs.filter(function (l) { return l.status === 'Active'; });
    var isAll = activeLocs.length > 0 && activeLocs.every(function (l) {
      return addingProductLocIds.indexOf(Number(l.id)) !== -1;
    });
    var names = addingProductLocIds.map(function (id) {
      var match = Portal.Location ? Portal.Location.getById(id) : null;
      return match ? match.name : ('Location #' + id);
    }).join(', ');
    var headline = isAll && activeLocs.length > 1
      ? ('All Locations (' + addingProductLocIds.length + ')')
      : names;
    bannerHost.innerHTML =
      '<div class="loc-add-summary-banner">' +
        '<div><strong>Selected Location' + (addingProductLocIds.length > 1 ? 's' : '') + ':</strong> ' +
          escapeHtml(headline) +
          (isAll && activeLocs.length > 1 ? '<div style="font-size:11.5px;color:#15803d;margin-top:2px;">' + escapeHtml(names) + '</div>' : '') +
        '</div>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="prod-change-add-locs">Change</button>' +
      '</div>';
    bannerHost.style.display = '';
    var chBtn = document.getElementById('prod-change-add-locs');
    if (chBtn) {
      chBtn.addEventListener('click', function () {
        Portal.LocationAddSelector.open({
          title: 'Select Location(s) for New Product',
          subtitle: 'Choose All Locations or select specific location(s).',
          initialSelectedIds: addingProductLocIds.slice(),
        }).then(function (sel) {
          if (sel && Array.isArray(sel.locationIds) && sel.locationIds.length > 0) {
            addingProductLocIds = sel.locationIds.slice();
            renderAddLocationsBanner();
          }
        });
      });
    }
  }

  function syncVariationBuilderMount() {
    if (!variationHost || !Portal.VariationBuilder) return;
    if (draft.product_type === 'combo') {
      variationHost.style.display = 'none';
      variationHost.innerHTML = '';
      variationBuilderInstance = null;
      return;
    }
    variationHost.style.display = '';
    if (!variationBuilderInstance) {
      variationBuilderInstance = Portal.VariationBuilder.mount(variationHost, {
        productId: editingId,
        state: draft._variationState,
        getDefaults: function () {
          return {
            price: draft.price || 0,
            track_stock: draft.track_stock === 'true' || draft.track_stock === true,
            stock: draft.stock || 0,
          };
        },
        onChange: function (nextState) {
          draft._variationState = nextState;
        },
      });
    }
  }

  function redrawModal() {
    typePicker.innerHTML = typePickerHtml(draft.product_type);
    renderFields(fieldsHost, draft);
    renderTypeExtras(extrasHost, draft);
    syncVariationBuilderMount();
  }

  function openProductFormForLocation(product, locationObj, preselectedAddLocIds) {
    editingId = product ? product.id : null;
    editingProductLoc = locationObj || null;
    variationBuilderInstance = null;
    addingProductLocIds = (!product && !locationObj && Array.isArray(preselectedAddLocIds) && preselectedAddLocIds.length > 0)
      ? preselectedAddLocIds.slice()
      : null;
    var eff = (product && locationObj)
      ? Portal.getEffectiveValuesForLocation(product, locationObj.id)
      : product;

    draft = eff ? Form.fromApi(eff, locationObj ? locationObj.id : null) : Form.emptyProduct('normal');
    if (Portal.VariationBuilder && product) {
      draft._variationState = Portal.VariationBuilder.stateFromApi(product, locationObj ? locationObj.id : null);
    }

    if (product && product.combo_items) {
      draft._combo_items = product.combo_items.map(function (ci) {
        return { id: ci.id, name: ci.name, price: ci.price, category_name: ci.category_name || '' };
      });
      draft.combo_item_ids = draft._combo_items.map(function (ci) { return ci.id; });
    } else {
      draft._combo_items = [];
    }

    document.getElementById('modal-title').textContent =
      eff ? ('Edit Product' + (locationObj ? (' — ' + locationObj.name) : '')) : 'Add Product';
    document.getElementById('modal-save').textContent =
      eff ? 'Save Changes' : 'Save Product';

    comboSearchResults = [];
    clearModalAlert();
    if (addingProductLocIds) {
      renderAddLocationsBanner();
    } else {
      Portal.renderEditingLocationBanner('prod-edit-loc-banner', editingProductLoc);
    }
    initialMasterJson = (product && editingProductLoc) ? masterFieldsSnapshot(Form.toPayload(draft)) : '';

    redrawModal();

    var locHost = document.getElementById('product-location-picker');
    if (editingProductLoc || addingProductLocIds) {
      productLocPicker = null;
      if (locHost) { locHost.innerHTML = ''; locHost.style.display = 'none'; }
    } else {
      if (locHost) locHost.style.display = '';
      productLocPicker = Portal.LocationPicker.mount('product-location-picker', {
        mode: 'multi',
        includeInactive: Boolean(product),
        selectedIds: product ? (product.location_ids || (product.location_id ? [product.location_id] : [])) : undefined,
        label: 'Visible in Locations *',
      });
    }
    Portal.openModal('product-modal');
    if (locationObj && locationObj.id) {
      loadProductTaxMeta(locationObj.id).then(function () {
        if (editingProductLoc && Number(editingProductLoc.id) === Number(locationObj.id)) {
          redrawModal();
        }
      });
    }
  }

  function buildProductLocationCardHtml(locObj, vals) {
    var tracked = vals.track_stock === true || vals.track_stock === 1 || vals.track_stock === 'true' || vals.track_stock === '1';
    var stockStatus = vals.stock_status === 'OutOfStock' ? 'OutOfStock' : 'InStock';
    var statusVal = vals.status === 'Inactive' ? 'Inactive' : 'Active';
    var selectedDays = Form.normalizeDaysList(vals.serving_days);
    var daysHtml = Form.WEEKDAYS.map(function (d) {
      var chk = selectedDays.indexOf(d) >= 0 ? ' checked' : '';
      return (
        '<label class="weekday-chip' + (chk ? ' checked' : '') + '">' +
          '<input type="checkbox" class="prod-card-day-cb" value="' + d + '"' + chk + ' />' +
          '<span>' + d + '</span>' +
        '</label>'
      );
    }).join('');

    var prodTaxHtml = '';
    if (productTaxAllowed) {
      var pTaxEn = vals.product_tax_enabled === true || vals.product_tax_enabled === 'true' || vals.product_tax_enabled === 1 || vals.product_tax_enabled === '1';
      var pTaxType = vals.product_tax_type || (vals.product_tax_group_id ? 'tax_group' : (vals.product_tax_id ? 'tax' : 'custom'));
      if (pTaxType !== 'tax' && pTaxType !== 'tax_group') pTaxType = 'custom';
      prodTaxHtml =
        '<div class="field full-span" style="border-top:1px dashed var(--border-soft,#e5e7eb);padding-top:10px;margin-top:4px;">' +
          '<label style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
            '<span>Product-Based Tax Override</span>' +
            '<select data-prod-field="product_tax_enabled" style="width:auto;min-width:120px;">' +
              '<option value="false"' + (!pTaxEn ? ' selected' : '') + '>Disabled</option>' +
              '<option value="true"' + (pTaxEn ? ' selected' : '') + '>Enabled</option>' +
            '</select>' +
          '</label>' +
          '<div data-prod-tax-box style="margin-top:8px;' + (pTaxEn ? 'display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;' : 'display:none;') + '">' +
            '<div><label>Tax Type</label>' +
              '<select data-prod-field="product_tax_type">' +
                '<option value="custom"' + (pTaxType === 'custom' ? ' selected' : '') + '>Custom Percentage</option>' +
                '<option value="tax"' + (pTaxType === 'tax' ? ' selected' : '') + '>Existing Tax</option>' +
                '<option value="tax_group"' + (pTaxType === 'tax_group' ? ' selected' : '') + '>Existing Tax Group</option>' +
              '</select>' +
            '</div>' +
            '<div data-prod-tax-sub="tax" style="' + (pTaxType === 'tax' ? '' : 'display:none;') + '"><label>Tax Rate *</label>' +
              '<select data-prod-field="product_tax_id">' + taxOptionHtml(vals.product_tax_id) + '</select>' +
            '</div>' +
            '<div data-prod-tax-sub="tax_group" style="' + (pTaxType === 'tax_group' ? '' : 'display:none;') + '"><label>Tax Group *</label>' +
              '<select data-prod-field="product_tax_group_id">' + taxGroupOptionHtml(vals.product_tax_group_id) + '</select>' +
            '</div>' +
            '<div data-prod-tax-sub="custom" style="' + (pTaxType === 'custom' ? '' : 'display:none;') + '"><label>Tax Name</label>' +
              '<input type="text" maxlength="100" data-prod-field="product_tax_name" placeholder="Optional" value="' + escapeHtml(vals.product_tax_name || '') + '" />' +
            '</div>' +
            '<div data-prod-tax-sub="custom" style="' + (pTaxType === 'custom' ? '' : 'display:none;') + '"><label>Percentage (0–100) *</label>' +
              '<input type="number" step="0.01" min="0" max="100" data-prod-field="product_tax_percentage" placeholder="0 = Exempt" value="' +
                escapeHtml(vals.product_tax_percentage != null ? vals.product_tax_percentage : '') + '" />' +
            '</div>' +
          '</div>' +
        '</div>';
    }

    return (
      '<div class="field">' +
        '<label>Price *</label>' +
        '<input type="number" data-prod-field="price" step="0.01" min="0" value="' + escapeHtml(vals.price != null ? vals.price : 0) + '" />' +
      '</div>' +
      '<div class="field">' +
        '<label>Status</label>' +
        '<select data-prod-field="status">' +
          '<option value="Active"' + (statusVal === 'Active' ? ' selected' : '') + '>Active</option>' +
          '<option value="Inactive"' + (statusVal === 'Inactive' ? ' selected' : '') + '>Inactive</option>' +
        '</select>' +
      '</div>' +
      '<div class="field">' +
        '<label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:6px;">' +
          '<input type="checkbox" data-prod-field="track_stock"' + (tracked ? ' checked' : '') + ' style="width:16px;height:16px;accent-color:#2563eb;" />' +
          '<span>Track Stock Quantity</span>' +
        '</label>' +
      '</div>' +
      '<div class="field">' +
        '<label>Stock Quantity</label>' +
        '<input type="number" data-prod-field="stock" min="0" step="1" placeholder="' + (tracked ? '0' : 'Unlimited') + '"' +
          (!tracked ? ' disabled' : '') + ' value="' + escapeHtml(tracked && vals.stock != null ? vals.stock : '') + '" />' +
      '</div>' +
      '<div class="field">' +
        '<label>Availability Status</label>' +
        '<select data-prod-field="stock_status">' +
          '<option value="InStock"' + (stockStatus === 'InStock' ? ' selected' : '') + '>In Stock</option>' +
          '<option value="OutOfStock"' + (stockStatus === 'OutOfStock' ? ' selected' : '') + '>Out of Stock</option>' +
        '</select>' +
      '</div>' +
      '<div class="field">' +
        '<label>Serving Sequence</label>' +
        '<input type="number" data-prod-field="serving_sequence" min="0" step="1" placeholder="Optional" value="' +
          escapeHtml(vals.serving_sequence != null ? vals.serving_sequence : '') + '" />' +
      '</div>' +
      '<div class="field">' +
        '<label>Serving Start Date</label>' +
        '<input type="date" data-prod-field="serving_start_date" value="' + escapeHtml((vals.serving_start_date || '').slice(0, 10)) + '" />' +
      '</div>' +
      '<div class="field">' +
        '<label>Serving End Date</label>' +
        '<input type="date" data-prod-field="serving_end_date" value="' + escapeHtml((vals.serving_end_date || '').slice(0, 10)) + '" />' +
      '</div>' +
      '<div class="field">' +
        '<label>Serving Start Time</label>' +
        '<input type="time" data-prod-field="serving_start_time" value="' + escapeHtml(String(vals.serving_start_time || '').slice(0, 5)) + '" />' +
      '</div>' +
      '<div class="field">' +
        '<label>Serving End Time</label>' +
        '<input type="time" data-prod-field="serving_end_time" value="' + escapeHtml(String(vals.serving_end_time || '').slice(0, 5)) + '" />' +
      '</div>' +
      '<div class="field full-span">' +
        '<label>Serving Days (Optional)</label>' +
        '<div style="display:flex;flex-wrap:wrap;gap:6px;">' + daysHtml + '</div>' +
      '</div>' +
      prodTaxHtml
    );
  }

  function openProductModal(product) {
    if (!product) {
      Portal.LocationAddSelector.open({
        title: 'Add Product — Select Location(s)',
        subtitle: 'Select All Locations to assign the new product to every branch, or choose specific location(s).',
      }).then(function (selection) {
        if (!selection || !Array.isArray(selection.locationIds) || selection.locationIds.length === 0) {
          return;
        }
        openProductFormForLocation(null, null, selection.locationIds);
      });
      return;
    }

    Portal.LocationEditSelector.open({
      entityTitle: 'Edit Product — ' + (product.name || ''),
      record: product,
      getBaseValues: function (rec, srcLocId) {
        var eff = Portal.getEffectiveValuesForLocation(rec, srcLocId);
        return Form.fromApi(eff);
      },
      getLocationSummary: function (loc, ov) {
        var eff = ov || product;
        var priceTxt = '₹' + Number(eff.price || 0).toFixed(2);
        var stockTxt = eff.track_stock ? ('Stock: ' + (eff.stock ?? 0)) : 'Unlimited';
        var availTxt = eff.stock_status === 'OutOfStock' ? 'Out of Stock' : 'In Stock';
        return priceTxt + ' • ' + stockTxt + ' • ' + availTxt + ' • ' + (eff.status || 'Active');
      },
      renderLocationFields: buildProductLocationCardHtml,
      afterRenderCards: function (cardEl) {
        var trackCb = cardEl.querySelector('[data-prod-field="track_stock"]');
        var stockInp = cardEl.querySelector('[data-prod-field="stock"]');
        if (trackCb && stockInp) {
          trackCb.addEventListener('change', function () {
            stockInp.disabled = !trackCb.checked;
            stockInp.placeholder = trackCb.checked ? '0' : 'Unlimited';
            if (!trackCb.checked) stockInp.value = '';
          });
        }
        var dayCbs = cardEl.querySelectorAll('.prod-card-day-cb');
        for (var i = 0; i < dayCbs.length; i++) {
          dayCbs[i].addEventListener('change', function (e) {
            var chip = e.target.closest('.weekday-chip');
            if (chip) chip.classList.toggle('checked', e.target.checked);
          });
        }
        var ptEnabledSel = cardEl.querySelector('[data-prod-field="product_tax_enabled"]');
        var ptTypeSel = cardEl.querySelector('[data-prod-field="product_tax_type"]');
        var ptBox = cardEl.querySelector('[data-prod-tax-box]');
        function syncCardProductTaxUi() {
          if (!ptBox) return;
          var isOn = ptEnabledSel && ptEnabledSel.value === 'true';
          ptBox.style.display = isOn ? 'grid' : 'none';
          var curType = ptTypeSel ? ptTypeSel.value : 'custom';
          cardEl.querySelectorAll('[data-prod-tax-sub]').forEach(function (el) {
            el.style.display = el.getAttribute('data-prod-tax-sub') === curType ? '' : 'none';
          });
        }
        if (ptEnabledSel) ptEnabledSel.addEventListener('change', syncCardProductTaxUi);
        if (ptTypeSel) ptTypeSel.addEventListener('change', syncCardProductTaxUi);
      },
      readLocationFields: function (cardEl) {
        var readVal = function (key) {
          var el = cardEl.querySelector('[data-prod-field="' + key + '"]');
          return el ? el.value : '';
        };
        var trackCb = cardEl.querySelector('[data-prod-field="track_stock"]');
        var tracked = Boolean(trackCb && trackCb.checked);
        var seqRaw = String(readVal('serving_sequence') || '').trim();
        var days = [];
        var dayCbs = cardEl.querySelectorAll('.prod-card-day-cb:checked');
        for (var i = 0; i < dayCbs.length; i++) days.push(dayCbs[i].value);
        var locVals = {
          price: Number(readVal('price')),
          track_stock: tracked,
          stock: tracked ? (parseInt(readVal('stock'), 10) || 0) : 0,
          stock_status: readVal('stock_status') === 'OutOfStock' ? 'OutOfStock' : 'InStock',
          status: readVal('status') === 'Inactive' ? 'Inactive' : 'Active',
          serving_start_date: String(readVal('serving_start_date') || '').trim() || null,
          serving_end_date: String(readVal('serving_end_date') || '').trim() || null,
          serving_start_time: String(readVal('serving_start_time') || '').trim() || null,
          serving_end_time: String(readVal('serving_end_time') || '').trim() || null,
          serving_days: days.length > 0 ? days.join(',') : null,
          serving_sequence: seqRaw === '' ? null : parseInt(seqRaw, 10),
        };
        if (productTaxAllowed) {
          var ptEn = readVal('product_tax_enabled') === 'true';
          if (ptEn) {
            var ptType = readVal('product_tax_type') || 'custom';
            locVals.product_tax_enabled = true;
            locVals.product_tax_type = ptType;
            locVals.product_tax_id = ptType === 'tax' && readVal('product_tax_id') ? parseInt(readVal('product_tax_id'), 10) : null;
            locVals.product_tax_group_id = ptType === 'tax_group' && readVal('product_tax_group_id') ? parseInt(readVal('product_tax_group_id'), 10) : null;
            locVals.product_tax_name = String(readVal('product_tax_name') || '').trim() || null;
            var ptPctRaw = String(readVal('product_tax_percentage') || '').trim();
            locVals.product_tax_percentage = ptPctRaw === '' ? '' : Number(ptPctRaw);
          } else {
            locVals.product_tax_enabled = false;
            locVals.product_tax_type = null;
            locVals.product_tax_id = null;
            locVals.product_tax_group_id = null;
            locVals.product_tax_name = null;
            locVals.product_tax_percentage = null;
          }
        }
        return locVals;
      },
      validateCustomValues: function (vals, loc) {
        if (!isFinite(vals.price) || vals.price < 0) return loc.name + ': Valid non-negative price is required.';
        if (vals.track_stock && (!Number.isInteger(Number(vals.stock)) || Number(vals.stock) < 0)) {
          return loc.name + ': Stock quantity must be 0 or greater.';
        }
        if (productTaxAllowed && vals.product_tax_enabled) {
          if (vals.product_tax_type === 'tax' && !(Number(vals.product_tax_id) > 0)) {
            return loc.name + ': Select an existing tax rate.';
          }
          if (vals.product_tax_type === 'tax_group' && !(Number(vals.product_tax_group_id) > 0)) {
            return loc.name + ': Select a tax group.';
          }
          if (vals.product_tax_type === 'custom') {
            var ptPct = vals.product_tax_percentage === '' || vals.product_tax_percentage == null ? NaN : Number(vals.product_tax_percentage);
            if (!isFinite(ptPct) || ptPct < 0 || ptPct > 100) {
              return loc.name + ': Product tax percentage must be between 0 and 100.';
            }
          }
        }
        return null;
      },
      onSelectLocation: function (loc) {
        Api.get('/api/products/' + product.id, { locationId: loc.id })
          .then(function (res) {
            openProductFormForLocation((res && res.product) ? res.product : product, loc);
          })
          .catch(function () {
            openProductFormForLocation(product, loc);
          });
      },
      onAssignLocations: function (assignments, sourceLocId) {
        return Api.put('/api/products/' + product.id, {
          edit_scope: 'assign_locations',
          source_location_id: sourceLocId,
          new_location_assignments: assignments,
        }).then(function () {
          toast('Product assigned to selected location(s).');
          return load();
        });
      },
    });
  }

  function closeProductModal() {
    Portal.closeModal('product-modal');
    editingId = null;
    editingProductLoc = null;
    addingProductLocIds = null;
    variationBuilderInstance = null;
    if (variationHost) variationHost.innerHTML = '';
  }

  typePicker.addEventListener('click', function (event) {
    var button = event.target.closest('[data-type]');
    if (!button) return;
    draft.product_type = button.getAttribute('data-type');
    if (draft.product_type === 'combo') {
      draft._combo_items = draft._combo_items || [];
      draft.combo_item_ids = draft.combo_item_ids || [];
    }
    comboSearchResults = [];
    redrawModal();
  });

  fieldsHost.addEventListener('change', function (event) {
    if (event.target.getAttribute('data-role') === 'image-file') {
      handleImagePick(event.target, draft);
      return;
    }
    if (event.target.hasAttribute('data-schedule-day')) {
      applyScheduleDayToggle(fieldsHost, draft);
      return;
    }
    if (handleProductTaxChange(event.target, draft, fieldsHost, false)) {
      return;
    }
    applyChange(event.target, draft);
    if (event.target.getAttribute('data-field') === 'track_stock') {
      updateStockFieldState(fieldsHost, draft.track_stock === 'true' || draft.track_stock === true);
    }
  });
  fieldsHost.addEventListener('input', function (event) {
    if (event.target.getAttribute('data-role') === 'image-file') return;
    if (event.target.hasAttribute('data-schedule-day')) return;
    applyChange(event.target, draft);
  });
  fieldsHost.addEventListener('click', function (event) {
    var act = event.target.getAttribute('data-act');
    if (act === 'clear-schedule') {
      clearScheduleOn(draft);
      renderFields(fieldsHost, draft);
    } else if (act === 'days-all') {
      draft.serving_days = Form.WEEKDAYS.join(',');
      renderFields(fieldsHost, draft);
    } else if (act === 'days-weekdays') {
      draft.serving_days = 'Mon,Tue,Wed,Thu,Fri';
      renderFields(fieldsHost, draft);
    }
  });

  /**
   * Handles an image file pick in the single-product dialog or a bulk row.
   *
   * Two things happen in sequence:
   *   1. A local FileReader preview is shown immediately — no network wait.
   *   2. The file is uploaded; draft._uploading is incremented so the submit
   *      handler knows not to save yet. Once the server responds the preview
   *      is updated to the permanent URL and _uploading is decremented.
   */
  function handleImagePick(input, target) {
    var file = input.files && input.files[0];
    if (!file) return;

    if (file.size > (Form.MAX_IMAGE_BYTES || 1 * 1024 * 1024)) {
      input.value = '';
      toast('Image must be 1 MB or smaller. Please select a smaller file.', 'error');
      return;
    }

    // Walk up to find the closest .field or .bulk-cell container
    var fieldWrap = input.closest('.bulk-cell') || input.closest('.field') || null;
    if (!fieldWrap) fieldWrap = input.parentNode;

    var state = fieldWrap.querySelector('[data-role="image-state"]');
    var wrap  = fieldWrap.querySelector('[data-role="image-preview-wrap"]');
    var img   = fieldWrap.querySelector('[data-role="image-preview"]');

    // ── Step 1: instant local preview via FileReader ──
    if (img && wrap) {
      var reader = new FileReader();
      reader.onload = function (e) {
        img.src = e.target.result;
        wrap.classList.add('show');
      };
      reader.readAsDataURL(file);
    }

    if (state) state.textContent = 'Uploading…';
    if (fieldWrap) fieldWrap.classList.add('image-upload-busy');

    // ── Step 2: track in-flight upload, block premature save ──
    target._uploading = (target._uploading || 0) + 1;

    Form.uploadImage(file)
      .then(function (url) {
        target.image_url = url;
        if (state) state.textContent = 'Uploaded';
        // Update preview src to the permanent server URL
        if (img) img.src = url;
      })
      .catch(function (error) {
        target.image_url = '';
        if (state) state.textContent = 'Upload failed';
        if (img && wrap) { img.src = ''; wrap.classList.remove('show'); }
        toast(error.message, 'error');
      })
      .finally(function () {
        target._uploading = Math.max(0, (target._uploading || 1) - 1);
        if (fieldWrap) fieldWrap.classList.remove('image-upload-busy');
      });
  }

  document.getElementById('product-form').addEventListener('submit', function (event) {
    event.preventDefault();
    clearModalAlert();

    var errors = Form.validate(draft, { productBasedTaxAllowed: productTaxAllowed });
    if (errors.length > 0) {
      showModalAlert(errors.map(escapeHtml).join('<br />'));
      return;
    }

    if (!editingProductLoc && (!addingProductLocIds || addingProductLocIds.length === 0)) {
      var locErr = productLocPicker ? productLocPicker.validate() : 'Please select at least one location.';
      if (locErr) {
        showModalAlert(escapeHtml(locErr));
        return;
      }
    }

    var saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    var body = Form.toPayload(draft, { includeProductTax: productTaxAllowed });
    var reqOpts;
    if (editingId && editingProductLoc) {
      var fullPayload = Form.toPayload(draft, { includeProductTax: productTaxAllowed });
      if (masterFieldsSnapshot(fullPayload) !== initialMasterJson) {
        fullPayload.edit_scope = 'location';
        fullPayload.location_id = editingProductLoc.id;
        fullPayload.update_master = true;
        body = fullPayload;
      } else {
        body = {
          edit_scope: 'location',
          location_id: editingProductLoc.id,
          price: fullPayload.price,
          stock: fullPayload.stock,
          track_stock: fullPayload.track_stock,
          stock_status: fullPayload.stock_status,
          status: fullPayload.status,
          serving_start_date: fullPayload.serving_start_date,
          serving_end_date: fullPayload.serving_end_date,
          serving_start_time: fullPayload.serving_start_time,
          serving_end_time: fullPayload.serving_end_time,
          serving_days: fullPayload.serving_days,
          serving_sequence: fullPayload.serving_sequence,
        };
        if (productTaxAllowed) {
          body.product_tax_enabled = fullPayload.product_tax_enabled;
          body.product_tax_type = fullPayload.product_tax_type;
          body.product_tax_id = fullPayload.product_tax_id;
          body.product_tax_group_id = fullPayload.product_tax_group_id;
          body.product_tax_name = fullPayload.product_tax_name;
          body.product_tax_percentage = fullPayload.product_tax_percentage;
        }
        if (fullPayload.has_variations && Array.isArray(fullPayload.variations)) {
          body.variation_locations = fullPayload.variations
            .filter(function (v) { return v.id && Number(v.id) > 0; })
            .map(function (v) {
              return {
                variation_id: Number(v.id),
                price: v.price,
                track_stock: v.track_stock ? 1 : 0,
                stock: v.stock,
                stock_status: v.stock_status,
                status: v.status,
                is_default: Boolean(v.is_default),
              };
            });
        }
      }
      reqOpts = { locationId: editingProductLoc.id };
    } else if (addingProductLocIds && addingProductLocIds.length > 0) {
      body.location_ids = addingProductLocIds.slice();
    } else if (productLocPicker) {
      body.location_ids = productLocPicker.getSelectedIds();
    }
    var request = editingId
      ? Api.put('/api/products/' + editingId, body, reqOpts)
      : Api.post('/api/products', body);

    request
      .then(function () {
        toast(editingId ? 'Product updated.' : 'Product created.');
        closeProductModal();
        return load();
      })
      .catch(function (error) {
        showModalAlert(escapeHtml(error.message));
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = editingId ? 'Save Changes' : 'Save Product';
      });
  });

  // ══════════════════════════════════════════════════════
  //  BULK ADD
  // ══════════════════════════════════════════════════════

  /**
   * How many products are posted at once.
   *
   * Small on purpose. Five hundred rows fired in parallel would open five
   * hundred sockets and give the connection pool behind /api/products a burst
   * it has no reason to absorb; in batches the upload takes longer and finishes.
   */
  var BATCH_SIZE = 5;

  var bulkType = 'normal';
  var bulkRows = [];
  var bulkUploading = false;

  var bulkRowsHost = document.getElementById('bulk-rows');
  var bulkAlert = document.getElementById('bulk-alert');
  var bulkResults = document.getElementById('bulk-results');
  var bulkProgress = document.getElementById('bulk-progress');

  // Bulk Validation Modal elements
  var bulkValidationModal = document.getElementById('bulk-validation-modal');
  var bulkValidationTitle = document.getElementById('bulk-validation-title');
  var bulkValidationList = document.getElementById('bulk-validation-list');
  var bulkValidationClose = document.getElementById('bulk-validation-close');
  var bulkValidationOk = document.getElementById('bulk-validation-ok');

  function showBulkAlert(message) {
    bulkAlert.innerHTML = message;
    bulkAlert.className = 'alert alert-error show';
  }

  function clearBulkAlert() {
    bulkAlert.className = 'alert alert-error';
  }

  /**
   * Opens the bulk validation error popup modal with row-by-row error details.
   */
  function showBulkValidationPopup(problems) {
    bulkValidationTitle.textContent = 'Validation Errors (' + problems.length +
      (problems.length === 1 ? ' row' : ' rows') + ')';

    if (problems.length === 0) {
      bulkValidationList.innerHTML = '<div class="validation-modal-empty">No errors found.</div>';
    } else {
      bulkValidationList.innerHTML = problems.slice(0, 50).map(function (p) {
        return (
          '<div class="validation-modal-item">' +
            '<div class="validation-modal-row-label">Row ' + (p.index + 1) + '</div>' +
            '<div class="validation-modal-errors">' +
              p.errors.map(escapeHtml).join('<br>') +
            '</div>' +
          '</div>'
        );
      }).join('') +
      (problems.length > 50
        ? '<div class="validation-modal-item"><div class="validation-modal-errors">…and ' +
          (problems.length - 50) + ' more rows with errors.</div></div>'
        : '');
    }

    Portal.openModal('bulk-validation-modal');
  }

  function closeBulkValidationModal() {
    Portal.closeModal('bulk-validation-modal');
  }

  bulkValidationClose.addEventListener('click', closeBulkValidationModal);
  bulkValidationOk.addEventListener('click', closeBulkValidationModal);
  bulkValidationModal.addEventListener('click', function (event) {
    if (event.target === bulkValidationModal) closeBulkValidationModal();
  });

  /** The compact field set for one bulk row — same fields, laid out for a grid. */
  function bulkRowHtml(row, index) {
    var cells = Form.FIELDS.map(function (field) {
      return (
        '<div class="bulk-cell">' +
          '<label>' + escapeHtml(field.label) + (field.required ? ' *' : '') + '</label>' +
          fieldControl(field, row, true) +
        '</div>'
      );
    }).join('');

    var extras = '';
    // Combo in bulk: simple text note — combo picker needs API access which
    // is not well-suited to inline bulk rows. Users can add combo products
    // individually via the single-product dialog.
    if (bulkType === 'combo') extras =
      '<div class="extras-block"><span class="hint">Combo item selection is available in the single Add Product dialog. ' +
      'Bulk add creates the combo shell; edit it afterwards to add its items.</span></div>';

    return (
      '<div class="bulk-row" data-row="' + index + '">' +
        '<div class="bulk-row-head">' +
          '<span class="bulk-row-no">Row ' + (index + 1) + '</span>' +
          '<div class="bulk-row-actions">' +
            '<button type="button" class="btn-link" data-act="duplicate-row">Duplicate</button>' +
            '<button type="button" class="btn-link danger" data-act="remove-row">Remove</button>' +
          '</div>' +
        '</div>' +
        '<div class="bulk-grid">' + cells + '</div>' +
        productTaxSectionHtml(row, true) +
        servingScheduleHtml(row, true) +
        (extras ? '<div class="bulk-extras">' + extras + '</div>' : '') +
        '<div class="bulk-row-status" data-role="row-status"></div>' +
      '</div>'
    );
  }

  function renderBulkRows() {
    bulkRowsHost.innerHTML = bulkRows.map(bulkRowHtml).join('');
    document.getElementById('bulk-count').textContent =
      bulkRows.length + (bulkRows.length === 1 ? ' row' : ' rows');

    // Wire image inputs in bulk rows after render
    bulkRowsHost.querySelectorAll('input[data-role="image-file"]').forEach(function (input) {
      input.addEventListener('change', function () {
        var rowNode = input.closest('[data-row]');
        if (!rowNode) return;
        var rowIndex = parseInt(rowNode.getAttribute('data-row'), 10);
        var row = bulkRows[rowIndex];
        if (row) handleImagePick(input, row);
      });
    });

    // Inject category options and stock field state for bulk rows
    bulkRows.forEach(function (row, index) {
      var rowNode = bulkRowsHost.querySelector('[data-row="' + index + '"]');
      if (rowNode) {
        injectCategoryOptions(rowNode, row);
        var isTracked = row.track_stock === 'true' || row.track_stock === true;
        var stockInput = rowNode.querySelector('input[data-field="stock"]');
        if (stockInput) {
          stockInput.disabled = !isTracked;
          if (!isTracked) {
            stockInput.style.background = 'var(--bg-card, #f3f4f6)';
            stockInput.style.cursor = 'not-allowed';
            stockInput.placeholder = '∞ Unlimited';
          } else {
            stockInput.style.background = '';
            stockInput.style.cursor = '';
            stockInput.placeholder = '0';
          }
        }
      }
    });
  }

  function addBulkRows(count) {
    for (var i = 0; i < count; i++) {
      bulkRows.push(Form.emptyProduct(bulkType));
    }
    renderBulkRows();
    bulkRowsHost.scrollTop = bulkRowsHost.scrollHeight;
  }

  /** Deep enough copy that editing the duplicate cannot alter its source. */
  function cloneRow(row) {
    var copy = {};
    Object.keys(row).forEach(function (key) { copy[key] = row[key]; });
    copy.modifiers = (row.modifiers || []).map(function (m) {
      return { name: m.name, price: m.price };
    });
    copy.combo_item_ids = (row.combo_item_ids || []).slice();
    return copy;
  }

  function openBulkGrid(type) {
    bulkType = type;
    bulkRows = [];
    bulkUploading = false;

    var label = Form.PRODUCT_TYPES.filter(function (t) { return t.value === type; })[0];
    document.getElementById('bulk-title').textContent =
      'Bulk Add · ' + (label ? label.label : type);

    clearBulkAlert();
    bulkResults.innerHTML = '';
    bulkProgress.classList.remove('show');
    document.getElementById('bulk-upload').disabled = false;

    bulkLocPicker = Portal.LocationPicker.mount('bulk-location-picker', {
      mode: 'multi',
      label: 'Assign All Uploaded Products to Locations *',
    });

    addBulkRows(3);
    Portal.closeModal('bulk-type-modal');
    Portal.openModal('bulk-modal');
  }

  // ── Row wiring ────────────────────────────────────────

  function rowFor(target) {
    var node = target.closest('[data-row]');
    if (!node) return null;
    return { index: parseInt(node.getAttribute('data-row'), 10), node: node };
  }

  bulkRowsHost.addEventListener('input', function (event) {
    var found = rowFor(event.target);
    if (!found) return;
    var row = bulkRows[found.index];

    if (event.target.getAttribute('data-role') === 'image-file') return;
    if (event.target.hasAttribute('data-schedule-day')) return;
    applyChange(event.target, row);
  });

  bulkRowsHost.addEventListener('change', function (event) {
    var found = rowFor(event.target);
    if (!found) return;
    var row = bulkRows[found.index];

    if (event.target.getAttribute('data-role') === 'image-file') {
      // Handled by explicit listeners added in renderBulkRows()
      return;
    }
    if (event.target.hasAttribute('data-schedule-day')) {
      applyScheduleDayToggle(found.node, row);
      return;
    }

    if (handleProductTaxChange(event.target, row, found.node, true)) {
      return;
    }

    if (!event.target.hasAttribute('data-mod')) applyChange(event.target, row);

    if (event.target.getAttribute('data-field') === 'track_stock') {
      var isTracked = event.target.value === 'true';
      var stockInput = found.node.querySelector('input[data-field="stock"]');
      if (stockInput) {
        stockInput.disabled = !isTracked;
        if (!isTracked) {
          stockInput.style.background = 'var(--bg-card, #f3f4f6)';
          stockInput.style.cursor = 'not-allowed';
          stockInput.placeholder = '∞ Unlimited';
          stockInput.value = '';
          row.stock = '';
        } else {
          stockInput.style.background = '';
          stockInput.style.cursor = '';
          stockInput.placeholder = '0';
          if (!row.stock) {
            stockInput.value = '0';
            row.stock = '0';
          }
        }
      }
    }
  });

  bulkRowsHost.addEventListener('click', function (event) {
    var act = event.target.getAttribute('data-act');
    if (!act) return;
    var found = rowFor(event.target);
    if (!found) return;
    var row = bulkRows[found.index];

    if (act === 'remove-row') {
      bulkRows.splice(found.index, 1);
      renderBulkRows();
    } else if (act === 'duplicate-row') {
      bulkRows.splice(found.index + 1, 0, cloneRow(row));
      renderBulkRows();
    } else if (act === 'clear-schedule') {
      clearScheduleOn(row);
      renderBulkRows();
    } else if (act === 'days-all') {
      row.serving_days = Form.WEEKDAYS.join(',');
      renderBulkRows();
    } else if (act === 'days-weekdays') {
      row.serving_days = 'Mon,Tue,Wed,Thu,Fri';
      renderBulkRows();
    }
  });

  // ── Upload ────────────────────────────────────────────

  function markRow(index, state, message) {
    var node = bulkRowsHost.querySelector('[data-row="' + index + '"]');
    if (!node) return;
    node.classList.remove('row-ok', 'row-bad');
    node.classList.add(state === 'ok' ? 'row-ok' : 'row-bad');
    var status = node.querySelector('[data-role="row-status"]');
    if (status) {
      status.textContent = message;
      status.className = 'bulk-row-status ' + (state === 'ok' ? 'ok' : 'bad');
    }
  }

  function setProgress(done, total) {
    bulkProgress.classList.add('show');
    document.getElementById('bulk-progress-count').textContent = done + ' of ' + total;
    document.getElementById('bulk-progress-fill').style.width =
      (total === 0 ? 0 : Math.round((done / total) * 100)) + '%';
  }

  /**
   * Validates every row before a single one is sent.
   *
   * All of them, not the first failure: someone who has typed 500 rows should
   * get one list of what to fix, not 500 round trips discovering them one at a
   * time. Nothing is uploaded until the whole grid is clean.
   */
  function validateAll() {
    var problems = [];
    bulkRows.forEach(function (row, index) {
      var errors = Form.validate(row, { productBasedTaxAllowed: productTaxAllowed });
      if (errors.length > 0) {
        problems.push({ index: index, errors: errors });
        markRow(index, 'bad', errors.join(' '));
      }
    });
    return problems;
  }

  function uploadAll() {
    if (bulkUploading) return;

    clearBulkAlert();
    bulkResults.innerHTML = '';

    if (bulkRows.length === 0) {
      showBulkAlert('Add at least one row before uploading.');
      return;
    }

    // Check if any images are still uploading
    var stillUploading = bulkRows.some(function (row) { return (row._uploading || 0) > 0; });
    if (stillUploading) {
      showBulkAlert('One or more images are still uploading. Please wait before saving.');
      return;
    }

    var problems = validateAll();
    if (problems.length > 0) {
      // Show the popup dialog instead of an inline alert
      showBulkValidationPopup(problems);
      return;
    }

    var bulkLocErr = bulkLocPicker ? bulkLocPicker.validate() : null;
    if (bulkLocErr) {
      showBulkAlert(escapeHtml(bulkLocErr));
      return;
    }
    var bulkLocIds = bulkLocPicker ? bulkLocPicker.getSelectedIds() : null;

    bulkUploading = true;
    document.getElementById('bulk-upload').disabled = true;
    document.getElementById('bulk-upload').textContent = 'Uploading…';

    var total = bulkRows.length;
    var done = 0;
    var succeeded = [];
    var failed = [];

    setProgress(0, total);

    /**
     * One product, through the same endpoint the single form posts to.
     */
    function send(row, index) {
      var payload = Form.toPayload(row, { includeProductTax: productTaxAllowed });
      if (bulkLocIds && bulkLocIds.length > 0) {
        payload.location_ids = bulkLocIds;
      }
      return Api.post('/api/products', payload)
        .then(function () {
          succeeded.push({ index: index, name: row.name });
          markRow(index, 'ok', 'Uploaded.');
        })
        .catch(function (error) {
          failed.push({ index: index, name: row.name, message: error.message });
          markRow(index, 'bad', error.message);
        })
        .finally(function () {
          done += 1;
          setProgress(done, total);
        });
    }

    function runBatch(start) {
      if (start >= total) return Promise.resolve();
      var slice = bulkRows.slice(start, start + BATCH_SIZE);
      return Promise
        .all(slice.map(function (row, offset) {
          return send(row, start + offset);
        }))
        .then(function () {
          return runBatch(start + BATCH_SIZE);
        });
    }

    runBatch(0).then(function () {
      bulkUploading = false;
      document.getElementById('bulk-upload').disabled = false;
      document.getElementById('bulk-upload').textContent = 'Upload Products';
      document.getElementById('bulk-progress-label').textContent = 'Finished';

      renderResults(succeeded, failed, total);

      if (failed.length > 0) {
        var keep = failed.map(function (f) { return bulkRows[f.index]; });
        bulkRows = keep;
        renderBulkRows();
        failed.forEach(function (f, i) { markRow(i, 'bad', f.message); });
      } else {
        bulkRows = [];
        renderBulkRows();
      }

      // Reset to page 1 and reload list
      productsState.page = 1;
      load();
    });
  }

  function renderResults(succeeded, failed, total) {
    bulkResults.innerHTML =
      '<div class="result-summary">' +
        '<div class="result-chip ok">' + succeeded.length + ' of ' + total + ' uploaded</div>' +
        (failed.length > 0
          ? '<div class="result-chip bad">' + failed.length + ' failed</div>'
          : '') +
      '</div>' +
      (failed.length > 0
        ? '<div class="result-list"><h4>Failed rows</h4>' +
            failed.map(function (f) {
              return '<div class="result-line">' +
                '<span class="result-line-no">Row ' + (f.index + 1) + '</span>' +
                '<span class="result-line-name">' + escapeHtml(f.name || 'Untitled') + '</span>' +
                '<span class="result-line-msg">' + escapeHtml(f.message) + '</span>' +
                '</div>';
            }).join('') +
          '</div>'
        : '') +
      (succeeded.length > 0
        ? '<div class="result-list"><h4>Uploaded</h4>' +
            succeeded.map(function (s) {
              return '<div class="result-line">' +
                '<span class="result-line-no">Row ' + (s.index + 1) + '</span>' +
                '<span class="result-line-name">' + escapeHtml(s.name) + '</span>' +
                '</div>';
            }).join('') +
          '</div>'
        : '');

    if (failed.length === 0) {
      toast(succeeded.length + ' products uploaded.');
    } else {
      toast(succeeded.length + ' uploaded, ' + failed.length + ' failed.', 'error');
    }
  }

  // ── Bulk wiring ───────────────────────────────────────

  document.getElementById('bulk-btn').addEventListener('click', function () {
    document.getElementById('bulk-type-picker').innerHTML = typePickerHtml(null);
    Portal.openModal('bulk-type-modal');
  });

  document.getElementById('bulk-type-picker').addEventListener('click', function (event) {
    var button = event.target.closest('[data-type]');
    if (button) openBulkGrid(button.getAttribute('data-type'));
  });

  document.getElementById('bulk-add-row').addEventListener('click', function () {
    addBulkRows(1);
  });
  document.getElementById('bulk-add-ten').addEventListener('click', function () {
    addBulkRows(10);
  });
  document.getElementById('bulk-upload').addEventListener('click', uploadAll);

  function closeBulk() {
    if (bulkUploading) return;
    Portal.closeModal('bulk-modal');
  }

  document.getElementById('bulk-close').addEventListener('click', closeBulk);
  document.getElementById('bulk-cancel').addEventListener('click', closeBulk);
  document.getElementById('bulk-type-close').addEventListener('click', function () {
    Portal.closeModal('bulk-type-modal');
  });
  document.getElementById('bulk-type-cancel').addEventListener('click', function () {
    Portal.closeModal('bulk-type-modal');
  });
  Portal.bindModalDismiss('bulk-type-modal');

  // ══════════════════════════════════════════════════════
  //  LIST WIRING
  // ══════════════════════════════════════════════════════

  host.addEventListener('click', function (event) {
    var act = event.target.getAttribute('data-act');
    if (!act) return;
    var id = parseInt(event.target.getAttribute('data-id'), 10);
    var product = products.filter(function (p) { return p.id === id; })[0];
    if (!product) return;

    if (act === 'edit') {
      openProductModal(product);
      return;
    }

    Portal.confirmAction({
      title: 'Delete this product?',
      message: '"' + product.name + '" will be removed from the menu. This cannot be undone.',
      confirmLabel: 'Delete',
      danger: true,
    }).then(function (ok) {
      if (!ok) return;
      Api.del('/api/products/' + id)
        .then(function () {
          toast('Product deleted.');
          return load();
        })
        .catch(function (error) { toast(error.message, 'error'); });
    });
  });

  document.getElementById('add-btn').addEventListener('click', function () {
    openProductModal(null);
  });
  document.getElementById('modal-close').addEventListener('click', closeProductModal);
  document.getElementById('modal-cancel').addEventListener('click', closeProductModal);
  Portal.bindModalDismiss('product-modal', closeProductModal);

  var catFilterEl = document.getElementById('category-filter');
  if (catFilterEl) {
    catFilterEl.addEventListener('change', function (event) {
      productsState.category_id = event.target.value;
      productsState.page = 1;
      load();
    });
  }

  document.getElementById('search').addEventListener('input', function (event) {
    clearTimeout(searchDebounce);
    var term = event.target.value.trim();
    searchDebounce = setTimeout(function () {
      productsState.search = term;
      productsState.page = 1;
      load();
    }, 300);
  });

  window.addEventListener('portal:products-updated', function () {
    productsState.page = 1;
    load();
  });

  window.addEventListener('portal:location-change', function () {
    productsState.page = 1;
    productsState.category_id = '';
    load();
  });

  load();
})();
