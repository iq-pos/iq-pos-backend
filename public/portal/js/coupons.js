/**
 * Admin Panel — Coupon Management.
 * Manages Discount, Promo Code, and Voucher coupons via /api/coupons.
 */
(function () {
  'use strict';

  if (!Portal.initPage('coupons')) return;

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;

  var coupons = [];
  var editingCoupon = null;
  var searchDebounce = null;

  var filterState = {
    search: '',
    coupon_type: '',
    status: '',
  };

  // DOM references
  var tableHost = document.getElementById('table-host');
  var statTotal = document.getElementById('stat-total');
  var statActive = document.getElementById('stat-active');
  var statInactive = document.getElementById('stat-inactive');
  var statRedeemed = document.getElementById('stat-redeemed');

  var filterTypeEl = document.getElementById('filter-type');
  var filterStatusEl = document.getElementById('filter-status');
  var searchInputEl = document.getElementById('search-coupons');

  var btnAddCoupon = document.getElementById('btn-add-coupon');
  var btnCloseModal = document.getElementById('btn-close-modal');
  var btnCancelModal = document.getElementById('btn-cancel-modal');
  var btnSaveCoupon = document.getElementById('btn-save-coupon');
  var btnGenerateCode = document.getElementById('btn-generate-code');

  var modalTitle = document.getElementById('modal-title');
  var modalAlert = document.getElementById('modal-alert');
  var couponForm = document.getElementById('coupon-form');
  var modalBody = couponForm.querySelector('.modal-body');

  var fieldId = document.getElementById('field-id');
  var fieldName = document.getElementById('field-name');
  var fieldCode = document.getElementById('field-code');
  var fieldCouponType = document.getElementById('field-coupon-type');
  var fieldStatus = document.getElementById('field-status');
  var gstModeHint = document.getElementById('gst-mode-hint');
  var fieldDiscountType = document.getElementById('field-discount-type');
  var fieldDiscountValue = document.getElementById('field-discount-value');
  var labelDiscountValue = document.getElementById('label-discount-value');
  var hintDiscountValue = document.getElementById('hint-discount-value');
  var fieldMinPurchase = document.getElementById('field-min-purchase');
  var fieldMinQuantity = document.getElementById('field-min-quantity');
  var fieldTotalQuantity = document.getElementById('field-total-quantity');
  var hintTotalQuantity = document.getElementById('hint-total-quantity');
  var fieldStartDate = document.getElementById('field-start-date');
  var fieldEndDate = document.getElementById('field-end-date');
  var fieldStartTime = document.getElementById('field-start-time');
  var fieldEndTime = document.getElementById('field-end-time');

  // ── Formatting & Date/Time Utilities ───────────────────

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function localYmd(dateObj) {
    return (
      dateObj.getFullYear() +
      '-' +
      pad2(dateObj.getMonth() + 1) +
      '-' +
      pad2(dateObj.getDate())
    );
  }

  function todayYmd() {
    return localYmd(new Date());
  }

  function addDaysYmd(baseDate, days) {
    var d = new Date(baseDate.getTime());
    d.setDate(d.getDate() + days);
    return localYmd(d);
  }

  function formatDisplayDate(ymd) {
    if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd || '—';
    var parts = ymd.split('-').map(Number);
    var dt = new Date(parts[0], parts[1] - 1, parts[2]);
    return dt.toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  }

  function formatDisplayTime(hms) {
    if (!hms) return '—';
    var parts = String(hms).split(':');
    var h = parseInt(parts[0], 10);
    var m = parseInt(parts[1] || '0', 10);
    if (isNaN(h) || isNaN(m)) return String(hms);
    var ampm = h >= 12 ? 'PM' : 'AM';
    var hour12 = h % 12 === 0 ? 12 : h % 12;
    return pad2(hour12) + ':' + pad2(m) + ' ' + ampm;
  }

  function toTimeInputValue(hms) {
    if (!hms) return '';
    return String(hms).slice(0, 5);
  }

  function parseTimeSeconds(timeStr) {
    var parts = String(timeStr || '').trim().split(':');
    if (parts.length < 2) return null;
    var h = parseInt(parts[0], 10);
    var m = parseInt(parts[1], 10);
    var s = parts[2] !== undefined ? parseInt(parts[2], 10) : 0;
    if (isNaN(h) || isNaN(m) || isNaN(s) || h < 0 || h > 23 || m < 0 || m > 59 || s < 0 || s > 59) {
      return null;
    }
    if (h === 23 && m === 59 && parts.length === 2) {
      s = 59;
    }
    return {
      seconds: h * 3600 + m * 60 + s,
      hms: pad2(h) + ':' + pad2(m) + ':' + pad2(s),
    };
  }

  function formatCurrency(val) {
    var num = Number(val) || 0;
    return '₹' + num.toFixed(2);
  }

  function formatDiscountSummary(coupon) {
    var val = Number(coupon.discount_value) || 0;
    if (coupon.discount_type === 'percentage') {
      var cleanPct = Number.isInteger(val) ? String(val) : val.toFixed(2).replace(/\.?0+$/, '');
      return '<div class="cell-strong">' + escapeHtml(cleanPct + '%') + '</div>' +
        '<div class="cell-sub">Percentage</div>';
    }
    return '<div class="cell-strong">' + escapeHtml(formatCurrency(val)) + '</div>' +
      '<div class="cell-sub">Fixed Amount</div>';
  }

  function renderTypeBadge(couponType) {
    if (couponType === 'Discount') {
      return '<span class="type-badge type-discount">Discount</span>' +
        '<div class="cell-sub">Before GST</div>';
    }
    if (couponType === 'Promo Code') {
      return '<span class="type-badge type-promo">Promo Code</span>' +
        '<div class="cell-sub">After GST</div>';
    }
    return '<span class="type-badge type-voucher">Voucher</span>' +
      '<div class="cell-sub">After GST</div>';
  }

  // ── Code Generator ─────────────────────────────────────

  function generateRandomCode() {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    var nameWords = (fieldName.value || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 6);
    var prefix = nameWords.length >= 2 ? nameWords : 'COUPON';

    var existingCodes = {};
    for (var i = 0; i < coupons.length; i++) {
      existingCodes[String(coupons[i].coupon_code || '').toUpperCase()] = true;
    }

    var attempt = 0;
    while (attempt < 20) {
      attempt++;
      var suffix = '';
      for (var j = 0; j < 4; j++) {
        suffix += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      var candidate = prefix + '-' + suffix;
      if (!existingCodes[candidate]) return candidate;
    }
    return prefix + '-' + String(Date.now()).slice(-5);
  }

  // ── Stats & Filtering ──────────────────────────────────

  function updateStats() {
    var total = coupons.length;
    var active = 0;
    var redeemed = 0;
    for (var i = 0; i < coupons.length; i++) {
      if (coupons[i].status === 'Active') active++;
      redeemed += parseInt(coupons[i].redeemed_quantity, 10) || 0;
    }
    statTotal.textContent = total;
    statActive.textContent = active;
    statInactive.textContent = total - active;
    statRedeemed.textContent = redeemed;
  }

  function getFilteredCoupons() {
    var term = filterState.search.trim().toLowerCase();
    var typeFilter = filterState.coupon_type;
    var statusFilter = filterState.status;

    return coupons.filter(function (c) {
      if (typeFilter && c.coupon_type !== typeFilter) return false;
      if (statusFilter && c.status !== statusFilter) return false;
      if (term) {
        var nameMatch = String(c.coupon_name || '').toLowerCase().indexOf(term) !== -1;
        var codeMatch = String(c.coupon_code || '').toLowerCase().indexOf(term) !== -1;
        if (!nameMatch && !codeMatch) return false;
      }
      return true;
    });
  }

  // ── Table Rendering ────────────────────────────────────

  function renderScheduleStateTag(c) {
    var today = todayYmd();
    if (c.end_date && today > c.end_date) {
      return '<span class="schedule-tag schedule-expired">Expired</span>';
    }
    if (c.start_date && today < c.start_date) {
      return '<span class="schedule-tag schedule-upcoming">Scheduled</span>';
    }
    return '';
  }

  function renderRow(c) {
    var isActive = c.status === 'Active';
    var totalQty = parseInt(c.total_quantity, 10) || 0;
    var redeemedQty = parseInt(c.redeemed_quantity, 10) || 0;
    var remainingQty = Math.max(0, totalQty - redeemedQty);
    var minPurchase = Number(c.min_purchase_amount) || 0;
    var minQty = parseInt(c.min_quantity, 10) || 1;

    var condLine = (minPurchase > 0 ? 'Min ' + formatCurrency(minPurchase) : 'No min spend') +
      ' · Min qty ' + minQty;
    var locHtml = (c.locations || c.location_ids)
      ? '<div style="margin-top:4px;">' + Portal.renderLocationBadges(c, 2) + '</div>'
      : '';

    return (
      '<tr>' +
        '<td>' +
          '<div class="cell-strong">' + escapeHtml(c.coupon_name) + '</div>' +
          '<div class="cell-sub">ID #' + c.id + '</div>' +
          locHtml +
        '</td>' +
        '<td><span class="badge-code">' + escapeHtml(c.coupon_code) + '</span></td>' +
        '<td>' + renderTypeBadge(c.coupon_type) + '</td>' +
        '<td>' + formatDiscountSummary(c) + '</td>' +
        '<td><div class="cell-sub" style="color:var(--text-med);">' + escapeHtml(condLine) + '</div></td>' +
        '<td>' +
          '<div class="cell-strong">' + redeemedQty + ' / ' + totalQty + '</div>' +
          '<div class="cell-sub ' + (remainingQty === 0 ? 'usage-exhausted' : '') + '">' +
            (remainingQty === 0 ? 'Exhausted' : remainingQty + ' left') +
          '</div>' +
        '</td>' +
        '<td>' +
          '<div>' + escapeHtml(formatDisplayDate(c.start_date)) + ' – ' + escapeHtml(formatDisplayDate(c.end_date)) + '</div>' +
          '<div class="cell-sub">' + escapeHtml(formatDisplayTime(c.start_time)) + ' – ' + escapeHtml(formatDisplayTime(c.end_time)) + '</div>' +
          renderScheduleStateTag(c) +
        '</td>' +
        '<td>' +
          '<div class="status-cell-wrap">' +
            '<span class="badge ' + (isActive ? 'badge-active' : 'badge-inactive') + '">' +
              '<span class="dot"></span>' + escapeHtml(c.status) +
            '</span>' +
            '<label class="toggle-switch" title="' + (isActive ? 'Deactivate coupon' : 'Activate coupon') + '">' +
              '<input type="checkbox"' + (isActive ? ' checked' : '') + ' data-act="toggle" data-id="' + c.id + '" />' +
              '<span class="slider"></span>' +
            '</label>' +
          '</div>' +
        '</td>' +
        '<td class="actions-col"><div class="row-actions">' +
          '<button type="button" class="btn-link edit" data-act="edit" data-id="' + c.id + '">Edit</button>' +
          '<button type="button" class="btn-link danger" data-act="delete" data-id="' + c.id + '">Delete</button>' +
        '</div></td>' +
      '</tr>'
    );
  }

  function renderTable() {
    if (coupons.length === 0) {
      tableHost.innerHTML =
        '<div class="state">' +
          '<h4>No coupons yet</h4>' +
          '<p>Create Discounts, Promo Codes, or Vouchers for POS cashiers to apply at checkout.</p>' +
          '<button type="button" class="btn btn-primary" id="btn-empty-create">+ Create Coupon</button>' +
        '</div>';
      var emptyBtn = document.getElementById('btn-empty-create');
      if (emptyBtn) emptyBtn.addEventListener('click', openCreateModal);
      return;
    }

    var list = getFilteredCoupons();
    if (list.length === 0) {
      tableHost.innerHTML =
        '<div class="state">' +
          '<h4>No matching coupons</h4>' +
          '<p>Try clearing the search box or switching the Type / Status filters.</p>' +
        '</div>';
      return;
    }

    tableHost.innerHTML =
      '<div class="table-wrap"><table>' +
        '<thead><tr>' +
          '<th>Coupon Name</th>' +
          '<th>Code</th>' +
          '<th>Type &amp; GST</th>' +
          '<th>Discount</th>' +
          '<th>Conditions</th>' +
          '<th>Usage</th>' +
          '<th>Validity</th>' +
          '<th>Status</th>' +
          '<th class="actions-col">Actions</th>' +
        '</tr></thead>' +
        '<tbody>' + list.map(renderRow).join('') + '</tbody>' +
      '</table></div>';
  }

  // ── Data Loading ───────────────────────────────────────

  function loadCoupons() {
    tableHost.innerHTML = '<div class="state"><div class="spinner"></div><p>Loading coupons…</p></div>';
    return Api.get('/api/coupons')
      .then(function (payload) {
        coupons = Array.isArray(payload.coupons) ? payload.coupons : [];
        updateStats();
        renderTable();
      })
      .catch(function (error) {
        tableHost.innerHTML =
          '<div class="state"><h4>Could not load coupons</h4><p>' + escapeHtml(error.message) + '</p></div>';
      });
  }

  // ── Dynamic Form Hints ─────────────────────────────────

  function updateGstHint() {
    var type = fieldCouponType.value;
    if (type === 'Discount') {
      gstModeHint.className = 'gst-hint-box';
      gstModeHint.innerHTML =
        '<strong>Deduct Before GST:</strong> Coupon amount is deducted from Subtotal first, and GST is calculated on the remaining taxable subtotal.';
    } else {
      gstModeHint.className = 'gst-hint-box after-gst';
      gstModeHint.innerHTML =
        '<strong>Deduct After GST:</strong> GST is calculated on Subtotal first (after any normal discount), and this ' +
        escapeHtml(type) + ' is deducted from the total including GST.';
    }
  }

  function updateDiscountTypeUi() {
    var dt = fieldDiscountType.value;
    if (dt === 'percentage') {
      labelDiscountValue.textContent = 'Discount Percentage (%) *';
      fieldDiscountValue.placeholder = '15';
      fieldDiscountValue.max = '100';
      hintDiscountValue.textContent = 'Enter a percentage from 0.01% up to 100%.';
    } else {
      labelDiscountValue.textContent = 'Discount Value (₹) *';
      fieldDiscountValue.placeholder = '100.00';
      fieldDiscountValue.removeAttribute('max');
      hintDiscountValue.textContent = 'Fixed ₹ amount deducted per eligible order.';
    }
  }

  // ── Modal Management ───────────────────────────────────

  function clearModalError() {
    modalAlert.textContent = '';
    modalAlert.className = 'alert alert-error';
  }

  function showModalError(message) {
    modalAlert.textContent = message;
    modalAlert.className = 'alert alert-error show';
    if (modalBody) modalBody.scrollTop = 0;
  }

  var couponLocPicker = null;

  var editingCouponLoc = null;
  var initialCouponMasterJson = '';
  var couponMasterToggle = document.getElementById('coupon_update_master');
  var couponMasterWrap = document.getElementById('coupon-update-master-wrap');

  function couponMasterSnapshot() {
    return JSON.stringify({
      coupon_name: String(fieldName.value || '').trim(),
      coupon_code: String(fieldCode.value || '').trim().toUpperCase(),
      coupon_type: String(fieldCouponType.value || 'Discount'),
    });
  }

  function syncCouponMasterLock() {
    fieldName.disabled = false;
    fieldCode.disabled = false;
    fieldCouponType.disabled = false;
    if (btnGenerateCode) btnGenerateCode.disabled = false;
  }

  function syncCouponMasterAutoCheck() {
    if (!editingCouponLoc || !couponMasterToggle) return;
    couponMasterToggle.checked = couponMasterSnapshot() !== initialCouponMasterJson;
  }

  function openCreateModal() {
    editingCoupon = null;
    editingCouponLoc = null;
    initialCouponMasterJson = '';
    clearModalError();
    modalTitle.textContent = 'Create Coupon';
    btnSaveCoupon.textContent = 'Create Coupon';

    var now = new Date();
    fieldId.value = '';
    fieldName.value = '';
    fieldCode.value = '';
    fieldCouponType.value = 'Discount';
    fieldStatus.value = 'Active';
    fieldDiscountType.value = 'fixed';
    fieldDiscountValue.value = '';
    fieldMinPurchase.value = '0';
    fieldMinQuantity.value = '1';
    fieldTotalQuantity.value = '100';
    fieldTotalQuantity.min = '1';
    hintTotalQuantity.textContent = 'Total number of redemptions allowed across orders.';
    fieldStartDate.value = localYmd(now);
    fieldEndDate.value = addDaysYmd(now, 30);
    fieldStartTime.value = '00:00';
    fieldEndTime.value = '23:59';

    updateGstHint();
    updateDiscountTypeUi();
    Portal.renderEditingLocationBanner('coupon-edit-loc-banner', null);
    if (couponMasterWrap) couponMasterWrap.style.display = 'none';
    syncCouponMasterLock();
    var cpHost = document.getElementById('coupon-location-picker');
    if (cpHost) cpHost.style.display = '';
    couponLocPicker = Portal.LocationPicker.mount('coupon-location-picker', {
      mode: 'multi',
      label: 'Valid in Locations *',
    });
    Portal.openModal('coupon-modal');
    fieldName.focus();
  }

  function openCouponFormForLocation(coupon, loc) {
    editingCoupon = coupon;
    editingCouponLoc = loc || null;
    var eff = (coupon && loc)
      ? Portal.getEffectiveValuesForLocation(coupon, loc.id)
      : coupon;

    clearModalError();
    modalTitle.textContent = 'Edit Coupon' + (loc ? (' — ' + loc.name) : '');
    btnSaveCoupon.textContent = 'Save Changes';

    var redeemedQty = parseInt(eff.redeemed_quantity, 10) || 0;
    fieldId.value = String(coupon.id);
    fieldName.value = eff.coupon_name || '';
    fieldCode.value = String(eff.coupon_code || '').toUpperCase();
    fieldCouponType.value = eff.coupon_type || 'Discount';
    fieldStatus.value = eff.status || 'Active';
    fieldDiscountType.value = eff.discount_type || 'fixed';
    fieldDiscountValue.value = String(eff.discount_value != null ? eff.discount_value : '');
    fieldMinPurchase.value = String(eff.min_purchase_amount != null ? eff.min_purchase_amount : 0);
    fieldMinQuantity.value = String(eff.min_quantity != null ? eff.min_quantity : 1);
    fieldTotalQuantity.value = String(eff.total_quantity != null ? eff.total_quantity : 1);
    fieldTotalQuantity.min = String(Math.max(1, redeemedQty));
    hintTotalQuantity.textContent = redeemedQty > 0
      ? 'Redeemed at this location: ' + redeemedQty + '. Coupon Quantity must be at least ' + redeemedQty + '.'
      : 'Total number of redemptions allowed at this location.';
    fieldStartDate.value = eff.start_date || todayYmd();
    fieldEndDate.value = eff.end_date || todayYmd();
    fieldStartTime.value = toTimeInputValue(eff.start_time) || '00:00';
    fieldEndTime.value = toTimeInputValue(eff.end_time) || '23:59';

    updateGstHint();
    updateDiscountTypeUi();
    Portal.renderEditingLocationBanner('coupon-edit-loc-banner', editingCouponLoc);
    syncCouponMasterLock();
    initialCouponMasterJson = editingCouponLoc ? couponMasterSnapshot() : '';
    if (couponMasterWrap) couponMasterWrap.style.display = '';
    if (couponMasterToggle) couponMasterToggle.checked = false;

    var cpHost = document.getElementById('coupon-location-picker');
    couponLocPicker = null;
    if (cpHost) { cpHost.innerHTML = ''; cpHost.style.display = 'none'; }
    Portal.openModal('coupon-modal');
    fieldName.focus();
  }

  function openEditModal(id) {
    var coupon = coupons.filter(function (c) { return c.id === id; })[0];
    if (!coupon) return;

    var COUPON_FIELDS = [
      {
        name: 'discount_type',
        label: 'Discount Type',
        type: 'select',
        options: [
          { value: 'fixed', label: 'Fixed Amount (₹)' },
          { value: 'percentage', label: 'Percentage (%)' },
        ],
        defaultValue: 'fixed',
      },
      { name: 'discount_value', label: 'Discount Value', type: 'number', min: 0.01, step: '0.01' },
      { name: 'min_purchase_amount', label: 'Min Purchase (₹)', type: 'number', min: 0, step: '0.01', defaultValue: 0 },
      { name: 'min_quantity', label: 'Min Quantity', type: 'number', min: 1, step: 1, defaultValue: 1 },
      { name: 'total_quantity', label: 'Total Coupon Quantity', type: 'number', min: 1, step: 1, defaultValue: 100 },
      { name: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'], defaultValue: 'Active' },
      { name: 'start_date', label: 'Start Date', type: 'date' },
      { name: 'end_date', label: 'End Date', type: 'date' },
      { name: 'start_time', label: 'Start Time', type: 'time' },
      { name: 'end_time', label: 'End Time', type: 'time' },
    ];

    Portal.LocationEditSelector.open({
      entityTitle: 'Edit Coupon — ' + (coupon.coupon_name || coupon.coupon_code || ''),
      record: coupon,
      fields: COUPON_FIELDS,
      getBaseValues: function (rec, srcLocId) {
        var eff = Portal.getEffectiveValuesForLocation(rec, srcLocId);
        return {
          discount_type: eff.discount_type || 'fixed',
          discount_value: eff.discount_value != null ? eff.discount_value : '',
          min_purchase_amount: eff.min_purchase_amount != null ? eff.min_purchase_amount : 0,
          min_quantity: eff.min_quantity != null ? eff.min_quantity : 1,
          total_quantity: eff.total_quantity != null ? eff.total_quantity : 100,
          status: eff.status === 'Inactive' ? 'Inactive' : 'Active',
          start_date: eff.start_date || todayYmd(),
          end_date: eff.end_date || todayYmd(),
          start_time: toTimeInputValue(eff.start_time) || '00:00',
          end_time: toTimeInputValue(eff.end_time) || '23:59',
        };
      },
      getLocationSummary: function (loc, ov) {
        var eff = ov || coupon;
        var dv = eff.discount_type === 'percentage' ? (eff.discount_value + '%') : ('₹' + eff.discount_value);
        return dv + ' • Qty: ' + (eff.redeemed_quantity || 0) + '/' + (eff.total_quantity || 0) + ' • ' + (eff.status || 'Active');
      },
      validateCustomValues: function (vals, loc) {
        var val = Number(vals.discount_value);
        if (!isFinite(val) || val <= 0) return loc.name + ': Discount Value must be greater than 0.';
        if (vals.discount_type === 'percentage' && val > 100) return loc.name + ': Percentage cannot exceed 100%.';
        if (!Number.isInteger(Number(vals.total_quantity)) || Number(vals.total_quantity) < 1) {
          return loc.name + ': Coupon Quantity must be at least 1.';
        }
        if (vals.end_date < vals.start_date) return loc.name + ': End Date cannot be earlier than Start Date.';
        var st = parseTimeSeconds(vals.start_time);
        var et = parseTimeSeconds(vals.end_time);
        if (!st || !et || et.seconds <= st.seconds) return loc.name + ': End Time must be later than Start Time.';
        return null;
      },
      onSelectLocation: function (loc) {
        openCouponFormForLocation(coupon, loc);
      },
      onAssignLocations: function (assignments, sourceLocId) {
        var normalizedAssignments = assignments.map(function (a) {
          if (a.mode === 'custom' && a.values) {
            var stP = parseTimeSeconds(a.values.start_time);
            var etP = parseTimeSeconds(a.values.end_time);
            return {
              location_id: a.location_id,
              mode: 'custom',
              values: Object.assign({}, a.values, {
                start_time: stP ? stP.hms : a.values.start_time,
                end_time: etP ? etP.hms : a.values.end_time,
              }),
            };
          }
          return a;
        });
        return Api.put('/api/coupons/' + coupon.id, {
          edit_scope: 'assign_locations',
          source_location_id: sourceLocId,
          new_location_assignments: normalizedAssignments,
        }).then(function () {
          toast('Coupon assigned to selected location(s).');
          return loadCoupons();
        });
      },
    });
  }

  function closeModal() {
    Portal.closeModal('coupon-modal');
    editingCoupon = null;
    editingCouponLoc = null;
  }

  // ── Submit Create / Edit ───────────────────────────────

  function handleSave(event) {
    event.preventDefault();
    clearModalError();

    var couponName = fieldName.value.trim();
    var couponCode = fieldCode.value.trim().toUpperCase();
    fieldCode.value = couponCode;
    var masterChanged = Boolean(editingCouponLoc && (couponMasterSnapshot() !== initialCouponMasterJson));
    var isMasterAllowed = !editingCouponLoc || masterChanged || Boolean(couponMasterToggle && couponMasterToggle.checked);

    if (isMasterAllowed && !couponName) return showModalError('Coupon Name is required.');
    if (isMasterAllowed && !couponCode) return showModalError('Coupon Code is required.');
    if (isMasterAllowed && !/^[A-Z0-9_-]{2,64}$/.test(couponCode)) {
      return showModalError('Coupon Code must be 2–64 characters using only letters, numbers, "-" or "_".');
    }

    var couponType = fieldCouponType.value;
    var statusVal = fieldStatus.value;
    var discountType = fieldDiscountType.value;

    var discountValRaw = fieldDiscountValue.value.trim();
    var discountValue = discountValRaw === '' ? NaN : Number(discountValRaw);
    if (!isFinite(discountValue) || discountValue <= 0) {
      return showModalError('Discount Value must be greater than 0.');
    }
    if (discountType === 'percentage' && discountValue > 100) {
      return showModalError('Percentage discount value cannot exceed 100%.');
    }

    var minPurchaseRaw = fieldMinPurchase.value.trim();
    var minPurchase = minPurchaseRaw === '' ? 0 : Number(minPurchaseRaw);
    if (!isFinite(minPurchase) || minPurchase < 0) {
      return showModalError('Minimum Purchase Amount must be 0 or greater.');
    }

    var minQuantityRaw = fieldMinQuantity.value.trim();
    var minQuantity = minQuantityRaw === '' ? 1 : Number(minQuantityRaw);
    if (!Number.isInteger(minQuantity) || minQuantity < 1) {
      return showModalError('Minimum Quantity must be a whole number of at least 1.');
    }

    var totalQuantity = Number(fieldTotalQuantity.value);
    if (!Number.isInteger(totalQuantity) || totalQuantity < 1) {
      return showModalError('Coupon Quantity must be a whole number of at least 1.');
    }
    if (editingCoupon) {
      var effCompare = editingCouponLoc
        ? Portal.getEffectiveValuesForLocation(editingCoupon, editingCouponLoc.id)
        : editingCoupon;
      var alreadyRedeemed = parseInt(effCompare.redeemed_quantity, 10) || 0;
      if (totalQuantity < alreadyRedeemed) {
        return showModalError(
          'Coupon Quantity (' + totalQuantity + ') cannot be less than already redeemed quantity (' + alreadyRedeemed + ').'
        );
      }
    }

    var startDate = fieldStartDate.value;
    var endDate = fieldEndDate.value;
    if (!startDate) return showModalError('Start Date is required.');
    if (!endDate) return showModalError('End Date is required.');
    if (endDate < startDate) {
      return showModalError('End Date cannot be earlier than Start Date.');
    }

    var startTimeParsed = parseTimeSeconds(fieldStartTime.value);
    var endTimeParsed = parseTimeSeconds(fieldEndTime.value);
    if (!startTimeParsed) return showModalError('Valid Start Time is required.');
    if (!endTimeParsed) return showModalError('Valid End Time is required.');
    if (endTimeParsed.seconds <= startTimeParsed.seconds) {
      return showModalError('End Time must be later than Start Time.');
    }

    var locErr = (!editingCouponLoc && couponLocPicker) ? couponLocPicker.validate() : null;
    if (locErr) return showModalError(locErr);

    var isEdit = Boolean(editingCoupon);
    var payload;
    var reqOpts;
    if (isEdit && editingCouponLoc) {
      payload = {
        edit_scope: 'location',
        location_id: editingCouponLoc.id,
        discount_type: discountType,
        discount_value: Math.round((discountValue + Number.EPSILON) * 100) / 100,
        min_purchase_amount: Math.round((minPurchase + Number.EPSILON) * 100) / 100,
        min_quantity: minQuantity,
        total_quantity: totalQuantity,
        start_date: startDate,
        end_date: endDate,
        start_time: startTimeParsed.hms,
        end_time: endTimeParsed.hms,
        status: statusVal,
      };
      if (isMasterAllowed) {
        payload.update_master = true;
        payload.coupon_name = couponName;
        payload.coupon_code = couponCode;
        payload.coupon_type = couponType;
      }
      reqOpts = { locationId: editingCouponLoc.id };
    } else {
      payload = {
        coupon_name: couponName,
        coupon_code: couponCode,
        coupon_type: couponType,
        discount_type: discountType,
        discount_value: Math.round((discountValue + Number.EPSILON) * 100) / 100,
        min_purchase_amount: Math.round((minPurchase + Number.EPSILON) * 100) / 100,
        min_quantity: minQuantity,
        total_quantity: totalQuantity,
        start_date: startDate,
        end_date: endDate,
        start_time: startTimeParsed.hms,
        end_time: endTimeParsed.hms,
        status: statusVal,
        location_ids: couponLocPicker ? couponLocPicker.getSelectedIds() : undefined,
      };
    }

    btnSaveCoupon.disabled = true;
    btnSaveCoupon.textContent = 'Saving…';

    var call = isEdit
      ? Api.put('/api/coupons/' + editingCoupon.id, payload, reqOpts)
      : Api.post('/api/coupons', payload);

    call
      .then(function (resPayload) {
        closeModal();
        toast(resPayload.message || (isEdit ? 'Coupon updated.' : 'Coupon created.'));
        return loadCoupons();
      })
      .catch(function (error) {
        showModalError(error.message || 'Failed to save coupon.');
      })
      .finally(function () {
        btnSaveCoupon.disabled = false;
        btnSaveCoupon.textContent = editingCoupon ? 'Save Changes' : 'Create Coupon';
      });
  }

  // ── Row Actions ────────────────────────────────────────

  function toggleCouponStatus(coupon, checkboxEl) {
    var nextStatus = checkboxEl.checked ? 'Active' : 'Inactive';
    checkboxEl.disabled = true;

    Api.patch('/api/coupons/' + coupon.id + '/status', { status: nextStatus })
      .then(function (payload) {
        coupon.status = payload.coupon ? payload.coupon.status : nextStatus;
        toast(payload.message || ('Coupon marked ' + coupon.status + '.'));
        updateStats();
        renderTable();
      })
      .catch(function (error) {
        checkboxEl.checked = coupon.status === 'Active';
        toast(error.message || 'Failed to update coupon status.', 'error');
      })
      .finally(function () {
        checkboxEl.disabled = false;
      });
  }

  function deleteCoupon(coupon) {
    Portal.confirmAction({
      title: 'Delete coupon?',
      message: 'Remove "' + coupon.coupon_name + '" (' + coupon.coupon_code + ')? Past completed sales keep their saved coupon details snapshot.',
      confirmLabel: 'Delete',
      danger: true,
    }).then(function (confirmed) {
      if (!confirmed) return;
      Api.del('/api/coupons/' + coupon.id)
        .then(function (payload) {
          toast(payload.message || 'Coupon deleted.');
          return loadCoupons();
        })
        .catch(function (error) {
          toast(error.message || 'Failed to delete coupon.', 'error');
        });
    });
  }

  // ── Event Wiring ───────────────────────────────────────

  btnAddCoupon.addEventListener('click', openCreateModal);
  btnCloseModal.addEventListener('click', closeModal);
  btnCancelModal.addEventListener('click', closeModal);
  Portal.bindModalDismiss('coupon-modal', closeModal);

  couponForm.addEventListener('submit', handleSave);
  fieldName.addEventListener('input', syncCouponMasterAutoCheck);
  fieldCouponType.addEventListener('change', function () {
    updateGstHint();
    syncCouponMasterAutoCheck();
  });
  fieldDiscountType.addEventListener('change', updateDiscountTypeUi);

  fieldCode.addEventListener('input', function () {
    var start = fieldCode.selectionStart;
    var end = fieldCode.selectionEnd;
    var upper = fieldCode.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (fieldCode.value !== upper) {
      fieldCode.value = upper;
      try { fieldCode.setSelectionRange(start, end); } catch (_) { }
    }
    syncCouponMasterAutoCheck();
  });

  btnGenerateCode.addEventListener('click', function () {
    fieldCode.value = generateRandomCode();
    syncCouponMasterAutoCheck();
    fieldCode.focus();
  });

  filterTypeEl.addEventListener('change', function () {
    filterState.coupon_type = filterTypeEl.value;
    renderTable();
  });

  filterStatusEl.addEventListener('change', function () {
    filterState.status = filterStatusEl.value;
    renderTable();
  });

  searchInputEl.addEventListener('input', function () {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(function () {
      filterState.search = searchInputEl.value;
      renderTable();
    }, 150);
  });

  tableHost.addEventListener('change', function (event) {
    if (event.target.getAttribute('data-act') === 'toggle') {
      var id = parseInt(event.target.getAttribute('data-id'), 10);
      var coupon = coupons.filter(function (c) { return c.id === id; })[0];
      if (coupon) toggleCouponStatus(coupon, event.target);
    }
  });

  tableHost.addEventListener('click', function (event) {
    var act = event.target.getAttribute('data-act');
    if (!act || act === 'toggle') return;
    var id = parseInt(event.target.getAttribute('data-id'), 10);
    var coupon = coupons.filter(function (c) { return c.id === id; })[0];
    if (!coupon) return;

    if (act === 'edit') openEditModal(id);
    if (act === 'delete') deleteCoupon(coupon);
  });

  loadCoupons();

  window.addEventListener('portal:location-change', function () {
    loadCoupons();
  });
})();

