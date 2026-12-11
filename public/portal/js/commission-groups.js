/**
 * Commission Groups Management page for the Backend Admin Portal.
 * Talks to /api/sales-commission/groups.
 */
(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;

  var currentUser = Portal.initPage('commission-groups');
  if (!currentUser) return;

  var state = {
    groups: [],
    products: [],
    categories: [],
    search: '',
    editingId: null,
    locationPicker: null,
    targetType: 'Product',
    selectedProductIds: new Set(),
    selectedCategoryIds: new Set(),
    pickerSearch: '',
  };

  var tableHost = document.getElementById('table-host');
  var searchInput = document.getElementById('search');
  var modalAlert = document.getElementById('modal-alert');
  var modalTitle = document.getElementById('modal-title');
  var form = document.getElementById('cg-form');
  var nameInput = document.getElementById('cg-name');
  var targetSelect = document.getElementById('cg-target');
  var typeSelect = document.getElementById('cg-type');
  var valLabel = document.getElementById('cg-val-label');
  var valInput = document.getElementById('cg-val');
  var minUnitsInput = document.getElementById('cg-min-units');
  var minInput = document.getElementById('cg-min');
  var statusSelect = document.getElementById('cg-status');
  var pickerHeading = document.getElementById('cg-picker-heading');
  var pickerSearchInput = document.getElementById('cg-picker-search');
  var pickerListEl = document.getElementById('cg-picker-list');
  var saveBtn = document.getElementById('modal-save');

  function showModalError(msg) {
    modalAlert.textContent = msg;
    modalAlert.classList.add('show');
  }

  function clearModalError() {
    modalAlert.textContent = '';
    modalAlert.classList.remove('show');
  }

  function renderStats() {
    var activeCount = 0;
    var prodCount = 0;
    var catCount = 0;
    state.groups.forEach(function (g) {
      if (g.status === 'Active') activeCount++;
      if (g.target_type === 'Product') prodCount++;
      else catCount++;
    });
    document.getElementById('stat-total').textContent = state.groups.length;
    document.getElementById('stat-active').textContent = activeCount;
    document.getElementById('stat-product').textContent = prodCount;
    document.getElementById('stat-category').textContent = catCount;
  }

  function renderTable() {
    var q = state.search.trim().toLowerCase();
    var filtered = !q
      ? state.groups
      : state.groups.filter(function (g) {
          var hitProd = (g.products || []).some(function (p) {
            return (p.name || '').toLowerCase().indexOf(q) !== -1;
          });
          var hitCat = (g.categories || []).some(function (c) {
            return (c.name || '').toLowerCase().indexOf(q) !== -1;
          });
          return (
            (g.name || '').toLowerCase().indexOf(q) !== -1 ||
            (g.target_type || '').toLowerCase().indexOf(q) !== -1 ||
            hitProd ||
            hitCat
          );
        });

    if (state.groups.length === 0) {
      tableHost.innerHTML =
        '<div class="state"><h4>No commission groups configured</h4>' +
        '<p>Create Product-based or Category-based commission groups to override staff commission rates.</p>' +
        '<button class="btn btn-primary" id="empty-add-btn">+ Add Commission Group</button></div>';
      var emptyAddBtn = document.getElementById('empty-add-btn');
      if (emptyAddBtn) emptyAddBtn.addEventListener('click', openCreateModal);
      return;
    }

    if (filtered.length === 0) {
      tableHost.innerHTML =
        '<div class="state"><h4>No matching commission groups</h4><p>Try a different search term.</p></div>';
      return;
    }

    tableHost.innerHTML =
      '<div class="table-wrap"><table><thead><tr>' +
        '<th>Group Name</th><th>Locations</th><th>Scope</th><th>Commission</th><th>Min. Units</th><th>Min. Amount</th>' +
        '<th>Assigned Items</th><th>Status</th><th class="actions-col">Actions</th>' +
      '</tr></thead><tbody>' +
      filtered.map(function (g) {
        var isProd = g.target_type === 'Product';
        var assigned = isProd ? (g.products || []) : (g.categories || []);
        var assignedText = assigned.length === 0
          ? 'None'
          : assigned.slice(0, 3).map(function (x) { return escapeHtml(x.name); }).join(', ') +
            (assigned.length > 3 ? ' +' + (assigned.length - 3) + ' more' : '');
        var commText = g.commission_type === 'Percentage'
          ? Number(g.commission_value || 0).toFixed(2) + '%'
          : Number(g.commission_value || 0).toFixed(2) + ' (Fixed / unit)';
        var isActive = g.status === 'Active';

        return (
          '<tr>' +
            '<td><div class="cell-strong">' + escapeHtml(g.name) + '</div></td>' +
            '<td>' + Portal.renderLocationBadges(g, 2) + '</td>' +
            '<td><span class="badge ' + (isProd ? 'badge-primary' : 'badge-inactive') + '">' + escapeHtml(g.target_type) + '</span></td>' +
            '<td><strong>' + commText + '</strong></td>' +
            '<td>' + Number(g.minimum_units || 0) + '</td>' +
            '<td>' + Number(g.minimum_amount != null ? g.minimum_amount : (g.minimum_order_amount || 0)).toFixed(2) + '</td>' +
            '<td>' + assignedText + '</td>' +
            '<td><span class="badge ' + (isActive ? 'badge-active' : 'badge-inactive') + '"><span class="dot"></span>' + escapeHtml(g.status) + '</span></td>' +
            '<td class="actions-col"><div class="row-actions">' +
              '<button class="btn-link edit" data-act="edit" data-id="' + g.id + '">Edit</button>' +
              '<button class="btn-link" data-act="toggle" data-id="' + g.id + '">' + (isActive ? 'Deactivate' : 'Activate') + '</button>' +
              '<button class="btn-link danger" data-act="delete" data-id="' + g.id + '">Delete</button>' +
            '</div></td>' +
          '</tr>'
        );
      }).join('') +
      '</tbody></table></div>';
  }

  function syncTypeInput() {
    var isPct = typeSelect.value === 'Percentage';
    valLabel.textContent = isPct ? 'Commission Percentage (%) *' : 'Commission Amount (per unit) *';
    if (isPct) {
      valInput.max = '100';
    } else {
      valInput.removeAttribute('max');
    }
  }

  function renderPicker() {
    var isProd = state.targetType === 'Product';
    var selectedSet = isProd ? state.selectedProductIds : state.selectedCategoryIds;
    var sourceList = isProd ? state.products : state.categories;
    var q = state.pickerSearch.trim().toLowerCase();

    pickerHeading.textContent = (isProd ? 'Select Products' : 'Select Categories') +
      ' (' + selectedSet.size + ' selected)';
    pickerSearchInput.placeholder = isProd ? 'Filter products…' : 'Filter categories…';

    var filtered = !q
      ? sourceList
      : sourceList.filter(function (item) {
          return (item.name || '').toLowerCase().indexOf(q) !== -1;
        });

    if (filtered.length === 0) {
      pickerListEl.innerHTML =
        '<div style="padding: 16px; text-align: center; color: var(--text-med); font-size: 13px;">' +
          'No ' + (isProd ? 'products' : 'categories') + ' found.' +
        '</div>';
      return;
    }

    pickerListEl.innerHTML = filtered.map(function (item) {
      var checked = selectedSet.has(item.id);
      var priceHtml = isProd && item.price != null
        ? '<span style="font-size: 12px; color: var(--text-med);">' + Number(item.price).toFixed(2) + '</span>'
        : '';
      return (
        '<label class="cg-picker-item' + (checked ? ' checked' : '') + '">' +
          '<span class="cg-picker-left">' +
            '<input type="checkbox" data-item-id="' + item.id + '"' + (checked ? ' checked' : '') + ' />' +
            '<span>' + escapeHtml(item.name) + '</span>' +
          '</span>' +
          priceHtml +
        '</label>'
      );
    }).join('');
  }

  function loadAll() {
    Promise.all([
      Api.get('/api/sales-commission/groups'),
      Api.get('/api/products?limit=500', { locationId: 'all' }),
      Api.get('/api/categories?limit=500', { locationId: 'all' }),
    ])
      .then(function (results) {
        state.groups = (results[0] && results[0].groups) || [];
        state.products = (results[1] && results[1].products) || [];
        state.categories = (results[2] && results[2].categories) || [];
        renderStats();
        renderTable();
      })
      .catch(function (err) {
        toast(err.message || 'Could not load commission groups.', 'error');
        tableHost.innerHTML =
          '<div class="state"><h4>Failed to load</h4><p>' + escapeHtml(err.message || 'Error') + '</p></div>';
      });
  }

  var editingCgLoc = null;
  var cgMasterToggle = document.getElementById('cg-update-master');
  var cgMasterWrap = document.getElementById('cg-update-master-wrap');

  function syncCgMasterLock() {
    var locked = Boolean(editingCgLoc && !(cgMasterToggle && cgMasterToggle.checked));
    nameInput.disabled = locked;
    targetSelect.disabled = locked;
    pickerSearchInput.disabled = locked;
    var listEl = document.getElementById('cg-picker-list');
    if (listEl) {
      var cbs = listEl.querySelectorAll('input[type="checkbox"]');
      for (var i = 0; i < cbs.length; i++) cbs[i].disabled = locked;
    }
  }
  if (cgMasterToggle) {
    cgMasterToggle.addEventListener('change', syncCgMasterLock);
  }

  function mountLocationPicker(selectedIds) {
    state.locationPicker = Portal.LocationPicker.mount('cg-location-picker', {
      mode: 'multi',
      selectedIds: selectedIds,
      label: 'Assign to Locations *',
      hint: 'Select every location where this commission group applies.',
    });
  }

  function openCreateModal() {
    state.editingId = null;
    editingCgLoc = null;
    modalTitle.textContent = 'Add Commission Group';
    saveBtn.textContent = 'Create Group';
    form.reset();
    clearModalError();
    Portal.renderEditingLocationBanner('cg-edit-loc-banner', null);
    if (cgMasterWrap) cgMasterWrap.style.display = 'none';
    syncCgMasterLock();
    var cgHost = document.getElementById('cg-location-picker');
    if (cgHost) cgHost.style.display = '';
    var defLoc = Portal.Location.resolveForWrite();
    mountLocationPicker(defLoc ? [defLoc] : undefined);
    state.targetType = 'Product';
    targetSelect.value = 'Product';
    typeSelect.value = 'Percentage';
    minUnitsInput.value = '0';
    minInput.value = '0';
    statusSelect.value = 'Active';
    state.selectedProductIds = new Set();
    state.selectedCategoryIds = new Set();
    state.pickerSearch = '';
    pickerSearchInput.value = '';
    syncTypeInput();
    renderPicker();
    Portal.openModal('cg-modal');
    nameInput.focus();
  }

  function openEditFormForLocation(g, loc) {
    state.editingId = g.id;
    editingCgLoc = loc || null;
    var eff = (g && loc) ? Portal.getEffectiveValuesForLocation(g, loc.id) : g;

    modalTitle.textContent = 'Edit Commission Group' + (loc ? (' — ' + loc.name) : '');
    saveBtn.textContent = 'Save Changes';
    clearModalError();
    Portal.renderEditingLocationBanner('cg-edit-loc-banner', editingCgLoc);

    var cgHost = document.getElementById('cg-location-picker');
    state.locationPicker = null;
    if (cgHost) { cgHost.innerHTML = ''; cgHost.style.display = 'none'; }
    if (cgMasterWrap) cgMasterWrap.style.display = '';
    if (cgMasterToggle) cgMasterToggle.checked = false;

    nameInput.value = g.name || '';
    state.targetType = g.target_type || 'Product';
    targetSelect.value = state.targetType;
    typeSelect.value = eff.commission_type || 'Percentage';
    valInput.value = String(eff.commission_value != null ? eff.commission_value : 0);
    minUnitsInput.value = String(eff.minimum_units != null ? eff.minimum_units : 0);
    minInput.value = String(eff.minimum_amount != null ? eff.minimum_amount : (eff.minimum_order_amount != null ? eff.minimum_order_amount : 0));
    statusSelect.value = eff.status || 'Active';
    state.selectedProductIds = new Set(Array.isArray(g.product_ids) ? g.product_ids : []);
    state.selectedCategoryIds = new Set(Array.isArray(g.category_ids) ? g.category_ids : []);
    state.pickerSearch = '';
    pickerSearchInput.value = '';
    syncTypeInput();
    renderPicker();
    syncCgMasterLock();
    Portal.openModal('cg-modal');
  }

  function openEditModal(g) {
    var CG_FIELDS = [
      { name: 'commission_type', label: 'Commission Type', type: 'select', options: ['Percentage', 'Fixed'], defaultValue: 'Percentage' },
      { name: 'commission_value', label: 'Commission Value', type: 'number', min: 0, step: '0.01', defaultValue: 0 },
      { name: 'minimum_units', label: 'Minimum Units', type: 'number', min: 0, step: 1, defaultValue: 0 },
      { name: 'minimum_order_amount', label: 'Minimum Order Amount', type: 'number', min: 0, step: '0.01', defaultValue: 0 },
      { name: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], defaultValue: 'Active' },
    ];

    Portal.LocationEditSelector.open({
      entityTitle: 'Edit Commission Group — ' + (g.name || ''),
      record: g,
      fields: CG_FIELDS,
      getBaseValues: function (rec, srcLocId) {
        var eff = Portal.getEffectiveValuesForLocation(rec, srcLocId);
        return {
          commission_type: eff.commission_type || 'Percentage',
          commission_value: eff.commission_value != null ? eff.commission_value : 0,
          minimum_units: eff.minimum_units != null ? eff.minimum_units : 0,
          minimum_order_amount: eff.minimum_order_amount != null ? eff.minimum_order_amount : (eff.minimum_amount != null ? eff.minimum_amount : 0),
          status: eff.status === 'Inactive' ? 'Inactive' : 'Active',
        };
      },
      getLocationSummary: function (loc, ov) {
        var eff = ov || g;
        var valStr = eff.commission_type === 'Percentage' ? (eff.commission_value + '%') : ('₹' + eff.commission_value);
        return valStr + ' • Min Units: ' + (eff.minimum_units || 0) + ' • ' + (eff.status || 'Active');
      },
      validateCustomValues: function (vals, loc) {
        var v = Number(vals.commission_value);
        if (!isFinite(v) || v < 0) return loc.name + ': Commission value must be >= 0.';
        if (vals.commission_type === 'Percentage' && v > 100) return loc.name + ': Commission percentage cannot exceed 100%.';
        return null;
      },
      onSelectLocation: function (loc) {
        openEditFormForLocation(g, loc);
      },
      onAssignLocations: function (assignments, sourceLocId) {
        return Api.put('/api/sales-commission/groups/' + g.id, {
          edit_scope: 'assign_locations',
          source_location_id: sourceLocId,
          new_location_assignments: assignments,
        }).then(function () {
          toast('Commission group assigned to selected location(s).');
          return loadAll();
        });
      },
    });
  }

  function closeModal() {
    editingCgLoc = null;
    Portal.closeModal('cg-modal');
  }

  document.getElementById('add-btn').addEventListener('click', openCreateModal);
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  Portal.bindModalDismiss('cg-modal');

  searchInput.addEventListener('input', function () {
    state.search = searchInput.value;
    renderTable();
  });

  targetSelect.addEventListener('change', function () {
    state.targetType = targetSelect.value || 'Product';
    state.pickerSearch = '';
    pickerSearchInput.value = '';
    renderPicker();
  });

  typeSelect.addEventListener('change', syncTypeInput);

  pickerSearchInput.addEventListener('input', function () {
    state.pickerSearch = pickerSearchInput.value;
    renderPicker();
  });

  pickerListEl.addEventListener('change', function (e) {
    var itemId = parseInt(e.target.getAttribute('data-item-id'), 10);
    if (isNaN(itemId)) return;
    var selectedSet = state.targetType === 'Product' ? state.selectedProductIds : state.selectedCategoryIds;
    if (e.target.checked) selectedSet.add(itemId);
    else selectedSet.delete(itemId);
    renderPicker();
  });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    clearModalError();

    var trimmedName = nameInput.value.trim();
    if (!trimmedName) return showModalError('Commission group name is required.');

    var minUnitsRaw = String(minUnitsInput.value || '0').trim();
    var minUnits = minUnitsRaw === '' ? 0 : Number(minUnitsRaw);
    var minAmt = parseFloat(minInput.value || '0');
    var val = parseFloat(valInput.value);
    if (!isFinite(minUnits) || Math.floor(minUnits) !== minUnits || minUnits < 0) {
      return showModalError('Minimum units must be a whole number of 0 or greater.');
    }
    if (!isFinite(minAmt) || minAmt < 0) {
      return showModalError('Minimum amount must be 0 or greater.');
    }
    if (!isFinite(val) || val < 0) {
      return showModalError('Please enter a valid commission amount/percentage.');
    }
    if (typeSelect.value === 'Percentage' && val > 100) {
      return showModalError('Commission percentage cannot exceed 100%.');
    }

    var isMasterAllowed = !editingCgLoc || (cgMasterToggle && cgMasterToggle.checked);
    var productIds = Array.from(state.selectedProductIds);
    var categoryIds = Array.from(state.selectedCategoryIds);
    if (isMasterAllowed && state.targetType === 'Product' && productIds.length === 0) {
      return showModalError('Select at least one product for this commission group.');
    }
    if (isMasterAllowed && state.targetType === 'Category' && categoryIds.length === 0) {
      return showModalError('Select at least one category for this commission group.');
    }

    var locErr = (!editingCgLoc && state.locationPicker) ? state.locationPicker.validate() : null;
    if (locErr) return showModalError(locErr);

    var body;
    var reqOpts;
    if (state.editingId && editingCgLoc) {
      body = {
        edit_scope: 'location',
        location_id: editingCgLoc.id,
        commission_type: typeSelect.value,
        minimum_units: minUnits,
        minimum_amount: minAmt,
        minimum_order_amount: minAmt,
        commission_value: val,
        status: statusSelect.value || 'Active',
      };
      if (isMasterAllowed) {
        body.update_master = true;
        body.name = trimmedName;
        body.target_type = state.targetType;
        body.product_ids = state.targetType === 'Product' ? productIds : [];
        body.category_ids = state.targetType === 'Category' ? categoryIds : [];
      }
      reqOpts = { locationId: editingCgLoc.id };
    } else {
      var selectedLocationIds = state.locationPicker
        ? state.locationPicker.getSelectedIds()
        : [];
      if (selectedLocationIds.length === 0) {
        var fallbackLoc = Portal.Location.resolveForWrite();
        if (fallbackLoc) selectedLocationIds = [fallbackLoc];
      }

      body = {
        name: trimmedName,
        location_ids: selectedLocationIds,
        location_id: selectedLocationIds[0],
        target_type: state.targetType,
        commission_type: typeSelect.value,
        minimum_units: minUnits,
        minimum_amount: minAmt,
        minimum_order_amount: minAmt,
        commission_value: val,
        status: statusSelect.value || 'Active',
        product_ids: state.targetType === 'Product' ? productIds : [],
        category_ids: state.targetType === 'Category' ? categoryIds : [],
      };
      reqOpts = selectedLocationIds.length > 1
        ? { locationId: 'all' }
        : (selectedLocationIds[0] ? { locationId: selectedLocationIds[0] } : undefined);
    }

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    var req = state.editingId
      ? Api.put('/api/sales-commission/groups/' + state.editingId, body, reqOpts)
      : Api.post('/api/sales-commission/groups', body, reqOpts);

    req
      .then(function (res) {
        closeModal();
        toast((res && res.message) || 'Commission group saved.');
        loadAll();
      })
      .catch(function (err) {
        showModalError(err.message || 'Failed to save commission group.');
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = state.editingId ? 'Save Changes' : 'Create Group';
      });
  });

  tableHost.addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    var id = parseInt(btn.getAttribute('data-id'), 10);
    var group = state.groups.filter(function (g) { return g.id === id; })[0];
    if (!group) return;

    var gLocId = group.location_id || (Array.isArray(group.location_ids) && group.location_ids[0]);
    var rowOpts = gLocId ? { locationId: gLocId } : undefined;

    if (act === 'edit') {
      openEditModal(group);
    } else if (act === 'toggle') {
      var nextStatus = group.status === 'Active' ? 'Inactive' : 'Active';
      Api.patch('/api/sales-commission/groups/' + group.id + '/status', { status: nextStatus }, rowOpts)
        .then(function (res) {
          toast((res && res.message) || 'Group marked ' + nextStatus + '.');
          loadAll();
        })
        .catch(function (err) {
          toast(err.message || 'Failed to update status.', 'error');
        });
    } else if (act === 'delete') {
      Portal.confirmAction({
        title: 'Delete Commission Group?',
        message: 'Delete "' + group.name + '"? Future orders will fall back cleanly without affecting historical commissions.',
        confirmLabel: 'Delete Group',
        danger: true,
      }).then(function (ok) {
        if (!ok) return;
        Api.del('/api/sales-commission/groups/' + group.id, rowOpts)
          .then(function (res) {
            toast((res && res.message) || 'Commission group deleted.');
            loadAll();
          })
          .catch(function (err) {
            toast(err.message || 'Failed to delete commission group.', 'error');
          });
      });
    }
  });

  window.addEventListener('portal:location-change', loadAll);
  Portal.Location.ready().then(loadAll);
})();
