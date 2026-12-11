/**
 * Admin Panel landing page.
 *
 * Where an Admin arrives after signing in. It answers "what is in this
 * business" in four numbers and offers the way into each module — Terminal
 * Management is one of those now rather than the whole portal.
 *
 * Every count comes from the list endpoint the module itself uses, so a figure
 * here can never disagree with the page it links to.
 */

(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;

  var user = Portal.initPage('dashboard');
  if (!user) return;

  var MODULES = [
    {
      title: 'Tables & QR Codes',
      body: 'Floor & table management. Generate, view and print Smart Ordering QR codes for tables.',
      href: 'tables.html',
      action: 'Open tables & QR',
    },
    {
      title: 'Customers',
      body: 'Registered smart ordering customers and password registration setting toggle.',
      href: 'customers.html',
      action: 'Open customers',
    },
    {
      title: 'Business Details',
      body: 'View business profile information and configure enabled POS modules based on Super Admin permissions.',
      href: 'business-details.html',
      action: 'Open business details',
    },
    {
      title: 'Business Settings',
      body: 'Configure Tax, Payment Methods, and Round-Off settings for POS and Smart Ordering.',
      href: 'business-settings.html',
      action: 'Open business settings',
    },
    {
      title: 'Coupon Management',
      body: 'Create and manage Discount, Promo Code, and Voucher offers with GST rules, validity dates, and redemption limits.',
      href: 'coupons.html',
      action: 'Open coupons',
    },
    {
      title: 'Category Management',
      body: 'Create and edit the categories products are filed under. The same '
        + 'categories the POS shows.',
      href: 'categories.html',
      action: 'Open categories',
    },
    {
      title: 'Product Inventory',
      body: 'Add products and combo products one at a time, or in bulk. Available in the POS immediately.',
      href: 'products.html',
      action: 'Open inventory',
    },
    {
      title: 'Terminal Management',
      body: 'One Primary terminal handles printing and live orders; Sub '
        + 'terminals create them.',
      href: 'terminals.html',
      action: 'Open terminals',
    },
    {
      title: 'Users',
      body: 'Staff accounts for this business, and who may reach this panel.',
      href: 'users.html',
      action: 'Open users',
    },
  ];

  function renderModules() {
    document.getElementById('module-grid').innerHTML = MODULES.map(function (m) {
      return (
        '<a class="module-card" href="' + m.href + '">' +
          '<div class="module-title">' + escapeHtml(m.title) + '</div>' +
          '<div class="module-body">' + escapeHtml(m.body) + '</div>' +
          '<div class="module-action">' + escapeHtml(m.action) + '</div>' +
        '</a>'
      );
    }).join('');
  }

  function setStat(id, value) {
    var el = document.getElementById(id);
    if (el) el.textContent = value;
  }

  /**
   * Each count is fetched on its own and failures are swallowed per card.
   */
  function loadCounts() {
    Api.get('/api/tables')
      .then(function (payload) {
        setStat('stat-tables', (payload.tables || []).length);
      })
      .catch(function () { setStat('stat-tables', '—'); });

    Api.get('/api/customers/all?page=1&limit=1')
      .then(function (payload) {
        setStat('stat-customers', payload.pagination ? payload.pagination.total : '—');
      })
      .catch(function () { setStat('stat-customers', '—'); });

    // limit=1 — only the pagination total is wanted, not the rows.
    Api.get('/api/categories?page=1&limit=1')
      .then(function (payload) {
        setStat('stat-categories', payload.pagination ? payload.pagination.total : '—');
      })
      .catch(function () { setStat('stat-categories', '—'); });

    Api.get('/api/products?page=1&limit=1')
      .then(function (payload) {
        setStat('stat-products', payload.pagination ? payload.pagination.total : '—');
      })
      .catch(function () { setStat('stat-products', '—'); });

    Api.get('/api/terminals')
      .then(function (payload) {
        setStat('stat-terminals', (payload.terminals || []).length);
      })
      .catch(function () { setStat('stat-terminals', '—'); });

    Api.get('/api/users')
      .then(function (payload) {
        setStat('stat-users', (payload.users || []).length);
      })
      .catch(function () { setStat('stat-users', '—'); });

    Api.get('/api/coupons')
      .then(function (payload) {
        setStat('stat-coupons', (payload.coupons || []).length);
      })
      .catch(function () { setStat('stat-coupons', '—'); });
  }

  document.getElementById('welcome').textContent =
    'Signed in as ' + user.username + ' · Business ' + user.business_id;

  renderModules();
  loadCounts();

  window.addEventListener('portal:location-change', function () {
    loadCounts();
  });
})();
