/**
 * Analytics Dashboard Controller for Admin Panel
 * Replicates POS Frontend Analytics Dashboard:
 * Overview (Cards, 7-Day Revenue Bar Chart, Sales Summary, Payment & Order Type Breakdowns),
 * Product Analysis (Top 5 High-Value, Top 5 Most Sold, Low 5),
 * Category Analysis (Top 5 High-Value, Top 5 Most Sold, Low 5).
 */

(function (global) {
  'use strict';

  var Api = global.Portal.Api;
  var escapeHtml = global.Portal.escapeHtml;

  var user = global.Portal.initPage('analytics');
  if (!user) return;

  // ── Date Helpers ──────────────────────────────────────────
  function formatDateYMD(d) {
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function formatShortDate(d) {
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return months[d.getMonth()] + ' ' + d.getDate();
  }

  function formatMoney(amount) {
    var val = parseFloat(amount) || 0;
    return '₹' + val.toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  function formatNumber(num) {
    var val = parseInt(num, 10) || 0;
    return val.toLocaleString('en-IN');
  }

  // ── State ─────────────────────────────────────────────────
  var today = new Date();
  var defaultEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  var defaultStart = new Date(defaultEnd);
  defaultStart.setDate(defaultEnd.getDate() - 6);

  var state = {
    startDate: formatDateYMD(defaultStart),
    endDate: formatDateYMD(defaultEnd),
    currentTab: 'overview',
    overviewData: null,
    productData: null,
    categoryData: null,
    allDailyData: [],
    windowStartIndex: 0,
  };

  // ── DOM References ────────────────────────────────────────
  var elements = {
    startDate: document.getElementById('analytics-start-date'),
    endDate: document.getElementById('analytics-end-date'),
    btnApply: document.getElementById('btn-analytics-apply'),
    tabContainer: document.getElementById('analytics-tabs'),
    views: {
      overview: document.getElementById('view-overview'),
      productAnalysis: document.getElementById('view-productAnalysis'),
      categoryAnalysis: document.getElementById('view-categoryAnalysis'),
    },
    // Overview Top Cards
    valTotalOrders: document.getElementById('val-total-orders'),
    cardGrowthOrders: document.getElementById('card-growth-orders'),
    valCompletedOrders: document.getElementById('val-completed-orders'),
    cardRateCompleted: document.getElementById('card-rate-completed'),
    valPendingOrders: document.getElementById('val-pending-orders'),
    valCancelledOrders: document.getElementById('val-cancelled-orders'),
    cardRateCancelled: document.getElementById('card-rate-cancelled'),
    // Revenue Analysis Chart
    valNetSalesRevenue: document.getElementById('val-net-sales-revenue'),
    cardGrowthRevenue: document.getElementById('card-growth-revenue'),
    chartWindowLbl: document.getElementById('chart-window-lbl'),
    btnChartPrev: document.getElementById('btn-chart-prev'),
    btnChartNext: document.getElementById('btn-chart-next'),
    barchartBarsRow: document.getElementById('barchart-bars-row'),
    barchartDaysRow: document.getElementById('barchart-days-row'),
    // Sales Summary Card
    summaryDateSub: document.getElementById('summary-date-sub'),
    valSummaryTotalSales: document.getElementById('val-summary-total-sales'),
    valSummaryTotalDiscount: document.getElementById('val-summary-total-discount'),
    valSummaryTotalTax: document.getElementById('val-summary-total-tax'),
    valSummaryNetSales: document.getElementById('val-summary-net-sales'),
    btnGotoProductAnalysis: document.getElementById('btn-goto-product-analysis'),
    // Breakdown Lists
    paymentBreakdownList: document.getElementById('payment-breakdown-list'),
    orderTypeBreakdownList: document.getElementById('order-type-breakdown-list'),
    // Product Analysis Elements
    prodBestName: document.getElementById('prod-best-name'),
    prodBestMeta: document.getElementById('prod-best-meta'),
    prodUnitsName: document.getElementById('prod-units-name'),
    prodUnitsMeta: document.getElementById('prod-units-meta'),
    prodSalesName: document.getElementById('prod-sales-name'),
    prodSalesMeta: document.getElementById('prod-sales-meta'),
    prodAttName: document.getElementById('prod-att-name'),
    prodAttMeta: document.getElementById('prod-att-meta'),
    prodTop5HighvalueList: document.getElementById('prod-top5-highvalue-list'),
    prodTop5MostsoldList: document.getElementById('prod-top5-mostsold-list'),
    prodLow5List: document.getElementById('prod-low5-list'),
    // Category Analysis Elements
    catBestName: document.getElementById('cat-best-name'),
    catBestMeta: document.getElementById('cat-best-meta'),
    catUnitsName: document.getElementById('cat-units-name'),
    catUnitsMeta: document.getElementById('cat-units-meta'),
    catSalesName: document.getElementById('cat-sales-name'),
    catSalesMeta: document.getElementById('cat-sales-meta'),
    catAttName: document.getElementById('cat-att-name'),
    catAttMeta: document.getElementById('cat-att-meta'),
    catTop5HighvalueList: document.getElementById('cat-top5-highvalue-list'),
    catTop5MostsoldList: document.getElementById('cat-top5-mostsold-list'),
    catLow5List: document.getElementById('cat-low5-list'),
  };

  // Set initial input values
  if (elements.startDate) elements.startDate.value = state.startDate;
  if (elements.endDate) elements.endDate.value = state.endDate;

  // ── Tab Navigation ────────────────────────────────────────
  function switchTab(tabKey) {
    state.currentTab = tabKey;

    // Update tab button styles
    elements.tabContainer.querySelectorAll('.analytics-tab-btn').forEach(function (btn) {
      if (btn.getAttribute('data-tab') === tabKey) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });

    // Toggle views
    Object.keys(elements.views).forEach(function (key) {
      var viewEl = elements.views[key];
      if (!viewEl) return;
      if (key === tabKey) {
        viewEl.style.display = 'block';
      } else {
        viewEl.style.display = 'none';
      }
    });

    // Load data for active tab
    if (tabKey === 'overview') {
      loadOverview();
    } else if (tabKey === 'productAnalysis') {
      loadProductAnalysis();
    } else if (tabKey === 'categoryAnalysis') {
      loadCategoryAnalysis();
    }
  }

  // ── Load Overview Data ────────────────────────────────────
  function loadOverview() {
    var qs = '?start_date=' + encodeURIComponent(state.startDate) + '&end_date=' + encodeURIComponent(state.endDate);

    Api.get('/api/analytics' + qs)
      .then(function (res) {
        if (!res || !res.success) throw new Error(res.message || 'Failed to load analytics.');
        state.overviewData = res;
        renderOverview(res);
      })
      .catch(function (err) {
        console.error('Overview error:', err);
      });
  }

  function renderOverview(data) {
    var stats = data.stats || {};
    var daily = data.daily_data || [];
    var payments = data.payment_breakdown || {};
    var orderTypes = data.order_type_breakdown || {};

    // 1. Top Summary Cards
    var totalOrders = stats.total_orders || 0;
    var completedOrders = stats.completed_orders || 0;
    var pendingOrders = stats.pending_orders || 0;
    var cancelledOrders = stats.cancelled_orders || 0;
    var ordersGrowth = stats.orders_growth || 0;
    var completionRate = stats.completion_rate || 0;
    var cancellationRate = stats.cancellation_rate || 0;

    if (elements.valTotalOrders) elements.valTotalOrders.textContent = formatNumber(totalOrders);
    if (elements.cardGrowthOrders) {
      elements.cardGrowthOrders.textContent = (ordersGrowth >= 0 ? '+' : '') + ordersGrowth.toFixed(1) + '%';
    }
    if (elements.valCompletedOrders) elements.valCompletedOrders.textContent = formatNumber(completedOrders);
    if (elements.cardRateCompleted) elements.cardRateCompleted.textContent = completionRate + '% Rate';
    if (elements.valPendingOrders) elements.valPendingOrders.textContent = formatNumber(pendingOrders);
    if (elements.valCancelledOrders) elements.valCancelledOrders.textContent = formatNumber(cancelledOrders);
    if (elements.cardRateCancelled) elements.cardRateCancelled.textContent = cancellationRate + '%';

    // 2. Net Sales Revenue in Chart Card
    var netSales = stats.net_sales !== undefined ? stats.net_sales : (stats.total_revenue || 0);
    var revenueGrowth = stats.revenue_growth || 0;

    if (elements.valNetSalesRevenue) elements.valNetSalesRevenue.textContent = formatMoney(netSales);
    if (elements.cardGrowthRevenue) {
      elements.cardGrowthRevenue.textContent = (revenueGrowth >= 0 ? '+' : '') + revenueGrowth.toFixed(1) + '%';
    }

    // 3. Sales Summary Card
    var sD = new Date(state.startDate);
    var eD = new Date(state.endDate);
    if (elements.summaryDateSub) {
      elements.summaryDateSub.textContent = formatShortDate(sD) + ' – ' + formatShortDate(eD);
    }
    if (elements.valSummaryTotalSales) elements.valSummaryTotalSales.textContent = formatMoney(stats.total_sales || 0);
    if (elements.valSummaryTotalDiscount) elements.valSummaryTotalDiscount.textContent = '- ' + formatMoney(stats.total_discount || 0);
    if (elements.valSummaryTotalTax) elements.valSummaryTotalTax.textContent = '+ ' + formatMoney(stats.total_tax || 0);
    if (elements.valSummaryNetSales) elements.valSummaryNetSales.textContent = formatMoney(netSales);

    // 4. Bar Chart 7-Day Window
    state.allDailyData = daily;
    if (daily.length <= 7) {
      state.windowStartIndex = 0;
    } else {
      state.windowStartIndex = daily.length - 7;
    }
    renderBarChartWindow();

    // 5. Payment Method Breakdown
    renderPaymentBreakdown(payments);

    // 6. Order Type Breakdown
    renderOrderTypeBreakdown(orderTypes);
  }

  // ── Render 7-Day Bar Chart ────────────────────────────────
  function renderBarChartWindow() {
    var all = state.allDailyData;
    var start = state.windowStartIndex;
    var end = Math.min(start + 7, all.length);

    var slice = all.slice(start, end);
    while (slice.length < 7) {
      slice.push({
        day: '—',
        formatted_date: '—',
        revenue: 0,
        total_orders: 0,
      });
    }

    var maxRevenue = 0;
    slice.forEach(function (d) {
      var r = parseFloat(d.revenue) || 0;
      if (r > maxRevenue) maxRevenue = r;
    });
    if (maxRevenue <= 0) maxRevenue = 1000;

    // Window info text
    if (elements.chartWindowLbl) {
      if (all.length === 0) {
        elements.chartWindowLbl.textContent = 'Day 1 – 7';
      } else {
        elements.chartWindowLbl.textContent = 'Day ' + (start + 1) + ' – ' + end + ' of ' + all.length;
      }
    }

    if (elements.btnChartPrev) elements.btnChartPrev.disabled = (start <= 0);
    if (elements.btnChartNext) elements.btnChartNext.disabled = (start + 7 >= all.length);

    // Render bars
    var barsHtml = slice.map(function (d) {
      var rev = parseFloat(d.revenue) || 0;
      var orders = d.total_orders || 0;
      var dateLabel = d.formatted_date || d.day || '';
      var heightPct = (rev / maxRevenue);
      var pixelHeight = Math.max(6, Math.round(heightPct * 170));

      return (
        '<div class="barchart-bar-col">' +
          '<div class="barchart-tooltip">' +
            '<div style="color:#94a3b8; font-size:10px;">' + escapeHtml(dateLabel) + '</div>' +
            '<div style="font-weight:700;">' + formatMoney(rev) + '</div>' +
            '<div style="color:#34d399; font-size:10px;">' + orders + ' orders</div>' +
          '</div>' +
          '<div class="barchart-bar-pill" style="height:' + pixelHeight + 'px;' + (rev === 0 ? 'background:#e2e8f0;' : '') + '"></div>' +
        '</div>'
      );
    }).join('');

    var daysHtml = slice.map(function (d) {
      return '<div class="barchart-day-lbl">' + escapeHtml(d.day || '—') + '</div>';
    }).join('');

    if (elements.barchartBarsRow) elements.barchartBarsRow.innerHTML = barsHtml;
    if (elements.barchartDaysRow) elements.barchartDaysRow.innerHTML = daysHtml;
  }

  // ── Render Payment Breakdown ──────────────────────────────
  function renderPaymentBreakdown(methods) {
    if (!elements.paymentBreakdownList) return;

    var keys = Object.keys(methods);
    if (keys.length === 0) {
      elements.paymentBreakdownList.innerHTML =
        '<div style="padding:20px; text-align:center; color:var(--text-light); font-size:13px;">No payment data recorded for selected range.</div>';
      return;
    }

    var totalAmount = 0;
    keys.forEach(function (k) {
      totalAmount += (parseFloat(methods[k].total_amount) || 0);
    });

    var html = keys.map(function (k) {
      var item = methods[k];
      var amt = parseFloat(item.total_amount) || 0;
      var count = item.transaction_count || 0;
      var pct = totalAmount > 0 ? ((amt / totalAmount) * 100).toFixed(1) : '0.0';

      return (
        '<div class="breakdown-item-wrap">' +
          '<div class="breakdown-item-top">' +
            '<div>' +
              '<span style="font-weight:700; color:#0f172a;">' + escapeHtml(k) + '</span>' +
              '<span style="font-size:11px; color:#64748b; margin-left:6px;">(' + count + ' orders)</span>' +
            '</div>' +
            '<div style="font-weight:700; color:#0f172a;">' +
              formatMoney(amt) +
              '<span style="font-size:11px; color:#10b981; font-weight:700; margin-left:8px;">' + pct + '%</span>' +
            '</div>' +
          '</div>' +
          '<div class="breakdown-progress-track">' +
            '<div class="breakdown-progress-fill" style="width:' + pct + '%;"></div>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    elements.paymentBreakdownList.innerHTML = html;
  }

  // ── Render Order Type Breakdown ───────────────────────────
  function renderOrderTypeBreakdown(orderTypes) {
    if (!elements.orderTypeBreakdownList) return;

    var dineIn = orderTypes.DineIn || { order_count: 0, revenue: 0 };
    var quickSale = orderTypes.QuickSale || { order_count: 0, revenue: 0 };

    var dineInRev = parseFloat(dineIn.revenue) || 0;
    var quickSaleRev = parseFloat(quickSale.revenue) || 0;
    var totalRev = dineInRev + quickSaleRev;

    var dineInPct = totalRev > 0 ? ((dineInRev / totalRev) * 100).toFixed(1) : '0.0';
    var quickSalePct = totalRev > 0 ? ((quickSaleRev / totalRev) * 100).toFixed(1) : '0.0';

    var items = [
      {
        name: 'Quick Sale / Takeaway',
        icon: '🛍️',
        count: quickSale.order_count || 0,
        revenue: quickSaleRev,
        pct: quickSalePct,
        color: '#10b981',
      },
      {
        name: 'Dine-In',
        icon: '🍽️',
        count: dineIn.order_count || 0,
        revenue: dineInRev,
        pct: dineInPct,
        color: '#3b82f6',
      },
    ];

    var html = items.map(function (it) {
      return (
        '<div class="breakdown-item-wrap">' +
          '<div class="breakdown-item-top">' +
            '<div>' +
              '<span style="margin-right:6px;">' + it.icon + '</span>' +
              '<span style="font-weight:700; color:#0f172a;">' + escapeHtml(it.name) + '</span>' +
              '<span style="font-size:11px; color:#64748b; margin-left:6px;">(' + it.count + ' orders)</span>' +
            '</div>' +
            '<div style="font-weight:700; color:#0f172a;">' +
              formatMoney(it.revenue) +
              '<span style="font-size:11px; color:' + it.color + '; font-weight:700; margin-left:8px;">' + it.pct + '%</span>' +
            '</div>' +
          '</div>' +
          '<div class="breakdown-progress-track">' +
            '<div class="breakdown-progress-fill" style="width:' + it.pct + '%; background:' + it.color + ';"></div>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    elements.orderTypeBreakdownList.innerHTML = html;
  }

  // ── Load Product Analysis Data ────────────────────────────
  function loadProductAnalysis() {
    var qs = '?from_date=' + encodeURIComponent(state.startDate) + '&to_date=' + encodeURIComponent(state.endDate);

    Api.get('/api/analytics/product-analysis' + qs)
      .then(function (res) {
        if (!res || !res.success) throw new Error(res.message || 'Failed to load product analysis.');
        state.productData = res;
        renderProductAnalysis(res);
      })
      .catch(function (err) {
        console.error('Product analysis error:', err);
      });
  }

  function renderProductAnalysis(data) {
    var summary = data.summary || {};
    var topHigh = data.top_5_high_value || data.top_5 || [];
    var topSold = data.top_5_most_sold || [];
    var low5 = data.low_5_products || data.low_5 || [];

    // Summary Cards
    var best = summary.best_performer || {};
    var units = summary.most_units_sold || {};
    var sales = summary.top_sales_value || {};
    var att = summary.attention_needed || {};

    if (elements.prodBestName) elements.prodBestName.textContent = best.product_name || '—';
    if (elements.prodBestMeta) elements.prodBestMeta.textContent = best.total_sales ? formatMoney(best.total_sales) + ' • ' + (best.total_units_sold || 0) + ' units' : '—';

    if (elements.prodUnitsName) elements.prodUnitsName.textContent = units.product_name || '—';
    if (elements.prodUnitsMeta) elements.prodUnitsMeta.textContent = units.total_units_sold ? (units.total_units_sold + ' units sold') : '—';

    if (elements.prodSalesName) elements.prodSalesName.textContent = sales.product_name || '—';
    if (elements.prodSalesMeta) elements.prodSalesMeta.textContent = sales.total_sales ? formatMoney(sales.total_sales) : '—';

    if (elements.prodAttName) elements.prodAttName.textContent = att.product_name || '—';
    if (elements.prodAttMeta) elements.prodAttMeta.textContent = att.reason || 'Zero units sold';

    // Top 5 High-Value Products
    renderRankingList(elements.prodTop5HighvalueList, topHigh, true);

    // Top 5 Most Sold Products
    renderRankingList(elements.prodTop5MostsoldList, topSold, false);

    // Low 5 Performing Products
    renderLowList(elements.prodLow5List, low5);
  }

  // ── Load Category Analysis Data ───────────────────────────
  function loadCategoryAnalysis() {
    var qs = '?from_date=' + encodeURIComponent(state.startDate) + '&to_date=' + encodeURIComponent(state.endDate);

    Api.get('/api/analytics/category-analysis' + qs)
      .then(function (res) {
        if (!res || !res.success) throw new Error(res.message || 'Failed to load category analysis.');
        state.categoryData = res;
        renderCategoryAnalysis(res);
      })
      .catch(function (err) {
        console.error('Category analysis error:', err);
      });
  }

  function renderCategoryAnalysis(data) {
    var summary = data.summary || {};
    var topHigh = data.top_5_high_value || data.top_5 || [];
    var topSold = data.top_5_most_sold || [];
    var low5 = data.low_5_categories || data.low_5 || [];

    // Summary Cards
    var best = summary.best_performer || {};
    var units = summary.most_units_sold || {};
    var sales = summary.top_sales_value || {};
    var att = summary.attention_needed || {};

    if (elements.catBestName) elements.catBestName.textContent = best.category_name || '—';
    if (elements.catBestMeta) elements.catBestMeta.textContent = best.total_sales ? formatMoney(best.total_sales) + ' • ' + (best.total_units_sold || 0) + ' units' : '—';

    if (elements.catUnitsName) elements.catUnitsName.textContent = units.category_name || '—';
    if (elements.catUnitsMeta) elements.catUnitsMeta.textContent = units.total_units_sold ? (units.total_units_sold + ' units sold') : '—';

    if (elements.catSalesName) elements.catSalesName.textContent = sales.category_name || '—';
    if (elements.catSalesMeta) elements.catSalesMeta.textContent = sales.total_sales ? formatMoney(sales.total_sales) : '—';

    if (elements.catAttName) elements.catAttName.textContent = att.category_name || '—';
    if (elements.catAttMeta) elements.catAttMeta.textContent = att.reason || 'Low units sold';

    // Top 5 High-Value Categories
    renderRankingList(elements.catTop5HighvalueList, topHigh, true, true);

    // Top 5 Most Sold Categories
    renderRankingList(elements.catTop5MostsoldList, topSold, false, true);

    // Low 5 Performing Categories
    renderLowList(elements.catLow5List, low5, true);
  }

  // ── Helper to Render Ranking Lists ────────────────────────
  function renderRankingList(container, items, isRevenue, isCategory) {
    if (!container) return;
    if (!items || items.length === 0) {
      container.innerHTML = '<div style="padding:20px; text-align:center; color:var(--text-light); font-size:13px;">No data recorded for this period.</div>';
      return;
    }

    var html = items.slice(0, 5).map(function (it, idx) {
      var rank = idx + 1;
      var name = isCategory ? (it.category_name || 'General') : (it.product_name || 'Product');
      var units = it.total_units_sold || it.units_sold || 0;
      var amount = parseFloat(it.total_sales_value || it.sales_amount) || 0;
      var pct = parseFloat(it.percentage || it.percentage_contribution) || 0;

      return (
        '<div style="display:flex; align-items:center; justify-content:space-between; padding:12px 0; border-bottom:1px solid #f1f5f9;">' +
          '<div style="display:flex; align-items:center; gap:12px;">' +
            '<span class="rank-badge rank-' + rank + '">' + rank + '</span>' +
            '<div>' +
              '<div style="font-weight:700; color:#0f172a; font-size:13.5px;">' + escapeHtml(name) + '</div>' +
              '<div style="font-size:11.5px; color:#64748b;">' + units + ' units sold' +
                (pct > 0 ? ' • <span style="color:#059669; font-weight:700;">' + pct.toFixed(1) + '% share</span>' : '') +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div style="text-align:right;">' +
            '<div style="font-weight:800; color:#0f172a; font-size:14px;">' + formatMoney(amount) + '</div>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    container.innerHTML = html;
  }

  function renderLowList(container, items, isCategory) {
    if (!container) return;
    if (!items || items.length === 0) {
      container.innerHTML = '<div style="padding:20px; text-align:center; color:#10b981; font-size:13px;">✓ All items performing above threshold.</div>';
      return;
    }

    var html = items.slice(0, 5).map(function (it) {
      var name = isCategory ? (it.category_name || 'General') : (it.product_name || 'Product');
      var units = it.total_units_sold || it.units_sold || 0;
      var amount = parseFloat(it.total_sales_value || it.sales_amount) || 0;

      return (
        '<div style="display:flex; align-items:center; justify-content:space-between; padding:10px 0; border-bottom:1px solid #f1f5f9;">' +
          '<div>' +
            '<div style="font-weight:600; color:#0f172a; font-size:13px;">' + escapeHtml(name) + '</div>' +
            '<div style="font-size:11px; color:#dc2626;">Only ' + units + ' units sold</div>' +
          '</div>' +
          '<div style="font-weight:700; color:#64748b; font-size:13px;">' + formatMoney(amount) + '</div>' +
        '</div>'
      );
    }).join('');

    container.innerHTML = html;
  }

  // ── Event Handlers ────────────────────────────────────────

  // Tab Buttons
  if (elements.tabContainer) {
    elements.tabContainer.addEventListener('click', function (e) {
      var btn = e.target.closest('.analytics-tab-btn');
      if (!btn) return;
      var tab = btn.getAttribute('data-tab');
      if (tab) switchTab(tab);
    });
  }

  // View Analysis Button (Overview -> Product Analysis)
  if (elements.btnGotoProductAnalysis) {
    elements.btnGotoProductAnalysis.addEventListener('click', function () {
      switchTab('productAnalysis');
    });
  }

  // Apply Filter Button
  if (elements.btnApply) {
    elements.btnApply.addEventListener('click', function () {
      state.startDate = elements.startDate ? elements.startDate.value : state.startDate;
      state.endDate = elements.endDate ? elements.endDate.value : state.endDate;

      if (state.currentTab === 'overview') {
        loadOverview();
      } else if (state.currentTab === 'productAnalysis') {
        loadProductAnalysis();
      } else if (state.currentTab === 'categoryAnalysis') {
        loadCategoryAnalysis();
      }
    });
  }

  // Chart Prev / Next Window buttons
  if (elements.btnChartPrev) {
    elements.btnChartPrev.addEventListener('click', function () {
      if (state.windowStartIndex > 0) {
        state.windowStartIndex = Math.max(0, state.windowStartIndex - 7);
        renderBarChartWindow();
      }
    });
  }

  if (elements.btnChartNext) {
    elements.btnChartNext.addEventListener('click', function () {
      if (state.windowStartIndex + 7 < state.allDailyData.length) {
        state.windowStartIndex = Math.min(state.allDailyData.length - 1, state.windowStartIndex + 7);
        renderBarChartWindow();
      }
    });
  }

  // ── Initial Load ──────────────────────────────────────────
  loadOverview();

  window.addEventListener('portal:location-change', function () {
    if (state.currentTab === 'overview') {
      loadOverview();
    } else if (state.currentTab === 'productAnalysis') {
      loadProductAnalysis();
    } else if (state.currentTab === 'categoryAnalysis') {
      loadCategoryAnalysis();
    }
  });

})(window);

