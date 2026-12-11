/**
 * Business Sales Commission Configuration page for the Backend Admin Portal.
 * Talks to GET/PUT /api/sales-commission/config.
 */
(function () {
  'use strict';

  var Api = Portal.Api;
  var toast = Portal.toast;

  var currentUser = Portal.initPage('sales-commission');
  if (!currentUser) return;

  var loadingEl = document.getElementById('loading-state');
  var formEl = document.getElementById('commission-config-form');
  var alertEl = document.getElementById('config-alert');
  var masterToggle = document.getElementById('sc-master-enabled');
  var masterLabel = document.getElementById('sc-master-label');
  var masterHint = document.getElementById('sc-master-hint');
  var ruleSection = document.getElementById('sc-rule-section');
  var typeSelect = document.getElementById('sc-type');
  var thresholdWrap = document.getElementById('sc-threshold-wrap');
  var fixedWrap = document.getElementById('sc-fixed-wrap');
  var pctWrap = document.getElementById('sc-pct-wrap');
  var minAmtInput = document.getElementById('sc-min-amt');
  var fixedInput = document.getElementById('sc-fixed-amt');
  var pctInput = document.getElementById('sc-pct');
  var statusSelect = document.getElementById('sc-status');
  var saveBtn = document.getElementById('save-config-btn');
  var isModuleEnabled = true;

  function showError(msg) {
    alertEl.textContent = msg;
    alertEl.classList.add('show');
  }

  function clearError() {
    alertEl.textContent = '';
    alertEl.classList.remove('show');
  }

  function syncFieldVisibility() {
    var enabled = isModuleEnabled && Boolean(masterToggle.checked);
    masterToggle.disabled = !isModuleEnabled;
    if (!isModuleEnabled) masterToggle.checked = false;
    masterLabel.textContent = enabled ? 'Enabled (ON)' : 'Disabled (OFF)';
    masterHint.textContent = !isModuleEnabled
      ? 'Sales Commission Module is turned OFF in Super Admin / Business Details. Enable the Sales Commission module first to activate commission.'
      : enabled
        ? 'ON — POS syncs this flag at startup and evaluates Group, User, and Business rules on completed orders.'
        : 'OFF — POS skips all sales commission queries on completed orders.';
    if (saveBtn) saveBtn.disabled = !isModuleEnabled;
    ruleSection.style.display = enabled ? 'block' : 'none';

    var t = typeSelect.value || 'None';
    if (t === 'None') {
      thresholdWrap.style.display = 'none';
      fixedWrap.style.display = 'none';
      pctWrap.style.display = 'none';
      return;
    }
    thresholdWrap.style.display = 'block';
    fixedWrap.style.display = t === 'Fixed' ? 'block' : 'none';
    pctWrap.style.display = t === 'Percentage' ? 'block' : 'none';
  }

  function loadConfig() {
    loadingEl.style.display = 'block';
    formEl.style.display = 'none';
    clearError();

    Api.get('/api/sales-commission/config')
      .then(function (res) {
        var c = (res && res.config) || {};
        isModuleEnabled = c.module_enabled !== false;
        masterToggle.checked = isModuleEnabled && Boolean(c.is_commission_enabled || c.sales_commission_enabled);
        typeSelect.value = c.commission_type || 'None';
        minAmtInput.value = String(c.minimum_order_amount != null ? c.minimum_order_amount : 0);
        fixedInput.value = String(c.fixed_commission_amount != null ? c.fixed_commission_amount : 0);
        pctInput.value = String(c.commission_percentage != null ? c.commission_percentage : 0);
        statusSelect.value = c.status || 'Active';
        syncFieldVisibility();
        loadingEl.style.display = 'none';
        formEl.style.display = 'block';
      })
      .catch(function (err) {
        loadingEl.textContent = err.message || 'Failed to load Business Sales Commission Configuration.';
        toast(err.message || 'Failed to load Business Sales Commission Configuration.', 'error');
      });
  }

  masterToggle.addEventListener('change', syncFieldVisibility);
  typeSelect.addEventListener('change', syncFieldVisibility);

  formEl.addEventListener('submit', function (e) {
    e.preventDefault();
    clearError();

    if (!masterToggle.checked) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      var offLocId = Portal.Location.resolveForWrite();
      Api.put('/api/sales-commission/config', {
        location_id: offLocId,
        is_commission_enabled: false,
      }, offLocId ? { locationId: offLocId } : undefined)
        .then(function () {
          toast('Sales commission turned OFF.');
          return loadConfig();
        })
        .catch(function (err) {
          showError(err.message || 'Failed to save commission settings.');
          toast(err.message || 'Failed to save commission settings.', 'error');
        })
        .finally(function () {
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save Configuration';
        });
      return;
    }

    var commissionType = typeSelect.value || 'None';
    var minVal = parseFloat(minAmtInput.value || '0');
    var fixedVal = parseFloat(fixedInput.value || '0');
    var pctVal = parseFloat(pctInput.value || '0');

    if (!isFinite(minVal) || minVal < 0) {
      return showError('Minimum Order Amount must be 0 or greater.');
    }
    if (commissionType === 'Fixed' && (!isFinite(fixedVal) || fixedVal < 0)) {
      return showError('Fixed Commission Amount must be 0 or greater.');
    }
    if (commissionType === 'Percentage' && (!isFinite(pctVal) || pctVal < 0 || pctVal > 100)) {
      return showError('Commission Percentage must be between 0 and 100.');
    }

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    var onLocId = Portal.Location.resolveForWrite();
    Api.put('/api/sales-commission/config', {
      location_id: onLocId,
      is_commission_enabled: true,
      commission_type: commissionType,
      minimum_order_amount: minVal,
      fixed_commission_amount: commissionType === 'Fixed' ? fixedVal : 0,
      commission_percentage: commissionType === 'Percentage' ? pctVal : 0,
      status: statusSelect.value || 'Active',
    }, onLocId ? { locationId: onLocId } : undefined)
      .then(function () {
        toast('Business Sales Commission Configuration saved.');
        return loadConfig();
      })
      .catch(function (err) {
        showError(err.message || 'Failed to save commission settings.');
        toast(err.message || 'Failed to save commission settings.', 'error');
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Configuration';
      });
  });

  window.addEventListener('portal:location-change', loadConfig);
  Portal.Location.ready().then(loadConfig);
})();
