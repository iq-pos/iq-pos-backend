/**
 * Printer Management
 *
 * Provides view, configuration, group assignment, and edit capabilities for
 * thermal receipt and kitchen printers associated with the current business.
 */

(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;
  var openModal = Portal.openModal;
  var closeModal = Portal.closeModal;
  var bindModalDismiss = Portal.bindModalDismiss;
  var confirmAction = Portal.confirmAction;

  var user = Portal.initPage('printers');
  if (!user) return;

  var state = {
    printers: [],
    printerGroups: [],
    selectedGroupIds: new Set(),
    locationPicker: null,
    selectedLocationId: null,
    groupSearch: '',
    search: '',
    connFilter: '',
    statusFilter: '',
    editingId: null,
  };

  var tableHost = document.getElementById('table-host');
  var searchInput = document.getElementById('search');
  var filterConn = document.getElementById('filter-conn');
  var filterStatus = document.getElementById('filter-status');
  var addBtn = document.getElementById('add-btn');

  var modal = document.getElementById('printer-modal');
  var modalTitle = document.getElementById('modal-title');
  var modalAlert = document.getElementById('modal-alert');
  var modalClose = document.getElementById('modal-close');
  var modalCancel = document.getElementById('modal-cancel');
  var form = document.getElementById('printer-form');
  var submitBtn = document.getElementById('modal-submit');

  var groupSearchInput = document.getElementById('printer-group-search');
  var groupListEl = document.getElementById('printer-group-list');
  var groupTagsEl = document.getElementById('printer-group-selected-tags');
  var groupCountEl = document.getElementById('printer-group-count');
  var groupSelectAllBtn = document.getElementById('printer-group-select-all');
  var groupClearBtn = document.getElementById('printer-group-clear-all');
  var connSelect = document.getElementById('connection_type');
  var networkFields = document.getElementById('network-fields');

  // Checkbox inputs & cards
  var checkboxCards = [
    { inputId: 'is_enabled', cardId: 'card-is-enabled' },
    { inputId: 'is_default', cardId: 'card-is-default' },
    { inputId: 'order_receipt_enabled', cardId: 'card-order-receipt' },
    { inputId: 'kitchen_receipt_enabled', cardId: 'card-kitchen-receipt' },
    { inputId: 'print_reports', cardId: 'card-print-reports' },
  ];

  function syncCheckboxCards() {
    checkboxCards.forEach(function (item) {
      var inp = document.getElementById(item.inputId);
      var card = document.getElementById(item.cardId);
      if (inp && card) {
        if (inp.checked) card.classList.add('checked');
        else card.classList.remove('checked');
      }
    });
  }

  checkboxCards.forEach(function (item) {
    var inp = document.getElementById(item.inputId);
    if (inp) {
      inp.addEventListener('change', syncCheckboxCards);
    }
  });

  // Handle connection type changes (show/hide IP/port fields)
  if (connSelect) {
    connSelect.addEventListener('change', function () {
      var val = connSelect.value;
      if (val === 'lan' || val === 'wifi') {
        networkFields.style.display = 'flex';
      } else {
        networkFields.style.display = 'none';
      }
    });
  }

  // ── Stat Counters ─────────────────────────────────────────

  function renderStats() {
    var total = state.printers.length;
    var enabled = 0;
    var receipt = 0;
    var kitchen = 0;

    state.printers.forEach(function (p) {
      if (p.is_enabled) enabled++;
      if (p.order_receipt_enabled) receipt++;
      if (p.kitchen_receipt_enabled) kitchen++;
    });

    document.getElementById('stat-total').textContent = total;
    document.getElementById('stat-enabled').textContent = enabled;
    document.getElementById('stat-receipt').textContent = receipt;
    document.getElementById('stat-kitchen').textContent = kitchen;
  }

  // ── Table Rendering ───────────────────────────────────────

  function formatConnBadge(conn) {
    var c = (conn || 'lan').toLowerCase();
    if (c === 'lan') return '<span class="badge badge-lan">LAN (Ethernet)</span>';
    if (c === 'wifi') return '<span class="badge badge-wifi">Wi-Fi</span>';
    if (c === 'usb') return '<span class="badge badge-usb">USB</span>';
    if (c === 'bluetooth') return '<span class="badge badge-bt">Bluetooth</span>';
    return '<span class="badge">' + escapeHtml(conn) + '</span>';
  }

  function formatPaperBadge(size) {
    return size === 'mm58'
      ? '<span class="code-chip" style="font-size:11px;">58mm</span>'
      : '<span class="code-chip" style="font-size:11px;">80mm</span>';
  }

  function formatStatusBadge(isEnabled) {
    return isEnabled
      ? '<span class="badge badge-active"><span class="dot"></span>Enabled</span>'
      : '<span class="badge badge-inactive"><span class="dot"></span>Disabled</span>';
  }

  function formatRoles(printer) {
    var chips = [];
    if (printer.order_receipt_enabled) {
      chips.push('<span class="role-chip active-receipt" title="Prints customer bill receipts">✓ Bill Receipt</span>');
    }
    if (printer.kitchen_receipt_enabled) {
      chips.push('<span class="role-chip active-kitchen" title="Prints kitchen order tickets (KOT)">✓ Kitchen KOT</span>');
    }
    if (printer.print_reports) {
      chips.push('<span class="role-chip active-report" title="Prints sales audits & shift reports">✓ Reports</span>');
    }
    if (chips.length === 0) {
      return '<span style="color:var(--text-light); font-size:12px;">No roles assigned</span>';
    }
    return '<div class="roles-chips">' + chips.join('') + '</div>';
  }

  function getPrinterGroupIds(printer) {
    var seen = new Set();
    var out = [];
    if (Array.isArray(printer.printer_group_ids) && printer.printer_group_ids.length > 0) {
      printer.printer_group_ids.forEach(function (gid) {
        var n = parseInt(gid, 10);
        if (!isNaN(n) && n > 0 && !seen.has(n)) {
          seen.add(n);
          out.push(n);
        }
      });
    }
    if (out.length === 0 && printer.printer_group_id != null) {
      var single = parseInt(printer.printer_group_id, 10);
      if (!isNaN(single) && single > 0) {
        out.push(single);
      }
    }
    return out;
  }

  function getPrinterGroupsList(printer) {
    if (Array.isArray(printer.printer_groups) && printer.printer_groups.length > 0) {
      return printer.printer_groups;
    }
    var gMap = new Map();
    state.printerGroups.forEach(function (g) { gMap.set(g.id, g); });
    var ids = getPrinterGroupIds(printer);
    var resolved = [];
    ids.forEach(function (id) {
      var found = gMap.get(id);
      if (found) {
        resolved.push(found);
      } else if (id === printer.printer_group_id && printer.printer_group_name) {
        resolved.push({
          id: id,
          name: printer.printer_group_name,
          assignment_type: printer.assignment_type,
        });
      } else {
        resolved.push({ id: id, name: 'Group #' + id });
      }
    });
    return resolved;
  }

  function formatGroup(printer) {
    var assigned = getPrinterGroupsList(printer);
    if (assigned.length > 0) {
      return '<div class="group-chips-wrap">' + assigned.map(function (g) {
        var typeTag = g.assignment_type
          ? '<span class="type-tag">' + escapeHtml(g.assignment_type) + '</span>'
          : '';
        return '<span class="group-chip assigned" title="Assigned to ' + escapeHtml(g.name) + '">' +
          '<span>📁 ' + escapeHtml(g.name) + '</span>' + typeTag +
          '</span>';
      }).join('') + '</div>';
    }
    return '<span class="group-chip" title="Prints all products (no group filtering)">' +
      '<span style="opacity:0.75;">🌐 All Items (Default)</span>' +
      '</span>';
  }

  function renderRow(printer) {
    var defaultTag = printer.is_default
      ? ' <span class="badge badge-default" title="Primary default printer for this business">Default</span>'
      : '';

    var connText = (printer.connection_type || 'lan').toLowerCase();
    var ipText = (connText === 'lan' || connText === 'wifi')
      ? '<div style="margin-top:4px;"><code class="ip-code">' + escapeHtml(printer.ip_address || '—') + ':' + escapeHtml(printer.port || '9100') + '</code></div>'
      : '<div style="margin-top:4px; font-size:12px; color:var(--text-med);">' + escapeHtml(printer.connection_type || 'Direct') + '</div>';

    var headerPreview = '';
    if (printer.business_name || printer.phone_number || printer.addr_line1) {
      var parts = [];
      if (printer.business_name) parts.push(escapeHtml(printer.business_name));
      if (printer.phone_number) parts.push('📞 ' + escapeHtml(printer.phone_number));
      if (printer.addr_line1) parts.push('📍 ' + escapeHtml(printer.addr_line1));
      headerPreview = '<div class="detail-popover-text" title="Custom Header: ' + parts.join(' | ') + '">' +
        parts.slice(0, 2).join(' · ') + '</div>';
    }

    var toggleLabel = printer.is_enabled ? 'Disable' : 'Enable';

    return (
      '<tr>' +
        '<td>' +
          '<div class="cell-strong" style="display:flex; align-items:center; gap:6px;">' +
            escapeHtml(printer.printer_name) + defaultTag +
          '</div>' +
          '<div class="cell-sub">ID: #' + printer.id + '</div>' +
          headerPreview +
        '</td>' +
        '<td>' + Portal.renderLocationBadges(printer, 1) + '</td>' +
        '<td>' +
          formatConnBadge(printer.connection_type) +
          ipText +
        '</td>' +
        '<td>' + formatPaperBadge(printer.paper_size) + '</td>' +
        '<td>' + formatRoles(printer) + '</td>' +
        '<td>' + formatGroup(printer) + '</td>' +
        '<td>' + formatStatusBadge(printer.is_enabled) + '</td>' +
        '<td class="actions-col">' +
          '<div class="row-actions">' +
            '<button class="btn-link edit" data-act="edit" data-id="' + printer.id + '">Edit</button>' +
            '<button class="btn-link" data-act="toggle" data-id="' + printer.id + '">' + toggleLabel + '</button>' +
            '<button class="btn-link danger" data-act="delete" data-id="' + printer.id + '">Delete</button>' +
          '</div>' +
        '</td>' +
      '</tr>'
    );
  }

  function renderTable() {
    var query = state.search.trim().toLowerCase();
    var filtered = state.printers.filter(function (p) {
      var groupMatch = getPrinterGroupsList(p).some(function (g) {
        return g.name && g.name.toLowerCase().indexOf(query) !== -1;
      });
      var matchesSearch = !query ||
        (p.printer_name && p.printer_name.toLowerCase().indexOf(query) !== -1) ||
        (p.ip_address && p.ip_address.toLowerCase().indexOf(query) !== -1) ||
        (p.printer_group_name && p.printer_group_name.toLowerCase().indexOf(query) !== -1) ||
        groupMatch ||
        (p.business_name && p.business_name.toLowerCase().indexOf(query) !== -1);

      var matchesConn = !state.connFilter ||
        (p.connection_type || 'lan').toLowerCase() === state.connFilter.toLowerCase();

      var matchesStatus = !state.statusFilter ||
        (state.statusFilter === 'enabled' && p.is_enabled) ||
        (state.statusFilter === 'disabled' && !p.is_enabled);

      return matchesSearch && matchesConn && matchesStatus;
    });

    if (state.printers.length === 0) {
      tableHost.innerHTML =
        '<div class="state">' +
          '<h4>No printers configured yet</h4>' +
          '<p>Add your receipt and kitchen printers to start printing customer bills and kitchen order tickets.</p>' +
          '<button class="btn btn-primary" id="empty-add-btn">+ Add Printer</button>' +
        '</div>';
      var emptyAdd = document.getElementById('empty-add-btn');
      if (emptyAdd) emptyAdd.addEventListener('click', openCreate);
      return;
    }

    if (filtered.length === 0) {
      tableHost.innerHTML =
        '<div class="state">' +
          '<h4>No matching printers found</h4>' +
          '<p>Try adjusting your search keywords or filters.</p>' +
        '</div>';
      return;
    }

    var rowsHtml = filtered.map(renderRow).join('');
    tableHost.innerHTML =
      '<div class="table-responsive">' +
        '<table class="table">' +
          '<thead>' +
            '<tr>' +
              '<th>Printer Name</th>' +
              '<th>Location</th>' +
              '<th>Connection &amp; IP</th>' +
              '<th>Paper</th>' +
              '<th>Routing Roles</th>' +
              '<th>Printer Group</th>' +
              '<th>Status</th>' +
              '<th class="actions-col">Actions</th>' +
            '</tr>' +
          '</thead>' +
          '<tbody>' + rowsHtml + '</tbody>' +
        '</table>' +
      '</div>';
  }

  // ── Multi-Group Checkbox Picker ───────────────────────────

  function renderGroupTags() {
    if (!groupCountEl || !groupTagsEl) return;
    var count = state.selectedGroupIds.size;
    groupCountEl.textContent = count + ' selected';

    if (count === 0) {
      groupTagsEl.innerHTML = '<span style="font-size:11.5px; color:var(--text-light);">None selected (Prints All Items / Default)</span>';
      return;
    }

    var gMap = new Map();
    state.printerGroups.forEach(function (g) { gMap.set(g.id, g.name); });

    var pills = [];
    state.selectedGroupIds.forEach(function (gid) {
      var name = gMap.get(gid) || ('Group #' + gid);
      pills.push(
        '<span class="group-selected-pill">' +
          '<span>' + escapeHtml(name) + '</span>' +
          '<span class="remove-tag" data-remove-group="' + gid + '" title="Remove">&times;</span>' +
        '</span>'
      );
    });
    groupTagsEl.innerHTML = pills.join('');
  }

  function groupMatchesSelectedLocation(group, locId) {
    if (!locId) return true;
    var numLoc = Number(locId);
    if (Array.isArray(group.location_ids) && group.location_ids.length > 0) {
      return group.location_ids.some(function (id) { return Number(id) === numLoc; });
    }
    if (group.location_id != null) {
      return Number(group.location_id) === numLoc;
    }
    return true;
  }

  function onPrinterLocationChange(locId) {
    state.selectedLocationId = locId ? Number(locId) : null;
    if (state.selectedLocationId) {
      var validGroupIds = new Set(
        state.printerGroups
          .filter(function (g) { return groupMatchesSelectedLocation(g, state.selectedLocationId); })
          .map(function (g) { return g.id; })
      );
      Array.from(state.selectedGroupIds).forEach(function (gid) {
        if (!validGroupIds.has(gid)) state.selectedGroupIds.delete(gid);
      });
    }
    renderGroupPicker();
  }

  function mountLocationPicker(selectedId) {
    state.selectedLocationId = selectedId ? Number(selectedId) : null;
    state.locationPicker = Portal.LocationPicker.mount('printer-location-picker', {
      mode: 'single',
      selectedId: selectedId || Portal.Location.resolveForWrite(),
      label: 'Business Location *',
      hint: 'Assign this printer to one physical branch/location. Available Printer Groups update for the selected location.',
      onChange: function (locId) {
        onPrinterLocationChange(locId);
      },
    });
    if (state.locationPicker && !state.selectedLocationId) {
      state.selectedLocationId = state.locationPicker.getSelectedId();
    }
  }

  function renderGroupPicker() {
    if (!groupListEl) return;
    var q = state.groupSearch.trim().toLowerCase();
    var locGroups = state.printerGroups.filter(function (g) {
      return groupMatchesSelectedLocation(g, state.selectedLocationId);
    });
    var filteredGroups = locGroups.filter(function (g) {
      return !q ||
        (g.name && g.name.toLowerCase().indexOf(q) !== -1) ||
        (g.assignment_type && g.assignment_type.toLowerCase().indexOf(q) !== -1);
    });

    if (locGroups.length === 0) {
      groupListEl.innerHTML = '<div style="padding:12px; text-align:center; font-size:12.5px; color:var(--text-light);">No printer groups configured for this location. Prints all items by default.</div>';
      renderGroupTags();
      return;
    }

    if (filteredGroups.length === 0) {
      groupListEl.innerHTML = '<div style="padding:12px; text-align:center; font-size:12.5px; color:var(--text-light);">No printer groups match search.</div>';
      renderGroupTags();
      return;
    }

    groupListEl.innerHTML = filteredGroups.map(function (g) {
      var isChecked = state.selectedGroupIds.has(g.id);
      var meta = g.assignment_type === 'Product'
        ? 'Product · ' + (g.product_ids ? g.product_ids.length : 0) + ' items'
        : 'Category · ' + (g.category_ids ? g.category_ids.length : 0) + ' items';
      return (
        '<div class="group-picker-item' + (isChecked ? ' checked' : '') + '" data-group-id="' + g.id + '">' +
          '<input type="checkbox" ' + (isChecked ? 'checked' : '') + ' data-group-id="' + g.id + '" />' +
          '<div style="flex:1; display:flex; justify-content:space-between; align-items:center; gap:8px;">' +
            '<span style="font-weight:600; color:var(--text);">' + escapeHtml(g.name) + '</span>' +
            '<span style="font-size:11.5px; color:var(--text-light);">' + escapeHtml(meta) + '</span>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    renderGroupTags();
  }

  // ── Data Fetching ─────────────────────────────────────────

  function loadData() {
    var bizId = encodeURIComponent(user.business_id);
    return Promise.all([
      Api.get('/api/printers?business_id=' + bizId),
      Api.get('/api/printer-groups?business_id=' + bizId, { locationId: 'all' }),
    ])
      .then(function (results) {
        state.printers = results[0].printers || [];
        state.printerGroups = results[1].printer_groups || results[1].groups || [];
        renderGroupPicker();
        renderStats();
        renderTable();
      })
      .catch(function (err) {
        toast(err.message || 'Failed to load printer data.', 'error');
        tableHost.innerHTML =
          '<div class="state error">' +
            '<h4>Unable to load printers</h4>' +
            '<p>' + escapeHtml(err.message || 'Check server connection.') + '</p>' +
          '</div>';
      });
  }

  // ── Modal Create / Edit ───────────────────────────────────

  function clearAlert() {
    modalAlert.style.display = 'none';
    modalAlert.textContent = '';
  }

  function showAlert(msg) {
    modalAlert.textContent = msg;
    modalAlert.style.display = 'block';
  }

  function openCreate() {
    clearAlert();
    state.editingId = null;
    modalTitle.textContent = 'Add Printer';
    submitBtn.textContent = 'Save Printer';
    form.reset();

    // Defaults
    var defaultLocId = Portal.Location.resolveForWrite();
    mountLocationPicker(defaultLocId);
    document.getElementById('connection_type').value = 'lan';
    document.getElementById('paper_size').value = 'mm80';
    document.getElementById('port').value = '9100';
    document.getElementById('ip_address').value = '';
    state.selectedGroupIds = new Set();
    state.groupSearch = '';
    if (groupSearchInput) groupSearchInput.value = '';
    renderGroupPicker();
    document.getElementById('is_enabled').checked = true;
    document.getElementById('is_default').checked = false;
    document.getElementById('order_receipt_enabled').checked = true;
    document.getElementById('kitchen_receipt_enabled').checked = true;
    document.getElementById('print_reports').checked = false;

    networkFields.style.display = 'flex';
    syncCheckboxCards();
    openModal('printer-modal');
    setTimeout(function () {
      var nameInp = document.getElementById('printer_name');
      if (nameInp) nameInp.focus();
    }, 60);
  }

  function openEdit(id) {
    clearAlert();
    var printer = state.printers.find(function (p) { return p.id === id; });
    if (!printer) {
      toast('Printer details not found.', 'error');
      return;
    }

    state.editingId = id;
    modalTitle.textContent = 'Edit Printer: ' + printer.printer_name;
    submitBtn.textContent = 'Update Printer';

    mountLocationPicker(printer.location_id || Portal.Location.resolveForWrite());
    document.getElementById('printer_name').value = printer.printer_name || '';
    document.getElementById('connection_type').value = printer.connection_type || 'lan';
    document.getElementById('paper_size').value = printer.paper_size || 'mm80';
    document.getElementById('ip_address').value = printer.ip_address || '';
    document.getElementById('port').value = printer.port || 9100;
    state.selectedGroupIds = new Set(getPrinterGroupIds(printer));
    state.groupSearch = '';
    if (groupSearchInput) groupSearchInput.value = '';
    renderGroupPicker();

    document.getElementById('is_enabled').checked = Boolean(printer.is_enabled);
    document.getElementById('is_default').checked = Boolean(printer.is_default);
    document.getElementById('order_receipt_enabled').checked = Boolean(printer.order_receipt_enabled);
    document.getElementById('kitchen_receipt_enabled').checked = Boolean(printer.kitchen_receipt_enabled);
    document.getElementById('print_reports').checked = Boolean(printer.print_reports);

    document.getElementById('business_name').value = printer.business_name || '';
    document.getElementById('phone_number').value = printer.phone_number || '';
    document.getElementById('addr_line1').value = printer.addr_line1 || '';
    document.getElementById('addr_line2').value = printer.addr_line2 || '';
    document.getElementById('addr_line3').value = printer.addr_line3 || '';
    document.getElementById('addr_line4').value = printer.addr_line4 || '';
    document.getElementById('store_logo_path').value = printer.store_logo_path || '';

    var conn = (printer.connection_type || 'lan').toLowerCase();
    if (conn === 'lan' || conn === 'wifi') {
      networkFields.style.display = 'flex';
    } else {
      networkFields.style.display = 'none';
    }

    syncCheckboxCards();
    openModal('printer-modal');
  }

  function handleSubmit(event) {
    event.preventDefault();
    clearAlert();

    var printerName = document.getElementById('printer_name').value.trim();
    var connType = document.getElementById('connection_type').value;
    var paperSize = document.getElementById('paper_size').value;
    var ipAddress = document.getElementById('ip_address').value.trim();
    var portVal = parseInt(document.getElementById('port').value, 10) || 9100;
    var cleanGroupIds = Array.from(state.selectedGroupIds);
    var cleanGroupId = cleanGroupIds.length > 0 ? cleanGroupIds[0] : null;

    if (!printerName) {
      showAlert('Printer name is required.');
      return;
    }

    var locErr = state.locationPicker ? state.locationPicker.validate() : null;
    if (locErr) {
      showAlert(locErr);
      return;
    }
    var selectedLocationId = state.locationPicker
      ? state.locationPicker.getSelectedId()
      : Portal.Location.resolveForWrite();
    if (!selectedLocationId) {
      showAlert('Please select a business location.');
      return;
    }

    if ((connType === 'lan' || connType === 'wifi') && !ipAddress) {
      showAlert('IP address is required for LAN/Wi-Fi printers.');
      return;
    }

    var payload = {
      business_id: user.business_id,
      location_id: selectedLocationId,
      printer_name: printerName,
      connection_type: connType,
      paper_size: paperSize,
      ip_address: ipAddress || (connType !== 'lan' ? connType.toUpperCase() : ''),
      port: portVal,
      printer_group_id: cleanGroupId,
      printer_group_ids: cleanGroupIds,
      is_enabled: document.getElementById('is_enabled').checked ? 1 : 0,
      is_default: document.getElementById('is_default').checked ? 1 : 0,
      order_receipt_enabled: document.getElementById('order_receipt_enabled').checked ? 1 : 0,
      kitchen_receipt_enabled: document.getElementById('kitchen_receipt_enabled').checked ? 1 : 0,
      print_reports: document.getElementById('print_reports').checked ? 1 : 0,
      business_name: document.getElementById('business_name').value.trim(),
      phone_number: document.getElementById('phone_number').value.trim(),
      addr_line1: document.getElementById('addr_line1').value.trim(),
      addr_line2: document.getElementById('addr_line2').value.trim(),
      addr_line3: document.getElementById('addr_line3').value.trim(),
      addr_line4: document.getElementById('addr_line4').value.trim(),
      store_logo_path: document.getElementById('store_logo_path').value.trim() || null,
    };

    submitBtn.disabled = true;
    submitBtn.textContent = 'Saving…';

    var reqOpts = { locationId: selectedLocationId };
    var promise;
    if (state.editingId) {
      promise = Api.put('/api/printers/' + state.editingId, payload, reqOpts);
    } else {
      promise = Api.post('/api/printers', payload, reqOpts);
    }

    promise
      .then(function () {
        closeModal('printer-modal');
        toast(state.editingId ? 'Printer updated successfully.' : 'Printer added successfully.');
        return loadData();
      })
      .catch(function (err) {
        showAlert(err.message || 'Failed to save printer.');
      })
      .finally(function () {
        submitBtn.disabled = false;
        submitBtn.textContent = state.editingId ? 'Update Printer' : 'Save Printer';
      });
  }

  function handleToggle(id) {
    var printer = state.printers.find(function (p) { return p.id === id; });
    if (!printer) return;

    var newStatus = printer.is_enabled ? 0 : 1;
    var actionText = newStatus ? 'enabled' : 'disabled';
    var preservedGroupIds = getPrinterGroupIds(printer);

    Api.put('/api/printers/' + id, {
      business_id: user.business_id,
      location_id: printer.location_id,
      printer_name: printer.printer_name,
      connection_type: printer.connection_type,
      ip_address: printer.ip_address,
      port: printer.port,
      paper_size: printer.paper_size,
      is_enabled: newStatus,
      is_default: printer.is_default ? 1 : 0,
      order_receipt_enabled: printer.order_receipt_enabled ? 1 : 0,
      kitchen_receipt_enabled: printer.kitchen_receipt_enabled ? 1 : 0,
      print_reports: printer.print_reports ? 1 : 0,
      printer_group_id: preservedGroupIds.length > 0 ? preservedGroupIds[0] : null,
      printer_group_ids: preservedGroupIds,
      business_name: printer.business_name,
      phone_number: printer.phone_number,
      addr_line1: printer.addr_line1,
      addr_line2: printer.addr_line2,
      addr_line3: printer.addr_line3,
      addr_line4: printer.addr_line4,
      store_logo_path: printer.store_logo_path,
    }, printer.location_id ? { locationId: printer.location_id } : undefined)
      .then(function () {
        toast('Printer ' + actionText + ' successfully.');
        return loadData();
      })
      .catch(function (err) {
        toast(err.message || 'Failed to toggle printer status.', 'error');
      });
  }

  function handleDelete(id) {
    var printer = state.printers.find(function (p) { return p.id === id; });
    if (!printer) return;

    confirmAction({
      title: 'Delete Printer',
      message: 'Are you sure you want to delete printer "' + printer.printer_name + '"? Active terminals using this printer will lose connection.',
      confirmLabel: 'Delete Printer',
      danger: true,
    }).then(function (confirmed) {
      if (!confirmed) return;

      var bizId = encodeURIComponent(user.business_id);
      Api.del(
        '/api/printers/' + id + '?business_id=' + bizId,
        printer.location_id ? { locationId: printer.location_id } : undefined
      )
        .then(function () {
          toast('Printer deleted successfully.');
          return loadData();
        })
        .catch(function (err) {
          toast(err.message || 'Failed to delete printer.', 'error');
        });
    });
  }

  // ── Event Bindings ────────────────────────────────────────

  if (addBtn) addBtn.addEventListener('click', openCreate);
  if (modalClose) modalClose.addEventListener('click', function () { closeModal('printer-modal'); });
  if (modalCancel) modalCancel.addEventListener('click', function () { closeModal('printer-modal'); });
  bindModalDismiss('printer-modal');

  if (form) form.addEventListener('submit', handleSubmit);

  if (groupSearchInput) {
    groupSearchInput.addEventListener('input', function (e) {
      state.groupSearch = e.target.value;
      renderGroupPicker();
    });
  }

  if (groupListEl) {
    groupListEl.addEventListener('click', function (e) {
      var item = e.target.closest('[data-group-id]');
      if (!item) return;
      var gid = parseInt(item.getAttribute('data-group-id'), 10);
      if (isNaN(gid)) return;
      if (state.selectedGroupIds.has(gid)) {
        state.selectedGroupIds.delete(gid);
      } else {
        state.selectedGroupIds.add(gid);
      }
      renderGroupPicker();
    });
  }

  if (groupSelectAllBtn) {
    groupSelectAllBtn.addEventListener('click', function () {
      var q = state.groupSearch.trim().toLowerCase();
      state.printerGroups.forEach(function (g) {
        if (!groupMatchesSelectedLocation(g, state.selectedLocationId)) return;
        if (!q ||
          (g.name && g.name.toLowerCase().indexOf(q) !== -1) ||
          (g.assignment_type && g.assignment_type.toLowerCase().indexOf(q) !== -1)) {
          state.selectedGroupIds.add(g.id);
        }
      });
      renderGroupPicker();
    });
  }

  if (groupClearBtn) {
    groupClearBtn.addEventListener('click', function () {
      state.selectedGroupIds.clear();
      renderGroupPicker();
    });
  }

  if (groupTagsEl) {
    groupTagsEl.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-remove-group]');
      if (!btn) return;
      var gid = parseInt(btn.getAttribute('data-remove-group'), 10);
      if (isNaN(gid)) return;
      state.selectedGroupIds.delete(gid);
      renderGroupPicker();
    });
  }

  if (searchInput) {
    searchInput.addEventListener('input', function (e) {
      state.search = e.target.value;
      renderTable();
    });
  }

  if (filterConn) {
    filterConn.addEventListener('change', function (e) {
      state.connFilter = e.target.value;
      renderTable();
    });
  }

  if (filterStatus) {
    filterStatus.addEventListener('change', function (e) {
      state.statusFilter = e.target.value;
      renderTable();
    });
  }

  if (tableHost) {
    tableHost.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-act]');
      if (!btn) return;
      var act = btn.getAttribute('data-act');
      var id = parseInt(btn.getAttribute('data-id'), 10);
      if (isNaN(id)) return;

      if (act === 'edit') {
        openEdit(id);
      } else if (act === 'toggle') {
        handleToggle(id);
      } else if (act === 'delete') {
        handleDelete(id);
      }
    });
  }

  window.addEventListener('portal:location-change', loadData);

  // Initial load
  Portal.Location.ready().then(loadData);
})();
