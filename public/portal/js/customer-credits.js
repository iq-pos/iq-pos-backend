/**
 * Customer Credits Management - Top-Up Transaction Listing.
 */

(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;

  var user = Portal.initPage('customer-credits');
  if (!user) return;

  // Read initial search param from URL if redirected (e.g. ?search=9876543210)
  var urlParams = new URLSearchParams(window.location.search);
  var initialSearch = urlParams.get('search') || '';

  var state = {
    list: [],
    total: 0,
    totalAmount: 0.0,
    totalPages: 1,
    page: 1,
    limit: 20,
    search: initialSearch,
  };

  var searchInput = document.getElementById('search');
  var refreshBtn = document.getElementById('btn-refresh');
  var tableHost = document.getElementById('table-host');
  var paginationHost = document.getElementById('pagination-host');
  var statTotalTxEl = document.getElementById('stat-total-tx');
  var statTotalAmountEl = document.getElementById('stat-total-amount');

  if (initialSearch && searchInput) {
    searchInput.value = initialSearch;
  }

  function formatCurrency(amount) {
    var val = parseFloat(amount || 0);
    return '₹' + val.toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  function formatDateTime(isoString) {
    if (!isoString) return '—';
    try {
      var d = new Date(isoString);
      return d.toLocaleDateString('en-IN', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });
    } catch (_) {
      return String(isoString);
    }
  }

  function getMethodBadgeClass(method) {
    var m = String(method || '').toLowerCase();
    if (m.indexOf('cash') !== -1) return 'method-badge cash';
    if (m.indexOf('card') !== -1) return 'method-badge card';
    if (m.indexOf('upi') !== -1 || m.indexOf('qr') !== -1) return 'method-badge upi';
    return 'method-badge';
  }

  // ── Load Credit Transactions ──────────────────────────────
  function loadTransactions() {
    tableHost.innerHTML =
      '<div class="state"><div class="spinner"></div><p>Loading credit top-up transactions…</p></div>';
    if (paginationHost) paginationHost.innerHTML = '';

    var url = '/api/customers/credits/transactions?page=' + state.page + '&limit=' + state.limit;
    if (state.search) {
      url += '&search=' + encodeURIComponent(state.search);
    }

    Api.get(url)
      .then(function (res) {
        state.list = res.transactions || [];
        var pg = res.pagination || {};
        state.total = pg.total !== undefined ? pg.total : state.list.length;
        state.totalPages = pg.totalPages || 1;

        var sm = res.summary || {};
        state.totalAmount = sm.total_credit_amount !== undefined ? sm.total_credit_amount : 0.0;

        renderTransactions();
        updateStats();
      })
      .catch(function (err) {
        tableHost.innerHTML =
          '<div class="state"><h4>Error Loading Transactions</h4><p>' +
          escapeHtml(err.message || 'Failed to fetch customer credit records.') +
          '</p></div>';
      });
  }

  function updateStats() {
    if (statTotalTxEl) {
      statTotalTxEl.textContent = state.total.toLocaleString('en-IN');
    }
    if (statTotalAmountEl) {
      statTotalAmountEl.textContent = formatCurrency(state.totalAmount);
    }
  }

  function renderTransactions() {
    if (state.list.length === 0) {
      tableHost.innerHTML =
        '<div class="empty-state">' +
          '<div style="font-size:32px;margin-bottom:8px;">💳</div>' +
          '<strong>No credit top-up transactions found</strong>' +
          '<p style="color:var(--text-med);font-size:13px;margin-top:4px;">' +
            (state.search
              ? 'No transactions matched your search query. Try clearing the filter.'
              : 'Customer credit top-up transactions performed via the POS will appear here.') +
          '</p>' +
        '</div>';
      return;
    }

    var rows = state.list.map(function (item) {
      var customerName = item.customer_name || 'Customer #' + item.customer_id;
      var customerPhone = item.customer_phone || '—';
      var creditAmount = formatCurrency(item.credit_amount !== undefined ? item.credit_amount : item.amount);
      var paymentMethod = item.payment_method || 'Cash';
      var txDate = formatDateTime(item.created_at);
      var locMeta = (item.location_name || item.location_id)
        ? ' · ' + escapeHtml(item.location_name || ('Loc #' + item.location_id))
        : '';

      return (
        '<tr>' +
          '<td>' +
            '<strong style="color:var(--text);font-size:14px;">' + escapeHtml(customerName) + '</strong>' +
            '<div style="font-size:11.5px;color:var(--text-med);">ID: #' + escapeHtml(String(item.customer_id)) + locMeta + '</div>' +
          '</td>' +
          '<td>' +
            '<span class="phone-text">' + escapeHtml(customerPhone) + '</span>' +
          '</td>' +
          '<td>' +
            '<span class="credit-badge">+' + escapeHtml(creditAmount) + '</span>' +
          '</td>' +
          '<td>' +
            '<span class="' + getMethodBadgeClass(paymentMethod) + '">' +
              escapeHtml(paymentMethod) +
            '</span>' +
          '</td>' +
          '<td>' +
            '<span style="color:var(--text-med);font-size:12.5px;">' + escapeHtml(txDate) + '</span>' +
          '</td>' +
        '</tr>'
      );
    }).join('');

    tableHost.innerHTML =
      '<table class="table">' +
        '<thead>' +
          '<tr>' +
            '<th>Customer Name</th>' +
            '<th>Phone Number</th>' +
            '<th>Credit Amount</th>' +
            '<th>Payment Method</th>' +
            '<th>Transaction Date</th>' +
          '</tr>' +
        '</thead>' +
        '<tbody>' + rows + '</tbody>' +
      '</table>';

    renderPagination();
  }

  function renderPagination() {
    if (!paginationHost) return;
    var total = state.total;
    var page = state.page;
    var limit = state.limit;
    var totalPages = state.totalPages || Math.ceil(total / limit) || 1;

    if (total === 0) {
      paginationHost.innerHTML = '';
      return;
    }

    var from = (page - 1) * limit + 1;
    var to = Math.min(page * limit, total);

    var prevDisabled = page <= 1 ? ' disabled' : '';
    var nextDisabled = page >= totalPages ? ' disabled' : '';

    var btns = '<button class="pagination-btn" data-page="' + (page - 1) + '"' + prevDisabled + '>&#8592; Previous</button>';

    for (var p = 1; p <= totalPages; p++) {
      if (p === 1 || p === totalPages || (p >= page - 2 && p <= page + 2)) {
        btns += '<button class="pagination-btn' + (p === page ? ' active' : '') + '" data-page="' + p + '">' + p + '</button>';
      } else if (p === page - 3 || p === page + 3) {
        btns += '<span class="pagination-ellipsis">…</span>';
      }
    }

    btns += '<button class="pagination-btn" data-page="' + (page + 1) + '"' + nextDisabled + '>Next &#8594;</button>';

    paginationHost.innerHTML =
      '<div class="pagination-wrap">' +
        '<span class="pagination-info">Showing ' + from + '–' + to + ' of ' + total + ' records (20 per page)</span>' +
        '<div class="pagination-controls">' + btns + '</div>' +
      '</div>';

    paginationHost.querySelectorAll('[data-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        var pg = parseInt(btn.getAttribute('data-page'), 10);
        if (pg < 1 || pg > totalPages || pg === state.page) return;
        state.page = pg;
        loadTransactions();
      });
    });
  }

  // ── Search & Refresh Listeners ─────────────────────────────
  var searchDebounce = null;
  if (searchInput) {
    searchInput.addEventListener('input', function () {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(function () {
        state.search = (searchInput.value || '').trim();
        state.page = 1;
        loadTransactions();
      }, 300);
    });
  }

  if (refreshBtn) {
    refreshBtn.addEventListener('click', function () {
      loadTransactions();
    });
  }

  // Initial load
  loadTransactions();

  window.addEventListener('portal:location-change', function () {
    state.page = 1;
    loadTransactions();
  });
})();
