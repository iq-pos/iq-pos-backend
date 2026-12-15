/**
 * Sales Management Controller for Admin Panel
 * Mirrors POS Sales History features: Summary Cards, Status & Date Filters,
 * Pagination, Right-Side Slide-Over Detail Drawer, and Permanent Record Deletion.
 */

(function (global) {
  'use strict';

  var Api = global.Portal.Api;
  var escapeHtml = global.Portal.escapeHtml;
  var confirmAction = global.Portal.confirmAction;

  var user = global.Portal.initPage('sales');
  if (!user) return;

  // ── State ─────────────────────────────────────────────────
  var state = {
    selectedStatus: 'All', // 'All' | 'Completed' | 'Pending' | 'Canceled'
    startDate: '',
    endDate: '',
    currentPage: 1,
    pageSize: 20,
    totalPages: 1,
    totalOrders: 0,
    orders: [],
    stats: { all: 0, completed: 0, pending: 0, cancelled: 0 },
    activeDrawerOrder: null,
  };

  // ── DOM Elements ──────────────────────────────────────────
  var elements = {
    statAll: document.getElementById('stat-count-all'),
    statCompleted: document.getElementById('stat-count-completed'),
    statPending: document.getElementById('stat-count-pending'),
    statCanceled: document.getElementById('stat-count-canceled'),
    cards: {
      All: document.getElementById('card-all'),
      Completed: document.getElementById('card-completed'),
      Pending: document.getElementById('card-pending'),
      Canceled: document.getElementById('card-canceled'),
    },
    filterStatus: document.getElementById('filter-status'),
    filterStartDate: document.getElementById('filter-start-date'),
    filterEndDate: document.getElementById('filter-end-date'),
    btnApplyFilter: document.getElementById('btn-apply-filter'),
    btnClearFilter: document.getElementById('btn-clear-filter'),
    tableBody: document.getElementById('sales-table-body'),
    tableSummaryTag: document.getElementById('table-summary-tag'),
    paginationHost: document.getElementById('pagination-host'),
    drawerBackdrop: document.getElementById('sale-drawer-backdrop'),
    drawerPanel: document.getElementById('sale-drawer-panel'),
    drawerOrderNum: document.getElementById('drawer-order-num'),
    drawerCreatedAt: document.getElementById('drawer-created-at'),
    drawerBody: document.getElementById('drawer-body'),
    btnCloseDrawer: document.getElementById('btn-close-drawer'),
    btnDrawerClose: document.getElementById('btn-drawer-close'),
    btnDrawerDelete: document.getElementById('btn-drawer-delete'),
    btnDrawerRefund: document.getElementById('btn-drawer-refund'),

    // Refund Modal Elements
    refundBackdrop: document.getElementById('refund-modal-backdrop'),
    refundModalTitle: document.getElementById('refund-modal-title'),
    refundModalSubtitle: document.getElementById('refund-modal-subtitle'),
    btnCloseRefundModal: document.getElementById('btn-close-refund-modal'),
    btnCancelRefund: document.getElementById('btn-cancel-refund'),
    btnSubmitRefund: document.getElementById('btn-submit-refund'),
    btnModePartial: document.getElementById('btn-mode-partial'),
    btnModeFull: document.getElementById('btn-mode-full'),
    refundItemsTbody: document.getElementById('refund-items-tbody'),
    refundReasonSelect: document.getElementById('refund-reason-select'),
    refundPaymentMethodSelect: document.getElementById('refund-payment-method-select'),
    refundAutoMethodBox: document.getElementById('refund-auto-method-box'),
    refundNotesBadge: document.getElementById('refund-notes-badge'),
    refundNotesInput: document.getElementById('refund-notes-input'),
    refundRestockCheck: document.getElementById('refund-restock-check'),
    refundSummaryCard: document.getElementById('refund-summary-card'),

    // Confirm Modal Elements
    confirmBackdrop: document.getElementById('confirm-refund-backdrop'),
    confirmSubtitle: document.getElementById('confirm-refund-subtitle'),
    confirmBody: document.getElementById('confirm-refund-body'),
    btnCloseConfirmModal: document.getElementById('btn-close-confirm-modal'),
    btnCancelConfirm: document.getElementById('btn-cancel-confirm'),
    btnExecuteRefund: document.getElementById('btn-execute-refund'),
  };

  // ── Refund State (Mirrors POS Frontend Flow) ─────────────
  var refundState = {
    order: null,
    items: [],
    refundMode: 'Partial',
    refundQuantities: {},
    selectedReason: 'Customer Dissatisfaction / Food Quality Issue',
    selectedPaymentMethod: 'Cash',
    paymentMethods: [],
    notes: '',
    restock: true,
    isSubmitting: false,
  };

  // ── Helpers ───────────────────────────────────────────────
  function formatMoney(amount) {
    var val = parseFloat(amount) || 0;
    return '₹' + val.toFixed(2);
  }

  function formatDateTime(val) {
    if (!val) return '—';
    var d = new Date(val);
    if (isNaN(d.getTime())) return String(val);
    return d.toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  }

  function renderStatusBadge(status) {
    var st = status || 'Pending';
    var cls = 'badge-pending';
    var label = st;

    if (st === 'Completed') {
      cls = 'badge-completed';
      label = 'COMPLETED';
    } else if (st === 'Cancelled' || st === 'Canceled') {
      cls = 'badge-cancelled';
      label = 'CANCELED';
    } else if (st === 'KitchenIn') {
      cls = 'badge-kitchenin';
      label = 'KITCHEN IN';
    } else if (st === 'Pending') {
      cls = 'badge-pending';
      label = 'PENDING';
    }

    return '<span class="badge ' + cls + '">' + escapeHtml(label) + '</span>';
  }

  function renderRefundBadge(refundStatus) {
    if (!refundStatus || refundStatus === 'No Refund') return '';
    if (refundStatus === 'Partially Refunded') {
      return '<span class="badge badge-refund-partial">PARTIAL REFUND</span>';
    }
    if (refundStatus === 'Fully Refunded') {
      return '<span class="badge badge-refund-full">REFUNDED</span>';
    }
    return '';
  }

  // ── Sync UI with State ────────────────────────────────────
  function syncCardSelection() {
    Object.keys(elements.cards).forEach(function (key) {
      var card = elements.cards[key];
      if (!card) return;
      if (key === state.selectedStatus) {
        card.classList.add('active');
      } else {
        card.classList.remove('active');
      }
    });

    if (elements.filterStatus) {
      elements.filterStatus.value = state.selectedStatus;
    }
  }

  // ── Data Fetching ─────────────────────────────────────────
  function loadStats() {
    return Api.get('/api/orders/stats')
      .then(function (res) {
        if (res && res.stats) {
          state.stats = res.stats;
          if (elements.statAll) elements.statAll.textContent = (res.stats.all || 0).toLocaleString();
          if (elements.statCompleted) elements.statCompleted.textContent = (res.stats.completed || 0).toLocaleString();
          if (elements.statPending) elements.statPending.textContent = (res.stats.pending || 0).toLocaleString();
          if (elements.statCanceled) elements.statCanceled.textContent = (res.stats.cancelled || 0).toLocaleString();
        }
      })
      .catch(function (err) {
        console.error('Failed to load order stats:', err);
      });
  }

  function fetchOrders(pageToLoad) {
    var p = pageToLoad || state.currentPage || 1;
    state.currentPage = p;

    // Show loading state in table
    elements.tableBody.innerHTML =
      '<tr><td colspan="8" class="state"><span class="emoji">⏳</span><p>Loading sales records…</p></td></tr>';

    var queryParts = [
      'page=' + encodeURIComponent(p),
      'limit=' + encodeURIComponent(state.pageSize),
    ];

    if (state.selectedStatus && state.selectedStatus !== 'All') {
      queryParts.push('status=' + encodeURIComponent(state.selectedStatus));
    }
    if (state.startDate) {
      queryParts.push('start_date=' + encodeURIComponent(state.startDate));
    }
    if (state.endDate) {
      queryParts.push('end_date=' + encodeURIComponent(state.endDate));
    }

    var qs = queryParts.join('&');

    return Api.get('/api/orders?' + qs)
      .then(function (res) {
        state.orders = res.orders || [];
        var pagination = res.pagination || {};
        state.totalOrders = pagination.total || 0;
        state.totalPages = pagination.totalPages || 1;
        state.currentPage = pagination.page || p;

        renderOrdersTable();
        renderPagination();
      })
      .catch(function (err) {
        console.error('Failed to load orders:', err);
        elements.tableBody.innerHTML =
          '<tr><td colspan="8" class="state" style="color:var(--red);"><span class="emoji">⚠️</span><p>' +
          escapeHtml(err.message || 'Failed to load sales.') + '</p></td></tr>';
      });
  }

  // ── Render Orders Table ───────────────────────────────────
  function renderOrdersTable() {
    var orders = state.orders;
    if (!orders || orders.length === 0) {
      elements.tableBody.innerHTML =
        '<tr><td colspan="8" class="state"><span class="emoji">🔍</span><p>No sales records found matching the current filters.</p></td></tr>';
      if (elements.tableSummaryTag) elements.tableSummaryTag.textContent = '0 sales found';
      return;
    }

    if (elements.tableSummaryTag) {
      elements.tableSummaryTag.textContent = state.totalOrders.toLocaleString() + ' total sales';
    }

    var html = orders.map(function (ord) {
      var orderNum = ord.order_number || ('ORD-' + ord.id);
      var createdAt = ord.created_at;
      var orderType = ord.order_type || 'QuickSale';
      var status = ord.order_status || 'Pending';
      var refundStatus = ord.refund_status || 'No Refund';
      var grandTotal = parseFloat(ord.grand_total) || 0;
      var totalRefunded = parseFloat(ord.total_refunded_amount) || 0;
      var normalDiscount = parseFloat(ord.discount_amount) || 0;
      var couponDiscount = parseFloat(ord.coupon_discount_amount) || 0;

      // Table / Customer description
      var tableCustomer = 'Quick Sale';
      if (orderType === 'DineIn') {
        tableCustomer = ord.table_name || 'Dine-In';
        if (ord.floor_name) tableCustomer += ' (' + ord.floor_name + ')';
      } else if (orderType === 'Delivery') {
        tableCustomer = ord.customer_name || 'Delivery Customer';
      } else if (ord.customer_name) {
        tableCustomer = ord.customer_name;
      }

      // Coupon / Discount cell
      var discountDisplay = '<span style="color:var(--text-light);">—</span>';
      var ordCoupons = Array.isArray(ord.applied_coupons) && ord.applied_coupons.length > 0
        ? ord.applied_coupons
        : (Array.isArray(ord.coupon_details_list) && ord.coupon_details_list.length > 0 ? ord.coupon_details_list : []);
      if (ordCoupons.length > 0) {
        var couponBadges = ordCoupons.map(function (c) {
          var cname = c.coupon_name || c.coupon_code || 'Coupon';
          var qty = parseInt(c.quantity, 10) || 1;
          return qty > 1 ? (cname + ' ×' + qty) : cname;
        }).join(', ');
        discountDisplay =
          '<div style="display:flex; flex-direction:column; gap:2px;">' +
            '<span style="font-weight:700; color:#166534; font-size:11.5px;">🏷️ ' + escapeHtml(couponBadges) + '</span>' +
            '<span style="font-size:11px; color:var(--text-med);">- ' + formatMoney(couponDiscount) + '</span>' +
          '</div>';
      } else if (ord.applied_coupon_code) {
        discountDisplay =
          '<div style="display:flex; flex-direction:column; gap:2px;">' +
            '<span style="font-weight:700; color:#166534; font-size:11.5px;">🏷️ ' + escapeHtml(ord.applied_coupon_code) + '</span>' +
            '<span style="font-size:11px; color:var(--text-med);">- ' + formatMoney(couponDiscount) + '</span>' +
          '</div>';
      } else if (normalDiscount > 0) {
        discountDisplay = '<span style="color:#dc2626; font-weight:600;">- ' + formatMoney(normalDiscount) + '</span>';
      }

      // Status badges
      var statusBadges =
        '<div style="display:flex; flex-wrap:wrap; gap:4px; align-items:center;">' +
          renderStatusBadge(status) +
          renderRefundBadge(refundStatus) +
        '</div>';

      // Total cell
      var isFullyRefunded = (refundStatus === 'Fully Refunded');
      var totalCell =
        '<div class="sales-total-col' + (isFullyRefunded ? ' strikethrough' : '') + '">' +
          formatMoney(grandTotal) +
        '</div>';

      if (totalRefunded > 0) {
        totalCell += '<div class="sales-refunded-sub">Ref: - ' + formatMoney(totalRefunded) + '</div>';
      }

      var locHtml = (ord.location_name || ord.location_id)
        ? '<div style="margin-top:3px;">' + Portal.renderLocationBadges(ord, 1) + '</div>'
        : '';

      return (
        '<tr>' +
          '<td>' +
            '<a href="javascript:void(0)" class="order-num-link" data-action="view" data-id="' + ord.id + '">' +
              '#' + escapeHtml(orderNum) +
            '</a>' +
            locHtml +
          '</td>' +
          '<td style="color:var(--text-med); font-size:13px;">' +
            escapeHtml(formatDateTime(createdAt)) +
          '</td>' +
          '<td style="font-weight:600;">' +
            escapeHtml(tableCustomer) +
          '</td>' +
          '<td>' +
            '<span class="badge-type-pill">' +
              (orderType === 'DineIn' ? 'DINE-IN' : orderType === 'Delivery' ? 'DELIVERY' : 'TAKEAWAY') +
            '</span>' +
          '</td>' +
          '<td>' + discountDisplay + '</td>' +
          '<td>' + statusBadges + '</td>' +
          '<td>' + totalCell + '</td>' +
          '<td style="text-align:center;">' +
            '<div style="display:inline-flex; gap:6px;">' +
              '<button type="button" class="btn-table-view" data-action="view" data-id="' + ord.id + '" title="View Details">' +
                '<span>👁</span> View' +
              '</button>' +
              '<button type="button" class="btn-table-delete" data-action="delete" data-id="' + ord.id + '" data-num="' + escapeHtml(orderNum) + '" title="Delete Sale">' +
                '<span>🗑</span> Delete' +
              '</button>' +
            '</div>' +
          '</td>' +
        '</tr>'
      );
    }).join('');

    elements.tableBody.innerHTML = html;
  }

  // ── Render Pagination ─────────────────────────────────────
  function pageWindow(current, total) {
    var delta = 2;
    var pages = [];
    for (var i = Math.max(1, current - delta); i <= Math.min(total, current + delta); i++) {
      pages.push(i);
    }
    if (pages[0] > 1) {
      if (pages[0] > 2) pages.unshift(-1);
      pages.unshift(1);
    }
    if (pages[pages.length - 1] < total) {
      if (pages[pages.length - 1] < total - 1) pages.push(-2);
      pages.push(total);
    }
    return pages;
  }

  function renderPagination() {
    var page = state.currentPage;
    var totalPages = state.totalPages;
    var total = state.totalOrders;

    if (total === 0 || totalPages <= 1) {
      elements.paginationHost.innerHTML =
        '<div class="pagination-wrap"><span class="pagination-info">' + total + ' orders</span></div>';
      return;
    }

    var from = (page - 1) * state.pageSize + 1;
    var to = Math.min(page * state.pageSize, total);

    var btns = '<button class="pagination-btn" data-page="' + (page - 1) + '"' +
      (page <= 1 ? ' disabled' : '') + '>&#8592; Prev</button>';

    pageWindow(page, totalPages).forEach(function (p) {
      if (p < 0) {
        btns += '<span class="pagination-ellipsis">…</span>';
      } else {
        btns += '<button class="pagination-btn' + (p === page ? ' active' : '') + '" data-page="' + p + '">' + p + '</button>';
      }
    });

    btns += '<button class="pagination-btn" data-page="' + (page + 1) + '"' +
      (page >= totalPages ? ' disabled' : '') + '>Next &#8594;</button>';

    elements.paginationHost.innerHTML =
      '<div class="pagination-wrap">' +
        '<span class="pagination-info">Showing ' + from + '–' + to + ' of ' + total + ' orders</span>' +
        '<div class="pagination-controls">' + btns + '</div>' +
      '</div>';

    elements.paginationHost.querySelectorAll('[data-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var targetPage = parseInt(this.getAttribute('data-page'), 10);
        if (targetPage && targetPage !== page && targetPage >= 1 && targetPage <= totalPages) {
          fetchOrders(targetPage);
        }
      });
    });
  }

  // ── Right-Side Slide-Over Drawer ──────────────────────────
  function openSaleDrawer(orderId) {
    elements.drawerBackdrop.classList.add('show');
    elements.drawerBody.innerHTML =
      '<div class="state"><span class="emoji">⏳</span><p>Loading sale details…</p></div>';
    elements.drawerOrderNum.textContent = 'Order Details';
    elements.drawerCreatedAt.textContent = 'Loading…';
    elements.btnDrawerDelete.disabled = true;

    Api.get('/api/orders/' + orderId)
      .then(function (res) {
        if (!res || !res.order) throw new Error('Order data not found.');
        state.activeDrawerOrder = res.order;
        renderDrawerDetails(res.order);
      })
      .catch(function (err) {
        console.error('Failed to get order details:', err);
        elements.drawerBody.innerHTML =
          '<div class="state" style="color:var(--red);"><span class="emoji">⚠️</span><p>' +
          escapeHtml(err.message || 'Failed to load order details.') + '</p></div>';
      });
  }

  function closeSaleDrawer() {
    elements.drawerBackdrop.classList.remove('show');
    state.activeDrawerOrder = null;
  }

  function renderDrawerDetails(order) {
    var orderNum = order.order_number || ('ORD-' + order.id);
    var createdAt = order.created_at;
    var status = order.order_status || 'Pending';
    var refundStatus = order.refund_status || 'No Refund';
    var orderType = order.order_type || 'QuickSale';
    var paymentMethod = order.payment_method || '—';
    var cashier = order.username || 'System';

    var items = order.items || [];
    var refunds = order.refunds || [];

    var subtotal = parseFloat(order.subtotal) || 0;
    var normalDiscount = parseFloat(order.discount_amount) || 0;
    var couponDiscount = parseFloat(order.coupon_discount_amount) || 0;
    var taxAmount = parseFloat(order.tax_amount) || 0;
    var taxPct = parseFloat(order.tax_percentage) || 0;
    var roundOff = parseFloat(order.round_off_amount) || 0;
    var grandTotal = parseFloat(order.grand_total) || 0;
    var totalRefunded = parseFloat(order.total_refunded_amount) || 0;
    var netTotal = Math.max(0, grandTotal - totalRefunded);

    elements.drawerOrderNum.textContent = 'Order #' + orderNum;
    elements.drawerCreatedAt.textContent = formatDateTime(createdAt);
    elements.btnDrawerDelete.disabled = false;
    elements.btnDrawerDelete.setAttribute('data-id', order.id);
    elements.btnDrawerDelete.setAttribute('data-num', orderNum);

    // Refund Button in Drawer Top Header (Right side of Order ID)
    if (elements.btnDrawerRefund) {
      if (status === 'Completed') {
        elements.btnDrawerRefund.style.display = 'inline-flex';
        elements.btnDrawerRefund.setAttribute('data-id', order.id);
        if (refundStatus === 'Fully Refunded') {
          elements.btnDrawerRefund.disabled = true;
          elements.btnDrawerRefund.classList.add('disabled');
          elements.btnDrawerRefund.innerHTML = '<span>✓</span> Fully Refunded';
          elements.btnDrawerRefund.title = 'Order has already been fully refunded';
        } else {
          elements.btnDrawerRefund.disabled = false;
          elements.btnDrawerRefund.classList.remove('disabled');
          elements.btnDrawerRefund.innerHTML = '<span>↩️</span> Refund';
          elements.btnDrawerRefund.title = 'Process refund for this order';
        }
      } else {
        elements.btnDrawerRefund.style.display = 'none';
      }
    }

    // Meta box
    var locationDesc = 'Quick Sale · Takeaway';
    if (orderType === 'DineIn') {
      locationDesc = 'Dine-In';
      if (order.floor_name) locationDesc += ' · ' + order.floor_name;
      if (order.table_name) locationDesc += ' · ' + order.table_name;
    } else if (orderType === 'Delivery') {
      locationDesc = 'Food Delivery';
      if (order.delivery_partner_name) locationDesc += ' · Rider: ' + order.delivery_partner_name;
    }

    var metaHtml =
      '<div class="drawer-meta-box">' +
        '<div class="drawer-meta-row">' +
          '<div style="display:flex; align-items:center; gap:6px;">' +
            renderStatusBadge(status) +
            renderRefundBadge(refundStatus) +
          '</div>' +
          '<span style="font-weight:600; color:var(--text-med); font-size:12px;">' + escapeHtml(formatDateTime(createdAt)) + '</span>' +
        '</div>' +
        '<div class="drawer-meta-row">' +
          '<span style="font-weight:600; color:var(--text);">' + escapeHtml(locationDesc) + '</span>' +
          '<span class="badge" style="background:#f0fdf4; color:#166534; border-color:#bbf7d0; font-weight:700;">' +
            '💳 ' + escapeHtml(paymentMethod) +
          '</span>' +
        '</div>' +
        '<div class="drawer-meta-row" style="font-size:12px; color:var(--text-med);">' +
          '<span>Billed by: <strong>' + escapeHtml(cashier) + '</strong>' +
            (order.terminal_name ? ' (' + escapeHtml(order.terminal_name) + ')' : '') +
          '</span>' +
          (order.customer_name ? '<span>Customer: <strong>' + escapeHtml(order.customer_name) + '</strong></span>' : '') +
        '</div>' +
        (orderType === 'Delivery'
          ? '<div class="drawer-meta-row" style="font-size:12px; color:var(--text); margin-top:4px; flex-wrap:wrap; gap:8px;">' +
              (order.delivery_address ? '<span>Address: <strong>' + escapeHtml(order.delivery_address) + '</strong></span>' : '') +
              (order.delivery_partner_name
                ? '<span>Partner: <strong>' + escapeHtml(order.delivery_partner_name) + '</strong>' +
                    (order.delivery_partner_phone ? ' (' + escapeHtml(order.delivery_partner_phone) + ')' : '') + '</span>'
                : '') +
            '</div>'
          : '') +
      '</div>';

    // Items list
    var itemsHtml = '<div class="drawer-section-title">Items (' + items.length + ')</div><div class="drawer-items-wrap">';
    if (items.length === 0) {
      itemsHtml += '<div style="padding:14px; text-align:center; color:var(--text-light); font-size:13px;">No item details available.</div>';
    } else {
      itemsHtml += items.map(function (it) {
        var rawName = it.product_name || 'Product';
        var nameLines = rawName.split('\n');
        var mainName = nameLines[0];
        var subLines = nameLines.slice(1);
        var qty = parseInt(it.quantity, 10) || 1;
        var refundedQty = parseInt(it.refunded_quantity, 10) || 0;
        var price = parseFloat(it.price) || 0;
        var total = parseFloat(it.total) || (qty * price);
        var isItemRefunded = refundedQty > 0;

        return (
          '<div class="drawer-item-row">' +
            '<div class="drawer-item-info">' +
              '<div class="drawer-item-name' + (isItemRefunded ? ' refunded' : '') + '">' +
                escapeHtml(mainName) +
                (isItemRefunded ? ' <span style="font-size:11px; font-weight:700; color:#b45309;">(Refunded x' + refundedQty + ')</span>' : '') +
              '</div>' +
              (subLines.length > 0 ? '<div class="drawer-item-sub">' + escapeHtml(subLines.join(' • ')) + '</div>' : '') +
            '</div>' +
            '<div class="drawer-item-math">' +
              '<div class="drawer-item-qty">x' + qty + '</div>' +
              '<div class="drawer-item-total">' + formatMoney(total) + '</div>' +
            '</div>' +
          '</div>'
        );
      }).join('');
    }
    itemsHtml += '</div>';

    // Coupon banner if applied
    var couponHtml = '';
    var drawerCoupons = Array.isArray(order.applied_coupons) && order.applied_coupons.length > 0
      ? order.applied_coupons
      : (Array.isArray(order.coupon_details_list) && order.coupon_details_list.length > 0 ? order.coupon_details_list : []);
    if (drawerCoupons.length > 0) {
      couponHtml = drawerCoupons.map(function (c) {
        var cCode = c.coupon_code || '';
        var cName = c.coupon_name || 'Coupon Discount';
        var qty = parseInt(c.quantity, 10) || 1;
        var modeLabel = (c.deduction_mode === 'after_gst' || (c.coupon_type && c.coupon_type !== 'Discount'))
          ? 'Applied After GST'
          : 'Applied Before GST';
        var amt = parseFloat(c.actual_discount_amount) || 0;
        return (
          '<div class="drawer-coupon-box" style="margin-bottom:6px;">' +
            '<div class="drawer-coupon-info">' +
              (cCode ? '<span class="drawer-coupon-code">' + escapeHtml(cCode) + '</span>' : '') +
              '<div>' +
                '<div style="font-weight:700; color:#166534;">' + escapeHtml(cName) + (qty > 1 ? ' ×' + qty : '') + '</div>' +
                '<div style="font-size:11px; color:#15803d;">' + escapeHtml(modeLabel) + '</div>' +
              '</div>' +
            '</div>' +
            '<div style="font-weight:800; color:#166534; font-size:14px;">- ' + formatMoney(amt) + '</div>' +
          '</div>'
        );
      }).join('');
    } else if (order.applied_coupon_code || order.coupon_details) {
      var cCode = order.applied_coupon_code || (order.coupon_details && order.coupon_details.coupon_code) || '';
      var cName = (order.coupon_details && order.coupon_details.coupon_name) || 'Coupon Discount';
      var cMode = order.coupon_deduction_mode === 'after_gst' ? 'Applied After GST' : 'Applied Before GST';
      couponHtml =
        '<div class="drawer-coupon-box">' +
          '<div class="drawer-coupon-info">' +
            '<span class="drawer-coupon-code">' + escapeHtml(cCode) + '</span>' +
            '<div>' +
              '<div style="font-weight:700; color:#166534;">' + escapeHtml(cName) + '</div>' +
              '<div style="font-size:11px; color:#15803d;">' + escapeHtml(cMode) + '</div>' +
            '</div>' +
          '</div>' +
          '<div style="font-weight:800; color:#166534; font-size:14px;">- ' + formatMoney(couponDiscount) + '</div>' +
        '</div>';
    }

    // Financial breakdown
    var taxLabel = taxPct > 0 ? ('Tax / GST (' + taxPct + '%)') : 'Tax / GST';
    var origTaxBk = Array.isArray(order.original_tax_breakdown) && order.original_tax_breakdown.length > 0
      ? order.original_tax_breakdown
      : (Array.isArray(order.tax_breakdown) ? order.tax_breakdown : []);
    var breakdownHtml =
      '<div class="drawer-breakdown-card">' +
        '<div class="breakdown-row">' +
          '<span>Subtotal</span>' +
          '<span class="val">' + formatMoney(subtotal) + '</span>' +
        '</div>' +
        (orderType === 'Delivery' && parseFloat(order.delivery_fee) > 0
          ? '<div class="breakdown-row"><span>Delivery Fee</span><span class="val">+ ' + formatMoney(parseFloat(order.delivery_fee) || 0) + '</span></div>'
          : '');

    if (normalDiscount > 0) {
      breakdownHtml +=
        '<div class="breakdown-row discount-row">' +
          '<span>Discount</span>' +
          '<span class="val">- ' + formatMoney(normalDiscount) + '</span>' +
        '</div>';
    }

    if (couponDiscount > 0) {
      breakdownHtml +=
        '<div class="breakdown-row" style="color:#166534;">' +
          '<span>Coupon Discount</span>' +
          '<span class="val" style="color:#166534;">- ' + formatMoney(couponDiscount) + '</span>' +
        '</div>';
    }

    var hasDetailedOrigTax = origTaxBk.length > 0 && (origTaxBk.length > 1 || origTaxBk.some(function (t) { return !t.is_default || t.tax_source === 'product_wise'; }));
    if (hasDetailedOrigTax) {
      origTaxBk.forEach(function (t) {
        var tAmt = parseFloat(t.tax_amount) || 0;
        var tPct = parseFloat(t.percentage);
        var pctText = isFinite(tPct) && tPct > 0
          ? ' (' + parseFloat(tPct.toFixed(4)) + '%)'
          : (t.tax_source === 'product_wise' ? ' (0% Exempt)' : '');
        var label = (t.name || 'Tax') + pctText;
        breakdownHtml +=
          '<div class="breakdown-row">' +
            '<span>' + escapeHtml(label) + '</span>' +
            '<span class="val">+ ' + formatMoney(tAmt) + '</span>' +
          '</div>';
      });
    } else if (taxAmount > 0) {
      breakdownHtml +=
        '<div class="breakdown-row">' +
          '<span>' + escapeHtml(taxLabel) + '</span>' +
          '<span class="val">+ ' + formatMoney(taxAmount) + '</span>' +
        '</div>';
    }

    if (roundOff !== 0) {
      var roundSign = roundOff > 0 ? '+ ' : '- ';
      breakdownHtml +=
        '<div class="breakdown-row">' +
          '<span>Round Off</span>' +
          '<span class="val">' + roundSign + formatMoney(Math.abs(roundOff)) + '</span>' +
        '</div>';
    }

    breakdownHtml +=
        '<div class="breakdown-row grand-total-row">' +
          '<span>Grand Total</span>' +
          '<span class="val">' + formatMoney(grandTotal) + '</span>' +
        '</div>';

    if (totalRefunded > 0) {
      breakdownHtml +=
        '<div class="breakdown-row refunded-row" style="margin-top:4px;">' +
          '<span>Refunded Amount</span>' +
          '<span class="val">- ' + formatMoney(totalRefunded) + '</span>' +
        '</div>' +
        '<div class="breakdown-row net-total-row">' +
          '<span>Net Amount</span>' +
          '<span class="val">' + formatMoney(netTotal) + '</span>' +
        '</div>';
    }

    // Remaining Summary After Refund (if partial refund)
    if (order.remaining_summary && totalRefunded > 0) {
      var rem = order.remaining_summary;
      var remTaxBk = Array.isArray(order.remaining_tax_breakdown) ? order.remaining_tax_breakdown : [];
      var hasDetailedRemTax = remTaxBk.length > 0 && (remTaxBk.length > 1 || remTaxBk.some(function (t) { return !t.is_default || t.tax_source === 'product_wise'; }));
      var remTaxHtml = '';
      if (hasDetailedRemTax) {
        remTaxBk.forEach(function (t) {
          var tPct = parseFloat(t.percentage);
          var remPctText = isFinite(tPct) && tPct > 0
            ? ' (' + parseFloat(tPct.toFixed(4)) + '%)'
            : (t.tax_source === 'product_wise' ? ' (0% Exempt)' : '');
          var label = 'Rem. ' + (t.name || 'Tax') + remPctText;
          remTaxHtml += '<div class="breakdown-row" style="font-size:12px;"><span>' + escapeHtml(label) + '</span><span class="val">+ ' + formatMoney(t.tax_amount) + '</span></div>';
        });
      } else if (rem.tax_amount > 0) {
        remTaxHtml = '<div class="breakdown-row" style="font-size:12px;"><span>Rem. Tax</span><span class="val">+ ' + formatMoney(rem.tax_amount) + '</span></div>';
      }
      var remRo = parseFloat(rem.round_off_amount) || 0;
      var remPayable = rem.payable_amount !== undefined ? rem.payable_amount : rem.final_total;
      var remOrigAmt = rem.original_amount !== undefined ? rem.original_amount : remPayable;
      var hasRemRo = Math.abs(remRo) > 0.0001;
      var remRoType = order.round_off_type || (remRo > 0 ? 'Round Up' : 'Round Down');
      var remRoundOffHtml = '';
      if (hasRemRo) {
        var remRoSign = remRo > 0 ? '+ ' : '- ';
        remRoundOffHtml =
          '<div class="breakdown-row" style="font-size:12px;"><span>Rem. Total</span><span class="val">' + formatMoney(remOrigAmt) + '</span></div>' +
          '<div class="breakdown-row" style="font-size:12px;"><span>Rem. Round-Off (' + escapeHtml(remRoType) + ')</span><span class="val">' + remRoSign + formatMoney(Math.abs(remRo)) + '</span></div>';
      }
      breakdownHtml +=
        '<div class="remaining-summary-box">' +
          '<div class="title">Remaining Order Summary After Refund</div>' +
          '<div class="breakdown-row" style="font-size:12px;"><span>Rem. Subtotal</span><span class="val">' + formatMoney(rem.subtotal) + '</span></div>' +
          (rem.discount_amount > 0 ? '<div class="breakdown-row discount-row" style="font-size:12px;"><span>Rem. Discount</span><span class="val">- ' + formatMoney(rem.discount_amount) + '</span></div>' : '') +
          (rem.coupon_amount > 0 ? '<div class="breakdown-row" style="font-size:12px;"><span>Rem. Coupon</span><span class="val">- ' + formatMoney(rem.coupon_amount) + '</span></div>' : '') +
          remTaxHtml +
          remRoundOffHtml +
          '<div class="breakdown-row" style="font-size:13px; font-weight:700; color:var(--text); margin-top:3px; padding-top:4px; border-top:1px dashed #cbd5e1;"><span>' + (hasRemRo ? 'Rem. Payable Amount' : 'Rem. Final Total') + '</span><span class="val" style="color:#166534;">' + formatMoney(remPayable) + '</span></div>' +
        '</div>';
    }

    breakdownHtml += '</div>';

    // Refunds history list if any
    var refundsHtml = '';
    if (refunds.length > 0) {
      refundsHtml = '<div class="drawer-section-title">Refund Transactions (' + refunds.length + ')</div><div>';
      refundsHtml += refunds.map(function (rf) {
        var rfNum = rf.refund_number || 'REF';
        var rfAmt = parseFloat(rf.refund_total_amount) || 0;
        var rfReason = rf.refund_reason || 'Customer refund';
        var rfDate = formatDateTime(rf.created_at);
        var rfMethod = rf.refund_payment_method || 'Cash';
        var rfBk = rf.refund_breakdown;
        if (typeof rfBk === 'string' && rfBk.trim()) {
          try { rfBk = JSON.parse(rfBk); } catch (_) { rfBk = null; }
        }
        var rfDestStr = '';
        if (rfBk && Array.isArray(rfBk.destinations) && rfBk.destinations.length > 0) {
          rfDestStr = rfBk.destinations.filter(function (d) { return (parseFloat(d.amount) || 0) > 0; }).map(function (d) {
            return escapeHtml(d.refund_method || d.method || 'Cash') + ' Refund: ' + formatMoney(d.amount);
          }).join(' · ');
        }

        var rfTaxBk = Array.isArray(rf.refund_tax_breakdown) ? rf.refund_tax_breakdown : [];
        var rfTaxStr = rfTaxBk.filter(function (t) { return (parseFloat(t.tax_amount) || 0) > 0; }).map(function (t) {
          var p = parseFloat(t.percentage);
          return escapeHtml(t.name || 'Tax') + (isFinite(p) && p > 0 ? ' (' + parseFloat(p.toFixed(4)) + '%)' : '') + ': -' + formatMoney(t.tax_amount);
        }).join(' · ');

        return (
          '<div class="drawer-refund-item">' +
            '<div class="drawer-refund-item-head">' +
              '<span>' + escapeHtml(rfNum) + '</span>' +
              '<span style="color:#b45309;">- ' + formatMoney(rfAmt) + '</span>' +
            '</div>' +
            '<div style="color:var(--text); margin-bottom:2px;">Reason: ' + escapeHtml(rfReason) + '</div>' +
            (rfDestStr ? '<div style="font-size:11px; font-weight:600; color:#15803d; margin-bottom:3px;">' + rfDestStr + '</div>' : '') +
            (rfTaxStr ? '<div style="font-size:11px; color:#0284c7; margin-bottom:3px;">Tax Refunded: ' + rfTaxStr + '</div>' : '') +
            '<div style="display:flex; justify-content:space-between; font-size:11px; color:var(--text-med);">' +
              '<span>Method: ' + escapeHtml(rfMethod) + '</span>' +
              '<span>' + escapeHtml(rfDate) + '</span>' +
            '</div>' +
          '</div>'
        );
      }).join('');
      refundsHtml += '</div>';
    }

    elements.drawerBody.innerHTML =
      metaHtml +
      itemsHtml +
      (couponHtml ? couponHtml : '') +
      breakdownHtml +
      (refundsHtml ? refundsHtml : '');
  }

  // ── Delete Order Action ───────────────────────────────────
  function handleDeleteSale(orderId, orderNum) {
    var displayNum = orderNum || ('ORD-' + orderId);
    var knownOrd = (state.activeDrawerOrder && Number(state.activeDrawerOrder.id) === Number(orderId))
      ? state.activeDrawerOrder
      : state.orders.find(function (o) { return Number(o.id) === Number(orderId); });
    var orderLocOpts = (knownOrd && knownOrd.location_id) ? { locationId: knownOrd.location_id } : undefined;

    confirmAction({
      title: 'Delete Sale Record',
      message: 'Are you sure you want to permanently delete sale #' + displayNum + '? This will completely remove this order and all associated items, coupons, and refund records from the database. This action cannot be undone.',
      danger: true,
      confirmLabel: 'Delete Sale',
    }).then(function (confirmed) {
      if (!confirmed) return;

      Api.del('/api/orders/' + orderId, orderLocOpts)
        .then(function (res) {
          closeSaleDrawer();
          loadStats();
          fetchOrders(state.currentPage);
        })
        .catch(function (err) {
          alert('Failed to delete sale: ' + (err.message || 'Unknown error'));
        });
    });
  }

  // ── Refund Management (Mirrors POS Frontend Refund Flow) ────

  function closeRefundModal() {
    if (elements.refundBackdrop) {
      elements.refundBackdrop.classList.remove('show');
    }
    refundState.order = null;
    refundState.items = [];
    refundState.refundQuantities = {};
    refundState.isSubmitting = false;
  }

  function closeConfirmModal() {
    if (elements.confirmBackdrop) {
      elements.confirmBackdrop.classList.remove('show');
    }
  }

  function syncModePickerUI() {
    if (elements.btnModePartial) {
      if (refundState.refundMode === 'Partial') {
        elements.btnModePartial.classList.add('active');
      } else {
        elements.btnModePartial.classList.remove('active');
      }
    }
    if (elements.btnModeFull) {
      if (refundState.refundMode === 'Full') {
        elements.btnModeFull.classList.add('active');
      } else {
        elements.btnModeFull.classList.remove('active');
      }
    }
  }

  function syncNotesBadge() {
    if (!elements.refundNotesBadge) return;
    if (refundState.selectedReason === 'Other') {
      elements.refundNotesBadge.textContent = 'REQUIRED FOR OTHER';
      elements.refundNotesBadge.className = 'notes-badge badge-req';
    } else {
      elements.refundNotesBadge.textContent = 'OPTIONAL';
      elements.refundNotesBadge.className = 'notes-badge badge-opt';
    }
  }

  function normalizePortalMethod(m) {
    var raw = String(m || '').trim();
    var low = raw.toLowerCase();
    if (!raw || low === 'cash') return 'Cash';
    if (low === 'credits' || low === 'credit' || low === 'customer credits' || low === 'credit balance') return 'Credits';
    if (low === 'points' || low === 'point' || low === 'customer points' || low === 'loyalty points') return 'Points';
    return raw;
  }

  function mapPortalSourceToRefundDest(src) {
    var norm = normalizePortalMethod(src);
    return (norm === 'Credits' || norm === 'Points') ? 'Credits' : norm;
  }

  function computePortalRefundPlan(order, currentRefundTotal, isAllRefunded) {
    var round2 = (window.RefundCalculator && window.RefundCalculator.round2)
      ? window.RefundCalculator.round2
      : function (v) { return Math.round(((Number(v) || 0) + Number.EPSILON) * 100) / 100; };

    var origLines = [];
    var rawLines = (Array.isArray(order.original_payments) && order.original_payments.length > 0)
      ? order.original_payments
      : (Array.isArray(order.order_payments) && order.order_payments.length > 0)
        ? order.order_payments
        : (Array.isArray(order.split_payments) ? order.split_payments : []);

    rawLines.forEach(function (l) {
      var amt = round2(parseFloat(l.amount) || 0);
      if (amt > 0) {
        origLines.push({
          payment_method: normalizePortalMethod(l.payment_method || l.method || 'Cash'),
          amount: amt,
        });
      }
    });
    if (origLines.length === 0) {
      var single = normalizePortalMethod(order.payment_method || 'Cash');
      var payAmt = round2(parseFloat(order.payable_amount) > 0 ? parseFloat(order.payable_amount) : (parseFloat(order.grand_total) || 0));
      origLines.push({ payment_method: single === 'Split' ? 'Cash' : single, amount: payAmt });
    }

    var destMap = {};
    var destOrder = [];
    origLines.forEach(function (l) {
      var dest = mapPortalSourceToRefundDest(l.payment_method);
      var key = dest.toLowerCase();
      if (!destMap[key]) {
        destMap[key] = { refund_method: dest, original_amount: 0 };
        destOrder.push(destMap[key]);
      }
      destMap[key].original_amount = round2(destMap[key].original_amount + l.amount);
    });

    var hasLoyalty = origLines.some(function (l) {
      return l.payment_method === 'Credits' || l.payment_method === 'Points';
    });
    var mode = 'standard';
    if (hasLoyalty && destOrder.length === 1 && destOrder[0].refund_method === 'Credits') {
      mode = 'credits_only';
    } else if (destOrder.length > 1) {
      mode = 'forced_split';
    }

    var priorMap = {};
    if (order.already_refunded_by_method && typeof order.already_refunded_by_method === 'object') {
      Object.keys(order.already_refunded_by_method).forEach(function (k) {
        priorMap[normalizePortalMethod(k).toLowerCase()] = round2(parseFloat(order.already_refunded_by_method[k]) || 0);
      });
    }
    var origTotalPaid = round2(destOrder.reduce(function (s, d) { return s + d.original_amount; }, 0));
    var priorTotal = round2(parseFloat(order.total_refunded_amount) || 0);
    var refundAmt = round2(Math.max(0, Number(currentRefundTotal) || 0));

    var preview = [];
    if (mode === 'standard') {
      preview.push({
        refund_method: normalizePortalMethod(refundState.selectedPaymentMethod || 'Cash'),
        original_amount: origTotalPaid,
        amount: refundAmt,
      });
    } else if (mode === 'credits_only') {
      preview.push({
        refund_method: 'Credits',
        original_amount: origTotalPaid,
        amount: refundAmt,
      });
    } else {
      var cumAfter = round2(priorTotal + refundAmt);
      var remCaps = [];
      destOrder.forEach(function (d) {
        var prior = round2(priorMap[d.refund_method.toLowerCase()] || 0);
        var remCap = round2(Math.max(0, d.original_amount - prior));
        var ratio = origTotalPaid > 0 ? (d.original_amount / origTotalPaid) : 0;
        var targetCum = isAllRefunded ? d.original_amount : round2(cumAfter * ratio);
        var curr = Math.min(Math.max(round2(targetCum - prior), 0), remCap);
        remCaps.push(remCap);
        preview.push({
          refund_method: d.refund_method,
          original_amount: d.original_amount,
          amount: curr,
        });
      });

      var sumAmt = round2(preview.reduce(function (s, p) { return s + p.amount; }, 0));
      var delta = round2(refundAmt - sumAmt);
      for (var i = preview.length - 1; i >= 0 && Math.abs(delta) > 0.0001; i--) {
        if (delta > 0) {
          var room = round2(Math.max(0, remCaps[i] - preview[i].amount));
          var add = Math.min(delta, room);
          if (add > 0) {
            preview[i].amount = round2(preview[i].amount + add);
            delta = round2(delta - add);
          }
        } else {
          var sub = Math.min(Math.abs(delta), preview[i].amount);
          if (sub > 0) {
            preview[i].amount = round2(preview[i].amount - sub);
            delta = round2(delta + sub);
          }
        }
      }
      if (delta > 0.0001 && preview.length > 0) {
        var idx = preview.findIndex(function (p) { return p.refund_method !== 'Credits'; });
        var target = idx >= 0 ? idx : (preview.length - 1);
        preview[target].amount = round2(preview[target].amount + delta);
      }
    }

    var active = preview.filter(function (p) { return p.amount > 0; });
    var creditsRestored = round2(preview.filter(function (p) { return p.refund_method === 'Credits'; }).reduce(function (s, p) { return s + p.amount; }, 0));
    var cashAmt = round2(preview.filter(function (p) { return p.refund_method === 'Cash'; }).reduce(function (s, p) { return s + p.amount; }, 0));
    var summaryMethod = mode === 'credits_only'
      ? 'Credits'
      : (mode === 'standard'
          ? (preview[0] ? preview[0].refund_method : 'Cash')
          : (active.length === 1 ? active[0].refund_method : 'Split'));

    return {
      mode: mode,
      preview: preview,
      active: active,
      creditsRestored: creditsRestored,
      cashAmount: cashAmt,
      summaryMethod: summaryMethod,
    };
  }

  function renderRefundPaymentMethodSection(plan, netRefund) {
    if (!elements.refundPaymentMethodSelect || !elements.refundAutoMethodBox) return;
    if (!plan || plan.mode === 'standard') {
      elements.refundPaymentMethodSelect.style.display = '';
      elements.refundAutoMethodBox.style.display = 'none';
      elements.refundAutoMethodBox.innerHTML = '';
      return;
    }

    elements.refundPaymentMethodSelect.style.display = 'none';
    elements.refundAutoMethodBox.style.display = 'block';
    refundState.selectedPaymentMethod = plan.summaryMethod;

    if (plan.mode === 'credits_only') {
      elements.refundAutoMethodBox.innerHTML =
        '<div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:8px; padding:9px 12px;">' +
          '<div style="display:flex; justify-content:space-between; align-items:center; font-weight:700; font-size:13px; color:#15803d;">' +
            '<span>💳 Credits Refund</span>' +
            '<span>' + formatMoney(netRefund) + '</span>' +
          '</div>' +
          '<div style="font-size:11px; color:#166534; margin-top:3px;">Returned directly to customer Credits balance (Points are not restored).</div>' +
        '</div>';
    } else {
      var rowsHtml = plan.preview.map(function (d) {
        var color = d.refund_method === 'Credits' ? '#15803d' : 'var(--text)';
        return (
          '<div style="display:flex; justify-content:space-between; font-size:12px; padding:2px 0;">' +
            '<span style="font-weight:600; color:var(--text);">' + escapeHtml(d.refund_method) + ' Refund (Paid ' + formatMoney(d.original_amount) + ')</span>' +
            '<span style="font-weight:800; color:' + color + ';">' + formatMoney(d.amount) + '</span>' +
          '</div>'
        );
      }).join('');
      elements.refundAutoMethodBox.innerHTML =
        '<div style="background:#f8fafc; border:1px solid #cbd5e1; border-radius:8px; padding:9px 12px;">' +
          rowsHtml +
          '<div style="font-size:10.5px; color:#64748b; margin-top:4px;">Proportional split from original payment breakdown (Points → Credits).</div>' +
        '</div>';
    }
  }

  function populatePaymentMethodDropdown() {
    if (!elements.refundPaymentMethodSelect) return;
    var methods = refundState.paymentMethods;
    if (!methods || methods.length === 0) {
      elements.refundPaymentMethodSelect.innerHTML = '<option value="Cash">Cash</option>';
      return;
    }
    var html = methods.map(function (m) {
      var sel = (m.toLowerCase() === (refundState.selectedPaymentMethod || '').toLowerCase()) ? ' selected' : '';
      return '<option value="' + escapeHtml(m) + '"' + sel + '>' + escapeHtml(m) + '</option>';
    }).join('');
    elements.refundPaymentMethodSelect.innerHTML = html;
  }

  function getSelectedRefundUnits() {
    var total = 0;
    Object.keys(refundState.refundQuantities).forEach(function (id) {
      total += (refundState.refundQuantities[id] || 0);
    });
    return total;
  }

  function getSelectedRefundSubtotal() {
    var sub = 0;
    refundState.items.forEach(function (it) {
      var q = refundState.refundQuantities[it.id] || 0;
      var p = parseFloat(it.price) || 0;
      sub += q * p;
    });
    return window.RefundCalculator ? window.RefundCalculator.round2(sub) : Math.round(sub * 100) / 100;
  }

  function isFinishingAllItems() {
    var items = refundState.items;
    if (!items || items.length === 0) return false;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var qty = parseInt(it.quantity, 10) || 0;
      var refQty = parseInt(it.refunded_quantity, 10) || 0;
      var curRef = refundState.refundQuantities[it.id] || 0;
      if (refQty + curRef < qty) {
        return false;
      }
    }
    return true;
  }

  function renderRefundItemsTable() {
    var items = refundState.items;
    if (!items || items.length === 0) {
      elements.refundItemsTbody.innerHTML =
        '<tr><td colspan="5" class="state"><span class="emoji">📦</span><p>No refundable items available for this order.</p></td></tr>';
      return;
    }

    var isFullMode = (refundState.refundMode === 'Full');

    var html = items.map(function (it) {
      var id = it.id;
      var rawName = it.product_name || 'Product';
      var nameLines = rawName.split('\n');
      var mainName = nameLines[0];
      var subLines = nameLines.slice(1);
      var price = parseFloat(it.price) || 0;
      var origQty = parseInt(it.quantity, 10) || 0;
      var refQty = parseInt(it.refunded_quantity, 10) || 0;
      var remQty = parseInt(it.remaining_quantity, 10) || 0;
      var selectedQty = refundState.refundQuantities[id] || 0;
      var isFullyRefunded = (remQty <= 0);

      var stepperHtml = '';
      if (isFullyRefunded) {
        stepperHtml =
          '<span class="badge" style="background:#f1f5f9; color:#94a3b8; font-size:10px; font-weight:700;">Refunded</span>';
      } else {
        var minusDisabled = isFullMode || selectedQty <= 0;
        var plusDisabled = isFullMode || selectedQty >= remQty;
        stepperHtml =
          '<div class="refund-stepper">' +
            '<button type="button" class="stepper-btn" data-stepper-item="' + id + '" data-delta="-1"' + (minusDisabled ? ' disabled' : '') + ' title="Decrease">−</button>' +
            '<span class="stepper-val' + (selectedQty > 0 ? ' active-qty' : '') + '" id="stepper-val-' + id + '">' + selectedQty + '</span>' +
            '<button type="button" class="stepper-btn" data-stepper-item="' + id + '" data-delta="1"' + (plusDisabled ? ' disabled' : '') + ' title="Increase">+</button>' +
          '</div>';
      }

      return (
        '<tr data-item-id="' + id + '">' +
          '<td>' +
            '<div class="' + (isFullyRefunded ? 'item-refunded-line' : '') + '" style="font-weight:700; color:var(--text);">' +
              escapeHtml(mainName) +
            '</div>' +
            (subLines.length > 0 ? '<div style="font-size:10.5px; color:var(--text-med); margin-top:2px;">' + escapeHtml(subLines.join(' • ')) + '</div>' : '') +
          '</td>' +
          '<td style="text-align:right; font-weight:600; color:var(--text);">' +
            formatMoney(price) +
          '</td>' +
          '<td style="text-align:center; font-size:12px; color:var(--text-med);">' +
            origQty + ' / ' + refQty +
          '</td>' +
          '<td style="text-align:center;">' +
            (isFullyRefunded
              ? '<span style="color:#94a3b8; font-size:12px;">0</span>'
              : '<span style="color:#10b981; font-weight:700; font-size:12px;">' + remQty + '</span>') +
          '</td>' +
          '<td style="text-align:center;">' +
            stepperHtml +
          '</td>' +
        '</tr>'
      );
    }).join('');

    elements.refundItemsTbody.innerHTML = html;
  }

  function getSelectedRefundItemsList() {
    var out = [];
    var qtyMap = refundState.refundQuantities || {};
    Object.keys(qtyMap).forEach(function (itemIdStr) {
      var q = parseInt(qtyMap[itemIdStr], 10) || 0;
      if (q > 0) {
        out.push({ order_item_id: parseInt(itemIdStr, 10), refund_qty: q });
      }
    });
    return out;
  }

  function recalcAndRenderSummary() {
    if (!refundState.order || !window.RefundCalculator) return;

    var curSub = getSelectedRefundSubtotal();
    var allRefunded = isFinishingAllItems();
    var selectedRefundItems = getSelectedRefundItemsList();
    var snap = window.RefundCalculator.computeSnapshot(refundState.order, curSub, allRefunded, selectedRefundItems);

    var orig = snap.original;
    var red = snap.currentReduction;
    var rem = snap.newRemaining;
    var prevRef = snap.alreadyRefunded;
    var totalUnits = getSelectedRefundUnits();

    var hasCoupon = (orig.couponAmount || 0) > 0;
    var hasDiscount = (orig.discountAmount || 0) > 0;
    var taxPct = snap.taxPercentage;
    var taxLabel = taxPct > 0 ? ('Tax (' + (taxPct % 1 === 0 ? taxPct.toFixed(0) : taxPct.toFixed(1)) + '%)') : 'Tax';

    var origTaxBk = Array.isArray(snap.originalTaxBreakdown) ? snap.originalTaxBreakdown : [];
    var redTaxBk = Array.isArray(snap.currentReductionTaxBreakdown) ? snap.currentReductionTaxBreakdown : [];
    var remTaxBk = Array.isArray(snap.newRemainingTaxBreakdown) ? snap.newRemainingTaxBreakdown : [];
    var hasDetailedTax = origTaxBk.length > 0 && (origTaxBk.length > 1 || origTaxBk.some(function (t) { return !t.is_default || t.tax_source === 'product_wise'; }));

    var couponType = (refundState.order.coupon_type ||
      (refundState.order.coupon_details && refundState.order.coupon_details.coupon_type) ||
      '').trim();
    var couponLabel = couponType ? ('Coupon (' + couponType + ')') : 'Coupon (Voucher)';

    var html = '';

    // Prior refunds banner
    if (prevRef.subtotal > 0) {
      html +=
        '<div class="prior-refunds-alert">' +
          'Prior Refunds Applied: ' + formatMoney(prevRef.subtotal) + ' subtotal (' +
          formatMoney(prevRef.finalTotal) + ' refunded) · ' +
          'Remaining before selection: ' + formatMoney(snap.previousRemaining.finalTotal) +
        '</div>';
    }

    // 4-Column Table Header
    html +=
      '<div class="summary-grid-header">' +
        '<div class="col-desc">DESCRIPTION</div>' +
        '<div class="col-orig">ORIGINAL</div>' +
        '<div class="col-red">REDUCTION</div>' +
        '<div class="col-rem">REMAINING</div>' +
      '</div>';

    function rowHtml(desc, origVal, redVal, remVal, isTotal) {
      return (
        '<div class="summary-grid-row' + (isTotal ? ' total-row' : '') + '">' +
          '<div class="col-desc">' + escapeHtml(desc) + '</div>' +
          '<div class="col-orig">' + formatMoney(origVal) + '</div>' +
          '<div class="col-red">' + (redVal > 0 ? '- ' : '') + formatMoney(redVal) + '</div>' +
          '<div class="col-rem">' + formatMoney(remVal) + '</div>' +
        '</div>'
      );
    }

    html += rowHtml('Subtotal', orig.subtotal, red.subtotal, rem.subtotal);

    if (hasDiscount) {
      html += rowHtml('Discount', orig.discountAmount, red.discountAmount, rem.discountAmount);
    }

    if (snap.isBeforeGst && hasCoupon) {
      html += rowHtml(couponLabel, orig.couponAmount, red.couponAmount, rem.couponAmount);
    }

    if (hasDiscount || (snap.isBeforeGst && hasCoupon)) {
      html += rowHtml('Taxable Subtotal', orig.taxableSubtotal, red.taxableSubtotal, rem.taxableSubtotal);
    }

    if (hasDetailedTax) {
      origTaxBk.forEach(function (tOrig, idx) {
        var oVal = parseFloat(tOrig.tax_amount) || 0;
        var rVal = redTaxBk[idx] ? (parseFloat(redTaxBk[idx].tax_amount) || 0) : 0;
        var remVal = remTaxBk[idx] ? (parseFloat(remTaxBk[idx].tax_amount) || 0) : 0;
        var tPctNum = parseFloat(tOrig.percentage);
        var pctLabel = isFinite(tPctNum) && tPctNum > 0
          ? ' (' + parseFloat(tPctNum.toFixed(4)) + '%)'
          : (tOrig.tax_source === 'product_wise' ? ' (0% Exempt)' : '');
        var label = (tOrig.name || 'Tax') + pctLabel;
        html += rowHtml(label, oVal, rVal, remVal);
      });
    } else if (orig.taxAmount > 0 || red.taxAmount > 0 || taxPct > 0) {
      html += rowHtml(taxLabel, orig.taxAmount, red.taxAmount, rem.taxAmount);
    }

    if (snap.isAfterGst && hasCoupon) {
      html += rowHtml('Total Incl. GST', orig.totalInclGst, red.totalInclGst, rem.totalInclGst);
      html += rowHtml(couponLabel, orig.couponAmount, red.couponAmount, rem.couponAmount);
    }

    var showRoundOffRows = !!snap.roundOffEnabled || Math.abs(orig.roundOffAmount || 0) > 0.0001 || Math.abs(rem.roundOffAmount || 0) > 0.0001;
    if (showRoundOffRows) {
      html += rowHtml('Total', orig.originalAmount, red.originalAmount, rem.originalAmount);
      var origRo = orig.roundOffAmount || 0;
      var remRoVal = rem.roundOffAmount || 0;
      var redRo = red.roundOffAmount || 0;
      function fmtSignedRo(v) {
        if (Math.abs(v) <= 0.0001) return formatMoney(0);
        return (v > 0 ? '+ ' : '- ') + formatMoney(Math.abs(v));
      }
      html +=
        '<div class="summary-grid-row">' +
          '<div class="col-desc">' + escapeHtml('Round-Off' + (snap.roundOffType ? ' (' + snap.roundOffType + ')' : '')) + '</div>' +
          '<div class="col-orig">' + fmtSignedRo(origRo) + '</div>' +
          '<div class="col-red">' + fmtSignedRo(redRo) + '</div>' +
          '<div class="col-rem">' + fmtSignedRo(remRoVal) + '</div>' +
        '</div>';
      html += rowHtml('Payable Amount', orig.payableAmount, red.payableAmount, rem.payableAmount, true);
    } else {
      html += rowHtml('Final Total', orig.finalTotal, red.finalTotal, rem.finalTotal, true);
    }

    elements.refundSummaryCard.innerHTML = html;

    // Update Submit Button & Payment Method Preview
    var netRefund = red.finalTotal;
    var plan = computePortalRefundPlan(refundState.order, netRefund, allRefunded);
    refundState.currentPlan = plan;
    renderRefundPaymentMethodSection(plan, netRefund);
    elements.btnSubmitRefund.textContent = 'Process Refund (' + formatMoney(netRefund) + ')';
    elements.btnSubmitRefund.disabled = (totalUnits <= 0);
  }

  function openRefundModal(orderId) {
    if (!orderId) return;

    refundState.order = null;
    refundState.items = [];
    refundState.refundMode = 'Partial';
    refundState.refundQuantities = {};
    refundState.selectedReason = 'Customer Dissatisfaction / Food Quality Issue';
    refundState.notes = '';
    refundState.restock = true;
    refundState.isSubmitting = false;

    if (elements.refundReasonSelect) elements.refundReasonSelect.value = refundState.selectedReason;
    if (elements.refundNotesInput) elements.refundNotesInput.value = '';
    if (elements.refundRestockCheck) elements.refundRestockCheck.checked = true;
    syncNotesBadge();
    syncModePickerUI();

    elements.refundModalTitle.textContent = 'Process Refund';
    elements.refundModalSubtitle.textContent = 'Loading refundable order details…';
    elements.refundItemsTbody.innerHTML =
      '<tr><td colspan="5" class="state"><span class="emoji">⏳</span><p>Loading refundable items…</p></td></tr>';
    elements.refundSummaryCard.innerHTML =
      '<div style="text-align:center; padding:12px; color:var(--text-med); font-size:12px;">Loading financial calculation…</div>';
    elements.btnSubmitRefund.disabled = true;
    elements.btnSubmitRefund.textContent = 'Process Refund (₹0.00)';

    elements.refundBackdrop.classList.add('show');

    var knownOrd = (state.activeDrawerOrder && Number(state.activeDrawerOrder.id) === Number(orderId))
      ? state.activeDrawerOrder
      : state.orders.find(function (o) { return Number(o.id) === Number(orderId); });
    var orderLocOpts = (knownOrd && knownOrd.location_id) ? { locationId: knownOrd.location_id } : undefined;

    // 1. Load payment methods for this order's location
    var pMethodsPromise = Api.get('/api/payment-methods?enabled_only=true&channel=pos', orderLocOpts)
          .then(function (res) {
            var rows = Array.isArray(res) ? res : (res && res.payment_methods ? res.payment_methods : (res && res.data ? res.data : []));
            var names = rows
              .map(function (r) { return (r && r.name) ? String(r.name).trim() : ''; })
              .filter(function (n) { return n.length > 0; });
            refundState.paymentMethods = names;
            return names;
          })
          .catch(function (err) {
            console.error('Failed to load payment methods:', err);
            return ['Cash'];
          });

    // 2. Load refundable order
    var orderPromise = Api.get('/api/orders/' + orderId + '/refundable', orderLocOpts);

    Promise.all([orderPromise, pMethodsPromise])
      .then(function (results) {
        var orderRes = results[0];
        var methods = results[1] || [];

        if (!orderRes || !orderRes.order) {
          throw new Error((orderRes && orderRes.message) || 'Order details not found.');
        }

        var order = orderRes.order;
        refundState.order = order;
        refundState.items = order.items || [];

        var origPayment = (order.payment_method || '').trim().toLowerCase();
        var matched = methods.find(function (m) {
          return m.toLowerCase() === origPayment;
        });
        refundState.selectedPaymentMethod = matched || (methods.length > 0 ? methods[0] : 'Cash');

        populatePaymentMethodDropdown();

        refundState.refundQuantities = {};
        refundState.items.forEach(function (it) {
          refundState.refundQuantities[it.id] = 0;
        });

        var orderNum = order.order_number || ('ORD-' + order.id);
        var grandTotal = parseFloat(order.grand_total) || 0;
        var totalPrevRef = parseFloat(order.total_refunded_amount) || 0;
        var remBalance = Math.max(0, grandTotal - totalPrevRef);

        elements.refundModalTitle.textContent = 'Process Refund — #' + orderNum;
        elements.refundModalSubtitle.textContent =
          'Original: ' + formatMoney(grandTotal) +
          '  ·  Already Refunded: ' + formatMoney(totalPrevRef) +
          '  ·  Remaining: ' + formatMoney(remBalance);

        renderRefundItemsTable();
        recalcAndRenderSummary();
      })
      .catch(function (err) {
        console.error('Failed to open refund modal:', err);
        elements.refundItemsTbody.innerHTML =
          '<tr><td colspan="5" class="state" style="color:var(--red);"><span class="emoji">⚠️</span><p>' +
          escapeHtml(err.message || 'Failed to load refundable items.') + '</p></td></tr>';
      });
  }

  function openConfirmModal() {
    if (!refundState.order || !window.RefundCalculator) return;

    var curSub = getSelectedRefundSubtotal();
    var allRefunded = isFinishingAllItems();
    var selectedRefundItems = getSelectedRefundItemsList();
    var snap = window.RefundCalculator.computeSnapshot(refundState.order, curSub, allRefunded, selectedRefundItems);
    var red = snap.currentReduction;
    var totalUnits = getSelectedRefundUnits();

    if (totalUnits <= 0) {
      alert('Please select at least 1 item to refund.');
      return;
    }

    var plan = computePortalRefundPlan(refundState.order, red.finalTotal, allRefunded);
    refundState.currentPlan = plan;
    var effectiveMethod = plan.mode === 'standard' ? refundState.selectedPaymentMethod : plan.summaryMethod;

    if (!effectiveMethod) {
      alert('Please select a return payment method.');
      return;
    }

    var notesText = (elements.refundNotesInput ? elements.refundNotesInput.value.trim() : '');
    refundState.notes = notesText;

    if (refundState.selectedReason === 'Other' && !notesText) {
      alert('Please enter notes explaining the refund reason.');
      if (elements.refundNotesInput) elements.refundNotesInput.focus();
      return;
    }

    var orderNum = refundState.order.order_number || ('ORD-' + refundState.order.id);
    var modeLabel = (refundState.refundMode === 'Full') ? 'Full Refund' : 'Partial Refund';
    elements.confirmSubtitle.textContent = 'Order #' + orderNum + '  •  ' + modeLabel;

    var selectedLines = [];
    refundState.items.forEach(function (it) {
      var q = refundState.refundQuantities[it.id] || 0;
      if (q > 0) {
        selectedLines.push({
          name: (it.product_name || 'Product').split('\n')[0],
          qty: q,
          price: parseFloat(it.price) || 0,
        });
      }
    });

    var isCash = plan.mode === 'standard'
      ? (String(refundState.selectedPaymentMethod || '').trim().toLowerCase() === 'cash')
      : (plan.cashAmount > 0);
    var methodBadgeLabel = plan.mode === 'credits_only'
      ? 'Credits Refund'
      : (plan.mode === 'forced_split' ? 'Proportional Split' : refundState.selectedPaymentMethod);
    var splitMethodRowsHtml = (plan.mode !== 'standard')
      ? ('<div style="background:#fff; border:1px solid #e2e8f0; border-radius:8px; padding:8px 10px; margin-bottom:10px;">' +
          plan.preview.filter(function (d) { return d.amount > 0 || plan.mode === 'credits_only'; }).map(function (d) {
            return '<div style="display:flex; justify-content:space-between; font-size:12px; padding:2px 0;"><span>' +
              escapeHtml(d.refund_method) + ' Refund</span><strong style="color:' +
              (d.refund_method === 'Credits' ? '#15803d' : 'var(--text)') + ';">' + formatMoney(d.amount) + '</strong></div>';
          }).join('') +
        '</div>')
      : '';

    var bodyHtml =
      // 1. Highlight Amount Box
      '<div class="confirm-highlight-card">' +
        '<div>' +
          '<div class="lbl">TOTAL REFUND AMOUNT</div>' +
          '<div class="sub">' + totalUnits + ' unit(s) across ' + selectedLines.length + ' item(s)</div>' +
        '</div>' +
        '<div class="amount">' + formatMoney(red.finalTotal) + '</div>' +
      '</div>' +

      // 2. Details Card
      '<div class="confirm-details-card">' +
        '<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">' +
          '<span style="font-size:12.5px; font-weight:600; color:var(--text-med);">Return Method</span>' +
          '<span class="badge" style="background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0; font-weight:700;">' +
            '💳 ' + escapeHtml(methodBadgeLabel) +
          '</span>' +
        '</div>' +
        splitMethodRowsHtml +
        '<div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:10px;">' +
          '<span style="font-size:12.5px; font-weight:600; color:var(--text-med);">Refund Reason</span>' +
          '<span style="font-size:12.5px; font-weight:700; color:var(--text); text-align:right;">' +
            escapeHtml(refundState.selectedReason) +
          '</span>' +
        '</div>' +

        // Items list
        '<div style="border-top:1px solid #e2e8f0; margin:10px 0; padding-top:10px;">' +
          '<div style="font-size:10px; font-weight:800; color:#64748b; letter-spacing:0.4px; margin-bottom:6px;">ITEMS TO REFUND</div>' +
          '<div style="max-height:120px; overflow-y:auto; display:flex; flex-direction:column; gap:4px;">' +
            selectedLines.map(function (line) {
              return (
                '<div class="confirm-item-row">' +
                  '<span class="confirm-qty-pill">' + line.qty + 'x</span>' +
                  '<span style="flex:1; font-weight:600; color:var(--text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">' +
                    escapeHtml(line.name) +
                  '</span>' +
                  '<span style="font-weight:700; color:var(--text);">' +
                    formatMoney(line.qty * line.price) +
                  '</span>' +
                '</div>'
              );
            }).join('') +
          '</div>' +
        '</div>' +

        // Proportional breakdown
        '<div style="border-top:1px solid #e2e8f0; margin:10px 0; padding-top:10px;">' +
          '<div style="font-size:10px; font-weight:800; color:#64748b; letter-spacing:0.4px; margin-bottom:6px;">PROPORTIONAL BREAKDOWN</div>' +
          '<div class="confirm-breakdown-row"><span>Refund Subtotal</span><span>' + formatMoney(red.subtotal) + '</span></div>' +
          (red.discountAmount > 0 ? '<div class="confirm-breakdown-row" style="color:#dc2626;"><span>Discount Reduction</span><span>- ' + formatMoney(red.discountAmount) + '</span></div>' : '') +
          (red.taxAmount > 0 ? '<div class="confirm-breakdown-row"><span>Tax Reduction</span><span>+ ' + formatMoney(red.taxAmount) + '</span></div>' : '') +
          (red.couponAmount > 0 ? '<div class="confirm-breakdown-row" style="color:#166534;"><span>Coupon Reduction</span><span>- ' + formatMoney(red.couponAmount) + '</span></div>' : '') +
          (Math.abs(red.roundOffAmount || 0) > 0.0001
            ? '<div class="confirm-breakdown-row"><span>Round-Off Adjustment</span><span>' + ((red.roundOffAmount > 0 ? '+ ' : '- ') + formatMoney(Math.abs(red.roundOffAmount))) + '</span></div>'
            : '') +
          (Math.abs(snap.newRemaining.roundOffAmount || 0) > 0.0001
            ? '<div class="confirm-breakdown-row"><span>Remaining Round-Off</span><span>' + ((snap.newRemaining.roundOffAmount > 0 ? '+ ' : '- ') + formatMoney(Math.abs(snap.newRemaining.roundOffAmount))) + '</span></div>'
            : '') +
          '<div class="confirm-breakdown-row total-row"><span>' + (snap.roundOffEnabled ? 'Remaining Payable Amount' : 'Remaining Order Total') + '</span><span>' + formatMoney(snap.newRemaining.payableAmount != null ? snap.newRemaining.payableAmount : snap.newRemaining.finalTotal) + '</span></div>' +
        '</div>' +

        // Notes if any
        (notesText ? (
          '<div style="border-top:1px solid #e2e8f0; margin-top:10px; padding-top:8px;">' +
            '<div style="font-size:11px; font-weight:700; color:var(--text-med); margin-bottom:3px;">Staff Notes</div>' +
            '<div style="font-size:12px; color:var(--text); line-height:1.35;">' + escapeHtml(notesText) + '</div>' +
          '</div>'
        ) : '') +
      '</div>' +

      // Cash drawer / Credits Notice
      (plan.creditsRestored > 0 ? (
        '<div class="confirm-cash-notice" style="background:#f0fdf4; border-color:#bbf7d0; color:#15803d;">' +
          '<span style="font-size:16px;">💳</span>' +
          '<span>' + formatMoney(plan.creditsRestored) + ' will be added back to the customer\'s Credits balance (Points are not restored).</span>' +
        '</div>'
      ) : '') +
      (isCash ? (
        '<div class="confirm-cash-notice">' +
          '<span style="font-size:16px;">💵</span>' +
          '<span>Cash refund (' + formatMoney(plan.mode === 'standard' ? red.finalTotal : plan.cashAmount) + ') will be recorded as a cash refund for this order.</span>' +
        '</div>'
      ) : '');

    elements.confirmBody.innerHTML = bodyHtml;
    elements.btnExecuteRefund.disabled = false;
    elements.btnExecuteRefund.textContent = 'Confirm Refund';
    elements.confirmBackdrop.classList.add('show');
  }

  function executeRefund() {
    if (!refundState.order || refundState.isSubmitting) return;

    var itemsPayload = [];
    Object.keys(refundState.refundQuantities).forEach(function (id) {
      var q = refundState.refundQuantities[id];
      if (q > 0) {
        itemsPayload.push({
          order_item_id: parseInt(id, 10),
          refund_quantity: q,
        });
      }
    });

    if (itemsPayload.length === 0) {
      alert('No items selected for refund.');
      return;
    }

    refundState.isSubmitting = true;
    elements.btnExecuteRefund.disabled = true;
    elements.btnExecuteRefund.innerHTML = '<span>⏳</span> Processing…';

    var submitPlan = refundState.currentPlan || computePortalRefundPlan(refundState.order, getSelectedRefundSubtotal(), isFinishingAllItems());
    var payload = {
      refund_type: refundState.refundMode,
      refund_reason: refundState.selectedReason,
      refund_payment_method: submitPlan.mode === 'standard' ? refundState.selectedPaymentMethod : submitPlan.summaryMethod,
      notes: refundState.notes ? refundState.notes.trim() : null,
      items: itemsPayload,
      restock: elements.refundRestockCheck ? elements.refundRestockCheck.checked : true,
    };

    var refundLocOpts = (refundState.order && refundState.order.location_id)
      ? { locationId: refundState.order.location_id }
      : undefined;
    Api.post('/api/orders/' + refundState.order.id + '/refund', payload, refundLocOpts)
      .then(function (res) {
        refundState.isSubmitting = false;
        closeConfirmModal();
        closeRefundModal();

        var refNum = (res && res.refund && res.refund.refund_number) || 'Completed';
        var refAmt = res && res.refund ? formatMoney(res.refund.refund_total_amount) : '';

        alert('Refund successfully processed!\nRefund #: ' + refNum + (refAmt ? ('\nTotal Refunded: ' + refAmt) : ''));

        // Refresh drawer details
        openSaleDrawer(refundState.order.id);

        // Refresh orders table and summary cards
        loadStats();
        fetchOrders(state.currentPage);
      })
      .catch(function (err) {
        refundState.isSubmitting = false;
        elements.btnExecuteRefund.disabled = false;
        elements.btnExecuteRefund.textContent = 'Confirm Refund';
        alert('Refund Failed: ' + (err.message || 'Unknown error occurred.'));
      });
  }

  // ── Event Bindings ────────────────────────────────────────

  // Card filter clicks
  Object.keys(elements.cards).forEach(function (statusKey) {
    var card = elements.cards[statusKey];
    if (!card) return;
    card.addEventListener('click', function () {
      state.selectedStatus = statusKey;
      syncCardSelection();
      fetchOrders(1);
    });
  });

  // Filter dropdown change
  if (elements.filterStatus) {
    elements.filterStatus.addEventListener('change', function () {
      state.selectedStatus = this.value;
      syncCardSelection();
    });
  }

  // Apply Filter button
  if (elements.btnApplyFilter) {
    elements.btnApplyFilter.addEventListener('click', function () {
      state.selectedStatus = elements.filterStatus ? elements.filterStatus.value : 'All';
      state.startDate = elements.filterStartDate ? elements.filterStartDate.value : '';
      state.endDate = elements.filterEndDate ? elements.filterEndDate.value : '';
      syncCardSelection();
      fetchOrders(1);
    });
  }

  // Clear Filter button
  if (elements.btnClearFilter) {
    elements.btnClearFilter.addEventListener('click', function () {
      state.selectedStatus = 'All';
      state.startDate = '';
      state.endDate = '';
      if (elements.filterStartDate) elements.filterStartDate.value = '';
      if (elements.filterEndDate) elements.filterEndDate.value = '';
      syncCardSelection();
      fetchOrders(1);
    });
  }

  // Table row click delegation (View / Delete)
  elements.tableBody.addEventListener('click', function (e) {
    var target = e.target;
    var btn = target.closest('[data-action]');
    if (!btn) return;

    var action = btn.getAttribute('data-action');
    var orderId = btn.getAttribute('data-id');
    var orderNum = btn.getAttribute('data-num');

    if (action === 'view' && orderId) {
      openSaleDrawer(orderId);
    } else if (action === 'delete' && orderId) {
      handleDeleteSale(orderId, orderNum);
    }
  });

  // Drawer dismiss buttons
  if (elements.btnCloseDrawer) {
    elements.btnCloseDrawer.addEventListener('click', closeSaleDrawer);
  }
  if (elements.btnDrawerClose) {
    elements.btnDrawerClose.addEventListener('click', closeSaleDrawer);
  }

  // Drawer backdrop click & escape key
  elements.drawerBackdrop.addEventListener('click', function (e) {
    if (e.target === elements.drawerBackdrop) {
      closeSaleDrawer();
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && elements.drawerBackdrop.classList.contains('show')) {
      closeSaleDrawer();
    }
  });

  // Delete from drawer foot button
  if (elements.btnDrawerDelete) {
    elements.btnDrawerDelete.addEventListener('click', function () {
      if (!state.activeDrawerOrder) return;
      handleDeleteSale(state.activeDrawerOrder.id, state.activeDrawerOrder.order_number);
    });
  }

  // Refund button in Drawer Top Header (Right side of Order ID)
  if (elements.btnDrawerRefund) {
    elements.btnDrawerRefund.addEventListener('click', function () {
      var orderId = this.getAttribute('data-id');
      if (orderId) {
        openRefundModal(orderId);
      }
    });
  }

  // Refund Mode buttons (Partial vs Full)
  if (elements.btnModePartial) {
    elements.btnModePartial.addEventListener('click', function () {
      if (refundState.refundMode === 'Partial') return;
      refundState.refundMode = 'Partial';
      syncModePickerUI();
      refundState.items.forEach(function (it) {
        refundState.refundQuantities[it.id] = 0;
      });
      renderRefundItemsTable();
      recalcAndRenderSummary();
    });
  }

  if (elements.btnModeFull) {
    elements.btnModeFull.addEventListener('click', function () {
      if (refundState.refundMode === 'Full') return;
      refundState.refundMode = 'Full';
      syncModePickerUI();
      refundState.items.forEach(function (it) {
        refundState.refundQuantities[it.id] = parseInt(it.remaining_quantity, 10) || 0;
      });
      renderRefundItemsTable();
      recalcAndRenderSummary();
    });
  }

  // Stepper clicks delegation
  if (elements.refundItemsTbody) {
    elements.refundItemsTbody.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-stepper-item]');
      if (!btn || btn.disabled) return;
      var itemId = parseInt(btn.getAttribute('data-stepper-item'), 10);
      var delta = parseInt(btn.getAttribute('data-delta'), 10);
      if (!itemId || isNaN(delta)) return;

      var it = refundState.items.find(function (x) { return x.id === itemId; });
      if (!it) return;

      var cur = refundState.refundQuantities[itemId] || 0;
      var maxRem = parseInt(it.remaining_quantity, 10) || 0;
      var next = Math.max(0, Math.min(maxRem, cur + delta));

      if (next !== cur) {
        refundState.refundQuantities[itemId] = next;

        var valEl = document.getElementById('stepper-val-' + itemId);
        if (valEl) {
          valEl.textContent = next;
          if (next > 0) valEl.classList.add('active-qty');
          else valEl.classList.remove('active-qty');
        }

        var row = btn.closest('tr');
        if (row) {
          var minusBtn = row.querySelector('[data-delta="-1"]');
          var plusBtn = row.querySelector('[data-delta="1"]');
          if (minusBtn) minusBtn.disabled = (next <= 0);
          if (plusBtn) plusBtn.disabled = (next >= maxRem);
        }

        recalcAndRenderSummary();
      }
    });
  }

  // Reason select
  if (elements.refundReasonSelect) {
    elements.refundReasonSelect.addEventListener('change', function () {
      refundState.selectedReason = this.value;
      syncNotesBadge();
    });
  }

  // Return payment method select
  if (elements.refundPaymentMethodSelect) {
    elements.refundPaymentMethodSelect.addEventListener('change', function () {
      refundState.selectedPaymentMethod = this.value;
    });
  }

  // Staff notes input
  if (elements.refundNotesInput) {
    elements.refundNotesInput.addEventListener('input', function () {
      refundState.notes = this.value;
    });
  }

  // Restock checkbox
  if (elements.refundRestockCheck) {
    elements.refundRestockCheck.addEventListener('change', function () {
      refundState.restock = this.checked;
    });
  }

  // Process Refund button -> opens Confirm Modal
  if (elements.btnSubmitRefund) {
    elements.btnSubmitRefund.addEventListener('click', openConfirmModal);
  }

  // Confirm Modal execute button
  if (elements.btnExecuteRefund) {
    elements.btnExecuteRefund.addEventListener('click', executeRefund);
  }

  // Dismiss buttons
  if (elements.btnCloseRefundModal) elements.btnCloseRefundModal.addEventListener('click', closeRefundModal);
  if (elements.btnCancelRefund) elements.btnCancelRefund.addEventListener('click', closeRefundModal);
  if (elements.btnCloseConfirmModal) elements.btnCloseConfirmModal.addEventListener('click', closeConfirmModal);
  if (elements.btnCancelConfirm) elements.btnCancelConfirm.addEventListener('click', closeConfirmModal);

  if (elements.refundBackdrop) {
    elements.refundBackdrop.addEventListener('click', function (e) {
      if (e.target === elements.refundBackdrop) closeRefundModal();
    });
  }

  if (elements.confirmBackdrop) {
    elements.confirmBackdrop.addEventListener('click', function (e) {
      if (e.target === elements.confirmBackdrop) closeConfirmModal();
    });
  }

  // Escape key closes modals in order
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (elements.confirmBackdrop && elements.confirmBackdrop.classList.contains('show')) {
        closeConfirmModal();
      } else if (elements.refundBackdrop && elements.refundBackdrop.classList.contains('show')) {
        closeRefundModal();
      } else if (elements.drawerBackdrop && elements.drawerBackdrop.classList.contains('show')) {
        closeSaleDrawer();
      }
    }
  });

  // ── Initial Load ──────────────────────────────────────────
  loadStats();
  fetchOrders(1);

  window.addEventListener('portal:location-change', function () {
    closeConfirmModal();
    closeRefundModal();
    closeSaleDrawer();
    refundState.paymentMethods = [];
    loadStats();
    fetchOrders(1);
  });

})(window);

