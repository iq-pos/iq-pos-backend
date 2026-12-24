/**
 * Reports Controller for Customer Admin Panel
 * Implements Today's Report, Product Report, Category Report, and Hourly Report
 * with dynamic business_id isolation, view-only web dashboard layout, and PDF download.
 */

(function (global) {
  'use strict';

  var Api = global.Portal.Api;
  var escapeHtml = global.Portal.escapeHtml;
  var toast = global.Portal.toast;

  var user = global.Portal.initPage('reports');
  if (!user) return;

  var businessId = (user && user.business_id) || (global.Portal.Session.user() && global.Portal.Session.user().business_id);
  if (!businessId) {
    console.error('[Reports] No business ID found for user session.');
  }

  // ── State ──────────────────────────────────────────────────
  var state = {
    businessId: businessId,
    businessInfo: null,
    reportType: 'today', // 'today' | 'products' | 'category' | 'hourly'
    preset: 'today',     // 'today' | 'yesterday' | 'last7' | 'thisMonth' | 'custom'
    startDate: '',
    endDate: '',
    hourlyDate: '',
    appliedRange: null,  // { type, startDate, endDate }
    lastAsyncNotice: null,
    submittingJob: false,
    isLoading: false,
    currentReportData: null,
  };

  // ── DOM Elements ───────────────────────────────────────────
  var elements = {
    navStrip: document.getElementById('report-nav-strip'),
    reportTypeSelect: document.getElementById('report-type-select'),
    datePresetSelect: document.getElementById('date-preset-select'),
    filterStartDate: document.getElementById('filter-start-date'),
    filterEndDate: document.getElementById('filter-end-date'),
    filterSingleDate: document.getElementById('filter-single-date'),
    groupQuickRange: document.getElementById('group-quick-range'),
    groupStartDate: document.getElementById('group-start-date'),
    groupEndDate: document.getElementById('group-end-date'),
    groupSingleDate: document.getElementById('group-single-date'),
    groupApplyAction: document.getElementById('group-apply-action'),
    rangeModeNote: document.getElementById('range-mode-note'),
    btnApplyReport: document.getElementById('btn-apply-report'),
    btnDownloadPdf: document.getElementById('btn-download-pdf'),
    btnViewReports: document.getElementById('btn-view-reports'),
    rangeNoticeModal: document.getElementById('range-notice-modal'),
    rangeNoticeOk: document.getElementById('range-notice-ok'),
    container: document.getElementById('report-content-container'),
  };

  // ── Formatting Helpers ─────────────────────────────────────
  function formatMoney(amount) {
    var val = parseFloat(amount) || 0;
    return '₹' + val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatMoneyPdf(amount) {
    var val = parseFloat(amount) || 0;
    return 'Rs ' + val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatInt(val) {
    var num = parseInt(val, 10);
    return isNaN(num) ? 0 : num.toLocaleString('en-IN');
  }

  function formatLocalDate(d) {
    var yyyy = d.getFullYear();
    var mm = String(d.getMonth() + 1).padStart(2, '0');
    var dd = String(d.getDate()).padStart(2, '0');
    return yyyy + '-' + mm + '-' + dd;
  }

  function formatDisplayDate(dateStr) {
    if (!dateStr) return '—';
    var parts = String(dateStr).split('-');
    if (parts.length === 3) {
      return parts[2] + '-' + parts[1] + '-' + parts[0];
    }
    return dateStr;
  }

  function formatRangeDisplay(startDate, endDate) {
    if (!startDate) return '—';
    if (!endDate || startDate === endDate) {
      return formatDisplayDate(startDate);
    }
    return formatDisplayDate(startDate) + '  →  ' + formatDisplayDate(endDate);
  }

  function formatTimestamp(d) {
    var dt = d || new Date();
    return dt.toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });
  }

  // ── Date Presets ───────────────────────────────────────────
  function applyPreset(presetKey) {
    var now = new Date();
    var start = new Date();
    var end = new Date();

    if (presetKey === 'today') {
      // today
    } else if (presetKey === 'yesterday') {
      start.setDate(now.getDate() - 1);
      end.setDate(now.getDate() - 1);
    } else if (presetKey === 'last7') {
      start.setDate(now.getDate() - 6);
    } else if (presetKey === 'thisMonth') {
      start = new Date(now.getFullYear(), now.getMonth(), 1);
    } else if (presetKey === 'custom') {
      return; // keep current inputs
    }

    state.startDate = formatLocalDate(start);
    state.endDate = formatLocalDate(end);
    if (elements.filterStartDate) elements.filterStartDate.value = state.startDate;
    if (elements.filterEndDate) elements.filterEndDate.value = state.endDate;
  }

  // ── Load Business Details ──────────────────────────────────
  function loadBusinessDetails() {
    return Api.get('/api/account/modules')
      .then(function (res) {
        if (res && res.business) {
          state.businessInfo = res.business;
        }
      })
      .catch(function (err) {
        console.warn('[Reports] Could not load business details:', err.message);
      });
  }

  function countInclusiveDays(startDateStr, endDateStr) {
    if (!startDateStr || !endDateStr) return 0;
    var sp = String(startDateStr).split('-').map(Number);
    var ep = String(endDateStr).split('-').map(Number);
    if (sp.length !== 3 || ep.length !== 3 || !sp[0] || !sp[1] || !sp[2] || !ep[0] || !ep[1] || !ep[2]) return 0;
    var sUtc = Date.UTC(sp[0], sp[1] - 1, sp[2]);
    var eUtc = Date.UTC(ep[0], ep[1] - 1, ep[2]);
    if (sUtc > eUtc) return 0;
    return Math.floor((eUtc - sUtc) / 86400000) + 1;
  }

  function isRangeReportType(t) {
    return t === 'today' || t === 'products' || t === 'category';
  }

  function updateRangeModeNote() {
    if (!elements.rangeModeNote) return;
    if (!isRangeReportType(state.reportType)) {
      elements.rangeModeNote.style.display = 'none';
      return;
    }
    var sDate = (elements.filterStartDate && elements.filterStartDate.value) || state.startDate;
    var eDate = (elements.filterEndDate && elements.filterEndDate.value) || state.endDate;
    var days = countInclusiveDays(sDate, eDate);
    if (days <= 0) {
      elements.rangeModeNote.style.display = 'none';
      return;
    }
    elements.rangeModeNote.style.display = 'inline-flex';
    if (days > 10) {
      elements.rangeModeNote.className = 'rep-range-mode-note is-async';
      elements.rangeModeNote.innerHTML =
        '<span>Selected range: <strong>' + days + ' days</strong> (&gt; 10 days) — click <strong>Apply</strong> to generate the PDF in the background for the <strong>View Reports</strong> page.</span>';
    } else {
      elements.rangeModeNote.className = 'rep-range-mode-note';
      elements.rangeModeNote.innerHTML =
        '<span>Selected range: <strong>' + days + (days === 1 ? ' day' : ' days') + '</strong> (1–10 days) — click <strong>Apply</strong> to load the report on screen.</span>';
    }
  }

  function syncFilterControlsForReportType() {
    var isRange = isRangeReportType(state.reportType);
    var isHourly = state.reportType === 'hourly';

    if (elements.groupQuickRange) elements.groupQuickRange.style.display = isRange ? '' : 'none';
    if (elements.groupStartDate) elements.groupStartDate.style.display = isRange ? '' : 'none';
    if (elements.groupEndDate) elements.groupEndDate.style.display = isRange ? '' : 'none';
    if (elements.groupApplyAction) elements.groupApplyAction.style.display = isRange ? '' : 'none';

    if (elements.groupSingleDate) elements.groupSingleDate.style.display = isHourly ? '' : 'none';
    if (elements.filterSingleDate) {
      elements.filterSingleDate.value = state.hourlyDate;
    }

    // Hide Generate Report button when Hourly Report is active
    if (elements.btnDownloadPdf) elements.btnDownloadPdf.style.display = isHourly ? 'none' : 'inline-flex';
    if (elements.btnViewReports) elements.btnViewReports.style.display = 'inline-flex';

    if (elements.navStrip) {
      elements.navStrip.querySelectorAll('[data-report-tab]').forEach(function (btn) {
        btn.classList.toggle('active', btn.getAttribute('data-report-tab') === state.reportType);
      });
    }
    if (elements.reportTypeSelect && elements.reportTypeSelect.value !== state.reportType) {
      elements.reportTypeSelect.value = state.reportType;
    }
    updateRangeModeNote();
  }

  function renderApplyPrompt() {
    if (state.lastAsyncNotice) {
      elements.container.innerHTML =
        '<div class="rep-prompt-card">' +
          '<h3>Background PDF Generation Initiated</h3>' +
          '<p><strong>' + escapeHtml(state.lastAsyncNotice.reportName) + '</strong> for <strong>' + escapeHtml(state.lastAsyncNotice.rangeLabel) + '</strong> (' + state.lastAsyncNotice.days + ' days) is generating in the background. Open the <strong>View Reports</strong> page to view or download your PDF.</p>' +
          '<a href="view-reports.html" class="btn btn-primary" style="text-decoration:none;background:#0f172a;border-color:#0f172a;">👁 Go to View Reports</a>' +
        '</div>';
      return;
    }
    elements.container.innerHTML =
      '<div class="rep-prompt-card">' +
        '<h3>Select Date Range &amp; Click Apply</h3>' +
        '<p>Choose your Start Date and End Date above, then click <strong>Apply</strong>. Date ranges of 10 days or less load directly on screen; ranges over 10 days generate a PDF in the background for the <strong>View Reports</strong> page.</p>' +
      '</div>';
  }

  function openOverTenDaysPopup() {
    if (elements.rangeNoticeModal) {
      elements.rangeNoticeModal.style.display = 'flex';
    }
  }

  function closeOverTenDaysPopup() {
    if (elements.rangeNoticeModal) {
      elements.rangeNoticeModal.style.display = 'none';
    }
  }

  function triggerAsyncBackgroundPdf(targetType, sDate, eDate, days) {
    state.lastAsyncNotice = {
      reportName: getReportLabel(targetType),
      rangeLabel: formatRangeDisplay(sDate, eDate),
      days: days,
    };
    state.currentReportData = null;
    state.appliedRange = null;
    renderApplyPrompt();
    openOverTenDaysPopup();

    if (state.submittingJob) return;
    state.submittingJob = true;

    Api.post('/api/reports/today/generate', {
      startDate: sDate,
      endDate: eDate,
      report_type: targetType,
      filters: {},
    })
      .then(function (res) {
        toast((res && res.message) || 'Background PDF report generation started.');
      })
      .catch(function (err) {
        toast((err && err.message) || 'Failed to schedule background PDF report.', 'error');
      })
      .finally(function () {
        state.submittingJob = false;
      });
  }

  function handleApplyDateRange() {
    if (!isRangeReportType(state.reportType)) return;
    var sDate = (elements.filterStartDate && elements.filterStartDate.value) || '';
    var eDate = (elements.filterEndDate && elements.filterEndDate.value) || '';
    if (!sDate || !eDate) {
      toast('Please select both Start Date and End Date.', 'error');
      return;
    }
    if (sDate > eDate) {
      toast('Start Date cannot be later than End Date.', 'error');
      return;
    }
    state.startDate = sDate;
    state.endDate = eDate;

    var days = countInclusiveDays(sDate, eDate);
    if (days > 10) {
      // More than 10 days: do NOT execute normal Business Reports query
      triggerAsyncBackgroundPdf(state.reportType, sDate, eDate, days);
      return;
    }

    state.lastAsyncNotice = null;
    state.appliedRange = { type: state.reportType, startDate: sDate, endDate: eDate };
    fetchCurrentReport();
  }

  // ── Fetch Report ───────────────────────────────────────────
  function fetchCurrentReport() {
    if (!state.businessId) {
      renderError('Business ID is missing from user session. Please log in again.');
      return;
    }

    state.reportType = (elements.reportTypeSelect && elements.reportTypeSelect.value) || state.reportType || 'today';
    syncFilterControlsForReportType();

    var todayStr = formatLocalDate(new Date());
    state.startDate = (elements.filterStartDate && elements.filterStartDate.value) || todayStr;
    state.endDate = (elements.filterEndDate && elements.filterEndDate.value) || state.startDate;
    if (state.reportType === 'hourly') {
      state.hourlyDate = (elements.filterSingleDate && elements.filterSingleDate.value) || state.hourlyDate || todayStr;
    }

    renderLoading();

    var endpoint = '/api/reports/' + encodeURIComponent(state.reportType);
    var params;
    if (state.reportType === 'hourly') {
      params = '?startDate=' + encodeURIComponent(state.hourlyDate) +
               '&endDate=' + encodeURIComponent(state.hourlyDate) +
               '&business_id=' + encodeURIComponent(state.businessId);
    } else {
      params = '?startDate=' + encodeURIComponent(state.startDate) +
               '&endDate=' + encodeURIComponent(state.endDate) +
               '&business_id=' + encodeURIComponent(state.businessId);
    }

    Api.get(endpoint + params)
      .then(function (res) {
        state.currentReportData = res;
        switch (state.reportType) {
          case 'today':
            renderTodaysReport(res);
            break;
          case 'products':
            renderProductReport(res);
            break;
          case 'category':
            renderCategoryReport(res);
            break;
          case 'hourly':
            renderHourlyReport(res);
            break;
          default:
            renderError('Unknown report type: ' + state.reportType);
        }
      })
      .catch(function (err) {
        state.currentReportData = null;
        renderError(err.message || 'Failed to retrieve report data.');
      });
  }

  // ── State Renderers ────────────────────────────────────────
  function renderLoading() {
    elements.container.innerHTML =
      '<div class="state" style="padding: 60px 20px; text-align: center;">' +
        '<span class="emoji" style="font-size: 38px; display: inline-block; animation: spin 1s infinite linear;">⏳</span>' +
        '<p style="margin-top: 14px; font-weight: 600; color: #475569;">Fetching ' + escapeHtml(getReportLabel(state.reportType)) + ' data…</p>' +
      '</div>';
  }

  function renderError(msg) {
    elements.container.innerHTML =
      '<div class="state" style="padding: 60px 20px; text-align: center;">' +
        '<span class="emoji" style="font-size: 40px;">⚠️</span>' +
        '<p style="margin-top: 14px; font-weight: 700; color: #dc2626;">Error Loading Report</p>' +
        '<p style="color: #64748b; font-size: 13.5px; max-width: 480px; margin: 6px auto 16px;">' + escapeHtml(msg) + '</p>' +
        '<button type="button" class="btn btn-secondary" onclick="window.__retryReport()">Retry</button>' +
      '</div>';
  }

  window.__retryReport = function () {
    fetchCurrentReport();
  };

  function getReportLabel(type) {
    switch (type) {
      case 'today': return "Today's Report";
      case 'products': return 'Product Report';
      case 'category': return 'Category Report';
      case 'hourly': return 'Hourly Report';
      default: return 'Report';
    }
  }

  function getBusinessDisplayName() {
    if (state.businessInfo && state.businessInfo.company_name) {
      return state.businessInfo.company_name;
    }
    if (user && user.company_name) {
      return user.company_name;
    }
    return 'IQ Restaurant POS';
  }

  // ══════════════════════════════════════════════════════════
  //  1. TODAY'S REPORT RENDERER
  // ══════════════════════════════════════════════════════════
  function renderTodaysReport(res) {
    var sum = (res && res.summary) || {};
    var zRev = sum.z_report_revenue || {};
    var pBreakdown = sum.payment_breakdown || [];
    var rBreakdown = sum.refund_breakdown || [];

    var grossSales = parseFloat(sum.gross_sales) || 0;
    var totalRefunds = parseFloat(sum.total_refunds) || 0;
    var netSales = parseFloat(sum.net_sales) || 0;
    var totalOrders = parseInt(sum.total_order_count, 10) || 0;
    var expectedCash = parseFloat(sum.expected_cash) || 0;
    var actualCash = sum.actual_cash !== null && sum.actual_cash !== undefined ? parseFloat(sum.actual_cash) : null;
    var discrepancy = sum.discrepancy !== null && sum.discrepancy !== undefined ? parseFloat(sum.discrepancy) : null;
    var status = sum.status || 'Closed';

    var html = '<div class="report-view-container">';

    // Banner
    html +=
      '<div class="report-banner">' +
        '<div class="report-banner-left">' +
          '<div class="report-banner-title">' +
            '<span>📅</span> Today\'s Sales &amp; Cash Reconciliation' +
          '</div>' +
          '<div class="report-banner-subtitle">' +
            escapeHtml(getBusinessDisplayName()) + ' • ' + escapeHtml(sum.shift_number || ('Period: ' + formatRangeDisplay(state.startDate, state.endDate))) +
          '</div>' +
        '</div>' +
        '<div class="report-banner-badges">' +
          '<span class="report-pill green"><span>✓</span> Status: ' + escapeHtml(status) + '</span>' +
          '<span class="report-pill"><span>🕒</span> Generated: ' + escapeHtml(formatTimestamp()) + '</span>' +
        '</div>' +
      '</div>';

    // KPI Cards
    html +=
      '<div class="report-kpi-grid">' +
        '<div class="report-kpi-card green">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Gross Sales</span>' +
            '<span class="report-kpi-icon">💰</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatMoney(grossSales) + '</div>' +
          '<div class="report-kpi-sub">Total revenue before refunds</div>' +
        '</div>' +

        '<div class="report-kpi-card rose">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Total Refunds</span>' +
            '<span class="report-kpi-icon">↩️</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatMoney(totalRefunds) + '</div>' +
          '<div class="report-kpi-sub">' + formatInt(sum.total_refund_count || 0) + ' refund transaction(s)</div>' +
        '</div>' +

        '<div class="report-kpi-card purple">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Net Sales</span>' +
            '<span class="report-kpi-icon">📈</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatMoney(netSales) + '</div>' +
          '<div class="report-kpi-sub">Gross sales minus total refunds</div>' +
        '</div>' +

        '<div class="report-kpi-card amber">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Completed Orders</span>' +
            '<span class="report-kpi-icon">🧾</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatInt(totalOrders) + '</div>' +
          '<div class="report-kpi-sub">' + formatInt(sum.total_refunded_orders || 0) + ' order(s) refunded</div>' +
        '</div>' +
      '</div>';

    // 2-Column: Payments & Refunds
    html += '<div class="report-grid-2col">';

    // Left: Payment Methods Breakdown
    html +=
      '<div class="report-section-card">' +
        '<div class="report-section-head">' +
          '<h3 class="report-section-title"><span>💳</span> Payment Method Breakdown</h3>' +
          '<span class="report-section-badge">' + pBreakdown.length + ' methods</span>' +
        '</div>';

    if (pBreakdown.length === 0) {
      html += '<div style="padding: 24px; text-align: center; color: #94a3b8;">No payment records for this period.</div>';
    } else {
      html +=
        '<table class="report-table">' +
          '<thead>' +
            '<tr>' +
              '<th>Method</th>' +
              '<th class="text-center">Orders</th>' +
              '<th class="text-right">Total Amount</th>' +
              '<th class="text-right">% Share</th>' +
            '</tr>' +
          '</thead>' +
          '<tbody>';

      pBreakdown.forEach(function (pm) {
        var amt = parseFloat(pm.total_amount) || 0;
        var pct = grossSales > 0 ? ((amt / grossSales) * 100).toFixed(1) : '0.0';
        html +=
          '<tr>' +
            '<td><strong style="color: #1e293b;">' + escapeHtml(pm.payment_method) + '</strong></td>' +
            '<td class="text-center">' + formatInt(pm.order_count) + '</td>' +
            '<td class="text-right">' + formatMoney(amt) + '</td>' +
            '<td class="text-right"><span class="badge badge-primary" style="font-size: 11px;">' + pct + '%</span></td>' +
          '</tr>';
      });

      html +=
          '</tbody>' +
          '<tfoot class="report-table-footer">' +
            '<tr>' +
              '<td>Total</td>' +
              '<td class="text-center">' + formatInt(totalOrders) + '</td>' +
              '<td class="text-right">' + formatMoney(grossSales) + '</td>' +
              '<td class="text-right">100%</td>' +
            '</tr>' +
          '</tfoot>' +
        '</table>';
    }
    html += '</div>';

    // Right: Refunds Breakdown
    html +=
      '<div class="report-section-card">' +
        '<div class="report-section-head">' +
          '<h3 class="report-section-title"><span>↩️</span> Refunds Breakdown</h3>' +
          '<span class="report-section-badge">' + rBreakdown.length + ' methods</span>' +
        '</div>';

    if (rBreakdown.length === 0) {
      html += '<div style="padding: 24px; text-align: center; color: #94a3b8;">No refunds recorded for this period.</div>';
    } else {
      html +=
        '<table class="report-table">' +
          '<thead>' +
            '<tr>' +
              '<th>Method</th>' +
              '<th class="text-center">Refunded Orders</th>' +
              '<th class="text-center">Count</th>' +
              '<th class="text-right">Amount</th>' +
            '</tr>' +
          '</thead>' +
          '<tbody>';

      rBreakdown.forEach(function (rm) {
        html +=
          '<tr>' +
            '<td><strong style="color: #e11d48;">' + escapeHtml(rm.payment_method) + '</strong></td>' +
            '<td class="text-center">' + formatInt(rm.refunded_order_count || 1) + '</td>' +
            '<td class="text-center">' + formatInt(rm.refund_count || 1) + '</td>' +
            '<td class="text-right" style="color: #e11d48; font-weight: 700;">' + formatMoney(rm.total_amount) + '</td>' +
          '</tr>';
      });

      html +=
          '</tbody>' +
          '<tfoot class="report-table-footer">' +
            '<tr>' +
              '<td>Total Refunds</td>' +
              '<td class="text-center">' + formatInt(sum.total_refunded_orders || 0) + '</td>' +
              '<td class="text-center">' + formatInt(sum.total_refund_count || 0) + '</td>' +
              '<td class="text-right" style="color: #e11d48;">' + formatMoney(totalRefunds) + '</td>' +
            '</tr>' +
          '</tfoot>' +
        '</table>';
    }
    html += '</div>';
    html += '</div>'; // end 2-col

    // 2-Column: Revenue Summary & Cash Drawer Reconciliation
    html += '<div class="report-grid-2col">';

    // Left: Detailed Revenue & Deductions
    var zGross = zRev.gross_sales !== undefined ? (parseFloat(zRev.gross_sales) || 0) : grossSales;
    var zDiscount = parseFloat(zRev.discount) || 0;
    var zCoupons = parseFloat(zRev.coupons) || 0;
    var zGst = parseFloat(zRev.gst) || 0;
    var zRoundOff = parseFloat(zRev.round_off !== undefined ? zRev.round_off : (sum.round_off || 0)) || 0;
    var zNetSales = zGross - zDiscount - zCoupons;
    var zTotalCollection = zNetSales + zGst + zRoundOff;

    var zTaxBreakdown = (Array.isArray(zRev.tax_breakdown) && zRev.tax_breakdown.length > 0)
      ? zRev.tax_breakdown
      : (Array.isArray(sum.tax_breakdown) ? sum.tax_breakdown : []);
    var taxSubRowsHtml = '';
    var hasDetailedTaxes = zTaxBreakdown.some(function (t) { return !t.is_default || (zTaxBreakdown.length > 1); });
    if (hasDetailedTaxes) {
      zTaxBreakdown.forEach(function (t) {
        var tAmt = parseFloat(t.tax_amount) || 0;
        if (tAmt <= 0) return;
        var tPct = parseFloat(t.percentage);
        var pctLabel = isFinite(tPct) && tPct > 0 ? ' (' + parseFloat(tPct.toFixed(4)) + '%)' : '';
        taxSubRowsHtml +=
          '<tr><td style="padding-left: 24px; color: #475569; font-size: 12.5px;">↳ ' + escapeHtml(t.name || 'Tax') + pctLabel + '</td>' +
          '<td class="text-right" style="color: #0284c7; font-size: 12.5px;">+ ' + formatMoney(tAmt) + '</td></tr>';
      });
    }

    html +=
      '<div class="report-section-card">' +
        '<div class="report-section-head">' +
          '<h3 class="report-section-title"><span>📊</span> Revenue &amp; Deductions Breakdown</h3>' +
          '<span class="report-section-badge">Sales Summary</span>' +
        '</div>' +
        '<table class="report-table">' +
          '<tbody>' +
            '<tr><td>Gross Sales (Items Total)</td><td class="text-right">' + formatMoney(zGross) + '</td></tr>' +
            '<tr><td>Discounts (Item &amp; Cart)</td><td class="text-right" style="color: #f43f5e;">- ' + formatMoney(zDiscount) + '</td></tr>' +
            '<tr><td>Coupons &amp; Vouchers</td><td class="text-right" style="color: #f43f5e;">- ' + formatMoney(zCoupons) + '</td></tr>' +
            '<tr><td>Tax / GST Collection</td><td class="text-right" style="color: #0284c7;">+ ' + formatMoney(zGst) + '</td></tr>' +
            taxSubRowsHtml +
            '<tr><td>Round Off Adjustment</td><td class="text-right">' + formatMoney(zRoundOff) + '</td></tr>' +
            '<tr style="background: #f8fafc; font-weight: 700;">' +
              '<td><strong>Net Sales</strong> <span style="font-weight: 500; color: #64748b; font-size: 12px;">(Excl. GST)</span></td>' +
              '<td class="text-right" style="color: #0f172a; font-size: 14px;"><strong>' + formatMoney(zNetSales) + '</strong></td>' +
            '</tr>' +
            '<tr style="background: #f1f5f9; font-weight: 800;">' +
              '<td><strong>Total Collection</strong> <span style="font-weight: 600; color: #059669; font-size: 12px;">(Incl. GST)</span></td>' +
              '<td class="text-right" style="color: #10b981; font-size: 15px;"><strong>' + formatMoney(zTotalCollection) + '</strong></td>' +
            '</tr>' +
          '</tbody>' +
        '</table>' +
      '</div>';

    // Right: Cash Drawer Reconciliation
    html +=
      '<div class="report-section-card">' +
        '<div class="report-section-head">' +
          '<h3 class="report-section-title"><span>💵</span> Cash Drawer Reconciliation</h3>' +
          '<span class="report-section-badge">Drawer Float</span>' +
        '</div>' +
        '<table class="report-table">' +
          '<tbody>' +
            '<tr><td>Opening Float</td><td class="text-right">' + formatMoney(sum.opening_float) + '</td></tr>' +
            '<tr><td>Cash In (Additions)</td><td class="text-right" style="color: #10b981;">+ ' + formatMoney(sum.cash_in) + '</td></tr>' +
            '<tr><td>Cash Out (Payouts &amp; Drops)</td><td class="text-right" style="color: #f43f5e;">- ' + formatMoney(sum.cash_out) + '</td></tr>' +
            '<tr><td>Cash Sales (' + formatInt(sum.cash_order_count || 0) + ' orders)</td><td class="text-right" style="color: #10b981;">+ ' + formatMoney(sum.cash_sales) + '</td></tr>' +
            '<tr><td>Cash Refunds (' + formatInt(sum.cash_refund_count || 0) + ' refunds)</td><td class="text-right" style="color: #f43f5e;">- ' + formatMoney(sum.cash_refunds) + '</td></tr>' +
            '<tr style="background: #f8fafc; font-weight: 700;">' +
              '<td><strong>Expected Cash in Drawer</strong></td>' +
              '<td class="text-right" style="font-size: 14px; color: #1e293b;"><strong>' + formatMoney(expectedCash) + '</strong></td>' +
            '</tr>' +
            '<tr>' +
              '<td>Actual Counted Cash</td>' +
              '<td class="text-right">' + (actualCash !== null ? formatMoney(actualCash) : '<span style="color: #94a3b8;">Shift Active (Uncounted)</span>') + '</td>' +
            '</tr>' +
            '<tr style="background: ' + (discrepancy !== null && discrepancy !== 0 ? '#fef2f2' : '#f0fdf4') + ';">' +
              '<td><strong>Variance / Discrepancy</strong></td>' +
              '<td class="text-right" style="font-weight: 800; color: ' + (discrepancy !== null && discrepancy < 0 ? '#dc2626' : (discrepancy !== null && discrepancy > 0 ? '#d97706' : '#16a34a')) + ';">' +
                (discrepancy !== null ? formatMoney(discrepancy) : '—') +
              '</td>' +
            '</tr>' +
          '</tbody>' +
        '</table>' +
      '</div>';

    html += '</div>'; // end 2-col
    html += '</div>'; // end container

    elements.container.innerHTML = html;
  }

  // ══════════════════════════════════════════════════════════
  //  2. PRODUCT REPORT RENDERER
  // ══════════════════════════════════════════════════════════
  function renderProductReport(res) {
    var cats = (res && res.categories) || [];
    var sum = (res && res.summary) || {};

    var totalQty = parseInt(sum.total_qty, 10) || 0;
    var totalRefundQty = parseInt(sum.total_refund_qty, 10) || 0;
    var totalNetQty = parseInt(sum.total_net_qty, 10) || 0;
    var totalSales = parseFloat(sum.total_product_sales) || 0;
    var totalProducts = parseInt(sum.total_products, 10) || 0;
    var totalCategories = cats.length;

    var html = '<div class="report-view-container">';

    // Banner
    html +=
      '<div class="report-banner">' +
        '<div class="report-banner-left">' +
          '<div class="report-banner-title">' +
            '<span>📦</span> Product Sales &amp; Quantity Performance' +
          '</div>' +
          '<div class="report-banner-subtitle">' +
            escapeHtml(getBusinessDisplayName()) + ' • ' + escapeHtml('Period: ' + formatRangeDisplay(state.startDate, state.endDate)) +
          '</div>' +
        '</div>' +
        '<div class="report-banner-badges">' +
          '<span class="report-pill green"><span>✓</span> ' + totalProducts + ' Unique Products Sold</span>' +
          '<span class="report-pill"><span>🕒</span> Generated: ' + escapeHtml(formatTimestamp()) + '</span>' +
        '</div>' +
      '</div>';

    // KPI Cards
    html +=
      '<div class="report-kpi-grid">' +
        '<div class="report-kpi-card green">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Net Product Sales</span>' +
            '<span class="report-kpi-icon">💰</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatMoney(totalSales) + '</div>' +
          '<div class="report-kpi-sub">Total amount excluding refunds</div>' +
        '</div>' +

        '<div class="report-kpi-card purple">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Net Quantity Sold</span>' +
            '<span class="report-kpi-icon">📊</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatInt(totalNetQty) + '</div>' +
          '<div class="report-kpi-sub">' + formatInt(totalQty) + ' gross sold - ' + formatInt(totalRefundQty) + ' refunded</div>' +
        '</div>' +

        '<div class="report-kpi-card amber">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Products Active</span>' +
            '<span class="report-kpi-icon">🏷️</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatInt(totalProducts) + '</div>' +
          '<div class="report-kpi-sub">Across ' + totalCategories + ' product categories</div>' +
        '</div>' +

        '<div class="report-kpi-card rose">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Refunded Items</span>' +
            '<span class="report-kpi-icon">↩️</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatInt(totalRefundQty) + '</div>' +
          '<div class="report-kpi-sub">' + (totalQty > 0 ? ((totalRefundQty / totalQty) * 100).toFixed(1) : 0) + '% refund rate</div>' +
        '</div>' +
      '</div>';

    if (cats.length === 0) {
      html +=
        '<div class="report-section-card" style="padding: 48px 20px; text-align: center;">' +
          '<span style="font-size: 38px;">📭</span>' +
          '<p style="margin-top: 12px; font-weight: 700; color: #475569;">No Product Sales Found</p>' +
          '<p style="color: #94a3b8; font-size: 13px;">No completed sales recorded for this date range.</p>' +
        '</div>';
    } else {
      // Loop Categories
      cats.forEach(function (cat) {
        var catAmt = parseFloat(cat.total_amount) || 0;
        var prods = cat.products || [];

        html +=
          '<div class="report-category-card">' +
            '<div class="report-category-header">' +
              '<div style="display: flex; align-items: center; gap: 8px;">' +
                '<span style="font-size: 16px;">📁</span>' +
                '<span>' + escapeHtml(cat.category_name) + '</span>' +
                '<span class="report-section-badge">' + prods.length + ' items</span>' +
              '</div>' +
              '<div style="display: flex; align-items: center; gap: 14px;">' +
                '<span style="font-size: 12.5px; color: #64748b;">Net Qty: <strong>' + formatInt(cat.total_net_qty) + '</strong></span>' +
                '<span style="font-size: 14px; font-weight: 800; color: #0f172a;">' + formatMoney(catAmt) + '</span>' +
                '<span class="badge badge-primary" style="font-size: 11px;">' + cat.percentage_share + '% share</span>' +
              '</div>' +
            '</div>' +
            '<table class="report-table">' +
              '<thead>' +
                '<tr>' +
                  '<th>Product Name</th>' +
                  '<th class="text-right">Unit Price</th>' +
                  '<th class="text-center">Qty Sold</th>' +
                  '<th class="text-center">Refund Qty</th>' +
                  '<th class="text-center">Net Qty</th>' +
                  '<th class="text-right">Net Sales</th>' +
                '</tr>' +
              '</thead>' +
              '<tbody>';

        prods.forEach(function (p) {
          var pAmt = parseFloat(p.net_amount) || 0;
          var varOpts = Array.isArray(p.variation_options) ? p.variation_options : [];
          var title = p.parent_product_name || p.product_name;
          var varHtml = '';
          if (varOpts.length > 0) {
            varHtml = '<div style="font-size:11.5px;color:#64748b;margin-top:2px;">' +
              varOpts.map(function (v) {
                return escapeHtml(v.attribute_name ? (v.attribute_name + ': ' + v.option_name) : v.option_name);
              }).join(' • ') + '</div>';
          } else if (p.variation_label) {
            varHtml = '<div style="font-size:11.5px;color:#64748b;margin-top:2px;">' + escapeHtml(p.variation_label) + '</div>';
          }
          var unitPrice = parseFloat(p.unit_price) || (p.net_qty > 0 ? pAmt / p.net_qty : 0);
          html +=
            '<tr>' +
              '<td><strong>' + escapeHtml(title) + '</strong>' + varHtml + '</td>' +
              '<td class="text-right">' + formatMoney(unitPrice) + '</td>' +
              '<td class="text-center">' + formatInt(p.qty_sold) + '</td>' +
              '<td class="text-center" style="color: ' + (p.refund_qty > 0 ? '#e11d48' : '#94a3b8') + ';">' + formatInt(p.refund_qty) + '</td>' +
              '<td class="text-center"><strong style="color: #0f172a;">' + formatInt(p.net_qty) + '</strong></td>' +
              '<td class="text-right" style="font-weight: 700; color: #1e293b;">' + formatMoney(pAmt) + '</td>' +
            '</tr>';
        });

        html +=
              '</tbody>' +
              '<tfoot class="report-table-footer">' +
                '<tr>' +
                  '<td>Subtotal: ' + escapeHtml(cat.category_name) + '</td>' +
                  '<td></td>' +
                  '<td class="text-center">' + formatInt(cat.total_qty) + '</td>' +
                  '<td class="text-center" style="color: #e11d48;">' + formatInt(cat.total_refund_qty) + '</td>' +
                  '<td class="text-center"><strong>' + formatInt(cat.total_net_qty) + '</strong></td>' +
                  '<td class="text-right" style="color: #0f172a;"><strong>' + formatMoney(catAmt) + '</strong></td>' +
                '</tr>' +
              '</tfoot>' +
            '</table>' +
          '</div>';
      });

      // Grand Total Box
      html +=
        '<div class="report-section-card" style="padding: 16px 22px; background: #f8fafc; border: 2px solid #e2e8f0; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 14px;">' +
          '<div>' +
            '<div style="font-size: 15px; font-weight: 800; color: #0f172a;">GRAND TOTAL SUMMARY</div>' +
            '<div style="font-size: 12.5px; color: #64748b;">' + totalCategories + ' Categories • ' + totalProducts + ' Products</div>' +
          '</div>' +
          '<div style="display: flex; gap: 24px; align-items: center;">' +
            '<div style="text-align: right;">' +
              '<div style="font-size: 11px; font-weight: 700; color: #64748b; text-transform: uppercase;">Total Net Qty</div>' +
              '<div style="font-size: 18px; font-weight: 800; color: #0f172a;">' + formatInt(totalNetQty) + '</div>' +
            '</div>' +
            '<div style="text-align: right;">' +
              '<div style="font-size: 11px; font-weight: 700; color: #64748b; text-transform: uppercase;">Total Sales</div>' +
              '<div style="font-size: 20px; font-weight: 800; color: #10b981;">' + formatMoney(totalSales) + '</div>' +
            '</div>' +
          '</div>' +
        '</div>';
    }

    html += '</div>'; // end container
    elements.container.innerHTML = html;
  }

  // ══════════════════════════════════════════════════════════
  //  3. CATEGORY REPORT RENDERER
  // ══════════════════════════════════════════════════════════
  function renderCategoryReport(res) {
    var cats = (res && res.categories) || [];
    var sum = (res && res.summary) || {};

    var totalQty = parseInt(sum.total_qty, 10) || 0;
    var totalRefundQty = parseInt(sum.total_refund_qty, 10) || 0;
    var totalNetQty = parseInt(sum.total_net_qty, 10) || 0;
    var totalSales = parseFloat(sum.total_product_sales) || 0;
    var totalCategories = cats.length;

    var html = '<div class="report-view-container">';

    // Banner
    html +=
      '<div class="report-banner">' +
        '<div class="report-banner-left">' +
          '<div class="report-banner-title">' +
            '<span>📑</span> Category Performance &amp; Revenue Breakdown' +
          '</div>' +
          '<div class="report-banner-subtitle">' +
            escapeHtml(getBusinessDisplayName()) + ' • ' + escapeHtml('Period: ' + formatRangeDisplay(state.startDate, state.endDate)) +
          '</div>' +
        '</div>' +
        '<div class="report-banner-badges">' +
          '<span class="report-pill green"><span>✓</span> ' + totalCategories + ' Categories Active</span>' +
          '<span class="report-pill"><span>🕒</span> Generated: ' + escapeHtml(formatTimestamp()) + '</span>' +
        '</div>' +
      '</div>';

    // KPI Cards
    html +=
      '<div class="report-kpi-grid">' +
        '<div class="report-kpi-card green">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Total Category Sales</span>' +
            '<span class="report-kpi-icon">💰</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatMoney(totalSales) + '</div>' +
          '<div class="report-kpi-sub">Total revenue across categories</div>' +
        '</div>' +

        '<div class="report-kpi-card purple">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Net Items Sold</span>' +
            '<span class="report-kpi-icon">🛍️</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatInt(totalNetQty) + '</div>' +
          '<div class="report-kpi-sub">' + formatInt(totalQty) + ' sold - ' + formatInt(totalRefundQty) + ' returns</div>' +
        '</div>' +

        '<div class="report-kpi-card amber">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Active Categories</span>' +
            '<span class="report-kpi-icon">📁</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatInt(totalCategories) + '</div>' +
          '<div class="report-kpi-sub">' + formatInt(sum.total_products || 0) + ' unique items cataloged</div>' +
        '</div>' +

        '<div class="report-kpi-card rose">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Refunded Items</span>' +
            '<span class="report-kpi-icon">↩️</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatInt(totalRefundQty) + '</div>' +
          '<div class="report-kpi-sub">Items returned across categories</div>' +
        '</div>' +
      '</div>';

    if (cats.length === 0) {
      html +=
        '<div class="report-section-card" style="padding: 48px 20px; text-align: center;">' +
          '<span style="font-size: 38px;">📭</span>' +
          '<p style="margin-top: 12px; font-weight: 700; color: #475569;">No Category Sales Found</p>' +
          '<p style="color: #94a3b8; font-size: 13px;">No completed category sales recorded for this date range.</p>' +
        '</div>';
    } else {
      // Category Breakdown Table
      html +=
        '<div class="report-section-card">' +
          '<div class="report-section-head">' +
            '<h3 class="report-section-title"><span>📊</span> Category Performance Summary</h3>' +
            '<span class="report-section-badge">' + totalCategories + ' categories</span>' +
          '</div>' +
          '<table class="report-table">' +
            '<thead>' +
              '<tr>' +
                '<th>Category</th>' +
                '<th class="text-center">Products</th>' +
                '<th class="text-center">Sold Qty</th>' +
                '<th class="text-center">Refund Qty</th>' +
                '<th class="text-center">Net Qty</th>' +
                '<th class="text-right">Net Sales</th>' +
                '<th class="text-right" style="min-width: 140px;">% Share</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody>';

      cats.forEach(function (cat) {
        var catAmt = parseFloat(cat.total_amount) || 0;
        var share = parseFloat(cat.percentage_share) || 0;

        html +=
          '<tr>' +
            '<td><strong style="color: #0f172a;">' + escapeHtml(cat.category_name) + '</strong></td>' +
            '<td class="text-center">' + formatInt(cat.product_count) + '</td>' +
            '<td class="text-center">' + formatInt(cat.total_qty) + '</td>' +
            '<td class="text-center" style="color: ' + (cat.total_refund_qty > 0 ? '#e11d48' : '#94a3b8') + ';">' + formatInt(cat.total_refund_qty) + '</td>' +
            '<td class="text-center"><strong style="color: #1e293b;">' + formatInt(cat.total_net_qty) + '</strong></td>' +
            '<td class="text-right"><strong style="color: #1e293b;">' + formatMoney(catAmt) + '</strong></td>' +
            '<td class="text-right">' +
              '<div style="display: flex; align-items: center; justify-content: flex-end; gap: 8px;">' +
                '<div class="report-progress-track" style="width: 70px;">' +
                  '<div class="report-progress-fill" style="width: ' + Math.min(100, share) + '%;"></div>' +
                '</div>' +
                '<span style="font-weight: 700; font-size: 12px; min-width: 42px;">' + share + '%</span>' +
              '</div>' +
            '</td>' +
          '</tr>';
      });

      html +=
            '</tbody>' +
            '<tfoot class="report-table-footer">' +
              '<tr>' +
                '<td>Total</td>' +
                '<td class="text-center">' + formatInt(sum.total_products || 0) + '</td>' +
                '<td class="text-center">' + formatInt(totalQty) + '</td>' +
                '<td class="text-center" style="color: #e11d48;">' + formatInt(totalRefundQty) + '</td>' +
                '<td class="text-center"><strong>' + formatInt(totalNetQty) + '</strong></td>' +
                '<td class="text-right" style="color: #10b981;"><strong>' + formatMoney(totalSales) + '</strong></td>' +
                '<td class="text-right">100%</td>' +
              '</tr>' +
            '</tfoot>' +
          '</table>' +
        '</div>';

      // Category-grouped Products, Variations & Modifiers Breakdown
      cats.forEach(function (cat) {
        var catAmt = parseFloat(cat.total_amount) || 0;
        var prods = cat.products || [];
        html +=
          '<div class="report-category-card" style="margin-top: 20px;">' +
            '<div class="report-category-header">' +
              '<div style="display: flex; align-items: center; gap: 8px;">' +
                '<span style="font-size: 16px;">📁</span>' +
                '<span>' + escapeHtml(cat.category_name) + '</span>' +
                '<span class="report-section-badge">' + prods.length + ' items</span>' +
              '</div>' +
              '<div style="display: flex; align-items: center; gap: 14px;">' +
                '<span style="font-size: 12.5px; color: #64748b;">Net Qty: <strong>' + formatInt(cat.total_net_qty) + '</strong></span>' +
                '<span style="font-size: 14px; font-weight: 800; color: #0f172a;">' + formatMoney(catAmt) + '</span>' +
                '<span class="badge badge-primary" style="font-size: 11px;">' + cat.percentage_share + '% share</span>' +
              '</div>' +
            '</div>' +
            '<table class="report-table">' +
              '<thead>' +
                '<tr>' +
                  '<th>Product / Variation / Modifiers</th>' +
                  '<th class="text-center">Sold Qty</th>' +
                  '<th class="text-center">Refund Qty</th>' +
                  '<th class="text-center">Net Qty</th>' +
                  '<th class="text-right">Base</th>' +
                  '<th class="text-right">Modifiers</th>' +
                  '<th class="text-right">Combined Total</th>' +
                '</tr>' +
              '</thead>' +
              '<tbody>';

        prods.forEach(function (p) {
          var varOpts = Array.isArray(p.variation_options) ? p.variation_options : [];
          var mods = Array.isArray(p.modifiers) ? p.modifiers : [];
          var title = p.parent_product_name || p.product_name;
          var varHtml = '';
          if (varOpts.length > 0) {
            varHtml = '<div style="font-size:11.5px;color:#64748b;margin-top:2px;">' +
              varOpts.map(function (v) {
                return escapeHtml(v.attribute_name ? (v.attribute_name + ': ' + v.option_name) : v.option_name);
              }).join(' • ') + '</div>';
          } else if (p.variation_label) {
            varHtml = '<div style="font-size:11.5px;color:#64748b;margin-top:2px;">' + escapeHtml(p.variation_label) + '</div>';
          }
          var modsAmt = p.modifiers_net_amount != null
            ? (parseFloat(p.modifiers_net_amount) || 0)
            : mods.reduce(function (s, m) { return s + (parseFloat(m.net_amount != null ? m.net_amount : m.amount) || 0); }, 0);
          var netAmt = parseFloat(p.net_amount) || 0;
          var baseAmt = p.base_net_amount != null
            ? (parseFloat(p.base_net_amount) || 0)
            : Math.max(0, netAmt - modsAmt);
          var combined = mods.length > 0 ? (netAmt > 0 ? netAmt : baseAmt + modsAmt) : netAmt;

          html +=
            '<tr>' +
              '<td><strong>' + escapeHtml(title) + '</strong>' + varHtml + '</td>' +
              '<td class="text-center">' + formatInt(p.qty_sold) + '</td>' +
              '<td class="text-center" style="color: ' + (p.refund_qty > 0 ? '#e11d48' : '#94a3b8') + ';">' + formatInt(p.refund_qty) + '</td>' +
              '<td class="text-center"><strong>' + formatInt(p.net_qty) + '</strong></td>' +
              '<td class="text-right">' + formatMoney(baseAmt) + '</td>' +
              '<td class="text-right">' + formatMoney(modsAmt) + '</td>' +
              '<td class="text-right"><strong>' + formatMoney(combined) + '</strong></td>' +
            '</tr>';

          mods.forEach(function (m) {
            var mAmt = parseFloat(m.net_amount != null ? m.net_amount : m.amount) || 0;
            var mQty = parseInt(m.qty_sold != null ? m.qty_sold : m.net_qty, 10) || 0;
            html +=
              '<tr style="background:#f8fafc;font-size:12px;">' +
                '<td style="padding-left:28px;color:#475569;">&gt; ' + escapeHtml(m.modifier_name) + '</td>' +
                '<td class="text-center" style="color:#475569;">' + formatInt(mQty) + '</td>' +
                '<td class="text-center" style="color:#94a3b8;">0</td>' +
                '<td class="text-center" style="color:#475569;">' + formatInt(mQty) + '</td>' +
                '<td class="text-right" style="color:#94a3b8;">—</td>' +
                '<td class="text-right" style="color:#475569;">' + formatMoney(mAmt) + '</td>' +
                '<td class="text-right" style="color:#94a3b8;">—</td>' +
              '</tr>';
          });
        });

        html +=
              '</tbody>' +
              '<tfoot class="report-table-footer">' +
                '<tr>' +
                  '<td>Subtotal: ' + escapeHtml(cat.category_name) + '</td>' +
                  '<td class="text-center">' + formatInt(cat.total_qty) + '</td>' +
                  '<td class="text-center" style="color: #e11d48;">' + formatInt(cat.total_refund_qty) + '</td>' +
                  '<td class="text-center"><strong>' + formatInt(cat.total_net_qty) + '</strong></td>' +
                  '<td class="text-right">' + formatMoney(cat.total_base_amount != null ? cat.total_base_amount : catAmt) + '</td>' +
                  '<td class="text-right">' + formatMoney(cat.total_modifiers_amount || 0) + '</td>' +
                  '<td class="text-right" style="color: #10b981;"><strong>' + formatMoney(catAmt) + '</strong></td>' +
                '</tr>' +
              '</tfoot>' +
            '</table>' +
          '</div>';
      });
    }

    html += '</div>'; // end container
    elements.container.innerHTML = html;
  }

  // ══════════════════════════════════════════════════════════
  //  4. HOURLY REPORT RENDERER
  // ══════════════════════════════════════════════════════════
  function renderHourlyReport(res) {
    var hours = (res && res.hours) || [];
    var sum = (res && res.summary) || {};

    var totalOrders = parseInt(sum.total_orders, 10) || 0;
    var grossSales = parseFloat(sum.gross_sales) || 0;
    var gst = parseFloat(sum.gst) || 0;
    var discount = parseFloat(sum.discount) || 0;
    var coupon = parseFloat(sum.coupon) || 0;
    var credits = parseFloat(sum.credits) || 0;
    var points = parseFloat(sum.points) || 0;
    var netSales = parseFloat(sum.net_sales) || 0;
    var activeHours = hours.length;

    // Find peak hour
    var peakHour = null;
    var peakSales = -1;
    hours.forEach(function (h) {
      var sales = parseFloat(h.net_sales) || 0;
      if (sales > peakSales) {
        peakSales = sales;
        peakHour = h;
      }
    });

    var html = '<div class="report-view-container">';

    // Banner
    html +=
      '<div class="report-banner">' +
        '<div class="report-banner-left">' +
          '<div class="report-banner-title">' +
            '<span>⏰</span> Hourly Sales &amp; Peak Performance Breakdown' +
          '</div>' +
          '<div class="report-banner-subtitle">' +
            escapeHtml(getBusinessDisplayName()) + ' • ' + escapeHtml('Period: ' + formatDisplayDate(state.hourlyDate)) +
          '</div>' +
        '</div>' +
        '<div class="report-banner-badges">' +
          (peakHour ? '<span class="report-pill green"><span>🏆</span> Peak: ' + escapeHtml(peakHour.label) + ' (' + formatMoney(peakSales) + ')</span>' : '') +
          '<span class="report-pill"><span>🕒</span> Generated: ' + escapeHtml(formatTimestamp()) + '</span>' +
        '</div>' +
      '</div>';

    // KPI Cards
    html +=
      '<div class="report-kpi-grid">' +
        '<div class="report-kpi-card green">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Total Net Sales</span>' +
            '<span class="report-kpi-icon">💰</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatMoney(netSales) + '</div>' +
          '<div class="report-kpi-sub">Across all active trading hours</div>' +
        '</div>' +

        '<div class="report-kpi-card purple">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Total Orders</span>' +
            '<span class="report-kpi-icon">🧾</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatInt(totalOrders) + '</div>' +
          '<div class="report-kpi-sub">' + (activeHours > 0 ? (totalOrders / activeHours).toFixed(1) : 0) + ' orders / active hour</div>' +
        '</div>' +

        '<div class="report-kpi-card amber">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Active Hours</span>' +
            '<span class="report-kpi-icon">⏱️</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatInt(activeHours) + '</div>' +
          '<div class="report-kpi-sub">Hours with registered orders</div>' +
        '</div>' +

        '<div class="report-kpi-card indigo">' +
          '<div class="report-kpi-header">' +
            '<span class="report-kpi-label">Tax / GST</span>' +
            '<span class="report-kpi-icon">🏛️</span>' +
          '</div>' +
          '<div class="report-kpi-val">' + formatMoney(gst) + '</div>' +
          '<div class="report-kpi-sub">Total collected GST</div>' +
        '</div>' +
      '</div>';

    if (hours.length === 0) {
      html +=
        '<div class="report-section-card" style="padding: 48px 20px; text-align: center;">' +
          '<span style="font-size: 38px;">📭</span>' +
          '<p style="margin-top: 12px; font-weight: 700; color: #475569;">No Hourly Sales Activity</p>' +
          '<p style="color: #94a3b8; font-size: 13px;">No completed sales recorded for this date range.</p>' +
        '</div>';
    } else {
      html +=
        '<div class="report-section-card">' +
          '<div class="report-section-head">' +
            '<h3 class="report-section-title"><span>📊</span> Hour-by-Hour Sales Breakdown</h3>' +
            '<span class="report-section-badge">' + activeHours + ' Active Hours</span>' +
          '</div>' +
          '<table class="report-table">' +
            '<thead>' +
              '<tr>' +
                '<th>Time Window</th>' +
                '<th class="text-center">Orders</th>' +
                '<th class="text-right">Gross Sales</th>' +
                '<th class="text-right">GST / Tax</th>' +
                '<th class="text-right">Discount</th>' +
                '<th class="text-right">Coupon</th>' +
                '<th class="text-right">Credits</th>' +
                '<th class="text-right">Points</th>' +
                '<th class="text-right">Net Sales</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody>';

      hours.forEach(function (h) {
        var isPeak = peakHour && peakHour.hour === h.hour;
        var hGross = parseFloat(h.gross_sales) || 0;
        var hGst = parseFloat(h.gst) || 0;
        var hDisc = parseFloat(h.discount) || 0;
        var hCpn = parseFloat(h.coupon) || 0;
        var hCred = parseFloat(h.credits) || 0;
        var hPts = parseFloat(h.points) || 0;
        var hNet = parseFloat(h.net_sales) || 0;

        html +=
          '<tr' + (isPeak ? ' style="background: #fefce8;"' : '') + '>' +
            '<td>' +
              '<strong>' + escapeHtml(h.label) + '</strong>' +
              (isPeak ? ' <span class="report-peak-badge">🏆 Peak</span>' : '') +
            '</td>' +
            '<td class="text-center">' + formatInt(h.order_count) + '</td>' +
            '<td class="text-right">' + formatMoney(hGross) + '</td>' +
            '<td class="text-right" style="color: #0284c7;">' + formatMoney(hGst) + '</td>' +
            '<td class="text-right" style="color: ' + (hDisc > 0 ? '#f43f5e' : '#94a3b8') + ';">' + (hDisc > 0 ? '- ' + formatMoney(hDisc) : '₹0.00') + '</td>' +
            '<td class="text-right" style="color: ' + (hCpn > 0 ? '#f43f5e' : '#94a3b8') + ';">' + (hCpn > 0 ? '- ' + formatMoney(hCpn) : '₹0.00') + '</td>' +
            '<td class="text-right" style="color: ' + (hCred > 0 ? '#8b5cf6' : '#94a3b8') + ';">' + formatMoney(hCred) + '</td>' +
            '<td class="text-right" style="color: ' + (hPts > 0 ? '#2563eb' : '#94a3b8') + ';">' + formatMoney(hPts) + '</td>' +
            '<td class="text-right"><strong style="color: #0f172a; font-size: 13.5px;">' + formatMoney(hNet) + '</strong></td>' +
          '</tr>';
      });

      html +=
            '</tbody>' +
            '<tfoot class="report-table-footer">' +
              '<tr>' +
                '<td>Total (' + activeHours + ' Hours)</td>' +
                '<td class="text-center">' + formatInt(totalOrders) + '</td>' +
                '<td class="text-right">' + formatMoney(grossSales) + '</td>' +
                '<td class="text-right" style="color: #0284c7;">' + formatMoney(gst) + '</td>' +
                '<td class="text-right" style="color: #f43f5e;">- ' + formatMoney(discount) + '</td>' +
                '<td class="text-right" style="color: #f43f5e;">- ' + formatMoney(coupon) + '</td>' +
                '<td class="text-right" style="color: #8b5cf6;">' + formatMoney(credits) + '</td>' +
                '<td class="text-right" style="color: #2563eb;">' + formatMoney(points) + '</td>' +
                '<td class="text-right" style="color: #10b981; font-size: 14.5px;"><strong>' + formatMoney(netSales) + '</strong></td>' +
              '</tr>' +
            '</tfoot>' +
          '</table>' +
        '</div>';
    }

    html += '</div>'; // end container
    elements.container.innerHTML = html;
  }

  // ══════════════════════════════════════════════════════════
  //  PDF GENERATION & AUTOMATIC DOWNLOAD
  // ══════════════════════════════════════════════════════════
  function downloadReportPdf() {
    if (state.reportType === 'hourly') return;

    if (isRangeReportType(state.reportType)) {
      var sDate = (elements.filterStartDate && elements.filterStartDate.value) || '';
      var eDate = (elements.filterEndDate && elements.filterEndDate.value) || '';
      if (!sDate || !eDate) {
        toast('Please select both Start Date and End Date.', 'error');
        return;
      }
      if (sDate > eDate) {
        toast('Start Date cannot be later than End Date.', 'error');
        return;
      }
      state.startDate = sDate;
      state.endDate = eDate;

      var days = countInclusiveDays(sDate, eDate);
      if (days > 10) {
        triggerAsyncBackgroundPdf(state.reportType, sDate, eDate, days);
        return;
      }

      var matchesApplied =
        state.appliedRange &&
        state.appliedRange.type === state.reportType &&
        state.appliedRange.startDate === sDate &&
        state.appliedRange.endDate === eDate &&
        !!state.currentReportData;

      if (!matchesApplied) {
        toast('Please click Apply to load report data for the selected date range first.', 'error');
        return;
      }
    } else if (!state.currentReportData) {
      toast('Please wait for the report to load before generating PDF.', 'error');
      return;
    }

    if (!window.jspdf || !window.jspdf.jsPDF) {
      toast('PDF export library failed to initialize.', 'error');
      return;
    }

    try {
      var jsPDF = window.jspdf.jsPDF;
      var doc = new jsPDF({
        orientation: 'portrait',
        unit: 'pt',
        format: 'a4',
      });

      var bizName = getBusinessDisplayName();
      var bizAddr = (state.businessInfo && (state.businessInfo.address || state.businessInfo.addr_line1)) || '';
      var bizPhone = (state.businessInfo && state.businessInfo.phone) || '';
      var activeLocLabel = 'All Locations';
      if (global.Portal && global.Portal.Location && !global.Portal.Location.isAllSelected()) {
        var selLoc = global.Portal.Location.getById(global.Portal.Location.getSelected());
        if (selLoc) activeLocLabel = selLoc.name + (selLoc.location_code ? ' (' + selLoc.location_code + ')' : '');
      }
      var dateLabel = formatRangeDisplay(state.startDate, state.endDate);
      var generatedAt = formatTimestamp();
      var reportTitle = getReportLabel(state.reportType).toUpperCase();

      // Top Header
      var startY = 40;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(16);
      doc.setTextColor(15, 23, 42); // slate-900
      doc.text(bizName + ' — ' + activeLocLabel, 40, startY);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(100, 116, 139); // slate-500
      var subHeaderY = startY + 14;
      if (bizAddr) {
        doc.text(bizAddr + (bizPhone ? ' • Tel: ' + bizPhone : ''), 40, subHeaderY);
        subHeaderY += 12;
      }

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(12);
      doc.setTextColor(30, 41, 59);
      doc.text(reportTitle, 40, subHeaderY + 4);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(100, 116, 139);
      doc.text('Date Period: ' + dateLabel + '   |   Generated: ' + generatedAt, 40, subHeaderY + 18);

      // Horizontal Divider
      var lineY = subHeaderY + 26;
      doc.setDrawColor(203, 213, 225);
      doc.setLineWidth(1);
      doc.line(40, lineY, 555, lineY);

      var curY = lineY + 15;

      // Render per report type
      switch (state.reportType) {
        case 'today':
          curY = generateTodaysPdf(doc, state.currentReportData, curY);
          break;
        case 'products':
          curY = generateProductsPdf(doc, state.currentReportData, curY);
          break;
        case 'category':
          curY = generateCategoryPdf(doc, state.currentReportData, curY);
          break;
        case 'hourly':
          curY = generateHourlyPdf(doc, state.currentReportData, curY);
          break;
      }

      // Add Page Numbers on all pages
      var pageCount = doc.internal.getNumberOfPages();
      for (var i = 1; i <= pageCount; i++) {
        doc.setPage(i);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(148, 163, 184);
        doc.text('IQ Restaurant POS • Confidential Business Report', 40, 815);
        doc.text('Page ' + i + ' of ' + pageCount, 555, 815, { align: 'right' });
      }

      // Filename
      var safeName = state.reportType + '_' + state.startDate + (state.startDate !== state.endDate ? '_to_' + state.endDate : '');
      var fileName = 'Report_' + safeName + '.pdf';

      // Save automatically to Downloads folder
      doc.save(fileName);
      toast('Report PDF downloaded successfully.');
    } catch (err) {
      console.error('[Reports] PDF generation error:', err);
      toast('Failed to generate PDF: ' + err.message, 'error');
    }
  }

  // ── Helper: Today PDF ──────────────────────────────────────
  function generateTodaysPdf(doc, res, curY) {
    var sum = (res && res.summary) || {};
    var zRev = sum.z_report_revenue || {};
    var pBreakdown = sum.payment_breakdown || [];
    var rBreakdown = sum.refund_breakdown || [];

    // Summary Box
    doc.autoTable({
      startY: curY,
      margin: { left: 40, right: 40 },
      head: [['Gross Sales', 'Total Refunds', 'Net Sales', 'Orders', 'Status']],
      body: [[
        formatMoneyPdf(sum.gross_sales),
        formatMoneyPdf(sum.total_refunds),
        formatMoneyPdf(sum.net_sales),
        formatInt(sum.total_order_count),
        sum.status || 'Closed',
      ]],
      theme: 'grid',
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold', fontSize: 8.5 },
      bodyStyles: { fontSize: 8.5, fontStyle: 'bold', textColor: [15, 23, 42] },
    });

    curY = doc.lastAutoTable.finalY + 16;

    // Payment Methods Table
    var pBody = pBreakdown.map(function (p) {
      var amt = parseFloat(p.total_amount) || 0;
      var gross = parseFloat(sum.gross_sales) || 1;
      var pct = ((amt / gross) * 100).toFixed(1) + '%';
      return [p.payment_method, formatInt(p.order_count), formatMoneyPdf(amt), pct];
    });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(30, 41, 59);
    doc.text('1. Payment Methods Breakdown', 40, curY);
    curY += 6;

    doc.autoTable({
      startY: curY,
      margin: { left: 40, right: 40 },
      head: [['Payment Method', 'Completed Orders', 'Total Collected', '% Share']],
      body: pBody.length > 0 ? pBody : [['No records', '-', 'Rs 0.00', '-']],
      foot: [['Total', formatInt(sum.total_order_count), formatMoneyPdf(sum.gross_sales), '100%']],
      theme: 'striped',
      headStyles: { fillColor: [51, 65, 85], textColor: 255, fontSize: 8.5 },
      bodyStyles: { fontSize: 8 },
      footStyles: { fillColor: [241, 245, 249], textColor: [15, 23, 42], fontStyle: 'bold', fontSize: 8.5 },
      columnStyles: {
        1: { halign: 'center' },
        2: { halign: 'right' },
        3: { halign: 'right' },
      },
    });

    curY = doc.lastAutoTable.finalY + 16;

    // Refunds Table
    var rBody = rBreakdown.map(function (r) {
      return [r.payment_method, formatInt(r.refunded_order_count), formatInt(r.refund_count), formatMoneyPdf(r.total_amount)];
    });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(30, 41, 59);
    doc.text('2. Refunds Breakdown', 40, curY);
    curY += 6;

    doc.autoTable({
      startY: curY,
      margin: { left: 40, right: 40 },
      head: [['Refund Method', 'Refunded Orders', 'Refund Count', 'Refund Amount']],
      body: rBody.length > 0 ? rBody : [['No refunds recorded', '-', '-', 'Rs 0.00']],
      foot: [['Total Refunds', formatInt(sum.total_refunded_orders || 0), formatInt(sum.total_refund_count || 0), formatMoneyPdf(sum.total_refunds)]],
      theme: 'striped',
      headStyles: { fillColor: [225, 29, 72], textColor: 255, fontSize: 8.5 },
      bodyStyles: { fontSize: 8 },
      footStyles: { fillColor: [255, 241, 242], textColor: [225, 29, 72], fontStyle: 'bold', fontSize: 8.5 },
      columnStyles: {
        1: { halign: 'center' },
        2: { halign: 'center' },
        3: { halign: 'right' },
      },
    });

    curY = doc.lastAutoTable.finalY + 16;

    // Revenue & Cash Drawer Side-by-Side or Stacked Tables
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(30, 41, 59);
    doc.text('3. Sales Summary & Cash Drawer Reconciliation', 40, curY);
    curY += 6;

    var actualStr = sum.actual_cash !== null ? formatMoneyPdf(sum.actual_cash) : 'Active Shift (Uncounted)';
    var discStr = sum.discrepancy !== null ? formatMoneyPdf(sum.discrepancy) : '—';
    var pdfGross = zRev.gross_sales !== undefined ? (parseFloat(zRev.gross_sales) || 0) : (parseFloat(sum.gross_sales) || 0);
    var pdfDiscount = parseFloat(zRev.discount) || 0;
    var pdfCoupons = parseFloat(zRev.coupons) || 0;
    var pdfGst = parseFloat(zRev.gst) || 0;
    var pdfRoundOff = parseFloat(zRev.round_off !== undefined ? zRev.round_off : (sum.round_off || 0)) || 0;
    var pdfNetSales = pdfGross - pdfDiscount - pdfCoupons;
    var pdfTotalCollection = pdfNetSales + pdfGst + pdfRoundOff;

    var pdfTaxBreakdown = (Array.isArray(zRev.tax_breakdown) && zRev.tax_breakdown.length > 0)
      ? zRev.tax_breakdown
      : (Array.isArray(sum.tax_breakdown) ? sum.tax_breakdown : []);
    var pdfHasDetailedTaxes = pdfTaxBreakdown.some(function (t) { return !t.is_default || pdfTaxBreakdown.length > 1; });

    var revenueMetricRows = [
      ['Gross Sales (Items Total)', formatMoneyPdf(pdfGross)],
      ['Discounts (Item & Cart)', '- ' + formatMoneyPdf(pdfDiscount)],
      ['Coupons & Promo Codes', '- ' + formatMoneyPdf(pdfCoupons)],
      ['GST / Tax Amount', '+ ' + formatMoneyPdf(pdfGst)],
    ];
    if (pdfHasDetailedTaxes) {
      pdfTaxBreakdown.forEach(function (t) {
        var tAmt = parseFloat(t.tax_amount) || 0;
        if (tAmt <= 0) return;
        var tPct = parseFloat(t.percentage);
        var pctLabel = isFinite(tPct) && tPct > 0 ? ' (' + parseFloat(tPct.toFixed(4)) + '%)' : '';
        revenueMetricRows.push(['  ' + (t.name || 'Tax') + pctLabel, '+ ' + formatMoneyPdf(tAmt)]);
      });
    }
    revenueMetricRows.push(
      ['Round Off Adjustment', formatMoneyPdf(pdfRoundOff)],
      ['Net Sales (Excl. GST)', formatMoneyPdf(pdfNetSales)],
      ['Total Collection (Incl. GST)', formatMoneyPdf(pdfTotalCollection)]
    );

    var drawerMetricRows = [
      ['Opening Float', formatMoneyPdf(sum.opening_float)],
      ['Cash In', '+ ' + formatMoneyPdf(sum.cash_in)],
      ['Cash Out / Payouts', '- ' + formatMoneyPdf(sum.cash_out)],
      ['Cash Sales Collected', '+ ' + formatMoneyPdf(sum.cash_sales)],
      ['Cash Refunds Paid', '- ' + formatMoneyPdf(sum.cash_refunds)],
      ['Expected Cash in Drawer', formatMoneyPdf(sum.expected_cash)],
      ['Actual Counted Cash', actualStr],
      ['Cash Discrepancy / Variance', discStr],
    ];

    var combinedRows = [];
    var maxRows = Math.max(revenueMetricRows.length, drawerMetricRows.length);
    for (var ri = 0; ri < maxRows; ri++) {
      var revPair = revenueMetricRows[ri] || ['', ''];
      var drwPair = drawerMetricRows[ri] || ['', ''];
      combinedRows.push([revPair[0], revPair[1], drwPair[0], drwPair[1]]);
    }

    doc.autoTable({
      startY: curY,
      margin: { left: 40, right: 40 },
      head: [['Revenue Metric', 'Amount', 'Cash Float Movement', 'Amount']],
      body: combinedRows,
      theme: 'grid',
      headStyles: { fillColor: [51, 65, 85], textColor: 255, fontSize: 8.5 },
      bodyStyles: { fontSize: 8 },
      columnStyles: {
        1: { halign: 'right', fontStyle: 'bold' },
        3: { halign: 'right', fontStyle: 'bold' },
      },
    });

    return doc.lastAutoTable.finalY + 20;
  }

  // ── Helper: Products PDF ───────────────────────────────────
  function generateProductsPdf(doc, res, curY) {
    var cats = (res && res.categories) || [];
    var sum = (res && res.summary) || {};

    // Summary Box
    doc.autoTable({
      startY: curY,
      margin: { left: 40, right: 40 },
      head: [['Categories', 'Unique Products', 'Gross Qty Sold', 'Refund Qty', 'Net Qty Sold', 'Total Net Sales']],
      body: [[
        formatInt(cats.length),
        formatInt(sum.total_products),
        formatInt(sum.total_qty),
        formatInt(sum.total_refund_qty),
        formatInt(sum.total_net_qty),
        formatMoneyPdf(sum.total_product_sales),
      ]],
      theme: 'grid',
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold', fontSize: 8.5 },
      bodyStyles: { fontSize: 8.5, fontStyle: 'bold', textColor: [15, 23, 42] },
    });

    curY = doc.lastAutoTable.finalY + 16;

    if (cats.length === 0) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      doc.setTextColor(148, 163, 184);
      doc.text('No product sales recorded for this date range.', 40, curY + 14);
      return curY + 30;
    }

    cats.forEach(function (cat) {
      var catAmt = parseFloat(cat.total_amount) || 0;
      var prods = cat.products || [];

      var rows = prods.map(function (p) {
        return [
          p.product_name,
          formatInt(p.qty_sold),
          formatInt(p.refund_qty),
          formatInt(p.net_qty),
          formatMoneyPdf(p.net_amount),
        ];
      });

      doc.autoTable({
        startY: curY,
        margin: { left: 40, right: 40 },
        head: [[
          'Category: ' + cat.category_name + ' (' + cat.percentage_share + '% share)',
          'Qty Sold',
          'Refund Qty',
          'Net Qty',
          'Net Sales',
        ]],
        body: rows,
        foot: [[
          'Subtotal (' + cat.category_name + ')',
          formatInt(cat.total_qty),
          formatInt(cat.total_refund_qty),
          formatInt(cat.total_net_qty),
          formatMoneyPdf(catAmt),
        ]],
        theme: 'striped',
        headStyles: { fillColor: [51, 65, 85], textColor: 255, fontSize: 8.5 },
        bodyStyles: { fontSize: 8 },
        footStyles: { fillColor: [241, 245, 249], textColor: [15, 23, 42], fontStyle: 'bold', fontSize: 8.5 },
        columnStyles: {
          1: { halign: 'center' },
          2: { halign: 'center' },
          3: { halign: 'center' },
          4: { halign: 'right' },
        },
      });

      curY = doc.lastAutoTable.finalY + 14;
    });

    return curY;
  }

  // ── Helper: Category PDF ───────────────────────────────────
  function generateCategoryPdf(doc, res, curY) {
    var cats = (res && res.categories) || [];
    var sum = (res && res.summary) || {};

    // Summary Box
    doc.autoTable({
      startY: curY,
      margin: { left: 40, right: 40 },
      head: [['Active Categories', 'Total Products', 'Sold Qty', 'Refunded Qty', 'Net Qty', 'Total Net Sales']],
      body: [[
        formatInt(cats.length),
        formatInt(sum.total_products),
        formatInt(sum.total_qty),
        formatInt(sum.total_refund_qty),
        formatInt(sum.total_net_qty),
        formatMoneyPdf(sum.total_product_sales),
      ]],
      theme: 'grid',
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold', fontSize: 8.5 },
      bodyStyles: { fontSize: 8.5, fontStyle: 'bold', textColor: [15, 23, 42] },
    });

    curY = doc.lastAutoTable.finalY + 16;

    // Categories Breakdown Table
    var catRows = cats.map(function (c) {
      return [
        c.category_name,
        formatInt(c.product_count),
        formatInt(c.total_qty),
        formatInt(c.total_refund_qty),
        formatInt(c.total_net_qty),
        formatMoneyPdf(c.total_amount),
        c.percentage_share + '%',
      ];
    });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(30, 41, 59);
    doc.text('1. Category Performance Summary', 40, curY);
    curY += 6;

    doc.autoTable({
      startY: curY,
      margin: { left: 40, right: 40 },
      head: [['Category Name', 'Products', 'Sold Qty', 'Refund Qty', 'Net Qty', 'Net Sales', '% Share']],
      body: catRows.length > 0 ? catRows : [['No data', '-', '-', '-', '-', 'Rs 0.00', '-']],
      foot: [[
        'Total',
        formatInt(sum.total_products),
        formatInt(sum.total_qty),
        formatInt(sum.total_refund_qty),
        formatInt(sum.total_net_qty),
        formatMoneyPdf(sum.total_product_sales),
        '100%',
      ]],
      theme: 'striped',
      headStyles: { fillColor: [51, 65, 85], textColor: 255, fontSize: 8.5 },
      bodyStyles: { fontSize: 8 },
      footStyles: { fillColor: [241, 245, 249], textColor: [15, 23, 42], fontStyle: 'bold', fontSize: 8.5 },
      columnStyles: {
        1: { halign: 'center' },
        2: { halign: 'center' },
        3: { halign: 'center' },
        4: { halign: 'center' },
        5: { halign: 'right' },
        6: { halign: 'right' },
      },
    });

    curY = doc.lastAutoTable.finalY + 16;

    // Continuous Items Table
    var allItems = [];
    cats.forEach(function (cat) {
      (cat.products || []).forEach(function (p) {
        allItems.push([
          p.product_name,
          cat.category_name,
          formatInt(p.qty_sold),
          formatInt(p.refund_qty),
          formatInt(p.net_qty),
          formatMoneyPdf(p.net_amount),
        ]);
      });
    });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(30, 41, 59);
    doc.text('2. Itemized Product Sales', 40, curY);
    curY += 6;

    doc.autoTable({
      startY: curY,
      margin: { left: 40, right: 40 },
      head: [['Product Name', 'Category', 'Sold Qty', 'Refund Qty', 'Net Qty', 'Net Sales']],
      body: allItems,
      theme: 'striped',
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontSize: 8.5 },
      bodyStyles: { fontSize: 8 },
      columnStyles: {
        2: { halign: 'center' },
        3: { halign: 'center' },
        4: { halign: 'center' },
        5: { halign: 'right' },
      },
    });

    return doc.lastAutoTable.finalY + 20;
  }

  // ── Helper: Hourly PDF ─────────────────────────────────────
  function generateHourlyPdf(doc, res, curY) {
    var hours = (res && res.hours) || [];
    var sum = (res && res.summary) || {};

    // Summary Box
    doc.autoTable({
      startY: curY,
      margin: { left: 40, right: 40 },
      head: [['Active Hours', 'Total Orders', 'Gross Sales', 'GST / Tax', 'Discount', 'Coupon', 'Total Net Sales']],
      body: [[
        formatInt(hours.length),
        formatInt(sum.total_orders),
        formatMoneyPdf(sum.gross_sales),
        formatMoneyPdf(sum.gst),
        '- ' + formatMoneyPdf(sum.discount),
        '- ' + formatMoneyPdf(sum.coupon),
        formatMoneyPdf(sum.net_sales),
      ]],
      theme: 'grid',
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold', fontSize: 8.5 },
      bodyStyles: { fontSize: 8.5, fontStyle: 'bold', textColor: [15, 23, 42] },
    });

    curY = doc.lastAutoTable.finalY + 16;

    var rows = hours.map(function (h) {
      return [
        h.label,
        formatInt(h.order_count),
        formatMoneyPdf(h.gross_sales),
        formatMoneyPdf(h.gst),
        formatMoneyPdf(h.discount),
        formatMoneyPdf(h.coupon),
        formatMoneyPdf(h.credits),
        formatMoneyPdf(h.points),
        formatMoneyPdf(h.net_sales),
      ];
    });

    doc.autoTable({
      startY: curY,
      margin: { left: 40, right: 40 },
      head: [['Time Window', 'Orders', 'Gross Sales', 'GST / Tax', 'Discount', 'Coupon', 'Credits', 'Points', 'Net Sales']],
      body: rows.length > 0 ? rows : [['No activity recorded', '-', 'Rs 0.00', 'Rs 0.00', 'Rs 0.00', 'Rs 0.00', 'Rs 0.00', 'Rs 0.00', 'Rs 0.00']],
      foot: [[
        'Total',
        formatInt(sum.total_orders),
        formatMoneyPdf(sum.gross_sales),
        formatMoneyPdf(sum.gst),
        formatMoneyPdf(sum.discount),
        formatMoneyPdf(sum.coupon),
        formatMoneyPdf(sum.credits),
        formatMoneyPdf(sum.points),
        formatMoneyPdf(sum.net_sales),
      ]],
      theme: 'striped',
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontSize: 8.5 },
      bodyStyles: { fontSize: 8 },
      footStyles: { fillColor: [241, 245, 249], textColor: [15, 23, 42], fontStyle: 'bold', fontSize: 8.5 },
      columnStyles: {
        1: { halign: 'center' },
        2: { halign: 'right' },
        3: { halign: 'right' },
        4: { halign: 'right' },
        5: { halign: 'right' },
        6: { halign: 'right' },
        7: { halign: 'right' },
        8: { halign: 'right' },
      },
    });

    return doc.lastAutoTable.finalY + 20;
  }

  function switchReportType(next) {
    if (!next) return;
    state.reportType = next;
    state.currentReportData = null;
    state.appliedRange = null;
    state.lastAsyncNotice = null;
    if (elements.reportTypeSelect) elements.reportTypeSelect.value = next;

    if (next === 'hourly') {
      var todayStr = formatLocalDate(new Date());
      state.hourlyDate = todayStr;
      if (elements.filterSingleDate) elements.filterSingleDate.value = todayStr;
      syncFilterControlsForReportType();
      fetchCurrentReport();
    } else {
      syncFilterControlsForReportType();
      renderApplyPrompt();
    }
  }

  // ── Event Handlers ─────────────────────────────────────────
  function bindEvents() {
    if (elements.navStrip) {
      elements.navStrip.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-report-tab]');
        if (!btn) return;
        switchReportType(btn.getAttribute('data-report-tab'));
      });
    }

    if (elements.reportTypeSelect) {
      elements.reportTypeSelect.addEventListener('change', function () {
        switchReportType(elements.reportTypeSelect.value);
      });
    }

    if (elements.datePresetSelect) {
      elements.datePresetSelect.addEventListener('change', function () {
        state.preset = elements.datePresetSelect.value;
        applyPreset(state.preset);
        updateRangeModeNote();
      });
    }

    if (elements.filterStartDate) {
      elements.filterStartDate.addEventListener('change', function () {
        if (elements.datePresetSelect) elements.datePresetSelect.value = 'custom';
        state.preset = 'custom';
        state.startDate = elements.filterStartDate.value || '';
        updateRangeModeNote();
      });
    }

    if (elements.filterEndDate) {
      elements.filterEndDate.addEventListener('change', function () {
        if (elements.datePresetSelect) elements.datePresetSelect.value = 'custom';
        state.preset = 'custom';
        state.endDate = elements.filterEndDate.value || '';
        updateRangeModeNote();
      });
    }

    if (elements.filterSingleDate) {
      elements.filterSingleDate.addEventListener('change', function () {
        var picked = elements.filterSingleDate.value || formatLocalDate(new Date());
        if (state.reportType === 'hourly') {
          state.hourlyDate = picked;
          fetchCurrentReport();
        }
      });
    }

    if (elements.btnApplyReport) {
      elements.btnApplyReport.addEventListener('click', function () {
        handleApplyDateRange();
      });
    }

    if (elements.btnViewReports) {
      elements.btnViewReports.addEventListener('click', function () {
        window.location.href = 'view-reports.html';
      });
    }

    if (elements.rangeNoticeOk) {
      elements.rangeNoticeOk.addEventListener('click', closeOverTenDaysPopup);
    }

    if (elements.rangeNoticeModal) {
      elements.rangeNoticeModal.addEventListener('click', function (e) {
        if (e.target === elements.rangeNoticeModal) closeOverTenDaysPopup();
      });
    }

    if (elements.btnDownloadPdf) {
      elements.btnDownloadPdf.addEventListener('click', function () {
        downloadReportPdf();
      });
    }
  }

  // ── Initialize Page ────────────────────────────────────────
  function init() {
    applyPreset('today');
    var todayStr = formatLocalDate(new Date());
    state.hourlyDate = todayStr;
    if (elements.filterSingleDate) elements.filterSingleDate.value = todayStr;
    syncFilterControlsForReportType();
    bindEvents();
    renderApplyPrompt();
    loadBusinessDetails();
  }

  init();

  window.addEventListener('portal:location-change', function () {
    loadBusinessDetails();
    state.appliedRange = null;
    if (state.reportType === 'hourly') {
      fetchCurrentReport();
    } else if (state.currentReportData) {
      fetchCurrentReport();
    }
  });

})(window);
