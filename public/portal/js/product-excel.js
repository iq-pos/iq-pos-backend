/**
 * Add Bulk Product using Excel — Backend Admin Panel (Portal) workflow.
 *
 * Keeps existing Add Product and Bulk Add (CSV/grid) completely untouched.
 * Talks to:
 *   GET  /api/products/excel/template?rows=<N>
 *   POST /api/products/excel/validate
 *   POST /api/products/excel/import
 *   POST /api/products/excel/errors-export
 */
(function () {
  'use strict';

  var Api = window.Portal && window.Portal.Api;
  var escapeHtml = window.Portal && window.Portal.escapeHtml;
  var toast = window.Portal && window.Portal.toast;

  var triggerBtn = document.getElementById('excel-bulk-btn');
  var modalBackdrop = document.getElementById('excel-bulk-modal');
  if (!Api || !triggerBtn || !modalBackdrop) return;

  var dialogEl = document.getElementById('excel-bulk-dialog');
  var titleEl = document.getElementById('excel-modal-title');
  var subtitleEl = document.getElementById('excel-modal-subtitle');
  var bodyEl = document.getElementById('excel-modal-body');
  var footEl = document.getElementById('excel-modal-foot');
  var closeBtn = document.getElementById('excel-modal-close');
  var fileInputEl = document.getElementById('excel-file-input');

  var catAlertListEl = document.getElementById('excel-cat-alert-list');
  var catAlertCloseBtn = document.getElementById('excel-cat-alert-close');
  var catAlertOkBtn = document.getElementById('excel-cat-alert-ok');

  var TEMPLATE_COLUMNS = [
    'Product Name',
    'Price',
    'Category',
    'Subtitle',
    'SKU',
    'Brand',
    'Track Stock',
    'Stock Quantity',
    'Status',
    'Availability',
    'Image',
    'Sequence',
    'Label Printer',
  ];

  var PREVIEW_PAGE_SIZE = 100;
  var ALLOWED_CONTROL_KEYS = {
    Backspace: true,
    Delete: true,
    Tab: true,
    Escape: true,
    Enter: true,
    ArrowLeft: true,
    ArrowRight: true,
    ArrowUp: true,
    ArrowDown: true,
    Home: true,
    End: true,
  };

  var state = {
    step: 'menu', // 'menu' | 'template' | 'preview' | 'summary'
    templateRowCount: '100',
    templateError: '',
    downloadingTemplate: false,
    validatingFile: false,
    uploadedFile: null,
    previewData: null,
    previewFilter: 'all',
    previewPage: 1,
    importing: false,
    importSummary: null,
    downloadingFailed: false,
  };

  function isBusy() {
    return (
      state.validatingFile ||
      state.importing ||
      state.downloadingTemplate ||
      state.downloadingFailed
    );
  }

  function sanitizeDigitsOnly(raw) {
    return String(raw || '').replace(/\D+/g, '');
  }

  function triggerBlobDownload(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function resetState() {
    state.step = 'menu';
    state.templateRowCount = '100';
    state.templateError = '';
    state.downloadingTemplate = false;
    state.validatingFile = false;
    state.uploadedFile = null;
    state.previewData = null;
    state.previewFilter = 'all';
    state.previewPage = 1;
    state.importing = false;
    state.importSummary = null;
    state.downloadingFailed = false;
    state.selectedLocationIds = [];
    if (fileInputEl) fileInputEl.value = '';
  }

  function closeExcelModal() {
    if (isBusy()) return;
    window.Portal.closeModal('excel-bulk-modal');
    resetState();
  }

  function openCategoryAlert(messages) {
    if (!Array.isArray(messages) || messages.length === 0 || !catAlertListEl) return;
    catAlertListEl.innerHTML = messages
      .map(function (msg) {
        return '<div class="portal-xl-cat-err-item">' + escapeHtml(msg) + '</div>';
      })
      .join('');
    window.Portal.openModal('excel-cat-alert-modal');
  }

  function setHeader(title, subtitle, sizeClass) {
    titleEl.textContent = title;
    subtitleEl.textContent = subtitle;
    dialogEl.classList.remove('modal-wide', 'modal-full');
    if (sizeClass) dialogEl.classList.add(sizeClass);
  }

  function render() {
    if (state.step === 'menu') {
      setHeader(
        'Add Bulk Product using Excel',
        'Download an Excel template or upload a filled .xlsx / .xls file for preview and validation.',
        'modal-wide'
      );

      if (state.validatingFile) {
        bodyEl.innerHTML =
          '<div class="portal-xl-loading">' +
            '<div class="spinner"></div>' +
            '<div>' +
              '<div style="font-weight:700;font-size:14px;color:var(--text);">Validating Excel File…</div>' +
              '<div style="font-size:12.5px;color:var(--text-med);margin-top:2px;">Checking headers, categories, stock rules, and values on the server.</div>' +
            '</div>' +
          '</div>';
      } else {
        bodyEl.innerHTML =
          '<div class="portal-xl-choice-grid">' +
            '<button type="button" class="portal-xl-choice-card" id="xl-opt-template">' +
              '<span class="portal-xl-choice-icon green">↓</span>' +
              '<strong>Download Example Template</strong>' +
              '<span class="desc">Generate a customizable .xlsx template with your requested number of rows and pre-filled defaults.</span>' +
            '</button>' +
            '<button type="button" class="portal-xl-choice-card" id="xl-opt-upload">' +
              '<span class="portal-xl-choice-icon blue">↑</span>' +
              '<strong>Upload Excel File</strong>' +
              '<span class="desc">Select a .xlsx or .xls spreadsheet to validate rows, check categories, and preview before importing.</span>' +
            '</button>' +
          '</div>';

        document.getElementById('xl-opt-template').addEventListener('click', function () {
          state.templateError = '';
          state.step = 'template';
          render();
        });
        document.getElementById('xl-opt-upload').addEventListener('click', function () {
          if (fileInputEl) fileInputEl.click();
        });
      }

      footEl.innerHTML =
        '<button type="button" class="btn btn-secondary" id="xl-btn-close"' +
        (state.validatingFile ? ' disabled' : '') +
        '>Close</button>';
      document.getElementById('xl-btn-close').addEventListener('click', closeExcelModal);
      return;
    }

    if (state.step === 'template') {
      setHeader(
        'Download Example Excel Template',
        'Enter the exact number of product rows to generate with default values pre-filled.',
        'modal-wide'
      );

      var chipsHtml = TEMPLATE_COLUMNS.map(function (col) {
        return '<span class="portal-xl-col-chip">' + escapeHtml(col) + '</span>';
      }).join('');

      bodyEl.innerHTML =
        '<form id="xl-template-form">' +
          '<div class="field" style="margin-bottom:8px;">' +
            '<label for="xl-row-count-input">Number of Product Rows *</label>' +
            '<input id="xl-row-count-input" type="text" inputmode="numeric" pattern="[0-9]*" ' +
              'placeholder="Enter number of rows (e.g. 100)" value="' + escapeHtml(state.templateRowCount) + '" />' +
            '<span class="hint">Numbers only (1 to 50,000). Alphabets and special characters are not allowed.</span>' +
          '</div>' +
          '<div class="alert alert-error' + (state.templateError ? ' show' : '') + '" id="xl-template-err">' +
            escapeHtml(state.templateError) +
          '</div>' +
          '<div class="portal-xl-defaults-box">' +
            '<div><strong>Pre-populated Defaults per Row:</strong> Track Stock = <code>disabled</code> · Status = <code>active</code> · Availability = <code>instock</code> · Label Printer = <em>empty</em> (OFF / <code>0</code>; type <code>enable</code> to set <code>1</code>)</div>' +
            '<div class="portal-xl-col-chips">' + chipsHtml + '</div>' +
          '</div>' +
        '</form>';

      footEl.innerHTML =
        '<button type="button" class="btn btn-secondary" id="xl-tpl-back"' +
          (state.downloadingTemplate ? ' disabled' : '') + '>Back</button>' +
        '<button type="button" class="btn btn-primary" id="xl-tpl-download"' +
          (state.downloadingTemplate ? ' disabled' : '') + '>' +
          (state.downloadingTemplate ? 'Generating…' : 'Download Example Template') +
        '</button>';

      var countInput = document.getElementById('xl-row-count-input');
      var errEl = document.getElementById('xl-template-err');
      var formEl = document.getElementById('xl-template-form');

      countInput.addEventListener('keydown', function (e) {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (ALLOWED_CONTROL_KEYS[e.key]) return;
        if (/^[0-9]$/.test(e.key)) return;
        e.preventDefault();
      });

      countInput.addEventListener('paste', function (e) {
        e.preventDefault();
        var text = (e.clipboardData && e.clipboardData.getData('text')) || '';
        var cleaned = sanitizeDigitsOnly(text);
        state.templateRowCount = cleaned;
        countInput.value = cleaned;
        state.templateError = '';
        if (errEl) {
          errEl.textContent = '';
          errEl.classList.remove('show');
        }
      });

      countInput.addEventListener('input', function () {
        var cleaned = sanitizeDigitsOnly(countInput.value);
        if (countInput.value !== cleaned) countInput.value = cleaned;
        state.templateRowCount = cleaned;
        state.templateError = '';
        if (errEl) {
          errEl.textContent = '';
          errEl.classList.remove('show');
        }
      });

      formEl.addEventListener('submit', function (e) {
        e.preventDefault();
        handleTemplateDownload();
      });

      document.getElementById('xl-tpl-back').addEventListener('click', function () {
        if (state.downloadingTemplate) return;
        state.templateError = '';
        state.step = 'menu';
        render();
      });

      document.getElementById('xl-tpl-download').addEventListener('click', handleTemplateDownload);
      countInput.focus();
      return;
    }

    if (state.step === 'preview' && state.previewData) {
      var pd = state.previewData;
      var fname = pd.file_name || (state.uploadedFile && state.uploadedFile.name) || 'Excel';
      setHeader('Excel Import Preview', 'File: ' + fname, 'modal-full');

      var allRows = Array.isArray(pd.rows) ? pd.rows : [];
      var filtered = state.previewFilter === 'all'
        ? allRows
        : allRows.filter(function (r) {
            return r.validation_status === state.previewFilter;
          });

      var totalPages = Math.max(1, Math.ceil(filtered.length / PREVIEW_PAGE_SIZE));
      var safePage = Math.min(Math.max(1, state.previewPage), totalPages);
      var start = (safePage - 1) * PREVIEW_PAGE_SIZE;
      var pageRows = filtered.slice(start, start + PREVIEW_PAGE_SIZE);

      var filterTabs = [
        { key: 'all', label: 'All (' + (pd.total_records || 0) + ')' },
        { key: 'valid', label: 'Valid (' + (pd.valid_records || 0) + ')' },
        { key: 'invalid', label: 'Invalid (' + (pd.invalid_records || 0) + ')' },
      ];
      if ((pd.skipped_records || 0) > 0) {
        filterTabs.push({ key: 'skipped', label: 'Skipped (' + pd.skipped_records + ')' });
      }

      var rowsHtml = '';
      if (pageRows.length === 0) {
        rowsHtml =
          '<tr><td colspan="16" style="text-align:center;padding:24px;color:var(--text-med);">No rows match the selected filter.</td></tr>';
      } else {
        rowsHtml = pageRows
          .map(function (r) {
            var cls = r.validation_status === 'invalid'
              ? 'is-invalid'
              : r.validation_status === 'skipped'
                ? 'is-skipped'
                : 'is-valid';
            var badge = r.validation_status === 'valid'
              ? '<span class="portal-xl-badge valid">Valid</span>'
              : r.validation_status === 'skipped'
                ? '<span class="portal-xl-badge skipped">Skipped</span>'
                : '<span class="portal-xl-badge invalid">Invalid</span>';

            return (
              '<tr class="' + cls + '">' +
                '<td>' + escapeHtml(r.row_number) + '</td>' +
                '<td>' + badge + '</td>' +
                '<td style="font-weight:600;">' + escapeHtml(r.product_name || '—') + '</td>' +
                '<td>' + escapeHtml(r.price === '' ? '—' : r.price) + '</td>' +
                '<td>' + escapeHtml(r.category_name || r.category || 'General') + '</td>' +
                '<td>' + escapeHtml(r.subtitle || '—') + '</td>' +
                '<td>' + escapeHtml(r.sku || '—') + '</td>' +
                '<td>' + escapeHtml(r.brand || '—') + '</td>' +
                '<td><code>' + escapeHtml(r.track_stock) + '</code></td>' +
                '<td>' + escapeHtml(r.stock_quantity === '' ? '—' : r.stock_quantity) + '</td>' +
                '<td><code>' + escapeHtml(r.status) + '</code></td>' +
                '<td><code>' + escapeHtml(r.availability) + '</code></td>' +
                '<td class="portal-xl-img-cell" title="' + escapeHtml(r.image || '') + '">' + escapeHtml(r.image || '—') + '</td>' +
                '<td>' + escapeHtml(r.sequence === '' || r.sequence === undefined || r.sequence === null ? '—' : r.sequence) + '</td>' +
                '<td>' +
                  (r.label_printer_enabled
                    ? '<span class="portal-xl-badge valid">enable (1)</span>'
                    : (r.label_printer ? '<code>' + escapeHtml(r.label_printer) + '</code>' : '<span style="color:var(--text-med);">— (0)</span>')) +
                '</td>' +
                '<td class="portal-xl-err-cell">' + escapeHtml(r.error_message || '—') + '</td>' +
              '</tr>'
            );
          })
          .join('');
      }

      var paginationHtml = '';
      if (filtered.length > PREVIEW_PAGE_SIZE) {
        paginationHtml =
          '<div class="portal-xl-pagination">' +
            '<span>Showing ' + (start + 1) + '–' + Math.min(start + PREVIEW_PAGE_SIZE, filtered.length) +
              ' of ' + filtered.length + ' rows (Page ' + safePage + ' of ' + totalPages + ')</span>' +
            '<div style="display:flex;gap:8px;">' +
              '<button type="button" class="btn btn-secondary" id="xl-pg-prev"' + (safePage <= 1 ? ' disabled' : '') + '>Prev</button>' +
              '<button type="button" class="btn btn-secondary" id="xl-pg-next"' + (safePage >= totalPages ? ' disabled' : '') + '>Next</button>' +
            '</div>' +
          '</div>';
      }

      bodyEl.innerHTML =
        '<div class="portal-xl-stat-row">' +
          '<div class="portal-xl-stat-box"><span>Total Records</span><strong>' + escapeHtml(pd.total_records || 0) + '</strong></div>' +
          '<div class="portal-xl-stat-box valid"><span>Valid Records</span><strong>' + escapeHtml(pd.valid_records || 0) + '</strong></div>' +
          '<div class="portal-xl-stat-box invalid"><span>Invalid Records</span><strong>' + escapeHtml(pd.invalid_records || 0) + '</strong></div>' +
          ((pd.skipped_records || 0) > 0
            ? '<div class="portal-xl-stat-box skipped"><span>Duplicates (Skipped)</span><strong>' + escapeHtml(pd.skipped_records) + '</strong></div>'
            : '') +
        '</div>' +
        '<div id="excel-location-picker"></div>' +
        '<div class="portal-xl-filter-bar">' +
          filterTabs
            .map(function (t) {
              return (
                '<button type="button" class="portal-xl-filter-btn' +
                (state.previewFilter === t.key ? ' active' : '') +
                '" data-xl-filter="' + t.key + '">' + escapeHtml(t.label) + '</button>'
              );
            })
            .join('') +
        '</div>' +
        '<div class="portal-xl-table-wrap">' +
          '<table class="portal-xl-table">' +
            '<thead><tr>' +
              '<th>Row</th><th>Result</th><th>Product Name</th><th>Price</th><th>Category</th>' +
              '<th>Subtitle</th><th>SKU</th><th>Brand</th><th>Track Stock</th><th>Stock Qty</th>' +
              '<th>Status</th><th>Availability</th><th>Image</th><th>Sequence</th><th>Label Printer</th><th>Validation Error</th>' +
            '</tr></thead>' +
            '<tbody>' + rowsHtml + '</tbody>' +
          '</table>' +
        '</div>' +
        paginationHtml;

      if (window.Portal && window.Portal.LocationPicker) {
        var excelLocPicker = window.Portal.LocationPicker.mount('excel-location-picker', {
          mode: 'multi',
          selectedIds: (state.selectedLocationIds && state.selectedLocationIds.length)
            ? state.selectedLocationIds
            : undefined,
          label: 'Import Valid Products into Locations *',
          onChange: function (ids) {
            state.selectedLocationIds = ids;
          },
        });
        if ((!state.selectedLocationIds || !state.selectedLocationIds.length) && excelLocPicker) {
          state.selectedLocationIds = excelLocPicker.getSelectedIds();
        }
      }

      footEl.innerHTML =
        '<button type="button" class="btn btn-secondary" id="xl-choose-other"' +
          (state.importing || state.validatingFile ? ' disabled' : '') + '>' +
          (state.validatingFile ? 'Validating…' : 'Choose Another File') +
        '</button>' +
        '<button type="button" class="btn btn-secondary" id="xl-preview-cancel"' +
          (state.importing ? ' disabled' : '') + '>Cancel</button>' +
        '<button type="button" class="btn btn-primary" id="xl-confirm-import"' +
          (state.importing || !pd.total_records ? ' disabled' : '') + '>' +
          (state.importing ? 'Importing…' : 'Confirm Import (' + (pd.valid_records || 0) + ' Valid)') +
        '</button>';

      var filterButtons = bodyEl.querySelectorAll('[data-xl-filter]');
      for (var i = 0; i < filterButtons.length; i++) {
        filterButtons[i].addEventListener('click', function () {
          state.previewFilter = this.getAttribute('data-xl-filter');
          state.previewPage = 1;
          render();
        });
      }

      var prevBtn = document.getElementById('xl-pg-prev');
      var nextBtn = document.getElementById('xl-pg-next');
      if (prevBtn) {
        prevBtn.addEventListener('click', function () {
          if (state.previewPage > 1) {
            state.previewPage -= 1;
            render();
          }
        });
      }
      if (nextBtn) {
        nextBtn.addEventListener('click', function () {
          if (state.previewPage < totalPages) {
            state.previewPage += 1;
            render();
          }
        });
      }

      document.getElementById('xl-choose-other').addEventListener('click', function () {
        if (fileInputEl) fileInputEl.click();
      });
      document.getElementById('xl-preview-cancel').addEventListener('click', closeExcelModal);
      document.getElementById('xl-confirm-import').addEventListener('click', handleConfirmImport);
      return;
    }

    if (state.step === 'summary' && state.importSummary) {
      var sum = state.importSummary;
      setHeader(
        'Excel Import Summary',
        'Review imported, failed, and skipped records below.',
        'modal-full'
      );

      var failedRows = Array.isArray(sum.failed_rows) ? sum.failed_rows : [];
      var skippedRows = Array.isArray(sum.skipped_rows) ? sum.skipped_rows : [];

      var detailsHtml = '';
      if (failedRows.length > 0) {
        detailsHtml +=
          '<div class="portal-xl-summary-section">' +
            '<h4 style="color:#991b1b;">Failed Records (' + failedRows.length + ')</h4>' +
            '<div class="portal-xl-summary-list">' +
              failedRows
                .map(function (r) {
                  return (
                    '<div class="portal-xl-summary-item fail">' +
                      '<div><strong>' + escapeHtml(r.product_name || ('Row #' + r.row_number)) + '</strong> ' +
                        '<span style="color:var(--text-med);font-size:12px;">(Row ' + escapeHtml(r.row_number) + ')</span></div>' +
                      '<div class="portal-xl-err-text">' + escapeHtml(r.error_message) + '</div>' +
                    '</div>'
                  );
                })
                .join('') +
            '</div>' +
          '</div>';
      }

      if (skippedRows.length > 0) {
        detailsHtml +=
          '<div class="portal-xl-summary-section">' +
            '<h4 style="color:#92400e;">Skipped Duplicate Records (' + skippedRows.length + ')</h4>' +
            '<div class="portal-xl-summary-list">' +
              skippedRows
                .map(function (r) {
                  return (
                    '<div class="portal-xl-summary-item skip">' +
                      '<div><strong>' + escapeHtml(r.product_name || ('Row #' + r.row_number)) + '</strong> ' +
                        '<span style="color:var(--text-med);font-size:12px;">(Row ' + escapeHtml(r.row_number) + ')</span></div>' +
                      '<div style="color:#92400e;font-size:12.5px;margin-top:2px;">' + escapeHtml(r.error_message) + '</div>' +
                    '</div>'
                  );
                })
                .join('') +
            '</div>' +
          '</div>';
      }

      if (failedRows.length === 0 && skippedRows.length === 0) {
        detailsHtml =
          '<div class="portal-xl-all-ok">All ' + escapeHtml(sum.imported_count || 0) +
          ' product(s) were validated and imported into your catalog cleanly.</div>';
      }

      bodyEl.innerHTML =
        '<div class="portal-xl-stat-row">' +
          '<div class="portal-xl-stat-box"><span>Total Records</span><strong>' + escapeHtml(sum.total_records || 0) + '</strong></div>' +
          '<div class="portal-xl-stat-box valid"><span>Successfully Imported</span><strong>' + escapeHtml(sum.imported_count || 0) + '</strong></div>' +
          '<div class="portal-xl-stat-box invalid"><span>Failed Records</span><strong>' + escapeHtml(sum.failed_count || 0) + '</strong></div>' +
          '<div class="portal-xl-stat-box skipped"><span>Skipped Records</span><strong>' + escapeHtml(sum.skipped_count || 0) + '</strong></div>' +
        '</div>' +
        detailsHtml;

      footEl.innerHTML =
        (failedRows.length > 0
          ? '<button type="button" class="btn btn-secondary" id="xl-download-failed"' +
              (state.downloadingFailed ? ' disabled' : '') + '>' +
              (state.downloadingFailed
                ? 'Preparing Excel…'
                : 'Download Failed Records (' + failedRows.length + ')') +
            '</button>'
          : '') +
        '<button type="button" class="btn btn-primary" id="xl-summary-done">Done</button>';

      var dlFailedBtn = document.getElementById('xl-download-failed');
      if (dlFailedBtn) {
        dlFailedBtn.addEventListener('click', handleDownloadFailedExcel);
      }
      document.getElementById('xl-summary-done').addEventListener('click', closeExcelModal);
    }
  }

  function handleTemplateDownload() {
    if (state.downloadingTemplate) return;
    var cleaned = sanitizeDigitsOnly(state.templateRowCount);
    if (!cleaned) {
      state.templateError = 'Please enter a valid number of product rows (digits only).';
      render();
      return;
    }
    var count = parseInt(cleaned, 10);
    if (!isFinite(count) || count < 1 || count > 50000) {
      state.templateError = 'Number of rows must be between 1 and 50,000.';
      render();
      return;
    }

    state.templateError = '';
    state.downloadingTemplate = true;
    render();

    Api.fetchBlob('/api/products/excel/template?rows=' + count, {
      fallbackError: 'Failed to generate Excel template.',
    })
      .then(function (res) {
        triggerBlobDownload(res.blob, res.filename || ('product_upload_template_' + count + '_rows.xlsx'));
        toast('Excel template with ' + count + ' row(s) downloaded.');
      })
      .catch(function (err) {
        toast((err && err.message) || 'Could not download Excel template.', 'error');
      })
      .finally(function () {
        state.downloadingTemplate = false;
        render();
      });
  }

  function handleExcelFilePicked(file) {
    if (!file || state.validatingFile) return;
    var nameLower = String(file.name || '').toLowerCase();
    if (!nameLower.endsWith('.xlsx') && !nameLower.endsWith('.xls')) {
      toast('Please upload a valid .xlsx or .xls Excel file.', 'error');
      if (fileInputEl) fileInputEl.value = '';
      return;
    }

    state.validatingFile = true;
    render();

    var fd = new FormData();
    fd.append('file', file);

    Api.uploadFormData('/api/products/excel/validate', fd)
      .then(function (res) {
        state.uploadedFile = file;
        state.previewData = res;
        state.previewFilter = 'all';
        state.previewPage = 1;
        state.step = 'preview';
        state.validatingFile = false;
        render();

        if (Array.isArray(res.category_errors) && res.category_errors.length > 0) {
          openCategoryAlert(res.category_errors);
        }
      })
      .catch(function (err) {
        state.validatingFile = false;
        render();
        toast((err && err.message) || 'Could not validate Excel file.', 'error');
      })
      .finally(function () {
        if (fileInputEl) fileInputEl.value = '';
      });
  }

  function handleConfirmImport() {
    if (state.importing || !state.uploadedFile) return;
    if (!state.selectedLocationIds || state.selectedLocationIds.length === 0) {
      toast('Please select at least one location for the imported products.', 'error');
      return;
    }
    state.importing = true;
    render();

    var fd = new FormData();
    fd.append('file', state.uploadedFile);
    fd.append('location_ids', JSON.stringify(state.selectedLocationIds));
    fd.append('location_id', String(state.selectedLocationIds[0]));

    Api.uploadFormData('/api/products/excel/import', fd)
      .then(function (res) {
        state.importSummary = res;
        state.step = 'summary';
        state.importing = false;
        render();

        if ((res.imported_count || 0) > 0) {
          toast(res.imported_count + ' product(s) imported successfully.');
          window.dispatchEvent(new CustomEvent('portal:products-updated'));
        } else if ((res.failed_count || 0) > 0) {
          toast(res.failed_count + ' product(s) failed validation.', 'error');
        } else {
          toast('All valid entries already exist and were skipped.');
        }
      })
      .catch(function (err) {
        state.importing = false;
        render();
        toast((err && err.message) || 'Excel import failed.', 'error');
      });
  }

  function handleDownloadFailedExcel() {
    var failedRows = (state.importSummary && state.importSummary.failed_rows) || [];
    if (!failedRows.length || state.downloadingFailed) return;

    state.downloadingFailed = true;
    render();

    Api.fetchBlob('/api/products/excel/errors-export', {
      method: 'POST',
      body: { failed_rows: failedRows },
      fallbackError: 'Failed to export failed product records.',
    })
      .then(function (res) {
        triggerBlobDownload(res.blob, res.filename || 'failed_products_errors.xlsx');
        toast('Failed records Excel downloaded.');
      })
      .catch(function (err) {
        toast((err && err.message) || 'Could not download failed records Excel.', 'error');
      })
      .finally(function () {
        state.downloadingFailed = false;
        render();
      });
  }

  // ── Wiring ────────────────────────────────────────────
  triggerBtn.addEventListener('click', function () {
    resetState();
    render();
    window.Portal.openModal('excel-bulk-modal');
  });

  if (closeBtn) closeBtn.addEventListener('click', closeExcelModal);

  modalBackdrop.addEventListener('mousedown', function (event) {
    if (event.target === modalBackdrop) closeExcelModal();
  });

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      var catModal = document.getElementById('excel-cat-alert-modal');
      if (catModal && catModal.classList.contains('show')) {
        window.Portal.closeModal('excel-cat-alert-modal');
        return;
      }
      if (modalBackdrop.classList.contains('show')) {
        closeExcelModal();
      }
    }
  });

  if (fileInputEl) {
    fileInputEl.addEventListener('change', function (event) {
      var file = event.target.files && event.target.files[0];
      if (file) handleExcelFilePicked(file);
    });
  }

  if (catAlertCloseBtn) {
    catAlertCloseBtn.addEventListener('click', function () {
      window.Portal.closeModal('excel-cat-alert-modal');
    });
  }
  if (catAlertOkBtn) {
    catAlertOkBtn.addEventListener('click', function () {
      window.Portal.closeModal('excel-cat-alert-modal');
    });
  }
  window.Portal.bindModalDismiss('excel-cat-alert-modal');
})();
