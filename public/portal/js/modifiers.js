/**
 * Add Modifier management for Normal Backend Admin Panel.
 * Mirrors Smart Ordering Admin Panel's ModifiersPage functionality & APIs.
 */
(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;

  if (!Portal.initPage('modifiers')) return;

  var state = {
    page: 1,
    limit: 20,
    search: '',
    status: '',
    total: 0,
    totalPages: 1,
  };

  var modifiers = [];
  var editingId = null;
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
        '<span class="pagination-info">Showing ' + from + '–' + to + ' of ' + state.total + ' modifiers</span>' +
        '<div class="pagination-controls">' + btns + '</div>' +
      '</div>';

    paginationHost.querySelectorAll('[data-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        var p = parseInt(btn.getAttribute('data-page'), 10);
        if (p < 1 || p > state.totalPages) return;
        state.page = p;
        load();
      });
    });
  }

  function renderTable() {
    if (state.total === 0 && !state.search && !state.status) {
      host.innerHTML =
        '<div class="state"><h4>No modifiers found</h4>' +
        '<p>Click <strong>+ Add Modifier</strong> to create one (e.g., Extra Cheese, Bacon, Extra Patty).</p></div>';
      paginationHost.innerHTML = '';
      return;
    }

    if (modifiers.length === 0) {
      host.innerHTML =
        '<div class="state"><h4>No matches</h4><p>No modifiers match the current search or status filter.</p></div>';
      paginationHost.innerHTML = '';
      return;
    }

    host.innerHTML =
      '<div class="table-wrap"><table><thead><tr>' +
        '<th>Modifier Name</th><th>Additional Price</th><th>Used In Sets</th><th>Status</th>' +
        '<th class="actions-col">Actions</th>' +
      '</tr></thead><tbody>' +
      modifiers.map(function (mod) {
        var locMeta = (mod.locations || mod.location_ids)
          ? '<div style="margin-top:4px;">' + Portal.renderLocationBadges(mod, 2) + '</div>'
          : '';
        return '<tr>' +
          '<td><div class="cell-strong">' + escapeHtml(mod.name) + '</div>' + locMeta + '</td>' +
          '<td><span class="mod-chip price-chip">+' + escapeHtml(formatMoney(mod.price)) + '</span></td>' +
          '<td>' + (Number(mod.modifier_set_count) || 0) + ' set(s)</td>' +
          '<td>' + statusBadge(mod.status) + '</td>' +
          '<td class="actions-col"><div class="row-actions">' +
            '<button class="btn-link edit" data-act="edit" data-id="' + mod.id + '">Edit</button>' +
            '<button class="btn-link danger" data-act="delete" data-id="' + mod.id + '">Delete</button>' +
          '</div></td>' +
        '</tr>';
      }).join('') +
      '</tbody></table></div>';

    renderPagination();
  }

  function load() {
    host.innerHTML = '<div class="state"><div class="spinner"></div><p>Loading modifiers…</p></div>';
    paginationHost.innerHTML = '';
    var qs = new URLSearchParams({
      page: String(state.page),
      limit: String(state.limit),
    });
    if (state.search) qs.set('search', state.search);
    if (state.status) qs.set('status', state.status);

    return Api.get('/api/modifiers?' + qs.toString())
      .then(function (res) {
        modifiers = res.modifiers || [];
        state.total = res.total || 0;
        state.totalPages = res.totalPages || 1;
        renderStats(res.stats);
        renderTable();
      })
      .catch(function (err) {
        host.innerHTML = '<div class="state"><h4>Could not load modifiers</h4><p>' +
          escapeHtml(err.message) + '</p></div>';
      });
  }

  function showAlert(msg) {
    alertBox.textContent = msg;
    alertBox.className = 'alert alert-error show';
  }

  function clearAlert() {
    alertBox.className = 'alert alert-error';
  }

  var modLocPicker = null;
  var editingLoc = null;
  var initialModMasterName = '';
  var modMasterToggle = document.getElementById('mod_update_master');
  function syncModMasterAutoCheck() {
    if (!editingLoc || !modMasterToggle) return;
    modMasterToggle.checked = String(document.getElementById('mod_name').value || '').trim() !== initialModMasterName;
  }
  document.getElementById('mod_name').addEventListener('input', syncModMasterAutoCheck);

  function openModifierFormModal(mod, locationObj) {
    editingId = mod ? mod.id : null;
    editingLoc = locationObj || null;
    var eff = (mod && locationObj)
      ? Portal.getEffectiveValuesForLocation(mod, locationObj.id)
      : mod;

    document.getElementById('modal-title').textContent =
      eff ? ('Edit Modifier' + (locationObj ? ' — ' + locationObj.name : '')) : 'Add Modifier';
    document.getElementById('modal-save').textContent = eff ? 'Save Changes' : 'Create Modifier';
    document.getElementById('mod_name').value = eff ? (eff.name || '') : '';
    document.getElementById('mod_price').value = eff ? (Number(eff.price || 0).toFixed(2)) : '0.00';
    document.getElementById('mod_status').value = eff && eff.status === 'Inactive' ? 'Inactive' : 'Active';
    clearAlert();
    Portal.renderEditingLocationBanner('mod-edit-loc-banner', editingLoc);

    var masterWrap = document.getElementById('mod-update-master-wrap');
    var locPickerEl = document.getElementById('modifier-location-picker');
    document.getElementById('mod_name').disabled = false;
    if (editingLoc) {
      initialModMasterName = String(document.getElementById('mod_name').value || '').trim();
      if (masterWrap) masterWrap.style.display = '';
      if (modMasterToggle) modMasterToggle.checked = false;
      modLocPicker = null;
      if (locPickerEl) {
        locPickerEl.innerHTML = '';
        locPickerEl.style.display = 'none';
      }
    } else {
      initialModMasterName = '';
      if (masterWrap) masterWrap.style.display = 'none';
      if (locPickerEl) locPickerEl.style.display = '';
      modLocPicker = Portal.LocationPicker.mount('modifier-location-picker', {
        mode: 'multi',
        includeInactive: Boolean(mod),
        selectedIds: mod ? (mod.location_ids || (mod.location_id ? [mod.location_id] : [])) : undefined,
        label: 'Visible in Locations *',
      });
    }
    Portal.openModal('modifier-modal');
    document.getElementById('mod_name').focus();
  }

  function openModal(mod) {
    if (!mod) {
      openModifierFormModal(null, null);
      return;
    }

    var MODIFIER_FIELDS = [
      { name: 'price', label: 'Price', type: 'number', min: 0, step: '0.01', defaultValue: 0 },
      { name: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], defaultValue: 'Active' },
    ];

    Portal.LocationEditSelector.open({
      entityTitle: 'Edit Modifier — ' + (mod.name || ''),
      record: mod,
      fields: MODIFIER_FIELDS,
      getBaseValues: function (rec, srcLocId) {
        var eff = Portal.getEffectiveValuesForLocation(rec, srcLocId);
        return {
          price: Number(eff.price || 0).toFixed(2),
          status: eff.status === 'Inactive' ? 'Inactive' : 'Active',
        };
      },
      getLocationSummary: function (loc, ov) {
        var eff = ov || mod;
        return '₹' + Number(eff.price || 0).toFixed(2) + ' • ' + (eff.status || 'Active');
      },
      validateCustomValues: function (vals, loc) {
        var p = Number(vals.price);
        if (!isFinite(p) || p < 0) return loc.name + ': Modifier Price must be a valid non-negative number.';
        return null;
      },
      onSelectLocation: function (loc) {
        Api.get('/api/modifiers/' + mod.id, { locationId: loc.id })
          .then(function (res) {
            openModifierFormModal((res && res.modifier) ? res.modifier : mod, loc);
          })
          .catch(function () {
            openModifierFormModal(mod, loc);
          });
      },
      onAssignLocations: function (assignments, sourceLocId) {
        return Api.put('/api/modifiers/' + mod.id, {
          edit_scope: 'assign_locations',
          source_location_id: sourceLocId,
          new_location_assignments: assignments,
        }).then(function () {
          toast('Modifier assigned to selected location(s).');
          return load();
        });
      },
    });
  }

  function closeModal() {
    Portal.closeModal('modifier-modal');
    editingId = null;
    editingLoc = null;
  }

  function submit(event) {
    event.preventDefault();
    clearAlert();

    var cleanName = String(document.getElementById('mod_name').value || '').trim();
    var rawPrice = String(document.getElementById('mod_price').value || '').trim();
    var numericPrice = Number(rawPrice);
    var statusVal = document.getElementById('mod_status').value === 'Inactive' ? 'Inactive' : 'Active';
    var isMasterAllowed = !editingLoc || (cleanName !== initialModMasterName) || Boolean(modMasterToggle && modMasterToggle.checked);

    if (isMasterAllowed && !cleanName) {
      showAlert('Modifier Name is required.');
      return;
    }
    if (rawPrice === '' || !isFinite(numericPrice) || numericPrice < 0) {
      showAlert('Modifier Price must be a valid non-negative number.');
      return;
    }
    var locErr = (!editingLoc && modLocPicker) ? modLocPicker.validate() : null;
    if (locErr) {
      showAlert(locErr);
      return;
    }

    var saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    var payload;
    var reqOpts;
    if (editingId && editingLoc) {
      payload = {
        edit_scope: 'location',
        location_id: editingLoc.id,
        price: Number(numericPrice.toFixed(2)),
        status: statusVal,
      };
      if (isMasterAllowed) {
        payload.update_master = true;
        payload.name = cleanName;
      }
      reqOpts = { locationId: editingLoc.id };
    } else {
      payload = {
        name: cleanName,
        price: Number(numericPrice.toFixed(2)),
        status: statusVal,
        location_ids: modLocPicker ? modLocPicker.getSelectedIds() : undefined,
      };
    }

    var req = editingId
      ? Api.put('/api/modifiers/' + editingId, payload, reqOpts)
      : Api.post('/api/modifiers', payload);

    req
      .then(function () {
        toast(editingId ? 'Modifier updated successfully.' : 'Modifier created successfully.');
        var wasEdit = !!editingId;
        closeModal();
        if (!wasEdit) state.page = 1;
        return load();
      })
      .catch(function (err) {
        showAlert(err.message || 'Failed to save modifier.');
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = editingId ? 'Save Changes' : 'Create Modifier';
      });
  }

  function remove(mod) {
    var usedCount = Number(mod.modifier_set_count || 0);
    var detail = usedCount > 0
      ? 'It is currently linked to ' + usedCount + ' Modifier Set(s) and will be unlinked cleanly. Past orders and reports remain completely intact.'
      : 'Past orders and reports remain completely intact.';

    Portal.confirmAction({
      title: 'Delete "' + mod.name + '"?',
      message: detail,
      confirmLabel: 'Delete Modifier',
      danger: true,
    }).then(function (ok) {
      if (!ok) return;
      Api.del('/api/modifiers/' + mod.id)
        .then(function () {
          toast('Modifier deleted successfully.');
          return load();
        })
        .catch(function (err) {
          toast(err.message || 'Failed to delete modifier.', 'error');
        });
    });
  }

  host.addEventListener('click', function (event) {
    var act = event.target.getAttribute('data-act');
    if (!act) return;
    var id = parseInt(event.target.getAttribute('data-id'), 10);
    var mod = modifiers.filter(function (m) { return m.id === id; })[0];
    if (!mod) return;
    if (act === 'edit') openModal(mod);
    else if (act === 'delete') remove(mod);
  });

  document.getElementById('add-btn').addEventListener('click', function () {
    openModal(null);
  });
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modifier-form').addEventListener('submit', submit);
  Portal.bindModalDismiss('modifier-modal', closeModal);

  document.getElementById('status-filter').addEventListener('change', function (e) {
    state.status = e.target.value;
    state.page = 1;
    load();
  });

  document.getElementById('search').addEventListener('input', function (e) {
    clearTimeout(searchDebounce);
    var term = e.target.value.trim();
    searchDebounce = setTimeout(function () {
      state.search = term;
      state.page = 1;
      load();
    }, 250);
  });

  load();

  window.addEventListener('portal:location-change', function () {
    state.page = 1;
    load();
  });
})();
