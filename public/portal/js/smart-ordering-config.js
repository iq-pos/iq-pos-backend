/**
 * Smart Ordering Headline Text & Color Configuration · Admin Panel
 */
(function () {
  'use strict';

  var user = Portal.initPage('smart-ordering-config');
  if (!user) return;

  var toast = Portal.toast;

  // DOM Elements - Inputs & Pickers
  var configForm = document.getElementById('config-form');
  var heading1Input = document.getElementById('heading-1-input');
  var color1Picker = document.getElementById('color-1-picker');
  var color1Hex = document.getElementById('color-1-hex');

  var heading2Input = document.getElementById('heading-2-input');
  var color2Picker = document.getElementById('color-2-picker');
  var color2Hex = document.getElementById('color-2-hex');

  // DOM Elements - Live Preview
  var previewLine1 = document.getElementById('preview-line-1');
  var previewLine2 = document.getElementById('preview-line-2');

  // DOM Elements - Product Layout Selection
  var layout1Radio = document.getElementById('layout-1-radio');
  var layout2Radio = document.getElementById('layout-2-radio');
  var layout1Card = document.getElementById('layout-1-card');
  var layout2Card = document.getElementById('layout-2-card');
  var previewLayoutBadge = document.getElementById('preview-layout-badge');
  var previewLayout1Mock = document.getElementById('preview-layout-1-mock');
  var previewLayout2Mock = document.getElementById('preview-layout-2-mock');

  function updateLayoutUI(selectedLayout) {
    var isLayout2 = selectedLayout === 'layout_2';
    if (layout1Radio) layout1Radio.checked = !isLayout2;
    if (layout2Radio) layout2Radio.checked = isLayout2;

    if (layout1Card && layout2Card) {
      if (isLayout2) {
        layout1Card.style.borderColor = '#cbd5e1';
        layout1Card.style.background = '#ffffff';
        layout2Card.style.borderColor = '#16a34a';
        layout2Card.style.background = '#f0fdf4';
      } else {
        layout1Card.style.borderColor = '#16a34a';
        layout1Card.style.background = '#f0fdf4';
        layout2Card.style.borderColor = '#cbd5e1';
        layout2Card.style.background = '#ffffff';
      }
    }

    if (previewLayoutBadge) {
      previewLayoutBadge.textContent = isLayout2 ? 'Layout 2: 2-Grid' : 'Layout 1: List';
    }
    if (previewLayout1Mock && previewLayout2Mock) {
      if (isLayout2) {
        previewLayout1Mock.style.display = 'none';
        previewLayout2Mock.style.display = 'grid';
      } else {
        previewLayout1Mock.style.display = 'flex';
        previewLayout2Mock.style.display = 'none';
      }
    }
  }

  if (layout1Radio && layout2Radio) {
    layout1Radio.addEventListener('change', function () {
      if (layout1Radio.checked) updateLayoutUI('layout_1');
    });
    layout2Radio.addEventListener('change', function () {
      if (layout2Radio.checked) updateLayoutUI('layout_2');
    });
  }

  // DOM Elements - QR Order Type Selection (0 = Dynamic QR Default, 1 = Static QR)
  var orderTypeDynamicRadio = document.getElementById('order-type-dynamic-radio');
  var orderTypeStaticRadio = document.getElementById('order-type-static-radio');
  var orderTypeDynamicCard = document.getElementById('order-type-dynamic-card');
  var orderTypeStaticCard = document.getElementById('order-type-static-card');
  var qrOrderTypeBadge = document.getElementById('qr-order-type-badge');
  var guestLoginToggleInput = document.getElementById('guest-login-toggle-input');
  var guestLoginStatusBadge = document.getElementById('guest-login-status-badge');

  function updateGuestLoginUI(enabled) {
    var isEnabled = enabled !== false && enabled !== 'false' && enabled !== 0 && enabled !== '0';
    if (guestLoginToggleInput) guestLoginToggleInput.checked = isEnabled;
    if (guestLoginStatusBadge) {
      guestLoginStatusBadge.textContent = isEnabled ? 'Enabled' : 'Disabled';
      guestLoginStatusBadge.style.background = isEnabled ? '#dcfce7' : '#f1f5f9';
      guestLoginStatusBadge.style.color = isEnabled ? '#166534' : '#475569';
    }
  }

  if (guestLoginToggleInput) {
    guestLoginToggleInput.addEventListener('change', function () {
      var nextVal = Boolean(guestLoginToggleInput.checked);
      updateGuestLoginUI(nextVal);
      var bizQuery = user.business_id ? '?business_id=' + encodeURIComponent(user.business_id) : '';
      Portal.Api.post('/api/smart-order/config' + bizQuery, {
        business_id: user.business_id,
        guest_login_enabled: nextVal,
      })
        .then(function (res) {
          toast('Guest Login ' + (nextVal ? 'enabled' : 'disabled') + ' for this business.', 'success');
          if (res && res.config) applyConfigValues(res.config);
        })
        .catch(function (err) {
          updateGuestLoginUI(!nextVal);
          toast(err.message || 'Failed to update Guest Login setting.', 'error');
        });
    });
  }

  function normalizeQrOrderType(val) {
    if (val === 1 || val === '1' || val === true || String(val).trim().toLowerCase() === 'static') {
      return 1;
    }
    return 0;
  }

  function updateQrOrderTypeUI(orderType) {
    var isStatic = normalizeQrOrderType(orderType) === 1;
    if (orderTypeDynamicRadio) orderTypeDynamicRadio.checked = !isStatic;
    if (orderTypeStaticRadio) orderTypeStaticRadio.checked = isStatic;

    if (orderTypeDynamicCard && orderTypeStaticCard) {
      if (isStatic) {
        orderTypeDynamicCard.style.borderColor = '#cbd5e1';
        orderTypeDynamicCard.style.background = '#ffffff';
        orderTypeStaticCard.style.borderColor = '#16a34a';
        orderTypeStaticCard.style.background = '#f0fdf4';
      } else {
        orderTypeDynamicCard.style.borderColor = '#16a34a';
        orderTypeDynamicCard.style.background = '#f0fdf4';
        orderTypeStaticCard.style.borderColor = '#cbd5e1';
        orderTypeStaticCard.style.background = '#ffffff';
      }
    }

    if (qrOrderTypeBadge) {
      qrOrderTypeBadge.textContent = isStatic ? 'Static QR (1)' : 'Dynamic QR (0 · Default)';
    }
  }

  if (orderTypeDynamicRadio && orderTypeStaticRadio) {
    orderTypeDynamicRadio.addEventListener('change', function () {
      if (orderTypeDynamicRadio.checked) updateQrOrderTypeUI(0);
    });
    orderTypeStaticRadio.addEventListener('change', function () {
      if (orderTypeStaticRadio.checked) updateQrOrderTypeUI(1);
    });
  }

  // DOM Elements - Actions
  var saveConfigBtn = document.getElementById('save-config-btn');
  var resetDefaultsBtn = document.getElementById('reset-defaults-btn');
  var swatchChips = document.querySelectorAll('.swatch-chip');

  // DOM Elements - Recommended Products
  var recToggleInput = document.getElementById('rec-toggle-input');
  var recStatusBadge = document.getElementById('rec-status-badge');
  var recDisabledBanner = document.getElementById('rec-disabled-banner');
  var recEnabledContainer = document.getElementById('rec-enabled-container');
  var recProductsList = document.getElementById('rec-products-list');
  var saveRecConfigBtn = document.getElementById('save-rec-config-btn');

  var cachedRecProducts = [];

  function updateRecUI(isEnabled) {
    if (recToggleInput) {
      recToggleInput.checked = isEnabled;
    }

    if (recStatusBadge) {
      if (isEnabled) {
        recStatusBadge.textContent = 'Active (Live in Cart)';
        recStatusBadge.style.background = '#dcfce7';
        recStatusBadge.style.color = '#166534';
        recStatusBadge.style.border = '1px solid #a7f3d0';
      } else {
        recStatusBadge.textContent = 'Disabled (Default)';
        recStatusBadge.style.background = '#f1f5f9';
        recStatusBadge.style.color = '#475569';
        recStatusBadge.style.border = '1px solid #cbd5e1';
      }
    }

    if (isEnabled) {
      if (recDisabledBanner) recDisabledBanner.style.display = 'none';
      if (recEnabledContainer) recEnabledContainer.style.display = 'block';
      renderRecProducts(cachedRecProducts);
    } else {
      if (recDisabledBanner) recDisabledBanner.style.display = 'block';
      if (recEnabledContainer) recEnabledContainer.style.display = 'none';
    }
  }

  function renderRecProducts(products) {
    if (!recProductsList) return;

    if (!Array.isArray(products) || products.length === 0) {
      recProductsList.innerHTML =
        '<div style="padding: 28px; text-align: center; color: #64748b;">' +
        '<div style="font-size: 32px; margin-bottom: 8px;">📦</div>' +
        '<div style="font-weight: 800; font-size: 14px; color: #1e293b;">No sales recorded in the last 3 days.</div>' +
        '<div style="font-size: 12.5px; color: #64748b; margin-top: 4px;">Top-selling products will appear here automatically as customer orders are placed.</div>' +
        '</div>';
      return;
    }

    var html =
      '<table style="width: 100%; border-collapse: collapse; font-size: 13px; text-align: left;">' +
      '<thead>' +
      '<tr style="background: #f8fafc; border-bottom: 1.5px solid #e2e8f0; color: #475569; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px;">' +
      '<th style="padding: 12px 16px; width: 60px;">Rank</th>' +
      '<th style="padding: 12px 16px;">Product</th>' +
      '<th style="padding: 12px 16px;">Category</th>' +
      '<th style="padding: 12px 16px;">Price</th>' +
      '<th style="padding: 12px 16px; text-align: right;">Quantity Sold (3 Days)</th>' +
      '</tr>' +
      '</thead>' +
      '<tbody>';

    for (var i = 0; i < products.length; i++) {
      var p = products[i];
      var rank = i + 1;
      var rankBadge =
        rank === 1 ? '🥇 #1' :
          rank === 2 ? '🥈 #2' :
            rank === 3 ? '🥉 #3' : '#' + rank;

      var imgHtml = p.image_url
        ? '<img src="' + p.image_url + '" alt="' + (p.name || '') + '" style="width: 36px; height: 36px; border-radius: 8px; object-fit: cover; background: #f1f5f9; border: 1px solid #e2e8f0; flex-shrink: 0;" onerror="this.style.display=\'none\'" />'
        : '<div style="width: 36px; height: 36px; border-radius: 8px; background: #f1f5f9; display: flex; align-items: center; justify-content: center; font-size: 18px; border: 1px solid #e2e8f0; flex-shrink: 0;">🍽️</div>';

      html +=
        '<tr style="border-bottom: 1px solid #f1f5f9; transition: background 0.15s;">' +
        '<td style="padding: 12px 16px; font-weight: 800; color: #0f172a;">' + rankBadge + '</td>' +
        '<td style="padding: 12px 16px;">' +
        '<div style="display: flex; align-items: center; gap: 12px;">' +
        imgHtml +
        '<div>' +
        '<div style="font-weight: 700; color: #0f172a; font-size: 13.5px;">' + (p.name || 'Unnamed') + '</div>' +
        (p.product_type && p.product_type !== 'normal' ? '<span style="font-size: 10.5px; font-weight: 700; color: #0284c7; background: #e0f2fe; padding: 2px 6px; border-radius: 4px; text-transform: uppercase;">' + p.product_type + '</span>' : '') +
        '</div>' +
        '</div>' +
        '</td>' +
        '<td style="padding: 12px 16px; color: #475569; font-weight: 600;">' + (p.category_name || '—') + '</td>' +
        '<td style="padding: 12px 16px; font-weight: 800; color: #059669;">₹' + (parseFloat(p.price) || 0).toFixed(2) + '</td>' +
        '<td style="padding: 12px 16px; text-align: right;">' +
        '<span style="font-weight: 800; color: #0f172a; background: #f1f5f9; padding: 4px 10px; border-radius: 8px; font-size: 12.5px;">' +
        (p.total_sold_qty || 0) + ' sold' +
        '</span>' +
        '</td>' +
        '</tr>';
    }

    html += '</tbody></table>';
    recProductsList.innerHTML = html;
  }

  if (recToggleInput) {
    recToggleInput.addEventListener('change', function () {
      updateRecUI(recToggleInput.checked);
    });
  }

  if (saveRecConfigBtn) {
    saveRecConfigBtn.addEventListener('click', function () {
      var isEnabled = recToggleInput ? recToggleInput.checked : false;
      var originalText = saveRecConfigBtn.innerHTML;
      saveRecConfigBtn.disabled = true;
      saveRecConfigBtn.innerHTML = '<span>⏳</span> Saving…';

      Portal.Api.post('/api/smart-order/recommended-config', {
        enabled: isEnabled,
      })
        .then(function (res) {
          toast(res.message || 'Recommended Products setting saved successfully.', 'success');
          if (res) {
            cachedRecProducts = res.products || [];
            updateRecUI(Boolean(res.enabled));
          }
        })
        .catch(function (err) {
          toast(err.message || 'Failed to save Recommended Products setting.', 'error');
        })
        .finally(function () {
          saveRecConfigBtn.disabled = false;
          saveRecConfigBtn.innerHTML = originalText;
        });
    });
  }

  /**
   * Updates the live customer mobile header preview in real time
   */
  function updateLivePreview() {
    var text1 = heading1Input.value.trim() || 'Good Food,';
    var text2 = heading2Input.value.trim() || 'Great Mood';
    var col1 = color1Hex.value.trim() || '#111827';
    var col2 = color2Hex.value.trim() || '#16a34a';

    if (previewLine1) {
      previewLine1.textContent = text1;
      previewLine1.style.color = col1;
    }

    if (previewLine2) {
      previewLine2.textContent = text2;
      previewLine2.style.color = col2;
    }
  }

  // ── Color Swatch & Hex Synchronization ────────────────────
  function isValidHex(hex) {
    return /^#([A-Fa-f0-9]{3}|[A-Fa-f0-9]{6})$/.test(hex);
  }

  // Heading 1 Color Sync
  color1Picker.addEventListener('input', function () {
    color1Hex.value = color1Picker.value.toUpperCase();
    updateLivePreview();
  });

  color1Hex.addEventListener('input', function () {
    var val = color1Hex.value.trim();
    if (val && val.charAt(0) !== '#') {
      val = '#' + val;
      color1Hex.value = val;
    }
    if (isValidHex(val)) {
      color1Picker.value = val;
      updateLivePreview();
    }
  });

  // Heading 2 Color Sync
  color2Picker.addEventListener('input', function () {
    color2Hex.value = color2Picker.value.toUpperCase();
    updateLivePreview();
  });

  color2Hex.addEventListener('input', function () {
    var val = color2Hex.value.trim();
    if (val && val.charAt(0) !== '#') {
      val = '#' + val;
      color2Hex.value = val;
    }
    if (isValidHex(val)) {
      color2Picker.value = val;
      updateLivePreview();
    }
  });

  // Text Inputs Sync
  heading1Input.addEventListener('input', updateLivePreview);
  heading2Input.addEventListener('input', updateLivePreview);

  // Quick Swatch Palette Click
  for (var i = 0; i < swatchChips.length; i++) {
    swatchChips[i].addEventListener('click', function (e) {
      var target = e.currentTarget.getAttribute('data-target');
      var color = e.currentTarget.getAttribute('data-color');
      if (target === '1') {
        color1Picker.value = color;
        color1Hex.value = color.toUpperCase();
      } else if (target === '2') {
        color2Picker.value = color;
        color2Hex.value = color.toUpperCase();
      }
      updateLivePreview();
    });
  }

  // ── Reset to Defaults ─────────────────────────────────────
  resetDefaultsBtn.addEventListener('click', function () {
    heading1Input.value = 'Good Food,';
    color1Picker.value = '#111827';
    color1Hex.value = '#111827';

    heading2Input.value = 'Great Mood';
    color2Picker.value = '#16a34a';
    color2Hex.value = '#16a34a';

    updateLayoutUI('layout_1');
    updateQrOrderTypeUI(0);
    updateGuestLoginUI(true);
    updateLivePreview();
    toast('Reset to default values. Click "Save Configuration" to persist.');
  });

  // ── Form Save Handler ─────────────────────────────────────
  configForm.addEventListener('submit', function (e) {
    e.preventDefault();

    var heading1 = heading1Input.value.trim() || 'Good Food,';
    var color1 = color1Hex.value.trim() || '#111827';
    var heading2 = heading2Input.value.trim() || 'Great Mood';
    var color2 = color2Hex.value.trim() || '#16a34a';
      var productLayout = layout2Radio && layout2Radio.checked ? 'layout_2' : 'layout_1';
      var orderType = (orderTypeStaticRadio && orderTypeStaticRadio.checked) ? 1 : 0;
      var guestLoginEnabled = guestLoginToggleInput ? Boolean(guestLoginToggleInput.checked) : true;

    if (!isValidHex(color1)) {
      toast('Please enter a valid hex color code for Heading 1 (e.g. #111827)', 'error');
      color1Hex.focus();
      return;
    }

    if (!isValidHex(color2)) {
      toast('Please enter a valid hex color code for Heading 2 (e.g. #16a34a)', 'error');
      color2Hex.focus();
      return;
    }

    var originalBtnText = saveConfigBtn.innerHTML;
    saveConfigBtn.disabled = true;
    saveConfigBtn.innerHTML = '<span>⏳</span> Saving…';

      var bizQuery = user.business_id ? '?business_id=' + encodeURIComponent(user.business_id) : '';
      Portal.Api.post('/api/smart-order/config' + bizQuery, {
        business_id: user.business_id,
        heading_1: heading1,
        color_1: color1,
        heading_2: heading2,
        color_2: color2,
        product_layout: productLayout,
        order_type: orderType,
        guest_login_enabled: guestLoginEnabled,
      })
        .then(function (res) {
          toast(res.message || 'Smart Ordering configuration saved successfully.', 'success');
          if (res.config) {
            applyConfigValues(res.config);
          }
        })
        .catch(function (err) {
          toast(err.message || 'Failed to save configuration. Please try again.', 'error');
        })
        .finally(function () {
          saveConfigBtn.disabled = false;
          saveConfigBtn.innerHTML = originalBtnText;
        });
    });

    // ── Fetch Initial Configuration ───────────────────────────
    function applyConfigValues(cfg) {
      if (!cfg) return;

      if (cfg.heading_1 !== undefined) {
        heading1Input.value = cfg.heading_1;
      }
      if (cfg.color_1) {
        color1Picker.value = cfg.color_1;
        color1Hex.value = cfg.color_1.toUpperCase();
      }

      if (cfg.heading_2 !== undefined) {
        heading2Input.value = cfg.heading_2;
      }
      if (cfg.color_2) {
        color2Picker.value = cfg.color_2;
        color2Hex.value = cfg.color_2.toUpperCase();
      }

      if (cfg.product_layout) {
        updateLayoutUI(cfg.product_layout);
      } else {
        updateLayoutUI('layout_1');
      }

      var rawOrderType = cfg.order_type !== undefined ? cfg.order_type : cfg.qr_order_type;
      updateQrOrderTypeUI(normalizeQrOrderType(rawOrderType));
      updateGuestLoginUI(cfg.guest_login_enabled !== false);

      updateLivePreview();
    }

    function loadConfig() {
      var bizQuery = user.business_id ? '?business_id=' + encodeURIComponent(user.business_id) : '';
      // 1. Load Headline, Colors, Product Grid Layout & QR Order Type
      Portal.Api.get('/api/smart-order/config' + bizQuery)
        .then(function (res) {
          if (res && res.config) {
            applyConfigValues(res.config);
          }
        })
        .catch(function (err) {
          toast('Failed to load headline configuration: ' + (err.message || 'Network error'), 'error');
        });

      // 2. Load Dedicated Recommended Products Configuration & Top 5 Preview
      Portal.Api.get('/api/smart-order/recommended-config' + bizQuery)
        .then(function (res) {
          if (res) {
            cachedRecProducts = res.products || [];
            updateRecUI(Boolean(res.enabled));
          } else {
            updateRecUI(false);
          }
        })
        .catch(function (err) {
          console.warn('Failed to load recommended products configuration:', err);
          updateRecUI(false);
        });
    }

    // Initialize
    loadConfig();

    window.addEventListener('portal:location-change', function () {
      loadConfig();
    });
  })();
