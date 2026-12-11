/**
 * Customer Points configuration & calculation utilities.
 *
 * Manages the three exact columns on `settings` (`points_value`,
 * `points_min_order_amount`, `points_redeem_amount`) kept synchronized with
 * their matching key-value rows per business_id, plus deterministic earning
 * and redemption math shared across settings, orders, and receipts.
 */

const POINTS_VALUE_KEY = 'points_value';
const POINTS_MIN_ORDER_AMOUNT_KEY = 'points_min_order_amount';
const POINTS_REDEEM_AMOUNT_KEY = 'points_redeem_amount';

const DEFAULT_POINTS_VALUE = 100;
const DEFAULT_POINTS_MIN_ORDER_AMOUNT = 10;
const DEFAULT_POINTS_REDEEM_AMOUNT = 1;
const POINTS_CONVERSION_BASE = 100;

const POINTS_PAYMENT_NAME = 'Points';
const POINTS_PAYMENT_CODE = 'points';

function round2(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const rounded = Math.round((num + Number.EPSILON) * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function floor2(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const floored = Math.floor((num + 1e-9) * 100) / 100;
  return floored === 0 ? 0 : floored;
}

function normalizePointsConfig(raw = {}) {
  const rawPtsVal = Number(raw.points_value);
  const points_value =
    Number.isFinite(rawPtsVal) && rawPtsVal >= 0
      ? Math.round(rawPtsVal)
      : DEFAULT_POINTS_VALUE;

  const rawMinAmt = Number(raw.points_min_order_amount);
  const points_min_order_amount =
    Number.isFinite(rawMinAmt) && rawMinAmt >= 0
      ? round2(rawMinAmt)
      : DEFAULT_POINTS_MIN_ORDER_AMOUNT;

  const rawRedeemAmt = Number(raw.points_redeem_amount);
  const points_redeem_amount =
    Number.isFinite(rawRedeemAmt) && rawRedeemAmt > 0
      ? round2(rawRedeemAmt)
      : DEFAULT_POINTS_REDEEM_AMOUNT;

  return {
    points_value,
    points_min_order_amount,
    points_redeem_amount,
    points_conversion_base: POINTS_CONVERSION_BASE,
  };
}

function validatePointsConfigInput(input = {}) {
  if (input.points_value !== undefined) {
    const str = String(input.points_value).trim();
    const num = Number(str);
    if (
      str === '' ||
      !Number.isFinite(num) ||
      !Number.isInteger(num) ||
      num < 0
    ) {
      return {
        valid: false,
        message: 'Points Value must be a non-negative whole number (e.g. 100).',
      };
    }
  }

  if (input.points_min_order_amount !== undefined) {
    const str = String(input.points_min_order_amount).trim();
    const num = Number(str);
    if (str === '' || !Number.isFinite(num) || num < 0) {
      return {
        valid: false,
        message: 'Minimum Order Amount must be a non-negative number (e.g. 10).',
      };
    }
  }

  if (input.points_redeem_amount !== undefined) {
    const str = String(input.points_redeem_amount).trim();
    const num = Number(str);
    if (str === '' || !Number.isFinite(num) || num <= 0) {
      return {
        valid: false,
        message:
          'Points Redemption Amount must be greater than 0 (e.g. 1.00 for 100 Points = ₹1).',
      };
    }
  }

  return {
    valid: true,
    config: normalizePointsConfig(input),
  };
}

function isPointsPaymentMethod(method) {
  const normalized = String(method || '')
    .trim()
    .toLowerCase();
  return (
    normalized === 'points' ||
    normalized === 'point' ||
    normalized === 'customer points' ||
    normalized === 'loyalty points'
  );
}

function parseSplitArraySafe(splitPayments) {
  if (!splitPayments) return [];
  if (Array.isArray(splitPayments)) return splitPayments;
  if (typeof splitPayments === 'string') {
    const trimmed = splitPayments.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

function hasPointsPaymentUsed(paymentMethod, splitPayments) {
  if (isPointsPaymentMethod(paymentMethod)) return true;
  const lines = parseSplitArraySafe(splitPayments);
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    const m =
      line.payment_method ?? line.method ?? line.paymentMethod ?? '';
    if (!isPointsPaymentMethod(m)) continue;
    const amt = Number(line.amount) || 0;
    const pts = Number(line.points_used ?? line.points) || 0;
    if (amt > 0 || pts > 0 || lines.length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Currency value (₹) corresponding to `points` given `points_redeem_amount` per 100 points.
 */
function computePointsValueInCurrency(
  points,
  redeemAmount = DEFAULT_POINTS_REDEEM_AMOUNT
) {
  const pts = Number(points) || 0;
  const rate = Number(redeemAmount) || 0;
  if (!Number.isFinite(pts) || pts <= 0 || !Number.isFinite(rate) || rate <= 0) {
    return 0;
  }
  return round2((pts / POINTS_CONVERSION_BASE) * rate);
}

/**
 * Maximum payable ₹ guaranteed coverable by whole `availablePoints` without exceeding balance.
 */
function computeMaxRedeemableCurrency(
  availablePoints,
  redeemAmount = DEFAULT_POINTS_REDEEM_AMOUNT
) {
  const pts = Math.max(0, Math.floor(Number(availablePoints) || 0));
  const rate = Number(redeemAmount) || 0;
  if (pts <= 0 || !Number.isFinite(rate) || rate <= 0) return 0;
  return floor2((pts / POINTS_CONVERSION_BASE) * rate);
}

/**
 * Whole points required to pay `currencyAmount` (₹) given `points_redeem_amount` per 100 points.
 */
function computePointsRequiredForCurrency(
  currencyAmount,
  redeemAmount = DEFAULT_POINTS_REDEEM_AMOUNT
) {
  const amt = round2(currencyAmount);
  const rate = Number(redeemAmount) || 0;
  if (!Number.isFinite(amt) || amt <= 0 || !Number.isFinite(rate) || rate <= 0) {
    return 0;
  }
  return Math.max(
    1,
    Math.ceil((amt * POINTS_CONVERSION_BASE) / rate - 1e-9)
  );
}

/**
 * Determines fixed points earned for an order.
 *
 * CRITICAL RULE:
 * - Only Completed orders with an attached customer earn points.
 * - Qualifying order amount must be >= `points_min_order_amount`.
 * - Orders paid using Points (in full OR partial split payment) earn 0 points.
 */
function calculateEarnedPoints({
  orderStatus,
  customerId,
  qualifyingAmount,
  paymentMethod,
  splitPayments,
  config,
}) {
  const statusNorm = String(orderStatus || '').trim();
  if (statusNorm !== 'Completed') return 0;

  const cid = Number(customerId);
  if (!Number.isFinite(cid) || cid <= 0) return 0;

  if (hasPointsPaymentUsed(paymentMethod, splitPayments)) return 0;

  const normCfg = normalizePointsConfig(config);
  if (normCfg.points_value <= 0) return 0;

  const orderAmt = round2(qualifyingAmount);
  const minAmt = round2(normCfg.points_min_order_amount);
  if (orderAmt < minAmt) return 0;

  return normCfg.points_value;
}

function formatPointsReference(pointsUsed) {
  const n = Math.max(0, Math.round(Number(pointsUsed) || 0));
  return n > 0 ? `points:${n}` : null;
}

function parsePointsUsedFromReference(ref) {
  if (!ref) return null;
  const s = String(ref).trim();
  const match = /^points:(\d+)$/i.exec(s);
  if (match) {
    return parseInt(match[1], 10);
  }
  return null;
}

const { getDefaultLocationForBusiness } = require('./locationValidator');

async function resolvePointsLocationId(runner, businessId, locationId = null) {
  if (locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0) {
    return Number(locationId);
  }
  const defLoc = await getDefaultLocationForBusiness(businessId, runner);
  return defLoc ? Number(defLoc.id) : null;
}

/**
 * Retrieves points config for `(businessId, locationId)` from `settings`, reading both the
 * dedicated settings columns (`points_value`, `points_min_order_amount`,
 * `points_redeem_amount`) and key-value rows, with safe defaults.
 */
async function getBusinessPointsConfig(runner, businessId, locationId = null) {
  const bizId = String(businessId || '').trim();
  if (!bizId) return normalizePointsConfig({});

  try {
    const resolvedLocId = await resolvePointsLocationId(runner, bizId, locationId);
    const sql = resolvedLocId
      ? `SELECT setting_key, setting_value, points_value, points_min_order_amount, points_redeem_amount
           FROM settings
          WHERE business_id = ? AND location_id = ?`
      : `SELECT setting_key, setting_value, points_value, points_min_order_amount, points_redeem_amount
           FROM settings
          WHERE business_id = ?`;
    const params = resolvedLocId ? [bizId, resolvedLocId] : [bizId];
    const [rows] = await runner.execute(sql, params);

    if (!rows || rows.length === 0) {
      return normalizePointsConfig({});
    }

    const kv = {};
    let colPointsVal;
    let colMinAmt;
    let colRedeemAmt;

    for (const r of rows) {
      if (r.setting_key) kv[r.setting_key] = r.setting_value;
      if (colPointsVal === undefined && r.points_value !== undefined && r.points_value !== null) {
        colPointsVal = r.points_value;
      }
      if (colMinAmt === undefined && r.points_min_order_amount !== undefined && r.points_min_order_amount !== null) {
        colMinAmt = r.points_min_order_amount;
      }
      if (colRedeemAmt === undefined && r.points_redeem_amount !== undefined && r.points_redeem_amount !== null) {
        colRedeemAmt = r.points_redeem_amount;
      }
    }

    return normalizePointsConfig({
      points_value:
        kv[POINTS_VALUE_KEY] !== undefined && kv[POINTS_VALUE_KEY] !== ''
          ? kv[POINTS_VALUE_KEY]
          : colPointsVal,
      points_min_order_amount:
        kv[POINTS_MIN_ORDER_AMOUNT_KEY] !== undefined && kv[POINTS_MIN_ORDER_AMOUNT_KEY] !== ''
          ? kv[POINTS_MIN_ORDER_AMOUNT_KEY]
          : colMinAmt,
      points_redeem_amount:
        kv[POINTS_REDEEM_AMOUNT_KEY] !== undefined && kv[POINTS_REDEEM_AMOUNT_KEY] !== ''
          ? kv[POINTS_REDEEM_AMOUNT_KEY]
          : colRedeemAmt,
    });
  } catch (err) {
    // Fallback if columns do not exist yet in an edge query context
    try {
      const resolvedLocId = await resolvePointsLocationId(runner, bizId, locationId);
      const kvSql = resolvedLocId
        ? `SELECT setting_key, setting_value
             FROM settings
            WHERE business_id = ?
              AND location_id = ?
              AND setting_key IN (?, ?, ?)`
        : `SELECT setting_key, setting_value
             FROM settings
            WHERE business_id = ?
              AND setting_key IN (?, ?, ?)`;
      const kvParams = resolvedLocId
        ? [bizId, resolvedLocId, POINTS_VALUE_KEY, POINTS_MIN_ORDER_AMOUNT_KEY, POINTS_REDEEM_AMOUNT_KEY]
        : [bizId, POINTS_VALUE_KEY, POINTS_MIN_ORDER_AMOUNT_KEY, POINTS_REDEEM_AMOUNT_KEY];
      const [kvRows] = await runner.execute(kvSql, kvParams);
      const kv = {};
      for (const r of kvRows) kv[r.setting_key] = r.setting_value;
      return normalizePointsConfig({
        points_value: kv[POINTS_VALUE_KEY],
        points_min_order_amount: kv[POINTS_MIN_ORDER_AMOUNT_KEY],
        points_redeem_amount: kv[POINTS_REDEEM_AMOUNT_KEY],
      });
    } catch (_) {
      return normalizePointsConfig({});
    }
  }
}

/**
 * Validates and persists all three points settings into both key-value rows and
 * the dedicated `settings` columns (`points_value`, `points_min_order_amount`,
 * `points_redeem_amount`) for `businessId`.
 */
async function saveBusinessPointsConfig(runner, businessId, partialInput = {}, locationId = null) {
  const bizId = String(businessId || '').trim();
  if (!bizId) {
    throw new Error('business_id is required to save points settings.');
  }

  const resolvedLocId = await resolvePointsLocationId(runner, bizId, locationId);
  if (!resolvedLocId) {
    const err = new Error('location_id is required to save points settings.');
    err.statusCode = 400;
    throw err;
  }

  const current = await getBusinessPointsConfig(runner, bizId, resolvedLocId);
  const mergedInput = {
    points_value:
      partialInput.points_value !== undefined
        ? partialInput.points_value
        : current.points_value,
    points_min_order_amount:
      partialInput.points_min_order_amount !== undefined
        ? partialInput.points_min_order_amount
        : current.points_min_order_amount,
    points_redeem_amount:
      partialInput.points_redeem_amount !== undefined
        ? partialInput.points_redeem_amount
        : current.points_redeem_amount,
  };

  const check = validatePointsConfigInput(mergedInput);
  if (!check.valid) {
    const err = new Error(check.message);
    err.statusCode = 400;
    throw err;
  }

  const cfg = check.config;

  const kvPairs = [
    [POINTS_VALUE_KEY, String(cfg.points_value)],
    [POINTS_MIN_ORDER_AMOUNT_KEY, cfg.points_min_order_amount.toFixed(2)],
    [POINTS_REDEEM_AMOUNT_KEY, cfg.points_redeem_amount.toFixed(2)],
  ];

  for (const [k, v] of kvPairs) {
    await runner.execute(
      `INSERT INTO settings (setting_key, setting_value, business_id, location_id, points_value, points_min_order_amount, points_redeem_amount)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         setting_value = VALUES(setting_value),
         points_value = VALUES(points_value),
         points_min_order_amount = VALUES(points_min_order_amount),
         points_redeem_amount = VALUES(points_redeem_amount)`,
      [
        k,
        v,
        bizId,
        resolvedLocId,
        cfg.points_value,
        cfg.points_min_order_amount.toFixed(2),
        cfg.points_redeem_amount.toFixed(2),
      ]
    );
  }

  // Keep dedicated columns in sync across every settings row of the location
  await runner.execute(
    `UPDATE settings
        SET points_value = ?,
            points_min_order_amount = ?,
            points_redeem_amount = ?
      WHERE business_id = ? AND location_id = ?`,
    [
      cfg.points_value,
      cfg.points_min_order_amount.toFixed(2),
      cfg.points_redeem_amount.toFixed(2),
      bizId,
      resolvedLocId,
    ]
  );

  return cfg;
}

module.exports = {
  POINTS_VALUE_KEY,
  POINTS_MIN_ORDER_AMOUNT_KEY,
  POINTS_REDEEM_AMOUNT_KEY,
  DEFAULT_POINTS_VALUE,
  DEFAULT_POINTS_MIN_ORDER_AMOUNT,
  DEFAULT_POINTS_REDEEM_AMOUNT,
  POINTS_CONVERSION_BASE,
  POINTS_PAYMENT_NAME,
  POINTS_PAYMENT_CODE,
  round2,
  floor2,
  normalizePointsConfig,
  validatePointsConfigInput,
  isPointsPaymentMethod,
  hasPointsPaymentUsed,
  computePointsValueInCurrency,
  computeMaxRedeemableCurrency,
  computePointsRequiredForCurrency,
  calculateEarnedPoints,
  formatPointsReference,
  parsePointsUsedFromReference,
  getBusinessPointsConfig,
  saveBusinessPointsConfig,
};
