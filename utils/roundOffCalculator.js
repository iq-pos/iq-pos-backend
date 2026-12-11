const db = require('../config/db');

function round2(val) {
  const num = Number(val || 0);
  if (!Number.isFinite(num)) return 0.0;
  const adj = num + (num >= 0 ? 1e-9 : -1e-9);
  return Math.round(adj * 100) / 100;
}

/**
 * Calculates Round-Up or Round-Down adjustment on the final payable amount.
 *
 * Supported step values: 0.05, 0.10, 1.00.
 * Supports both positive and negative adjustments.
 *
 * Example 1:
 * original: $10.23, Round Down 0.10 -> adjustment: -$0.03, payable: $10.20
 *
 * Example 2:
 * original: $10.23, Round Up 0.05 -> adjustment: +$0.02, payable: $10.25
 *
 * Uses integer cents arithmetic to avoid floating-point errors.
 */
function computeRoundOff(amount, { enabled = false, type = 'Round Up', value = 0.05 } = {}) {
  const isEnabled = enabled === true || enabled === 'true' || enabled === 1 || enabled === '1';
  const numAmount = Number(amount || 0);
  const origCents = Math.round(numAmount * 100);

  if (!isEnabled || origCents <= 0) {
    return {
      original_amount: round2(numAmount),
      round_off_amount: 0.0,
      payable_amount: round2(numAmount),
    };
  }

  const parsedStep = parseFloat(value);
  const stepVal = Number.isFinite(parsedStep) && parsedStep > 0 ? parsedStep : 0.05;
  const stepCents = Math.max(1, Math.round(stepVal * 100));

  const isRoundUp = String(type || '').trim().toLowerCase() === 'round up';

  let roundedCents;
  if (isRoundUp) {
    roundedCents = Math.ceil(origCents / stepCents) * stepCents;
  } else {
    roundedCents = Math.floor(origCents / stepCents) * stepCents;
  }

  const adjustmentCents = roundedCents - origCents;

  return {
    original_amount: round2(origCents / 100),
    round_off_amount: round2(adjustmentCents / 100),
    payable_amount: round2(roundedCents / 100),
  };
}

/**
 * Reads Round-Off settings from the `settings` database table.
 */
async function getBusinessRoundOffSettings(conn = db, businessId = null, locationId = null) {
  try {
    let sql = "SELECT setting_key, setting_value FROM settings WHERE setting_key IN ('round_off_enabled', 'round_off_type', 'round_off_value')";
    const params = [];
    if (businessId !== undefined && businessId !== null && String(businessId).trim() !== '') {
      sql += ' AND business_id = ?';
      params.push(String(businessId).trim());
    }
    if (locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0) {
      const [locRows] = await conn.execute(
        `${sql} AND location_id = ?`,
        [...params, Number(locationId)]
      );
      if (locRows && locRows.length > 0) {
        const map = {};
        locRows.forEach((r) => {
          map[r.setting_key] = r.setting_value;
        });
        const parsedVal = parseFloat(map.round_off_value);
        return {
          enabled: map.round_off_enabled === 'true' || map.round_off_enabled === '1',
          type: map.round_off_type || 'Round Up',
          value: Number.isFinite(parsedVal) && parsedVal > 0 ? String(parsedVal) : (map.round_off_value || '0.05'),
        };
      }
    }
    const [rows] = await conn.execute(sql, params);
    const map = {};
    rows.forEach((r) => {
      map[r.setting_key] = r.setting_value;
    });

    const parsedVal = parseFloat(map.round_off_value);
    return {
      enabled: map.round_off_enabled === 'true' || map.round_off_enabled === '1',
      type: map.round_off_type || 'Round Up',
      value: Number.isFinite(parsedVal) && parsedVal > 0 ? String(parsedVal) : (map.round_off_value || '0.05'),
    };
  } catch (err) {
    console.error('Error fetching round off settings:', err);
    return {
      enabled: false,
      type: 'Round Up',
      value: '0.05',
    };
  }
}

function parseOptionalBool(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return null;
}

/**
 * Resolves the authoritative round-off configuration for an order using:
 * 1) Order snapshot fields (`round_off_enabled`, `round_off_type`, `round_off_value`),
 * 2) Non-zero `round_off_amount` sign & step inference (for historical orders),
 * 3) Current business round-off settings fallback.
 */
function resolveOrderRoundOffSettings(order = {}, businessSettings = null) {
  const safeOrder = order && typeof order === 'object' ? order : {};
  const rawRo = round2(Number(safeOrder.round_off_amount) || 0);
  const hasNonZeroRo = Math.abs(rawRo) > 0.0001;

  const rawOrig = Number(safeOrder.original_amount);
  const rawPay = Number(safeOrder.payable_amount);
  const rawGrand = Number(safeOrder.grand_total);
  const origPre =
    Number.isFinite(rawOrig) && rawOrig > 0
      ? round2(rawOrig)
      : Number.isFinite(rawPay) && rawPay > 0
        ? round2(Math.max(0, rawPay - rawRo))
        : Number.isFinite(rawGrand) && rawGrand >= 0
          ? round2(Math.max(0, rawGrand - rawRo))
          : 0;

  const ordEnabled = parseOptionalBool(safeOrder.round_off_enabled);
  const ordType =
    safeOrder.round_off_type != null && String(safeOrder.round_off_type).trim() !== ''
      ? String(safeOrder.round_off_type).trim()
      : null;
  // Never let global business round-off settings retroactively enable rounding on historical
  // orders that lack round_off_enabled/round_off_type and have round_off_amount === 0.
  const enabled = hasNonZeroRo
    ? true
    : ordEnabled !== null
      ? ordEnabled
      : Boolean(ordType);

  const bizType =
    businessSettings && businessSettings.type != null && String(businessSettings.type).trim() !== ''
      ? String(businessSettings.type).trim()
      : null;
  const type = ordType || (hasNonZeroRo ? (rawRo > 0 ? 'Round Up' : 'Round Down') : bizType || 'Round Up');

  const ordVal = Number(safeOrder.round_off_value);
  const bizVal = businessSettings ? Number(businessSettings.value) : NaN;
  let value = 0.05;
  if (Number.isFinite(ordVal) && ordVal > 0) {
    value = ordVal;
  } else if (hasNonZeroRo && origPre > 0) {
    const candidates = [];
    if (Number.isFinite(bizVal) && bizVal > 0) candidates.push(bizVal);
    for (const c of [0.05, 0.1, 0.25, 0.5, 1.0]) {
      if (!candidates.includes(c)) candidates.push(c);
    }
    let matched = null;
    for (const c of candidates) {
      const trial = computeRoundOff(origPre, { enabled: true, type, value: c });
      if (Math.abs(trial.round_off_amount - rawRo) <= 0.001) {
        matched = c;
        break;
      }
    }
    value = matched !== null ? matched : Number.isFinite(bizVal) && bizVal > 0 ? bizVal : 0.05;
  } else if (Number.isFinite(bizVal) && bizVal > 0) {
    value = bizVal;
  }

  return { enabled, type, value };
}

module.exports = {
  round2,
  computeRoundOff,
  getBusinessRoundOffSettings,
  resolveOrderRoundOffSettings,
};

