/**
 * Page shell for the signed-in portal pages: access guard, sidebar, and the
 * modal/confirm plumbing both pages share.
 */

(function (global) {
  'use strict';

  var Session = global.Portal.Session;
  var escapeHtml = global.Portal.escapeHtml;
  var initials = global.Portal.initials;

  /**
   * Admin Panel sections.
   *
   * Dashboard first: an Admin signing in lands there rather than on Terminal
   * Management, which is now one module among several rather than the whole
   * portal.
   *
   * Labelled in words, with no icons. A pictograph that has to be decoded is
   * worse than no pictograph, and the set that was here — a monitor, two
   * people — was already carrying meanings only its author knew.
   */
  var NAV = [
    { key: 'dashboard', label: 'Dashboard', href: 'dashboard.html', icon: '📊' },
    { key: 'sales', label: 'Sales', href: 'sales.html', icon: '💳' },
    { key: 'reports', label: 'Reports', href: 'reports.html', icon: '📑' },
    { key: 'analytics', label: 'Analytics Dashboard', href: 'analytics.html', icon: '📈' },
    { key: 'business-details', label: 'Business Details', href: 'business-details.html', icon: '🏢' },
    { key: 'locations', label: 'Business Locations', href: 'locations.html', icon: '📍' },
    { key: 'business-settings', label: 'Business Settings', href: 'business-settings.html', icon: '⚙️' },
    { key: 'customer-settings', label: 'Customer Settings', href: 'customer-settings.html', isSubItem: true, icon: '👥' },
    { key: 'tables', label: 'Tables & QR Codes', href: 'tables.html', icon: '🪑' },
    {
      key: 'smart-ordering',
      label: 'Smart Ordering',
      icon: '📱',
      children: [
        { key: 'smart-ordering-qr', label: 'Generate QR', href: 'smart-ordering.html' },
        { key: 'smart-ordering-banners', label: 'Banner Image', href: 'smart-ordering-banners.html' },
        { key: 'smart-ordering-config', label: 'Smart Ordering', href: 'smart-ordering-config.html' },
      ],
    },
    { key: 'customers', label: 'Customers', href: 'customers.html', icon: '👥' },
    { key: 'customer-credits', label: 'View Credits', href: 'customer-credits.html', isSubItem: true, icon: '💰' },
    { key: 'coupons', label: 'Coupon Management', href: 'coupons.html', icon: '🏷️' },
    {
      key: 'product-management',
      label: 'Product Management',
      icon: '📦',
      children: [
        { key: 'categories', label: 'Category Management', href: 'categories.html' },
        { key: 'products', label: 'Product Inventory', href: 'products.html' },
        { key: 'variations', label: 'Create Variation', href: 'variations.html' },
        { key: 'variation-products', label: 'Add Variation Product', href: 'variation-products.html' },
        { key: 'modifiers', label: 'Add Modifier', href: 'modifiers.html' },
        { key: 'modifier-sets', label: 'Modifier Set', href: 'modifier-sets.html' },
      ],
    },
    { key: 'printers', label: 'Printers', href: 'printers.html', icon: '🖨️' },
    { key: 'printer-groups', label: 'Printer Groups', href: 'printer-groups.html', icon: '🖨️' },
    { key: 'terminals', label: 'Terminal Management', href: 'terminals.html', icon: '🖥️' },
    {
      key: 'sales-commission-nav',
      label: 'Sales Commission',
      icon: '💰',
      children: [
        { key: 'sales-commission', label: 'Business Sales Commission Configuration', href: 'sales-commission.html' },
        { key: 'commission-groups', label: 'Commission Groups', href: 'commission-groups.html' },
      ],
    },
    {
      key: 'food-delivery',
      label: 'Food Delivery',
      icon: '🚚',
      children: [
        { key: 'delivery-partners', label: 'Delivery Partners', href: 'delivery-partners.html' },
        { key: 'delivery-config', label: 'Delivery Configurations', href: 'delivery-config.html' },
      ],
    },
    { key: 'users', label: 'Users', href: 'users.html', icon: '👤' },
  ];

  /** Where an Admin belongs after signing in, and after any redirect home. */
  var HOME = 'dashboard.html';

  /**
   * Blocks the page unless there is a session for an Admin.
   *
   * This is convenience, not security — the API re-checks the token and role on
   * every request, so a user who edits localStorage gets an empty page and 403s
   * rather than access.
   */
  function guard() {
    var session = Session.read();

    if (!session || !session.token) {
      location.replace('index.html');
      return null;
    }

    if (typeof Session.isTokenExpired === 'function' && Session.isTokenExpired(session.token)) {
      Session.clear();
      location.replace('index.html');
      return null;
    }

    if (!session.user || session.user.role !== 'Admin') {
      Session.clear();
      location.replace('index.html?denied=1');
      return null;
    }

    return session.user;
  }

  function renderSidebar(activeKey, user) {
    var root = document.getElementById('sidebar-root');
    if (!root) return;

    // Normalize legacy smart-ordering key to sub-option smart-ordering-qr
    var currentKey = (activeKey === 'smart-ordering') ? 'smart-ordering-qr' : activeKey;

    // Determine current active module name and icon
    var activeItemLabel = 'Dashboard';
    var activeItemIcon = '📊';
    for (var n = 0; n < NAV.length; n++) {
      if (NAV[n].key === currentKey) {
        activeItemLabel = NAV[n].label;
        activeItemIcon = NAV[n].icon || '📊';
        break;
      }
      if (NAV[n].children) {
        for (var c = 0; c < NAV[n].children.length; c++) {
          if (NAV[n].children[c].key === currentKey) {
            activeItemLabel = NAV[n].children[c].label;
            activeItemIcon = NAV[n].icon || '📱';
            break;
          }
        }
      }
    }

    var links = NAV.map(function (item) {
      // 1. Expandable menu item with sub-sidebar children
      if (item.children && item.children.length > 0) {
        var isChildActive = item.children.some(function (c) {
          return c.key === currentKey;
        });

        var savedExpand = null;
        try {
          savedExpand = sessionStorage.getItem('nav_expanded_' + item.key);
        } catch (e) {}

        var isExpanded = (savedExpand === '1') || (savedExpand === null && isChildActive);

        var childLinks = item.children.map(function (c) {
          var isSubActive = (c.key === currentKey);
          return (
            '<a class="nav-sub-item' + (isSubActive ? ' active' : '') + '" href="' + c.href + '" data-module-link="true">' +
              '<span class="sub-indicator">↳</span>' +
              '<span>' + escapeHtml(c.label) + '</span>' +
            '</a>'
          );
        }).join('');

        return (
          '<div class="nav-parent-wrapper">' +
            '<div class="nav-item nav-parent-item' + (isChildActive ? ' has-active-child' : '') + (isExpanded ? ' expanded' : '') + '" data-nav-group="' + item.key + '" role="button" tabindex="0">' +
              '<span class="nav-icon">' + item.icon + '</span>' +
              '<span class="nav-label">' + escapeHtml(item.label) + '</span>' +
              '<span class="nav-chevron">▼</span>' +
            '</div>' +
            '<div class="nav-sub-group ' + (isExpanded ? 'expanded' : 'collapsed') + '" id="sub-group-' + item.key + '">' +
              childLinks +
            '</div>' +
          '</div>'
        );
      }

      // 2. Standard single menu item
      var isSub = item.isSubItem;
      var styleAttr = isSub ? ' style="padding-left: 28px; font-size: 13px;"' : '';
      var subPrefix = isSub ? '<span style="margin-right: 6px; opacity: 0.65;">↳</span>' : '';
      var iconHtml = (!isSub && item.icon) ? '<span class="nav-icon">' + item.icon + '</span>' : '';
      return (
        '<a class="nav-item' + (item.key === currentKey ? ' active' : '') + (isSub ? ' nav-sub-item' : '') +
        '" href="' + item.href + '"' + styleAttr + ' data-module-link="true">' +
        iconHtml +
        '<span class="nav-label">' + subPrefix + escapeHtml(item.label) + '</span>' +
        '</a>'
      );
    }).join('');

    root.className = 'sidebar';
    root.innerHTML =
      '<div class="sidebar-brand">' +
        '<div class="brand-mark">IQ</div>' +
        '<div class="sidebar-brand-meta">' +
          '<div class="title">Admin Panel</div>' +
          '<div class="subtitle">' + escapeHtml(user.company_name || 'POS Management') + '</div>' +
        '</div>' +
        '<button class="sidebar-close-btn" id="sidebar-close-btn" type="button" aria-label="Close Navigation Sidebar">&times;</button>' +
      '</div>' +
      '<nav class="sidebar-nav">' + links + '</nav>' +
      '<div class="sidebar-footer">' +
        '<div class="session-card">' +
          '<div class="avatar">' + escapeHtml(initials(user.username)) + '</div>' +
          '<div class="meta">' +
            '<div class="name">' + escapeHtml(user.username) + '</div>' +
            '<div class="biz">Business ' + escapeHtml(user.business_id) + '</div>' +
          '</div>' +
        '</div>' +
        '<button class="logout-btn" id="logout-btn">Logout</button>' +
      '</div>';

    // Wire expandable sub-sidebar toggle interactions
    var parentItems = root.querySelectorAll('.nav-parent-item');
    for (var i = 0; i < parentItems.length; i++) {
      (function (el) {
        function toggle(e) {
          if (e) e.preventDefault();
          var groupKey = el.getAttribute('data-nav-group');
          var subGroup = document.getElementById('sub-group-' + groupKey);
          var willExpand = !el.classList.contains('expanded');

          el.classList.toggle('expanded', willExpand);
          if (subGroup) {
            subGroup.classList.toggle('expanded', willExpand);
            subGroup.classList.toggle('collapsed', !willExpand);
          }
          try {
            sessionStorage.setItem('nav_expanded_' + groupKey, willExpand ? '1' : '0');
          } catch (err) {}
        }

        el.addEventListener('click', toggle);
        el.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') {
            toggle(e);
          }
        });
      })(parentItems[i]);
    }

    document.getElementById('logout-btn').addEventListener('click', function () {
      Session.clear();
      location.replace('index.html');
    });

    // ── Common Header & Sidebar Drawer ───────────────────────
    var main = document.querySelector('.main');
    var commonHeader = document.getElementById('common-header');
    if (!commonHeader && main) {
      commonHeader = document.createElement('header');
      commonHeader.id = 'common-header';
      commonHeader.className = 'common-header';
      main.insertBefore(commonHeader, main.firstChild);
    }

    if (commonHeader) {
      commonHeader.innerHTML =
        '<div class="common-header-left">' +
          '<button class="common-sidebar-toggle" id="common-sidebar-toggle" type="button" aria-label="Toggle Sidebar" title="Toggle Sidebar">' +
            '<span class="toggle-icon">☰</span>' +
          '</button>' +
        '</div>' +
        '<div class="common-header-right">' +
          '<div class="common-user-card">' +
            '<div class="common-user-avatar" title="User Profile">' +
              '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>' +
                '<circle cx="12" cy="7" r="4"></circle>' +
              '</svg>' +
            '</div>' +
            '<div class="common-user-name">' + escapeHtml(user.username || 'Admin') + '</div>' +
          '</div>' +
        '</div>';
    }

    // Sidebar Backdrop Overlay
    var sidebarBackdrop = document.getElementById('sidebar-backdrop');
    if (!sidebarBackdrop) {
      sidebarBackdrop = document.createElement('div');
      sidebarBackdrop.id = 'sidebar-backdrop';
      sidebarBackdrop.className = 'sidebar-backdrop';
      document.body.appendChild(sidebarBackdrop);
    }

    function openSidebar() {
      if (root) root.classList.add('open');
      if (sidebarBackdrop) sidebarBackdrop.classList.add('open');
      document.body.classList.add('sidebar-mobile-open');
      document.body.style.overflow = 'hidden';
    }

    function closeSidebar() {
      if (root) root.classList.remove('open');
      if (sidebarBackdrop) sidebarBackdrop.classList.remove('open');
      document.body.classList.remove('sidebar-mobile-open');
      document.body.style.overflow = '';
    }

    function toggleSidebar(e) {
      if (e) e.stopPropagation();
      if (window.innerWidth <= 860) {
        if (root && root.classList.contains('open')) {
          closeSidebar();
        } else {
          openSidebar();
        }
      } else {
        var isCollapsed = document.body.classList.toggle('sidebar-collapsed');
        if (root) root.classList.toggle('collapsed', isCollapsed);
        try {
          localStorage.setItem('pos_sidebar_collapsed', isCollapsed ? '1' : '0');
        } catch (err) {}
      }
    }

    // Wire Header Click Events to Show Sidebar
    var toggleBtn = document.getElementById('common-sidebar-toggle');
    if (toggleBtn) {
      toggleBtn.onclick = toggleSidebar;
    }

    var sidebarCloseBtn = document.getElementById('sidebar-close-btn');
    if (sidebarCloseBtn) {
      sidebarCloseBtn.onclick = function (e) {
        e.preventDefault();
        closeSidebar();
      };
    }

    if (sidebarBackdrop) {
      sidebarBackdrop.onclick = function () {
        closeSidebar();
      };
    }

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && root && root.classList.contains('open')) {
        closeSidebar();
      }
    });

    var commonLogoutBtn = document.getElementById('common-logout-btn');
    if (commonLogoutBtn) {
      commonLogoutBtn.onclick = function () {
        Session.clear();
        location.replace('index.html');
      };
    }

    // When clicking any module link in the sidebar on mobile, close the drawer
    var moduleLinks = root.querySelectorAll('a[data-module-link="true"]');
    for (var k = 0; k < moduleLinks.length; k++) {
      moduleLinks[k].addEventListener('click', function () {
        if (window.innerWidth <= 860) {
          closeSidebar();
        }
      });
    }

    // Restore desktop collapsed state if previously set
    try {
      if (window.innerWidth > 860 && localStorage.getItem('pos_sidebar_collapsed') === '1') {
        document.body.classList.add('sidebar-collapsed');
        if (root) root.classList.add('collapsed');
      }
    } catch (err) {}
  }

  var SINGLE_ONLY_KEYS = {
    'business-details': true,
    'business-settings': true,
    'customer-settings': true,
    'tables': true,
    'smart-ordering': true,
    'smart-ordering-qr': true,
    'smart-ordering-config': true,
    'delivery-partners': true,
    'delivery-config': true,
    'sales-commission': true,
  };

  function populateLocationSelectOptions(selectEl, allowAll) {
    if (!selectEl || !global.Portal.Location) return;
    var locs = global.Portal.Location.list();
    var currentVal = global.Portal.Location.getSelected();
    var html = '';

    if (allowAll && locs.length > 1) {
      html += '<option value="all">All Locations (' + locs.length + ')</option>';
    }
    for (var i = 0; i < locs.length; i++) {
      var l = locs[i];
      var label = l.name + (l.location_code ? ' (' + l.location_code + ')' : '');
      if (l.is_default) label += ' ★';
      if (l.status !== 'Active') label += ' [Inactive]';
      html += '<option value="' + escapeHtml(String(l.id)) + '">' + escapeHtml(label) + '</option>';
    }
    if (!html) {
      html = '<option value="">Main Location</option>';
    }
    selectEl.innerHTML = html;
    if (currentVal && Array.prototype.some.call(selectEl.options, function (o) { return o.value === currentVal; })) {
      selectEl.value = currentVal;
    } else if (selectEl.options.length > 0) {
      var fallbackVal = allowAll && locs.length > 1 ? 'all' : selectEl.options[0].value;
      if (locs.length === 1) fallbackVal = String(locs[0].id);
      selectEl.value = fallbackVal;
    }
  }

  function mountHeaderLocationSelector(activeKey) {
    if (!global.Portal.Location) return;
    var singleOnly = Boolean(SINGLE_ONLY_KEYS[activeKey]);
    global.Portal.Location.setSingleOnly(singleOnly);

    // Kick off locations load early so pickers and modals have data immediately
    var loadPromise = global.Portal.Location.load(false);

    if (activeKey === 'locations') return;

    var pageHead = document.querySelector('.main .page-head');
    if (!pageHead) return;

    var existingWrap = document.getElementById('portal-location-wrap');
    if (existingWrap) {
      populateLocationSelectOptions(document.getElementById('portal-location-select'), !singleOnly);
      return;
    }

    var wrap = document.createElement('div');
    wrap.id = 'portal-location-wrap';
    wrap.className = 'location-switcher-wrap';
    wrap.innerHTML =
      '<span class="location-switcher-icon" aria-hidden="true">📍</span>' +
      '<div class="location-switcher-inner">' +
        '<span class="location-switcher-lbl">' + (singleOnly ? 'Location' : 'Branch View') + '</span>' +
        '<select id="portal-location-select" class="location-switcher-select" aria-label="Select Business Location">' +
          '<option value="">Loading locations…</option>' +
        '</select>' +
      '</div>';

    var children = Array.prototype.slice.call(pageHead.children);
    var titleBlock = children[0];
    var rightSiblings = children.slice(1);

    var rightGroup = document.createElement('div');
    rightGroup.className = 'page-head-right';
    rightGroup.appendChild(wrap);
    for (var i = 0; i < rightSiblings.length; i++) {
      rightGroup.appendChild(rightSiblings[i]);
    }
    pageHead.appendChild(rightGroup);

    var selectEl = document.getElementById('portal-location-select');
    if (selectEl) {
      selectEl.addEventListener('change', function () {
        global.Portal.Location.setSelected(selectEl.value);
      });
    }

    var syncSelect = function () {
      populateLocationSelectOptions(document.getElementById('portal-location-select'), !singleOnly);
    };

    if (global.Portal.Location.list().length > 0) {
      syncSelect();
    }
    loadPromise.then(syncSelect);
    window.addEventListener('portal:locations-loaded', syncSelect);
    window.addEventListener('portal:locations-updated', syncSelect);
    window.addEventListener('portal:location-change', function (e) {
      var sel = document.getElementById('portal-location-select');
      if (sel && e.detail && e.detail.value && sel.value !== String(e.detail.value)) {
        if (Array.prototype.some.call(sel.options, function (o) { return o.value === String(e.detail.value); })) {
          sel.value = String(e.detail.value);
        }
      }
    });
  }

  /**
   * Reusable location selector inside CRUD popups/modals.
   * mode: 'multi' (checkbox list + Select All) | 'single' (dropdown)
   */
  var LocationPicker = {
    mount: function (containerOrId, opts) {
      opts = opts || {};
      var container = typeof containerOrId === 'string'
        ? document.getElementById(containerOrId)
        : containerOrId;
      if (!container) return null;

      var mode = opts.mode === 'single' ? 'single' : 'multi';
      var includeInactive = Boolean(opts.includeInactive);
      var labelText = opts.label || (mode === 'multi' ? 'Visible in Locations' : 'Location');
      var hintText = opts.hint || (mode === 'multi'
        ? 'Select one or more branches where this item is available.'
        : 'Select the specific branch for this resource.');
      var pickerId = opts.id || ('loc-picker-' + Math.random().toString(36).slice(2, 8));

      var state = {
        selectedIds: Array.isArray(opts.selectedIds)
          ? opts.selectedIds.map(Number).filter(function (n) { return n > 0; })
          : (opts.selectedId ? [Number(opts.selectedId)].filter(function (n) { return n > 0; }) : []),
      };

      function getFilteredLocs() {
        var all = global.Portal.Location ? global.Portal.Location.list() : [];
        return all.filter(function (l) {
          if (includeInactive) return true;
          return l.status === 'Active' || state.selectedIds.indexOf(Number(l.id)) !== -1;
        });
      }

      function ensureDefaultIfEmpty(locs) {
        if (state.selectedIds.length === 0 && !opts.allowEmpty && locs.length > 0) {
          var fallbackId = global.Portal.Location ? global.Portal.Location.resolveForWrite() : null;
          var match = locs.find(function (l) { return Number(l.id) === Number(fallbackId); }) || locs[0];
          if (match) state.selectedIds = [Number(match.id)];
        }
      }

      function emitChange() {
        if (typeof opts.onChange === 'function') {
          opts.onChange(mode === 'single' ? (state.selectedIds[0] || null) : state.selectedIds.slice());
        }
      }

      function render() {
        var locs = getFilteredLocs();
        ensureDefaultIfEmpty(locs);

        if (mode === 'single') {
          var optionsHtml = locs.map(function (l) {
            var lbl = l.name + (l.location_code ? ' (' + l.location_code + ')' : '');
            if (l.is_default) lbl += ' ★';
            if (l.status !== 'Active') lbl += ' [Inactive]';
            var sel = state.selectedIds.indexOf(Number(l.id)) !== -1 ? ' selected' : '';
            return '<option value="' + l.id + '"' + sel + '>' + escapeHtml(lbl) + '</option>';
          }).join('');
          container.innerHTML =
            '<div class="field loc-picker-field">' +
              '<label for="' + pickerId + '-select">' + escapeHtml(labelText) + '</label>' +
              '<select id="' + pickerId + '-select" class="loc-picker-select">' +
                (optionsHtml || '<option value="">No active locations found</option>') +
              '</select>' +
              (hintText ? '<span class="hint">' + escapeHtml(hintText) + '</span>' : '') +
            '</div>';
          var selEl = document.getElementById(pickerId + '-select');
          if (selEl) {
            selEl.addEventListener('change', function () {
              var n = parseInt(selEl.value, 10);
              state.selectedIds = n > 0 ? [n] : [];
              emitChange();
            });
          }
          return;
        }

        // Multi-select checkboxes with "Select All Locations (N)" toggle
        var allChecked = locs.length > 0 && locs.every(function (l) {
          return state.selectedIds.indexOf(Number(l.id)) !== -1;
        });
        var checkboxesHtml = locs.map(function (l) {
          var checked = state.selectedIds.indexOf(Number(l.id)) !== -1 ? ' checked' : '';
          return (
            '<label class="loc-picker-item">' +
              '<input type="checkbox" class="loc-picker-cb" value="' + l.id + '"' + checked + ' />' +
              '<span class="loc-picker-name">' + escapeHtml(l.name) + '</span>' +
              (l.location_code ? '<span class="loc-picker-code">' + escapeHtml(l.location_code) + '</span>' : '') +
              (l.is_default ? '<span class="loc-picker-tag">Default</span>' : '') +
              (l.status !== 'Active' ? '<span class="loc-picker-tag inactive">Inactive</span>' : '') +
            '</label>'
          );
        }).join('');

        container.innerHTML =
          '<div class="field loc-picker-field">' +
            '<div class="loc-picker-head">' +
              '<label>' + escapeHtml(labelText) + ' <span class="loc-picker-count">(' + state.selectedIds.length + '/' + locs.length + ')</span></label>' +
              (locs.length > 1
                ? '<label class="loc-picker-select-all">' +
                    '<input type="checkbox" id="' + pickerId + '-all"' + (allChecked ? ' checked' : '') + ' />' +
                    '<span>Select All Locations (' + locs.length + ')</span>' +
                  '</label>'
                : '') +
            '</div>' +
            '<div class="loc-picker-list">' +
              (checkboxesHtml || '<div class="hint" style="padding:8px;">No locations available.</div>') +
            '</div>' +
            (hintText ? '<span class="hint">' + escapeHtml(hintText) + '</span>' : '') +
          '</div>';

        var allCb = document.getElementById(pickerId + '-all');
        var itemCbs = container.querySelectorAll('.loc-picker-cb');
        var countSpan = container.querySelector('.loc-picker-count');

        function syncFromCheckboxes() {
          var next = [];
          for (var i = 0; i < itemCbs.length; i++) {
            if (itemCbs[i].checked) {
              next.push(parseInt(itemCbs[i].value, 10));
            }
          }
          state.selectedIds = next;
          if (countSpan) countSpan.textContent = '(' + next.length + '/' + locs.length + ')';
          if (allCb) allCb.checked = locs.length > 0 && next.length === locs.length;
          emitChange();
        }

        if (allCb) {
          allCb.addEventListener('change', function () {
            for (var i = 0; i < itemCbs.length; i++) {
              itemCbs[i].checked = allCb.checked;
            }
            syncFromCheckboxes();
          });
        }
        for (var j = 0; j < itemCbs.length; j++) {
          itemCbs[j].addEventListener('change', syncFromCheckboxes);
        }
      }

      render();
      if (global.Portal.Location) {
        global.Portal.Location.ready().then(function () {
          if (container.isConnected) render();
        });
      }

      return {
        getSelectedIds: function () {
          return state.selectedIds.slice();
        },
        getSelectedId: function () {
          return state.selectedIds[0] || null;
        },
        setSelectedIds: function (ids) {
          state.selectedIds = Array.isArray(ids)
            ? ids.map(Number).filter(function (n) { return n > 0; })
            : (ids ? [Number(ids)].filter(function (n) { return n > 0; }) : []);
          render();
        },
        validate: function () {
          if (state.selectedIds.length === 0) {
            return 'Please select at least one location.';
          }
          return null;
        },
        refresh: render,
      };
    },
  };

  function renderLocationBadges(item, maxVisible) {
    maxVisible = maxVisible || 2;
    var locs = [];
    if (Array.isArray(item)) {
      locs = item;
    } else if (item && Array.isArray(item.locations) && item.locations.length > 0) {
      locs = item.locations;
    } else if (item && Array.isArray(item.location_ids) && item.location_ids.length > 0 && global.Portal.Location) {
      locs = item.location_ids.map(function (id) {
        return global.Portal.Location.getById(id) || { id: id, name: 'Loc #' + id };
      });
    } else if (item && (item.location_name || item.location_id)) {
      var found = (!item.location_name && global.Portal.Location) ? global.Portal.Location.getById(item.location_id) : null;
      locs = [{ id: item.location_id, name: item.location_name || (found ? found.name : 'Loc #' + item.location_id), location_code: item.location_code || (found && found.location_code) }];
    }

    if (!locs.length) return '<span class="loc-badge muted">—</span>';

    var totalAvailable = global.Portal.Location ? global.Portal.Location.activeList().length : 0;
    if (totalAvailable > 1 && locs.length >= totalAvailable && locs.every(function (l) { return l.status !== 'Inactive'; })) {
      return '<span class="loc-badge loc-badge-all" title="' + escapeHtml(locs.map(function (l) { return l.name; }).join(', ')) + '">All Locations (' + locs.length + ')</span>';
    }

    var shown = locs.slice(0, maxVisible).map(function (l) {
      return '<span class="loc-badge">' + escapeHtml(l.name || l.location_code || ('#' + l.id)) + '</span>';
    }).join(' ');
    if (locs.length > maxVisible) {
      var extraTitle = locs.slice(maxVisible).map(function (l) { return l.name; }).join(', ');
      shown += ' <span class="loc-badge loc-badge-more" title="' + escapeHtml(extraTitle) + '">+' + (locs.length - maxVisible) + '</span>';
    }
    return '<div class="loc-badges-wrap">' + shown + '</div>';
  }

  /** Guard, then draw the shell. Returns the signed-in user, or null if redirecting. */
  function initPage(activeKey) {
    var user = guard();
    if (!user) return null;
    renderSidebar(activeKey, user);
    mountHeaderLocationSelector(activeKey);
    return user;
  }

  // ── Modal ─────────────────────────────────────────────

  function openModal(id) {
    var node = document.getElementById(id);
    if (node) node.classList.add('show');
  }

  function closeModal(id) {
    var node = document.getElementById(id);
    if (node) node.classList.remove('show');
  }

  /**
   * Wire a backdrop so clicking outside the dialog, or pressing Escape,
   * dismisses it — the same expectations any desktop dialog sets.
   */
  function bindModalDismiss(id, onClose) {
    var backdrop = document.getElementById(id);
    if (!backdrop) return;

    backdrop.addEventListener('mousedown', function (event) {
      if (event.target === backdrop) {
        closeModal(id);
        if (onClose) onClose();
      }
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && backdrop.classList.contains('show')) {
        closeModal(id);
        if (onClose) onClose();
      }
    });
  }

  /**
   * Promise-based confirmation dialog, built on demand and removed after use so
   * pages do not each have to carry their own confirm markup.
   */
  function confirmAction(options) {
    return new Promise(function (resolve) {
      var backdrop = document.createElement('div');
      backdrop.className = 'modal-backdrop show';
      backdrop.innerHTML =
        '<div class="modal" style="max-width:400px">' +
          '<div class="modal-head">' +
            '<h3>' + escapeHtml(options.title) + '</h3>' +
            '<button class="modal-close" data-act="cancel">&times;</button>' +
          '</div>' +
          '<div class="modal-body"><p>' + escapeHtml(options.message) + '</p></div>' +
          '<div class="modal-foot">' +
            '<button class="btn btn-secondary" data-act="cancel">Cancel</button>' +
            '<button class="btn ' + (options.danger ? 'btn-danger' : 'btn-primary') +
              '" data-act="confirm">' + escapeHtml(options.confirmLabel || 'Confirm') +
            '</button>' +
          '</div>' +
        '</div>';

      function settle(result) {
        document.removeEventListener('keydown', onKey);
        backdrop.remove();
        resolve(result);
      }

      function onKey(event) {
        if (event.key === 'Escape') settle(false);
      }

      backdrop.addEventListener('click', function (event) {
        var act = event.target.getAttribute('data-act');
        if (act === 'confirm') settle(true);
        else if (act === 'cancel' || event.target === backdrop) settle(false);
      });

      document.addEventListener('keydown', onKey);
      document.body.appendChild(backdrop);
      backdrop.querySelector('[data-act="confirm"]').focus();
    });
  }

  // ── Multi-Location Edit Selector & Card Helper ──────────

  function getEffectiveValuesForLocation(record, locationId) {
    var base = Object.assign({}, record || {});
    if (!record || !locationId) return base;
    var ovList = Array.isArray(record.location_overrides) ? record.location_overrides : [];
    var found = null;
    for (var i = 0; i < ovList.length; i++) {
      if (Number(ovList[i].location_id) === Number(locationId)) {
        found = ovList[i];
        break;
      }
    }
    if (!found) return base;
    var keys = Object.keys(found);
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      if (key === 'id' || key === 'location_id' || key === 'updated_at') continue;
      if (found[key] !== null && found[key] !== undefined) {
        base[key] = found[key];
      }
    }
    return base;
  }

  function renderEditingLocationBanner(containerOrId, locationObj, opts) {
    var el = typeof containerOrId === 'string'
      ? document.getElementById(containerOrId)
      : containerOrId;
    if (!el) return;
    opts = opts || {};
    if (!locationObj) {
      el.innerHTML = '';
      el.style.display = 'none';
      return;
    }
    var locName = locationObj.name || ('Location #' + locationObj.id);
    el.style.display = '';
    el.innerHTML =
      '<div class="loc-edit-banner">' +
        '<div>' +
          '<div><strong>Editing Location: ' + escapeHtml(locName) + '</strong>' +
            (locationObj.location_code ? ' <span class="loc-picker-code">' + escapeHtml(locationObj.location_code) + '</span>' : '') +
          '</div>' +
          '<div class="loc-edit-banner-sub">' +
            escapeHtml(opts.subtitle || 'Changes made here apply only to this location. Master ID stays shared across locations.') +
          '</div>' +
        '</div>' +
      '</div>';
  }

  function buildFieldControlHtml(spec, values, locId) {
    var val = values && values[spec.name] !== undefined && values[spec.name] !== null
      ? values[spec.name]
      : (spec.defaultValue !== undefined ? spec.defaultValue : '');
    var fullClass = spec.fullWidth ? ' full-span' : '';
    var inputAttr = 'data-loc-field="' + escapeHtml(spec.name) + '" data-loc-id="' + locId + '"';
    var fieldId = 'loc-ov-' + locId + '-' + spec.name.replace(/[^a-zA-Z0-9_-]/g, '_');

    if (spec.type === 'checkbox') {
      var checked = (val === true || val === 1 || val === '1' || val === 'true') ? ' checked' : '';
      return (
        '<div class="field' + fullClass + '">' +
          '<label for="' + fieldId + '" style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:6px;">' +
            '<input type="checkbox" id="' + fieldId + '" ' + inputAttr + checked + ' style="width:16px;height:16px;accent-color:#2563eb;" />' +
            '<span>' + escapeHtml(spec.label) + '</span>' +
          '</label>' +
          (spec.hint ? '<span class="hint">' + escapeHtml(spec.hint) + '</span>' : '') +
        '</div>'
      );
    }

    if (spec.type === 'select') {
      var optsHtml = (spec.options || []).map(function (opt) {
        var oVal = typeof opt === 'object' ? opt.value : opt;
        var oLbl = typeof opt === 'object' ? opt.label : opt;
        var sel = String(val) === String(oVal) ? ' selected' : '';
        return '<option value="' + escapeHtml(oVal) + '"' + sel + '>' + escapeHtml(oLbl) + '</option>';
      }).join('');
      return (
        '<div class="field' + fullClass + '">' +
          '<label for="' + fieldId + '">' + escapeHtml(spec.label) + '</label>' +
          '<select id="' + fieldId + '" ' + inputAttr + '>' + optsHtml + '</select>' +
        '</div>'
      );
    }

    if (spec.type === 'multiselect') {
      var selectedArr = Array.isArray(val) ? val.map(String) : [];
      var itemsHtml = (spec.options || []).map(function (opt) {
        var oVal = String(typeof opt === 'object' ? opt.value : opt);
        var oLbl = String(typeof opt === 'object' ? opt.label : opt);
        var checked = selectedArr.indexOf(oVal) !== -1 ? ' checked' : '';
        return (
          '<label>' +
            '<input type="checkbox" data-loc-multi="' + escapeHtml(spec.name) + '" value="' + escapeHtml(oVal) + '"' + checked + ' />' +
            '<span>' + escapeHtml(oLbl) + '</span>' +
          '</label>'
        );
      }).join('');
      return (
        '<div class="field full-span">' +
          '<label>' + escapeHtml(spec.label) + '</label>' +
          '<div class="loc-sel-checkgrid">' + (itemsHtml || '<span class="hint">None available</span>') + '</div>' +
        '</div>'
      );
    }

    var inputType = spec.type || 'text';
    var stepAttr = spec.step !== undefined ? ' step="' + escapeHtml(spec.step) + '"' : (inputType === 'number' ? ' step="any"' : '');
    var minAttr = spec.min !== undefined ? ' min="' + escapeHtml(spec.min) + '"' : '';
    var maxAttr = spec.max !== undefined ? ' max="' + escapeHtml(spec.max) + '"' : '';
    var phAttr = spec.placeholder ? ' placeholder="' + escapeHtml(spec.placeholder) + '"' : '';
    return (
      '<div class="field' + fullClass + '">' +
        '<label for="' + fieldId + '">' + escapeHtml(spec.label) + '</label>' +
        '<input type="' + escapeHtml(inputType) + '" id="' + fieldId + '" ' + inputAttr +
          stepAttr + minAttr + maxAttr + phAttr + ' value="' + escapeHtml(val) + '" />' +
      '</div>'
    );
  }

  function readLocationCardFieldValues(cardEl, fieldsSpec) {
    var out = {};
    for (var i = 0; i < (fieldsSpec || []).length; i++) {
      var spec = fieldsSpec[i];
      if (spec.type === 'multiselect') {
        var multiCbs = cardEl.querySelectorAll('[data-loc-multi="' + spec.name + '"]');
        var picked = [];
        for (var m = 0; m < multiCbs.length; m++) {
          if (multiCbs[m].checked) {
            var n = parseInt(multiCbs[m].value, 10);
            picked.push(!isNaN(n) && spec.valueType !== 'string' ? n : multiCbs[m].value);
          }
        }
        out[spec.name] = picked;
        continue;
      }
      var el = cardEl.querySelector('[data-loc-field="' + spec.name + '"]');
      if (!el) continue;
      if (spec.type === 'checkbox') {
        out[spec.name] = spec.valueType === 'int' ? (el.checked ? 1 : 0) : Boolean(el.checked);
      } else if (spec.type === 'number') {
        var raw = String(el.value || '').trim();
        out[spec.name] = raw === '' ? (spec.nullable ? null : 0) : Number(raw);
      } else {
        var txt = String(el.value || '').trim();
        out[spec.name] = txt === '' && spec.nullable ? null : txt;
      }
    }
    return out;
  }

  function summarizeOverride(loc, ov, fieldsSpec) {
    if (!ov) return 'Uses master defaults';
    var parts = [];
    var specs = Array.isArray(fieldsSpec) ? fieldsSpec.slice(0, 3) : [];
    for (var i = 0; i < specs.length; i++) {
      var sp = specs[i];
      var v = ov[sp.name];
      if (v === null || v === undefined || v === '') continue;
      if (sp.type === 'checkbox') parts.push(sp.label + ': ' + (v ? 'Yes' : 'No'));
      else if (sp.type === 'multiselect') parts.push(sp.label + ': ' + (Array.isArray(v) ? v.length : 0));
      else parts.push(sp.label + ': ' + v);
    }
    return parts.length > 0 ? parts.join(' • ') : 'Custom override saved';
  }

  /**
   * Pre-creation location chooser popup (supports "All Locations" or specific location(s)).
   */
  var LocationAddSelector = {
    open: function (opts) {
      opts = opts || {};
      return new Promise(function (resolve) {
        function showWithLocs() {
          var allLocs = global.Portal.Location ? global.Portal.Location.list() : [];
          var locs = allLocs.filter(function (l) {
            return opts.includeInactive ? true : l.status === 'Active';
          });
          if (locs.length === 0) locs = allLocs.slice();

          var initIds = Array.isArray(opts.initialSelectedIds)
            ? opts.initialSelectedIds.map(Number).filter(function (n) {
                return locs.some(function (l) { return Number(l.id) === n; });
              })
            : [];
          var state = {
            selectedIds: initIds,
          };

          var backdrop = document.createElement('div');
          backdrop.className = 'modal-backdrop show';

          function closePopup(result) {
            document.removeEventListener('keydown', onKey);
            backdrop.remove();
            resolve(result || null);
          }

          function onKey(e) {
            if (e.key === 'Escape') closePopup(null);
          }

          function renderPopup() {
            var allSelected = locs.length > 0 && locs.every(function (l) {
              return state.selectedIds.indexOf(Number(l.id)) !== -1;
            });

            var listHtml = locs.map(function (loc) {
              var checked = state.selectedIds.indexOf(Number(loc.id)) !== -1 ? ' checked' : '';
              return (
                '<label class="loc-picker-item" style="padding:10px 12px;border-radius:8px;border:1px solid ' +
                (checked ? '#2563eb' : '#e2e8f0') + ';background:' + (checked ? '#eff6ff' : '#fff') + ';">' +
                  '<input type="checkbox" class="loc-add-cb" value="' + loc.id + '"' + checked + ' />' +
                  '<span class="loc-picker-name" style="font-weight:600;">' + escapeHtml(loc.name) + '</span>' +
                  (loc.location_code ? '<span class="loc-picker-code">' + escapeHtml(loc.location_code) + '</span>' : '') +
                  (loc.is_default ? '<span class="loc-picker-tag">Default</span>' : '') +
                '</label>'
              );
            }).join('');

            var continueLabel = 'Continue';
            if (allSelected && locs.length > 1) {
              continueLabel = 'Continue — All Locations (' + locs.length + ')';
            } else if (state.selectedIds.length === 1) {
              var one = locs.find(function (l) { return Number(l.id) === Number(state.selectedIds[0]); });
              continueLabel = 'Continue — ' + (one ? one.name : '1 Location');
            } else if (state.selectedIds.length > 1) {
              continueLabel = 'Continue (' + state.selectedIds.length + ' Locations)';
            }

            backdrop.innerHTML =
              '<div class="modal" style="max-width:520px;">' +
                '<div class="modal-head">' +
                  '<h3>' + escapeHtml(opts.title || 'Select Location(s)') + '</h3>' +
                  '<button class="modal-close" type="button" data-act="close">&times;</button>' +
                '</div>' +
                '<div class="modal-body">' +
                  '<p class="hint" style="margin:0 0 12px;">' +
                    escapeHtml(opts.subtitle || 'Choose All Locations or select specific location(s).') +
                  '</p>' +
                  '<label class="loc-add-all-card' + (allSelected ? ' active' : '') + '" id="loc-add-all-card">' +
                    '<div style="display:flex;align-items:center;gap:10px;">' +
                      '<input type="checkbox" id="loc-add-all-cb"' + (allSelected ? ' checked' : '') + ' style="width:16px;height:16px;accent-color:#2563eb;" />' +
                      '<div>' +
                        '<div style="font-size:13.5px;font-weight:700;color:#0f172a;">All Locations</div>' +
                        '<div style="font-size:11.5px;color:#64748b;">Create and assign identical data to all ' + locs.length + ' location(s)</div>' +
                      '</div>' +
                    '</div>' +
                    '<span class="loc-picker-tag">' + locs.length + ' total</span>' +
                  '</label>' +
                  '<div class="hint" style="margin:0 0 6px;font-weight:600;color:#475569;">Or select specific location(s):</div>' +
                  '<div class="loc-add-list">' +
                    (listHtml || '<div class="hint" style="padding:8px;">No locations available.</div>') +
                  '</div>' +
                '</div>' +
                '<div class="modal-foot">' +
                  '<button type="button" class="btn btn-secondary" data-act="close">Cancel</button>' +
                  '<button type="button" class="btn btn-primary" id="loc-add-continue-btn"' +
                    (state.selectedIds.length === 0 ? ' disabled' : '') + '>' +
                    escapeHtml(continueLabel) +
                  '</button>' +
                '</div>' +
              '</div>';
          }

          backdrop.addEventListener('click', function (event) {
            if (event.target === backdrop || event.target.closest('[data-act="close"]')) {
              closePopup(null);
              return;
            }
            if (event.target.closest('#loc-add-continue-btn')) {
              if (state.selectedIds.length === 0) return;
              var allSelected = locs.length > 0 && locs.every(function (l) {
                return state.selectedIds.indexOf(Number(l.id)) !== -1;
              });
              closePopup({
                locationIds: state.selectedIds.slice(),
                allLocations: allSelected,
              });
            }
          });

          backdrop.addEventListener('change', function (event) {
            if (event.target && event.target.id === 'loc-add-all-cb') {
              state.selectedIds = event.target.checked
                ? locs.map(function (l) { return Number(l.id); })
                : [];
              renderPopup();
              return;
            }
            if (event.target && event.target.classList && event.target.classList.contains('loc-add-cb')) {
              var cbs = backdrop.querySelectorAll('.loc-add-cb');
              var next = [];
              for (var i = 0; i < cbs.length; i++) {
                if (cbs[i].checked) next.push(parseInt(cbs[i].value, 10));
              }
              state.selectedIds = next;
              renderPopup();
            }
          });

          renderPopup();
          document.addEventListener('keydown', onKey);
          document.body.appendChild(backdrop);
        }

        if (global.Portal.Location && typeof global.Portal.Location.ready === 'function') {
          global.Portal.Location.ready().then(showWithLocs);
        } else {
          showWithLocs();
        }
      });
    },
  };

  /**
   * Multi-location Edit Selector popup supporting:
   * 1) Picking an assigned location -> opens module Edit modal for that location only.
   * 2) Adding unassigned active location(s) with confirmation:
   *    "Do you also want to update the exact same details to <Location>?"
   *    - "Yes" -> copy existing location's data directly to selected location(s).
   *    - "Update Data" -> renders full Location-named cards inside this same popup
   *      followed by "Save / Done".
   */
  var LocationEditSelector = {
    open: function (opts) {
      opts = opts || {};
      return new Promise(function (resolve) {
        function showWithLocs() {
        var record = opts.record || {};
        var allLocs = global.Portal.Location ? global.Portal.Location.list() : [];
        var assignedIds = Array.isArray(record.location_ids) && record.location_ids.length > 0
          ? record.location_ids.map(Number)
          : (Array.isArray(record.locations) ? record.locations.map(function (l) { return Number(l.id); }) : []);

        var assignedLocs = [];
        var unassignedLocs = [];
        for (var i = 0; i < allLocs.length; i++) {
          var l = allLocs[i];
          if (assignedIds.indexOf(Number(l.id)) !== -1) assignedLocs.push(l);
          else if (l.status === 'Active') unassignedLocs.push(l);
        }
        // Fallback if record.locations has an entry missing from cache
        if (assignedLocs.length === 0 && Array.isArray(record.locations) && record.locations.length > 0) {
          assignedLocs = record.locations.slice();
        }

        var ovByLoc = {};
        if (Array.isArray(record.location_overrides)) {
          for (var oi = 0; oi < record.location_overrides.length; oi++) {
            var ov = record.location_overrides[oi];
            ovByLoc[Number(ov.location_id)] = ov;
          }
        }

        var state = {
          showAddPanel: assignedLocs.length === 0,
          selectedNewIds: [],
          assignMode: 'same', // 'same' | 'custom'
          sourceLocId: assignedLocs[0] ? Number(assignedLocs[0].id) : null,
          draftByLocId: {},
          saving: false,
          error: '',
        };

        var backdrop = document.createElement('div');
        backdrop.className = 'modal-backdrop show';

        function closePopup(result) {
          document.removeEventListener('keydown', onKey);
          backdrop.remove();
          resolve(result || null);
        }

        function onKey(e) {
          if (e.key === 'Escape' && !state.saving) closePopup(null);
        }

        function getBaseValues() {
          if (typeof opts.getBaseValues === 'function') {
            return opts.getBaseValues(record, state.sourceLocId);
          }
          return getEffectiveValuesForLocation(record, state.sourceLocId);
        }

        function snapshotOpenCards() {
          var cards = backdrop.querySelectorAll('.loc-custom-card[data-loc-id]');
          for (var c = 0; c < cards.length; c++) {
            var lid = parseInt(cards[c].getAttribute('data-loc-id'), 10);
            if (!lid) continue;
            if (typeof opts.readLocationFields === 'function') {
              var foundLoc = unassignedLocs.find(function (u) { return Number(u.id) === lid; });
              state.draftByLocId[lid] = opts.readLocationFields(cards[c], foundLoc || { id: lid });
            } else if (Array.isArray(opts.fields)) {
              state.draftByLocId[lid] = readLocationCardFieldValues(cards[c], opts.fields);
            }
          }
        }

        function renderPopup() {
          var assignedHtml = assignedLocs.map(function (loc) {
            var ov = ovByLoc[Number(loc.id)] || null;
            var summary = typeof opts.getLocationSummary === 'function'
              ? opts.getLocationSummary(loc, ov, record)
              : summarizeOverride(loc, ov, opts.fields);
            return (
              '<button type="button" class="loc-sel-card-btn" data-edit-loc-id="' + loc.id + '">' +
                '<div class="loc-sel-card-main">' +
                  '<div class="loc-sel-card-title">' +
                    '<span>' + escapeHtml(loc.name) + '</span>' +
                    (loc.location_code ? '<span class="loc-picker-code">' + escapeHtml(loc.location_code) + '</span>' : '') +
                    (loc.is_default ? '<span class="loc-picker-tag">Default</span>' : '') +
                    (loc.status !== 'Active' ? '<span class="loc-picker-tag inactive">Inactive</span>' : '') +
                  '</div>' +
                  '<div class="loc-sel-card-meta">' + escapeHtml(summary) + '</div>' +
                '</div>' +
                '<span class="loc-sel-edit-pill">Edit Location &rarr;</span>' +
              '</button>'
            );
          }).join('');

          var addSectionHtml = '';
          if (unassignedLocs.length > 0) {
            var unassignedChecks = unassignedLocs.map(function (loc) {
              var checked = state.selectedNewIds.indexOf(Number(loc.id)) !== -1 ? ' checked' : '';
              return (
                '<label class="loc-picker-item">' +
                  '<input type="checkbox" class="loc-sel-new-cb" value="' + loc.id + '"' + checked + ' />' +
                  '<span class="loc-picker-name">' + escapeHtml(loc.name) + '</span>' +
                  (loc.location_code ? '<span class="loc-picker-code">' + escapeHtml(loc.location_code) + '</span>' : '') +
                '</label>'
              );
            }).join('');

            var sourceSelectHtml = '';
            if (assignedLocs.length > 1) {
              sourceSelectHtml =
                '<div class="field" style="margin-bottom:10px;">' +
                  '<label>Copy Values From</label>' +
                  '<select id="loc-sel-source-select">' +
                    assignedLocs.map(function (al) {
                      var sel = Number(al.id) === Number(state.sourceLocId) ? ' selected' : '';
                      return '<option value="' + al.id + '"' + sel + '>' + escapeHtml(al.name) + '</option>';
                    }).join('') +
                  '</select>' +
                '</div>';
            }

            var sourceLocObj = assignedLocs.find(function (al) { return Number(al.id) === Number(state.sourceLocId); }) || assignedLocs[0] || null;
            var sourceLocName = sourceLocObj ? sourceLocObj.name : 'existing location';
            var selectedNewNames = state.selectedNewIds.map(function (nid) {
              var u = unassignedLocs.find(function (l) { return Number(l.id) === Number(nid); });
              return u ? u.name : ('Location #' + nid);
            }).join(', ');

            var modeSectionHtml = '';
            if (state.selectedNewIds.length > 0) {
              modeSectionHtml =
                sourceSelectHtml +
                '<div class="loc-sel-confirm-box">' +
                  '<div class="loc-sel-confirm-title">Do you also want to update the exact same details to ' + escapeHtml(selectedNewNames) + '?</div>' +
                  '<div class="loc-sel-confirm-sub">Click <strong>Yes</strong> to copy data from <strong>' + escapeHtml(sourceLocName) + '</strong>, or click <strong>Update Data</strong> to enter different values.</div>' +
                  '<div class="loc-sel-mode-row" style="margin:0;">' +
                    '<button type="button" class="btn btn-primary" id="loc-sel-confirm-yes"' + (state.saving ? ' disabled' : '') + '>' +
                      (state.saving && state.assignMode === 'same' ? 'Saving...' : 'Yes') +
                    '</button>' +
                    '<button type="button" class="btn ' + (state.assignMode === 'custom' ? 'btn-primary' : 'btn-secondary') + ' loc-sel-mode-btn" id="loc-sel-confirm-update" data-mode="custom"' + (state.saving ? ' disabled' : '') + ' style="flex:0 0 auto;flex-direction:row;align-items:center;">' +
                      'Update Data' +
                    '</button>' +
                  '</div>' +
                '</div>';

              if (state.assignMode === 'custom') {
                var baseVals = getBaseValues();
                var cardsHtml = state.selectedNewIds.map(function (lid) {
                  var locObj = unassignedLocs.find(function (u) { return Number(u.id) === Number(lid); });
                  if (!locObj) return '';
                  var vals = state.draftByLocId[lid] || baseVals;
                  var bodyHtml = typeof opts.renderLocationFields === 'function'
                    ? opts.renderLocationFields(locObj, vals)
                    : (Array.isArray(opts.fields)
                        ? opts.fields.map(function (sp) { return buildFieldControlHtml(sp, vals, lid); }).join('')
                        : '');
                  return (
                    '<div class="loc-custom-card" data-loc-id="' + lid + '">' +
                      '<div class="loc-custom-card-head">' +
                        '<span class="loc-card-title">' + escapeHtml(locObj.name) +
                          (locObj.location_code ? ' <span class="loc-picker-code">' + escapeHtml(locObj.location_code) + '</span>' : '') +
                        '</span>' +
                        '<span class="loc-picker-tag">Custom Values</span>' +
                      '</div>' +
                      '<div class="loc-custom-card-body">' + bodyHtml + '</div>' +
                    '</div>'
                  );
                }).join('');
                modeSectionHtml += '<div class="loc-custom-cards-wrap">' + cardsHtml + '</div>';
              }
            }

            addSectionHtml =
              '<div class="loc-sel-section">' +
                '<div class="loc-sel-section-head">' +
                  '<h4>Add / Assign Another Location (' + unassignedLocs.length + ' available)</h4>' +
                  (assignedLocs.length > 0
                    ? '<button type="button" class="btn btn-secondary btn-sm" id="loc-sel-toggle-add">' +
                        (state.showAddPanel ? 'Hide' : '+ Add Another Location') +
                      '</button>'
                    : '') +
                '</div>' +
                (state.showAddPanel
                  ? '<div class="loc-sel-add-box">' +
                      '<div class="hint" style="margin-bottom:4px;">Select location(s) to assign this item to:</div>' +
                      '<div class="loc-sel-unassigned-list">' + unassignedChecks + '</div>' +
                      modeSectionHtml +
                      (state.error ? '<div class="loc-sel-error">' + escapeHtml(state.error) + '</div>' : '') +
                      (state.assignMode === 'custom' && state.selectedNewIds.length > 0
                        ? '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">' +
                            '<button type="button" class="btn btn-primary" id="loc-sel-assign-done"' +
                              (state.saving ? ' disabled' : '') + '>' +
                              (state.saving ? 'Saving...' : 'Save / Done (' + state.selectedNewIds.length + ')') +
                            '</button>' +
                          '</div>'
                        : '') +
                    '</div>'
                  : '') +
              '</div>';
          } else {
            addSectionHtml =
              '<div class="hint" style="margin-top:6px;">This item is already assigned to all active locations.</div>';
          }

          backdrop.innerHTML =
            '<div class="modal" style="max-width:' + (state.assignMode === 'custom' && state.selectedNewIds.length > 0 ? '680px' : '560px') + '">' +
              '<div class="modal-head">' +
                '<h3>' + escapeHtml(opts.entityTitle || 'Select Location to Edit') + '</h3>' +
                '<button class="modal-close" type="button" data-act="close">&times;</button>' +
              '</div>' +
              '<div class="modal-body">' +
                '<p class="hint" style="margin:0 0 12px;">' +
                  escapeHtml(opts.subtitle || 'Choose a location to edit its configuration, or add another location.') +
                '</p>' +
                (assignedLocs.length > 0
                  ? '<div class="loc-sel-section">' +
                      '<div class="loc-sel-section-head"><h4>Assigned Locations (' + assignedLocs.length + ')</h4></div>' +
                      '<div class="loc-sel-assigned-list">' + assignedHtml + '</div>' +
                    '</div>'
                  : '') +
                addSectionHtml +
              '</div>' +
              '<div class="modal-foot">' +
                '<button type="button" class="btn btn-secondary" data-act="close">Cancel</button>' +
              '</div>' +
            '</div>';

          if (state.assignMode === 'custom' && typeof opts.afterRenderCards === 'function') {
            var renderedCards = backdrop.querySelectorAll('.loc-custom-card[data-loc-id]');
            for (var r = 0; r < renderedCards.length; r++) {
              var rLid = parseInt(renderedCards[r].getAttribute('data-loc-id'), 10);
              var rLoc = unassignedLocs.find(function (u) { return Number(u.id) === rLid; });
              opts.afterRenderCards(renderedCards[r], rLoc || { id: rLid }, state.draftByLocId[rLid] || getBaseValues());
            }
          }
        }

        backdrop.addEventListener('click', async function (event) {
          if (state.saving) return;
          if (event.target === backdrop || event.target.closest('[data-act="close"]')) {
            closePopup(null);
            return;
          }

          var editBtn = event.target.closest('[data-edit-loc-id]');
          if (editBtn) {
            var editLocId = parseInt(editBtn.getAttribute('data-edit-loc-id'), 10);
            var locObj = assignedLocs.find(function (l) { return Number(l.id) === editLocId; }) || { id: editLocId };
            closePopup({ action: 'edit', location: locObj });
            if (typeof opts.onSelectLocation === 'function') {
              opts.onSelectLocation(locObj, ovByLoc[editLocId] || null);
            }
            return;
          }

          if (event.target.closest('#loc-sel-toggle-add')) {
            state.showAddPanel = !state.showAddPanel;
            state.error = '';
            renderPopup();
            return;
          }

          if (event.target.closest('#loc-sel-confirm-yes')) {
            if (state.selectedNewIds.length === 0) return;
            state.assignMode = 'same';
            var sameAssignments = state.selectedNewIds.map(function (lid) {
              return { location_id: lid, mode: 'same' };
            });
            if (typeof opts.onAssignLocations === 'function') {
              state.saving = true;
              state.error = '';
              renderPopup();
              try {
                await opts.onAssignLocations(sameAssignments, state.sourceLocId);
                closePopup({ action: 'assigned', assignments: sameAssignments });
              } catch (err) {
                state.saving = false;
                state.error = (err && err.message) ? err.message : 'Failed to assign locations.';
                renderPopup();
              }
            } else {
              closePopup({ action: 'assigned', assignments: sameAssignments });
            }
            return;
          }

          var modeBtn = event.target.closest('.loc-sel-mode-btn[data-mode]');
          if (modeBtn) {
            var nextMode = modeBtn.getAttribute('data-mode');
            if (nextMode !== state.assignMode) {
              if (state.assignMode === 'custom') snapshotOpenCards();
              state.assignMode = nextMode;
              state.error = '';
              renderPopup();
            }
            return;
          }

          if (event.target.closest('#loc-sel-assign-done')) {
            if (state.selectedNewIds.length === 0) return;
            if (state.assignMode === 'custom') snapshotOpenCards();
            var assignments = [];
            for (var idx = 0; idx < state.selectedNewIds.length; idx++) {
              var lid = state.selectedNewIds[idx];
              var locObj = unassignedLocs.find(function (u) { return Number(u.id) === Number(lid); });
              if (state.assignMode === 'custom') {
                var cardEl = backdrop.querySelector('.loc-custom-card[data-loc-id="' + lid + '"]');
                var vals = cardEl
                  ? (typeof opts.readLocationFields === 'function'
                      ? opts.readLocationFields(cardEl, locObj || { id: lid })
                      : (Array.isArray(opts.fields) ? readLocationCardFieldValues(cardEl, opts.fields) : state.draftByLocId[lid] || {}))
                  : (state.draftByLocId[lid] || {});
                if (typeof opts.validateCustomValues === 'function') {
                  var errMsg = opts.validateCustomValues(vals, locObj || { id: lid });
                  if (errMsg) {
                    state.error = errMsg;
                    renderPopup();
                    return;
                  }
                }
                assignments.push({ location_id: lid, mode: 'custom', values: vals });
              } else {
                assignments.push({ location_id: lid, mode: 'same' });
              }
            }

            if (typeof opts.onAssignLocations === 'function') {
              state.saving = true;
              state.error = '';
              renderPopup();
              try {
                await opts.onAssignLocations(assignments, state.sourceLocId);
                closePopup({ action: 'assigned', assignments: assignments });
              } catch (err) {
                state.saving = false;
                state.error = (err && err.message) ? err.message : 'Failed to assign locations.';
                renderPopup();
              }
            } else {
              closePopup({ action: 'assigned', assignments: assignments });
            }
          }
        });

        backdrop.addEventListener('change', function (event) {
          if (state.saving) return;
          if (event.target.classList && event.target.classList.contains('loc-sel-new-cb')) {
            if (state.assignMode === 'custom') snapshotOpenCards();
            var cbs = backdrop.querySelectorAll('.loc-sel-new-cb');
            var nextIds = [];
            for (var i = 0; i < cbs.length; i++) {
              if (cbs[i].checked) nextIds.push(parseInt(cbs[i].value, 10));
            }
            state.selectedNewIds = nextIds;
            state.error = '';
            renderPopup();
          } else if (event.target && event.target.id === 'loc-sel-source-select') {
            if (state.assignMode === 'custom') snapshotOpenCards();
            state.sourceLocId = parseInt(event.target.value, 10) || null;
            state.draftByLocId = {};
            renderPopup();
          }
        });

        renderPopup();
        document.addEventListener('keydown', onKey);
        document.body.appendChild(backdrop);
        }

        if (global.Portal.Location && typeof global.Portal.Location.ready === 'function') {
          global.Portal.Location.ready().then(showWithLocs);
        } else {
          showWithLocs();
        }
      });
    },
  };

  global.Portal.HOME = HOME;
  global.Portal.initPage = initPage;
  global.Portal.LocationPicker = LocationPicker;
  global.Portal.LocationAddSelector = LocationAddSelector;
  global.Portal.LocationEditSelector = LocationEditSelector;
  global.Portal.renderLocationBadges = renderLocationBadges;
  global.Portal.renderEditingLocationBanner = renderEditingLocationBanner;
  global.Portal.getEffectiveValuesForLocation = getEffectiveValuesForLocation;
  global.Portal.buildLocationFieldControlHtml = buildFieldControlHtml;
  global.Portal.readLocationCardFieldValues = readLocationCardFieldValues;
  global.Portal.openModal = openModal;
  global.Portal.closeModal = closeModal;
  global.Portal.bindModalDismiss = bindModalDismiss;
  global.Portal.confirmAction = confirmAction;
})(window);
