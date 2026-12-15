/**
 * Customers & Smart Ordering Settings Management.
 */

(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;

  var user = Portal.initPage('customers');
  if (!user) return;

  var customersState = {
    list: [],
    total: 0,
    totalPages: 1,
    page: 1,
    limit: 20,
    search: '',
  };

  var togglePasswordEl = document.getElementById('toggle-password-setting');
  var toggleDeliveryModuleEl = document.getElementById('toggle-delivery-module');
  var baseUrlInput = document.getElementById('input-base-url');
  var signupUrlInput = document.getElementById('input-signup-url');
  var copySignupUrlBtn = document.getElementById('btn-copy-signup-url');
  var saveSettingsBtn = document.getElementById('btn-save-settings');
  var settingFeedback = document.getElementById('setting-feedback');
  var settingBadge = document.getElementById('setting-status-badge');
  var searchInput = document.getElementById('search');
  var tableHost = document.getElementById('table-host');
  var paginationHost = document.getElementById('pagination-host');

  function updateSignupUrl(baseUrl) {
    if (!signupUrlInput) return;
    var base = (baseUrl || 'https://iq-smart-ordering.vercel.app').replace(/\/+$/, '');
    var bizParam = user.business_id ? '&business_id=' + encodeURIComponent(user.business_id) : '';
    signupUrlInput.value = base + '/?signup' + bizParam;
  }

  if (copySignupUrlBtn) {
    copySignupUrlBtn.addEventListener('click', function () {
      if (!signupUrlInput || !signupUrlInput.value) return;
      navigator.clipboard.writeText(signupUrlInput.value).then(function () {
        var orig = copySignupUrlBtn.textContent;
        copySignupUrlBtn.textContent = 'Copied!';
        Portal.toast('Customer signup link copied to clipboard.');
        setTimeout(function () {
          copySignupUrlBtn.textContent = orig;
        }, 1800);
      });
    });
  }

  function showSettingFeedback(msg, isError) {
    settingFeedback.className = 'setting-alert ' + (isError ? 'error' : 'success');
    settingFeedback.textContent = msg;
    settingFeedback.style.display = 'block';
    setTimeout(function () {
      settingFeedback.style.display = 'none';
    }, 4000);
  }

  function updateSettingBadge(isPasswordRequired) {
    if (isPasswordRequired) {
      settingBadge.className = 'badge badge-primary';
      settingBadge.textContent = 'Password Required';
    } else {
      settingBadge.className = 'badge badge-sub';
      settingBadge.textContent = 'Phone Only';
    }
  }

  // ── Load Settings ─────────────────────────────────────
  function loadSettings() {
    Api.get('/api/settings')
      .then(function (res) {
        var settings = res.settings || {};
        var isPassReq = settings.register_with_password === 'true' || settings.register_with_password === '1';
        var isDeliveryEnabled = settings.enable_delivery_module === 'true' || settings.enable_delivery_module === '1';
        togglePasswordEl.checked = isPassReq;
        toggleDeliveryModuleEl.checked = isDeliveryEnabled;
        baseUrlInput.value = settings.smart_ordering_base_url || 'https://iq-smart-ordering.vercel.app';
        updateSettingBadge(isPassReq);
        updateSignupUrl(baseUrlInput.value);
      })
      .catch(function (err) {
        console.error('Failed to load settings:', err);
      });
  }

  function saveSettings() {
    saveSettingsBtn.disabled = true;
    var isPassReq = togglePasswordEl.checked ? 'true' : 'false';
    var isDeliveryEnabled = toggleDeliveryModuleEl.checked ? 'true' : 'false';
    var baseUrl = (baseUrlInput.value || '').trim() || 'https://iq-smart-ordering.vercel.app';

    Promise.all([
      Api.post('/api/settings', { setting_key: 'register_with_password', setting_value: isPassReq }),
      Api.post('/api/settings', { setting_key: 'smart_ordering_base_url', setting_value: baseUrl }),
      Api.post('/api/settings', { setting_key: 'enable_delivery_module', setting_value: isDeliveryEnabled }),
    ])
      .then(function () {
        saveSettingsBtn.disabled = false;
        updateSettingBadge(togglePasswordEl.checked);
        updateSignupUrl(baseUrl);
        showSettingFeedback('Settings saved successfully! Smart ordering authentication updated.', false);
      })
      .catch(function (err) {
        saveSettingsBtn.disabled = false;
        showSettingFeedback(err.message || 'Failed to save settings.', true);
      });
  }

  togglePasswordEl.addEventListener('change', function () {
    updateSettingBadge(togglePasswordEl.checked);
    saveSettings();
  });

  toggleDeliveryModuleEl.addEventListener('change', function () {
    saveSettings();
  });

  saveSettingsBtn.addEventListener('click', function () {
    saveSettings();
  });

  // ── Load Customers ────────────────────────────────────
  function loadCustomers() {
    tableHost.innerHTML = '<div class="state"><div class="spinner"></div><p>Loading customers…</p></div>';
    if (paginationHost) paginationHost.innerHTML = '';

    var url = '/api/customers/all?page=' + customersState.page + '&limit=' + customersState.limit;
    if (user.business_id) {
      url += '&business_id=' + encodeURIComponent(user.business_id);
    }
    if (customersState.search) {
      url += '&search=' + encodeURIComponent(customersState.search);
    }

    Api.get(url)
      .then(function (payload) {
        customersState.list = payload.customers || [];
        var pg = payload.pagination || {};
        customersState.total = pg.total || customersState.list.length;
        customersState.totalPages = pg.totalPages || 1;
        renderCustomers();
        updateStats();
      })
      .catch(function (err) {
        tableHost.innerHTML = '<div class="state"><h4>Error</h4><p>' + escapeHtml(err.message || 'Failed to load customers.') + '</p></div>';
      });
  }

  function updateStats() {
    var withPass = 0;
    var phoneOnly = 0;
    customersState.list.forEach(function (c) {
      if (c.has_password) withPass++;
      else phoneOnly++;
    });

    document.getElementById('stat-total').textContent = customersState.total;
    document.getElementById('stat-password').textContent = withPass;
    document.getElementById('stat-phone-only').textContent = phoneOnly;
  }

  function renderCustomers() {
    if (customersState.list.length === 0) {
      tableHost.innerHTML =
        '<div class="empty-state">' +
          '<div style="font-size:28px;margin-bottom:8px;">👥</div>' +
          '<strong>No customers found</strong>' +
          '<p style="color:var(--text-med);font-size:13px;margin-top:4px;">' +
            (customersState.search ? 'Try adjusting your search filter.' : 'Customers who register or sign in via Smart Ordering will appear here.') +
          '</p>' +
        '</div>';
      return;
    }

    var rows = customersState.list.map(function (c) {
      var dateStr = c.created_at ? new Date(c.created_at).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      }) : '—';

      var securityBadge = c.has_password
        ? '<span class="badge badge-primary">Password Set</span>'
        : '<span class="badge badge-sub">Phone Verified</span>';

      var creditsVal = parseFloat(c.credits || 0);
      var pointsVal = parseInt(c.points || 0, 10) || 0;
      var detailsParts = [];
      if (c.email) detailsParts.push(escapeHtml(c.email));
      if (c.dob) detailsParts.push('DOB: ' + escapeHtml(String(c.dob).slice(0, 10)));
      if (c.address) detailsParts.push(escapeHtml(c.address));
      var detailsHtml = detailsParts.length
        ? '<span style="color:var(--text-med);font-size:12px;">' + detailsParts.join(' · ') + '</span>'
        : '<span style="color:#94a3b8;font-size:12px;">—</span>';

      return (
        '<tr>' +
          '<td><strong>#' + escapeHtml(String(c.id)) + '</strong></td>' +
          '<td><strong style="color:var(--text);">' + escapeHtml(c.name) + '</strong></td>' +
          '<td>' + escapeHtml(c.phone) + '</td>' +
          '<td>' + detailsHtml + '</td>' +
          '<td><strong style="color:var(--green-dark);">₹' + creditsVal.toFixed(2) + '</strong></td>' +
          '<td><strong style="color:#2563eb;">' + pointsVal.toLocaleString() + ' pts</strong></td>' +
          '<td>' + securityBadge + '</td>' +
          '<td><span style="color:var(--text-med);font-size:12px;">' + escapeHtml(dateStr) + '</span></td>' +
          '<td>' +
            '<button class="btn btn-secondary btn-sm" data-action="edit" data-id="' + c.id + '" style="margin-right: 6px;">Edit</button>' +
            '<a href="customer-credits.html?search=' + encodeURIComponent(c.phone) + '" class="btn btn-sub btn-sm" style="margin-right: 6px; text-decoration: none;">' +
              'Credits' +
            '</a>' +
            '<button class="btn btn-danger btn-sm" data-action="delete" data-id="' + c.id + '" data-name="' + escapeHtml(c.name) + '">' +
              'Delete' +
            '</button>' +
          '</td>' +
        '</tr>'
      );
    }).join('');

    tableHost.innerHTML =
      '<table class="table">' +
        '<thead>' +
          '<tr>' +
            '<th>ID</th>' +
            '<th>Customer Name</th>' +
            '<th>Phone Number</th>' +
            '<th>Profile Details</th>' +
            '<th>Credits Balance</th>' +
            '<th>Points Balance</th>' +
            '<th>Security</th>' +
            '<th>Registered Date</th>' +
            '<th>Actions</th>' +
          '</tr>' +
        '</thead>' +
        '<tbody>' + rows + '</tbody>' +
      '</table>';

    tableHost.querySelectorAll('[data-action="edit"]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = Number(btn.getAttribute('data-id'));
        var cust = customersState.list.find(function (x) { return Number(x.id) === id; });
        if (cust) openEditCustomerModal(cust);
      });
    });

    tableHost.querySelectorAll('[data-action="delete"]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-id');
        var name = btn.getAttribute('data-name');
        handleDeleteCustomer(id, name);
      });
    });

    renderPagination();
  }

  function renderPagination() {
    if (!paginationHost) return;
    var total = customersState.total;
    var page = customersState.page;
    var limit = customersState.limit;
    var totalPages = customersState.totalPages || Math.ceil(total / limit) || 1;

    if (totalPages <= 1) { paginationHost.innerHTML = ''; return; }

    var from = (page - 1) * limit + 1;
    var to = Math.min(page * limit, total);

    var btns = '<button class="pagination-btn" data-page="' + (page - 1) + '"' +
      (page <= 1 ? ' disabled' : '') + '>&#8592; Prev</button>';

    for (var p = 1; p <= totalPages; p++) {
      if (p === 1 || p === totalPages || (p >= page - 2 && p <= page + 2)) {
        btns += '<button class="pagination-btn' + (p === page ? ' active' : '') + '" data-page="' + p + '">' + p + '</button>';
      } else if (p === page - 3 || p === page + 3) {
        btns += '<span class="pagination-ellipsis">…</span>';
      }
    }

    btns += '<button class="pagination-btn" data-page="' + (page + 1) + '"' +
      (page >= totalPages ? ' disabled' : '') + '>Next &#8594;</button>';

    paginationHost.innerHTML =
      '<div class="pagination-wrap">' +
        '<span class="pagination-info">Showing ' + from + '–' + to + ' of ' + total + ' customers</span>' +
        '<div class="pagination-controls">' + btns + '</div>' +
      '</div>';

    paginationHost.querySelectorAll('[data-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        var pg = parseInt(btn.getAttribute('data-page'), 10);
        if (pg < 1 || pg > totalPages) return;
        customersState.page = pg;
        loadCustomers();
      });
    });
  }

  function handleDeleteCustomer(id, name) {
    Portal.confirmAction({
      title: 'Delete Customer',
      message: 'Are you sure you want to delete customer "' + name + '" (ID #' + id + ')? This cannot be undone.',
      confirmLabel: 'Delete Customer',
      danger: true,
    }).then(function (confirmed) {
      if (!confirmed) return;
      Api.del('/api/customers/' + id)
        .then(function () {
          customersState.page = 1;
          loadCustomers();
        })
        .catch(function (err) {
          Portal.toast('Failed to delete customer: ' + (err.message || 'Unknown error'), 'error');
        });
    });
  }

  // ── Search Listener ───────────────────────────────────
  var searchDebounce = null;
  searchInput.addEventListener('input', function () {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(function () {
      customersState.search = (searchInput.value || '').trim();
      customersState.page = 1;
      loadCustomers();
    }, 300);
  });

  var editingCustomerId = null;
  var customerLocPicker = null;
  var addCustBtn = document.getElementById('add-customer-btn');
  var custForm = document.getElementById('customer-form');
  var custAlert = document.getElementById('customer-modal-alert');
  var custSaveBtn = document.getElementById('customer-modal-save');

  function showCustAlert(msg) {
    if (!custAlert) return;
    custAlert.textContent = msg;
    custAlert.classList.add('show');
  }
  function clearCustAlert() {
    if (!custAlert) return;
    custAlert.textContent = '';
    custAlert.classList.remove('show');
  }

  function openAddCustomerModal() {
    editingCustomerId = null;
    document.getElementById('customer-modal-title').textContent = 'Add Customer';
    document.getElementById('cust-name').value = '';
    document.getElementById('cust-phone').value = '';
    document.getElementById('cust-status').value = 'Active';
    document.getElementById('cust-email').value = '';
    document.getElementById('cust-dob').value = '';
    document.getElementById('cust-address').value = '';
    clearCustAlert();
    Portal.openModal('customer-modal');
    document.getElementById('cust-name').focus();
  }

  function openEditCustomerModal(c) {
    editingCustomerId = c.id;
    document.getElementById('customer-modal-title').textContent = 'Edit Customer';
    document.getElementById('cust-name').value = c.name || '';
    document.getElementById('cust-phone').value = c.phone || '';
    document.getElementById('cust-status').value = c.status || 'Active';
    document.getElementById('cust-email').value = c.email || '';
    document.getElementById('cust-dob').value = c.dob ? String(c.dob).slice(0, 10) : '';
    document.getElementById('cust-address').value = c.address || '';
    clearCustAlert();
    Portal.openModal('customer-modal');
    document.getElementById('cust-name').focus();
  }

  if (addCustBtn) addCustBtn.addEventListener('click', openAddCustomerModal);
  var cClose = document.getElementById('customer-modal-close');
  var cCancel = document.getElementById('customer-modal-cancel');
  if (cClose) cClose.addEventListener('click', function () { Portal.closeModal('customer-modal'); });
  if (cCancel) cCancel.addEventListener('click', function () { Portal.closeModal('customer-modal'); });
  Portal.bindModalDismiss('customer-modal');

  if (custForm) {
    custForm.addEventListener('submit', function (e) {
      e.preventDefault();
      clearCustAlert();
      var name = document.getElementById('cust-name').value.trim();
      var phone = document.getElementById('cust-phone').value.trim();
      var status = document.getElementById('cust-status').value || 'Active';
      var email = document.getElementById('cust-email').value.trim();
      var dob = document.getElementById('cust-dob').value.trim();
      var address = document.getElementById('cust-address').value.trim();
      if (!name) return showCustAlert('Customer name is required.');
      if (!phone) return showCustAlert('Phone number is required.');

      var payload = {
        name: name,
        phone: phone,
        status: status,
        email: email || null,
        dob: dob || null,
        address: address || null,
      };
      if (custSaveBtn) { custSaveBtn.disabled = true; custSaveBtn.textContent = 'Saving…'; }
      var req = editingCustomerId
        ? Api.put('/api/customers/' + editingCustomerId, payload)
        : Api.post('/api/customers/add', payload);

      req
        .then(function () {
          Portal.closeModal('customer-modal');
          Portal.toast(editingCustomerId ? 'Customer updated.' : 'Customer added.');
          loadCustomers();
        })
        .catch(function (err) {
          showCustAlert(err.message || 'Failed to save customer.');
        })
        .finally(function () {
          if (custSaveBtn) { custSaveBtn.disabled = false; custSaveBtn.textContent = 'Save Customer'; }
        });
    });
  }

  // Initial load
  loadSettings();
  loadCustomers();

  window.addEventListener('portal:location-change', function () {
    loadSettings();
    customersState.page = 1;
    loadCustomers();
  });
})();
