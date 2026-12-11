(function (global) {
  'use strict';

  var Api = global.Portal.Api;
  var escapeHtml = global.Portal.escapeHtml;
  var toast = global.Portal.toast;

  var user = global.Portal.initPage('reports');
  if (!user) return;

  var state = {
    page: 1,
    pageSize: 10,
    total: 0,
    totalPages: 1,
    reportTypeFilter: 'all',
    items: [],
    activeJobs: [],
    prevActiveIds: {},
    pollTimer: null,
    previewBlobUrl: null,
    loading: false,
  };

  var el = {
    activeBanner: document.getElementById('active-jobs-banner'),
    totalBadge: document.getElementById('generated-total-badge'),
    typeFilter: document.getElementById('filter-report-type'),
    btnRefresh: document.getElementById('btn-refresh-jobs'),
    tableBody: document.getElementById('generated-reports-body'),
    pagination: document.getElementById('generated-pagination'),
    paginationSummary: document.getElementById('pagination-summary'),
    btnPrev: document.getElementById('btn-prev-page'),
    btnNext: document.getElementById('btn-next-page'),
    pdfModal: document.getElementById('pdf-preview-modal'),
    pdfModalTitle: document.getElementById('pdf-modal-title'),
    pdfModalDownload: document.getElementById('pdf-modal-download'),
    pdfModalClose: document.getElementById('pdf-modal-close'),
    pdfModalFrame: document.getElementById('pdf-modal-frame'),
  };

  function formatInt(val) {
    var n = parseInt(val, 10);
    return isNaN(n) ? '0' : n.toLocaleString('en-IN');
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

  function renderActiveBanner() {
    if (!el.activeBanner) return;
    if (!state.activeJobs || state.activeJobs.length === 0) {
      el.activeBanner.style.display = 'none';
      el.activeBanner.innerHTML = '';
      return;
    }

    var rowsHtml = state.activeJobs
      .map(function (aj) {
        var statusCls = aj.status === 'Processing' ? 'is-processing' : 'is-pending';
        var pct = Math.max(4, Math.min(100, Number(aj.progress || 0)));
        return (
          '<div class="rep-active-job-item">' +
            '<div class="rep-active-job-meta">' +
              '<strong>' + escapeHtml(aj.report_name) + '</strong>' +
              '<span class="rep-count-pill">' + escapeHtml(aj.date_range_label) + '</span>' +
              '<span class="rep-status-pill ' + statusCls + '">' + escapeHtml(aj.status) + '</span>' +
              '<span style="color:#64748b;font-size:12px;">by ' + escapeHtml(aj.generated_by || 'Admin') + '</span>' +
            '</div>' +
            '<div class="rep-active-job-progress">' +
              '<div class="rep-job-progress-bar">' +
                '<div class="rep-job-progress-bar-fill" style="width:' + pct + '%;"></div>' +
              '</div>' +
              '<strong style="font-size:12.5px;min-width:34px;text-align:right;">' + Number(aj.progress || 0) + '%</strong>' +
            '</div>' +
          '</div>'
        );
      })
      .join('');

    el.activeBanner.innerHTML =
      '<div class="rep-active-banner-head">' +
        '<span>⏳ Currently Generating Reports (' + state.activeJobs.length + ')</span>' +
        '<span style="font-size:12px;font-weight:500;">Auto-updating every 3s</span>' +
      '</div>' +
      '<div class="rep-active-jobs-list">' + rowsHtml + '</div>';
    el.activeBanner.style.display = 'block';
  }

  function renderTable() {
    if (el.totalBadge) {
      el.totalBadge.textContent = formatInt(state.total) + ' total';
    }

    if (!state.items || state.items.length === 0) {
      el.tableBody.innerHTML =
        '<div class="state" style="padding: 44px 20px; text-align: center; color: #64748b;">' +
          '<p style="font-weight: 600; color: #334155;">No generated PDF reports yet.</p>' +
          '<p style="font-size: 13px; margin-top: 6px;">Select a date range of more than 10 days on Today\'s, Product, or Category Report and click Apply.</p>' +
        '</div>';
      if (el.pagination) el.pagination.style.display = 'none';
      return;
    }

    var tbody = state.items
      .map(function (job) {
        var st = String(job.status || '').toLowerCase();
        var pillCls =
          st === 'completed'
            ? 'is-completed'
            : st === 'processing'
              ? 'is-processing'
              : st === 'failed'
                ? 'is-failed'
                : 'is-pending';
        var pct = Math.max(0, Math.min(100, Number(job.progress || 0)));

        var actionsHtml = '';
        if (st === 'completed') {
          actionsHtml =
            '<button type="button" class="btn btn-secondary rep-btn-xs" data-action="view" data-id="' + job.id + '">👁 View</button> ' +
            '<button type="button" class="btn btn-primary rep-btn-xs" data-action="download" data-id="' + job.id + '">📥 Download</button>';
        } else if (st === 'failed') {
          actionsHtml =
            '<button type="button" class="btn btn-secondary rep-btn-xs" style="color:#b91c1c;border-color:#fecaca;" data-action="retry" data-id="' + job.id + '">↻ Retry</button>';
        } else {
          actionsHtml = '<span style="font-size:12px;color:#64748b;">Processing in queue…</span>';
        }

        var errHtml =
          st === 'failed' && job.error_message
            ? '<div style="font-size:11.5px;color:#b91c1c;margin-top:4px;max-width:240px;">' + escapeHtml(job.error_message) + '</div>'
            : '';

        var locPill = job.location_name
          ? '<span class="loc-badge" style="margin-left:6px;">' + escapeHtml(job.location_name) + '</span>'
          : (job.location_id ? '' : '<span class="loc-badge loc-badge-all" style="margin-left:6px;">All Locations</span>');

        return (
          '<tr>' +
            '<td><strong>' + escapeHtml(job.report_name) + '</strong>' + locPill + '<div style="font-size:11.5px;color:#64748b;">#' + job.id + '</div></td>' +
            '<td>' + escapeHtml(job.date_range_label || '—') + '</td>' +
            '<td>' + escapeHtml(job.generated_by || 'Admin') + '</td>' +
            '<td>' + escapeHtml(formatDateTime(job.created_at)) + '</td>' +
            '<td><span class="rep-status-pill ' + pillCls + '">' + escapeHtml(job.status) + '</span>' + errHtml + '</td>' +
            '<td>' +
              '<div class="rep-job-progress-wrap">' +
                '<div class="rep-job-progress-bar">' +
                  '<div class="rep-job-progress-bar-fill ' + (st === 'failed' ? 'is-failed' : '') + '" style="width:' + pct + '%;"></div>' +
                '</div>' +
                '<span>' + pct + '%</span>' +
              '</div>' +
            '</td>' +
            '<td style="text-align:right;white-space:nowrap;">' + actionsHtml + '</td>' +
          '</tr>'
        );
      })
      .join('');

    el.tableBody.innerHTML =
      '<div style="overflow-x:auto;">' +
        '<table class="rep-portal-table">' +
          '<thead>' +
            '<tr>' +
              '<th>Report Name</th>' +
              '<th>Selected Date Range</th>' +
              '<th>Generated By</th>' +
              '<th>Created Date</th>' +
              '<th>Status</th>' +
              '<th>Progress</th>' +
              '<th style="text-align:right;">Actions</th>' +
            '</tr>' +
          '</thead>' +
          '<tbody>' + tbody + '</tbody>' +
        '</table>' +
      '</div>';

    if (el.pagination) {
      el.pagination.style.display = 'flex';
      el.paginationSummary.innerHTML =
        'Page <strong>' + state.page + '</strong> of <strong>' + state.totalPages + '</strong> (' + formatInt(state.total) + ' reports)';
      el.btnPrev.disabled = state.page <= 1;
      el.btnNext.disabled = state.page >= state.totalPages;
    }
  }

  function updatePolling() {
    var hasActive =
      (state.activeJobs && state.activeJobs.length > 0) ||
      (state.items &&
        state.items.some(function (j) {
          return j.status === 'Pending' || j.status === 'Processing';
        }));

    if (hasActive && !state.pollTimer) {
      state.pollTimer = setInterval(function () {
        loadGeneratedReports(true);
      }, 3000);
    } else if (!hasActive && state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function loadGeneratedReports(silent) {
    if (state.loading && !silent) return;
    if (!silent) state.loading = true;

    var qs = new URLSearchParams({
      page: String(state.page),
      pageSize: String(state.pageSize),
    });
    if (state.reportTypeFilter && state.reportTypeFilter !== 'all') {
      qs.set('report_type', state.reportTypeFilter);
    }

    Api.get('/api/reports/today/generated?' + qs.toString())
      .then(function (res) {
        var items = (res && res.items) || [];
        var active = (res && res.activeJobs) || [];
        var pag = (res && res.pagination) || {};

        var nextMap = {};
        active.forEach(function (a) {
          nextMap[a.id] = true;
        });
        Object.keys(state.prevActiveIds).forEach(function (prevIdStr) {
          if (!nextMap[prevIdStr]) {
            var settled = items.find(function (it) {
              return String(it.id) === String(prevIdStr);
            });
            if (settled && settled.status === 'Completed') {
              toast(settled.report_name + ' PDF (' + settled.date_range_label + ') is ready.');
            } else if (settled && settled.status === 'Failed') {
              toast(settled.report_name + ' generation failed.', 'error');
            }
          }
        });
        state.prevActiveIds = nextMap;

        state.items = items;
        state.activeJobs = active;
        state.total = Number(pag.total || items.length || 0);
        state.totalPages = Number(pag.totalPages || 1);

        renderActiveBanner();
        renderTable();
        updatePolling();
      })
      .catch(function (err) {
        if (!silent) {
          toast(err.message || 'Failed to load generated reports.', 'error');
        }
      })
      .finally(function () {
        state.loading = false;
      });
  }

  function openPdfModal(job) {
    Api.fetchBlob('/api/reports/today/generated/' + job.id + '/view')
      .then(function (result) {
        if (state.previewBlobUrl) {
          URL.revokeObjectURL(state.previewBlobUrl);
        }
        state.previewBlobUrl = URL.createObjectURL(result.blob);
        el.pdfModalTitle.textContent = job.report_name + ' (' + (job.date_range_label || '') + ')';
        el.pdfModalFrame.src = state.previewBlobUrl;
        el.pdfModalDownload.href = state.previewBlobUrl;
        el.pdfModalDownload.download = result.filename || ('report_' + job.id + '.pdf');
        el.pdfModal.style.display = 'flex';
      })
      .catch(function (err) {
        toast(err.message || 'Failed to open report PDF.', 'error');
      });
  }

  function downloadPdf(job) {
    Api.fetchBlob('/api/reports/today/generated/' + job.id + '/download')
      .then(function (result) {
        var url = URL.createObjectURL(result.blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = result.filename || ('report_' + job.id + '.pdf');
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () {
          URL.revokeObjectURL(url);
        }, 1000);
        toast('Generated PDF downloaded.');
      })
      .catch(function (err) {
        toast(err.message || 'Failed to download PDF.', 'error');
      });
  }

  function retryJob(job) {
    Api.post('/api/reports/today/generated/' + job.id + '/retry', {})
      .then(function (res) {
        toast((res && res.message) || 'Report generation queued for retry.');
        loadGeneratedReports(false);
      })
      .catch(function (err) {
        toast(err.message || 'Failed to retry report generation.', 'error');
      });
  }

  function closeModal() {
    if (el.pdfModal) el.pdfModal.style.display = 'none';
    if (el.pdfModalFrame) el.pdfModalFrame.src = 'about:blank';
    if (state.previewBlobUrl) {
      URL.revokeObjectURL(state.previewBlobUrl);
      state.previewBlobUrl = null;
    }
  }

  function bindEvents() {
    if (el.typeFilter) {
      el.typeFilter.addEventListener('change', function () {
        state.reportTypeFilter = el.typeFilter.value || 'all';
        state.page = 1;
        loadGeneratedReports(false);
      });
    }

    if (el.btnRefresh) {
      el.btnRefresh.addEventListener('click', function () {
        loadGeneratedReports(false);
      });
    }

    if (el.btnPrev) {
      el.btnPrev.addEventListener('click', function () {
        if (state.page > 1) {
          state.page -= 1;
          loadGeneratedReports(false);
        }
      });
    }

    if (el.btnNext) {
      el.btnNext.addEventListener('click', function () {
        if (state.page < state.totalPages) {
          state.page += 1;
          loadGeneratedReports(false);
        }
      });
    }

    if (el.tableBody) {
      el.tableBody.addEventListener('click', function (e) {
        var btn = e.target.closest('button[data-action]');
        if (!btn) return;
        var action = btn.getAttribute('data-action');
        var id = Number(btn.getAttribute('data-id'));
        var job = state.items.find(function (it) {
          return Number(it.id) === id;
        });
        if (!job) return;
        if (action === 'view') openPdfModal(job);
        else if (action === 'download') downloadPdf(job);
        else if (action === 'retry') retryJob(job);
      });
    }

    if (el.pdfModalClose) {
      el.pdfModalClose.addEventListener('click', closeModal);
    }

    if (el.pdfModal) {
      el.pdfModal.addEventListener('click', function (e) {
        if (e.target === el.pdfModal) closeModal();
      });
    }

    window.addEventListener('beforeunload', function () {
      if (state.pollTimer) clearInterval(state.pollTimer);
      if (state.previewBlobUrl) URL.revokeObjectURL(state.previewBlobUrl);
    });
  }

  bindEvents();
  loadGeneratedReports(false);

  window.addEventListener('portal:location-change', function () {
    state.page = 1;
    loadGeneratedReports(false);
  });
})(window);
