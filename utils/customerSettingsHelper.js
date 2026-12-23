/**
 * Shared customer & Smart Ordering settings normalization and lookup helpers.
 *
 * Centralizes boolean parsing, defaults, and per-business lookup with global
 * fallback across settingsController, customerController, and Socket.IO.
 */

const REGISTER_WITH_PASSWORD_KEY = 'register_with_password';
const PHONE_ONLY_KEY = 'phone_only';
const ENABLE_DELIVERY_MODULE_KEY = 'enable_delivery_module';
const SMART_ORDERING_BASE_URL_KEY = 'smart_ordering_base_url';
const CUSTOMER_CREDITS_ENABLED_KEY = 'customer_credits_enabled';
const CUSTOMER_POINTS_ENABLED_KEY = 'customer_points_enabled';
const GUEST_LOGIN_ENABLED_KEY = 'smart_order_guest_login_enabled';

const BUSINESS_SCOPED_SETTING_KEYS = new Set([GUEST_LOGIN_ENABLED_KEY]);

const DEFAULT_SMART_ORDERING_BASE_URL = 'https://smart-ordering.iqpos.in';

const LEGACY_SMART_ORDERING_HOSTS = new Set([
  'iq-smart-order.vercel.app',
  'iq-smart-ordering.vercel.app',
  'admin.iqpos.in',
  'localhost',
  '127.0.0.1',
  '192.168.1.6',
]);

function normalizeSmartOrderingBaseUrl(rawUrl) {
  const trimmed = rawUrl !== undefined && rawUrl !== null
    ? String(rawUrl).trim().replace(/\/+$/, '')
    : '';
  if (!trimmed) return DEFAULT_SMART_ORDERING_BASE_URL;
  try {
    const parsed = new URL(trimmed);
    const host = String(parsed.hostname || '').toLowerCase();
    if (LEGACY_SMART_ORDERING_HOSTS.has(host)) {
      return DEFAULT_SMART_ORDERING_BASE_URL;
    }
    return trimmed;
  } catch {
    return DEFAULT_SMART_ORDERING_BASE_URL;
  }
}

const CUSTOMER_SETTING_DEFAULTS = Object.freeze({
  [REGISTER_WITH_PASSWORD_KEY]: false,
  [ENABLE_DELIVERY_MODULE_KEY]: false,
  [CUSTOMER_CREDITS_ENABLED_KEY]: true,
  [CUSTOMER_POINTS_ENABLED_KEY]: true,
  [GUEST_LOGIN_ENABLED_KEY]: true,
});

const CUSTOMER_SETTING_KEYS = Object.freeze([
  REGISTER_WITH_PASSWORD_KEY,
  PHONE_ONLY_KEY,
  ENABLE_DELIVERY_MODULE_KEY,
  SMART_ORDERING_BASE_URL_KEY,
  CUSTOMER_CREDITS_ENABLED_KEY,
  CUSTOMER_POINTS_ENABLED_KEY,
  GUEST_LOGIN_ENABLED_KEY,
]);

function parseBooleanSetting(raw, defaultValue = false) {
  if (raw === undefined || raw === null || raw === '') {
    return Boolean(defaultValue);
  }
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on' || s === 'enabled') {
    return true;
  }
  if (s === 'false' || s === '0' || s === 'no' || s === 'off' || s === 'disabled') {
    return false;
  }
  return Boolean(defaultValue);
}

function formatBooleanSetting(value, defaultValue = false) {
  return parseBooleanSetting(value, defaultValue) ? 'true' : 'false';
}

function isCustomerBooleanSettingKey(key) {
  return (
    key === REGISTER_WITH_PASSWORD_KEY ||
    key === PHONE_ONLY_KEY ||
    key === ENABLE_DELIVERY_MODULE_KEY ||
    key === CUSTOMER_CREDITS_ENABLED_KEY ||
    key === CUSTOMER_POINTS_ENABLED_KEY ||
    key === GUEST_LOGIN_ENABLED_KEY
  );
}

function normalizeCustomerSettings(rawSettings = {}) {
  let registerWithPassword;
  if (rawSettings[REGISTER_WITH_PASSWORD_KEY] !== undefined && rawSettings[REGISTER_WITH_PASSWORD_KEY] !== null && rawSettings[REGISTER_WITH_PASSWORD_KEY] !== '') {
    registerWithPassword = parseBooleanSetting(rawSettings[REGISTER_WITH_PASSWORD_KEY], false);
  } else if (rawSettings[PHONE_ONLY_KEY] !== undefined && rawSettings[PHONE_ONLY_KEY] !== null && rawSettings[PHONE_ONLY_KEY] !== '') {
    registerWithPassword = !parseBooleanSetting(rawSettings[PHONE_ONLY_KEY], true);
  } else {
    registerWithPassword = false;
  }

  const enableDeliveryModule = parseBooleanSetting(rawSettings[ENABLE_DELIVERY_MODULE_KEY], false);
  const customerCreditsEnabled = parseBooleanSetting(rawSettings[CUSTOMER_CREDITS_ENABLED_KEY], true);
  const customerPointsEnabled = parseBooleanSetting(rawSettings[CUSTOMER_POINTS_ENABLED_KEY], true);
  const guestLoginEnabled = parseBooleanSetting(rawSettings[GUEST_LOGIN_ENABLED_KEY], true);
  const rawBaseUrl = rawSettings[SMART_ORDERING_BASE_URL_KEY];
  const smartOrderingBaseUrl = normalizeSmartOrderingBaseUrl(rawBaseUrl);

  return {
    register_with_password: registerWithPassword,
    phone_only: !registerWithPassword,
    enable_delivery_module: enableDeliveryModule,
    smart_ordering_base_url: smartOrderingBaseUrl,
    customer_credits_enabled: customerCreditsEnabled,
    customer_points_enabled: customerPointsEnabled,
    guest_login_enabled: guestLoginEnabled,
  };
}

function applyCustomerSettingsDefaults(settingsObj = {}) {
  const normalized = normalizeCustomerSettings(settingsObj);
  settingsObj[REGISTER_WITH_PASSWORD_KEY] = normalized.register_with_password ? 'true' : 'false';
  settingsObj[PHONE_ONLY_KEY] = normalized.phone_only ? 'true' : 'false';
  settingsObj[ENABLE_DELIVERY_MODULE_KEY] = normalized.enable_delivery_module ? 'true' : 'false';
  settingsObj[CUSTOMER_CREDITS_ENABLED_KEY] = normalized.customer_credits_enabled ? 'true' : 'false';
  settingsObj[CUSTOMER_POINTS_ENABLED_KEY] = normalized.customer_points_enabled ? 'true' : 'false';
  settingsObj[GUEST_LOGIN_ENABLED_KEY] = normalized.guest_login_enabled ? 'true' : 'false';
  if (!settingsObj[SMART_ORDERING_BASE_URL_KEY] || !String(settingsObj[SMART_ORDERING_BASE_URL_KEY]).trim()) {
    settingsObj[SMART_ORDERING_BASE_URL_KEY] = normalized.smart_ordering_base_url;
  }
  return normalized;
}

const { getDefaultLocationForBusiness } = require('./locationValidator');

async function getSettingValue(db, key, defaultValue = '', businessId = null, locationId = null) {
  try {
    const biz = businessId ? String(businessId).trim() : '';
    if (biz && BUSINESS_SCOPED_SETTING_KEYS.has(key)) {
      const [bizRows] = await db.execute(
        'SELECT setting_value FROM settings WHERE business_id = ? AND setting_key = ? ORDER BY (location_id = 0) DESC, id DESC LIMIT 1',
        [biz, key]
      );
      if (bizRows.length > 0 && bizRows[0].setting_value !== undefined && bizRows[0].setting_value !== null) {
        return bizRows[0].setting_value;
      }
      return defaultValue;
    }
    let locId = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
      ? Number(locationId)
      : null;
    if (biz && !locId) {
      const defLoc = await getDefaultLocationForBusiness(biz, db);
      locId = defLoc ? Number(defLoc.id) : null;
    }
    if (biz && locId) {
      const [locRows] = await db.execute(
        'SELECT setting_value FROM settings WHERE business_id = ? AND location_id = ? AND setting_key = ? LIMIT 1',
        [biz, locId, key]
      );
      if (locRows.length > 0 && locRows[0].setting_value !== undefined && locRows[0].setting_value !== null) {
        return locRows[0].setting_value;
      }
    }
    if (biz) {
      const [bizRows] = await db.execute(
        'SELECT setting_value FROM settings WHERE business_id = ? AND setting_key = ? LIMIT 1',
        [biz, key]
      );
      if (bizRows.length > 0 && bizRows[0].setting_value !== undefined && bizRows[0].setting_value !== null) {
        return bizRows[0].setting_value;
      }
    }
    const [rows] = await db.execute(
      'SELECT setting_value FROM settings WHERE setting_key = ? LIMIT 1',
      [key]
    );
    if (rows.length > 0 && rows[0].setting_value !== undefined && rows[0].setting_value !== null) {
      return rows[0].setting_value;
    }
    return defaultValue;
  } catch (_) {
    return defaultValue;
  }
}

async function getBusinessCustomerSettings(db, businessId = null, locationId = null) {
  const raw = {};
  for (const key of CUSTOMER_SETTING_KEYS) {
    const fallback = key === SMART_ORDERING_BASE_URL_KEY
      ? DEFAULT_SMART_ORDERING_BASE_URL
      : (
        key === CUSTOMER_CREDITS_ENABLED_KEY ||
        key === CUSTOMER_POINTS_ENABLED_KEY ||
        key === GUEST_LOGIN_ENABLED_KEY
          ? 'true'
          : 'false'
      );
    raw[key] = await getSettingValue(db, key, fallback, businessId, locationId);
  }
  return normalizeCustomerSettings(raw);
}

module.exports = {
  DEFAULT_SMART_ORDERING_BASE_URL,
  normalizeSmartOrderingBaseUrl,
  REGISTER_WITH_PASSWORD_KEY,
  PHONE_ONLY_KEY,
  ENABLE_DELIVERY_MODULE_KEY,
  SMART_ORDERING_BASE_URL_KEY,
  CUSTOMER_CREDITS_ENABLED_KEY,
  CUSTOMER_POINTS_ENABLED_KEY,
  GUEST_LOGIN_ENABLED_KEY,
  CUSTOMER_SETTING_DEFAULTS,
  parseBooleanSetting,
  formatBooleanSetting,
  isCustomerBooleanSettingKey,
  normalizeCustomerSettings,
  applyCustomerSettingsDefaults,
  getSettingValue,
  getBusinessCustomerSettings,
};
