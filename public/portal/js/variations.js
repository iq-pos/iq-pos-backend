(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;

  if (!Portal.initPage('variations')) return;

  var host = document.getElementById('attributes-host');
  var searchInput = document.getElementById('attr-search');
  var modalAlert = document.getElementById('attr-modal-alert');
  var optionsRowsEl = document.getElementById('attr-options-rows');
  var nameInput = document.getElementById('attr-name-input');
  var statusSelect = document.getElementById('attr-status-select');

  var attributes = [];
  var editingId = null;
  var optionDrafts = [];

  function showAlert(msg) {
    modalAlert.innerHTML = escapeHtml(msg);
    modalAlert.className = 'alert alert-error show';
  }

  function clearAlert() {
    modalAlert.className = 'alert alert-error';
    modalAlert.innerHTML = '';
  }

  function updateStats(list) {
    var totalEl = document.getElementById('stat-total');
    var activeEl = document.getElementById('stat-active');
    var linkedEl = document.getElementById('stat-linked');
    if (totalEl) totalEl.textContent = String(list.length);
    if (activeEl) {
      activeEl.textContent = String(
        list.filter(function (a) { return a.status !== 'Inactive'; }).length
      );
    }
    if (linkedEl) {
      var totalLinked = list.reduce(function (sum, a) {
        return sum + (Number(a.linked_product_count) || 0);
      }, 0);
      linkedEl.textContent = String(totalLinked);
    }
  }

  function load() {
    host.innerHTML = '<div class="state"><div class="spinner"></div><p>Loading variation attributes…</p></div>';
    var term = (searchInput.value || '').trim();
    var url = '/api/variations/attributes?include_inactive=true' +
      (term ? '&search=' + encodeURIComponent(term) : '');
    Api.get(url)
      .then(function (res) {
        attributes = (res && Array.isArray(res.attributes)) ? res.attributes : [];
        updateStats(attributes);
        renderTable();
      })
      .catch(function (err) {
        host.innerHTML =
          '<div class="state"><h4>Failed to load variation attributes</h4><p>' +
          escapeHtml((err && err.message) || 'Please check your connection and try again.') +
          '</p></div>';
      });
  }

  function renderTable() {
    if (attributes.length === 0) {
      host.innerHTML =
        '<div class="state"><h4>No variation attributes yet</h4>' +
        '<p>Click <strong>+ Preset: Size</strong>, <strong>+ Preset: Colour</strong>, or <strong>+ Create Variation</strong> to add attributes like Size (Small, Medium, Large) and Colour (Black, Blue, Red).</p></div>';
      return;
    }

    host.innerHTML =
      '<div class="table-wrap"><table><thead><tr>' +
        '<th>Attribute Name</th><th>Options</th><th>Used By</th><th>Status</th><th class="actions-col">Actions</th>' +
      '</tr></thead><tbody>' +
      attributes.map(function (attr) {
        var optsHtml = (attr.options || []).map(function (o) {
          var dot = o.color_hex
            ? '<span class="var-color-dot" style="background:' + escapeHtml(o.color_hex) + ';"></span> '
            : '';
          return '<span class="badge badge-staff" style="margin:2px 4px 2px 0;">' + dot + escapeHtml(o.name) + '</span>';
        }).join('') || '<span class="cell-sub">No options</span>';

        return (
          '<tr>' +
            '<td><div class="cell-strong">' + escapeHtml(attr.name) + '</div></td>' +
            '<td>' + optsHtml + '</td>' +
            '<td>' + Number(attr.linked_product_count || 0) + ' product(s)</td>' +
            '<td><span class="badge ' + (attr.status === 'Inactive' ? 'badge-inactive' : 'badge-active') + '">' +
              escapeHtml(attr.status || 'Active') + '</span></td>' +
            '<td class="actions-col"><div class="row-actions">' +
              '<button type="button" class="btn-link edit" data-act="edit" data-id="' + attr.id + '">Edit</button>' +
              '<button type="button" class="btn-link danger" data-act="delete" data-id="' + attr.id + '">Delete</button>' +
            '</div></td>' +
          '</tr>'
        );
      }).join('') +
      '</tbody></table></div>';
  }

  function renderOptionDrafts() {
    if (optionDrafts.length === 0) {
      optionDrafts = [{ id: null, name: '', color_hex: '' }];
    }
    optionsRowsEl.innerHTML = optionDrafts.map(function (o, idx) {
      return (
        '<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;">' +
          '<input type="text" data-opt-name="' + idx + '" value="' + escapeHtml(o.name) + '" placeholder="Option value (e.g. Small)" style="flex:1;padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;font-size:13px;" />' +
          '<input type="text" data-opt-color="' + idx + '" value="' + escapeHtml(o.color_hex || '') + '" placeholder="Hex (#000000)" style="width:115px;padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;font-size:13px;" />' +
          '<button type="button" class="btn-link danger" data-opt-del="' + idx + '" style="white-space:nowrap;">Remove</button>' +
        '</div>'
      );
    }).join('');

    optionsRowsEl.querySelectorAll('[data-opt-name]').forEach(function (inp) {
      inp.addEventListener('input', function () {
        optionDrafts[parseInt(inp.getAttribute('data-opt-name'), 10)].name = inp.value;
      });
    });
    optionsRowsEl.querySelectorAll('[data-opt-color]').forEach(function (inp) {
      inp.addEventListener('input', function () {
        optionDrafts[parseInt(inp.getAttribute('data-opt-color'), 10)].color_hex = inp.value;
      });
    });
    optionsRowsEl.querySelectorAll('[data-opt-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var idx = parseInt(btn.getAttribute('data-opt-del'), 10);
        optionDrafts.splice(idx, 1);
        renderOptionDrafts();
      });
    });
  }

  function openModal(attr, preset) {
    editingId = attr ? attr.id : null;
    clearAlert();
    if (attr) {
      document.getElementById('attr-modal-title').textContent = 'Edit Variation — ' + attr.name;
      nameInput.value = attr.name || '';
      statusSelect.value = attr.status === 'Inactive' ? 'Inactive' : 'Active';
      optionDrafts = (attr.options || []).map(function (o) {
        return { id: o.id, name: o.name || '', color_hex: o.color_hex || '' };
      });
    } else if (preset) {
      document.getElementById('attr-modal-title').textContent = 'Create Variation Attribute';
      nameInput.value = preset.name || '';
      statusSelect.value = 'Active';
      optionDrafts = (preset.options || []).map(function (o) {
        return { id: null, name: o.name || '', color_hex: o.color_hex || '' };
      });
    } else {
      document.getElementById('attr-modal-title').textContent = 'Create Variation Attribute';
      nameInput.value = '';
      statusSelect.value = 'Active';
      optionDrafts = [{ id: null, name: '', color_hex: '' }];
    }
    renderOptionDrafts();
    Portal.openModal('attr-modal');
  }

  function closeModal() {
    Portal.closeModal('attr-modal');
    editingId = null;
  }

  function handlePreset(name, options) {
    var existing = attributes.filter(function (a) {
      return String(a.name || '').trim().toLowerCase() === String(name).trim().toLowerCase();
    })[0];
    if (existing) {
      toast('"' + existing.name + '" already exists — opened for editing.');
      openModal(existing);
      return;
    }
    openModal(null, { name: name, options: options });
  }

  document.getElementById('preset-size-btn').addEventListener('click', function () {
    handlePreset('Size', [{ name: 'Small' }, { name: 'Medium' }, { name: 'Large' }]);
  });

  document.getElementById('preset-colour-btn').addEventListener('click', function () {
    handlePreset('Colour', [
      { name: 'Black', color_hex: '#111827' },
      { name: 'Blue', color_hex: '#2563EB' },
      { name: 'Red', color_hex: '#DC2626' },
    ]);
  });

  document.getElementById('add-attr-btn').addEventListener('click', function () { openModal(null); });
  document.getElementById('add-option-row-btn').addEventListener('click', function () {
    optionDrafts.push({ id: null, name: '', color_hex: '' });
    renderOptionDrafts();
  });
  document.getElementById('attr-modal-close').addEventListener('click', closeModal);
  document.getElementById('attr-modal-cancel').addEventListener('click', closeModal);
  Portal.bindModalDismiss('attr-modal', closeModal);

  document.getElementById('attr-form').addEventListener('submit', function (e) {
    e.preventDefault();
    clearAlert();
    var name = nameInput.value.trim();
    if (!name) {
      showAlert('Attribute name is required.');
      return;
    }
    var cleanedOpts = optionDrafts
      .map(function (o, i) {
        return {
          id: o.id || undefined,
          name: String(o.name || '').trim(),
          color_hex: String(o.color_hex || '').trim() || null,
          display_order: i,
        };
      })
      .filter(function (o) { return Boolean(o.name); });

    if (cleanedOpts.length === 0) {
      showAlert('Add at least one option for this attribute.');
      return;
    }

    var saveBtn = document.getElementById('attr-modal-save');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    var body = { name: name, status: statusSelect.value, options: cleanedOpts };
    var req = editingId
      ? Api.put('/api/variations/attributes/' + editingId, body)
      : Api.post('/api/variations/attributes', body);

    req
      .then(function () {
        toast(editingId ? 'Variation attribute updated.' : 'Variation attribute created.');
        closeModal();
        load();
      })
      .catch(function (err) {
        showAlert(err.message || 'Failed to save variation attribute.');
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Variation';
      });
  });

  host.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    var id = parseInt(btn.getAttribute('data-id'), 10);
    var attr = attributes.filter(function (a) { return a.id === id; })[0];
    if (!attr) return;

    if (act === 'edit') {
      openModal(attr);
      return;
    }

    Portal.confirmAction({
      title: 'Delete variation attribute?',
      message: '"' + attr.name + '" will be removed if no active products use it.',
      confirmLabel: 'Delete',
      danger: true,
    }).then(function (ok) {
      if (!ok) return;
      Api.del('/api/variations/attributes/' + id)
        .then(function () {
          toast('Variation attribute deleted.');
          load();
        })
        .catch(function (err) { toast(err.message, 'error'); });
    });
  });

  var timer = null;
  searchInput.addEventListener('input', function () {
    clearTimeout(timer);
    timer = setTimeout(load, 250);
  });

  load();
})();
