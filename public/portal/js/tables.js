/**
 * Tables & QR Code Generator for Smart Ordering · Admin Panel
 */

(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;

  var user = Portal.initPage('tables');
  if (!user) return;

  var tablesState = {
    floors: [],
    tables: [],
    selectedFloorId: 'all',
    search: '',
    editingTableId: null,
    page: 1,
    limit: 20,
    qrOrderType: 0, // 0 = Dynamic QR (default), 1 = Static QR
  };

  var tableHost = document.getElementById('table-host');
  var paginationHost = document.getElementById('pagination-host');
  var floorTabsHost = document.getElementById('floor-tabs');
  var searchInput = document.getElementById('search-tables');
  var addTableBtn = document.getElementById('add-table-btn');

  var tableForm = document.getElementById('table-form');
  var modalTitle = document.getElementById('modal-title');
  var modalAlert = document.getElementById('modal-alert');
  var floorSelect = document.getElementById('table-floor');
  var tableNameInput = document.getElementById('table-name');
  var tablePaxInput = document.getElementById('table-pax');
  var tableShapeSelect = document.getElementById('table-shape');
  var tableStatusSelect = document.getElementById('table-status');
  var modalSaveBtn = document.getElementById('modal-save');
  var modalCancelBtn = document.getElementById('modal-cancel');
  var modalCloseBtn = document.getElementById('modal-close');

  var qrTableHeading = document.getElementById('qr-table-heading');
  var qrTableSubheading = document.getElementById('qr-table-subheading');
  var qrImageTag = document.getElementById('qr-image-tag');
  var qrUrlInput = document.getElementById('qr-url-input');
  var qrCopyBtn = document.getElementById('qr-copy-btn');
  var qrDownloadBtn = document.getElementById('qr-download-btn');
  var qrPrintBtn = document.getElementById('qr-print-btn');
  var qrModalCloseBtn = document.getElementById('qr-modal-close');

  var currentQRData = null;
  var tableLocPicker = null;
  var floorLocPicker = null;

  var addFloorBtn = document.getElementById('add-floor-btn');
  var floorForm = document.getElementById('floor-form');
  var floorNameInput = document.getElementById('floor-name-input');
  var floorModalAlert = document.getElementById('floor-modal-alert');
  var floorModalSaveBtn = document.getElementById('floor-modal-save');
  var floorModalCloseBtn = document.getElementById('floor-modal-close');
  var floorModalCancelBtn = document.getElementById('floor-modal-cancel');

  // ── Load Floors and Tables ────────────────────────────
  function loadData() {
    var bizQuery = user.business_id ? '?business_id=' + encodeURIComponent(user.business_id) : '';
    return Promise.all([
      Api.get('/api/floors' + bizQuery),
      Api.get('/api/tables' + bizQuery),
    ])
      .then(function (results) {
        tablesState.floors = results[0].floors || [];
        tablesState.tables = results[1].tables || [];
        var rawOrderType = results[1].order_type !== undefined
          ? results[1].order_type
          : results[1].qr_order_type;
        tablesState.qrOrderType = Number(rawOrderType) === 1 ? 1 : 0;
        renderFloorTabs();
        renderFloorSelect(tablesState.selectedFloorId !== 'all' ? tablesState.selectedFloorId : null);
        renderTables();
        updateStats();
      })
      .catch(function (err) {
        tableHost.innerHTML =
          '<div class="state"><span class="emoji">⚠️</span>' +
          '<h4>Failed to load tables</h4>' +
          '<p>' + escapeHtml(err.message || 'Cannot reach the server.') + '</p>' +
          '<button class="btn btn-secondary" id="retry-btn">Retry</button>' +
          '</div>';
        var retryBtn = document.getElementById('retry-btn');
        if (retryBtn) retryBtn.addEventListener('click', loadData);
      });
  }

  function updateStats() {
    var total = tablesState.tables.length;
    var avail = 0;
    var res = 0;
    tablesState.tables.forEach(function (t) {
      if (t.status === 'Available') avail++;
      else res++;
    });

    var statTotal = document.getElementById('stat-tables-total');
    var statAvail = document.getElementById('stat-tables-available');
    var statRes = document.getElementById('stat-tables-reserved');

    if (statTotal) statTotal.textContent = total;
    if (statAvail) statAvail.textContent = avail;
    if (statRes) statRes.textContent = res;
  }

  function renderFloorTabs() {
    if (!floorTabsHost) return;

    var allCount = tablesState.tables.length;
    var tabsHtml =
      '<button class="floor-tab' + (tablesState.selectedFloorId === 'all' ? ' active' : '') +
      '" data-floor="all">All Floors (' + allCount + ')</button>';

    tablesState.floors.forEach(function (f) {
      var count = tablesState.tables.filter(function (t) {
        return String(t.floor_id) === String(f.id);
      }).length;
      var isActive = String(tablesState.selectedFloorId) === String(f.id);
      tabsHtml +=
        '<button class="floor-tab' + (isActive ? ' active' : '') + '" data-floor="' + f.id + '">' +
        escapeHtml(f.name) + ' (' + count + ')' +
        '</button>';
    });

    if (tablesState.selectedFloorId !== 'all') {
      var currentFloor = tablesState.floors.find(function (f) {
        return String(f.id) === String(tablesState.selectedFloorId);
      });
      if (currentFloor) {
        tabsHtml +=
          '<button class="btn btn-secondary btn-sm" id="tab-fp-btn" style="margin-left: auto; display: flex; align-items: center; gap: 4px;" title="Open Floor Plan for ' + escapeHtml(currentFloor.name) + '">' +
          '<span>📐</span><span>Floor Plan (' + escapeHtml(currentFloor.name) + ')</span>' +
          '</button>';
      }
    }

    floorTabsHost.innerHTML = tabsHtml;

    var tabFpBtn = document.getElementById('tab-fp-btn');
    if (tabFpBtn) {
      tabFpBtn.addEventListener('click', function () {
        openFloorPlanModal(tablesState.selectedFloorId);
      });
    }

    floorTabsHost.querySelectorAll('.floor-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        tablesState.selectedFloorId = btn.getAttribute('data-floor');
        tablesState.page = 1;
        renderFloorTabs();
        renderTables();
      });
    });
  }

  function renderFloorSelect(selectedId, customFloors) {
    if (!floorSelect) return;
    var list = Array.isArray(customFloors) ? customFloors : (tablesState.floors || []);

    if (list.length === 0) {
      floorSelect.innerHTML = '<option value="" disabled selected>No floors available in this location — add a floor first</option>';
      return;
    }

    var isPlaceholderSelected = !selectedId || selectedId === 'all';
    var optionsHtml =
      '<option value="" disabled' + (isPlaceholderSelected ? ' selected' : '') + '>Select Floor</option>';

    list.forEach(function (f) {
      var isOptionSelected = !isPlaceholderSelected && String(selectedId) === String(f.id);
      optionsHtml +=
        '<option value="' + f.id + '"' + (isOptionSelected ? ' selected' : '') + '>' +
        escapeHtml(f.name) +
        '</option>';
    });

    floorSelect.innerHTML = optionsHtml;
  }

  function loadFloorsForModalLocation(locId, preselectedFloorId) {
    if (!locId) {
      renderFloorSelect(preselectedFloorId, []);
      return;
    }
    var bizQuery = user.business_id ? '?business_id=' + encodeURIComponent(user.business_id) : '';
    Api.get('/api/floors' + bizQuery, { locationId: locId })
      .then(function (res) {
        var list = res.floors || [];
        renderFloorSelect(preselectedFloorId || (list[0] ? list[0].id : null), list);
      })
      .catch(function () {
        renderFloorSelect(preselectedFloorId, []);
      });
  }

  function renderTables() {
    if (!tableHost) return;

    var filtered = tablesState.tables.filter(function (t) {
      var matchFloor =
        tablesState.selectedFloorId === 'all' ||
        String(t.floor_id) === String(tablesState.selectedFloorId);
      var matchSearch = true;
      if (tablesState.search) {
        var query = tablesState.search.toLowerCase();
        var nameMatch = (t.table_name || '').toLowerCase().indexOf(query) !== -1;
        var floorMatch = (t.floor_name || '').toLowerCase().indexOf(query) !== -1;
        var idMatch = String(t.id).indexOf(query) !== -1;
        matchSearch = nameMatch || floorMatch || idMatch;
      }
      return matchFloor && matchSearch;
    });

    if (filtered.length === 0) {
      var currentFloorObj = tablesState.floors.find(function (f) {
        return String(f.id) === String(tablesState.selectedFloorId);
      });
      var floorLabel = currentFloorObj ? '"' + currentFloorObj.name + '"' : 'selected filter';

      tableHost.innerHTML =
        '<div class="state">' +
        '<span class="emoji">🍽️</span>' +
        '<h4>No tables found</h4>' +
        '<p>No tables available under ' + escapeHtml(floorLabel) + '. Click "Create Table" to add one.</p>' +
        '</div>';
      if (paginationHost) paginationHost.innerHTML = '';
      return;
    }

    // Client-side pagination
    var page = tablesState.page;
    var limit = tablesState.limit;
    var totalPages = Math.ceil(filtered.length / limit) || 1;
    if (page > totalPages) {
      tablesState.page = page = totalPages;
    }
    var start = (page - 1) * limit;
    var pageItems = filtered.slice(start, start + limit);

    var isStaticQr = Number(tablesState.qrOrderType) === 1;
    var rows = pageItems
      .map(function (t) {
        var statusBadge;
        if (t.has_active_order) {
          statusBadge = '<span class="badge badge-warning" style="background:#fff7ed;color:#ea580c;border:1px solid #ffedd5;"><span class="dot" style="background:#ea580c;"></span>Occupied</span>';
        } else if (t.status === 'Reserved') {
          statusBadge = '<span class="badge badge-sub"><span class="dot"></span>Reserved</span>';
        } else {
          statusBadge = '<span class="badge badge-active"><span class="dot"></span>Available</span>';
        }

        var paxBadge = '<span class="badge" style="background:#f1f5f9;color:#334155;font-weight:600;"><span class="emoji" style="margin-right:3px;">👥</span>' + (t.pax !== undefined && t.pax !== null ? t.pax : 0) + ' Pax</span>';

        var qrButtonsHtml = isStaticQr
          ? '<button class="btn btn-secondary btn-sm" data-action="copy" data-id="' + t.id + '" title="Copy Smart Ordering Link">Copy Link</button>' +
            '<button class="btn btn-primary btn-sm" data-action="qr" data-id="' + t.id + '" title="View QR Placard">QR Code</button>'
          : '';

        return (
          '<tr>' +
          '<td><strong>#' + escapeHtml(String(t.id)) + '</strong></td>' +
          '<td><div class="cell-strong">' + escapeHtml(t.table_name) + '</div></td>' +
          '<td><span class="code-chip">' + escapeHtml(t.floor_name || 'Floor ' + t.floor_id) + '</span></td>' +
          '<td>' + paxBadge + '</td>' +
          '<td>' + statusBadge + '</td>' +
          '<td class="actions-col">' +
          '<div class="row-actions">' +
          qrButtonsHtml +
          '<button class="btn-link edit" data-action="edit" data-id="' + t.id + '">Edit</button>' +
          '<button class="btn-link danger" data-action="delete" data-id="' + t.id + '" data-name="' + escapeHtml(t.table_name) + '">Delete</button>' +
          '</div>' +
          '</td>' +
          '</tr>'
        );
      })
      .join('');

    tableHost.innerHTML =
      '<div class="table-wrap">' +
      '<table>' +
      '<thead>' +
      '<tr>' +
      '<th style="width: 100px;">Table ID</th>' +
      '<th>Table Name</th>' +
      '<th>Floor</th>' +
      '<th style="width: 100px;">Pax</th>' +
      '<th style="width: 130px;">Status</th>' +
      '<th class="actions-col">Actions</th>' +
      '</tr>' +
      '</thead>' +
      '<tbody>' + rows + '</tbody>' +
      '</table>' +
      '</div>';

    // Pagination controls
    if (paginationHost) {
      if (totalPages <= 1) {
        paginationHost.innerHTML = '';
      } else {
        var from = start + 1;
        var to = Math.min(start + limit, filtered.length);
        var btns =
          '<button class="pagination-btn" data-page="' + (page - 1) + '"' +
          (page <= 1 ? ' disabled' : '') + '>&#8592; Prev</button>';

        for (var pp = 1; pp <= totalPages; pp++) {
          if (pp === 1 || pp === totalPages || (pp >= page - 2 && pp <= page + 2)) {
            btns +=
              '<button class="pagination-btn' + (pp === page ? ' active' : '') +
              '" data-page="' + pp + '">' + pp + '</button>';
          } else if (pp === page - 3 || pp === page + 3) {
            btns += '<span class="pagination-ellipsis">…</span>';
          }
        }

        btns +=
          '<button class="pagination-btn" data-page="' + (page + 1) + '"' +
          (page >= totalPages ? ' disabled' : '') + '>Next &#8594;</button>';

        paginationHost.innerHTML =
          '<div class="pagination-wrap">' +
          '<span class="pagination-info">Showing ' + from + '–' + to + ' of ' + filtered.length + ' tables</span>' +
          '<div class="pagination-controls">' + btns + '</div>' +
          '</div>';

        paginationHost.querySelectorAll('[data-page]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            if (btn.disabled) return;
            var pg = parseInt(btn.getAttribute('data-page'), 10);
            if (pg < 1 || pg > totalPages) return;
            tablesState.page = pg;
            renderTables();
          });
        });
      }
    }

    // Attach row action listeners
    tableHost.querySelectorAll('[data-action="copy"]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-id');
        var tableObj = tablesState.tables.find(function (t) { return String(t.id) === String(id); });
        var link = (tableObj && tableObj.qr_url)
          ? tableObj.qr_url
          : ('https://iq-smart-ordering.vercel.app/?tableId=' + id + (user.business_id ? '&business_id=' + encodeURIComponent(user.business_id) : ''));
        navigator.clipboard.writeText(link).then(function () {
          toast('Table #' + id + ' link copied to clipboard.');
        }).catch(function () {
          toast('Table #' + id + ' link: ' + link);
        });
      });
    });

    tableHost.querySelectorAll('[data-action="qr"]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-id');
        openQRModal(id);
      });
    });

    tableHost.querySelectorAll('[data-action="edit"]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-id');
        openEditModal(id);
      });
    });

    tableHost.querySelectorAll('[data-action="delete"]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-id');
        var name = btn.getAttribute('data-name');
        handleDeleteTable(id, name);
      });
    });
  }

  // ── Modal Alert Helpers ───────────────────────────────
  function clearModalAlert() {
    if (!modalAlert) return;
    modalAlert.textContent = '';
    modalAlert.className = 'alert alert-error';
    modalAlert.style.display = 'none';
  }

  function showModalAlert(message) {
    if (!modalAlert) return;
    modalAlert.textContent = message;
    modalAlert.className = 'alert alert-error show';
    modalAlert.style.display = 'block';
  }

  // ── Add / Edit Table Modal ────────────────────────────
  function openAddModal() {
    tablesState.editingTableId = null;
    if (modalTitle) modalTitle.textContent = 'Create Table';
    if (modalSaveBtn) modalSaveBtn.textContent = 'Create';
    clearModalAlert();

    tableNameInput.value = '';
    if (tablePaxInput) tablePaxInput.value = '';
    tableStatusSelect.value = 'Available';
    if (tableShapeSelect) tableShapeSelect.value = 'Square';

    // Pre-select active floor tab if one is chosen, otherwise show placeholder
    var preselectedFloorId = tablesState.selectedFloorId !== 'all' ? tablesState.selectedFloorId : null;
    tableLocPicker = Portal.LocationPicker.mount('table-location-picker', {
      mode: 'single',
      label: 'Branch Location *',
      onChange: function (newLocId) {
        loadFloorsForModalLocation(newLocId, null);
      },
    });
    renderFloorSelect(preselectedFloorId);

    Portal.openModal('table-modal');

    if (preselectedFloorId) {
      tableNameInput.focus();
    } else {
      floorSelect.focus();
    }
  }

  function openEditModal(tableId) {
    var table = tablesState.tables.find(function (t) {
      return String(t.id) === String(tableId);
    });
    if (!table) return;

    tablesState.editingTableId = table.id;
    if (modalTitle) modalTitle.textContent = 'Edit Table #' + table.id;
    if (modalSaveBtn) modalSaveBtn.textContent = 'Save Changes';
    clearModalAlert();

    var floorRow = tablesState.floors.find(function (f) { return String(f.id) === String(table.floor_id); });
    var tableLocId = table.location_id || (floorRow && floorRow.location_id) || undefined;
    tableLocPicker = Portal.LocationPicker.mount('table-location-picker', {
      mode: 'single',
      includeInactive: true,
      selectedId: tableLocId,
      label: 'Branch Location *',
      onChange: function (newLocId) {
        loadFloorsForModalLocation(newLocId, null);
      },
    });
    renderFloorSelect(table.floor_id);
    tableNameInput.value = table.table_name || '';
    if (tablePaxInput) tablePaxInput.value = (table.pax !== undefined && table.pax !== null) ? table.pax : 0;
    tableStatusSelect.value = table.status || 'Available';
    if (tableShapeSelect) tableShapeSelect.value = table.shape || 'Square';

    Portal.openModal('table-modal');
    tableNameInput.focus();
  }

  function closeModal() {
    Portal.closeModal('table-modal');
    tablesState.editingTableId = null;
    clearModalAlert();
  }

  if (addTableBtn) addTableBtn.addEventListener('click', openAddModal);
  if (modalCloseBtn) modalCloseBtn.addEventListener('click', closeModal);
  if (modalCancelBtn) modalCancelBtn.addEventListener('click', closeModal);
  Portal.bindModalDismiss('table-modal', closeModal);

  if (tableForm) {
    tableForm.addEventListener('submit', function (e) {
      e.preventDefault();
      clearModalAlert();

      var floorVal = floorSelect.value;
      var nameVal = tableNameInput.value.trim();
      var statusVal = tableStatusSelect.value || 'Available';
      var shapeVal = tableShapeSelect ? tableShapeSelect.value : 'Square';

      if (!floorVal || isNaN(parseInt(floorVal, 10))) {
        showModalAlert('Please select a floor.');
        floorSelect.focus();
        return;
      }

      if (!nameVal) {
        showModalAlert('Table Name is required.');
        tableNameInput.focus();
        return;
      }

      var fid = parseInt(floorVal, 10);
      var paxVal = tablePaxInput ? tablePaxInput.value.trim() : '';
      var paxInt = 0;
      if (paxVal !== '') {
        paxInt = parseInt(paxVal, 10);
        if (isNaN(paxInt) || paxInt < 0) {
          showModalAlert('Pax Count must be a valid non-negative number.');
          tablePaxInput.focus();
          return;
        }
      }

      var selectedLocId = tableLocPicker ? tableLocPicker.getSelectedId() : null;
      if (!selectedLocId) {
        showModalAlert('Please select a location.');
        return;
      }

      var payload = {
        location_id: selectedLocId,
        floor_id: fid,
        table_name: nameVal,
        status: statusVal,
        shape: shapeVal,
        pax: paxInt,
        business_id: user.business_id,
      };

      var isEdit = !!tablesState.editingTableId;
      modalSaveBtn.disabled = true;
      modalSaveBtn.textContent = isEdit ? 'Saving…' : 'Creating…';

      var req = isEdit
        ? Api.put('/api/tables/' + tablesState.editingTableId, payload, { locationId: selectedLocId })
        : Api.post('/api/tables', payload, { locationId: selectedLocId });

      req
        .then(function (res) {
          closeModal();
          toast(isEdit ? 'Table updated successfully.' : 'Table created successfully.');

          // Switch active floor tab to the selected floor so the table immediately appears under that floor
          tablesState.selectedFloorId = String(payload.floor_id);
          tablesState.page = 1;

          return loadData();
        })
        .catch(function (err) {
          showModalAlert(err.message || 'Failed to save table.');
        })
        .finally(function () {
          modalSaveBtn.disabled = false;
          modalSaveBtn.textContent = isEdit ? 'Save Changes' : 'Create';
        });
    });
  }

  // ── Delete Table ──────────────────────────────────────
  function handleDeleteTable(id, name) {
    Portal.confirmAction({
      title: 'Delete Table',
      message: 'Are you sure you want to delete table "' + name + '" (ID #' + id + ')? This action cannot be undone.',
      confirmLabel: 'Delete Table',
      danger: true,
    }).then(function (confirmed) {
      if (!confirmed) return;

      Api.del('/api/tables/' + id)
        .then(function () {
          toast('Table "' + name + '" deleted successfully.');
          return loadData();
        })
        .catch(function (err) {
          toast(err.message || 'Failed to delete table.', 'error');
        });
    });
  }

  // ── QR Modal ──────────────────────────────────────────
  function openQRModal(tableId) {
    if (!qrImageTag || !qrUrlInput) return;

    qrImageTag.src = '';
    qrUrlInput.value = 'Generating QR code…';
    Portal.openModal('qr-modal');

    var bizQuery = user.business_id ? '?business_id=' + encodeURIComponent(user.business_id) : '';
    Api.get('/api/tables/' + tableId + '/qr' + bizQuery)
      .then(function (res) {
        currentQRData = res;
        if (qrTableHeading) qrTableHeading.textContent = res.table_name;
        if (qrTableSubheading) {
          qrTableSubheading.textContent =
            (res.floor_name || 'Floor') + ' · Unique ID: #' + res.table_id;
        }
        qrImageTag.src = res.qr_data_url;
        qrUrlInput.value = res.qr_url;
      })
      .catch(function (err) {
        qrUrlInput.value = 'Error: ' + (err.message || 'Could not generate QR');
      });
  }

  function closeQRModal() {
    Portal.closeModal('qr-modal');
  }

  if (qrModalCloseBtn) qrModalCloseBtn.addEventListener('click', closeQRModal);
  Portal.bindModalDismiss('qr-modal', closeQRModal);

  if (qrCopyBtn) {
    qrCopyBtn.addEventListener('click', function () {
      if (!qrUrlInput.value) return;
      navigator.clipboard.writeText(qrUrlInput.value).then(function () {
        var orig = qrCopyBtn.textContent;
        qrCopyBtn.textContent = 'Copied!';
        toast('QR Code URL copied.');
        setTimeout(function () {
          qrCopyBtn.textContent = orig;
        }, 1800);
      });
    });
  }

  if (qrDownloadBtn) {
    qrDownloadBtn.addEventListener('click', function () {
      if (!currentQRData || !currentQRData.qr_data_url) return;
      var a = document.createElement('a');
      a.href = currentQRData.qr_data_url;
      a.download = 'Table-' + currentQRData.table_id + '-QR.png';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    });
  }

  if (qrPrintBtn) {
    qrPrintBtn.addEventListener('click', function () {
      window.print();
    });
  }

  // ── Search ────────────────────────────────────────────
  var searchTimer = null;
  if (searchInput) {
    searchInput.addEventListener('input', function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        tablesState.search = searchInput.value.trim();
        tablesState.page = 1;
        renderTables();
      }, 250);
    });
  }

  // ── Floor Plan Editor ─────────────────────────────────
  var openFloorPlanBtn = document.getElementById('open-floor-plan-btn');
  var fpModalCloseBtn = document.getElementById('fp-modal-close');
  var fpCloseBtn = document.getElementById('fp-close-btn');
  var fpFloorSelect = document.getElementById('fp-floor-select');
  var fpSaveBtn = document.getElementById('fp-save-btn');
  var fpCanvas = document.getElementById('fp-canvas');
  var fpViewport = document.getElementById('fp-viewport');
  var fpAutoArrangeBtn = document.getElementById('fp-auto-arrange');
  var fpSnapToggleBtn = document.getElementById('fp-snap-toggle');
  var fpSnapStatus = document.getElementById('fp-snap-status');
  var fpStatsCount = document.getElementById('fp-stats-count');

  // Alignment buttons
  var fpAlignLeft = document.getElementById('fp-align-left');
  var fpAlignCenter = document.getElementById('fp-align-center');
  var fpAlignRight = document.getElementById('fp-align-right');
  var fpAlignTop = document.getElementById('fp-align-top');
  var fpAlignMiddle = document.getElementById('fp-align-middle');
  var fpAlignBottom = document.getElementById('fp-align-bottom');

  // Inspector controls
  var fpSelectedInspector = document.getElementById('fp-selected-inspector');
  var fpSelectedName = document.getElementById('fp-selected-name');
  var fpSelectedShape = document.getElementById('fp-selected-shape');
  var fpSelectedW = document.getElementById('fp-selected-w');
  var fpSelectedH = document.getElementById('fp-selected-h');
  var fpSelectedX = document.getElementById('fp-selected-x');
  var fpSelectedY = document.getElementById('fp-selected-y');

  var fpState = {
    currentFloorId: null,
    tables: [],
    selectedTableId: null,
    snapToGrid: true,
    gridSize: 20,
    canvasWidth: 1200,
    canvasHeight: 800,
  };

  function openFloorPlanModal(initialFloorId) {
    var floorId = initialFloorId;
    if (!floorId || floorId === 'all') {
      if (tablesState.selectedFloorId !== 'all') {
        floorId = tablesState.selectedFloorId;
      } else if (tablesState.floors && tablesState.floors.length > 0) {
        floorId = String(tablesState.floors[0].id);
      }
    }

    if (!floorId) {
      toast('Please create at least one floor first.', 'error');
      return;
    }

    // Populate floor select
    if (fpFloorSelect) {
      var opts = '';
      tablesState.floors.forEach(function (f) {
        opts +=
          '<option value="' + f.id + '"' + (String(f.id) === String(floorId) ? ' selected' : '') + '>' +
          escapeHtml(f.name) +
          '</option>';
      });
      fpFloorSelect.innerHTML = opts;
    }

    switchFloorPlanFloor(floorId);
    Portal.openModal('floor-plan-modal');
  }

  function closeFloorPlanModal() {
    Portal.closeModal('floor-plan-modal');
    fpState.selectedTableId = null;
    updateFpInspector();
  }

  function switchFloorPlanFloor(floorId) {
    fpState.currentFloorId = String(floorId);
    fpState.selectedTableId = null;

    // Filter tables belonging to this floor and clone them
    var rawTables = tablesState.tables.filter(function (t) {
      return String(t.floor_id) === String(floorId);
    });

    fpState.tables = rawTables.map(function (t) {
      var shape = t.shape || 'Square';
      var w = parseFloat(t.width) || (shape === 'Rectangle' ? 140 : 100);
      var h = parseFloat(t.height) || (shape === 'Rectangle' ? 90 : 100);
      var x = parseFloat(t.position_x) || 0;
      var y = parseFloat(t.position_y) || 0;
      return {
        id: t.id,
        table_name: t.table_name,
        status: t.status || 'Available',
        shape: shape,
        position_x: x,
        position_y: y,
        width: w,
        height: h,
        has_active_order: Boolean(t.has_active_order),
      };
    });

    // Check if tables are all unpositioned at (0, 0)
    var allZero = fpState.tables.length > 1 && fpState.tables.every(function (t) {
      return t.position_x === 0 && t.position_y === 0;
    });

    if (allZero) {
      autoArrangeFloorPlanTables();
    } else {
      renderFloorPlanCanvas();
    }

    updateFpInspector();
  }

  function renderFloorPlanCanvas() {
    if (!fpCanvas) return;
    fpCanvas.innerHTML = '';

    if (fpStatsCount) {
      fpStatsCount.textContent = fpState.tables.length + ' table' + (fpState.tables.length === 1 ? '' : 's');
    }

    fpState.tables.forEach(function (table) {
      var el = document.createElement('div');
      el.className = 'fp-table shape-' + table.shape + (fpState.selectedTableId === table.id ? ' selected' : '');
      el.setAttribute('data-id', table.id);
      el.style.left = table.position_x + 'px';
      el.style.top = table.position_y + 'px';
      el.style.width = table.width + 'px';
      el.style.height = table.height + 'px';

      var statusText = table.has_active_order ? 'Occupied' : table.status;
      var statusClass = table.has_active_order ? 'status-Occupied' : ('status-' + table.status);

      el.innerHTML =
        '<div class="fp-table-name">' + escapeHtml(table.table_name) + '</div>' +
        '<div class="fp-table-status ' + statusClass + '">' + statusText + '</div>' +
        '<div class="fp-resize-handle" title="Drag to resize"></div>';

      // Attach Drag & Drop handlers
      attachTableDragEvents(el, table);

      fpCanvas.appendChild(el);
    });
  }

  function attachTableDragEvents(el, table) {
    el.addEventListener('mousedown', function (e) {
      // Don't drag if clicked on resize handle
      if (e.target && e.target.classList.contains('fp-resize-handle')) {
        startTableResize(e, table, el);
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      selectFpTable(table.id);

      var startMouseX = e.clientX;
      var startMouseY = e.clientY;
      var startPosX = table.position_x;
      var startPosY = table.position_y;

      function onMouseMove(ev) {
        var dx = ev.clientX - startMouseX;
        var dy = ev.clientY - startMouseY;

        var newX = startPosX + dx;
        var newY = startPosY + dy;

        if (fpState.snapToGrid) {
          newX = Math.round(newX / fpState.gridSize) * fpState.gridSize;
          newY = Math.round(newY / fpState.gridSize) * fpState.gridSize;
        }

        // Clamp inside canvas bounds
        var maxX = fpState.canvasWidth - table.width;
        var maxY = fpState.canvasHeight - table.height;
        newX = Math.max(0, Math.min(newX, maxX));
        newY = Math.max(0, Math.min(newY, maxY));

        table.position_x = newX;
        table.position_y = newY;

        el.style.left = newX + 'px';
        el.style.top = newY + 'px';

        if (fpSelectedX) fpSelectedX.value = Math.round(newX);
        if (fpSelectedY) fpSelectedY.value = Math.round(newY);
      }

      function onMouseUp() {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      }

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    });
  }

  function startTableResize(e, table, el) {
    e.preventDefault();
    e.stopPropagation();

    selectFpTable(table.id);

    var startMouseX = e.clientX;
    var startMouseY = e.clientY;
    var startWidth = table.width;
    var startHeight = table.height;

    function onMouseMove(ev) {
      var dx = ev.clientX - startMouseX;
      var dy = ev.clientY - startMouseY;

      var newW, newH;

      if (table.shape === 'Circle' || table.shape === 'Square') {
        var maxDelta = Math.max(dx, dy);
        var size = startWidth + maxDelta;
        if (fpState.snapToGrid) {
          size = Math.round(size / fpState.gridSize) * fpState.gridSize;
        }
        size = Math.max(60, Math.min(size, 360));
        newW = size;
        newH = size;
      } else {
        newW = startWidth + dx;
        newH = startHeight + dy;
        if (fpState.snapToGrid) {
          newW = Math.round(newW / fpState.gridSize) * fpState.gridSize;
          newH = Math.round(newH / fpState.gridSize) * fpState.gridSize;
        }
        newW = Math.max(70, Math.min(newW, 400));
        newH = Math.max(50, Math.min(newH, 300));
      }

      // Check canvas bounds
      if (table.position_x + newW > fpState.canvasWidth) {
        newW = fpState.canvasWidth - table.position_x;
      }
      if (table.position_y + newH > fpState.canvasHeight) {
        newH = fpState.canvasHeight - table.position_y;
      }

      table.width = newW;
      table.height = newH;

      el.style.width = newW + 'px';
      el.style.height = newH + 'px';

      if (fpSelectedW) fpSelectedW.value = Math.round(newW);
      if (fpSelectedH) fpSelectedH.value = Math.round(newH);
    }

    function onMouseUp() {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    }

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }

  function selectFpTable(tableId) {
    fpState.selectedTableId = tableId;

    if (fpCanvas) {
      fpCanvas.querySelectorAll('.fp-table').forEach(function (node) {
        if (String(node.getAttribute('data-id')) === String(tableId)) {
          node.classList.add('selected');
        } else {
          node.classList.remove('selected');
        }
      });
    }

    updateFpInspector();
  }

  function updateFpInspector() {
    if (!fpSelectedInspector) return;

    var selected = fpState.tables.find(function (t) {
      return t.id === fpState.selectedTableId;
    });

    if (!selected) {
      fpSelectedInspector.style.opacity = '0.5';
      fpSelectedInspector.style.pointerEvents = 'none';
      if (fpSelectedName) fpSelectedName.textContent = '—';
      if (fpSelectedW) fpSelectedW.value = '';
      if (fpSelectedH) fpSelectedH.value = '';
      if (fpSelectedX) fpSelectedX.value = '';
      if (fpSelectedY) fpSelectedY.value = '';
      return;
    }

    fpSelectedInspector.style.opacity = '1';
    fpSelectedInspector.style.pointerEvents = 'auto';
    if (fpSelectedName) fpSelectedName.textContent = selected.table_name;
    if (fpSelectedShape) fpSelectedShape.value = selected.shape;
    if (fpSelectedW) fpSelectedW.value = Math.round(selected.width);
    if (fpSelectedH) fpSelectedH.value = Math.round(selected.height);
    if (fpSelectedX) fpSelectedX.value = Math.round(selected.position_x);
    if (fpSelectedY) fpSelectedY.value = Math.round(selected.position_y);
  }

  function autoArrangeFloorPlanTables() {
    var cols = 5;
    var startX = 40;
    var startY = 40;
    var gapX = 30;
    var gapY = 30;

    fpState.tables.forEach(function (t, i) {
      var col = i % cols;
      var row = Math.floor(i / cols);

      var defaultW = t.shape === 'Rectangle' ? 140 : 100;
      var defaultH = t.shape === 'Rectangle' ? 90 : 100;

      t.width = t.width || defaultW;
      t.height = t.height || defaultH;
      t.position_x = startX + col * (defaultW + gapX);
      t.position_y = startY + row * (defaultH + gapY);
    });

    renderFloorPlanCanvas();
  }

  // Inspector Change Handlers
  if (fpSelectedShape) {
    fpSelectedShape.addEventListener('change', function () {
      var selected = fpState.tables.find(function (t) {
        return t.id === fpState.selectedTableId;
      });
      if (!selected) return;

      selected.shape = fpSelectedShape.value;
      if (selected.shape === 'Rectangle' && selected.width === selected.height) {
        selected.width = 140;
        selected.height = 90;
      } else if (selected.shape !== 'Rectangle' && selected.width !== selected.height) {
        var size = Math.max(selected.width, selected.height);
        selected.width = size;
        selected.height = size;
      }

      renderFloorPlanCanvas();
      updateFpInspector();
    });
  }

  function handleInspectorDimensionChange() {
    var selected = fpState.tables.find(function (t) {
      return t.id === fpState.selectedTableId;
    });
    if (!selected) return;

    var w = parseFloat(fpSelectedW.value) || selected.width;
    var h = parseFloat(fpSelectedH.value) || selected.height;
    var x = parseFloat(fpSelectedX.value) || selected.position_x;
    var y = parseFloat(fpSelectedY.value) || selected.position_y;

    selected.width = Math.max(50, Math.min(w, fpState.canvasWidth));
    selected.height = Math.max(50, Math.min(h, fpState.canvasHeight));
    selected.position_x = Math.max(0, Math.min(x, fpState.canvasWidth - selected.width));
    selected.position_y = Math.max(0, Math.min(y, fpState.canvasHeight - selected.height));

    var el = fpCanvas.querySelector('.fp-table[data-id="' + selected.id + '"]');
    if (el) {
      el.style.left = selected.position_x + 'px';
      el.style.top = selected.position_y + 'px';
      el.style.width = selected.width + 'px';
      el.style.height = selected.height + 'px';
    }
  }

  if (fpSelectedW) fpSelectedW.addEventListener('input', handleInspectorDimensionChange);
  if (fpSelectedH) fpSelectedH.addEventListener('input', handleInspectorDimensionChange);
  if (fpSelectedX) fpSelectedX.addEventListener('input', handleInspectorDimensionChange);
  if (fpSelectedY) fpSelectedY.addEventListener('input', handleInspectorDimensionChange);

  // Alignment Toolbar Handlers
  function alignSelectedTable(type) {
    var selected = fpState.tables.find(function (t) {
      return t.id === fpState.selectedTableId;
    });
    if (!selected) {
      toast('Select a table to align.', 'error');
      return;
    }

    if (type === 'left') {
      selected.position_x = 20;
    } else if (type === 'center') {
      selected.position_x = Math.round((fpState.canvasWidth - selected.width) / 2);
    } else if (type === 'right') {
      selected.position_x = fpState.canvasWidth - selected.width - 20;
    } else if (type === 'top') {
      selected.position_y = 20;
    } else if (type === 'middle') {
      selected.position_y = Math.round((fpState.canvasHeight - selected.height) / 2);
    } else if (type === 'bottom') {
      selected.position_y = fpState.canvasHeight - selected.height - 20;
    }

    if (fpState.snapToGrid) {
      selected.position_x = Math.round(selected.position_x / fpState.gridSize) * fpState.gridSize;
      selected.position_y = Math.round(selected.position_y / fpState.gridSize) * fpState.gridSize;
    }

    var el = fpCanvas.querySelector('.fp-table[data-id="' + selected.id + '"]');
    if (el) {
      el.style.left = selected.position_x + 'px';
      el.style.top = selected.position_y + 'px';
    }
    updateFpInspector();
  }

  if (fpAlignLeft) fpAlignLeft.addEventListener('click', function () { alignSelectedTable('left'); });
  if (fpAlignCenter) fpAlignCenter.addEventListener('click', function () { alignSelectedTable('center'); });
  if (fpAlignRight) fpAlignRight.addEventListener('click', function () { alignSelectedTable('right'); });
  if (fpAlignTop) fpAlignTop.addEventListener('click', function () { alignSelectedTable('top'); });
  if (fpAlignMiddle) fpAlignMiddle.addEventListener('click', function () { alignSelectedTable('middle'); });
  if (fpAlignBottom) fpAlignBottom.addEventListener('click', function () { alignSelectedTable('bottom'); });

  if (fpAutoArrangeBtn) {
    fpAutoArrangeBtn.addEventListener('click', function () {
      autoArrangeFloorPlanTables();
      toast('Tables auto-arranged in a neat grid.');
    });
  }

  if (fpSnapToggleBtn) {
    fpSnapToggleBtn.addEventListener('click', function () {
      fpState.snapToGrid = !fpState.snapToGrid;
      if (fpSnapStatus) {
        fpSnapStatus.textContent = fpState.snapToGrid ? 'ON' : 'OFF';
        fpSnapStatus.style.color = fpState.snapToGrid ? 'var(--green-dark)' : 'var(--text-med)';
      }
    });
  }

  if (fpFloorSelect) {
    fpFloorSelect.addEventListener('change', function () {
      switchFloorPlanFloor(fpFloorSelect.value);
    });
  }

  // Save Floor Plan
  if (fpSaveBtn) {
    fpSaveBtn.addEventListener('click', function () {
      if (!fpState.currentFloorId) return;

      fpSaveBtn.disabled = true;
      fpSaveBtn.textContent = 'Saving…';

      var user = Portal.Session.user();
      var bizId = user && user.business_id ? user.business_id : '';

      var payload = {
        canvas_width: fpState.canvasWidth,
        canvas_height: fpState.canvasHeight,
        business_id: bizId,
        tables: fpState.tables.map(function (t) {
          return {
            id: t.id,
            shape: t.shape,
            position_x: t.position_x,
            position_y: t.position_y,
            width: t.width,
            height: t.height,
          };
        }),
      };

      var query = bizId ? '?business_id=' + encodeURIComponent(bizId) : '';
      Api.put('/api/floors/' + fpState.currentFloorId + '/floor-plan' + query, payload)
        .then(function () {
          toast('Floor plan layout saved successfully.');

          // Update tables in tablesState
          payload.tables.forEach(function (pt) {
            var match = tablesState.tables.find(function (t) { return t.id === pt.id; });
            if (match) {
              match.shape = pt.shape;
              match.position_x = pt.position_x;
              match.position_y = pt.position_y;
              match.width = pt.width;
              match.height = pt.height;
            }
          });

          renderTables();
        })
        .catch(function (err) {
          toast(err.message || 'Failed to save floor plan.', 'error');
        })
        .finally(function () {
          fpSaveBtn.disabled = false;
          fpSaveBtn.textContent = '💾 Save Floor Plan';
        });
    });
  }

  if (openFloorPlanBtn) {
    openFloorPlanBtn.addEventListener('click', function () {
      openFloorPlanModal(tablesState.selectedFloorId);
    });
  }

  if (fpModalCloseBtn) fpModalCloseBtn.addEventListener('click', closeFloorPlanModal);
  if (fpCloseBtn) fpCloseBtn.addEventListener('click', closeFloorPlanModal);
  Portal.bindModalDismiss('floor-plan-modal', closeFloorPlanModal);

  // Deselect table when clicking empty canvas
  if (fpCanvas) {
    fpCanvas.addEventListener('mousedown', function (e) {
      if (e.target === fpCanvas) {
        selectFpTable(null);
      }
    });
  }

  function openFloorModal() {
    if (floorModalAlert) {
      floorModalAlert.textContent = '';
      floorModalAlert.className = 'alert alert-error';
      floorModalAlert.style.display = 'none';
    }
    if (floorNameInput) floorNameInput.value = '';
    floorLocPicker = Portal.LocationPicker.mount('floor-location-picker', {
      mode: 'single',
      label: 'Branch Location *',
    });
    Portal.openModal('floor-modal');
    if (floorNameInput) floorNameInput.focus();
  }

  function closeFloorModal() {
    Portal.closeModal('floor-modal');
  }

  if (addFloorBtn) addFloorBtn.addEventListener('click', openFloorModal);
  if (floorModalCloseBtn) floorModalCloseBtn.addEventListener('click', closeFloorModal);
  if (floorModalCancelBtn) floorModalCancelBtn.addEventListener('click', closeFloorModal);
  Portal.bindModalDismiss('floor-modal', closeFloorModal);

  if (floorForm) {
    floorForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = floorNameInput ? floorNameInput.value.trim() : '';
      var locId = floorLocPicker ? floorLocPicker.getSelectedId() : null;
      if (!locId) {
        if (floorModalAlert) { floorModalAlert.textContent = 'Please select a location.'; floorModalAlert.style.display = 'block'; }
        return;
      }
      if (!name) {
        if (floorModalAlert) { floorModalAlert.textContent = 'Floor name is required.'; floorModalAlert.style.display = 'block'; }
        return;
      }
      if (floorModalSaveBtn) { floorModalSaveBtn.disabled = true; floorModalSaveBtn.textContent = 'Saving…'; }
      Api.post('/api/floors', { name: name, location_id: locId, business_id: user.business_id }, { locationId: locId })
        .then(function () {
          closeFloorModal();
          toast('Floor "' + name + '" created.');
          return loadData();
        })
        .catch(function (err) {
          if (floorModalAlert) {
            floorModalAlert.textContent = err.message || 'Failed to create floor.';
            floorModalAlert.className = 'alert alert-error show';
            floorModalAlert.style.display = 'block';
          }
        })
        .finally(function () {
          if (floorModalSaveBtn) { floorModalSaveBtn.disabled = false; floorModalSaveBtn.textContent = 'Create Floor'; }
        });
    });
  }

  // Initial Load
  loadData();

  window.addEventListener('portal:location-change', function () {
    tablesState.selectedFloorId = 'all';
    tablesState.page = 1;
    loadData();
  });
})();

