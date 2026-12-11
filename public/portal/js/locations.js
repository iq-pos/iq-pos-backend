/**
 * Business Locations page.
 * Manage store branches with isolated terminals, tables, catalog items, staff, and settings.
 */
(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;

  var user = Portal.initPage('locations');
  if (!user) return;

  var locations = [];
  var editingId = null;

  var tableHost = document.getElementById('table-host');
  var searchInput = document.getElementById('search');
  var statusFilter = document.getElementById('status-filter');
  var modalAlert = document.getElementById('modal-alert');
  var saveBtn = document.getElementById('modal-save');

  function statusBadge(status) {
    var cls = status === 'Active' ? 'badge-active' : 'badge-inactive';
    return '<span class="badge ' + cls + '"><span class="dot"></span>' + escapeHtml(status) + '</span>';
  }

  function renderStats() {
    var active = locations.filter(function (l) { return l.status === 'Active'; });
    var inactive = locations.length - active.length;
    var def = locations.find(function (l) { return l.is_default; });

    document.getElementById('stat-total').textContent = locations.length;
    document.getElementById('stat-active').textContent = active.length;
    document.getElementById('stat-inactive').textContent = inactive;
    document.getElementById('stat-default').textContent = def ? def.name : '—';
  }

  function formatAddress(loc) {
    var parts = [loc.addr_line1 || loc.address, loc.addr_line2, loc.city, loc.state, loc.postal_code, loc.country]
      .filter(function (x) { return x && String(x).trim() !== ''; });
    return parts.length ? parts.join(', ') : '—';
  }

  function renderRow(loc) {
    var toggleLabel = loc.status === 'Active' ? 'Deactivate' : 'Activate';
    var defaultPill = loc.is_default
      ? ' <span class="loc-badge loc-badge-all" style="margin-left:6px;">Default</span>'
      : '';

    return (
      '<tr>' +
        '<td>' +
          '<div class="cell-strong">' + escapeHtml(loc.name) + defaultPill + '</div>' +
          '<div class="cell-sub">' + escapeHtml(formatAddress(loc)) + '</div>' +
        '</td>' +
        '<td><span class="code-chip">' + escapeHtml(loc.location_code) + '</span></td>' +
        '<td>' +
          '<div>' + escapeHtml(loc.phone || '—') + '</div>' +
          '<div class="cell-sub">' + escapeHtml(loc.email || 'No email') + '</div>' +
        '</td>' +
        '<td>' +
          '<div class="cell-sub" style="color:#0f172a;font-weight:500;">' +
            loc.terminals_count + ' Terminals · ' + loc.tables_count + ' Tables · ' + loc.staff_count + ' Staff' +
          '</div>' +
          '<div class="cell-sub">TZ: ' + escapeHtml(loc.timezone || 'UTC') + '</div>' +
        '</td>' +
        '<td>' + statusBadge(loc.status) + '</td>' +
        '<td class="actions-col"><div class="row-actions">' +
          '<button class="btn-link edit" data-act="edit" data-id="' + loc.id + '">Edit</button>' +
          (!loc.is_default && loc.status === 'Active'
            ? '<button class="btn-link" data-act="default" data-id="' + loc.id + '">Set Default</button>'
            : '') +
          (!loc.is_default
            ? '<button class="btn-link" data-act="toggle" data-id="' + loc.id + '">' + toggleLabel + '</button>'
            : '') +
          (!loc.is_default
            ? '<button class="btn-link danger" data-act="delete" data-id="' + loc.id + '">Delete</button>'
            : '') +
        '</div></td>' +
      '</tr>'
    );
  }

  function renderTable() {
    var query = searchInput.value.trim().toLowerCase();
    var st = statusFilter.value;

    var visible = locations.filter(function (loc) {
      if (st && loc.status !== st) return false;
      if (!query) return true;
      var hay = (loc.name + ' ' + loc.location_code + ' ' + (loc.city || '') + ' ' + (loc.address || '') + ' ' + (loc.phone || '')).toLowerCase();
      return hay.indexOf(query) !== -1;
    });

    if (locations.length === 0) {
      tableHost.innerHTML =
        '<div class="state">' +
          '<h4>No business locations yet</h4>' +
          '<p>Create your restaurant\'s first location to manage independent POS terminals, printers, menus, and staff.</p>' +
          '<button class="btn btn-primary" id="empty-add">+ Add Location</button>' +
        '</div>';
      document.getElementById('empty-add').addEventListener('click', openCreate);
      return;
    }

    if (visible.length === 0) {
      tableHost.innerHTML = '<div class="state"><h4>No matching locations</h4><p>Try a different search term or status filter.</p></div>';
      return;
    }

    tableHost.innerHTML =
      '<div class="table-wrap">' +
        '<table>' +
          '<thead>' +
            '<tr>' +
              '<th>Branch / Address</th>' +
              '<th>Code</th>' +
              '<th>Contact</th>' +
              '<th>Resources</th>' +
              '<th>Status</th>' +
              '<th class="actions-col">Actions</th>' +
            '</tr>' +
          '</thead>' +
          '<tbody>' + visible.map(renderRow).join('') + '</tbody>' +
        '</table>' +
      '</div>';
  }

  function showAlert(msg) {
    modalAlert.textContent = msg;
    modalAlert.classList.add('show');
  }

  function clearAlert() {
    modalAlert.textContent = '';
    modalAlert.classList.remove('show');
  }

  function loadLocations() {
    tableHost.innerHTML = '<div class="state"><p>Loading locations…</p></div>';
    return Api.get('/api/locations')
      .then(function (data) {
        locations = Array.isArray(data.locations) ? data.locations : [];
        renderStats();
        renderTable();
      })
      .catch(function (err) {
        tableHost.innerHTML = '<div class="state"><h4>Could not load locations</h4><p>' + escapeHtml(err.message) + '</p></div>';
      });
  }

  function openCreate() {
    editingId = null;
    document.getElementById('modal-title').textContent = 'Add Business Location';
    document.getElementById('location-form').reset();
    document.getElementById('loc_timezone').value = 'UTC';
    document.getElementById('loc_status').value = 'Active';
    document.getElementById('loc_default').checked = locations.length === 0;
    document.getElementById('loc_default').disabled = locations.length === 0;
    clearAlert();
    Portal.openModal('location-modal');
    document.getElementById('loc_name').focus();
  }

  function openEdit(loc) {
    editingId = loc.id;
    document.getElementById('modal-title').textContent = 'Edit Business Location';
    document.getElementById('loc_name').value = loc.name || '';
    document.getElementById('loc_code').value = loc.location_code || '';
    document.getElementById('loc_phone').value = loc.phone || '';
    document.getElementById('loc_email').value = loc.email || '';
    document.getElementById('loc_addr1').value = loc.addr_line1 || loc.address || '';
    document.getElementById('loc_addr2').value = loc.addr_line2 || '';
    document.getElementById('loc_city').value = loc.city || '';
    document.getElementById('loc_state').value = loc.state || '';
    document.getElementById('loc_postal').value = loc.postal_code || '';
    document.getElementById('loc_country').value = loc.country || '';
    document.getElementById('loc_timezone').value = loc.timezone || 'UTC';
    document.getElementById('loc_status').value = loc.status || 'Active';
    document.getElementById('loc_default').checked = Boolean(loc.is_default);
    document.getElementById('loc_default').disabled = Boolean(loc.is_default);
    clearAlert();
    Portal.openModal('location-modal');
    document.getElementById('loc_name').focus();
  }

  document.getElementById('add-btn').addEventListener('click', openCreate);
  document.getElementById('modal-close').addEventListener('click', function () { Portal.closeModal('location-modal'); });
  document.getElementById('modal-cancel').addEventListener('click', function () { Portal.closeModal('location-modal'); });
  Portal.bindModalDismiss('location-modal');

  document.getElementById('loc_name').addEventListener('input', function () {
    if (!editingId && !document.getElementById('loc_code').dataset.touched) {
      var auto = this.value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 12);
      document.getElementById('loc_code').value = auto;
    }
  });
  document.getElementById('loc_code').addEventListener('input', function () {
    this.dataset.touched = this.value.trim() ? '1' : '';
  });

  document.getElementById('location-form').addEventListener('submit', function (e) {
    e.preventDefault();
    clearAlert();

    var name = document.getElementById('loc_name').value.trim();
    var code = document.getElementById('loc_code').value.trim();
    if (!name) return showAlert('Location name is required.');
    if (!code) return showAlert('Location code is required.');

    var addr1 = document.getElementById('loc_addr1').value.trim();
    var addr2 = document.getElementById('loc_addr2').value.trim();
    var city = document.getElementById('loc_city').value.trim();
    var payload = {
      name: name,
      location_code: code.toUpperCase(),
      phone: document.getElementById('loc_phone').value.trim() || null,
      email: document.getElementById('loc_email').value.trim() || null,
      addr_line1: addr1 || null,
      addr_line2: addr2 || null,
      address: [addr1, addr2, city].filter(Boolean).join(', ') || null,
      city: city || null,
      state: document.getElementById('loc_state').value.trim() || null,
      postal_code: document.getElementById('loc_postal').value.trim() || null,
      country: document.getElementById('loc_country').value.trim() || null,
      timezone: document.getElementById('loc_timezone').value.trim() || 'UTC',
      status: document.getElementById('loc_status').value || 'Active',
      is_default: document.getElementById('loc_default').checked,
    };

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    var reqPromise = editingId
      ? Api.put('/api/locations/' + editingId, payload)
      : Api.post('/api/locations', payload);

    reqPromise
      .then(function () {
        Portal.closeModal('location-modal');
        toast(editingId ? 'Location updated successfully.' : 'Location created successfully.');
        return Portal.Location.refresh().then(loadLocations);
      })
      .catch(function (err) {
        showAlert(err.message);
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Location';
      });
  });

  tableHost.addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    var id = Number(btn.getAttribute('data-id'));
    var loc = locations.find(function (l) { return Number(l.id) === id; });
    if (!loc) return;

    if (act === 'edit') {
      openEdit(loc);
    } else if (act === 'default') {
      Api.patch('/api/locations/' + id + '/default', {})
        .then(function () {
          toast('"' + loc.name + '" is now the default location.');
          return Portal.Location.refresh().then(loadLocations);
        })
        .catch(function (err) { toast(err.message, 'error'); });
    } else if (act === 'toggle') {
      var nextStatus = loc.status === 'Active' ? 'Inactive' : 'Active';
      Api.patch('/api/locations/' + id + '/status', { status: nextStatus })
        .then(function () {
          toast('Location "' + loc.name + '" marked ' + nextStatus + '.');
          return Portal.Location.refresh().then(loadLocations);
        })
        .catch(function (err) { toast(err.message, 'error'); });
    } else if (act === 'delete') {
      Portal.confirmAction({
        title: 'Delete Location',
        message: 'Delete branch "' + loc.name + '" (' + loc.location_code + ')? Locations that have orders, shifts, terminals, printers, tables, or mapped records cannot be deleted.',
        confirmLabel: 'Delete Location',
        danger: true,
      }).then(function (ok) {
        if (!ok) return;
        Api.del('/api/locations/' + id)
          .then(function () {
            toast('Location deleted.');
            return Portal.Location.refresh().then(loadLocations);
          })
          .catch(function (err) { toast(err.message, 'error'); });
      });
    }
  });

  searchInput.addEventListener('input', renderTable);
  statusFilter.addEventListener('change', renderTable);

  loadLocations();
})();
