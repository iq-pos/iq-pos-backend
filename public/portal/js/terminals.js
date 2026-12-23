/**
 * Terminal Management page.
 *
 * The full terminal list is fetched once and kept in memory; searching and the
 * summary counts work off that array so typing in the search box does not hit
 * the server. Any mutation refetches, which keeps the counts honest.
 */

(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var formatDate = Portal.formatDate;
  var toast = Portal.toast;

  var user = Portal.initPage('terminals');
  if (!user) return;

  var terminals = [];
  var editingId = null;
  var locationPicker = null;

  var tableHost = document.getElementById('table-host');
  var searchInput = document.getElementById('search');
  var typeSelect = document.getElementById('terminal_type');
  var typeHint = document.getElementById('type-hint');
  var modalAlert = document.getElementById('modal-alert');
  var saveBtn = document.getElementById('modal-save');

  // ── Rendering ─────────────────────────────────────────

  function statusBadge(status) {
    var cls = status === 'Active' ? 'badge-active' : 'badge-inactive';
    return '<span class="badge ' + cls + '"><span class="dot"></span>' + status + '</span>';
  }

  function approvalBadge(approvalStatus) {
    var value = approvalStatus || 'Approved';
    var cls = value === 'Approved'
      ? 'badge-active'
      : (value === 'Rejected' ? 'badge-inactive' : 'badge-pending');
    return '<span class="badge ' + cls + '"><span class="dot"></span>' + escapeHtml(value) + '</span>';
  }

  function typeBadge(type) {
    return type === 'Primary'
      ? '<span class="badge badge-primary">Primary</span>'
      : '<span class="badge badge-sub">Sub</span>';
  }

  function renderStats() {
    var active = terminals.filter(function (t) { return t.status === 'Active'; });
    var primary = terminals.filter(function (t) { return t.terminal_type === 'Primary'; });

    document.getElementById('stat-total').textContent = terminals.length;
    document.getElementById('stat-active').textContent = active.length;
    document.getElementById('stat-primary').textContent = primary.length;
    document.getElementById('stat-sub').textContent = terminals.length - primary.length;
  }

  function renderRow(terminal) {
    var toggleLabel = terminal.status === 'Active' ? 'Deactivate' : 'Activate';

    return (
      '<tr>' +
        '<td>' +
          '<div class="cell-strong">' + escapeHtml(terminal.terminal_name) + '</div>' +
          '<div class="cell-sub">Added by ' +
            escapeHtml(terminal.created_by_username || 'unknown') + '</div>' +
        '</td>' +
        '<td>' + Portal.renderLocationBadges(terminal, 1) + '</td>' +
        '<td><span class="code-chip">' + escapeHtml(terminal.terminal_code) + '</span></td>' +
        '<td>' + typeBadge(terminal.terminal_type) + '</td>' +
        '<td>' + statusBadge(terminal.status) + '</td>' +
        '<td>' + approvalBadge(terminal.approval_status) + '</td>' +
        '<td>' + formatDate(terminal.created_at) + '</td>' +
        '<td class="actions-col"><div class="row-actions">' +
          '<button class="btn-link edit" data-act="edit" data-id="' + terminal.id + '">Edit</button>' +
          '<button class="btn-link" data-act="toggle" data-id="' + terminal.id + '">' +
            toggleLabel + '</button>' +
          '<button class="btn-link danger" data-act="delete" data-id="' + terminal.id + '">' +
            'Delete</button>' +
        '</div></td>' +
      '</tr>'
    );
  }

  function renderTable() {
    var query = searchInput.value.trim().toLowerCase();
    var visible = terminals.filter(function (terminal) {
      if (!query) return true;
      return (
        terminal.terminal_name.toLowerCase().indexOf(query) !== -1 ||
        terminal.terminal_code.toLowerCase().indexOf(query) !== -1
      );
    });

    if (terminals.length === 0) {
      tableHost.innerHTML =
        '<div class="state">' +
          '<h4>No terminals yet</h4>' +
          '<p>Add a Primary terminal for receipt and kitchen printing, then a Sub ' +
            'terminal for every extra cashier station or mobile device.</p>' +
          '<button class="btn btn-primary" id="empty-add">+ Add Terminal</button>' +
        '</div>';
      document.getElementById('empty-add').addEventListener('click', openCreate);
      return;
    }

    if (visible.length === 0) {
      tableHost.innerHTML =
        '<div class="state">' +
          '<h4>No matches</h4>' +
          '<p>No terminal name or code matches “' + escapeHtml(searchInput.value.trim()) + '”.</p>' +
        '</div>';
      return;
    }

    tableHost.innerHTML =
      '<div class="table-wrap"><table>' +
        '<thead><tr>' +
          '<th>Terminal</th><th>Location</th><th>Code</th><th>Type</th>' +
          '<th>Status</th><th>Approval Status</th><th>Created</th><th class="actions-col">Actions</th>' +
        '</tr></thead>' +
        '<tbody>' + visible.map(renderRow).join('') + '</tbody>' +
      '</table></div>';
  }

  function showLoading() {
    tableHost.innerHTML =
      '<div class="state"><div class="spinner"></div><p>Loading terminals…</p></div>';
  }

  // ── Data ──────────────────────────────────────────────

  function load() {
    showLoading();
    return Api.get('/api/terminals')
      .then(function (payload) {
        terminals = payload.terminals || [];
        renderStats();
        renderTable();
      })
      .catch(function (error) {
        tableHost.innerHTML =
          '<div class="state">' +
          '<h4>Could not load terminals</h4><p>' + escapeHtml(error.message) + '</p></div>';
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

  function mountLocationPicker(selectedId) {
    locationPicker = Portal.LocationPicker.mount('terminal-location-picker', {
      mode: 'single',
      selectedId: selectedId || Portal.Location.resolveForWrite(),
      label: 'Business Location *',
      hint: 'Assign this terminal to one location. Only 1 Primary terminal is allowed per location.',
      onChange: function () {
        updateTypeHint();
      },
    });
  }

  /**
   * Warn before the server has to. A location may hold only one Primary
   * terminal, so picking Primary while another already exists in that location
   * is a guaranteed rejection — saying so in the form beats a 409 after save.
   */
  function updateTypeHint() {
    var pickedLocId = locationPicker
      ? locationPicker.getSelectedId()
      : Portal.Location.resolveForWrite();
    var otherPrimary = terminals.some(function (terminal) {
      return (
        terminal.terminal_type === 'Primary' &&
        terminal.id !== editingId &&
        (!pickedLocId || Number(terminal.location_id) === Number(pickedLocId))
      );
    });

    if (typeSelect.value === 'Primary' && otherPrimary) {
      typeHint.innerHTML =
        '<span style="color:#b91c1c">A Primary terminal already exists for this location. ' +
        'Change or remove it before assigning another.</span>';
    } else if (typeSelect.value === 'Primary') {
      typeHint.textContent =
        'Primary handles receipt printing, kitchen printing and live order alerts.';
    } else {
      typeHint.textContent =
        'Sub terminals create and send orders. Used by extra cashier stations and the Mobile POS.';
    }
  }

  function openCreate() {
    editingId = null;
    clearModalAlert();
    document.getElementById('modal-title').textContent = 'Add Terminal';
    document.getElementById('terminal_name').value = '';
    document.getElementById('terminal_code').value = '';
    typeSelect.value = 'Sub';
    document.getElementById('terminal_status').value = 'Active';
    mountLocationPicker(Portal.Location.resolveForWrite());
    updateTypeHint();
    Portal.openModal('terminal-modal');
    document.getElementById('terminal_name').focus();
  }

  function openEdit(terminal) {
    editingId = terminal.id;
    clearModalAlert();
    document.getElementById('modal-title').textContent = 'Edit Terminal';
    document.getElementById('terminal_name').value = terminal.terminal_name;
    document.getElementById('terminal_code').value = terminal.terminal_code;
    typeSelect.value = terminal.terminal_type;
    document.getElementById('terminal_status').value = terminal.status;
    mountLocationPicker(terminal.location_id || Portal.Location.resolveForWrite());
    updateTypeHint();
    Portal.openModal('terminal-modal');
    document.getElementById('terminal_name').focus();
  }

  function submitForm(event) {
    event.preventDefault();
    clearModalAlert();

    var locErr = locationPicker ? locationPicker.validate() : null;
    if (locErr) return showModalError(locErr);

    var selectedLocationId = locationPicker
      ? locationPicker.getSelectedId()
      : Portal.Location.resolveForWrite();
    if (!selectedLocationId) {
      return showModalError('Please select a business location.');
    }

    var body = {
      location_id: selectedLocationId,
      terminal_name: document.getElementById('terminal_name').value.trim(),
      terminal_code: document.getElementById('terminal_code').value.trim(),
      terminal_type: typeSelect.value,
      status: document.getElementById('terminal_status').value,
    };

    if (!body.terminal_name) return showModalError('Terminal name is required.');
    if (!body.terminal_code) return showModalError('Terminal code is required.');

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    var reqOpts = { locationId: selectedLocationId };
    var call = editingId
      ? Api.put('/api/terminals/' + editingId, body, reqOpts)
      : Api.post('/api/terminals', body, reqOpts);

    call
      .then(function (payload) {
        Portal.closeModal('terminal-modal');
        toast(payload.message);
        return load();
      })
      .catch(function (error) {
        showModalError(error.message);
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Terminal';
      });
  }

  // ── Row actions ───────────────────────────────────────

  function toggleStatus(terminal) {
    var next = terminal.status === 'Active' ? 'Inactive' : 'Active';

    Portal.confirmAction({
      title: next === 'Active' ? 'Activate terminal' : 'Deactivate terminal',
      message:
        next === 'Active'
          ? 'Staff will be able to select “' + terminal.terminal_name + '” again when signing in.'
          : '“' + terminal.terminal_name + '” will stop appearing on the terminal selection ' +
            'screen. Existing orders are not affected.',
      confirmLabel: next === 'Active' ? 'Activate' : 'Deactivate',
      danger: next === 'Inactive',
    }).then(function (confirmed) {
      if (!confirmed) return;

      Api.patch(
        '/api/terminals/' + terminal.id + '/status',
        { status: next },
        terminal.location_id ? { locationId: terminal.location_id } : undefined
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

  function removeTerminal(terminal) {
    Portal.confirmAction({
      title: 'Delete terminal',
      message:
        'Delete “' + terminal.terminal_name + '” (' + terminal.terminal_code + ')? ' +
        'This cannot be undone. Deactivate it instead if you may need it later.',
      confirmLabel: 'Delete',
      danger: true,
    }).then(function (confirmed) {
      if (!confirmed) return;

      Api.del(
        '/api/terminals/' + terminal.id,
        terminal.location_id ? { locationId: terminal.location_id } : undefined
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

  // ── Wiring ────────────────────────────────────────────

  // Rows are rebuilt on every load, so the click handler lives on the container
  // and reads the target's data attributes instead of being rebound each time.
  tableHost.addEventListener('click', function (event) {
    var button = event.target.closest('[data-act]');
    if (!button) return;

    var id = Number(button.getAttribute('data-id'));
    var terminal = terminals.find(function (item) { return item.id === id; });
    if (!terminal) return;

    var act = button.getAttribute('data-act');
    if (act === 'edit') openEdit(terminal);
    else if (act === 'toggle') toggleStatus(terminal);
    else if (act === 'delete') removeTerminal(terminal);
  });

  document.getElementById('add-btn').addEventListener('click', openCreate);
  document.getElementById('modal-close').addEventListener('click', function () {
    Portal.closeModal('terminal-modal');
  });
  document.getElementById('modal-cancel').addEventListener('click', function () {
    Portal.closeModal('terminal-modal');
  });
  document.getElementById('terminal-form').addEventListener('submit', submitForm);
  typeSelect.addEventListener('change', updateTypeHint);
  searchInput.addEventListener('input', renderTable);
  Portal.bindModalDismiss('terminal-modal');
  window.addEventListener('portal:location-change', load);

  Portal.Location.ready().then(load);
})();
