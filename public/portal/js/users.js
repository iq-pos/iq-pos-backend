/**
 * Users page.
 *
 * Lists every account under the business. The owner's Admin row is shown for
 * context but its actions are disabled — it is the account that grants access
 * to this page, and the API refuses to change it here regardless.
 */

(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var formatDate = Portal.formatDate;
  var toast = Portal.toast;

  var currentUser = Portal.initPage('users');
  if (!currentUser) return;

  var usersState = {
    page: 1,
    limit: 20,
    search: '',
    total: 0,
    totalPages: 1,
  };

  var users = [];
  var availableGroups = [];
  var selectedGroupIds = new Set();
  var editingId = null;
  var locationPicker = null;

  var tableHost = document.getElementById('table-host');
  var paginationHost = document.getElementById('pagination-host');
  var searchInput = document.getElementById('search');
  var modalAlert = document.getElementById('modal-alert');
  var passwordInput = document.getElementById('password');
  var passwordHint = document.getElementById('password-hint');
  var commissionModeSelect = document.getElementById('commission_mode');
  var userCommWrap = document.getElementById('user-commission-wrap');
  var commModeNote = document.getElementById('commission-mode-note');
  var groupsHeading = document.getElementById('commission-groups-heading');
  var groupsSearchInput = document.getElementById('commission-groups-search');
  var groupsListEl = document.getElementById('commission-groups-list');
  var saveBtn = document.getElementById('modal-save');
  var searchDebounce = null;

  // ── Rendering ─────────────────────────────────────────

  function statusBadge(status) {
    var cls = status === 'Active' ? 'badge-active' : 'badge-inactive';
    return '<span class="badge ' + cls + '"><span class="dot"></span>' + status + '</span>';
  }

  function roleBadge(role) {
    return role === 'Admin'
      ? '<span class="badge badge-admin">Admin</span>'
      : '<span class="badge badge-staff">Staff</span>';
  }

  function renderStats(stats) {
    if (stats) {
      document.getElementById('stat-total').textContent = stats.total || 0;
      document.getElementById('stat-active').textContent = stats.active || 0;
      document.getElementById('stat-inactive').textContent = stats.inactive || 0;
    }
  }

  function renderRow(user) {
    // The owner account is read-only here; so is your own row, since locking
    // yourself out mid-session is never the intent.
    var isAdmin = user.role === 'Admin';
    var isSelf = user.id === currentUser.id;
    var locked = isAdmin || isSelf;
    var lockReason = isAdmin
      ? 'The administrator account is managed from the Account screen'
      : 'You cannot change your own account here';

    var toggleLabel = user.status === 'Active' ? 'Deactivate' : 'Activate';
    var disabled = locked ? ' disabled title="' + lockReason + '"' : '';

    var mode = user.commission_mode || (user.sales_commission_percentage != null ? 'user' : 'none');
    var modeBadgeClass = mode === 'both' || mode === 'user' ? 'badge-active' : (mode === 'business' ? 'badge-primary' : 'badge-inactive');
    var modeLabel = mode === 'both' ? 'Both' : (mode === 'user' ? 'User' : (mode === 'business' ? 'Business' : 'None'));
    var pctHtml = (mode === 'user' || mode === 'both') && user.sales_commission_percentage != null
      ? ' <strong>' + Number(user.sales_commission_percentage).toFixed(2) + '%</strong>'
      : '';
    var uGroups = Array.isArray(user.commission_groups) ? user.commission_groups : [];
    var groupsHtml = uGroups.length > 0
      ? '<div class="cell-sub">Groups: ' +
          uGroups.slice(0, 2).map(function (g) { return escapeHtml(g.name); }).join(', ') +
          (uGroups.length > 2 ? ' +' + (uGroups.length - 2) : '') +
        '</div>'
      : '';

    var locBadgesHtml = isAdmin
      ? '<span class="loc-badge">All Locations</span>'
      : Portal.renderLocationBadges(user, 2);

    return (
      '<tr>' +
        '<td>' +
          '<div class="cell-strong">' + escapeHtml(user.username) + '</div>' +
          (isSelf ? '<div class="cell-sub">That’s you</div>' : '') +
        '</td>' +
        '<td>' + locBadgesHtml + '</td>' +
        '<td>' + escapeHtml(user.email) + '</td>' +
        '<td>' + roleBadge(user.role) + '</td>' +
        '<td><span class="badge ' + modeBadgeClass + '">' + modeLabel + '</span>' + pctHtml + groupsHtml + '</td>' +
        '<td>' + statusBadge(user.status) + '</td>' +
        '<td>' + formatDate(user.created_at) + '</td>' +
        '<td class="actions-col"><div class="row-actions">' +
          '<button class="btn-link edit" data-act="edit" data-id="' + user.id + '"' +
            (isAdmin ? ' disabled title="' + lockReason + '"' : '') + '>Edit</button>' +
          '<button class="btn-link" data-act="toggle" data-id="' + user.id + '"' +
            disabled + '>' + toggleLabel + '</button>' +
          '<button class="btn-link danger" data-act="delete" data-id="' + user.id + '"' +
            disabled + '>Delete</button>' +
        '</div></td>' +
      '</tr>'
    );
  }

  function renderTable() {
    if (usersState.total === 0 && !usersState.search) {
      tableHost.innerHTML =
        '<div class="state"><h4>No users yet</h4><p>Add accounts for the waiters and cashiers who ' +
        'will sign in to the POS applications.</p>' +
        '<button class="btn btn-primary" id="empty-add">+ Add User</button></div>';
      document.getElementById('empty-add').addEventListener('click', openCreate);
      paginationHost.innerHTML = '';
      return;
    }

    if (users.length === 0) {
      tableHost.innerHTML =
        '<div class="state"><h4>No matches</h4>' +
        '<p>No username or email matches "' + escapeHtml(usersState.search) + '".</p></div>';
      paginationHost.innerHTML = '';
      return;
    }

    tableHost.innerHTML =
      '<div class="table-wrap"><table>' +
        '<thead><tr>' +
          '<th>Username</th><th>Locations</th><th>Email</th><th>Role</th><th>Commission</th>' +
          '<th>Status</th><th>Created</th><th class="actions-col">Actions</th>' +
        '</tr></thead>' +
        '<tbody>' + users.map(renderRow).join('') + '</tbody>' +
      '</table></div>';

    renderPagination();
  }

  function renderPagination() {
    var total = usersState.total;
    var page = usersState.page;
    var limit = usersState.limit;
    var totalPages = usersState.totalPages;

    if (totalPages <= 1) { paginationHost.innerHTML = ''; return; }

    var from = (page - 1) * limit + 1;
    var to = Math.min(page * limit, total);

    var btns = '<button class="pagination-btn" data-page="' + (page - 1) + '"' +
      (page <= 1 ? ' disabled' : '') + '>&#8592; Prev</button>';

    pageWindow(page, totalPages).forEach(function (p, idx, arr) {
      if (idx > 0 && p - arr[idx - 1] > 1) btns += '<span class="pagination-ellipsis">…</span>';
      btns += '<button class="pagination-btn' + (p === page ? ' active' : '') + '" data-page="' + p + '">' + p + '</button>';
    });

    btns += '<button class="pagination-btn" data-page="' + (page + 1) + '"' +
      (page >= totalPages ? ' disabled' : '') + '>Next &#8594;</button>';

    paginationHost.innerHTML =
      '<div class="pagination-wrap">' +
        '<span class="pagination-info">Showing ' + from + '–' + to + ' of ' + total + ' users</span>' +
        '<div class="pagination-controls">' + btns + '</div>' +
      '</div>';

    paginationHost.querySelectorAll('[data-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        var p = parseInt(btn.getAttribute('data-page'), 10);
        if (p < 1 || p > totalPages) return;
        usersState.page = p;
        load();
      });
    });
  }

  function pageWindow(current, total) {
    var pages = [];
    for (var p = 1; p <= total; p++) {
      if (p === 1 || p === total || (p >= current - 2 && p <= current + 2)) pages.push(p);
    }
    return pages;
  }

  function showLoading() {
    tableHost.innerHTML =
      '<div class="state"><div class="spinner"></div><p>Loading users…</p></div>';
  }

  // ── Data ──────────────────────────────────────────────

  function loadGroups() {
    return Api.get('/api/sales-commission/groups', { locationId: 'all' })
      .then(function (payload) {
        availableGroups = (payload && payload.groups) || [];
      })
      .catch(function () {
        availableGroups = [];
      });
  }

  var editingUserLoc = null;
  var userMasterToggle = document.getElementById('user_update_master');
  var userMasterWrap = document.getElementById('user-update-master-wrap');

  function syncUserMasterLock() {
    var locked = Boolean(editingUserLoc && !(userMasterToggle && userMasterToggle.checked));
    document.getElementById('username').disabled = locked;
    document.getElementById('email').disabled = locked;
    passwordInput.disabled = locked;
  }
  if (userMasterToggle) {
    userMasterToggle.addEventListener('change', syncUserMasterLock);
  }

  function groupMatchesSelectedUserLocations(group, explicitLocIds) {
    var locIds = Array.isArray(explicitLocIds)
      ? explicitLocIds
      : (editingUserLoc ? [editingUserLoc.id] : (locationPicker ? locationPicker.getSelectedIds() : null));
    if (!locIds || locIds.length === 0) return true;
    var locSet = new Set(locIds.map(Number));
    if (Array.isArray(group.location_ids) && group.location_ids.length > 0) {
      return group.location_ids.some(function (id) { return locSet.has(Number(id)); });
    }
    if (group.location_id != null) {
      return locSet.has(Number(group.location_id));
    }
    return true;
  }

  function renderCommissionGroupsPicker() {
    groupsHeading.textContent = 'Commission Group (' + selectedGroupIds.size + ' selected)';
    var q = (groupsSearchInput.value || '').trim().toLowerCase();
    var filtered = availableGroups.filter(function (g) {
      if (!groupMatchesSelectedUserLocations(g)) return false;
      return !q || (g.name || '').toLowerCase().indexOf(q) !== -1;
    });

    if (filtered.length === 0) {
      groupsListEl.innerHTML =
        '<div style="padding:12px;text-align:center;color:var(--text-med);font-size:12.5px;">' +
          'No Commission Groups available.' +
        '</div>';
      return;
    }

    groupsListEl.innerHTML = filtered.map(function (g) {
      var checked = selectedGroupIds.has(g.id);
      var rateText = g.commission_type === 'Percentage'
        ? Number(g.commission_value || 0).toFixed(2) + '%'
        : Number(g.commission_value || 0).toFixed(2) + '/unit';
      return (
        '<label style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 8px;border-radius:6px;cursor:pointer;font-size:13px;background:' + (checked ? '#eff6ff' : 'transparent') + ';">' +
          '<span style="display:flex;align-items:center;gap:8px;">' +
            '<input type="checkbox" data-gid="' + g.id + '"' + (checked ? ' checked' : '') + ' />' +
            '<span style="font-weight:' + (checked ? '600' : '500') + ';color:var(--text);">' + escapeHtml(g.name) + '</span>' +
          '</span>' +
          '<span style="font-size:11.5px;color:var(--text-med);">' + escapeHtml(g.target_type) + ' · ' + rateText + '</span>' +
        '</label>'
      );
    }).join('');
  }

  function syncCommissionUI() {
    var mode = commissionModeSelect.value || 'business';
    var allowsUser = mode === 'user' || mode === 'both';
    userCommWrap.style.display = allowsUser ? 'block' : 'none';
    commModeNote.style.display = allowsUser ? 'none' : 'block';
    if (!allowsUser) {
      commModeNote.textContent = mode === 'business'
        ? 'This user receives Business Sales Commission Configuration only.'
        : 'Sales commission is disabled for this user.';
    } else {
      renderCommissionGroupsPicker();
    }
  }

  function load() {
    tableHost.innerHTML = '<div class="state"><div class="spinner"></div><p>Loading users…</p></div>';
    paginationHost.innerHTML = '';
    var url = '/api/users?page=' + usersState.page + '&limit=' + usersState.limit;
    if (usersState.search) url += '&search=' + encodeURIComponent(usersState.search);
    return Api.get(url)
      .then(function (payload) {
        users = payload.users || [];
        var pagination = payload.pagination || {};
        usersState.total = pagination.total || 0;
        usersState.totalPages = pagination.totalPages || 1;
        renderStats(payload.stats || {});
        renderTable();
      })
      .catch(function (error) {
        tableHost.innerHTML =
          '<div class="state"><h4>Could not load users</h4><p>' + escapeHtml(error.message) + '</p></div>';
      });
  }

  // ── Modal ─────────────────────────────────────────────

  function clearModalAlert() {
    modalAlert.className = 'alert';
  }

  function showModalError(message) {
    modalAlert.textContent = message;
    modalAlert.className = 'alert alert-error show';
  }

  function mountLocationPicker(selectedIds) {
    locationPicker = Portal.LocationPicker.mount('user-location-picker', {
      mode: 'multi',
      selectedIds: selectedIds,
      label: 'Assigned Locations *',
      hint: 'Select every location where this staff user can sign in and access orders.',
      onChange: function () {
        renderCommissionGroupsPicker();
      },
    });
  }

  function openCreate() {
    editingId = null;
    editingUserLoc = null;
    clearModalAlert();
    document.getElementById('modal-title').textContent = 'Add User';
    document.getElementById('username').value = '';
    document.getElementById('email').value = '';
    passwordInput.value = '';
    passwordInput.placeholder = 'At least 8 characters';
    passwordHint.textContent =
      'Minimum 8 characters, with at least one letter and one number.';
    document.getElementById('status').value = 'Active';
    Portal.renderEditingLocationBanner('user-edit-loc-banner', null);
    if (userMasterWrap) userMasterWrap.style.display = 'none';
    syncUserMasterLock();
    var uHost = document.getElementById('user-location-picker');
    if (uHost) uHost.style.display = '';
    var defLoc = Portal.Location.resolveForWrite();
    mountLocationPicker(defLoc ? [defLoc] : undefined);
    commissionModeSelect.value = 'business';
    document.getElementById('sales_commission_percentage').value = '';
    selectedGroupIds = new Set();
    groupsSearchInput.value = '';
    syncCommissionUI();
    Portal.openModal('user-modal');
    document.getElementById('username').focus();
  }

  function openUserFormForLocation(user, loc) {
    editingId = user.id;
    editingUserLoc = loc || null;
    var eff = (user && loc) ? Portal.getEffectiveValuesForLocation(user, loc.id) : user;

    clearModalAlert();
    document.getElementById('modal-title').textContent = 'Edit User' + (loc ? (' — ' + loc.name) : '');
    document.getElementById('username').value = user.username;
    document.getElementById('email').value = user.email;
    passwordInput.value = '';
    passwordInput.placeholder = 'Leave blank to keep current password';
    passwordHint.textContent =
      'Leave blank to keep the current password, or type a new one to reset it.';
    document.getElementById('status').value = eff.status || 'Active';

    Portal.renderEditingLocationBanner('user-edit-loc-banner', editingUserLoc);
    if (userMasterWrap) userMasterWrap.style.display = '';
    if (userMasterToggle) userMasterToggle.checked = false;
    syncUserMasterLock();

    var uHost = document.getElementById('user-location-picker');
    locationPicker = null;
    if (uHost) { uHost.innerHTML = ''; uHost.style.display = 'none'; }

    commissionModeSelect.value = eff.commission_mode || (eff.sales_commission_percentage != null ? 'user' : 'business');
    document.getElementById('sales_commission_percentage').value =
      eff.sales_commission_percentage != null ? String(eff.sales_commission_percentage) : '';
    var gIds = Array.isArray(eff.commission_group_ids) ? eff.commission_group_ids : [];
    selectedGroupIds = new Set(gIds);
    groupsSearchInput.value = '';
    syncCommissionUI();
    Portal.openModal('user-modal');
  }

  function buildUserLocationCardHtml(locObj, baseValues) {
    var lid = locObj.id;
    var mode = baseValues.commission_mode || 'business';
    var allowsUser = mode === 'user' || mode === 'both';
    var selGroupSet = new Set((baseValues.commission_group_ids || []).map(Number));
    var matchingGroups = availableGroups.filter(function (g) {
      return groupMatchesSelectedUserLocations(g, [lid]);
    });
    var groupsHtml = matchingGroups.map(function (g) {
      var chk = selGroupSet.has(Number(g.id)) ? ' checked' : '';
      return '<label><input type="checkbox" class="user-card-gid" value="' + g.id + '"' + chk + ' /><span>' + escapeHtml(g.name) + '</span></label>';
    }).join('') || '<span class="hint">No commission groups assigned to this location</span>';

    return (
      '<div class="field">' +
        '<label>Status at ' + escapeHtml(locObj.name) + '</label>' +
        '<select data-user-field="status">' +
          '<option value="Active"' + (baseValues.status !== 'Inactive' ? ' selected' : '') + '>Active</option>' +
          '<option value="Inactive"' + (baseValues.status === 'Inactive' ? ' selected' : '') + '>Inactive</option>' +
        '</select>' +
      '</div>' +
      '<div class="field">' +
        '<label>Commission Type</label>' +
        '<select data-user-field="commission_mode">' +
          '<option value="business"' + (mode === 'business' ? ' selected' : '') + '>Business Commission</option>' +
          '<option value="user"' + (mode === 'user' ? ' selected' : '') + '>User Commission</option>' +
          '<option value="both"' + (mode === 'both' ? ' selected' : '') + '>Both</option>' +
          '<option value="none"' + (mode === 'none' ? ' selected' : '') + '>None</option>' +
        '</select>' +
      '</div>' +
      '<div class="field user-card-comm-wrap" style="' + (allowsUser ? '' : 'display:none;') + '">' +
        '<label>Sales Commission (%)</label>' +
        '<input type="number" data-user-field="sales_commission_percentage" min="0" max="100" step="0.01" placeholder="Optional" value="' +
          escapeHtml(baseValues.sales_commission_percentage != null ? baseValues.sales_commission_percentage : '') + '" />' +
      '</div>' +
      '<div class="field full-span user-card-groups-wrap" style="' + (allowsUser ? '' : 'display:none;') + '">' +
        '<label>Commission Groups</label>' +
        '<div class="loc-sel-checkgrid">' + groupsHtml + '</div>' +
      '</div>'
    );
  }

  function openEdit(user) {
    Portal.LocationEditSelector.open({
      entityTitle: 'Edit User — ' + (user.username || ''),
      record: user,
      getBaseValues: function (rec, srcLocId) {
        var eff = Portal.getEffectiveValuesForLocation(rec, srcLocId);
        return {
          status: eff.status === 'Inactive' ? 'Inactive' : 'Active',
          commission_mode: eff.commission_mode || (eff.sales_commission_percentage != null ? 'user' : 'business'),
          sales_commission_percentage: eff.sales_commission_percentage != null ? eff.sales_commission_percentage : '',
          commission_group_ids: Array.isArray(eff.commission_group_ids) ? eff.commission_group_ids : [],
        };
      },
      getLocationSummary: function (loc, ov) {
        var eff = ov || user;
        var st = eff.status || 'Active';
        var mode = eff.commission_mode || 'business';
        var pct = eff.sales_commission_percentage != null ? (' • ' + eff.sales_commission_percentage + '%') : '';
        return st + ' • Mode: ' + mode + pct;
      },
      renderLocationFields: buildUserLocationCardHtml,
      afterRenderCards: function (cardEl) {
        var modeSel = cardEl.querySelector('[data-user-field="commission_mode"]');
        var commWrap = cardEl.querySelector('.user-card-comm-wrap');
        var grpWrap = cardEl.querySelector('.user-card-groups-wrap');
        if (modeSel) {
          modeSel.addEventListener('change', function () {
            var allows = modeSel.value === 'user' || modeSel.value === 'both';
            if (commWrap) commWrap.style.display = allows ? '' : 'none';
            if (grpWrap) grpWrap.style.display = allows ? '' : 'none';
          });
        }
      },
      readLocationFields: function (cardEl) {
        var statusEl = cardEl.querySelector('[data-user-field="status"]');
        var modeEl = cardEl.querySelector('[data-user-field="commission_mode"]');
        var pctEl = cardEl.querySelector('[data-user-field="sales_commission_percentage"]');
        var mode = modeEl ? modeEl.value : 'business';
        var allows = mode === 'user' || mode === 'both';
        var pctRaw = pctEl ? String(pctEl.value || '').trim() : '';
        var pctVal = allows && pctRaw !== '' ? Math.round(Number(pctRaw) * 100) / 100 : null;
        var gids = [];
        if (allows) {
          var gcbs = cardEl.querySelectorAll('.user-card-gid:checked');
          for (var i = 0; i < gcbs.length; i++) gids.push(parseInt(gcbs[i].value, 10));
        }
        return {
          status: statusEl && statusEl.value === 'Inactive' ? 'Inactive' : 'Active',
          commission_mode: mode,
          sales_commission_percentage: pctVal,
          commission_group_ids: gids,
        };
      },
      validateCustomValues: function (vals, loc) {
        if (vals.sales_commission_percentage !== null && vals.sales_commission_percentage !== undefined) {
          var p = Number(vals.sales_commission_percentage);
          if (!isFinite(p) || p < 0 || p > 100) {
            return loc.name + ': Sales commission percentage must be between 0 and 100.';
          }
        }
        return null;
      },
      onSelectLocation: function (loc) {
        openUserFormForLocation(user, loc);
      },
      onAssignLocations: function (assignments, sourceLocId) {
        var norm = assignments.map(function (a) {
          if (a.mode === 'custom' && a.values) {
            var v = Object.assign({}, a.values);
            if (Array.isArray(v.commission_group_ids)) {
              v.commission_group_ids_json = JSON.stringify(v.commission_group_ids);
            }
            return { location_id: a.location_id, mode: 'custom', values: v };
          }
          return a;
        });
        return Api.put('/api/users/' + user.id, {
          edit_scope: 'assign_locations',
          source_location_id: sourceLocId,
          new_location_assignments: norm,
        }).then(function () {
          toast('User assigned to selected location(s).');
          return load();
        });
      },
    });
  }

  function submitForm(event) {
    event.preventDefault();
    clearModalAlert();

    var isMasterAllowed = !editingUserLoc || (userMasterToggle && userMasterToggle.checked);
    var password = passwordInput.value;
    var mode = commissionModeSelect.value || 'business';
    var allowsUserRules = mode === 'user' || mode === 'both';
    var rawCommission = document.getElementById('sales_commission_percentage').value.trim();
    var parsedCommission = null;
    if (allowsUserRules && rawCommission !== '') {
      var numComm = Number(rawCommission);
      if (!Number.isFinite(numComm) || numComm < 0 || numComm > 100) {
        return showModalError('Sales commission percentage must be between 0 and 100.');
      }
      parsedCommission = Math.round(numComm * 100) / 100;
    }

    var locErr = (!editingUserLoc && locationPicker) ? locationPicker.validate() : null;
    if (locErr) return showModalError(locErr);

    var body;
    var reqOpts;
    if (editingId && editingUserLoc) {
      body = {
        edit_scope: 'location',
        location_id: editingUserLoc.id,
        status: document.getElementById('status').value,
        commission_mode: mode,
        sales_commission_percentage: allowsUserRules ? parsedCommission : null,
        commission_group_ids: allowsUserRules ? Array.from(selectedGroupIds) : [],
      };
      if (isMasterAllowed) {
        body.update_master = true;
        body.username = document.getElementById('username').value.trim();
        body.email = document.getElementById('email').value.trim();
        if (!body.username) return showModalError('Username is required.');
        if (!body.email) return showModalError('Email address is required.');
        if (password) body.password = password;
      }
      reqOpts = { locationId: editingUserLoc.id };
    } else {
      var selectedLocationIds = locationPicker
        ? locationPicker.getSelectedIds()
        : [];
      if (selectedLocationIds.length === 0) {
        var fallbackLoc = Portal.Location.resolveForWrite();
        if (fallbackLoc) selectedLocationIds = [fallbackLoc];
      }

      body = {
        username: document.getElementById('username').value.trim(),
        email: document.getElementById('email').value.trim(),
        status: document.getElementById('status').value,
        location_ids: selectedLocationIds,
        location_id: selectedLocationIds[0],
        commission_mode: mode,
        sales_commission_percentage: allowsUserRules ? parsedCommission : null,
        commission_group_ids: allowsUserRules ? Array.from(selectedGroupIds) : [],
      };

      if (!body.username) return showModalError('Username is required.');
      if (!body.email) return showModalError('Email address is required.');

      if (editingId) {
        if (password) body.password = password;
      } else {
        if (!password) return showModalError('Password is required for a new user.');
        body.password = password;
      }
      reqOpts = selectedLocationIds.length > 1
        ? { locationId: 'all' }
        : (selectedLocationIds[0] ? { locationId: selectedLocationIds[0] } : undefined);
    }

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    var call = editingId
      ? Api.put('/api/users/' + editingId, body, reqOpts)
      : Api.post('/api/users', body, reqOpts);

    call
      .then(function (payload) {
        Portal.closeModal('user-modal');
        toast(payload.message);
        return load();
      })
      .catch(function (error) {
        showModalError(error.message);
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save User';
      });
  }

  // ── Row actions ───────────────────────────────────────

  function toggleStatus(user) {
    var next = user.status === 'Active' ? 'Inactive' : 'Active';

    Portal.confirmAction({
      title: next === 'Active' ? 'Activate user' : 'Deactivate user',
      message:
        next === 'Active'
          ? '“' + user.username + '” will be able to sign in to the POS applications again.'
          : '“' + user.username + '” will be blocked from signing in to the Desktop POS ' +
            'and Mobile POS until reactivated. The account and its credentials are kept.',
      confirmLabel: next === 'Active' ? 'Activate' : 'Deactivate',
      danger: next === 'Inactive',
    }).then(function (confirmed) {
      if (!confirmed) return;

      var uLocId = user.location_id || (Array.isArray(user.location_ids) && user.location_ids[0]);
      Api.patch(
        '/api/users/' + user.id + '/status',
        { status: next },
        uLocId ? { locationId: uLocId } : undefined
      )
        .then(function (payload) {
          toast(payload.message);
          return load();
        })
        .catch(function (error) {
          toast(error.message, 'error');
        });
    });
  }

  function removeUser(user) {
    Portal.confirmAction({
      title: 'Delete user',
      message:
        'Delete “' + user.username + '”? This cannot be undone. Deactivate the account ' +
        'instead if the person may return.',
      confirmLabel: 'Delete',
      danger: true,
    }).then(function (confirmed) {
      if (!confirmed) return;

      var uLocId = user.location_id || (Array.isArray(user.location_ids) && user.location_ids[0]);
      Api.del('/api/users/' + user.id, uLocId ? { locationId: uLocId } : undefined)
        .then(function (payload) {
          toast(payload.message);
          return load();
        })
        .catch(function (error) {
          toast(error.message, 'error');
        });
    });
  }

  // ── Wiring ────────────────────────────────────────────

  tableHost.addEventListener('click', function (event) {
    var button = event.target.closest('[data-act]');
    if (!button || button.disabled) return;

    var id = Number(button.getAttribute('data-id'));
    var user = users.find(function (item) { return item.id === id; });
    if (!user) return;

    var act = button.getAttribute('data-act');
    if (act === 'edit') openEdit(user);
    else if (act === 'toggle') toggleStatus(user);
    else if (act === 'delete') removeUser(user);
  });

  document.getElementById('add-btn').addEventListener('click', openCreate);
  document.getElementById('modal-close').addEventListener('click', function () {
    Portal.closeModal('user-modal');
  });
  document.getElementById('modal-cancel').addEventListener('click', function () {
    Portal.closeModal('user-modal');
  });
  document.getElementById('user-form').addEventListener('submit', submitForm);
  searchInput.addEventListener('input', function () {
    clearTimeout(searchDebounce);
    var term = searchInput.value.trim();
    searchDebounce = setTimeout(function () {
      usersState.search = term;
      usersState.page = 1;
      load();
    }, 300);
  });
  commissionModeSelect.addEventListener('change', syncCommissionUI);
  groupsSearchInput.addEventListener('input', renderCommissionGroupsPicker);
  groupsListEl.addEventListener('change', function (event) {
    var gid = parseInt(event.target.getAttribute('data-gid'), 10);
    if (isNaN(gid)) return;
    if (event.target.checked) selectedGroupIds.add(gid);
    else selectedGroupIds.delete(gid);
    renderCommissionGroupsPicker();
  });
  Portal.bindModalDismiss('user-modal');
  window.addEventListener('portal:location-change', function () {
    usersState.page = 1;
    loadGroups();
    load();
  });

  Portal.Location.ready().then(function () {
    loadGroups();
    load();
  });
})();
