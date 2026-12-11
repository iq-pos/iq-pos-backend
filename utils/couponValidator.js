const db = require('../config/db');
const { buildDefaultOverrideJoinSql } = require('./locationValidator');

const VALID_COUPON_TYPES = ['Discount', 'Promo Code', 'Voucher'];
const VALID_DISCOUNT_TYPES = ['fixed', 'percentage'];
const VALID_STATUSES = ['Active', 'Inactive'];
const COUPON_OVERRIDE_COLS = [
  'discount_type',
  'discount_value',
  'min_purchase_amount',
  'min_quantity',
  'total_quantity',
  'redeemed_quantity',
  'start_date',
  'end_date',
  'start_time',
  'end_time',
  'status',
];

function buildEffectiveCouponSelectSql(alias = 'c', ovAlias = 'cpl_ov') {
  return `${alias}.id, ${alias}.business_id, ${alias}.coupon_name, ${alias}.coupon_code, ${alias}.coupon_type,
          ${ovAlias}.discount_type AS discount_type,
          ${ovAlias}.discount_value AS discount_value,
          ${ovAlias}.min_purchase_amount AS min_purchase_amount,
          ${ovAlias}.min_quantity AS min_quantity,
          ${ovAlias}.total_quantity AS total_quantity,
          COALESCE(${ovAlias}.redeemed_quantity, 0) AS redeemed_quantity,
          ${ovAlias}.start_date AS start_date,
          ${ovAlias}.end_date AS end_date,
          ${ovAlias}.start_time AS start_time,
          ${ovAlias}.end_time AS end_time,
          COALESCE(${ovAlias}.status, 'Active') AS status,
          ${alias}.created_at,
          GREATEST(${alias}.updated_at, COALESCE(${ovAlias}.updated_at, ${alias}.updated_at)) AS updated_at`;
}

function round2(num) {
  return Math.round((Number(num || 0) + Number.EPSILON) * 100) / 100;
}

function roundPct(n) {
  const num = Number(n) || 0;
  return Math.round((num + Number.EPSILON) * 10000) / 10000;
}

/**
 * Deterministic largest-remainder allocator in integer paise so
 * sum(allocations) === round2(targetAmount) with zero penny drift.
 */
function allocateProportionalPaise(targetAmount, weights = []) {
  const n = weights.length;
  if (n === 0) return [];
  const targetPaise = Math.max(0, Math.round(round2(targetAmount) * 100));
  if (targetPaise === 0) return new Array(n).fill(0);

  const weightPaise = weights.map((w) => Math.max(0, Math.round(round2(w) * 100)));
  const totalWeight = weightPaise.reduce((s, v) => s + v, 0);
  if (totalWeight <= 0) {
    const base = Math.trunc(targetPaise / n);
    const rem = targetPaise % n;
    return weights.map((_, idx) => round2((base + (idx < rem ? 1 : 0)) / 100));
  }

  const floors = new Array(n);
  const remainders = new Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) {
    const prod = targetPaise * weightPaise[i];
    const fl = Math.trunc(prod / totalWeight);
    floors[i] = fl;
    remainders[i] = prod % totalWeight;
    used += fl;
  }

  const leftover = targetPaise - used;
  if (leftover > 0) {
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
      if (remainders[b] !== remainders[a]) return remainders[b] - remainders[a];
      return a - b;
    });
    for (let k = 0; k < leftover && k < n; k++) {
      floors[order[k]] += 1;
    }
  }

  return floors.map((p) => round2(p / 100));
}

function computeMultiTaxBreakdown({
  items = null,
  taxableSubtotal = 0,
  fallbackTaxPercentage = 0,
  taxGroup = null,
}) {
  const tSub = round2(Math.max(0, Number(taxableSubtotal) || 0));
  const tPct = roundPct(Math.max(0, Number(fallbackTaxPercentage) || 0));

  const rawGroupTaxes =
    taxGroup && Array.isArray(taxGroup.taxes) && taxGroup.taxes.length > 0
      ? taxGroup.taxes
      : null;

  const groupIdRaw = taxGroup?.id ?? taxGroup?.tax_group_id ?? null;
  const parsedGid =
    groupIdRaw !== null && groupIdRaw !== undefined && String(groupIdRaw).trim() !== ''
      ? parseInt(groupIdRaw, 10)
      : null;
  const activeTaxGroupId = Number.isFinite(parsedGid) && parsedGid > 0 ? parsedGid : null;
  const activeTaxGroupName =
    rawGroupTaxes && taxGroup?.name ? String(taxGroup.name).trim() || null : null;

  const compList = [];
  if (rawGroupTaxes) {
    const seen = new Set();
    for (const rawTax of rawGroupTaxes) {
      if (!rawTax) continue;
      if (String(rawTax.status || 'Active').trim().toLowerCase() === 'inactive') continue;
      const pct = roundPct(Math.max(0, Number(rawTax.percentage) || 0));
      const rawTid = rawTax.tax_id ?? rawTax.id;
      const taxId =
        rawTid !== undefined && rawTid !== null && String(rawTid).trim() !== '' && Number(rawTid) > 0
          ? parseInt(rawTid, 10)
          : null;
      const taxName = String(rawTax.name || 'Tax').trim() || 'Tax';
      const compKey = taxId !== null ? `id:${taxId}` : `custom:${taxName.toLowerCase()}:${pct}`;
      if (seen.has(compKey)) continue;
      seen.add(compKey);
      compList.push({
        tax_id: taxId,
        name: taxName,
        percentage: pct,
        is_default: Boolean(rawTax.is_default),
      });
    }
  } else if (tPct > 0) {
    compList.push({
      tax_id: null,
      name: 'Tax',
      percentage: tPct,
      is_default: true,
    });
  }

  let totalTaxPaise = 0;
  const taxBreakdown = [];
  for (const comp of compList) {
    const compTaxAmount = round2(tSub * (comp.percentage / 100));
    totalTaxPaise += Math.round(compTaxAmount * 100);
    taxBreakdown.push({
      tax_id: comp.tax_id,
      name: comp.name,
      percentage: comp.percentage,
      taxable_amount: tSub,
      tax_amount: compTaxAmount,
      ...(comp.is_default ? { is_default: true } : {}),
    });
  }

  const totalTax = round2(totalTaxPaise / 100);
  const effectiveTaxPercentage = rawGroupTaxes
    ? roundPct(compList.reduce((s, c) => s + c.percentage, 0))
    : tPct;

  let itemBreakdowns = [];
  if (Array.isArray(items) && items.length > 0) {
    const lineTotals = items.map((it) => {
      const qty = Number(it?.quantity ?? 1);
      const price = Number(it?.price ?? it?.unit_price ?? 0);
      const explicit = it?.line_subtotal ?? it?.subtotal ?? it?.total;
      const val = explicit !== undefined && explicit !== null ? Number(explicit) : qty * price;
      return round2(Math.max(0, Number.isFinite(val) ? val : 0));
    });
    const itemTaxables = allocateProportionalPaise(tSub, lineTotals);
    const perItemTaxes = Array.from({ length: items.length }, () => []);

    for (const tb of taxBreakdown) {
      const allocatedPerItem = allocateProportionalPaise(tb.tax_amount, itemTaxables);
      for (let i = 0; i < items.length; i++) {
        perItemTaxes[i].push({
          tax_id: tb.tax_id,
          name: tb.name,
          percentage: tb.percentage,
          taxable_amount: itemTaxables[i],
          tax_amount: allocatedPerItem[i],
          ...(tb.is_default ? { is_default: true } : {}),
        });
      }
    }

    itemBreakdowns = items.map((_, idx) => {
      const taxes = perItemTaxes[idx];
      const totalItemTax = round2(taxes.reduce((s, t) => s + (Number(t.tax_amount) || 0), 0));
      return {
        taxable_amount: itemTaxables[idx],
        total_tax_amount: totalItemTax,
        taxes,
      };
    });
  }

  return {
    taxAmount: totalTax,
    taxBreakdown,
    itemBreakdowns,
    effectiveTaxPercentage,
    taxGroupId: activeTaxGroupId,
    taxGroupName: activeTaxGroupName,
  };
}

function normalizeCouponCode(code) {
  return String(code ?? '').trim().toUpperCase();
}

function normalizeCouponType(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'discount') return 'Discount';
  if (s === 'promo code' || s === 'promo_code' || s === 'promocode') return 'Promo Code';
  if (s === 'voucher') return 'Voucher';
  return null;
}

function normalizeDiscountType(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'fixed' || s === 'fixed amount' || s === 'amount') return 'fixed';
  if (s === 'percentage' || s === 'percent' || s === '%') return 'percentage';
  return null;
}

function getDeductionMode(couponType) {
  return couponType === 'Discount' ? 'before_gst' : 'after_gst';
}

function toYmd(val) {
  if (!val) return '';
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return '';
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const str = String(val).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : '';
}

function parseTimeToSeconds(val) {
  if (!val && val !== 0) return null;
  const str = String(val).trim();
  const match = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  const hh = parseInt(match[1], 10);
  const mm = parseInt(match[2], 10);
  const ss = match[3] !== undefined ? parseInt(match[3], 10) : 0;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  return {
    seconds: hh * 3600 + mm * 60 + ss,
    hms: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`,
    hm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
  };
}

function getLocalDateParts(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const hh = now.getHours();
  const mm = now.getMinutes();
  const ss = now.getSeconds();
  return {
    ymd: `${y}-${m}-${d}`,
    hms: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`,
    seconds: hh * 3600 + mm * 60 + ss,
  };
}

function formatCouponRow(row, locs = null, overrides = null, explicitLocId = null) {
  if (!row) return null;
  const startDate = toYmd(row.start_date);
  const endDate = toYmd(row.end_date);
  const startTimeParsed = parseTimeToSeconds(row.start_time);
  const endTimeParsed = parseTimeToSeconds(row.end_time);
  const totalQty = parseInt(row.total_quantity, 10) || 0;
  const redeemedQty = parseInt(row.redeemed_quantity, 10) || 0;
  const base = {
    id: row.id,
    business_id: String(row.business_id || '100'),
    location_id: explicitLocId ? Number(explicitLocId) : (Array.isArray(locs) && locs[0] ? locs[0].id : null),
    coupon_name: row.coupon_name,
    coupon_code: row.coupon_code,
    coupon_type: row.coupon_type,
    discount_type: row.discount_type,
    discount_value: round2(row.discount_value),
    min_purchase_amount: round2(row.min_purchase_amount),
    min_quantity: parseInt(row.min_quantity, 10) || 1,
    total_quantity: totalQty,
    redeemed_quantity: redeemedQty,
    remaining_quantity: Math.max(0, totalQty - redeemedQty),
    deduction_mode: getDeductionMode(row.coupon_type),
    start_date: startDate,
    end_date: endDate,
    start_time: startTimeParsed ? startTimeParsed.hms : String(row.start_time || ''),
    end_time: endTimeParsed ? endTimeParsed.hms : String(row.end_time || ''),
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (Array.isArray(locs)) {
    base.location_ids = locs.map((l) => l.id);
    base.locations = locs;
  }
  if (Array.isArray(overrides)) {
    base.location_overrides = overrides;
  }
  return base;
}

/**
 * Computes the manual/normal discount amount already applied in the POS cart.
 */
function computeNormalDiscount(subtotal, discountType = 'none', discountValue = 0) {
  const s = round2(Math.max(0, subtotal));
  const val = Math.max(0, Number(discountValue) || 0);
  if (discountType === 'fixed') {
    return round2(Math.min(s, val));
  }
  if (discountType === 'percentage') {
    return round2(Math.min(s, s * (val / 100)));
  }
  return 0;
}

/**
 * Computes the raw coupon discount amount for the cart subtotal.
 * Unit discount:
 *  - 'fixed'      => coupon.discount_value
 *  - 'percentage' => round2(subtotal * coupon.discount_value / 100)
 * Multi-quantity:
 *  - total        => round2(unitDiscount * quantity)
 * Does not clamp silently against remaining eligible amount so exceeding
 * combined discounts are rejected explicitly per validation rules.
 */
function computeCouponDiscountAmount(subtotal, coupon, quantity = 1) {
  const s = round2(Math.max(0, subtotal));
  if (!coupon) return 0;
  const qty = Math.max(1, parseInt(quantity, 10) || 1);
  const val = Math.max(0, Number(coupon.discount_value ?? coupon.coupon_value) || 0);
  const dType = String(coupon.discount_type || '').trim().toLowerCase();
  let unit = 0;
  if (dType === 'fixed') {
    unit = round2(val);
  } else if (dType === 'percentage') {
    unit = round2(s * (val / 100));
  }
  return round2(unit * qty);
}

/**
 * Normalize single coupon or multi-coupon array into formatted entries with
 * unit & total discount amounts.
 */
function normalizeAppliedCouponEntries(subtotal, { coupon = null, coupons = null } = {}) {
  const s = round2(Math.max(0, subtotal));
  const rawList = [];

  if (Array.isArray(coupons) && coupons.length > 0) {
    for (const item of coupons) {
      if (!item || typeof item !== 'object') continue;
      const inner = item.coupon && typeof item.coupon === 'object' ? item.coupon : item;
      const qty = Math.max(1, parseInt(item.quantity ?? inner.quantity ?? 1, 10) || 1);
      rawList.push({ raw: inner, quantity: qty });
    }
  } else if (coupon && typeof coupon === 'object') {
    const inner = coupon.coupon && typeof coupon.coupon === 'object' ? coupon.coupon : coupon;
    const qty = Math.max(1, parseInt(coupon.quantity ?? inner.quantity ?? 1, 10) || 1);
    rawList.push({ raw: inner, quantity: qty });
  }

  return rawList.map(({ raw, quantity }) => {
    const formatted = raw.deduction_mode ? raw : formatCouponRow(raw);
    const unitDiscount = computeCouponDiscountAmount(s, formatted, 1);
    const totalDiscount = computeCouponDiscountAmount(s, formatted, quantity);
    return {
      coupon: formatted,
      coupon_id: formatted.id ?? raw.coupon_id ?? null,
      coupon_name: formatted.coupon_name,
      coupon_code: formatted.coupon_code,
      coupon_type: formatted.coupon_type,
      discount_type: formatted.discount_type,
      coupon_value: formatted.discount_value ?? round2(raw.coupon_value),
      quantity,
      unit_discount_amount: unitDiscount,
      actual_discount_amount: totalDiscount,
      deduction_mode: formatted.deduction_mode,
    };
  });
}

/**
 * Authoritative GST & Grand Total calculation supporting single and multiple coupons:
 * - Coupon Type 'Discount' -> Deduct Before GST
 * - Coupon Type 'Voucher' / 'Promo Code' -> Deduct After GST
 * Simultaneous before_gst and after_gst coupons produce deduction_mode = 'mixed'.
 */
function computeOrderTotals({
  subtotal = 0,
  normalDiscountType = 'none',
  normalDiscountValue = 0,
  normalDiscountAmountOverride = null,
  taxPercentage = 5.0,
  taxGroup = null,
  coupon = null,
  coupons = null,
  items = null,
}) {
  const s = round2(Math.max(0, subtotal));
  const dNorm = normalDiscountAmountOverride !== null && normalDiscountAmountOverride !== undefined
    ? round2(Math.min(s, Math.max(0, normalDiscountAmountOverride)))
    : computeNormalDiscount(s, normalDiscountType, normalDiscountValue);
  const remainingEligible = round2(Math.max(0, s - dNorm));
  const tPct = round2(Math.max(0, Number(taxPercentage) || 0));

  const appliedEntries = normalizeAppliedCouponEntries(s, { coupon, coupons });
  if (appliedEntries.length === 0) {
    const taxableSubtotal = remainingEligible;
    const taxCalc = computeMultiTaxBreakdown({ items, taxableSubtotal, fallbackTaxPercentage: tPct, taxGroup });
    const taxAmount = taxCalc.taxAmount;
    const totalIncludingGst = round2(taxableSubtotal + taxAmount);
    return {
      subtotal: s,
      normal_discount_amount: dNorm,
      remaining_eligible_amount: remainingEligible,
      coupon_discount_amount: 0,
      coupon_before_gst_amount: 0,
      coupon_after_gst_amount: 0,
      deduction_mode: null,
      applied_coupons: [],
      taxable_subtotal: taxableSubtotal,
      tax_group_id: taxCalc.taxGroupId,
      tax_group_name: taxCalc.taxGroupName,
      tax_percentage: taxCalc.effectiveTaxPercentage,
      tax_amount: taxAmount,
      tax_breakdown: taxCalc.taxBreakdown,
      item_tax_breakdowns: taxCalc.itemBreakdowns,
      total_including_gst: totalIncludingGst,
      grand_total: totalIncludingGst,
    };
  }

  let beforeGstCoupon = 0;
  let afterGstCoupon = 0;
  let hasBefore = false;
  let hasAfter = false;

  for (const entry of appliedEntries) {
    if (entry.deduction_mode === 'before_gst') {
      hasBefore = true;
      beforeGstCoupon = round2(beforeGstCoupon + entry.actual_discount_amount);
    } else {
      hasAfter = true;
      afterGstCoupon = round2(afterGstCoupon + entry.actual_discount_amount);
    }
  }

  const dCoupon = round2(beforeGstCoupon + afterGstCoupon);
  const deductionMode = hasBefore && hasAfter
    ? 'mixed'
    : (hasBefore ? 'before_gst' : 'after_gst');

  const taxableSubtotal = round2(Math.max(0, s - dNorm - beforeGstCoupon));
  const taxCalc = computeMultiTaxBreakdown({ items, taxableSubtotal, fallbackTaxPercentage: tPct, taxGroup });
  const taxAmount = taxCalc.taxAmount;
  const totalIncludingGst = round2(taxableSubtotal + taxAmount);
  const grandTotal = round2(Math.max(0, totalIncludingGst - afterGstCoupon));

  return {
    subtotal: s,
    normal_discount_amount: dNorm,
    remaining_eligible_amount: remainingEligible,
    coupon_discount_amount: dCoupon,
    coupon_before_gst_amount: beforeGstCoupon,
    coupon_after_gst_amount: afterGstCoupon,
    deduction_mode: deductionMode,
    applied_coupons: appliedEntries,
    taxable_subtotal: taxableSubtotal,
    tax_group_id: taxCalc.taxGroupId,
    tax_group_name: taxCalc.taxGroupName,
    tax_percentage: taxCalc.effectiveTaxPercentage,
    tax_amount: taxAmount,
    tax_breakdown: taxCalc.taxBreakdown,
    item_tax_breakdowns: taxCalc.itemBreakdowns,
    total_including_gst: totalIncludingGst,
    grand_total: grandTotal,
  };
}

/**
 * Pure validation of all 8 coupon conditions + quantity + combined Normal Discount & other coupons cap.
 */
function evaluateCouponEligibility({
  coupon,
  enteredCode = null,
  subtotal = 0,
  totalQuantity = 0,
  normalDiscountAmount = 0,
  otherCouponsDiscountAmount = 0,
  quantity = 1,
  now = new Date(),
}) {
  if (!coupon) {
    return {
      ok: false,
      statusCode: 404,
      error_code: 'COUPON_NOT_FOUND',
      title: 'Invalid Coupon',
      message: 'Coupon code not found.',
    };
  }

  const formatted = coupon.deduction_mode ? coupon : formatCouponRow(coupon);
  const reqQty = Math.max(1, parseInt(quantity, 10) || 1);

  // Check 7: Code match
  if (enteredCode !== null && enteredCode !== undefined) {
    const cleanEntered = normalizeCouponCode(enteredCode);
    const cleanConfig = normalizeCouponCode(formatted.coupon_code);
    if (!cleanEntered || cleanEntered !== cleanConfig) {
      return {
        ok: false,
        statusCode: 400,
        error_code: 'COUPON_CODE_MISMATCH',
        title: 'Invalid Coupon Code',
        message: 'Entered coupon code does not match the configured coupon code.',
      };
    }
  }

  // Check 1 & 8: Status must be Active
  if (formatted.status !== 'Active') {
    return {
      ok: false,
      statusCode: 400,
      error_code: 'COUPON_INACTIVE',
      title: 'Coupon Unavailable',
      message: `Coupon "${formatted.coupon_name}" is currently inactive or disabled.`,
    };
  }

  // Check 2 & 8: Date window
  const nowParts = getLocalDateParts(now);
  if (formatted.start_date && nowParts.ymd < formatted.start_date) {
    return {
      ok: false,
      statusCode: 400,
      error_code: 'COUPON_NOT_STARTED',
      title: 'Coupon Not Active Yet',
      message: `Coupon "${formatted.coupon_name}" becomes active on ${formatted.start_date}.`,
    };
  }
  if (formatted.end_date && nowParts.ymd > formatted.end_date) {
    return {
      ok: false,
      statusCode: 400,
      error_code: 'COUPON_EXPIRED',
      title: 'Coupon Expired',
      message: `Coupon "${formatted.coupon_name}" expired on ${formatted.end_date}.`,
    };
  }

  // Check 3: Daily time window
  const startParsed = parseTimeToSeconds(formatted.start_time);
  const endParsed = parseTimeToSeconds(formatted.end_time);
  if (startParsed && endParsed) {
    const inWindow = startParsed.seconds <= endParsed.seconds
      ? (nowParts.seconds >= startParsed.seconds && nowParts.seconds <= endParsed.seconds)
      : (nowParts.seconds >= startParsed.seconds || nowParts.seconds <= endParsed.seconds);
    if (!inWindow) {
      return {
        ok: false,
        statusCode: 400,
        error_code: 'COUPON_TIME_INVALID',
        title: 'Coupon Outside Valid Hours',
        message: `Coupon "${formatted.coupon_name}" is valid only between ${startParsed.hm} and ${endParsed.hm}.`,
      };
    }
  }

  // Check 6: Remaining quantity must be available (>= requested quantity)
  const remainingQty = Math.max(0, formatted.total_quantity - formatted.redeemed_quantity);
  if (remainingQty <= 0) {
    return {
      ok: false,
      statusCode: 409,
      error_code: 'COUPON_OUT_OF_STOCK',
      title: 'Coupon Limit Reached',
      message: `Coupon "${formatted.coupon_name}" has no remaining redemptions available.`,
    };
  }
  if (reqQty > remainingQty) {
    return {
      ok: false,
      statusCode: 409,
      error_code: 'COUPON_QUANTITY_EXCEEDED',
      title: 'Coupon Limit Reached',
      message: `Coupon "${formatted.coupon_name}" only has ${remainingQty} redemption(s) remaining (requested ${reqQty}).`,
    };
  }

  // Check 4: Minimum purchase amount (checked against cart subtotal)
  const s = round2(Math.max(0, subtotal));
  if (s < formatted.min_purchase_amount) {
    return {
      ok: false,
      statusCode: 400,
      error_code: 'MIN_PURCHASE_NOT_MET',
      title: 'Minimum Purchase Required',
      message: `Minimum cart subtotal of ₹${formatted.min_purchase_amount.toFixed(2)} is required for coupon "${formatted.coupon_name}" (current subtotal: ₹${s.toFixed(2)}).`,
    };
  }

  // Check 5: Minimum quantity
  const qty = parseInt(totalQuantity, 10) || 0;
  if (qty < formatted.min_quantity) {
    return {
      ok: false,
      statusCode: 400,
      error_code: 'MIN_QUANTITY_NOT_MET',
      title: 'Minimum Quantity Required',
      message: `At least ${formatted.min_quantity} product(s) are required in the cart for coupon "${formatted.coupon_name}" (current quantity: ${qty}).`,
    };
  }

  // Combined discount check against existing normal discount + other applied coupons
  const dNorm = round2(Math.min(s, Math.max(0, normalDiscountAmount)));
  const dOtherCoupons = round2(Math.max(0, otherCouponsDiscountAmount));
  const remainingEligible = round2(Math.max(0, s - dNorm - dOtherCoupons));
  const unitDiscountAmount = computeCouponDiscountAmount(s, formatted, 1);
  const couponDiscountAmount = computeCouponDiscountAmount(s, formatted, reqQty);

  if (couponDiscountAmount <= 0) {
    return {
      ok: false,
      statusCode: 400,
      error_code: 'INVALID_DISCOUNT_AMOUNT',
      title: 'Unable to Apply Coupon',
      message: 'This coupon yields a ₹0.00 discount for the current cart.',
    };
  }

  if (couponDiscountAmount > remainingEligible) {
    return {
      ok: false,
      statusCode: 400,
      error_code: 'EXCEEDS_REMAINING_AFTER_DISCOUNT',
      title: 'Unable to Apply Coupon',
      message: dOtherCoupons > 0
        ? 'The combined coupon discounts exceed the remaining eligible cart amount after the existing discount.\n\nPlease reduce coupon quantity, remove a coupon, or adjust the normal discount.'
        : 'The coupon discount exceeds the remaining eligible amount after the existing discount.\n\nPlease reduce the normal discount or select another coupon.',
      remaining_eligible_amount: remainingEligible,
      existing_discount_amount: round2(dNorm + dOtherCoupons),
      coupon_discount_amount: couponDiscountAmount,
    };
  }

  return {
    ok: true,
    coupon: formatted,
    quantity: reqQty,
    unit_discount_amount: unitDiscountAmount,
    coupon_discount_amount: couponDiscountAmount,
    remaining_eligible_amount: remainingEligible,
    deduction_mode: formatted.deduction_mode,
  };
}

/**
 * Loads coupon from DB (with optional FOR UPDATE lock) and evaluates all rules.
 */
async function validateCouponForCart({
  runner = db,
  businessId,
  locationId = null,
  couponCode = null,
  couponId = null,
  quantity = 1,
  otherCouponsDiscountAmount = 0,
  subtotal = 0,
  totalQuantity = 0,
  normalDiscountAmount = 0,
  now = new Date(),
  lockForUpdate = false,
}) {
  const bId = String(businessId || '100').trim();
  const cleanCode = couponCode ? normalizeCouponCode(couponCode) : '';
  const parsedId = couponId != null && String(couponId).trim() !== ''
    ? parseInt(couponId, 10)
    : null;

  if (!cleanCode && (!parsedId || isNaN(parsedId))) {
    return {
      ok: false,
      statusCode: 400,
      error_code: 'COUPON_CODE_REQUIRED',
      title: 'Invalid Coupon',
      message: 'Coupon code is required.',
    };
  }

  const parsedLocId =
    locationId && Number.isFinite(Number(locationId)) && Number(locationId) > 0
      ? Number(locationId)
      : null;
  const lockSql = lockForUpdate ? ' FOR UPDATE' : '';
  const selectFields = buildEffectiveCouponSelectSql('c', 'cpl_ov');
  const ovJoin = parsedLocId
    ? {
        joinSql: ' LEFT JOIN coupon_locations cpl_ov ON cpl_ov.coupon_id = c.id AND cpl_ov.location_id = ?',
        params: [parsedLocId],
      }
    : buildDefaultOverrideJoinSql('coupon_locations', 'coupon_id', 'c', 'cpl_ov', {});
  let rows;
  if (parsedId && !isNaN(parsedId)) {
    const params = [...ovJoin.params, parsedId, bId];
    [rows] = await runner.execute(
      `SELECT ${selectFields} FROM coupons c ${ovJoin.joinSql} WHERE c.id = ? AND c.business_id = ? LIMIT 1${lockSql}`,
      params
    );
  } else {
    const params = [...ovJoin.params, bId, cleanCode];
    [rows] = await runner.execute(
      `SELECT ${selectFields} FROM coupons c ${ovJoin.joinSql} WHERE c.business_id = ? AND UPPER(TRIM(c.coupon_code)) = ? LIMIT 1${lockSql}`,
      params
    );
  }

  if (!rows || rows.length === 0) {
    return {
      ok: false,
      statusCode: 404,
      error_code: 'COUPON_NOT_FOUND',
      title: 'Invalid Coupon Code',
      message: 'Invalid coupon code. No matching coupon found.',
    };
  }

  if (parsedLocId) {
    const [clRows] = await runner.execute(
      'SELECT location_id FROM coupon_locations WHERE coupon_id = ?',
      [rows[0].id]
    );
    if (clRows.length > 0 && !clRows.some((r) => Number(r.location_id) === parsedLocId)) {
      return {
        ok: false,
        statusCode: 400,
        error_code: 'COUPON_LOCATION_MISMATCH',
        title: 'Coupon Not Valid Here',
        message: 'This coupon is not valid for the selected location.',
      };
    }
  }

  return evaluateCouponEligibility({
    coupon: rows[0],
    enteredCode: cleanCode ? cleanCode : null,
    subtotal,
    totalQuantity,
    normalDiscountAmount,
    otherCouponsDiscountAmount,
    quantity,
    now,
  });
}

/**
 * Merge duplicate coupon requests (by coupon_id or normalized coupon_code),
 * validate all rules sequentially against combined remaining eligible cart balance,
 * and optionally lock rows FOR UPDATE in deterministic order.
 */
async function validateCouponsForCart({
  runner = db,
  businessId,
  locationId = null,
  couponsInput = [],
  subtotal = 0,
  totalQuantity = 0,
  normalDiscountAmount = 0,
  now = new Date(),
  lockForUpdate = false,
}) {
  if (!Array.isArray(couponsInput) || couponsInput.length === 0) {
    return {
      ok: true,
      appliedCoupons: [],
      total_coupon_discount: 0,
    };
  }

  const merged = [];
  const byKey = new Map();
  for (const raw of couponsInput) {
    if (!raw) continue;
    const inner = raw.coupon && typeof raw.coupon === 'object' ? raw.coupon : raw;
    const rawId = raw.coupon_id ?? raw.id ?? inner.coupon_id ?? inner.id ?? null;
    const parsedId = rawId !== null && rawId !== undefined && String(rawId).trim() !== ''
      ? parseInt(rawId, 10)
      : null;
    const rawCode = raw.coupon_code ?? inner.coupon_code ?? '';
    const cleanCode = rawCode ? normalizeCouponCode(rawCode) : '';
    const qty = Math.max(1, parseInt(raw.quantity ?? inner.quantity ?? 1, 10) || 1);

    if ((!parsedId || isNaN(parsedId)) && !cleanCode) continue;
    const key = parsedId && !isNaN(parsedId) ? `id:${parsedId}` : `code:${cleanCode}`;
    if (byKey.has(key)) {
      byKey.get(key).quantity += qty;
    } else {
      const entry = { couponId: parsedId, couponCode: cleanCode || null, quantity: qty };
      byKey.set(key, entry);
      merged.push(entry);
    }
  }

  const toProcess = lockForUpdate
    ? [...merged].sort((a, b) => (a.couponId || 0) - (b.couponId || 0) || String(a.couponCode || '').localeCompare(String(b.couponCode || '')))
    : merged;

  const validatedByKey = new Map();
  let accumulatedCouponDiscount = 0;

  for (const item of toProcess) {
    const res = await validateCouponForCart({
      runner,
      businessId,
      locationId,
      couponCode: item.couponCode,
      couponId: item.couponId,
      quantity: item.quantity,
      otherCouponsDiscountAmount: accumulatedCouponDiscount,
      subtotal,
      totalQuantity,
      normalDiscountAmount,
      now,
      lockForUpdate,
    });
    if (!res.ok) {
      return res;
    }
    accumulatedCouponDiscount = round2(accumulatedCouponDiscount + res.coupon_discount_amount);
    const k = item.couponId && !isNaN(item.couponId) ? `id:${item.couponId}` : `code:${item.couponCode}`;
    validatedByKey.set(k, {
      coupon: res.coupon,
      quantity: res.quantity,
      unit_discount_amount: res.unit_discount_amount,
      actual_discount_amount: res.coupon_discount_amount,
      deduction_mode: res.deduction_mode,
    });
  }

  const ordered = merged.map((m) => {
    const k = m.couponId && !isNaN(m.couponId) ? `id:${m.couponId}` : `code:${m.couponCode}`;
    return validatedByKey.get(k);
  });

  return {
    ok: true,
    appliedCoupons: ordered,
    total_coupon_discount: accumulatedCouponDiscount,
  };
}

module.exports = {
  VALID_COUPON_TYPES,
  VALID_DISCOUNT_TYPES,
  VALID_STATUSES,
  COUPON_OVERRIDE_COLS,
  buildEffectiveCouponSelectSql,
  round2,
  roundPct,
  allocateProportionalPaise,
  computeMultiTaxBreakdown,
  normalizeCouponCode,
  normalizeCouponType,
  normalizeDiscountType,
  getDeductionMode,
  toYmd,
  parseTimeToSeconds,
  getLocalDateParts,
  formatCouponRow,
  computeNormalDiscount,
  computeCouponDiscountAmount,
  normalizeAppliedCouponEntries,
  computeOrderTotals,
  evaluateCouponEligibility,
  validateCouponForCart,
  validateCouponsForCart,
};

