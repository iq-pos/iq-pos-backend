/* Business Settings: Tax, Payments, Round-Off */
(function () {
  'use strict';

  // Guard: redirect to login if not an Admin, draw sidebar.
  var user = Portal.initPage('business-settings');
  if (!user) return;

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;
  var openModal = Portal.openModal;
  var closeModal = Portal.closeModal;
  var bindDismiss = Portal.bindModalDismiss;
  var confirmAction = Portal.confirmAction;

  var API_SETTINGS = '/api/settings';
  var API_PAYMENTS = '/api/payment-methods';
  var API_TAXES = '/api/taxes';
  var API_TAX_GROUPS = '/api/taxes/groups';
  var API_TAX_ACTIVE_GROUP = '/api/taxes/active-group';
  var API_COMMISSION_CONFIG = '/api/sales-commission/config';
  var taxesList = [];
  var taxGroupsList = [];
  var activeTaxGroupId = null;

  // Extract business_id from URL query params or session user
  var urlParams = new URLSearchParams(window.location.search);
  var urlBizId = urlParams.get('business_id') || urlParams.get('businessId');
  var sessionUser = (Portal.Session && Portal.Session.user) ? Portal.Session.user() : null;
  var businessId = urlBizId || (user && user.business_id) || (sessionUser && sessionUser.business_id) || '';

  // Synchronize URL query parameter with business_id if present but not in URL
  if (businessId && !urlParams.get('business_id')) {
    try {
      var initialUrl = new URL(window.location.href);
      initialUrl.searchParams.set('business_id', businessId);
      window.history.replaceState({}, '', initialUrl.toString());
    } catch (_) { }
  }

  function withBizQuery(path) {
    if (!businessId) return path;
    var sep = path.indexOf('?') !== -1 ? '&' : '?';
    return path + sep + 'business_id=' + encodeURIComponent(businessId);
  }

  // ══════════════════════════════════════════════════════════
  // TAB NAVIGATION
  // ══════════════════════════════════════════════════════════
  var tabButtons = document.querySelectorAll('.settings-tab');
  var tabPanes = {
    tax: document.getElementById('tab-pane-tax'),
    'pending-train': document.getElementById('tab-pane-pending-train'),
    payments: document.getElementById('tab-pane-payments'),
    roundoff: document.getElementById('tab-pane-roundoff'),
    points: document.getElementById('tab-pane-points'),
    commission: document.getElementById('tab-pane-commission'),
  };

  function switchTab(tabKey) {
    if (!tabPanes[tabKey]) tabKey = 'tax';

    tabButtons.forEach(function (btn) {
      if (btn.getAttribute('data-tab') === tabKey) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });

    Object.keys(tabPanes).forEach(function (key) {
      if (key === tabKey) {
        tabPanes[key].classList.add('active');
      } else {
        tabPanes[key].classList.remove('active');
      }
    });

    // Update URL hash/query without page reload
    try {
      var url = new URL(window.location.href);
      url.searchParams.set('tab', tabKey);
      if (businessId && !url.searchParams.get('business_id')) {
        url.searchParams.set('business_id', businessId);
      }
      window.history.replaceState({}, '', url.toString());
    } catch (_) { }

    if (tabKey === 'tax') {
      fetchTaxSettings();
      if (typeof fetchMultiTaxData === 'function') {
        fetchMultiTaxData();
      }
    }
  }

  tabButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      switchTab(btn.getAttribute('data-tab'));
    });
  });

  // Check URL params on initial load
  var initialTab = 'tax';
  try {
    var params = new URLSearchParams(window.location.search);
    if (params.get('tab') && tabPanes[params.get('tab')]) {
      initialTab = params.get('tab');
    }
  } catch (e) { }

  switchTab(initialTab);

  // ══════════════════════════════════════════════════════════
  // 1. TAX CONFIGURATION
  // ══════════════════════════════════════════════════════════
  var taxInput = document.getElementById('tax-percentage-input');
  var activeTaxGroupSelect = document.getElementById('active-tax-group-select');
  var taxForm = document.getElementById('tax-form');
  var btnSaveTax = document.getElementById('btn-save-tax');
  var productBasedTaxWrap = document.getElementById('product-based-tax-wrap');
  var productBasedTaxToggle = document.getElementById('product-based-tax-toggle');
  var productBasedTaxStateLabel = document.getElementById('product-based-tax-state-label');
  var taxModeSummary = document.getElementById('tax-mode-summary');
  var productBasedTaxAllowed = false;
  var productBasedTaxEnabled = false;

  function renderProductBasedTaxControl() {
    if (!productBasedTaxWrap) return;
    if (!productBasedTaxAllowed) {
      productBasedTaxWrap.style.display = 'none';
      return;
    }
    productBasedTaxWrap.style.display = 'block';
    if (productBasedTaxToggle) {
      productBasedTaxToggle.checked = Boolean(productBasedTaxEnabled);
    }
    if (productBasedTaxStateLabel) {
      productBasedTaxStateLabel.textContent = productBasedTaxEnabled ? 'Enabled' : 'Disabled';
    }
    if (taxModeSummary) {
      var hasGroup = activeTaxGroupSelect ? Boolean(activeTaxGroupSelect.value) : Boolean(activeTaxGroupId);
      var modeText = hasGroup
        ? (productBasedTaxEnabled ? 'Active Mode: Tax Group + Product-Based Tax' : 'Active Mode: Tax Group Only')
        : (productBasedTaxEnabled ? 'Active Mode: Overall Tax + Product-Based Tax' : 'Active Mode: Overall Tax Only');
      taxModeSummary.textContent = modeText;
    }
  }

  if (productBasedTaxToggle) {
    productBasedTaxToggle.addEventListener('change', function () {
      productBasedTaxEnabled = Boolean(productBasedTaxToggle.checked);
      renderProductBasedTaxControl();
    });
  }
  if (activeTaxGroupSelect) {
    activeTaxGroupSelect.addEventListener('change', function () {
      renderProductBasedTaxControl();
    });
  }

    function renderActiveTaxGroupSelect() {
      if (!activeTaxGroupSelect) return;
      var html = '<option value="">-- Use Default Single Tax Rate (No Group) --</option>';
      (taxGroupsList || []).forEach(function (g) {
        if (g.status === 'Inactive' && Number(g.id) !== Number(activeTaxGroupId)) return;
        var totalPct = Number(g.total_percentage || 0).toFixed(2);
        var count = (g.taxes || []).length;
        html += '<option value="' + g.id + '">' + escapeHtml(g.name) + ' (' + totalPct + '% · ' + count + ' tax' + (count === 1 ? '' : 'es') + ')</option>';
      });
      activeTaxGroupSelect.innerHTML = html;
      activeTaxGroupSelect.value = activeTaxGroupId ? String(activeTaxGroupId) : '';
    }

    function loadTaxSettings(data) {
      var raw = null;
      if (data !== null && data !== undefined) {
        if (typeof data === 'number' || typeof data === 'string') {
          raw = data;
        } else if (data.tax_percentage !== undefined) {
          raw = data.tax_percentage;
        } else if (data.settings && data.settings.tax_percentage !== undefined) {
          raw = data.settings.tax_percentage;
        }
      }
      if (raw === null || raw === undefined) {
        raw = '5.00';
      }
      var parsed = parseFloat(raw);
      taxInput.value = Number.isFinite(parsed) ? parsed.toFixed(2) : '5.00';
      if (data && typeof data === 'object' && data.active_tax_group_id !== undefined) {
        activeTaxGroupId = data.active_tax_group_id ? Number(data.active_tax_group_id) : null;
        renderTaxGroupsTable();
        renderActiveTaxGroupSelect();
      }
      if (data && typeof data === 'object') {
        if (data.product_based_tax_allowed !== undefined) {
          productBasedTaxAllowed = Boolean(data.product_based_tax_allowed);
          if (!productBasedTaxAllowed) productBasedTaxEnabled = false;
        }
        var rawEnabled = data.product_based_tax_enabled !== undefined
          ? data.product_based_tax_enabled
          : (data.settings ? data.settings.product_based_tax_enabled : undefined);
        if (rawEnabled !== undefined) {
          productBasedTaxEnabled = rawEnabled === true || rawEnabled === 1 || String(rawEnabled).toLowerCase() === 'true';
        }
        renderProductBasedTaxControl();
      }
    }

    function fetchTaxSettings() {
      return Api.get(withBizQuery(API_SETTINGS + '/tax'))
        .then(function (data) {
          if (data && data.success) {
            loadTaxSettings(data);
          }
        })
        .catch(function (err) {
          console.error('Failed to load tax settings from /api/settings/tax:', err);
        });
    }

    taxForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var val = parseFloat(taxInput.value);
      if (isNaN(val) || val < 0 || val > 100) {
        toast('Please enter a valid tax percentage between 0 and 100.', 'error');
        return;
      }

      var selectedGroupVal = activeTaxGroupSelect ? activeTaxGroupSelect.value : '';
      var nextActiveGroupId = selectedGroupVal ? Number(selectedGroupVal) : null;

      btnSaveTax.disabled = true;
      btnSaveTax.textContent = 'Saving…';

      var calls = [
        Api.post(withBizQuery(API_SETTINGS), {
          business_id: businessId,
          setting_key: 'tax_percentage',
          setting_value: val.toFixed(2),
        }),
        Api.post(withBizQuery(API_SETTINGS), {
          business_id: businessId,
          setting_key: 'active_tax_group_id',
          setting_value: nextActiveGroupId !== null ? String(nextActiveGroupId) : '',
        }),
      ];
      if (productBasedTaxAllowed) {
        calls.push(
          Api.post(withBizQuery(API_SETTINGS), {
            business_id: businessId,
            setting_key: 'product_based_tax_enabled',
            setting_value: productBasedTaxEnabled ? 'true' : 'false',
          })
        );
      }

      Promise.all(calls)
        .then(function (results) {
          var taxRes = results[0] || {};
          var groupRes = results[1] || {};
          var pTaxRes = results[2] || null;
          btnSaveTax.disabled = false;
          btnSaveTax.textContent = 'Save Tax Configuration';
          toast('Tax configuration saved successfully.', 'success');
          if (taxRes.value !== undefined) {
            loadTaxSettings(taxRes.value);
          }
          activeTaxGroupId = groupRes.active_tax_group_id ? Number(groupRes.active_tax_group_id) : null;
          if (pTaxRes && pTaxRes.product_based_tax_enabled !== undefined) {
            productBasedTaxEnabled = Boolean(pTaxRes.product_based_tax_enabled);
          }
          renderTaxGroupsTable();
          renderActiveTaxGroupSelect();
          renderProductBasedTaxControl();
        })
        .catch(function (err) {
          console.error(err);
          btnSaveTax.disabled = false;
          btnSaveTax.textContent = 'Save Tax Configuration';
          toast(err.message || 'Failed to save tax configuration.', 'error');
        });
    });

    // ──────────────────────────────────────────────────────────
    // 1B. MULTIPLE TAXES & TAX GROUPS MANAGEMENT
    // ──────────────────────────────────────────────────────────
    var taxesTbody = document.getElementById('taxes-tbody');
    var taxGroupsTbody = document.getElementById('tax-groups-tbody');
    var btnAddTax = document.getElementById('btn-add-tax');
    var btnAddTaxGroup = document.getElementById('btn-add-tax-group');

    // Individual Tax Modal elements
    var taxItemId = document.getElementById('tax-item-id');
    var taxItemTitle = document.getElementById('tax-item-modal-title');
    var taxItemName = document.getElementById('tax-item-name');
    var taxItemPct = document.getElementById('tax-item-percentage');
    var taxItemStatus = document.getElementById('tax-item-status');
    var taxItemErr = document.getElementById('tax-item-error');
    var btnSaveTaxItem = document.getElementById('btn-save-tax-item');

    // Tax Group Modal elements
    var taxGroupId = document.getElementById('tax-group-id');
    var taxGroupTitle = document.getElementById('tax-group-modal-title');
    var taxGroupName = document.getElementById('tax-group-name');
    var taxGroupDesc = document.getElementById('tax-group-desc');
    var taxGroupStatus = document.getElementById('tax-group-status');
    var taxGroupTaxesHost = document.getElementById('tax-group-taxes-list');
    var taxGroupTotalBadge = document.getElementById('tax-group-total-badge');
    var taxGroupErr = document.getElementById('tax-group-error');
    var btnSaveTaxGroup = document.getElementById('btn-save-tax-group');

    function fmtPct(v) {
      var n = parseFloat(v);
      if (!isFinite(n)) return '0';
      return String(parseFloat(n.toFixed(4)));
    }

    function showTaxErr(el, msg) {
      if (!el) return;
      el.textContent = msg;
      el.classList.add('show');
    }
    function clearTaxErr(el) {
      if (!el) return;
      el.textContent = '';
      el.classList.remove('show');
    }

    function fetchMultiTaxData() {
      return Api.get(withBizQuery(API_TAXES))
        .then(function (data) {
          taxesList = Array.isArray(data.taxes) ? data.taxes : [];
          taxGroupsList = Array.isArray(data.tax_groups) ? data.tax_groups : [];
          activeTaxGroupId = data.active_tax_group_id ? Number(data.active_tax_group_id) : null;
          if (data.product_based_tax_allowed !== undefined) {
            productBasedTaxAllowed = Boolean(data.product_based_tax_allowed);
            if (!productBasedTaxAllowed) productBasedTaxEnabled = false;
          }
          if (data.product_based_tax_enabled !== undefined) {
            var pv = data.product_based_tax_enabled;
            productBasedTaxEnabled = pv === true || pv === 1 || String(pv).toLowerCase() === 'true';
          }
          renderTaxesTable();
          renderTaxGroupsTable();
          renderActiveTaxGroupSelect();
          renderProductBasedTaxControl();
        })
        .catch(function (err) {
          console.error('fetchMultiTaxData error:', err);
          if (taxesTbody) taxesTbody.innerHTML = '<tr><td colspan="4" class="table-empty">' + escapeHtml(err.message || 'Failed to load taxes.') + '</td></tr>';
          if (taxGroupsTbody) taxGroupsTbody.innerHTML = '<tr><td colspan="4" class="table-empty">' + escapeHtml(err.message || 'Failed to load tax groups.') + '</td></tr>';
        });
    }

    var taxGroupLocPicker = null;
    var paymentLocPicker = null;

    function renderTaxesTable() {
      if (!taxesTbody) return;
      if (!taxesList.length) {
        taxesTbody.innerHTML = '<tr><td colspan="4" class="table-empty">No individual taxes created yet. Click <strong>+ Add Tax</strong> to add one.</td></tr>';
        return;
      }
      taxesTbody.innerHTML = taxesList.map(function (t) {
        var isActive = (t.status || 'Active') === 'Active';
        var badgeCls = isActive ? 'channel-both' : '';
        var badgeStyle = isActive ? '' : 'background:#f1f5f9;color:#64748b;border:1px solid #cbd5e1;';
        return (
          '<tr data-tax-id="' + t.id + '">' +
            '<td><strong>' + escapeHtml(t.name) + '</strong></td>' +
            '<td><strong>' + fmtPct(t.percentage) + '%</strong></td>' +
            '<td><span class="channel-badge ' + badgeCls + '" style="' + badgeStyle + '">' + escapeHtml(t.status || 'Active') + '</span></td>' +
            '<td style="text-align: right; white-space: nowrap;">' +
              '<button type="button" class="btn btn-secondary btn-sm" data-tax-act="edit" data-id="' + t.id + '">Edit</button> ' +
              '<button type="button" class="btn btn-danger btn-sm" data-tax-act="delete" data-id="' + t.id + '">Delete</button>' +
            '</td>' +
          '</tr>'
        );
      }).join('');
    }

    function renderTaxGroupsTable() {
      if (!taxGroupsTbody) return;
      if (!taxGroupsList.length) {
        taxGroupsTbody.innerHTML = '<tr><td colspan="4" class="table-empty">No tax groups created yet. Click <strong>+ Create Tax Group</strong> to combine taxes.</td></tr>';
        return;
      }
      taxGroupsTbody.innerHTML = taxGroupsList.map(function (g) {
        var pills = (g.taxes || []).map(function (tx) {
          return '<span class="channel-badge channel-pos" style="margin:2px 4px 2px 0;">' +
            escapeHtml(tx.name) + ' (' + fmtPct(tx.percentage) + '%)' +
            '</span>';
        }).join('');
        if (!pills) pills = '<span style="color:var(--text-light);font-size:12px;">No taxes linked</span>';
        var inactiveTag = (g.status === 'Inactive')
          ? ' <span class="badge-default" style="background:#fee2e2;color:#b91c1c;border-color:#fecaca;">Inactive</span>'
          : '';
        var isCurrentActive = activeTaxGroupId && Number(activeTaxGroupId) === Number(g.id);
        var activePill = isCurrentActive
          ? ' <span class="badge-default" style="background:#dcfce7;color:#15803d;border-color:#86efac;">Active for Carts</span>'
          : '';
        var locMeta = (g.locations || g.location_ids)
          ? '<div style="margin-top:4px;">' + Portal.renderLocationBadges(g, 2) + '</div>'
          : '';
        var activateBtn = (!isCurrentActive && (g.status || 'Active') === 'Active')
          ? '<button type="button" class="btn btn-primary btn-sm" data-group-act="activate" data-id="' + g.id + '">Set Active</button> '
          : '';
        return (
          '<tr data-group-id="' + g.id + '">' +
            '<td><strong>' + escapeHtml(g.name) + '</strong>' + activePill + inactiveTag +
              (g.description ? '<div style="font-size:11.5px;color:var(--text-med);margin-top:2px;">' + escapeHtml(g.description) + '</div>' : '') +
              locMeta +
            '</td>' +
            '<td><div style="display:flex;flex-wrap:wrap;align-items:center;">' + pills + '</div></td>' +
            '<td><strong>' + fmtPct(g.total_percentage) + '%</strong></td>' +
            '<td style="text-align: right; white-space: nowrap;">' +
              activateBtn +
              '<button type="button" class="btn btn-secondary btn-sm" data-group-act="edit" data-id="' + g.id + '">Edit</button> ' +
              '<button type="button" class="btn btn-danger btn-sm" data-group-act="delete" data-id="' + g.id + '">Delete</button>' +
            '</td>' +
          '</tr>'
        );
      }).join('');
    }

    var editingTaxGroupLocation = null;
    var taxGroupUpdateMasterCb = document.getElementById('tax-group-update-master');
    var taxGroupDefaultCb = document.getElementById('tax-group-is-default');
    var taxGroupDefaultWrap = document.getElementById('tax-group-default-wrap');
    var taxGroupMasterWrap = document.getElementById('tax-group-update-master-wrap');

    if (taxGroupUpdateMasterCb) {
      taxGroupUpdateMasterCb.addEventListener('change', function () {
        var locked = Boolean(editingTaxGroupLocation && !taxGroupUpdateMasterCb.checked);
        taxGroupName.disabled = locked;
        taxGroupDesc.disabled = locked;
        if (taxGroupTaxesHost) {
          var cbs = taxGroupTaxesHost.querySelectorAll('input.tg-tax-cb');
          for (var i = 0; i < cbs.length; i++) cbs[i].disabled = locked;
        }
      });
    }

    function openTaxModal(taxObj) {
      clearTaxErr(taxItemErr);
      if (taxObj) {
        taxItemTitle.textContent = 'Edit Tax';
        taxItemId.value = String(taxObj.id);
        taxItemName.value = taxObj.name || '';
        taxItemPct.value = fmtPct(taxObj.percentage);
        taxItemStatus.value = taxObj.status || 'Active';
      } else {
        taxItemTitle.textContent = 'Add Tax';
        taxItemId.value = '';
        taxItemName.value = '';
        taxItemPct.value = '';
        taxItemStatus.value = 'Active';
      }
      taxItemName.disabled = false;
      openModal('tax-item-modal');
      setTimeout(function () {
        if (taxItemName) taxItemName.focus();
      }, 60);
    }

    function renderGroupTaxCheckboxes(selectedIds) {
      if (!taxGroupTaxesHost) return;
      var selectedSet = {};
      (selectedIds || []).forEach(function (id) { selectedSet[String(id)] = true; });
      if (!taxesList.length) {
        taxGroupTaxesHost.innerHTML = '<div style="color:var(--text-med);font-size:12.5px;padding:4px;">No taxes available yet. Please create Individual Taxes first.</div>';
        updateGroupTotalBadge();
        return;
      }
      taxGroupTaxesHost.innerHTML = taxesList.map(function (t) {
        var checked = selectedSet[String(t.id)] ? ' checked' : '';
        var inactiveNote = (t.status === 'Inactive') ? ' <span style="color:#b45309;font-size:11px;">(Inactive)</span>' : '';
        return (
          '<label style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 8px;border-radius:6px;cursor:pointer;border:1px solid var(--border);background:var(--bg-card, #f9fafb);">' +
            '<span style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;">' +
              '<input type="checkbox" class="tg-tax-cb" value="' + t.id + '" data-pct="' + Number(t.percentage || 0) + '"' + checked + ' style="width:16px;height:16px;accent-color:var(--green);" />' +
              '<span>' + escapeHtml(t.name) + inactiveNote + '</span>' +
            '</span>' +
            '<span style="font-size:12.5px;font-weight:700;color:var(--green);">' + fmtPct(t.percentage) + '%</span>' +
          '</label>'
        );
      }).join('');
      updateGroupTotalBadge();
    }

    function updateGroupTotalBadge() {
      if (!taxGroupTotalBadge || !taxGroupTaxesHost) return;
      var cbs = taxGroupTaxesHost.querySelectorAll('input.tg-tax-cb:checked');
      var sum = 0;
      for (var i = 0; i < cbs.length; i++) {
        sum += parseFloat(cbs[i].getAttribute('data-pct')) || 0;
      }
      taxGroupTotalBadge.textContent = 'Total: ' + fmtPct(sum) + '%';
    }

    function openTaxGroupFormForLocation(groupObj, locationObj) {
      clearTaxErr(taxGroupErr);
      editingTaxGroupLocation = locationObj || null;
      var eff = (groupObj && locationObj)
        ? Portal.getEffectiveValuesForLocation(groupObj, locationObj.id)
        : groupObj;

      if (eff) {
        taxGroupTitle.textContent = 'Edit Tax Group' + (locationObj ? (' — ' + locationObj.name) : '');
        taxGroupId.value = String(groupObj.id);
        taxGroupName.value = eff.name || '';
        taxGroupDesc.value = eff.description || '';
        taxGroupStatus.value = eff.status || 'Active';
        renderGroupTaxCheckboxes(groupObj.tax_ids || (groupObj.taxes || []).map(function (tx) { return tx.id; }));
        if (taxGroupDefaultCb) {
          var isDef = Boolean(eff.is_default) ||
            (locationObj && Number(locationObj.id) === Number(Portal.Location.getHeaderValue()) && activeTaxGroupId && Number(activeTaxGroupId) === Number(groupObj.id));
          taxGroupDefaultCb.checked = isDef;
        }
      } else {
        taxGroupTitle.textContent = 'Create Tax Group';
        taxGroupId.value = '';
        taxGroupName.value = '';
        taxGroupDesc.value = '';
        taxGroupStatus.value = 'Active';
        renderGroupTaxCheckboxes([]);
        if (taxGroupDefaultCb) taxGroupDefaultCb.checked = false;
      }

      Portal.renderEditingLocationBanner('tax-group-edit-loc-banner', editingTaxGroupLocation);
      var pickerHost = document.getElementById('tax-group-location-picker');
      if (editingTaxGroupLocation) {
        if (taxGroupDefaultWrap) taxGroupDefaultWrap.style.display = '';
        if (taxGroupMasterWrap) taxGroupMasterWrap.style.display = '';
        if (taxGroupUpdateMasterCb) taxGroupUpdateMasterCb.checked = false;
        taxGroupName.disabled = true;
        taxGroupDesc.disabled = true;
        if (taxGroupTaxesHost) {
          var cbs = taxGroupTaxesHost.querySelectorAll('input.tg-tax-cb');
          for (var i = 0; i < cbs.length; i++) cbs[i].disabled = true;
        }
        taxGroupLocPicker = null;
        if (pickerHost) { pickerHost.innerHTML = ''; pickerHost.style.display = 'none'; }
      } else {
        if (taxGroupDefaultWrap) taxGroupDefaultWrap.style.display = 'none';
        if (taxGroupMasterWrap) taxGroupMasterWrap.style.display = 'none';
        taxGroupName.disabled = false;
        taxGroupDesc.disabled = false;
        if (taxGroupTaxesHost) {
          var cbsAll = taxGroupTaxesHost.querySelectorAll('input.tg-tax-cb');
          for (var j = 0; j < cbsAll.length; j++) cbsAll[j].disabled = false;
        }
        if (pickerHost) pickerHost.style.display = '';
        taxGroupLocPicker = Portal.LocationPicker.mount('tax-group-location-picker', {
          mode: 'multi',
          includeInactive: Boolean(groupObj),
          selectedIds: groupObj ? (groupObj.location_ids || (groupObj.location_id ? [groupObj.location_id] : [])) : undefined,
          label: 'Apply Tax Group in Locations',
        });
      }
      openModal('tax-group-modal');
      setTimeout(function () {
        if (editingTaxGroupLocation && taxGroupStatus) taxGroupStatus.focus();
        else if (taxGroupName) taxGroupName.focus();
      }, 60);
    }

    function openTaxGroupModal(groupObj) {
      if (!groupObj) {
        openTaxGroupFormForLocation(null, null);
        return;
      }

      var TAX_GROUP_FIELDS = [
        { name: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], defaultValue: 'Active' },
        { name: 'is_default', label: 'Default Tax Group for this Location', type: 'checkbox', valueType: 'int', defaultValue: 0 },
      ];

      Portal.LocationEditSelector.open({
        entityTitle: 'Edit Tax Group — ' + (groupObj.name || ''),
        record: groupObj,
        fields: TAX_GROUP_FIELDS,
        getBaseValues: function (rec, srcLocId) {
          var eff = Portal.getEffectiveValuesForLocation(rec, srcLocId);
          return {
            status: eff.status === 'Inactive' ? 'Inactive' : 'Active',
            is_default: eff.is_default ? 1 : 0,
          };
        },
        getLocationSummary: function (loc, ov) {
          var eff = ov || groupObj;
          return (eff.status || 'Active') + (eff.is_default ? ' • Default' : '');
        },
        onSelectLocation: function (loc) {
          openTaxGroupFormForLocation(groupObj, loc);
        },
        onAssignLocations: function (assignments, sourceLocId) {
          return Api.put(withBizQuery(API_TAX_GROUPS + '/' + groupObj.id), {
            business_id: businessId,
            edit_scope: 'assign_locations',
            source_location_id: sourceLocId,
            new_location_assignments: assignments,
          }).then(function (data) {
            if (Array.isArray(data.tax_groups)) taxGroupsList = data.tax_groups;
            if (data.active_tax_group_id !== undefined) {
              activeTaxGroupId = data.active_tax_group_id ? Number(data.active_tax_group_id) : null;
            }
            renderTaxGroupsTable();
            renderActiveTaxGroupSelect();
            toast('Tax group assigned to selected location(s).', 'success');
          });
        },
      });
    }

    if (taxGroupTaxesHost) {
      taxGroupTaxesHost.addEventListener('change', function (e) {
        if (e.target && e.target.classList.contains('tg-tax-cb')) {
          updateGroupTotalBadge();
        }
      });
    }

    if (btnAddTax) btnAddTax.addEventListener('click', function () { openTaxModal(null); });
    if (btnAddTaxGroup) btnAddTaxGroup.addEventListener('click', function () { openTaxGroupModal(null); });

    document.getElementById('btn-close-tax-modal').addEventListener('click', function () { closeModal('tax-item-modal'); });
    document.getElementById('btn-cancel-tax-modal').addEventListener('click', function () { closeModal('tax-item-modal'); });
    document.getElementById('btn-close-group-modal').addEventListener('click', function () { closeModal('tax-group-modal'); });
    document.getElementById('btn-cancel-group-modal').addEventListener('click', function () { closeModal('tax-group-modal'); });
    bindDismiss('tax-item-modal');
    bindDismiss('tax-group-modal');

    btnSaveTaxItem.addEventListener('click', function () {
      clearTaxErr(taxItemErr);
      var id = taxItemId.value.trim();
      var name = taxItemName.value.trim();
      var pct = parseFloat(taxItemPct.value);
      var status = taxItemStatus.value || 'Active';

      if (!name) {
        showTaxErr(taxItemErr, 'Tax name is required.');
        return;
      }
      if (isNaN(pct) || pct < 0 || pct > 100) {
        showTaxErr(taxItemErr, 'Percentage must be a valid number between 0 and 100.');
        return;
      }

      btnSaveTaxItem.disabled = true;
      btnSaveTaxItem.textContent = 'Saving…';

      var url = id ? withBizQuery(API_TAXES + '/' + id) : withBizQuery(API_TAXES);
      var payload = {
        business_id: businessId,
        name: name,
        percentage: pct,
        status: status,
      };
      (id ? Api.put(url, payload) : Api.post(url, payload))
        .then(function (data) {
          btnSaveTaxItem.disabled = false;
          btnSaveTaxItem.textContent = 'Save Tax';
          closeModal('tax-item-modal');
          toast(id ? 'Tax updated successfully.' : 'Tax added successfully.', 'success');
          if (Array.isArray(data.taxes)) taxesList = data.taxes;
          if (Array.isArray(data.tax_groups)) taxGroupsList = data.tax_groups;
          renderTaxesTable();
          renderTaxGroupsTable();
          renderActiveTaxGroupSelect();
        })
        .catch(function (err) {
          console.error(err);
          btnSaveTaxItem.disabled = false;
          btnSaveTaxItem.textContent = 'Save Tax';
          showTaxErr(taxItemErr, err.message || 'Failed to save tax.');
        });
    });

    btnSaveTaxGroup.addEventListener('click', function () {
      clearTaxErr(taxGroupErr);
      var id = taxGroupId.value.trim();
      var name = taxGroupName.value.trim();
      var description = taxGroupDesc.value.trim();
      var status = taxGroupStatus.value || 'Active';
      var selectedTaxIds = [];
      var cbs = taxGroupTaxesHost.querySelectorAll('input.tg-tax-cb:checked');
      for (var i = 0; i < cbs.length; i++) {
        selectedTaxIds.push(parseInt(cbs[i].value, 10));
      }
      var isMasterAllowed = !editingTaxGroupLocation || (taxGroupUpdateMasterCb && taxGroupUpdateMasterCb.checked);

      if (isMasterAllowed && !name) {
        showTaxErr(taxGroupErr, 'Tax group name is required.');
        return;
      }
      if (isMasterAllowed && !selectedTaxIds.length) {
        showTaxErr(taxGroupErr, 'Please select at least one tax for this group.');
        return;
      }
      var gLocErr = (!editingTaxGroupLocation && taxGroupLocPicker) ? taxGroupLocPicker.validate() : null;
      if (gLocErr) {
        showTaxErr(taxGroupErr, gLocErr);
        return;
      }

      btnSaveTaxGroup.disabled = true;
      btnSaveTaxGroup.textContent = 'Saving…';

      var url = id ? withBizQuery(API_TAX_GROUPS + '/' + id) : withBizQuery(API_TAX_GROUPS);
      var payload;
      var reqOpts;
      if (id && editingTaxGroupLocation) {
        payload = {
          business_id: businessId,
          edit_scope: 'location',
          location_id: editingTaxGroupLocation.id,
          status: status,
          is_default: Boolean(taxGroupDefaultCb && taxGroupDefaultCb.checked),
        };
        if (isMasterAllowed) {
          payload.update_master = true;
          payload.name = name;
          payload.description = description || null;
          payload.tax_ids = selectedTaxIds;
        }
        reqOpts = { locationId: editingTaxGroupLocation.id };
      } else {
        payload = {
          business_id: businessId,
          name: name,
          description: description || null,
          tax_ids: selectedTaxIds,
          status: status,
          location_ids: taxGroupLocPicker ? taxGroupLocPicker.getSelectedIds() : undefined,
        };
      }
      (id ? Api.put(url, payload, reqOpts) : Api.post(url, payload))
        .then(function (data) {
          btnSaveTaxGroup.disabled = false;
          btnSaveTaxGroup.textContent = 'Save Tax Group';
          closeModal('tax-group-modal');
          toast(id ? 'Tax group updated successfully.' : 'Tax group created successfully.', 'success');
          if (Array.isArray(data.tax_groups)) taxGroupsList = data.tax_groups;
          if (data.active_tax_group_id !== undefined) {
            activeTaxGroupId = data.active_tax_group_id ? Number(data.active_tax_group_id) : null;
          }
          renderTaxGroupsTable();
          renderActiveTaxGroupSelect();
        })
        .catch(function (err) {
          console.error(err);
          btnSaveTaxGroup.disabled = false;
          btnSaveTaxGroup.textContent = 'Save Tax Group';
          showTaxErr(taxGroupErr, err.message || 'Failed to save tax group.');
        });
    });

    if (taxesTbody) {
      taxesTbody.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-tax-act]');
        if (!btn) return;
        var act = btn.getAttribute('data-tax-act');
        var id = parseInt(btn.getAttribute('data-id'), 10);
        var taxObj = taxesList.filter(function (t) { return t.id === id; })[0];
        if (!taxObj) return;

        if (act === 'edit') {
          openTaxModal(taxObj);
        } else if (act === 'delete') {
          confirmAction({
            title: 'Delete Tax?',
            message: 'Delete "' + taxObj.name + ' (' + fmtPct(taxObj.percentage) + '%)"? It will also be removed from any Tax Groups using it (past orders keep their snapshots).',
            confirmLabel: 'Delete Tax',
            danger: true,
          }).then(function (ok) {
            if (!ok) return;
            Api.del(withBizQuery(API_TAXES + '/' + id))
              .then(function (data) {
                toast('Tax deleted.', 'success');
                if (Array.isArray(data.taxes)) taxesList = data.taxes;
                if (Array.isArray(data.tax_groups)) taxGroupsList = data.tax_groups;
                if (data.active_tax_group_id !== undefined) {
                  activeTaxGroupId = data.active_tax_group_id ? Number(data.active_tax_group_id) : null;
                }
                renderTaxesTable();
                renderTaxGroupsTable();
                renderActiveTaxGroupSelect();
              })
              .catch(function (err) { toast(err.message || 'Failed to delete tax.', 'error'); });
          });
        }
      });
    }

    if (taxGroupsTbody) {
      taxGroupsTbody.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-group-act]');
        if (!btn) return;
        var act = btn.getAttribute('data-group-act');
        var id = parseInt(btn.getAttribute('data-id'), 10);
        var groupObj = taxGroupsList.filter(function (g) { return g.id === id; })[0];
        if (!groupObj) return;

        if (act === 'activate') {
          Api.put(withBizQuery(API_TAX_ACTIVE_GROUP), { business_id: businessId, tax_group_id: id })
            .then(function (data) {
              activeTaxGroupId = data.active_tax_group_id ? Number(data.active_tax_group_id) : null;
              if (Array.isArray(data.tax_groups)) taxGroupsList = data.tax_groups;
              renderTaxGroupsTable();
              renderActiveTaxGroupSelect();
              toast(data.message || 'Active Tax Group updated.', 'success');
            })
            .catch(function (err) { toast(err.message || 'Failed to activate tax group.', 'error'); });
        } else if (act === 'edit') {
          openTaxGroupModal(groupObj);
        } else if (act === 'delete') {
          confirmAction({
            title: 'Delete Tax Group?',
            message: 'Delete "' + groupObj.name + '"? If currently active for carts, checkout will revert to the default tax rate (past orders keep their snapshots).',
            confirmLabel: 'Delete Group',
            danger: true,
          }).then(function (ok) {
            if (!ok) return;
            Api.del(withBizQuery(API_TAX_GROUPS + '/' + id))
              .then(function (data) {
                toast('Tax group deleted.', 'success');
                if (Array.isArray(data.tax_groups)) taxGroupsList = data.tax_groups;
                if (data.active_tax_group_id !== undefined) {
                  activeTaxGroupId = data.active_tax_group_id ? Number(data.active_tax_group_id) : null;
                }
                renderTaxGroupsTable();
                renderActiveTaxGroupSelect();
              })
              .catch(function (err) { toast(err.message || 'Failed to delete tax group.', 'error'); });
          });
        }
      });
    }

    // ══════════════════════════════════════════════════════════
    // 2. PAYMENT CONFIGURATION
    // ══════════════════════════════════════════════════════════
    var paymentMethods = [];
    var paymentsTbody = document.getElementById('payments-tbody');
    var statTotal = document.getElementById('stat-total');
    var statPos = document.getElementById('stat-pos');
    var statSmart = document.getElementById('stat-smart');
    var statDisabled = document.getElementById('stat-disabled');

    var modalTitle = document.getElementById('payment-modal-title');
    var fieldId = document.getElementById('field-id');
    var fieldName = document.getElementById('field-name');
    var fieldCode = document.getElementById('field-code');
    var fieldOrder = document.getElementById('field-order');
    var fieldEnabled = document.getElementById('field-enabled');
    var cashNote = document.getElementById('permanent-cash-note');
    var formError = document.getElementById('payment-form-error');

    var btnAddPayment = document.getElementById('btn-add-payment');
    var btnCloseModal = document.getElementById('btn-close-modal');
    var btnCancelModal = document.getElementById('btn-cancel-modal');
    var btnSavePayment = document.getElementById('btn-save-payment');

    function isPermanentCash(m) {
      if (!m) return false;
      return Number(m.is_permanent) === 1 ||
        String(m.code || '').trim().toLowerCase() === 'cash' ||
        String(m.name || '').trim().toLowerCase() === 'cash';
    }

    function normalizeAvailableIn(val) {
      if (val === 'POS' || val === 'Smart Ordering' || val === 'Both') return val;
      return 'Both';
    }

    function getSelectedAvailableIn() {
      var checked = document.querySelector('input[name="available_in"]:checked');
      return checked ? normalizeAvailableIn(checked.value) : 'Both';
    }

    function setSelectedAvailableIn(val) {
      var target = normalizeAvailableIn(val);
      var radios = document.querySelectorAll('input[name="available_in"]');
      for (var i = 0; i < radios.length; i++) {
        radios[i].checked = radios[i].value === target;
      }
    }

    function loadPaymentMethods() {
      paymentsTbody.innerHTML = '<tr><td colspan="7" class="table-empty">Loading payment types…</td></tr>';
      return Api.get(withBizQuery(API_PAYMENTS))
        .then(function (data) {
          if (data.success && Array.isArray(data.payment_methods)) {
            paymentMethods = data.payment_methods;
            renderPaymentsTable();
            updatePaymentStats();
          } else {
            paymentsTbody.innerHTML = '<tr><td colspan="7" class="table-empty">' +
              escapeHtml((data && data.message) || 'Failed to load payment types.') + '</td></tr>';
          }
        })
        .catch(function (err) {
          console.error(err);
          paymentsTbody.innerHTML = '<tr><td colspan="7" class="table-empty">' +
            escapeHtml(err.message || 'Network error loading payment types.') + '</td></tr>';
        });
    }

    function updatePaymentStats() {
      var total = paymentMethods.length;
      var enabledList = paymentMethods.filter(function (m) { return Number(m.is_enabled) === 1; });
      var posEnabled = enabledList.filter(function (m) {
        var ch = normalizeAvailableIn(m.available_in);
        return ch === 'POS' || ch === 'Both';
      }).length;
      var smartEnabled = enabledList.filter(function (m) {
        var ch = normalizeAvailableIn(m.available_in);
        return ch === 'Smart Ordering' || ch === 'Both';
      }).length;

      statTotal.textContent = total;
      statPos.textContent = posEnabled;
      statSmart.textContent = smartEnabled;
      statDisabled.textContent = total - enabledList.length;
    }

    function renderChannelBadge(availableIn) {
      var ch = normalizeAvailableIn(availableIn);
      if (ch === 'POS') {
        return '<span class="channel-badge channel-pos">POS</span>';
      }
      if (ch === 'Smart Ordering') {
        return '<span class="channel-badge channel-smart">Smart Ordering</span>';
      }
      return '<span class="channel-badge channel-both">Both</span>';
    }

    function renderPaymentsTable() {
      if (paymentMethods.length === 0) {
        paymentsTbody.innerHTML = '<tr><td colspan="7" class="table-empty">No payment types configured yet.</td></tr>';
        return;
      }

      paymentsTbody.innerHTML = paymentMethods.map(function (m) {
        var isEnabled = Number(m.is_enabled) === 1;
        var permanent = isPermanentCash(m);
        var locMeta = (m.locations || m.location_ids)
          ? '<div style="margin-top:4px;">' + Portal.renderLocationBadges(m, 2) + '</div>'
          : '';
        return '<tr>' +
          '<td><span class="cell-strong" style="color:var(--text-med);">' + m.display_order + '</span></td>' +
          '<td><span class="cell-strong">' + escapeHtml(m.name) + '</span>' +
          (permanent ? '<span class="badge-permanent">Permanent</span>' : '') +
          locMeta +
          '</td>' +
          '<td><span class="badge-code">' + escapeHtml(m.code) + '</span></td>' +
          '<td>' + renderChannelBadge(m.available_in) + '</td>' +
          '<td><span class="badge ' + (isEnabled ? 'badge-active' : 'badge-inactive') + '">' +
          '<span class="dot"></span>' + (isEnabled ? 'Enabled' : 'Disabled') +
          '</span></td>' +
          '<td>' +
          '<label class="toggle-switch">' +
          '<input type="checkbox"' + (isEnabled ? ' checked' : '') +
          ' data-act="toggle" data-id="' + m.id + '" />' +
          '<span class="slider"></span>' +
          '</label>' +
          '</td>' +
          '<td class="actions-col"><div class="row-actions">' +
          '<button class="btn-link edit" data-act="edit" data-id="' + m.id + '">Edit</button>' +
          (permanent
            ? '<span class="badge-locked" title="Cash is permanent and cannot be deleted">Protected</span>'
            : '<button class="btn-link danger" data-act="delete" data-id="' + m.id + '">Delete</button>') +
          '</div></td>' +
          '</tr>';
      }).join('');
    }

    function showPaymentError(msg) {
      if (!msg) {
        formError.style.display = 'none';
        formError.textContent = '';
      } else {
        formError.style.display = 'block';
        formError.textContent = msg;
      }
    }

    var editingPaymentLocation = null;
    var bsPayUpdateMasterCb = document.getElementById('field-update-master');
    var bsPayMasterWrap = document.getElementById('bs-payment-update-master-wrap');

    function syncBsPaymentLock(m) {
      var permanent = m ? isPermanentCash(m) : false;
      var lockedByLoc = Boolean(editingPaymentLocation && !(bsPayUpdateMasterCb && bsPayUpdateMasterCb.checked));
      var lock = permanent || lockedByLoc;
      fieldName.readOnly = lock;
      fieldCode.readOnly = lock;
      fieldName.classList.toggle('field-readonly', lock);
      fieldCode.classList.toggle('field-readonly', lock);
    }

    function openPaymentAddModal() {
      editingPaymentLocation = null;
      modalTitle.textContent = 'Add Payment Type';
      fieldId.value = '';
      fieldName.value = '';
      fieldCode.value = '';
      syncBsPaymentLock(null);
      var maxOrder = paymentMethods.reduce(function (max, m) {
        return Math.max(max, Number(m.display_order) || 0);
      }, 0);
      fieldOrder.value = maxOrder + 1;
      fieldEnabled.checked = true;
      cashNote.style.display = 'none';
      setSelectedAvailableIn('Both');
      showPaymentError('');
      Portal.renderEditingLocationBanner('bs-payment-edit-loc-banner', null);
      if (bsPayMasterWrap) bsPayMasterWrap.style.display = 'none';
      var lp = document.getElementById('payment-location-picker');
      if (lp) lp.style.display = '';
      paymentLocPicker = Portal.LocationPicker.mount('payment-location-picker', {
        mode: 'multi',
        includeInactive: false,
        label: 'Enabled in Locations',
      });
      openModal('payment-modal');
      fieldName.focus();
    }

    function openPaymentFormForLocation(m, loc) {
      editingPaymentLocation = loc || null;
      var eff = loc ? Portal.getEffectiveValuesForLocation(m, loc.id) : m;

      modalTitle.textContent = 'Edit Payment Type' + (loc ? (' — ' + loc.name) : '');
      fieldId.value = m.id;
      fieldName.value = eff.name;
      fieldCode.value = eff.code;
      fieldOrder.value = eff.display_order !== undefined && eff.display_order !== null ? eff.display_order : 0;
      fieldEnabled.checked = Number(eff.is_enabled) === 1 || eff.is_enabled === true;
      setSelectedAvailableIn(eff.available_in || 'Both');

      var permanent = isPermanentCash(m);
      cashNote.style.display = permanent ? 'block' : 'none';
      if (bsPayMasterWrap) bsPayMasterWrap.style.display = permanent ? 'none' : '';
      if (bsPayUpdateMasterCb) {
        bsPayUpdateMasterCb.checked = false;
        bsPayUpdateMasterCb.onchange = function () { syncBsPaymentLock(m); };
      }
      syncBsPaymentLock(m);

      showPaymentError('');
      Portal.renderEditingLocationBanner('bs-payment-edit-loc-banner', editingPaymentLocation);
      var lp = document.getElementById('payment-location-picker');
      paymentLocPicker = null;
      if (lp) { lp.innerHTML = ''; lp.style.display = 'none'; }
      openModal('payment-modal');
    }

    function openPaymentEditModal(m) {
      var PAYMENT_FIELDS = [
        { name: 'is_enabled', label: 'Enabled at Location', type: 'checkbox', valueType: 'int', defaultValue: 1 },
        { name: 'display_order', label: 'Display Order', type: 'number', min: 0, step: 1, defaultValue: 1 },
        { name: 'available_in', label: 'Available In', type: 'select', options: ['POS', 'Smart Ordering', 'Both'], defaultValue: 'Both' },
      ];

      Portal.LocationEditSelector.open({
        entityTitle: 'Edit Payment Type — ' + (m.name || ''),
        record: m,
        fields: PAYMENT_FIELDS,
        getBaseValues: function (rec, srcLocId) {
          var eff = Portal.getEffectiveValuesForLocation(rec, srcLocId);
          return {
            is_enabled: Number(eff.is_enabled) === 1 || eff.is_enabled === true ? 1 : 0,
            display_order: eff.display_order !== undefined && eff.display_order !== null ? eff.display_order : 1,
            available_in: eff.available_in || 'Both',
          };
        },
        getLocationSummary: function (loc, ov) {
          var eff = ov || m;
          var enabled = Number(eff.is_enabled) === 1 || eff.is_enabled === true;
          return (enabled ? 'Enabled' : 'Disabled') + ' • ' + (eff.available_in || 'Both') + ' • Order: ' + (eff.display_order ?? 0);
        },
        onSelectLocation: function (loc) {
          openPaymentFormForLocation(m, loc);
        },
        onAssignLocations: function (assignments, sourceLocId) {
          return Api.put(withBizQuery(API_PAYMENTS + '/' + m.id), {
            business_id: businessId,
            edit_scope: 'assign_locations',
            source_location_id: sourceLocId,
            new_location_assignments: assignments,
          }).then(function () {
            toast('Payment type assigned to selected location(s).', 'success');
            loadPaymentMethods();
          });
        },
      });
    }

    function savePayment() {
      var id = fieldId.value;
      var name = fieldName.value.trim();
      var code = fieldCode.value.trim().toLowerCase();
      var displayOrder = parseInt(fieldOrder.value, 10);
      var isEnabled = fieldEnabled.checked;
      var availableIn = getSelectedAvailableIn();
      var isMasterAllowed = !editingPaymentLocation || (bsPayUpdateMasterCb && bsPayUpdateMasterCb.checked);

      if (isMasterAllowed && !name) {
        showPaymentError('Payment type name is required.');
        fieldName.focus();
        return;
      }
      if (isMasterAllowed && !code) {
        showPaymentError('Identifier code is required.');
        fieldCode.focus();
        return;
      }
      var payLocErr = (!id && paymentLocPicker) ? paymentLocPicker.validate() : null;
      if (payLocErr) {
        showPaymentError(payLocErr);
        return;
      }

      btnSavePayment.disabled = true;
      btnSavePayment.textContent = 'Saving…';
      showPaymentError('');

      var isEdit = Boolean(id);
      var url = withBizQuery(isEdit ? (API_PAYMENTS + '/' + id) : API_PAYMENTS);
      var payload;
      var reqOpts;
      if (isEdit && editingPaymentLocation) {
        payload = {
          business_id: businessId,
          edit_scope: 'location',
          location_id: editingPaymentLocation.id,
          display_order: isNaN(displayOrder) ? 1 : displayOrder,
          is_enabled: isEnabled,
          available_in: availableIn,
        };
        if (isMasterAllowed) {
          payload.update_master = true;
          payload.name = name;
          payload.code = code;
        }
        reqOpts = { locationId: editingPaymentLocation.id };
      } else {
        payload = {
          business_id: businessId,
          name: name,
          code: code,
          display_order: isNaN(displayOrder) ? 1 : displayOrder,
          is_enabled: isEnabled,
          available_in: availableIn,
          location_ids: paymentLocPicker ? paymentLocPicker.getSelectedIds() : undefined,
        };
      }

      (isEdit ? Api.put(url, payload, reqOpts) : Api.post(url, payload))
        .then(function () {
          btnSavePayment.disabled = false;
          btnSavePayment.textContent = 'Save Payment Type';
          closeModal('payment-modal');
          toast(isEdit ? 'Payment type updated.' : 'Payment type added.', 'success');
          loadPaymentMethods();
        })
        .catch(function (err) {
          console.error(err);
          btnSavePayment.disabled = false;
          btnSavePayment.textContent = 'Save Payment Type';
          showPaymentError(err.message || 'Could not save payment type.');
        });
    }

    function togglePayment(id, enable) {
      Api.put(withBizQuery(API_PAYMENTS + '/' + id + '/toggle'), {
        business_id: businessId,
        is_enabled: enable,
      })
        .then(function (data) {
          toast((data && data.message) || 'Payment status updated.', 'success');
          loadPaymentMethods();
        })
        .catch(function (err) {
          console.error(err);
          toast(err.message || 'Failed to update status.', 'error');
          loadPaymentMethods();
        });
    }

  function deletePayment(m) {
    if (isPermanentCash(m)) {
      toast('Cash is a permanent payment type and cannot be deleted.', 'error');
      return;
    }

    confirmAction({
      title: 'Delete Payment Type',
      message: 'Delete "' + m.name + '"? Orders that used this payment type will keep their record, but it will no longer be available for new transactions.',
      confirmLabel: 'Delete',
      danger: true,
    }).then(function (confirmed) {
      if (!confirmed) return;

      Api.del(withBizQuery(API_PAYMENTS + '/' + m.id))
        .then(function () {
          toast('Payment type deleted.', 'success');
          loadPaymentMethods();
        })
        .catch(function (err) {
          console.error(err);
          toast(err.message || 'Failed to delete payment type.', 'error');
        });
    });
  }

  // Payments event listeners
  btnAddPayment.addEventListener('click', openPaymentAddModal);
btnCloseModal.addEventListener('click', function () { closeModal('payment-modal'); });
btnCancelModal.addEventListener('click', function () { closeModal('payment-modal'); });
btnSavePayment.addEventListener('click', savePayment);
bindDismiss('payment-modal');

paymentsTbody.addEventListener('click', function (e) {
  var act = e.target.getAttribute('data-act');
  var id = e.target.getAttribute('data-id');
  if (!act || !id) return;

  var m = paymentMethods.find(function (item) { return String(item.id) === String(id); });
  if (!m) return;

  if (act === 'edit') {
    openPaymentEditModal(m);
  } else if (act === 'delete') {
    deletePayment(m);
  }
});

paymentsTbody.addEventListener('change', function (e) {
  var act = e.target.getAttribute('data-act');
  var id = e.target.getAttribute('data-id');
  if (act === 'toggle' && id) {
    togglePayment(id, e.target.checked);
  }
});


// ══════════════════════════════════════════════════════════
// 3. ROUND-OFF CONFIGURATION (NEW)
// ══════════════════════════════════════════════════════════
var toggleRoundoffEnabled = document.getElementById('toggle-roundoff-enabled');
var roundoffStatusLabel = document.getElementById('roundoff-status-label');
var roundoffCards = document.querySelectorAll('.roundoff-card');
var btnSaveRoundoff = document.getElementById('btn-save-roundoff');
var previewCalcInput = document.getElementById('preview-calc-input');
var calcOrigDisplay = document.getElementById('calc-orig-display');
var calcDiffDisplay = document.getElementById('calc-diff-display');
var calcPayableDisplay = document.getElementById('calc-payable-display');

var currentRoundoff = {
  enabled: true,
  type: 'Round Up',
  value: '0.05',
};

/**
 * Pure integer cents round-off calculation (exact same as backend).
 */
function computeRoundOffJs(amount, enabled, type, valueStr) {
  var num = parseFloat(amount);
  if (!Number.isFinite(num) || num <= 0) {
    return { original: 0, adjustment: 0, payable: 0 };
  }

  if (!enabled) {
    var orig2 = Math.round(num * 100) / 100;
    return { original: orig2, adjustment: 0, payable: orig2 };
  }

  var step = parseFloat(valueStr);
  if (!Number.isFinite(step) || step <= 0) {
    step = 0.05;
  }

  var amountCents = Math.round(num * 100);
  var stepCents = Math.round(step * 100);

  var roundedCents;
  if (String(type).toLowerCase().indexOf('down') !== -1) {
    roundedCents = Math.floor(amountCents / stepCents) * stepCents;
  } else {
    roundedCents = Math.ceil(amountCents / stepCents) * stepCents;
  }

  var adjustmentCents = roundedCents - amountCents;

  return {
    original: amountCents / 100,
    adjustment: adjustmentCents / 100,
    payable: roundedCents / 100,
  };
}

function updateCalcPreview() {
  var rawAmount = parseFloat(previewCalcInput.value) || 0;
  var isEnabled = toggleRoundoffEnabled.checked;
  var res = computeRoundOffJs(rawAmount, isEnabled, currentRoundoff.type, currentRoundoff.value);

  calcOrigDisplay.textContent = '$' + res.original.toFixed(2);

  if (res.adjustment > 0) {
    calcDiffDisplay.textContent = '+$' + res.adjustment.toFixed(2);
    calcDiffDisplay.className = 'badge-diff-pos';
  } else if (res.adjustment < 0) {
    calcDiffDisplay.textContent = '-$' + Math.abs(res.adjustment).toFixed(2);
    calcDiffDisplay.className = 'badge-diff-neg';
  } else {
    calcDiffDisplay.textContent = '$0.00';
    calcDiffDisplay.className = 'badge-diff-zero';
  }

  calcPayableDisplay.textContent = '$' + res.payable.toFixed(2);
}

function selectRoundOffOption(type, value) {
  currentRoundoff.type = type;
  currentRoundoff.value = value;

  roundoffCards.forEach(function (card) {
    var cType = card.getAttribute('data-type');
    var cVal = card.getAttribute('data-value');
    var radio = card.querySelector('input[type="radio"]');
    var isSelected = (cType === type && cVal === value);

    card.classList.toggle('selected', isSelected);
    if (radio) radio.checked = isSelected;
  });

  updateCalcPreview();
}

function loadRoundOffSettings(settings) {
  var enabled = settings.round_off_enabled === 'true' || settings.round_off_enabled === '1' || settings.round_off_enabled === true;
  // Default to true if not set yet, or false depending on setting
  if (settings.round_off_enabled === undefined) {
    enabled = true;
  }
  var type = settings.round_off_type || 'Round Up';
  var value = settings.round_off_value || '0.05';

  currentRoundoff.enabled = enabled;
  currentRoundoff.type = type;
  currentRoundoff.value = value;

  toggleRoundoffEnabled.checked = enabled;
  roundoffStatusLabel.textContent = enabled ? 'Enabled' : 'Disabled';

  selectRoundOffOption(type, value);
}

toggleRoundoffEnabled.addEventListener('change', function () {
  currentRoundoff.enabled = toggleRoundoffEnabled.checked;
  roundoffStatusLabel.textContent = currentRoundoff.enabled ? 'Enabled' : 'Disabled';
  updateCalcPreview();
});

roundoffCards.forEach(function (card) {
  card.addEventListener('click', function () {
    var type = card.getAttribute('data-type');
    var val = card.getAttribute('data-value');
    selectRoundOffOption(type, val);
  });
});

previewCalcInput.addEventListener('input', updateCalcPreview);

btnSaveRoundoff.addEventListener('click', function () {
  btnSaveRoundoff.disabled = true;
  btnSaveRoundoff.textContent = 'Saving…';

    Api.post(withBizQuery(API_SETTINGS), {
      business_id: businessId,
      settings: {
        round_off_enabled: currentRoundoff.enabled ? 'true' : 'false',
        round_off_type: currentRoundoff.type,
        round_off_value: currentRoundoff.value,
      },
    })
      .then(function () {
        btnSaveRoundoff.disabled = false;
        btnSaveRoundoff.textContent = 'Save Round-Off Configuration';
        toast('Round-off configuration saved successfully.', 'success');
      })
      .catch(function (err) {
        console.error(err);
        btnSaveRoundoff.disabled = false;
        btnSaveRoundoff.textContent = 'Save Round-Off Configuration';
        toast(err.message || 'Failed to save round-off configuration.', 'error');
      });
});

// ══════════════════════════════════════════════════════════
// 4. CUSTOMER POINTS CONFIGURATION
// ══════════════════════════════════════════════════════════
var fieldPointsValue = document.getElementById('field-points-value');
var fieldPointsMinOrder = document.getElementById('field-points-min-order');
var fieldPointsRedeemAmount = document.getElementById('field-points-redeem-amount');
var pointsConversionBadge = document.getElementById('points-conversion-badge');
var pointsPreviewFormula = document.getElementById('points-preview-formula');
var pointsPreview100 = document.getElementById('points-preview-100');
var pointsPreview200 = document.getElementById('points-preview-200');
var pointsPreview500 = document.getElementById('points-preview-500');
var pointsPreview1000 = document.getElementById('points-preview-1000');
var pointsFormError = document.getElementById('points-form-error');
var btnSavePoints = document.getElementById('btn-save-points');

function showPointsError(msg) {
  if (!pointsFormError) return;
  if (!msg) {
    pointsFormError.style.display = 'none';
    pointsFormError.textContent = '';
  } else {
    pointsFormError.style.display = 'block';
    pointsFormError.textContent = msg;
  }
}

function updatePointsPreview() {
  if (!fieldPointsRedeemAmount) return;
  var rate = parseFloat(fieldPointsRedeemAmount.value);
  var validRate = isFinite(rate) && rate > 0 ? rate : 1;
  var rateText = validRate % 1 === 0 ? validRate.toFixed(0) : validRate.toFixed(2);
  if (pointsConversionBadge) {
    pointsConversionBadge.textContent = '100 Points = ₹' + validRate.toFixed(2);
  }
  if (pointsPreviewFormula) {
    pointsPreviewFormula.textContent = '100 Points = ₹' + rateText;
  }
  if (pointsPreview100) pointsPreview100.textContent = '₹' + ((100 / 100) * validRate).toFixed(2);
  if (pointsPreview200) pointsPreview200.textContent = '₹' + ((200 / 100) * validRate).toFixed(2);
  if (pointsPreview500) pointsPreview500.textContent = '₹' + ((500 / 100) * validRate).toFixed(2);
  if (pointsPreview1000) pointsPreview1000.textContent = '₹' + ((1000 / 100) * validRate).toFixed(2);
}

function loadPointsSettings(settingsObj, fullData) {
  var src = settingsObj || {};
  var root = fullData || {};
  var ptsVal = src.points_value !== undefined ? src.points_value : (root.points_value !== undefined ? root.points_value : '100');
  var minAmt = src.points_min_order_amount !== undefined ? src.points_min_order_amount : (root.points_min_order_amount !== undefined ? root.points_min_order_amount : '10.00');
  var redeemAmt = src.points_redeem_amount !== undefined ? src.points_redeem_amount : (root.points_redeem_amount !== undefined ? root.points_redeem_amount : '1.00');

  if (fieldPointsValue) fieldPointsValue.value = String(parseInt(ptsVal, 10) >= 0 ? parseInt(ptsVal, 10) : 100);
  if (fieldPointsMinOrder) fieldPointsMinOrder.value = (isFinite(parseFloat(minAmt)) ? parseFloat(minAmt) : 10).toFixed(2);
  if (fieldPointsRedeemAmount) fieldPointsRedeemAmount.value = (isFinite(parseFloat(redeemAmt)) && parseFloat(redeemAmt) > 0 ? parseFloat(redeemAmt) : 1).toFixed(2);
  updatePointsPreview();
}

if (fieldPointsRedeemAmount) {
  fieldPointsRedeemAmount.addEventListener('input', updatePointsPreview);
}

if (btnSavePoints) {
  btnSavePoints.addEventListener('click', function () {
    showPointsError('');
    var ptsRaw = fieldPointsValue ? fieldPointsValue.value.trim() : '';
    var minRaw = fieldPointsMinOrder ? fieldPointsMinOrder.value.trim() : '';
    var redeemRaw = fieldPointsRedeemAmount ? fieldPointsRedeemAmount.value.trim() : '';

    var ptsVal = Number(ptsRaw);
    var minAmt = Number(minRaw);
    var redeemAmt = Number(redeemRaw);

    if (ptsRaw === '' || !isFinite(ptsVal) || Math.floor(ptsVal) !== ptsVal || ptsVal < 0) {
      showPointsError('Points Value must be a non-negative whole number (e.g. 100).');
      return;
    }
    if (minRaw === '' || !isFinite(minAmt) || minAmt < 0) {
      showPointsError('Minimum Order Amount must be 0 or greater (e.g. 10).');
      return;
    }
    if (redeemRaw === '' || !isFinite(redeemAmt) || redeemAmt <= 0) {
      showPointsError('Points Redemption Amount must be greater than 0 (e.g. 1, 1.25, 0.50).');
      return;
    }

    btnSavePoints.disabled = true;
    btnSavePoints.textContent = 'Saving…';

    Api.post(withBizQuery(API_SETTINGS), {
      business_id: businessId,
      settings: {
        points_value: String(ptsVal),
        points_min_order_amount: minAmt.toFixed(2),
        points_redeem_amount: redeemAmt.toFixed(2),
      },
    })
      .then(function (data) {
        btnSavePoints.disabled = false;
        btnSavePoints.textContent = 'Save Points Settings';
        loadPointsSettings(data.settings, data);
        toast('Customer Points settings saved successfully.', 'success');
      })
      .catch(function (err) {
        console.error(err);
        btnSavePoints.disabled = false;
        btnSavePoints.textContent = 'Save Points Settings';
        showPointsError(err.message || 'Failed to save Customer Points settings.');
      });
  });
}

// ══════════════════════════════════════════════════════════
// 5. COMMISSION CONFIGURATION (MASTER TOGGLE & BUSINESS RULE)
// ══════════════════════════════════════════════════════════
var commEnabledToggle = document.getElementById('comm-enabled-toggle');
var commEnabledBadge = document.getElementById('comm-enabled-badge');
var commEnabledLabel = document.getElementById('comm-enabled-label');
var commEnabledHint = document.getElementById('comm-enabled-hint');
var commRuleSection = document.getElementById('comm-rule-section');
var commTypeSelect = document.getElementById('comm-type');
var commThresholdWrap = document.getElementById('comm-threshold-wrap');
var commMinAmtInput = document.getElementById('comm-min-amt');
var commFixedWrap = document.getElementById('comm-fixed-wrap');
var commFixedInput = document.getElementById('comm-fixed-amt');
var commPctWrap = document.getElementById('comm-pct-wrap');
var commPctInput = document.getElementById('comm-pct');
var commStatusSelect = document.getElementById('comm-status');
var commFormError = document.getElementById('comm-form-error');
var btnSaveCommission = document.getElementById('btn-save-commission');
var commModuleEnabled = true;

function showCommError(msg) {
  if (!commFormError) return;
  if (!msg) {
    commFormError.style.display = 'none';
    commFormError.textContent = '';
  } else {
    commFormError.style.display = 'block';
    commFormError.textContent = msg;
  }
}

function syncCommissionTabUI() {
  if (!commEnabledToggle) return;
  if (!commModuleEnabled) commEnabledToggle.checked = false;
  commEnabledToggle.disabled = !commModuleEnabled;
  var enabled = commModuleEnabled && Boolean(commEnabledToggle.checked);
  if (commEnabledLabel) commEnabledLabel.textContent = enabled ? 'ON' : 'OFF';
  if (commEnabledBadge) {
    commEnabledBadge.textContent = !commModuleEnabled
      ? 'Module Disabled'
      : (enabled ? 'Enabled (ON)' : 'Disabled (OFF)');
    commEnabledBadge.className = 'badge ' + (enabled ? 'badge-active' : 'badge-inactive');
  }
  if (commEnabledHint) {
    commEnabledHint.textContent = !commModuleEnabled
      ? 'Sales Commission Module is turned OFF in Super Admin / Business Details. Enable the Sales Commission module first to activate Business Sales Commission.'
      : enabled
        ? 'ON — Configure Business Sales Commission rules below; POS sends this enabled flag on completed orders.'
        : 'OFF — POS saves OFF locally at startup and omits all commission queries on checkout.';
  }
  if (btnSaveCommission) btnSaveCommission.disabled = !commModuleEnabled;
  if (commRuleSection) commRuleSection.style.display = enabled ? 'block' : 'none';

  var t = commTypeSelect ? (commTypeSelect.value || 'None') : 'None';
  if (commThresholdWrap) commThresholdWrap.style.display = t === 'None' ? 'none' : 'block';
  if (commFixedWrap) commFixedWrap.style.display = t === 'Fixed' ? 'block' : 'none';
  if (commPctWrap) commPctWrap.style.display = t === 'Percentage' ? 'block' : 'none';
}

function fetchCommissionConfig() {
  return Api.get(withBizQuery(API_COMMISSION_CONFIG))
    .then(function (data) {
      if (data && data.success && data.config) {
        var c = data.config;
        commModuleEnabled = c.module_enabled !== false;
        if (commEnabledToggle) {
          commEnabledToggle.checked = commModuleEnabled && Boolean(c.is_commission_enabled || c.sales_commission_enabled);
        }
        if (commTypeSelect) commTypeSelect.value = c.commission_type || 'None';
        if (commMinAmtInput) commMinAmtInput.value = String(c.minimum_order_amount != null ? c.minimum_order_amount : 0);
        if (commFixedInput) commFixedInput.value = String(c.fixed_commission_amount != null ? c.fixed_commission_amount : 0);
        if (commPctInput) commPctInput.value = String(c.commission_percentage != null ? c.commission_percentage : 0);
        if (commStatusSelect) commStatusSelect.value = c.status || 'Active';
        syncCommissionTabUI();
      }
    })
    .catch(function () {});
}

if (commEnabledToggle) commEnabledToggle.addEventListener('change', syncCommissionTabUI);
if (commTypeSelect) commTypeSelect.addEventListener('change', syncCommissionTabUI);

if (btnSaveCommission) {
  btnSaveCommission.addEventListener('click', function () {
    showCommError('');
    var enabled = Boolean(commEnabledToggle && commEnabledToggle.checked);
    var payload = {
      business_id: businessId,
      is_commission_enabled: enabled,
    };

    if (enabled) {
      var commType = commTypeSelect ? (commTypeSelect.value || 'None') : 'None';
      var minVal = parseFloat(commMinAmtInput ? commMinAmtInput.value || '0' : '0');
      var fixedVal = parseFloat(commFixedInput ? commFixedInput.value || '0' : '0');
      var pctVal = parseFloat(commPctInput ? commPctInput.value || '0' : '0');

      if (!isFinite(minVal) || minVal < 0) {
        return showCommError('Minimum Order Amount must be 0 or greater.');
      }
      if (commType === 'Fixed' && (!isFinite(fixedVal) || fixedVal < 0)) {
        return showCommError('Fixed Commission Amount must be 0 or greater.');
      }
      if (commType === 'Percentage' && (!isFinite(pctVal) || pctVal < 0 || pctVal > 100)) {
        return showCommError('Commission Percentage must be between 0 and 100.');
      }

      payload.commission_type = commType;
      payload.minimum_order_amount = minVal;
      payload.fixed_commission_amount = commType === 'Fixed' ? fixedVal : 0;
      payload.commission_percentage = commType === 'Percentage' ? pctVal : 0;
      payload.status = commStatusSelect ? (commStatusSelect.value || 'Active') : 'Active';
    }

    btnSaveCommission.disabled = true;
    btnSaveCommission.textContent = 'Saving…';

    Api.put(withBizQuery(API_COMMISSION_CONFIG), payload)
      .then(function () {
        btnSaveCommission.disabled = false;
        btnSaveCommission.textContent = 'Save Commission Configuration';
        fetchCommissionConfig();
        toast(enabled ? 'Commission configuration saved successfully.' : 'Business sales commission turned OFF.', 'success');
      })
      .catch(function (err) {
        console.error(err);
        btnSaveCommission.disabled = false;
        btnSaveCommission.textContent = 'Save Commission Configuration';
        fetchCommissionConfig();
        showCommError(err.message || 'Failed to save Commission Configuration.');
      });
  });
}

// ══════════════════════════════════════════════════════════
// PENDING EMERGENCY TRAIN CONFIGURATION
// ══════════════════════════════════════════════════════════
var togglePendingTrainEnabled = document.getElementById('toggle-pending-train-enabled');
var pendingTrainStatusLabel = document.getElementById('pending-train-status-label');
var pendingTrainIntervalSection = document.getElementById('pending-train-interval-section');
var pendingTrainIntervalBadge = document.getElementById('pending-train-interval-badge');
var pendingTrainCustomWrap = document.getElementById('pending-train-custom-wrap');
var pendingTrainCustomMinsInput = document.getElementById('pending-train-custom-mins');
var btnTrainMinsDec = document.getElementById('btn-train-mins-dec');
var btnTrainMinsInc = document.getElementById('btn-train-mins-inc');
var pendingTrainSpeedSlider = document.getElementById('pending-train-speed-slider');
var pendingTrainSpeedBadge = document.getElementById('pending-train-speed-badge');
var trainIntervalPills = document.querySelectorAll('.train-interval-pill');
var btnSavePendingTrain = document.getElementById('btn-save-pending-train');

var TRAIN_INTERVAL_PRESETS = [15, 30, 60];
var currentPendingTrainEnabled = false;
var currentPendingTrainIntervalSeconds = 30;
var currentPendingTrainIsCustom = false;
var currentPendingTrainSpeed = 50;

function getPendingTrainSpeedLabel(speed) {
  var s = Number(speed) || 50;
  if (s <= 15) return 'Extremely Slow';
  if (s <= 35) return 'Slow';
  if (s <= 65) return 'Normal';
  if (s <= 85) return 'Fast';
  return 'Very Fast';
}

function formatPendingTrainInterval(seconds) {
  var sec = Number(seconds) || 30;
  if (sec < 60) return sec + ' seconds';
  if (sec % 60 === 0) {
    var mins = sec / 60;
    return mins === 1 ? '1 minute' : mins + ' minutes';
  }
  return sec + 's';
}

function renderPendingTrainUI() {
  if (togglePendingTrainEnabled) togglePendingTrainEnabled.checked = currentPendingTrainEnabled;
  if (pendingTrainStatusLabel) pendingTrainStatusLabel.textContent = currentPendingTrainEnabled ? 'Enabled' : 'Disabled';
  if (pendingTrainIntervalSection) {
    pendingTrainIntervalSection.style.display = currentPendingTrainEnabled ? 'block' : 'none';
  }
  if (pendingTrainIntervalBadge) {
    pendingTrainIntervalBadge.textContent = 'Every ' + formatPendingTrainInterval(currentPendingTrainIntervalSeconds);
  }
  trainIntervalPills.forEach(function (btn) {
    var val = btn.getAttribute('data-train-interval');
    var active = (val === 'custom')
      ? currentPendingTrainIsCustom
      : (!currentPendingTrainIsCustom && Number(val) === currentPendingTrainIntervalSeconds);
    btn.classList.toggle('active', active);
  });
  if (pendingTrainCustomWrap) {
    pendingTrainCustomWrap.style.display = (currentPendingTrainEnabled && currentPendingTrainIsCustom) ? 'flex' : 'none';
  }
  if (pendingTrainSpeedSlider) {
    pendingTrainSpeedSlider.value = String(currentPendingTrainSpeed);
  }
  if (pendingTrainSpeedBadge) {
    pendingTrainSpeedBadge.textContent = currentPendingTrainSpeed + '% · ' + getPendingTrainSpeedLabel(currentPendingTrainSpeed);
  }
}

function loadPendingTrainSettings(settings, fullData) {
  var raw = (settings && settings.pending_emergency_train_enabled !== undefined)
    ? settings.pending_emergency_train_enabled
    : (fullData && fullData.pending_emergency_train_enabled !== undefined ? fullData.pending_emergency_train_enabled : false);
  currentPendingTrainEnabled = raw === true || raw === 1 || raw === '1' || String(raw).toLowerCase() === 'true';

  var rawInt = (settings && settings.pending_emergency_train_interval_seconds !== undefined)
    ? settings.pending_emergency_train_interval_seconds
    : (fullData && fullData.pending_emergency_train_interval_seconds !== undefined ? fullData.pending_emergency_train_interval_seconds : 30);
  var parsedInt = parseInt(String(rawInt).trim(), 10);
  var safeInt = (isFinite(parsedInt) && parsedInt >= 15) ? Math.min(3600, parsedInt) : 30;
  var isPreset = TRAIN_INTERVAL_PRESETS.indexOf(safeInt) !== -1;

  currentPendingTrainIntervalSeconds = safeInt;
  currentPendingTrainIsCustom = !isPreset;
  if (pendingTrainCustomMinsInput) {
    pendingTrainCustomMinsInput.value = isPreset ? '1' : String(Math.min(60, Math.max(1, Math.round(safeInt / 60))));
  }

  var rawSpeed = (settings && settings.pending_emergency_train_speed !== undefined)
    ? settings.pending_emergency_train_speed
    : (fullData && fullData.pending_emergency_train_speed !== undefined ? fullData.pending_emergency_train_speed : 50);
  var parsedSpeed = parseInt(String(rawSpeed).trim(), 10);
  currentPendingTrainSpeed = isFinite(parsedSpeed) ? Math.max(1, Math.min(100, parsedSpeed)) : 50;

  renderPendingTrainUI();
}

if (togglePendingTrainEnabled) {
  togglePendingTrainEnabled.addEventListener('change', function () {
    currentPendingTrainEnabled = Boolean(togglePendingTrainEnabled.checked);
    renderPendingTrainUI();
  });
}

trainIntervalPills.forEach(function (btn) {
  btn.addEventListener('click', function () {
    var val = btn.getAttribute('data-train-interval');
    if (val === 'custom') {
      currentPendingTrainIsCustom = true;
      var parsed = parseInt(String(pendingTrainCustomMinsInput ? pendingTrainCustomMinsInput.value : '').trim(), 10);
      var nextMins = (isFinite(parsed) && parsed >= 1 && parsed <= 60)
        ? parsed
        : Math.min(60, Math.max(1, Math.round(currentPendingTrainIntervalSeconds / 60)));
      if (pendingTrainCustomMinsInput) pendingTrainCustomMinsInput.value = String(nextMins);
      currentPendingTrainIntervalSeconds = nextMins * 60;
    } else {
      currentPendingTrainIsCustom = false;
      currentPendingTrainIntervalSeconds = Number(val) || 30;
    }
    renderPendingTrainUI();
  });
});

if (btnTrainMinsDec) {
  btnTrainMinsDec.addEventListener('click', function () {
    var cur = parseInt(String(pendingTrainCustomMinsInput ? pendingTrainCustomMinsInput.value : '1').trim(), 10) || 1;
    var next = Math.max(1, cur - 1);
    if (pendingTrainCustomMinsInput) pendingTrainCustomMinsInput.value = String(next);
    currentPendingTrainIntervalSeconds = next * 60;
    renderPendingTrainUI();
  });
}

if (btnTrainMinsInc) {
  btnTrainMinsInc.addEventListener('click', function () {
    var cur = parseInt(String(pendingTrainCustomMinsInput ? pendingTrainCustomMinsInput.value : '1').trim(), 10) || 1;
    var next = Math.min(60, cur + 1);
    if (pendingTrainCustomMinsInput) pendingTrainCustomMinsInput.value = String(next);
    currentPendingTrainIntervalSeconds = next * 60;
    renderPendingTrainUI();
  });
}

if (pendingTrainCustomMinsInput) {
  pendingTrainCustomMinsInput.addEventListener('input', function () {
    var parsed = parseInt(String(pendingTrainCustomMinsInput.value).trim(), 10);
    if (isFinite(parsed) && parsed >= 1 && parsed <= 60) {
      currentPendingTrainIntervalSeconds = parsed * 60;
      if (pendingTrainIntervalBadge) {
        pendingTrainIntervalBadge.textContent = 'Every ' + formatPendingTrainInterval(currentPendingTrainIntervalSeconds);
      }
    }
  });
}

if (pendingTrainSpeedSlider) {
  pendingTrainSpeedSlider.addEventListener('input', function () {
    var parsed = parseInt(String(pendingTrainSpeedSlider.value).trim(), 10);
    currentPendingTrainSpeed = isFinite(parsed) ? Math.max(1, Math.min(100, parsed)) : 50;
    if (pendingTrainSpeedBadge) {
      pendingTrainSpeedBadge.textContent = currentPendingTrainSpeed + '% · ' + getPendingTrainSpeedLabel(currentPendingTrainSpeed);
    }
  });
}

if (btnSavePendingTrain) {
  btnSavePendingTrain.addEventListener('click', function () {
    var intervalToSave = currentPendingTrainIntervalSeconds;
    if (currentPendingTrainEnabled) {
      if (currentPendingTrainIsCustom) {
        var parsedMins = parseInt(String(pendingTrainCustomMinsInput ? pendingTrainCustomMinsInput.value : '').trim(), 10);
        if (!isFinite(parsedMins) || parsedMins < 1 || parsedMins > 60) {
          toast('Enter a valid custom interval between 1 and 60 minutes.', 'error');
          return;
        }
        intervalToSave = parsedMins * 60;
      } else if (TRAIN_INTERVAL_PRESETS.indexOf(intervalToSave) === -1) {
        intervalToSave = 30;
      }
    }

    var speedToSave = Math.max(1, Math.min(100, parseInt(String(currentPendingTrainSpeed), 10) || 50));

    btnSavePendingTrain.disabled = true;
    btnSavePendingTrain.textContent = 'Saving…';

    Api.post(withBizQuery(API_SETTINGS), {
      business_id: businessId,
      settings: {
        pending_emergency_train_enabled: currentPendingTrainEnabled ? 'true' : 'false',
        pending_emergency_train_interval_seconds: String(intervalToSave),
        pending_emergency_train_speed: String(speedToSave),
      },
    })
      .then(function () {
        btnSavePendingTrain.disabled = false;
        btnSavePendingTrain.textContent = 'Save Pending Emergency Train';
        currentPendingTrainIntervalSeconds = intervalToSave;
        currentPendingTrainSpeed = speedToSave;
        var isPresetSaved = TRAIN_INTERVAL_PRESETS.indexOf(intervalToSave) !== -1;
        currentPendingTrainIsCustom = !isPresetSaved;
        if (!isPresetSaved && pendingTrainCustomMinsInput) {
          pendingTrainCustomMinsInput.value = String(Math.min(60, Math.max(1, Math.round(intervalToSave / 60))));
        }
        renderPendingTrainUI();
        toast(
          currentPendingTrainEnabled
            ? 'Pending Emergency Train saved — displays every ' + formatPendingTrainInterval(intervalToSave) + ' at speed ' + speedToSave + '%.'
            : 'Pending Emergency Train disabled and saved.',
          'success'
        );
      })
      .catch(function (err) {
        console.error(err);
        btnSavePendingTrain.disabled = false;
        btnSavePendingTrain.textContent = 'Save Pending Emergency Train';
        toast(err.message || 'Failed to save Pending Emergency Train setting.', 'error');
      });
  });
}

// ══════════════════════════════════════════════════════════
// INITIAL DATA FETCH
// ══════════════════════════════════════════════════════════
function initAllSettings() {
  Api.get(withBizQuery(API_SETTINGS))
    .then(function (data) {
      if (data.success && data.settings) {
        loadTaxSettings(data.settings);
        loadRoundOffSettings(data.settings);
        loadPointsSettings(data.settings, data);
        loadPendingTrainSettings(data.settings, data);
      } else {
        fetchTaxSettings();
      }
    })
    .catch(function (err) {
      console.error('Failed to load settings:', err);
      fetchTaxSettings();
    });

  loadPaymentMethods();
  fetchMultiTaxData();
  fetchCommissionConfig();
}

initAllSettings();

window.addEventListener('portal:location-change', function () {
  initAllSettings();
});

}) ();

