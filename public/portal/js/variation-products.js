(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;
  var VB = Portal.VariationBuilder;

  if (!Portal.initPage('variation-products')) return;

  var attachPane = document.getElementById('vp-attach-pane');
  var createPane = document.getElementById('vp-create-pane');
  var attachBtn = document.getElementById('mode-attach-btn');
  var createBtn = document.getElementById('mode-create-btn');

  var searchInput = document.getElementById('vp-search-input');
  var resultsEl = document.getElementById('vp-search-results');
  var selectedCard = document.getElementById('vp-selected-card');
  var attachAlert = document.getElementById('vp-attach-alert');
  var createAlert = document.getElementById('vp-create-alert');

  var selectedProduct = null;
  var attachBuilder = null;
  var attachState = VB.stateFromApi(null);

  var createState = VB.stateFromApi({ has_variations: true });
  createState.has_variations = true;
  var createBuilder = null;
  var createLocPicker = null;
  var createInitialized = false;

  function showErr(el, msg) {
    el.innerHTML = escapeHtml(msg);
    el.className = 'alert alert-error show';
  }

  function clearErr(el) {
    el.innerHTML = '';
    el.className = 'alert alert-error';
  }

  function setMode(mode) {
    var isCreate = mode === 'create';
    attachPane.style.display = isCreate ? 'none' : '';
    createPane.style.display = isCreate ? '' : 'none';
    attachBtn.className = isCreate ? 'btn btn-secondary' : 'btn btn-primary';
    createBtn.className = isCreate ? 'btn btn-primary' : 'btn btn-secondary';
    if (isCreate) initCreateMode();
  }

  attachBtn.addEventListener('click', function () { setMode('attach'); });
  createBtn.addEventListener('click', function () { setMode('create'); });

  function renderProductSearchList(list) {
    if (list.length === 0) {
      resultsEl.innerHTML =
        '<div style="padding:18px;text-align:center;color:#64748b;font-size:13px;">' +
        'No matching non-combo products found in the selected branch.' +
        '</div>';
      return;
    }

    resultsEl.innerHTML = '<div class="var-prod-search-list">' + list.map(function (p) {
      var isSel = selectedProduct && Number(selectedProduct.id) === Number(p.id);
      var vCount = Array.isArray(p.variations) ? p.variations.length : 0;
      return (
        '<div class="var-prod-card' + (isSel ? ' selected' : '') + '">' +
          '<div>' +
            '<div class="cell-strong">' + escapeHtml(p.name) + '</div>' +
            '<div class="cell-sub">Base Price: ₹' + Number(p.price || 0).toFixed(2) +
              (p.sku ? ' • SKU: ' + escapeHtml(p.sku) : '') + '</div>' +
            (vCount > 0
              ? '<div style="margin-top:6px;"><span class="badge var-badge-purple">' + vCount + ' variations</span></div>'
              : '<div style="margin-top:6px;"><span class="badge badge-staff">Standard product</span></div>') +
          '</div>' +
          '<button type="button" class="btn ' + (isSel ? 'btn-primary' : 'btn-secondary') + ' btn-small" data-vp-pick="' + p.id + '">' +
            (isSel ? '✓ Selected' : (vCount > 0 ? 'Edit Variations' : '+ Add Variations')) +
          '</button>' +
        '</div>'
      );
    }).join('') + '</div>';
  }

  function searchProducts(query) {
    resultsEl.innerHTML = '<div style="padding:14px;color:#64748b;font-size:13px;">Searching products…</div>';
    var url = '/api/products?page=1&limit=20&product_type_not=combo' +
      (query ? '&search=' + encodeURIComponent(query) : '');
    Api.get(url)
      .then(function (res) {
        var list = (res && Array.isArray(res.products)) ? res.products : [];
        renderProductSearchList(list);
      })
      .catch(function (err) {
        resultsEl.innerHTML = '<div class="alert alert-error show" style="margin-top:10px;">' +
          escapeHtml((err && err.message) || 'Could not load products.') + '</div>';
      });
  }

  function loadSelectedProduct(productId, shouldScroll) {
    clearErr(attachAlert);
    return Api.get('/api/products/' + productId)
      .then(function (res) {
        selectedProduct = (res && res.product) || null;
        if (!selectedProduct) return;
        selectedCard.style.display = '';
        document.getElementById('vp-selected-title').textContent = selectedProduct.name;
        document.getElementById('vp-selected-meta').textContent =
          'Base Price: ₹' + Number(selectedProduct.price || 0).toFixed(2) +
          (selectedProduct.sku ? ' • Base SKU: ' + selectedProduct.sku : '');
        var curLoc = Portal.Location && Portal.Location.getSelected && Portal.Location.getSelected();
        var locIdNum = (curLoc && curLoc !== 'all' && /^\d+$/.test(curLoc)) ? Number(curLoc) : null;
        attachState = VB.stateFromApi(selectedProduct, locIdNum);
        attachState.has_variations = true;
        attachBuilder = VB.mount(document.getElementById('vp-attach-builder-host'), {
          productId: selectedProduct.id,
          state: attachState,
          showToggle: false,
          getDefaults: function () {
            return {
              price: selectedProduct.price || 0,
              track_stock: Boolean(selectedProduct.track_stock),
              stock: selectedProduct.stock || 0,
            };
          },
          onChange: function (s) { attachState = s; },
        });
        if (shouldScroll) {
          try {
            selectedCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
          } catch (_) {}
        }
        searchProducts(searchInput.value.trim());
      })
      .catch(function (err) {
        toast((err && err.message) || 'Could not load product details.', 'error');
      });
  }

  resultsEl.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-vp-pick]');
    if (!btn) return;
    var productId = parseInt(btn.getAttribute('data-vp-pick'), 10);
    if (!productId) return;
    loadSelectedProduct(productId, true);
  });

  document.getElementById('vp-save-existing-btn').addEventListener('click', function () {
    if (!selectedProduct) return;
    clearErr(attachAlert);
    var errs = VB.validate(attachState);
    if (errs.length > 0) {
      showErr(attachAlert, errs.join(' '));
      return;
    }
    var payload = VB.toPayload(attachState);
    var btn = document.getElementById('vp-save-existing-btn');
    btn.disabled = true;
    btn.textContent = 'Saving…';

    var prodLocIds = Array.isArray(selectedProduct.location_ids) && selectedProduct.location_ids.length
      ? selectedProduct.location_ids
      : (Array.isArray(selectedProduct.locations)
          ? selectedProduct.locations.map(function (l) { return l.id; }).filter(Boolean)
          : []);

    Api.put('/api/variations/products/' + selectedProduct.id, {
      location_ids: prodLocIds,
      attributes: payload.variation_attributes,
      variations: payload.variations,
    })
      .then(function () {
        toast('Product variations saved.');
        return loadSelectedProduct(selectedProduct.id, false);
      })
      .catch(function (err) {
        showErr(attachAlert, (err && err.message) || 'Failed to save variations.');
      })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = 'Save Variations';
      });
  });

  function loadCreateCategories() {
    Api.get('/api/categories?status=Active').then(function (res) {
      var cats = (res && Array.isArray(res.categories)) ? res.categories : [];
      var sel = document.getElementById('vp-new-category');
      var cur = sel.value;
      sel.innerHTML = '<option value="">No category</option>' + cats.map(function (c) {
        return '<option value="' + c.id + '">' + escapeHtml(c.name) + '</option>';
      }).join('');
      if (cur) sel.value = cur;
    }).catch(function () {});
  }

  function initCreateMode() {
    if (createInitialized) {
      loadCreateCategories();
      if (createLocPicker) createLocPicker.refresh();
      return;
    }
    createInitialized = true;
    loadCreateCategories();

    createLocPicker = Portal.LocationPicker.mount('vp-create-loc-picker', {
      mode: 'multi',
      label: 'Visible in Locations *',
    });

    createBuilder = VB.mount(document.getElementById('vp-create-builder-host'), {
      state: createState,
      showToggle: false,
      getDefaults: function () {
        return {
          price: document.getElementById('vp-new-price').value || 0,
          track_stock: false,
          stock: 0,
        };
      },
      onChange: function (s) { createState = s; },
    });
  }

  document.getElementById('vp-create-reset-btn').addEventListener('click', function () {
    clearErr(createAlert);
    document.getElementById('vp-create-form').reset();
    createState = VB.stateFromApi({ has_variations: true });
    createState.has_variations = true;
    if (createBuilder) createBuilder.setState(createState);
  });

  document.getElementById('vp-create-form').addEventListener('submit', function (e) {
    e.preventDefault();
    clearErr(createAlert);
    var name = document.getElementById('vp-new-name').value.trim();
    var price = parseFloat(document.getElementById('vp-new-price').value);
    var sku = document.getElementById('vp-new-sku').value.trim() || null;
    var catId = document.getElementById('vp-new-category').value;

    if (!name) return showErr(createAlert, 'Product name is required.');
    if (isNaN(price) || price < 0) return showErr(createAlert, 'Valid non-negative price is required.');
    var locErr = createLocPicker ? createLocPicker.validate() : 'Select at least one location.';
    if (locErr) return showErr(createAlert, locErr);

    var errs = VB.validate(createState);
    if (errs.length > 0) return showErr(createAlert, errs.join(' '));

    var varPayload = VB.toPayload(createState);
    var btn = document.getElementById('vp-create-submit-btn');
    btn.disabled = true;
    btn.textContent = 'Creating…';

    Api.post('/api/products', {
      name: name,
      category_id: catId ? parseInt(catId, 10) : null,
      price: price,
      sku: sku,
      product_type: 'normal',
      track_stock: false,
      stock: 0,
      status: 'Active',
      stock_status: 'InStock',
      location_ids: createLocPicker.getSelectedIds(),
      has_variations: true,
      variation_attributes: varPayload.variation_attributes,
      variations: varPayload.variations,
    })
      .then(function (created) {
        toast('Variation product created.');
        document.getElementById('vp-create-form').reset();
        createState = VB.stateFromApi({ has_variations: true });
        createState.has_variations = true;
        if (createBuilder) createBuilder.setState(createState);
        setMode('attach');
        if (created && created.product && created.product.id) {
          loadSelectedProduct(created.product.id, false);
        } else {
          searchProducts('');
        }
      })
      .catch(function (err) {
        showErr(createAlert, (err && err.message) || 'Failed to create variation product.');
      })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = 'Create Variation Product';
      });
  });

  var timer = null;
  searchInput.addEventListener('input', function () {
    clearTimeout(timer);
    timer = setTimeout(function () { searchProducts(searchInput.value.trim()); }, 250);
  });

  window.addEventListener('portal:location-change', function () {
    if (createInitialized) {
      loadCreateCategories();
      if (createLocPicker) createLocPicker.refresh();
    }
    if (selectedProduct && selectedProduct.id) {
      loadSelectedProduct(selectedProduct.id, false);
    } else {
      searchProducts(searchInput.value.trim());
    }
  });

  try {
    var sp = new URLSearchParams(window.location.search);
    var prePid = parseInt(sp.get('product_id'), 10);
    if (prePid > 0) {
      loadSelectedProduct(prePid, false);
      return;
    }
  } catch (_) {}

  searchProducts('');
})();
