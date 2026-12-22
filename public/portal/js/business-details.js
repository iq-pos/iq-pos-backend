/**
 * Business Details & Module Configuration Controller
 * Customer Admin Panel
 */

(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var formatDate = Portal.formatDate;
  var toast = Portal.toast;

  var user = Portal.initPage('business-details');
  if (!user) return;

  var MODULE_DEFINITIONS = [
    {
      key: 'module_dine_in',
      name: 'Dine-In',
      desc: 'Table layout, floor plan editor, table reservations, and dine-in kitchen ticket routing.',
      locked: false,
    },
    {
      key: 'module_quick_sale',
      name: 'Quick Sale',
      desc: 'Express counter sales, instant bill settlement, and rapid-checkout workflow.',
      locked: true,
    },
    {
      key: 'module_analytics_dashboard',
      name: 'Analytics Dashboard',
      desc: 'Real-time sales tracking, revenue charts, bestsellers, and peak-hour performance metrics.',
      locked: false,
    },
    {
      key: 'module_printers',
      name: 'Printers',
      desc: 'Hardware printer discovery, receipt printers, and kitchen KOT printer configuration.',
      locked: false,
    },
    {
      key: 'module_barcode',
      name: 'Barcode Scanner',
      desc: 'Barcode scanning for quick item search, stock scanning, and order ticket lookup.',
      locked: false,
    },
    {
      key: 'module_email_configuration',
      name: 'Email Configuration',
      desc: 'Automated digital receipt dispatch and analytical report email delivery.',
      locked: false,
    },
    {
      key: 'module_stock_management',
      name: 'Stock Management',
      desc: 'Inventory level tracking, ingredient management, and low-stock threshold notifications.',
      locked: false,
    },
    {
      key: 'module_smart_ordering',
      name: 'Smart Ordering',
      desc: 'Table QR code ordering, customer self-service menu, and real-time smart order dispatching.',
      locked: false,
    },
    {
      key: 'module_sales_commission',
      name: 'Sales Commission',
      desc: 'Staff sales commission dashboard, rule groups, and automated order commission tracking.',
      locked: false,
    },
    {
      key: 'module_product_tax',
      name: 'Product-Based Tax',
      desc: 'Per-product tax rules alongside Global Tax Group or Overall Tax.',
      locked: false,
    },
    {
      key: 'module_location_map',
      name: 'Location & Maps',
      desc: 'Google Maps pins, POS delivery route & ETA view, customer Add Location, and Delivery Partner navigation.',
      locked: false,
    },
  ];

  var currentData = null;

  var tbody = document.getElementById('module-tbody');
  var saveBtn = document.getElementById('save-modules-btn');

  function renderBusinessProfile(biz) {
    if (!biz) return;
    document.getElementById('biz-id').textContent = biz.business_id || '—';
    document.getElementById('biz-name').textContent = biz.company_name || 'My Restaurant';
    document.getElementById('biz-owner').textContent = biz.username || '—';
    document.getElementById('biz-email').textContent = biz.email || '—';
    document.getElementById('biz-phone').textContent = biz.phone || '—';
    document.getElementById('biz-industry').textContent = biz.industry || 'Restaurant';

    var statusEl = document.getElementById('biz-status');
    if (statusEl) {
      var isAct = String(biz.status || 'Active').toLowerCase() === 'active';
      statusEl.textContent = isAct ? 'Active' : 'Inactive';
      statusEl.className = 'badge-status ' + (isAct ? 'active' : 'inactive');
    }

    document.getElementById('biz-created').textContent = formatDate(biz.created_at);

    var expEl = document.getElementById('biz-expiration');
    if (expEl) {
      var expDate = biz.expiration_date || (currentData && currentData.expiration_date);
      expEl.textContent = expDate || 'No Expiry Set';
    }
  }

  function renderModuleTable(superPermissions, customerSelections) {
    if (!tbody) return;

    var rowsHtml = MODULE_DEFINITIONS.map(function (mod) {
      var superPermitted = mod.locked ? true : Boolean(superPermissions[mod.key]);
      var isCustomerActive = mod.locked ? true : (superPermitted && Boolean(customerSelections[mod.key]));

      var superPermBadge = '';
      if (mod.locked) {
        superPermBadge = '<span class="badge-status locked">Always Permitted</span>';
      } else if (superPermitted) {
        superPermBadge = '<span class="badge-status active">Permitted</span>';
      } else {
        superPermBadge = '<span class="badge-status disabled">Disabled by Super Admin</span>';
      }

      var statusBadge = '';
      if (mod.locked) {
        statusBadge = '<span class="badge-status active">Always Active</span>';
      } else if (!superPermitted) {
        statusBadge = '<span class="badge-status inactive">Unavailable</span>';
      } else if (isCustomerActive) {
        statusBadge = '<span class="badge-status active" id="badge-' + mod.key + '">Active</span>';
      } else {
        statusBadge = '<span class="badge-status inactive" id="badge-' + mod.key + '">Inactive</span>';
      }

      var switchAttr = '';
      if (mod.locked) {
        switchAttr = 'checked disabled title="Quick Sale is always enabled."';
      } else if (!superPermitted) {
        switchAttr = 'disabled title="This module has been disabled by the Super Admin."';
      } else if (isCustomerActive) {
        switchAttr = 'checked';
      }

      var subHint = '';
      if (!superPermitted && !mod.locked) {
        subHint = '<div style="font-size: 11px; color: var(--red); margin-top: 4px;">Contact Super Admin to enable</div>';
      }

      return (
        '<tr>' +
          '<td>' +
            '<div class="module-name-cell">' +
              '<span class="module-title">' +
                escapeHtml(mod.name) +
                (mod.locked ? ' <span class="badge-status locked" style="font-size: 10px; padding: 2px 6px;">Core</span>' : '') +
              '</span>' +
              '<span class="module-desc">' + escapeHtml(mod.desc) + '</span>' +
            '</div>' +
          '</td>' +
          '<td>' + superPermBadge + '</td>' +
          '<td>' + statusBadge + '</td>' +
          '<td style="text-align: right;">' +
            '<div class="module-switch-wrapper" style="justify-content: flex-end;">' +
              '<label class="toggle-switch">' +
                '<input type="checkbox" id="chk-' + mod.key + '" data-module="' + mod.key + '" ' + switchAttr + ' />' +
                '<span class="slider"></span>' +
              '</label>' +
            '</div>' +
            subHint +
          '</td>' +
        '</tr>'
      );
    }).join('');

    tbody.innerHTML = rowsHtml;

    // Attach change listeners to update dynamic status badges
    MODULE_DEFINITIONS.forEach(function (mod) {
      if (mod.locked) return;
      var chk = document.getElementById('chk-' + mod.key);
      var badge = document.getElementById('badge-' + mod.key);
      if (chk && badge) {
        chk.addEventListener('change', function () {
          if (chk.checked) {
            badge.textContent = 'Active';
            badge.className = 'badge-status active';
          } else {
            badge.textContent = 'Inactive';
            badge.className = 'badge-status inactive';
          }
        });
      }
    });
  }

  function loadDetails() {
    tbody.innerHTML =
      '<tr><td colspan="4" style="text-align: center; padding: 36px; color: var(--text-med);">' +
      'Loading module configuration…</td></tr>';

    Api.get('/api/account/modules')
      .then(function (res) {
        currentData = res;
        renderBusinessProfile(res.business);
        renderModuleTable(res.super_admin_permissions || {}, res.customer_selections || {});
      })
      .catch(function (err) {
        console.error('Failed to load business modules:', err);
        tbody.innerHTML =
          '<tr><td colspan="4" style="text-align: center; padding: 36px; color: var(--red);">' +
          escapeHtml(err.message || 'Failed to load business details.') + '</td></tr>';
        toast(err.message || 'Failed to load business details.', 'error');
      });
  }

  function saveModules() {
    if (!currentData || !saveBtn) return;

    var payload = {};
    MODULE_DEFINITIONS.forEach(function (mod) {
      if (mod.locked) {
        payload[mod.key] = true;
      } else {
        var chk = document.getElementById('chk-' + mod.key);
        var superPermitted = Boolean(currentData.super_admin_permissions && currentData.super_admin_permissions[mod.key]);
        // Customer Admin can only enable if Super Admin permitted
        payload[mod.key] = superPermitted && chk && chk.checked ? true : false;
      }
    });

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    Api.put('/api/account/modules', payload)
      .then(function (res) {
        toast('Module configuration saved successfully.');
        currentData.super_admin_permissions = res.super_admin_permissions;
        currentData.customer_selections = res.customer_selections;
        currentData.effective_modules = res.effective_modules;
        renderModuleTable(res.super_admin_permissions, res.customer_selections);
      })
      .catch(function (err) {
        console.error('Failed to save modules:', err);
        toast(err.message || 'Failed to save module configuration.', 'error');
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Configuration';
      });
  }

  if (saveBtn) {
    saveBtn.addEventListener('click', saveModules);
  }

  loadDetails();

  window.addEventListener('portal:location-change', function () {
    loadDetails();
  });
})();
