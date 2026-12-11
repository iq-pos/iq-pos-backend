/**
 * Customer Settings Management (Backend Business Settings Portal).
 */
(function () {
  'use strict';

  var Api = Portal.Api;
  var toast = Portal.toast;

  var user = Portal.initPage('customer-settings');
  if (!user) return;

  var urlParams = new URLSearchParams(window.location.search);
  var businessId = urlParams.get('business_id') || urlParams.get('businessId') || user.business_id || '';
  var bizQuery = businessId ? '?business_id=' + encodeURIComponent(businessId) : '';

  var phoneOnlyEl = document.getElementById('cs-toggle-phone-only');
  var passwordEl = document.getElementById('cs-toggle-password');
  var deliveryEl = document.getElementById('cs-toggle-delivery');
  var creditsEl = document.getElementById('cs-toggle-credits');
  var pointsEl = document.getElementById('cs-toggle-points');
  var authBadgeEl = document.getElementById('customer-auth-badge');
  var saveBtnEl = document.getElementById('btn-save-customer-settings');
  var feedbackEl = document.getElementById('cs-setting-feedback');

  function parseBool(raw, fallback) {
    if (raw === undefined || raw === null || raw === '') return Boolean(fallback);
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'number') return raw !== 0;
    var s = String(raw).trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
    return Boolean(fallback);
  }

  function updateAuthBadge(isPasswordRequired) {
    if (!authBadgeEl) return;
    if (isPasswordRequired) {
      authBadgeEl.className = 'badge badge-primary';
      authBadgeEl.textContent = 'Password Required';
    } else {
      authBadgeEl.className = 'badge badge-sub';
      authBadgeEl.textContent = 'Phone Only';
    }
  }

  function showFeedback(msg, isError) {
    if (!feedbackEl) return;
    feedbackEl.className = 'setting-alert ' + (isError ? 'error' : 'success');
    feedbackEl.textContent = msg;
    feedbackEl.style.display = 'block';
    setTimeout(function () {
      feedbackEl.style.display = 'none';
    }, 4000);
  }

  function applyLoadedSettings(res) {
    var s = (res && res.settings) || {};
    var regPass = s.register_with_password !== undefined
      ? parseBool(s.register_with_password, false)
      : parseBool(res && res.register_with_password, false);
    var deliveryEnabled = s.enable_delivery_module !== undefined
      ? parseBool(s.enable_delivery_module, false)
      : parseBool(res && res.enable_delivery_module, false);
    var creditsEnabled = s.customer_credits_enabled !== undefined
      ? parseBool(s.customer_credits_enabled, true)
      : parseBool(res && res.customer_credits_enabled, true);
    var pointsEnabled = s.customer_points_enabled !== undefined
      ? parseBool(s.customer_points_enabled, true)
      : parseBool(res && res.customer_points_enabled, true);

    if (phoneOnlyEl) phoneOnlyEl.checked = !regPass;
    if (passwordEl) passwordEl.checked = regPass;
    if (deliveryEl) deliveryEl.checked = deliveryEnabled;
    if (creditsEl) creditsEl.checked = creditsEnabled;
    if (pointsEl) pointsEl.checked = pointsEnabled;
    updateAuthBadge(regPass);
  }

  function loadSettings() {
    Api.get('/api/settings' + bizQuery)
      .then(function (res) {
        applyLoadedSettings(res);
      })
      .catch(function (err) {
        showFeedback((err && err.message) || 'Failed to load customer settings.', true);
      });
  }

  function saveSettings() {
    if (saveBtnEl) saveBtnEl.disabled = true;
    var regPass = passwordEl ? passwordEl.checked : false;
    var phoneOnly = !regPass;
    var deliveryEnabled = deliveryEl ? deliveryEl.checked : false;
    var creditsEnabled = creditsEl ? creditsEl.checked : true;
    var pointsEnabled = pointsEl ? pointsEl.checked : true;

    Api.post('/api/settings' + bizQuery, {
      business_id: businessId,
      settings: {
        register_with_password: regPass ? 'true' : 'false',
        phone_only: phoneOnly ? 'true' : 'false',
        enable_delivery_module: deliveryEnabled ? 'true' : 'false',
        customer_credits_enabled: creditsEnabled ? 'true' : 'false',
        customer_points_enabled: pointsEnabled ? 'true' : 'false',
      },
    })
      .then(function () {
        if (saveBtnEl) saveBtnEl.disabled = false;
        updateAuthBadge(regPass);
        showFeedback('Customer settings saved successfully.', false);
        if (typeof toast === 'function') {
          toast('Customer settings saved successfully.', 'success');
        }
      })
      .catch(function (err) {
        if (saveBtnEl) saveBtnEl.disabled = false;
        var msg = (err && err.message) || 'Failed to save customer settings.';
        showFeedback(msg, true);
        if (typeof toast === 'function') {
          toast(msg, 'error');
        }
      });
  }

  if (phoneOnlyEl) {
    phoneOnlyEl.addEventListener('change', function () {
      var isPhoneOnly = phoneOnlyEl.checked;
      if (passwordEl) passwordEl.checked = !isPhoneOnly;
      updateAuthBadge(!isPhoneOnly);
      saveSettings();
    });
  }

  if (passwordEl) {
    passwordEl.addEventListener('change', function () {
      var isPassReq = passwordEl.checked;
      if (phoneOnlyEl) phoneOnlyEl.checked = !isPassReq;
      updateAuthBadge(isPassReq);
      saveSettings();
    });
  }

  [deliveryEl, creditsEl, pointsEl].forEach(function (el) {
    if (el) {
      el.addEventListener('change', function () {
        saveSettings();
      });
    }
  });

  if (saveBtnEl) {
    saveBtnEl.addEventListener('click', saveSettings);
  }

  loadSettings();

  window.addEventListener('portal:location-change', function () {
    loadSettings();
  });
})();
