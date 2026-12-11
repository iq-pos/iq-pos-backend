const db = require('../config/db');
const { getDefaultLocationForBusiness } = require('./locationValidator');

const QR_ORDER_TYPE_KEY = 'qr_order_type';
const QR_ORDER_TYPE_DYNAMIC = 0;
const QR_ORDER_TYPE_STATIC = 1;

/**
 * Normalizes any raw order_type input into 0 (Dynamic QR) or 1 (Static QR).
 * Defaults to 0 (Dynamic QR).
 */
function normalizeQrOrderType(raw) {
  if (raw === undefined || raw === null || raw === '') return QR_ORDER_TYPE_DYNAMIC;
  if (raw === true || raw === 1 || raw === '1') return QR_ORDER_TYPE_STATIC;
  const s = String(raw).trim().toLowerCase();
  if (s === '1' || s === 'static' || s === 'static_qr' || s === 'true') {
    return QR_ORDER_TYPE_STATIC;
  }
  return QR_ORDER_TYPE_DYNAMIC;
}

/**
 * Resolves the QR Order Type (0 = Dynamic QR, 1 = Static QR) for a business from `settings`.
 * Defaults to 0 (Dynamic QR) when no business-specific record exists.
 */
async function getBusinessQrOrderType(businessId, locationId = null) {
  if (!businessId || !String(businessId).trim()) {
    return QR_ORDER_TYPE_DYNAMIC;
  }
  const biz = String(businessId).trim();
  let locId = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
    ? Number(locationId)
    : null;
  if (!locId) {
    const defLoc = await getDefaultLocationForBusiness(biz, db);
    locId = defLoc ? Number(defLoc.id) : null;
  }
  const sql = locId
    ? `SELECT order_type, setting_value
         FROM settings
        WHERE business_id = ? AND location_id = ? AND setting_key = ?
        LIMIT 1`
    : `SELECT order_type, setting_value
         FROM settings
        WHERE business_id = ? AND setting_key = ?
        LIMIT 1`;
  const params = locId ? [biz, locId, QR_ORDER_TYPE_KEY] : [biz, QR_ORDER_TYPE_KEY];
  const [rows] = await db.execute(sql, params);
  if (rows.length > 0) {
    const colVal = rows[0].order_type;
    const strVal = rows[0].setting_value;
    if (colVal !== undefined && colVal !== null) {
      return normalizeQrOrderType(colVal);
    }
    return normalizeQrOrderType(strVal);
  }
  return QR_ORDER_TYPE_DYNAMIC;
}

/**
 * Inserts or updates the QR Order Type row in `settings` for a specific (business_id, location_id).
 * Prevents duplicate records via the (business_id, location_id, setting_key) unique key.
 */
async function saveBusinessQrOrderType(businessId, rawOrderType, locationId = null) {
  const biz = String(businessId).trim();
  let locId = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
    ? Number(locationId)
    : null;
  if (!locId) {
    const defLoc = await getDefaultLocationForBusiness(biz, db);
    locId = defLoc ? Number(defLoc.id) : null;
  }
  if (!locId) {
    throw new Error('location_id is required to save QR order type.');
  }
  const orderType = normalizeQrOrderType(rawOrderType);
  await db.execute(
    `INSERT INTO settings (business_id, location_id, setting_key, setting_value, order_type)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       setting_value = VALUES(setting_value),
       order_type = VALUES(order_type)`,
    [biz, locId, QR_ORDER_TYPE_KEY, String(orderType), orderType]
  );
  return orderType;
}

module.exports = {
  QR_ORDER_TYPE_KEY,
  QR_ORDER_TYPE_DYNAMIC,
  QR_ORDER_TYPE_STATIC,
  normalizeQrOrderType,
  getBusinessQrOrderType,
  saveBusinessQrOrderType,
};
