/**
 * Modifier Set management for Normal Backend Admin Panel.
 * Mirrors Smart Ordering Admin Panel's ModifierSetsPage functionality & APIs.
 */
(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;

  if (!Portal.initPage('modifier-sets')) return;

  var state = {
    page: 1,
    limit: 20,
    search: '',
    status: '',
    total: 0,
    totalPages: 1,
  };

  var sets = [];
  var editingId = null;
  var modalOpenSeq = 0;
  var searchDebounce = null;

  var host = document.getElementById('table-host');
  var paginationHost = document.getElementById('pagination-host');
  var alertBox = document.getElementById('modal-alert');

  function formatMoney(v) {
    return '₹' + (parseFloat(v) || 0).toFixed(2);
  }

  function statusBadge(status) {
    var active = status !== 'Inactive';
    return '<span class="badge ' + (active ? 'badge-active' : 'badge-inactive') +
      '"><span class="dot"></span>' + (active ? 'Active' : 'Inactive') + '</span>';
  }

  function renderStats(stats) {
    document.getElementById('stat-total').textContent = stats && stats.total !== undefined ? stats.total : state.total;
    document.getElementById('stat-active').textContent = stats && stats.active !== undefined ? stats.active : '—';
    document.getElementById('stat-inactive').textContent = stats && stats.inactive !== undefined ? stats.inactive : '—';
  }

  function pageWindow(current, total) {
    var pages = [];
    for (var p = 1; p <= total; p++) {
      if (p === 1 || p === total || (p >= current - 2 && p <= current + 2)) pages.push(p);
    }
    return pages;
  }

  function renderPagination() {
    if (state.totalPages <= 1) {
      paginationHost.innerHTML = '';
      return;
    }
    var from = (state.page - 1) * state.limit + 1;
    var to = Math.min(state.page * state.limit, state.total);
    var btns = '<button class="pagination-btn" data-page="' + (state.page - 1) + '"' +
      (state.page <= 1 ? ' disabled' : '') + '>&#8592; Prev</button>';
    pageWindow(state.page, state.totalPages).forEach(function (p, idx, arr) {
      if (idx > 0 && p - arr[idx - 1] > 1) btns += '<span class="pagination-ellipsis">…</span>';
      btns += '<button class="pagination-btn' + (p === state.page ? ' active' : '') + '" data-page="' + p + '">' + p + '</button>';
    });
    btns += '<button class="pagination-btn" data-page="' + (state.page + 1) + '"' +
      (state.page >= state.totalPages ? ' disabled' : '') + '>Next &#8594;</button>';

    paginationHost.innerHTML =
      '<div class="pagination-wrap">' +
        '<span class="pagination-info">Showing ' + from + '–' + to + ' of ' + state.total + ' modifier sets</span>' +
        '<div class="pagination-controls">' + btns + '</div>' +
      '</div>';

    paginationHost.querySelectorAll('[data-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        var p = parseInt(btn.getAttribute('data-page'), 10);
        if (p < 1 || p > state.totalPages) return;
        state.page = p;
        loadSets();
      });
    });
  }

  function renderTable() {
    if (state.total === 0 && !state.search && !state.status) {
      host.innerHTML =
        '<div class="state"><h4>No Modifier Sets found</h4>' +
        '<p>Click <strong>+ Add Modifier Set</strong> to group modifiers and link them to products.</p></div>';
      paginationHost.innerHTML = '';
      return;
    }

    if (sets.length === 0) {
      host.innerHTML =
        '<div class="state"><h4>No matches</h4><p>No Modifier Sets match your current search or filter.</p></div>';
      paginationHost.innerHTML = '';
      return;
    }

    host.innerHTML =
      '<div class="table-wrap"><table><thead><tr>' +
        '<th>Modifier Set Name</th><th>Min / Max Limits</th><th>Assigned Products</th>' +
        '<th>Modifiers Included</th><th>Status</th><th class="actions-col">Actions</th>' +
      '</tr></thead><tbody>' +
      sets.map(function (ms) {
        var prods = ms.products || [];
        var mods = ms.modifiers || [];

        var prodChips = prods.length === 0
          ? '<span style="color:#94a3b8;font-size:12px;">No products linked</span>'
          : '<div class="mod-chip-list">' +
              prods.slice(0, 4).map(function (p) {
                return '<span class="mod-chip">' + escapeHtml(p.name) + '</span>';
              }).join('') +
              (prods.length > 4 ? '<span class="mod-chip">+' + (prods.length - 4) + ' more</span>' : '') +
            '</div>';

        var modChips =
          '<div class="mod-chip-list">' +
            mods.slice(0, 4).map(function (m) {
              return '<span class="mod-chip price-chip">' + escapeHtml(m.name) + ' (+' + escapeHtml(formatMoney(m.price)) + ')</span>';
            }).join('') +
            (mods.length > 4 ? '<span class="mod-chip">+' + (mods.length - 4) + ' more</span>' : '') +
          '</div>';

        return '<tr>' +
          '<td><div class="cell-strong">' + escapeHtml(ms.name) + '</div>' +
            ((ms.locations || ms.location_ids) ? '<div style="margin-top:4px;">' + Portal.renderLocationBadges(ms, 2) + '</div>' : '') +
          '</td>' +
          '<td><span class="badge badge-primary">Min ' + ms.min_selection + ' · Max ' + ms.max_selection + '</span></td>' +
          '<td>' + prodChips + '</td>' +
          '<td>' + modChips + '</td>' +
          '<td>' + statusBadge(ms.status) + '</td>' +
          '<td class="actions-col"><div class="row-actions">' +
            '<button class="btn-link edit" data-act="edit" data-id="' + ms.id + '">Edit</button>' +
            '<button class="btn-link danger" data-act="delete" data-id="' + ms.id + '">Delete</button>' +
          '</div></td>' +
        '</tr>';
      }).join('') +
      '</tbody></table></div>';

    renderPagination();
  }

  function loadSets() {
    host.innerHTML = '<div class="state"><div class="spinner"></div><p>Loading modifier sets…</p></div>';
    paginationHost.innerHTML = '';
    var qs = new URLSearchParams({
      page: String(state.page),
      limit: String(state.limit),
    });
    if (state.search) qs.set('search', state.search);
    if (state.status) qs.set('status', state.status);

    return Api.get('/api/modifier-sets?' + qs.toString())
      .then(function (res) {
        sets = res.modifier_sets || [];
        state.total = res.total || 0;
        state.totalPages = res.totalPages || 1;
        renderStats(res.stats);
        renderTable();
      })
      .catch(function (err) {
        host.innerHTML = '<div class="state"><h4>Could not load modifier sets</h4><p>' +
          escapeHtml(err.message) + '</p></div>';
      });
  }

  /**
   * Reusable on-demand search & selection controller for Assign Products and Select Modifiers.
   * Never fetches or displays all items when the search box is empty.
   */
  function createPickerSearch(cfg) {
    var selectedIds = [];
    var itemCache = {};
    var results = [];
    var query = '';
    var searching = false;
    var searchErr = '';
    var reqSeq = 0;
    var debounceTimer = null;

    var headingEl = document.getElementById(cfg.headingId);
    var chipsEl = document.getElementById(cfg.chipsId);
    var searchEl = document.getElementById(cfg.searchInputId);
    var clearSearchEl = document.getElementById(cfg.clearSearchBtnId);
    var listEl = document.getElementById(cfg.listId);
    var selectFilteredEl = document.getElementById(cfg.selectFilteredBtnId);
    var clearAllEl = document.getElementById(cfg.clearAllBtnId);

    function cacheItems(items) {
      if (!Array.isArray(items)) return;
      items.forEach(function (item) {
        if (item && item.id != null) {
          itemCache[Number(item.id)] = item;
        }
      });
    }

    function addUniqueIds(ids) {
      if (!Array.isArray(ids)) return;
      ids.forEach(function (raw) {
        var id = Number(raw);
        if (id > 0 && selectedIds.indexOf(id) < 0) selectedIds.push(id);
      });
    }

    function setClearSearchVisible() {
      if (!clearSearchEl) return;
      if (query.length > 0) clearSearchEl.classList.add('show');
      else clearSearchEl.classList.remove('show');
    }

    function render() {
      headingEl.textContent = cfg.formatHeading(selectedIds.length);
      if (clearAllEl) clearAllEl.style.display = selectedIds.length > 0 ? 'inline-block' : 'none';
      if (selectFilteredEl) selectFilteredEl.style.display = results.length > 0 ? 'inline-block' : 'none';
      setClearSearchVisible();

      chipsEl.innerHTML = selectedIds.map(function (id) {
        return cfg.renderChip(itemCache[Number(id)] || null, id);
      }).join('');

      var trimmed = query.trim();
      if (!trimmed) {
        listEl.innerHTML =
          '<div style="padding:14px;text-align:center;color:#94a3b8;font-size:12.5px;">' +
            escapeHtml(cfg.emptyPrompt) +
          '</div>';
        return;
      }
      if (searching) {
        listEl.innerHTML =
          '<div style="padding:14px;text-align:center;color:#64748b;font-size:12.5px;">' +
            escapeHtml(cfg.searchingLabel) +
          '</div>';
        return;
      }
      if (searchErr) {
        listEl.innerHTML =
          '<div style="padding:14px;text-align:center;color:#b91c1c;font-size:12.5px;">' +
            escapeHtml(searchErr) +
          '</div>';
        return;
      }
      if (results.length === 0) {
        listEl.innerHTML =
          '<div style="padding:14px;text-align:center;color:#94a3b8;font-size:12.5px;">' +
            'No matches found for &ldquo;' + escapeHtml(trimmed) + '&rdquo;.' +
          '</div>';
        return;
      }

      listEl.innerHTML = results.map(function (item) {
        var checked = selectedIds.indexOf(Number(item.id)) >= 0;
        return cfg.renderRow(item, checked);
      }).join('');
    }

    function runSearch(rawValue) {
      clearTimeout(debounceTimer);
      query = rawValue || '';
      var trimmed = query.trim();
      var currentSeq = ++reqSeq;

      if (!trimmed) {
        results = [];
        searching = false;
        searchErr = '';
        render();
        return;
      }

      searching = true;
      searchErr = '';
      render();

      debounceTimer = setTimeout(function () {
        cfg.fetchMatches(trimmed)
          .then(function (items) {
            if (currentSeq !== reqSeq) return;
            var list = Array.isArray(items) ? items : [];
            cacheItems(list);
            results = list;
            searching = false;
            render();
          })
          .catch(function (err) {
            if (currentSeq !== reqSeq) return;
            results = [];
            searching = false;
            searchErr = (err && err.message) || 'Search failed. Please try again.';
            render();
          });
      }, 250);
    }

    function reset(initialIds, initialItems) {
      clearTimeout(debounceTimer);
      reqSeq += 1;
      query = '';
      results = [];
      searching = false;
      searchErr = '';
      if (searchEl) searchEl.value = '';
      selectedIds = [];
      cacheItems(initialItems);
      addUniqueIds(initialIds);
      render();
    }

    // Bind DOM events cleanly once per picker instance
    searchEl.addEventListener('input', function (e) {
      runSearch(e.target.value || '');
    });

    if (clearSearchEl) {
      clearSearchEl.addEventListener('click', function () {
        searchEl.value = '';
        runSearch('');
        searchEl.focus();
      });
    }

    if (selectFilteredEl) {
      selectFilteredEl.addEventListener('click', function () {
        cacheItems(results);
        addUniqueIds(results.map(function (item) { return item.id; }));
        render();
        if (typeof cfg.onChange === 'function') cfg.onChange();
      });
    }

    if (clearAllEl) {
      clearAllEl.addEventListener('click', function () {
        selectedIds = [];
        render();
        if (typeof cfg.onChange === 'function') cfg.onChange();
      });
    }

    chipsEl.addEventListener('click', function (e) {
      var chip = e.target.closest('[' + cfg.removeAttr + ']');
      if (!chip) return;
      var id = Number(chip.getAttribute(cfg.removeAttr));
      selectedIds = selectedIds.filter(function (x) { return x !== id; });
      render();
      if (typeof cfg.onChange === 'function') cfg.onChange();
    });

    listEl.addEventListener('change', function (e) {
      var rawId = e.target.getAttribute(cfg.toggleAttr);
      if (!rawId) return;
      var id = Number(rawId);
      if (e.target.checked) {
        if (selectedIds.indexOf(id) < 0) selectedIds.push(id);
      } else {
        selectedIds = selectedIds.filter(function (x) { return x !== id; });
      }
      render();
      if (typeof cfg.onChange === 'function') cfg.onChange();
    });

    return {
      reset: reset,
      getSelectedIds: function () { return selectedIds.slice(); },
    };
  }

  var productPicker = createPickerSearch({
    headingId: 'selected-products-heading',
    chipsId: 'selected-product-chips',
    searchInputId: 'product-picker-search',
    clearSearchBtnId: 'btn-clear-product-search',
    listId: 'product-picker-list',
    selectFilteredBtnId: 'btn-select-filtered-products',
    clearAllBtnId: 'btn-clear-products',
    removeAttr: 'data-remove-pid',
    toggleAttr: 'data-toggle-pid',
    emptyPrompt: 'Type a product name, category, or SKU above to search and assign products.',
    searchingLabel: 'Searching products…',
    formatHeading: function (count) {
      return 'Assign Products (' + count + ' selected)';
    },
    renderChip: function (p, pid) {
      return '<span class="mod-chip removable" data-remove-pid="' + pid + '" title="Click to remove">' +
        escapeHtml(p ? p.name : 'Product #' + pid) +
        '<button type="button" class="mod-chip-remove" aria-label="Remove product">&times;</button>' +
      '</span>';
    },
    renderRow: function (p, checked) {
      var metaParts = [];
      if (p.category_name) metaParts.push(p.category_name);
      if (p.sku) metaParts.push('SKU: ' + p.sku);
      return '<label class="mod-selector-row' + (checked ? ' selected' : '') + '">' +
        '<span class="mod-selector-row-left">' +
          '<input type="checkbox" data-toggle-pid="' + p.id + '"' + (checked ? ' checked' : '') + ' />' +
          '<span><span class="mod-selector-name">' + escapeHtml(p.name) + '</span>' +
            (metaParts.length ? '<span class="mod-selector-meta"> · ' + escapeHtml(metaParts.join(' · ')) + '</span>' : '') +
          '</span>' +
        '</span>' +
        '<span class="mod-selector-meta">' + escapeHtml(formatMoney(p.price)) + '</span>' +
      '</label>';
    },
    fetchMatches: function (trimmed) {
      var qs = new URLSearchParams({
        search: trimmed,
        product_type_not: 'combo',
        limit: '100',
      });
      return Api.get('/api/products?' + qs.toString()).then(function (res) {
        return (res.products || []).filter(function (p) {
          return p.product_type !== 'combo';
        });
      });
    },
    onChange: function () { syncSetMasterAutoCheck(); },
  });

  var modifierPicker = createPickerSearch({
    headingId: 'selected-modifiers-heading',
    chipsId: 'selected-modifier-chips',
    searchInputId: 'modifier-picker-search',
    clearSearchBtnId: 'btn-clear-modifier-search',
    listId: 'modifier-picker-list',
    selectFilteredBtnId: 'btn-select-filtered-modifiers',
    clearAllBtnId: 'btn-clear-modifiers',
    removeAttr: 'data-remove-mid',
    toggleAttr: 'data-toggle-mid',
    emptyPrompt: 'Type a modifier name above to search and select modifiers.',
    searchingLabel: 'Searching modifiers…',
    formatHeading: function (count) {
      return 'Select Modifiers * (' + count + ' selected)';
    },
    renderChip: function (m, mid) {
      var label = m ? (m.name + ' (+' + formatMoney(m.price) + ')') : ('Modifier #' + mid);
      return '<span class="mod-chip price-chip" style="cursor:pointer;" data-remove-mid="' + mid + '" title="Click to remove">' +
        escapeHtml(label) +
        '<button type="button" class="mod-chip-remove" aria-label="Remove modifier">&times;</button>' +
      '</span>';
    },
    renderRow: function (m, checked) {
      return '<label class="mod-selector-row' + (checked ? ' selected' : '') + '">' +
        '<span class="mod-selector-row-left">' +
          '<input type="checkbox" data-toggle-mid="' + m.id + '"' + (checked ? ' checked' : '') + ' />' +
          '<span class="mod-selector-name">' + escapeHtml(m.name) +
            (m.status === 'Inactive' ? ' <span class="badge badge-inactive" style="margin-left:6px;">Inactive</span>' : '') +
          '</span>' +
        '</span>' +
        '<span class="mod-chip price-chip">+' + escapeHtml(formatMoney(m.price)) + '</span>' +
      '</label>';
    },
    fetchMatches: function (trimmed) {
      var qs = new URLSearchParams({
        search: trimmed,
        limit: '100',
      });
      return Api.get('/api/modifiers?' + qs.toString()).then(function (res) {
        return res.modifiers || [];
      });
    },
    onChange: function () { syncSetMasterAutoCheck(); },
  });

  function showAlert(msg) {
    alertBox.textContent = msg;
    alertBox.className = 'alert alert-error show';
  }

  function clearAlert() {
    alertBox.className = 'alert alert-error';
  }

  var setLocPicker = null;

  var editingLoc = null;
  var initialSetMasterJson = '';
  var setMasterToggle = document.getElementById('set_update_master');
  function setMasterSnapshot() {
    var prodIds = productPicker.getSelectedIds().slice().sort(function (a, b) { return a - b; });
    var modIds = modifierPicker.getSelectedIds().slice().sort(function (a, b) { return a - b; });
    return JSON.stringify({
      name: String(document.getElementById('set_name').value || '').trim(),
      product_ids: prodIds,
      modifier_ids: modIds,
    });
  }
  function syncSetMasterAutoCheck() {
    if (!editingLoc || !setMasterToggle) return;
    setMasterToggle.checked = setMasterSnapshot() !== initialSetMasterJson;
  }
  function syncSetMasterLockState() {
    document.getElementById('set_name').disabled = false;
    var pSearch = document.getElementById('product-picker-search');
    var mSearch = document.getElementById('modifier-picker-search');
    if (pSearch) pSearch.disabled = false;
    if (mSearch) mSearch.disabled = false;
  }
  document.getElementById('set_name').addEventListener('input', syncSetMasterAutoCheck);

  function applyModalData(source, locationObj) {
    editingId = source ? source.id : null;
    editingLoc = locationObj || null;
    var eff = (source && locationObj)
      ? Portal.getEffectiveValuesForLocation(source, locationObj.id)
      : source;

    document.getElementById('modal-title').textContent =
      eff ? ('Edit Modifier Set' + (locationObj ? ' — ' + locationObj.name : '')) : 'Add Modifier Set';
    document.getElementById('modal-save').textContent = eff ? 'Save Changes' : 'Create Modifier Set';
    document.getElementById('set_name').value = eff ? (eff.name || '') : '';
    document.getElementById('set_status').value = eff && eff.status === 'Inactive' ? 'Inactive' : 'Active';
    document.getElementById('set_min').value = eff && eff.min_selection !== undefined ? String(eff.min_selection) : '0';
    document.getElementById('set_max').value = eff && eff.max_selection !== undefined ? String(eff.max_selection) : '1';
    clearAlert();
    Portal.renderEditingLocationBanner('set-edit-loc-banner', editingLoc);

    productPicker.reset(
      source && Array.isArray(source.product_ids) ? source.product_ids : [],
      source && Array.isArray(source.products) ? source.products : []
    );
    modifierPicker.reset(
      source && Array.isArray(source.modifier_ids) ? source.modifier_ids : [],
      source && Array.isArray(source.modifiers) ? source.modifiers : []
    );

    var masterWrap = document.getElementById('set-update-master-wrap');
    var locPickerEl = document.getElementById('modifier-set-location-picker');
    syncSetMasterLockState();
    if (editingLoc) {
      initialSetMasterJson = setMasterSnapshot();
      if (masterWrap) masterWrap.style.display = '';
      if (setMasterToggle) setMasterToggle.checked = false;
      setLocPicker = null;
      if (locPickerEl) {
        locPickerEl.innerHTML = '';
        locPickerEl.style.display = 'none';
      }
    } else {
      initialSetMasterJson = '';
      if (masterWrap) masterWrap.style.display = 'none';
      if (locPickerEl) locPickerEl.style.display = '';
      setLocPicker = Portal.LocationPicker.mount('modifier-set-location-picker', {
        mode: 'multi',
        includeInactive: Boolean(source),
        selectedIds: source ? (source.location_ids || (source.location_id ? [source.location_id] : [])) : undefined,
        label: 'Visible in Locations *',
      });
    }
    Portal.openModal('modifier-set-modal');
    document.getElementById('set_name').focus();
  }

  function openModalForLocation(ms, loc) {
    var openSeq = ++modalOpenSeq;
    Api.get('/api/modifier-sets/' + ms.id, { locationId: loc.id })
      .then(function (res) {
        if (openSeq !== modalOpenSeq) return;
        applyModalData(res && res.modifier_set ? res.modifier_set : ms, loc);
      })
      .catch(function () {
        if (openSeq !== modalOpenSeq) return;
        applyModalData(ms, loc);
      });
  }

  function openModal(ms) {
    if (!ms) {
      applyModalData(null, null);
      return;
    }

    var MOD_SET_FIELDS = [
      { name: 'min_selection', label: 'Min Selection', type: 'number', min: 0, step: 1, defaultValue: 0 },
      { name: 'max_selection', label: 'Max Selection', type: 'number', min: 1, step: 1, defaultValue: 1 },
      { name: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], defaultValue: 'Active' },
    ];

    Portal.LocationEditSelector.open({
      entityTitle: 'Edit Modifier Set — ' + (ms.name || ''),
      record: ms,
      fields: MOD_SET_FIELDS,
      getBaseValues: function (rec, srcLocId) {
        var eff = Portal.getEffectiveValuesForLocation(rec, srcLocId);
        return {
          min_selection: eff.min_selection !== undefined ? eff.min_selection : 0,
          max_selection: eff.max_selection !== undefined ? eff.max_selection : 1,
          status: eff.status === 'Inactive' ? 'Inactive' : 'Active',
        };
      },
      getLocationSummary: function (loc, ov) {
        var eff = ov || ms;
        return 'Min: ' + (eff.min_selection ?? 0) + ' / Max: ' + (eff.max_selection ?? 1) + ' • ' + (eff.status || 'Active');
      },
      validateCustomValues: function (vals, loc) {
        var mn = Number(vals.min_selection);
        var mx = Number(vals.max_selection);
        if (!Number.isInteger(mn) || mn < 0) return loc.name + ': Min Selection must be >= 0.';
        if (!Number.isInteger(mx) || mx < 1) return loc.name + ': Max Selection must be >= 1.';
        if (mn > mx) return loc.name + ': Min Selection cannot exceed Max Selection.';
        return null;
      },
      onSelectLocation: function (loc) {
        openModalForLocation(ms, loc);
      },
      onAssignLocations: function (assignments, sourceLocId) {
        return Api.put('/api/modifier-sets/' + ms.id, {
          edit_scope: 'assign_locations',
          source_location_id: sourceLocId,
          new_location_assignments: assignments,
        }).then(function () {
          toast('Modifier Set assigned to selected location(s).');
          return loadSets();
        });
      },
    });
  }

  function closeModal() {
    modalOpenSeq += 1;
    Portal.closeModal('modifier-set-modal');
    editingId = null;
    editingLoc = null;
    productPicker.reset([], []);
    modifierPicker.reset([], []);
  }

  function submit(event) {
    event.preventDefault();
    clearAlert();

    var cleanName = String(document.getElementById('set_name').value || '').trim();
    var statusVal = document.getElementById('set_status').value === 'Inactive' ? 'Inactive' : 'Active';
    var minRaw = String(document.getElementById('set_min').value || '').trim();
    var maxRaw = String(document.getElementById('set_max').value || '').trim();
    var minVal = Number(minRaw);
    var maxVal = Number(maxRaw);
    var selectedProductIds = productPicker.getSelectedIds();
    var selectedModifierIds = modifierPicker.getSelectedIds();
    var masterChanged = Boolean(editingLoc && (setMasterSnapshot() !== initialSetMasterJson));
    var isMasterAllowed = !editingLoc || masterChanged || Boolean(setMasterToggle && setMasterToggle.checked);

    if (isMasterAllowed && !cleanName) {
      showAlert('Modifier Set Name is required.');
      return;
    }
    if (!minRaw || !Number.isInteger(minVal) || minVal < 0) {
      showAlert('Minimum Selection must be a whole number >= 0.');
      return;
    }
    if (!maxRaw || !Number.isInteger(maxVal) || maxVal < 1) {
      showAlert('Maximum Selection must be a whole number >= 1.');
      return;
    }
    if (minVal > maxVal) {
      showAlert('Minimum Selection cannot be greater than Maximum Selection.');
      return;
    }
    if (isMasterAllowed && selectedModifierIds.length === 0) {
      showAlert('Select at least 1 modifier for this Modifier Set.');
      return;
    }
    var locErr = (!editingLoc && setLocPicker) ? setLocPicker.validate() : null;
    if (locErr) {
      showAlert(locErr);
      return;
    }

    var wasEdit = !!editingId;
    var saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    var payload;
    var reqOpts;
    if (wasEdit && editingLoc) {
      payload = {
        edit_scope: 'location',
        location_id: editingLoc.id,
        status: statusVal,
        min_selection: minVal,
        max_selection: maxVal,
      };
      if (isMasterAllowed) {
        payload.update_master = true;
        payload.name = cleanName;
        payload.product_ids = selectedProductIds;
        payload.modifier_ids = selectedModifierIds;
      }
      reqOpts = { locationId: editingLoc.id };
    } else {
      payload = {
        name: cleanName,
        status: statusVal,
        min_selection: minVal,
        max_selection: maxVal,
        product_ids: selectedProductIds,
        modifier_ids: selectedModifierIds,
        location_ids: setLocPicker ? setLocPicker.getSelectedIds() : undefined,
      };
    }

    var req = wasEdit
      ? Api.put('/api/modifier-sets/' + editingId, payload, reqOpts)
      : Api.post('/api/modifier-sets', payload);

    req
      .then(function () {
        toast(wasEdit ? 'Modifier Set updated successfully.' : 'Modifier Set created successfully.');
        closeModal();
        if (!wasEdit) state.page = 1;
        return loadSets();
      })
      .catch(function (err) {
        showAlert(err.message || 'Failed to save Modifier Set.');
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = editingId ? 'Save Changes' : 'Create Modifier Set';
      });
  }

  function remove(ms) {
    var linkedCount = (ms.products || []).length;
    var msg = linkedCount > 0
      ? 'This Modifier Set is currently linked to ' + linkedCount + ' product(s). Deleting it removes those product links for future orders while preserving all past orders and reports.'
      : 'Deleting this Modifier Set preserves all past orders and reports unchanged.';

    Portal.confirmAction({
      title: 'Delete "' + ms.name + '"?',
      message: msg,
      confirmLabel: 'Delete Modifier Set',
      danger: true,
    }).then(function (ok) {
      if (!ok) return;
      Api.del('/api/modifier-sets/' + ms.id)
        .then(function () {
          toast('Modifier Set deleted successfully.');
          return loadSets();
        })
        .catch(function (err) {
          toast(err.message || 'Failed to delete Modifier Set.', 'error');
        });
    });
  }

  host.addEventListener('click', function (event) {
    var target = event.target.closest ? event.target.closest('[data-act]') : null;
    if (!target) return;
    var act = target.getAttribute('data-act');
    if (!act) return;
    var id = parseInt(target.getAttribute('data-id'), 10);
    var ms = sets.filter(function (s) { return s.id === id; })[0];
    if (!ms) return;
    if (act === 'edit') openModal(ms);
    else if (act === 'delete') remove(ms);
  });

  document.getElementById('add-btn').addEventListener('click', function () {
    openModal(null);
  });
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modifier-set-form').addEventListener('submit', submit);
  Portal.bindModalDismiss('modifier-set-modal', closeModal);

  document.getElementById('status-filter').addEventListener('change', function (e) {
    state.status = e.target.value;
    state.page = 1;
    loadSets();
  });

  document.getElementById('search').addEventListener('input', function (e) {
    clearTimeout(searchDebounce);
    var term = e.target.value.trim();
    searchDebounce = setTimeout(function () {
      state.search = term;
      state.page = 1;
      loadSets();
    }, 250);
  });

  loadSets();

  window.addEventListener('portal:location-change', function () {
    state.page = 1;
    loadSets();
  });
})();
