(function () {
  'use strict';

  var user = Portal.initPage('delivery-partners');
  if (!user) return;

  var partners = [];
  var editingId = null;

  var searchInput = document.getElementById('partner-search');
  var statusFilter = document.getElementById('partner-status-filter');
  var tableWrap = document.getElementById('partners-table-wrap');
  var modalBg = document.getElementById('partner-modal-bg');
  var modalTitle = document.getElementById('modal-title');
  var form = document.getElementById('partner-form');
  var nameInput = document.getElementById('partner-name');
  var phoneInput = document.getElementById('partner-phone');
  var statusInput = document.getElementById('partner-status');

  function getWriteLocation() {
    return Portal.Location.resolveForWrite();
  }

  function render() {
    var total = partners.length;
    var active = partners.filter(function (p) { return p.status === 'Active'; }).length;
    document.getElementById('stat-total').textContent = String(total);
    document.getElementById('stat-active').textContent = String(active);
    document.getElementById('stat-inactive').textContent = String(total - active);

    var q = (searchInput.value || '').trim().toLowerCase();
    var st = statusFilter.value || 'All';
    var filtered = partners.filter(function (p) {
      if (st !== 'All' && p.status !== st) return false;
      if (!q) return true;
      return String(p.name || '').toLowerCase().indexOf(q) !== -1 ||
        String(p.phone || '').toLowerCase().indexOf(q) !== -1;
    });

    if (filtered.length === 0) {
      tableWrap.innerHTML = '<p style="text-align:center;color:#64748b;padding:28px;">No delivery partners found for this location.</p>';
      return;
    }

    var rows = filtered.map(function (p) {
      var activeCls = p.status === 'Active' ? 'active' : 'inactive';
      return (
        '<tr>' +
          '<td><strong>' + Portal.escapeHtml(p.name) + '</strong></td>' +
          '<td>' + Portal.escapeHtml(p.phone) + '</td>' +
          '<td><span class="fd-badge ' + activeCls + '">' + Portal.escapeHtml(p.status) + '</span></td>' +
          '<td style="text-align:right; display:flex; justify-content:flex-end; gap:8px;">' +
            '<button type="button" class="btn btn-secondary" data-act="toggle" data-id="' + p.id + '">' +
              (p.status === 'Active' ? 'Disable' : 'Enable') +
            '</button>' +
            '<button type="button" class="btn btn-secondary" data-act="edit" data-id="' + p.id + '">Edit</button>' +
            '<button type="button" class="btn btn-danger" data-act="delete" data-id="' + p.id + '">Delete</button>' +
          '</td>' +
        '</tr>'
      );
    }).join('');

    tableWrap.innerHTML =
      '<table class="fd-table"><thead><tr><th>Name</th><th>Phone</th><th>Status</th><th style="text-align:right;">Actions</th></tr></thead><tbody>' +
      rows +
      '</tbody></table>';
  }

  function loadPartners() {
    var locId = getWriteLocation();
    if (!locId) {
      tableWrap.innerHTML = '<p style="text-align:center;color:#64748b;padding:24px;">Select a branch location first.</p>';
      return;
    }
    Portal.Api.get('/api/delivery/partners?location_id=' + encodeURIComponent(locId), { locationId: locId })
      .then(function (res) {
        partners = (res && Array.isArray(res.partners)) ? res.partners : [];
        render();
      })
      .catch(function (err) {
        Portal.toast(err.message || 'Failed to load partners.', 'error');
      });
  }

  function openModal(partner) {
    editingId = partner ? partner.id : null;
    modalTitle.textContent = partner ? 'Edit Delivery Partner' : 'Add Delivery Partner';
    nameInput.value = partner ? (partner.name || '') : '';
    phoneInput.value = partner ? (partner.phone || '') : '';
    statusInput.value = partner && partner.status === 'Inactive' ? 'Inactive' : 'Active';
    modalBg.classList.add('open');
  }

  document.getElementById('btn-add-partner').addEventListener('click', function () { openModal(null); });
  document.getElementById('btn-cancel-modal').addEventListener('click', function () { modalBg.classList.remove('open'); });
  document.getElementById('btn-refresh').addEventListener('click', loadPartners);
  searchInput.addEventListener('input', render);
  statusFilter.addEventListener('change', render);

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var locId = getWriteLocation();
    var payload = {
      business_id: user.business_id,
      location_id: locId,
      name: nameInput.value.trim(),
      phone: phoneInput.value.trim(),
      status: statusInput.value,
    };
    var req = editingId
      ? Portal.Api.put('/api/delivery/partners/' + editingId, payload, { locationId: locId })
      : Portal.Api.post('/api/delivery/partners', payload, { locationId: locId });

    req.then(function () {
      Portal.toast(editingId ? 'Partner updated.' : 'Partner added.', 'success');
      modalBg.classList.remove('open');
      loadPartners();
    }).catch(function (err) {
      Portal.toast(err.message || 'Failed to save partner.', 'error');
    });
  });

  tableWrap.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    var id = Number(btn.getAttribute('data-id'));
    var p = partners.find(function (x) { return Number(x.id) === id; });
    if (!p) return;
    var locId = getWriteLocation();

    if (act === 'edit') {
      openModal(p);
    } else if (act === 'toggle') {
      var nextStatus = p.status === 'Active' ? 'Inactive' : 'Active';
      Portal.Api.patch('/api/delivery/partners/' + id + '/status', { status: nextStatus, location_id: locId }, { locationId: locId })
        .then(function () {
          Portal.toast('Partner status updated.', 'success');
          loadPartners();
        })
        .catch(function (err) { Portal.toast(err.message || 'Failed to update status.', 'error'); });
    } else if (act === 'delete') {
      if (!window.confirm('Delete delivery partner "' + p.name + '"?')) return;
      Portal.Api.del('/api/delivery/partners/' + id + '?location_id=' + encodeURIComponent(locId), { locationId: locId })
        .then(function () {
          Portal.toast('Partner deleted.', 'success');
          loadPartners();
        })
        .catch(function (err) { Portal.toast(err.message || 'Failed to delete partner.', 'error'); });
    }
  });

  window.addEventListener('portal:location-change', loadPartners);
  loadPartners();
})();
