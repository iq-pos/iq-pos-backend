(function () {
  'use strict';

  var user = Portal.initPage('delivery-config');
  if (!user) return;

  var banners = [];

  var urlText = document.getElementById('delivery-storefront-url');
  var openUrlBtn = document.getElementById('btn-open-url');
  var logoPreview = document.getElementById('logo-preview-img');
  var logoEmptyText = document.getElementById('logo-empty-text');
  var btnDeleteLogo = document.getElementById('btn-delete-logo');
  var logoFileInput = document.getElementById('logo-file-input');

  function getWriteLoc() {
    return Portal.Location.resolveForWrite();
  }

  function refreshUrlDisplay() {
    var locId = getWriteLoc();
    var bizId = user.business_id || '';
    if (!bizId || !locId) {
      urlText.textContent = 'Select a location first.';
      openUrlBtn.href = '#';
      return '';
    }
    var url = 'https://iq-smart-order.vercel.app/?delivery=&business_id=' + encodeURIComponent(bizId) + '&location_id=' + encodeURIComponent(locId);
    urlText.textContent = url;
    openUrlBtn.href = url;
    return url;
  }

  function applyConfig(cfg) {
    refreshUrlDisplay();
    if (!cfg) return;
    document.getElementById('cfg-delivery-fee').value = cfg.delivery_fee !== undefined ? String(cfg.delivery_fee) : '0';
    document.getElementById('cfg-heading-1').value = cfg.heading_1 || 'Fresh Food,';
    document.getElementById('cfg-color-1').value = cfg.color_1 || '#111827';
    document.getElementById('cfg-heading-2').value = cfg.heading_2 || 'Delivered Fast';
    document.getElementById('cfg-color-2').value = cfg.color_2 || '#16a34a';
    document.getElementById('cfg-layout').value = cfg.product_layout === 'layout_2' ? 'layout_2' : 'layout_1';
    document.getElementById('cfg-active').checked = cfg.is_active !== false;

    if (cfg.logo_full_url || cfg.logo_url) {
      logoPreview.src = cfg.logo_full_url || cfg.logo_url;
      logoPreview.style.display = 'block';
      logoEmptyText.style.display = 'none';
      btnDeleteLogo.style.display = 'inline-block';
    } else {
      logoPreview.style.display = 'none';
      logoEmptyText.style.display = 'block';
      btnDeleteLogo.style.display = 'none';
    }
  }

  function renderBanners() {
    var list = document.getElementById('banners-list');
    if (banners.length === 0) {
      list.innerHTML = '<p style="color:#64748b;">No delivery banners uploaded yet for this location.</p>';
      return;
    }
    list.innerHTML = banners.map(function (b) {
      return (
        '<div class="fdc-banner-card">' +
          '<img class="fdc-banner-img" src="' + Portal.escapeHtml(b.full_url || b.image_url) + '" alt="' + Portal.escapeHtml(b.title || 'Banner') + '" />' +
          '<div style="padding:12px;">' +
            '<div style="font-weight:700; margin-bottom:4px;">' + Portal.escapeHtml(b.title || 'Untitled Banner') + '</div>' +
            '<div style="font-size:12px; color:#64748b; margin-bottom:10px;">Order: ' + (b.display_order || 0) + ' · ' + (b.is_active ? 'Active' : 'Inactive') + '</div>' +
            '<div style="display:flex; gap:6px;">' +
              '<button type="button" class="btn btn-secondary" data-bact="toggle" data-id="' + b.id + '">' + (b.is_active ? 'Disable' : 'Enable') + '</button>' +
              '<button type="button" class="btn btn-secondary" data-bact="edit" data-id="' + b.id + '">Edit</button>' +
              '<button type="button" class="btn btn-danger" data-bact="delete" data-id="' + b.id + '">Delete</button>' +
            '</div>' +
          '</div>' +
        '</div>'
      );
    }).join('');
  }

  function loadAll() {
    var locId = getWriteLoc();
    refreshUrlDisplay();
    if (!locId) return;
    var qs = '?business_id=' + encodeURIComponent(user.business_id || '') + '&location_id=' + encodeURIComponent(locId);
    Portal.Api.get('/api/delivery/admin/config' + qs, { locationId: locId })
      .then(function (res) { applyConfig(res.config); })
      .catch(function (err) { Portal.toast(err.message || 'Failed to load config.', 'error'); });

    Portal.Api.get('/api/delivery/admin/banners' + qs, { locationId: locId })
      .then(function (res) {
        banners = (res && Array.isArray(res.banners)) ? res.banners : [];
        renderBanners();
      })
      .catch(function (err) { Portal.toast(err.message || 'Failed to load banners.', 'error'); });
  }

  document.getElementById('btn-refresh-cfg').addEventListener('click', loadAll);
  document.getElementById('btn-copy-url').addEventListener('click', function () {
    var u = refreshUrlDisplay();
    if (!u) return;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(u).then(function () {
        Portal.toast('URL copied to clipboard.', 'success');
      });
    }
  });

  document.getElementById('btn-upload-logo').addEventListener('click', function () {
    var file = logoFileInput.files && logoFileInput.files[0];
    var locId = getWriteLoc();
    if (!file) return Portal.toast('Select a logo image first.', 'error');
    var fd = new FormData();
    fd.append('image', file);
    fd.append('location_id', String(locId));
    Portal.Api.uploadFormData('/api/delivery/admin/logo', fd, { locationId: locId })
      .then(function (res) {
        applyConfig(res.config);
        logoFileInput.value = '';
        Portal.toast('Delivery logo uploaded.', 'success');
      })
      .catch(function (err) { Portal.toast(err.message || 'Logo upload failed.', 'error'); });
  });

  btnDeleteLogo.addEventListener('click', function () {
    var locId = getWriteLoc();
    if (!window.confirm('Remove the delivery logo for this location?')) return;
    Portal.Api.del('/api/delivery/admin/logo?location_id=' + encodeURIComponent(locId), { locationId: locId })
      .then(function (res) {
        applyConfig(res.config);
        Portal.toast('Logo removed.', 'success');
      })
      .catch(function (err) { Portal.toast(err.message || 'Failed to remove logo.', 'error'); });
  });

  document.getElementById('delivery-config-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var locId = getWriteLoc();
    var payload = {
      business_id: user.business_id,
      location_id: locId,
      delivery_fee: parseFloat(document.getElementById('cfg-delivery-fee').value || '0') || 0,
      heading_1: document.getElementById('cfg-heading-1').value.trim() || 'Fresh Food,',
      color_1: document.getElementById('cfg-color-1').value,
      heading_2: document.getElementById('cfg-heading-2').value.trim() || 'Delivered Fast',
      color_2: document.getElementById('cfg-color-2').value,
      product_layout: document.getElementById('cfg-layout').value,
      is_active: document.getElementById('cfg-active').checked,
    };
    Portal.Api.post('/api/delivery/admin/config', payload, { locationId: locId })
      .then(function (res) {
        applyConfig(res.config);
        Portal.toast('Delivery configuration saved.', 'success');
      })
      .catch(function (err) { Portal.toast(err.message || 'Failed to save.', 'error'); });
  });

  document.getElementById('banner-upload-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var locId = getWriteLoc();
    var fileEl = document.getElementById('banner-file-input');
    var file = fileEl.files && fileEl.files[0];
    if (!file) return Portal.toast('Choose a banner image.', 'error');
    var fd = new FormData();
    fd.append('image', file);
    fd.append('title', document.getElementById('banner-title-input').value.trim());
    fd.append('display_order', document.getElementById('banner-order-input').value || '0');
    fd.append('is_active', 'true');
    fd.append('location_id', String(locId));
    Portal.Api.uploadFormData('/api/delivery/admin/banners', fd, { locationId: locId })
      .then(function () {
        fileEl.value = '';
        document.getElementById('banner-title-input').value = '';
        Portal.toast('Banner uploaded.', 'success');
        loadAll();
      })
      .catch(function (err) { Portal.toast(err.message || 'Failed to upload banner.', 'error'); });
  });

  document.getElementById('banners-list').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-bact]');
    if (!btn) return;
    var act = btn.getAttribute('data-bact');
    var id = Number(btn.getAttribute('data-id'));
    var b = banners.find(function (x) { return Number(x.id) === id; });
    if (!b) return;
    var locId = getWriteLoc();

    if (act === 'toggle') {
      Portal.Api.patch('/api/delivery/admin/banners/' + id + '/toggle', { is_active: !b.is_active, location_id: locId }, { locationId: locId })
        .then(loadAll)
        .catch(function (err) { Portal.toast(err.message || 'Toggle failed.', 'error'); });
    } else if (act === 'edit') {
      var nextTitle = window.prompt('Banner Title:', b.title || '');
      if (nextTitle === null) return;
      var nextOrder = window.prompt('Display Order:', String(b.display_order || 0));
      if (nextOrder === null) return;
      Portal.Api.put('/api/delivery/admin/banners/' + id, {
        location_id: locId,
        title: nextTitle.trim(),
        display_order: parseInt(nextOrder, 10) || 0,
        is_active: Boolean(b.is_active),
      }, { locationId: locId }).then(function () {
        Portal.toast('Banner updated.', 'success');
        loadAll();
      }).catch(function (err) { Portal.toast(err.message || 'Update failed.', 'error'); });
    } else if (act === 'delete') {
      if (!window.confirm('Delete this banner permanently?')) return;
      Portal.Api.del('/api/delivery/admin/banners/' + id + '?location_id=' + encodeURIComponent(locId), { locationId: locId })
        .then(function () {
          Portal.toast('Banner deleted.', 'success');
          loadAll();
        })
        .catch(function (err) { Portal.toast(err.message || 'Delete failed.', 'error'); });
    }
  });

  window.addEventListener('portal:location-change', loadAll);
  loadAll();
})();
