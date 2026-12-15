/**
 * Proportional Refund Calculator
 * ------------------------------
 * Always computes remaining order amounts from the ORIGINAL order snapshot using
 * the CUMULATIVE refunded product subtotal, so repeated partial refunds never
 * double-deduct discounts or coupons and never drift across refunds.
 */

const {
  computeRoundOff,
  resolveOrderRoundOffSettings,
} = require('./roundOffCalculator');

function round2(n) {
  const num = Number(n) || 0;
  return Math.round((num >= 0 ? num + 1e-9 : num - 1e-9) * 100) / 100;
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function resolveDeductionMode(order = {}) {
  const explicitMode =
    order.coupon_deduction_mode ||
    (order.coupon_details && order.coupon_details.deduction_mode) ||
    order.deduction_mode;
  if (explicitMode === 'before_gst' || explicitMode === 'after_gst' || explicitMode === 'mixed') {
    return explicitMode;
  }

  const couponType =
    order.coupon_type ||
    (order.coupon_details && order.coupon_details.coupon_type) ||
    '';
  if (String(couponType).trim().toLowerCase() === 'discount') {
    return 'before_gst';
  }
  return 'after_gst';
}

function extractCouponSplitAmounts(order = {}, totalCouponAmount = 0, mode = 'after_gst') {
  const total = round2(Math.max(0, Number(totalCouponAmount) || 0));
  if (total <= 0.0001) {
    return { beforeGst: 0, afterGst: 0, mode };
  }
  const rawBefore = Number(order.coupon_before_gst_amount);
  const rawAfter = Number(order.coupon_after_gst_amount);
  if (Number.isFinite(rawBefore) && Number.isFinite(rawAfter) && (rawBefore > 0 || rawAfter > 0)) {
    const b = clamp(round2(rawBefore), 0, total);
    const a = clamp(round2(rawAfter), 0, total);
    if (Math.abs((b + a) - total) <= 0.02) {
      return {
        beforeGst: b,
        afterGst: round2(Math.max(0, total - b)),
        mode: (b > 0 && a > 0) ? 'mixed' : (b > 0 ? 'before_gst' : 'after_gst'),
      };
    }
  }
  const list = Array.isArray(order.applied_coupons)
    ? order.applied_coupons
    : (Array.isArray(order.coupon_details_list) ? order.coupon_details_list : null);
  if (list && list.length > 0) {
    let sumB = 0;
    let sumA = 0;
    for (const entry of list) {
      if (!entry) continue;
      const amt = round2(Math.max(0, Number(entry.actual_discount_amount ?? entry.coupon_discount_amount ?? 0)));
      const dMode =
        entry.deduction_mode ||
        (String(entry.coupon_type || '').trim().toLowerCase() === 'discount' ? 'before_gst' : 'after_gst');
      if (dMode === 'before_gst') sumB = round2(sumB + amt);
      else sumA = round2(sumA + amt);
    }
    if (sumB > 0 || sumA > 0) {
      const cb = clamp(sumB, 0, total);
      const ca = round2(Math.max(0, total - cb));
      return {
        beforeGst: cb,
        afterGst: ca,
        mode: (cb > 0 && ca > 0) ? 'mixed' : (cb > 0 ? 'before_gst' : 'after_gst'),
      };
    }
  }
  if (mode === 'before_gst') {
    return { beforeGst: total, afterGst: 0, mode: 'before_gst' };
  }
  return { beforeGst: 0, afterGst: total, mode: 'after_gst' };
}

function splitCouponAmountProportional(couponAmt, origBefore, origAfter, fallbackMode) {
  const amt = round2(Math.max(0, Number(couponAmt) || 0));
  if (amt <= 0.0001) return { beforeGst: 0, afterGst: 0 };
  const origTotal = round2((origBefore || 0) + (origAfter || 0));
  if (origTotal <= 0.0001) {
    return fallbackMode === 'before_gst'
      ? { beforeGst: amt, afterGst: 0 }
      : { beforeGst: 0, afterGst: amt };
  }
  if ((origAfter || 0) <= 0.0001) return { beforeGst: amt, afterGst: 0 };
  if ((origBefore || 0) <= 0.0001) return { beforeGst: 0, afterGst: amt };
  const b = clamp(round2(amt * (origBefore / origTotal)), 0, amt);
  return { beforeGst: b, afterGst: round2(Math.max(0, amt - b)) };
}

function extractOriginalSummary(order = {}) {
  const subtotal = round2(Math.max(0, Number(order.subtotal) || 0));
  const discountAmount = round2(Math.max(0, Number(order.discount_amount) || 0));
  const couponAmount = round2(Math.max(0, Number(order.coupon_discount_amount ?? order.coupon_discount ?? 0)));
  const taxPercentage = round2(Math.max(0, Number(order.tax_percentage) || 0));
  const taxAmount = round2(Math.max(0, Number(order.tax_amount) || 0));
  const rawMode = resolveDeductionMode(order);
  const couponSplit = extractCouponSplitAmounts(order, couponAmount, rawMode);
  const deductionMode = couponSplit.mode || rawMode;

  const taxableSubtotal = round2(Math.max(0, subtotal - discountAmount - couponSplit.beforeGst));

  const totalInclGst = round2(taxableSubtotal + taxAmount);
  const preRoundFallback = round2(Math.max(0, totalInclGst - couponSplit.afterGst));

  const rawRo = round2(Number(order.round_off_amount) || 0);
  const parsedPay = Number(order.payable_amount);
  const parsedGrandTotal = Number(order.grand_total);
  const parsedOrigAmt = Number(order.original_amount);

  // Authoritative Original Payable Amount (after original round-off)
  const payableAmount =
    order.payable_amount !== undefined &&
    order.payable_amount !== null &&
    Number.isFinite(parsedPay) &&
    parsedPay > 0
      ? round2(parsedPay)
      : Number.isFinite(parsedGrandTotal) && parsedGrandTotal >= 0
        ? round2(parsedGrandTotal)
        : round2(Math.max(0, preRoundFallback + rawRo));

  const originalAmount =
    order.original_amount !== undefined &&
    order.original_amount !== null &&
    Number.isFinite(parsedOrigAmt) &&
    parsedOrigAmt > 0
      ? round2(parsedOrigAmt)
      : Math.abs(rawRo) > 0.0001
        ? round2(Math.max(0, payableAmount - rawRo))
        : preRoundFallback;

  const roundOffAmount = Math.abs(rawRo) > 0.0001 ? rawRo : round2(payableAmount - originalAmount);
  const includeRoundOffFields = Math.abs(roundOffAmount) > 0.0001;

  return {
    deductionMode,
    taxPercentage,
    beforeGstCouponAmount: couponSplit.beforeGst,
    afterGstCouponAmount: couponSplit.afterGst,
    summary: {
      subtotal,
      discount_amount: discountAmount,
      coupon_amount: couponAmount,
      taxable_subtotal: taxableSubtotal,
      tax_amount: taxAmount,
      total_incl_gst: totalInclGst,
      ...(includeRoundOffFields
        ? {
            original_amount: originalAmount,
            round_off_amount: roundOffAmount,
            payable_amount: payableAmount,
          }
        : {}),
      final_total: payableAmount,
    },
  };
}

/**
 * Computes the remaining order summary when `refundedSubtotal` has been refunded
 * cumulatively out of `original.subtotal`.
 */
function computeRemainingSummaryAt({
  original,
  taxPercentage,
  deductionMode,
  beforeGstCouponAmount = 0,
  afterGstCouponAmount = 0,
  refundedSubtotal,
  isAllRefunded = false,
  roundOffSettings = null,
}) {
  const S0 = original.subtotal;
  const D0 = original.discount_amount;
  const C0 = original.coupon_amount;

  const clampedR = clamp(round2(refundedSubtotal), 0, S0);

  if (isAllRefunded || S0 <= 0 || clampedR >= S0 - 0.001) {
    const includeRo = Boolean(roundOffSettings && roundOffSettings.enabled);
    return {
      subtotal: 0,
      discount_amount: 0,
      coupon_amount: 0,
      taxable_subtotal: 0,
      tax_amount: 0,
      total_incl_gst: 0,
      ...(includeRo ? { original_amount: 0, round_off_amount: 0, payable_amount: 0 } : {}),
      final_total: 0,
    };
  }

  if (clampedR <= 0.0001) {
    return { ...original };
  }

  const ratio = clampedR / S0;
  const remSubtotal = round2(Math.max(0, S0 - clampedR));

  const discReductionCum = D0 > 0 ? round2(ratio * D0) : 0;
  const remDiscount = round2(Math.max(0, D0 - discReductionCum));

  const couponReductionCum = C0 > 0 ? round2(ratio * C0) : 0;
  const remCoupon = round2(Math.max(0, C0 - couponReductionCum));
  const remSplit = splitCouponAmountProportional(
    remCoupon,
    beforeGstCouponAmount,
    afterGstCouponAmount,
    deductionMode
  );

  const remTaxable = round2(Math.max(0, remSubtotal - remDiscount - remSplit.beforeGst));
  const remTax = round2(remTaxable * (taxPercentage / 100));
  const remTotalInclGst = round2(remTaxable + remTax);
  const remPreRound = round2(Math.max(0, remTotalInclGst - remSplit.afterGst));
  const roEnabled = Boolean(roundOffSettings && roundOffSettings.enabled);
  const ro = computeRoundOff(remPreRound, roundOffSettings || { enabled: false });

  return {
    subtotal: remSubtotal,
    discount_amount: remDiscount,
    coupon_amount: remCoupon,
    taxable_subtotal: remTaxable,
    tax_amount: remTax,
    total_incl_gst: remTotalInclGst,
    ...(roEnabled
      ? {
          original_amount: ro.original_amount,
          round_off_amount: ro.round_off_amount,
          payable_amount: ro.payable_amount,
        }
      : {}),
    final_total: ro.payable_amount,
  };
}

function diffSummary(higher, lower, includeRoundOff = null) {
  const hasRo =
    includeRoundOff !== null
      ? Boolean(includeRoundOff)
      : higher.round_off_amount !== undefined ||
        lower.round_off_amount !== undefined ||
        higher.payable_amount !== undefined ||
        lower.payable_amount !== undefined;
  const hOrig = higher.original_amount ?? higher.final_total ?? 0;
  const lOrig = lower.original_amount ?? lower.final_total ?? 0;
  const hPay = higher.payable_amount ?? higher.final_total ?? 0;
  const lPay = lower.payable_amount ?? lower.final_total ?? 0;
  const hRo = higher.round_off_amount ?? 0;
  const lRo = lower.round_off_amount ?? 0;
  return {
    subtotal: round2(higher.subtotal - lower.subtotal),
    discount_amount: round2(higher.discount_amount - lower.discount_amount),
    coupon_amount: round2(higher.coupon_amount - lower.coupon_amount),
    taxable_subtotal: round2(higher.taxable_subtotal - lower.taxable_subtotal),
    tax_amount: round2(higher.tax_amount - lower.tax_amount),
    total_incl_gst: round2(higher.total_incl_gst - lower.total_incl_gst),
    ...(hasRo
      ? {
          original_amount: round2(hOrig - lOrig),
          round_off_amount: round2(hRo - lRo),
          payable_amount: round2(hPay - lPay),
        }
      : {}),
    final_total: round2(hPay - lPay),
  };
}

function parseJsonSafe(raw, fallback = null) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_) {
      return fallback;
    }
  }
  return fallback;
}

function normalizeTaxBreakdownArray(raw) {
  const arr = parseJsonSafe(raw, null);
  if (!Array.isArray(arr)) return [];
  const merged = new Map();
  for (const entry of arr) {
    if (!entry || typeof entry !== 'object') continue;
    const rawTid = entry.tax_id ?? entry.id;
    const taxId =
      rawTid !== undefined && rawTid !== null && String(rawTid).trim() !== '' && Number(rawTid) > 0
        ? parseInt(rawTid, 10)
        : null;
    const name = String(entry.name || 'Tax').trim() || 'Tax';
    const pct = Math.round(((Number(entry.percentage) || 0) + Number.EPSILON) * 10000) / 10000;
    const isPw = entry.tax_source === 'product_wise';
    const prefix = isPw ? 'pw:' : '';
    const key = taxId !== null ? `${prefix}id:${taxId}` : `${prefix}name:${name.toLowerCase()}:${pct}`;
    if (!merged.has(key)) {
      merged.set(key, {
        tax_id: taxId,
        name,
        percentage: pct,
        taxable_amount: round2(Number(entry.taxable_amount) || 0),
        tax_amount: round2(Number(entry.tax_amount ?? entry.refunded_tax_amount ?? 0)),
        ...(entry.is_default ? { is_default: true } : {}),
        ...(entry.tax_source ? { tax_source: entry.tax_source } : {}),
        ...(entry.product_tax_type ? { product_tax_type: entry.product_tax_type } : {}),
        ...(entry.tax_group_id ? { tax_group_id: entry.tax_group_id } : {}),
        ...(entry.tax_group_name ? { tax_group_name: entry.tax_group_name } : {}),
      });
    } else {
      const ex = merged.get(key);
      ex.taxable_amount = round2(ex.taxable_amount + (Number(entry.taxable_amount) || 0));
      ex.tax_amount = round2(ex.tax_amount + (Number(entry.tax_amount ?? entry.refunded_tax_amount ?? 0)));
    }
  }
  return Array.from(merged.values());
}

function taxComponentKey(entry) {
  const prefix = entry?.tax_source === 'product_wise' ? 'pw:' : '';
  const taxId =
    entry?.tax_id !== undefined && entry?.tax_id !== null && Number(entry.tax_id) > 0
      ? parseInt(entry.tax_id, 10)
      : null;
  if (taxId !== null) return `${prefix}id:${taxId}`;
  const name = String(entry?.name || 'Tax').trim().toLowerCase() || 'tax';
  const pct = Math.round(((Number(entry?.percentage) || 0) + Number.EPSILON) * 10000) / 10000;
  return `${prefix}name:${name}:${pct}`;
}

function scaleTaxBreakdownProportional(baseBreakdown = [], ratio = 0, targetSumOverride = null) {
  if (!Array.isArray(baseBreakdown) || baseBreakdown.length === 0) return [];
  const totalBase = round2(baseBreakdown.reduce((s, c) => s + (Number(c.tax_amount) || 0), 0));
  const rawTarget =
    targetSumOverride !== null && targetSumOverride !== undefined
      ? round2(Math.max(0, targetSumOverride))
      : round2(Math.max(0, totalBase * ratio));
  if (rawTarget <= 0 || totalBase <= 0) {
    return baseBreakdown.map((c) => ({ ...c, tax_amount: 0 }));
  }

  const targetPaise = Math.round(rawTarget * 100);
  const weightPaise = baseBreakdown.map((c) => Math.max(0, Math.round(round2(c.tax_amount) * 100)));
  const totalWeight = weightPaise.reduce((s, v) => s + v, 0);
  if (totalWeight <= 0) {
    return baseBreakdown.map((c) => ({ ...c, tax_amount: 0 }));
  }

  const floors = new Array(baseBreakdown.length);
  const rems = new Array(baseBreakdown.length);
  let used = 0;
  for (let i = 0; i < baseBreakdown.length; i++) {
    const prod = targetPaise * weightPaise[i];
    const fl = Math.trunc(prod / totalWeight);
    floors[i] = fl;
    rems[i] = prod % totalWeight;
    used += fl;
  }
  const leftover = targetPaise - used;
  if (leftover > 0) {
    const order = Array.from({ length: baseBreakdown.length }, (_, i) => i).sort((a, b) =>
      rems[b] !== rems[a] ? rems[b] - rems[a] : a - b
    );
    for (let k = 0; k < leftover && k < order.length; k++) {
      floors[order[k]] += 1;
    }
  }
  return baseBreakdown.map((c, idx) => ({
    ...c,
    tax_amount: round2(floors[idx] / 100),
  }));
}

function subtractTaxBreakdowns(higher = [], lower = []) {
  const lowerMap = new Map();
  for (const item of lower || []) {
    const key = taxComponentKey(item);
    lowerMap.set(key, (lowerMap.get(key) || 0) + (Number(item.tax_amount) || 0));
  }
  return (higher || []).map((item) => {
    const key = taxComponentKey(item);
    const sub = round2(lowerMap.get(key) || 0);
    return {
      ...item,
      tax_amount: round2(Math.max(0, (Number(item.tax_amount) || 0) - sub)),
    };
  });
}

function computeMultiTaxRefundDetails({
  order,
  original,
  prevAlreadyAllRefunded,
  nowAllRefunded,
  previousRemaining,
  newRemainingBase,
  refundItems = null,
}) {
  const origBreakdown = normalizeTaxBreakdownArray(order.tax_breakdown);
  if (origBreakdown.length === 0) return null;

  const storedPrevRefundedBreakdown = normalizeTaxBreakdownArray(order.refunded_tax_breakdown);
  let alreadyRefundedBreakdown;
  if (storedPrevRefundedBreakdown.length > 0) {
    const prevMap = new Map(storedPrevRefundedBreakdown.map((x) => [taxComponentKey(x), x.tax_amount]));
    alreadyRefundedBreakdown = origBreakdown.map((orig) => ({
      ...orig,
      tax_amount: clamp(round2(prevMap.get(taxComponentKey(orig)) || 0), 0, orig.tax_amount),
    }));
  } else if (prevAlreadyAllRefunded) {
    alreadyRefundedBreakdown = origBreakdown.map((orig) => ({ ...orig }));
  } else {
    const prevRefTaxTotal = clamp(round2(Number(order.refunded_tax_amount) || 0), 0, original.tax_amount);
    alreadyRefundedBreakdown =
      prevRefTaxTotal > 0
        ? scaleTaxBreakdownProportional(origBreakdown, 0, prevRefTaxTotal)
        : origBreakdown.map((orig) => ({ ...orig, tax_amount: 0 }));
  }

  const prevRemainingBreakdown = subtractTaxBreakdowns(origBreakdown, alreadyRefundedBreakdown);
  const prevRemTaxSum = round2(prevRemainingBreakdown.reduce((s, c) => s + c.tax_amount, 0));

  const reqItems = Array.isArray(refundItems) ? refundItems : [];
  const orderItems = Array.isArray(order.items) ? order.items : [];
  const itemTaxRefundsByOrderItemId = {};

  const hasProductWiseSnapshot =
    origBreakdown.some((x) => x?.tax_source === 'product_wise') ||
    orderItems.some((oi) => {
      const snap = parseJsonSafe(oi?.tax_breakdown, null);
      if (!snap) return false;
      if (snap.source === 'product_wise' || snap.product_tax_enabled) return true;
      const taxesArr = Array.isArray(snap.taxes) ? snap.taxes : (Array.isArray(snap) ? snap : []);
      return taxesArr.some((t) => t?.tax_source === 'product_wise');
    });

  if (hasProductWiseSnapshot && reqItems.length > 0 && orderItems.length > 0) {
    const orderItemById = new Map();
    for (const oi of orderItems) {
      if (oi && oi.id != null) orderItemById.set(Number(oi.id), oi);
    }

    const accumCurrentByKey = new Map();
    let allReqHaveSnapshot = true;
    let processedAnyItem = false;

    for (const ri of reqItems) {
      const oiId = Number(ri.order_item_id ?? ri.id);
      const refQty = parseInt(ri.refund_quantity ?? ri.refund_qty ?? ri.quantity ?? 0, 10) || 0;
      if (!oiId || refQty <= 0) continue;
      const oi = orderItemById.get(oiId);
      const parsedSnap = parseJsonSafe(oi?.tax_breakdown, null);
      const snapTaxes = Array.isArray(parsedSnap?.taxes)
        ? parsedSnap.taxes
        : Array.isArray(parsedSnap)
          ? parsedSnap
          : null;
      if (!oi || !snapTaxes) {
        allReqHaveSnapshot = false;
        break;
      }

      const origQty = Math.max(1, parseInt(oi.quantity, 10) || 1);
      const alreadyRefQty = Math.min(origQty, Math.max(0, parseInt(oi.refunded_quantity, 10) || 0));
      const remainingQtyBefore = Math.max(0, origQty - alreadyRefQty);
      const clampedQty = Math.min(refQty, remainingQtyBefore);
      if (clampedQty <= 0) continue;
      processedAnyItem = true;

      const parsedPrevItemRef = parseJsonSafe(oi.refunded_tax_breakdown, []);
      const prevItemRefMap = new Map();
      if (Array.isArray(parsedPrevItemRef)) {
        for (const p of parsedPrevItemRef) {
          prevItemRefMap.set(taxComponentKey(p), round2(Number(p.tax_amount) || 0));
        }
      }

      const isFinalItemUnits = clampedQty >= remainingQtyBefore;
      const itemRefundTaxes = [];

      for (const t of snapTaxes) {
        const key = taxComponentKey(t);
        const origItemTaxAmt = round2(Math.max(0, Number(t.tax_amount) || 0));
        const prevItemTaxAmt = clamp(round2(prevItemRefMap.get(key) || 0), 0, origItemTaxAmt);
        const remItemTaxAmt = round2(Math.max(0, origItemTaxAmt - prevItemTaxAmt));
        const refAmt = isFinalItemUnits
          ? remItemTaxAmt
          : clamp(round2((origItemTaxAmt * clampedQty) / origQty), 0, remItemTaxAmt);

        accumCurrentByKey.set(key, round2((accumCurrentByKey.get(key) || 0) + refAmt));
        itemRefundTaxes.push({
          tax_id: t.tax_id ?? null,
          name: String(t.name || 'Tax').trim(),
          percentage: Number(t.percentage) || 0,
          tax_amount: refAmt,
          ...(t.tax_source ? { tax_source: t.tax_source } : {}),
        });
      }

      itemTaxRefundsByOrderItemId[oiId] = {
        total_tax_amount: round2(itemRefundTaxes.reduce((s, x) => s + x.tax_amount, 0)),
        taxes: itemRefundTaxes,
      };
    }

    if (allReqHaveSnapshot && processedAnyItem) {
      const currentReductionBreakdown = origBreakdown.map((orig, idx) => {
        const key = taxComponentKey(orig);
        const remCap = prevRemainingBreakdown[idx].tax_amount;
        return {
          ...orig,
          tax_amount: clamp(round2(accumCurrentByKey.get(key) || 0), 0, remCap),
        };
      });
      const curTaxSum = round2(currentReductionBreakdown.reduce((s, c) => s + c.tax_amount, 0));
      const newRemainingBreakdown = subtractTaxBreakdowns(prevRemainingBreakdown, currentReductionBreakdown);
      const remTaxSum = round2(newRemainingBreakdown.reduce((s, c) => s + c.tax_amount, 0));
      const cumulativeBreakdown = origBreakdown.map((orig, idx) => ({
        ...orig,
        tax_amount: round2(alreadyRefundedBreakdown[idx].tax_amount + currentReductionBreakdown[idx].tax_amount),
      }));

      return {
        usedItemSnapshots: true,
        origBreakdown,
        alreadyRefundedBreakdown,
        prevRemainingBreakdown,
        currentReductionBreakdown,
        newRemainingBreakdown,
        cumulativeBreakdown,
        prevRemTaxSum,
        curTaxSum,
        remTaxSum,
        itemTaxRefundsByOrderItemId,
      };
    }
  }

  const newRemainingBreakdown = nowAllRefunded
    ? origBreakdown.map((orig) => ({ ...orig, tax_amount: 0 }))
    : previousRemaining.subtotal > 0 && newRemainingBase.subtotal < previousRemaining.subtotal
      ? scaleTaxBreakdownProportional(
          prevRemainingBreakdown,
          newRemainingBase.subtotal / previousRemaining.subtotal
        )
      : prevRemainingBreakdown.map((x) => ({ ...x }));

  const currentReductionBreakdown = subtractTaxBreakdowns(prevRemainingBreakdown, newRemainingBreakdown);
  const cumulativeBreakdown = subtractTaxBreakdowns(origBreakdown, newRemainingBreakdown);
  const remTaxSum = round2(newRemainingBreakdown.reduce((s, c) => s + c.tax_amount, 0));
  const curTaxSum = round2(currentReductionBreakdown.reduce((s, c) => s + c.tax_amount, 0));

  return {
    usedItemSnapshots: false,
    origBreakdown,
    alreadyRefundedBreakdown,
    prevRemainingBreakdown,
    currentReductionBreakdown,
    newRemainingBreakdown,
    cumulativeBreakdown,
    prevRemTaxSum,
    curTaxSum,
    remTaxSum,
    itemTaxRefundsByOrderItemId,
  };
}

/**
 * Computes full proportional refund breakdown for an order given:
 *  - existing order record (with original totals + cumulative refunded_* columns)
 *  - `currentRefundSubtotal`: product value being refunded right now (0 for preview-only)
 *  - `isAllRefunded`: true if after this refund zero quantities remain across all items
 *  - `refundItems`: optional array of selected refund line items for per-item multi-tax calculation
 */
function computeOrderRefundSnapshot(order = {}, options = {}) {
  const {
    currentRefundSubtotal = 0,
    isAllRefunded = false,
    refundItems = null,
    roundOffSettings = null,
  } = options || {};
  const {
    deductionMode,
    taxPercentage,
    beforeGstCouponAmount: origBeforeCoupon = 0,
    afterGstCouponAmount: origAfterCoupon = 0,
    summary: original,
  } = extractOriginalSummary(order);
  const roSettings = resolveOrderRoundOffSettings(order, roundOffSettings);
  const hasRoundOffSummary = Boolean(roSettings.enabled) || original.round_off_amount !== undefined;
  const normalizedOriginal = hasRoundOffSummary
    ? {
        ...original,
        original_amount: original.original_amount ?? original.final_total,
        round_off_amount: original.round_off_amount ?? 0,
        payable_amount: original.payable_amount ?? original.final_total,
      }
    : original;

  const prevRefSub = clamp(round2(Number(order.refunded_subtotal) || 0), 0, normalizedOriginal.subtotal);
  const prevAlreadyAllRefunded =
    order.refund_status === 'Fully Refunded' ||
    (normalizedOriginal.subtotal > 0 && prevRefSub >= normalizedOriginal.subtotal - 0.001);

  // Remaining state before the current refund action (computed from Original @ prevRefSub)
  let formulaPrevRemaining = computeRemainingSummaryAt({
    original: normalizedOriginal,
    taxPercentage,
    deductionMode,
    beforeGstCouponAmount: origBeforeCoupon,
    afterGstCouponAmount: origAfterCoupon,
    refundedSubtotal: prevRefSub,
    isAllRefunded: prevAlreadyAllRefunded,
    roundOffSettings: roSettings,
  });

  // Stored cumulative columns on `orders` (used to stay consistent if any legacy pre-migration
  // partial refund existed with slightly different stored values)
  const hasPrevRefund = prevRefSub > 0.001 || (Number(order.total_refunded_amount) || 0) > 0.001;
  const storedPrevCum = hasPrevRefund
    ? {
        subtotal: prevRefSub,
        discount_amount: clamp(round2(Number(order.refunded_discount_amount) || 0), 0, normalizedOriginal.discount_amount),
        coupon_amount: clamp(round2(Number(order.refunded_coupon_amount) || 0), 0, normalizedOriginal.coupon_amount),
        tax_amount: clamp(round2(Number(order.refunded_tax_amount) || 0), 0, normalizedOriginal.tax_amount),
        final_total: clamp(round2(Number(order.total_refunded_amount) || 0), 0, normalizedOriginal.final_total),
      }
    : {
        subtotal: 0,
        discount_amount: 0,
        coupon_amount: 0,
        tax_amount: 0,
        final_total: 0,
      };

  const curSub = round2(Math.max(0, Number(currentRefundSubtotal) || 0));
  const cumulativeSubtotal = clamp(round2(prevRefSub + curSub), 0, normalizedOriginal.subtotal);
  const nowAllRefunded =
    isAllRefunded ||
    prevAlreadyAllRefunded ||
    (normalizedOriginal.subtotal > 0 && cumulativeSubtotal >= normalizedOriginal.subtotal - 0.001);

  const prelimNewRemaining =
    curSub <= 0.0001 && !isAllRefunded
      ? formulaPrevRemaining
      : computeRemainingSummaryAt({
          original: normalizedOriginal,
          taxPercentage,
          deductionMode,
          beforeGstCouponAmount: origBeforeCoupon,
          afterGstCouponAmount: origAfterCoupon,
          refundedSubtotal: cumulativeSubtotal,
          isAllRefunded: nowAllRefunded,
          roundOffSettings: roSettings,
        });

  // Multi-tax override using stored order/order_item snapshots when order.tax_breakdown is present
  const multiTax = computeMultiTaxRefundDetails({
    order,
    original: normalizedOriginal,
    deductionMode,
    prevAlreadyAllRefunded,
    nowAllRefunded,
    previousRemaining: formulaPrevRemaining,
    newRemainingBase: prelimNewRemaining,
    refundItems,
  });

  const rebuildSummaryWithTax = (baseSum, taxAmt, isZero = false) => {
    if (isZero) {
      return {
        subtotal: 0,
        discount_amount: 0,
        coupon_amount: 0,
        taxable_subtotal: 0,
        tax_amount: 0,
        total_incl_gst: 0,
        ...(hasRoundOffSummary ? { original_amount: 0, round_off_amount: 0, payable_amount: 0 } : {}),
        final_total: 0,
      };
    }
    const inclGst = round2(baseSum.taxable_subtotal + taxAmt);
    const cSplit = splitCouponAmountProportional(
      baseSum.coupon_amount,
      origBeforeCoupon,
      origAfterCoupon,
      deductionMode
    );
    const preRo = round2(Math.max(0, inclGst - cSplit.afterGst));
    const ro = computeRoundOff(preRo, roSettings);
    return {
      ...baseSum,
      tax_amount: taxAmt,
      total_incl_gst: inclGst,
      ...(hasRoundOffSummary
        ? {
            original_amount: ro.original_amount,
            round_off_amount: ro.round_off_amount,
            payable_amount: ro.payable_amount,
          }
        : {}),
      final_total: ro.payable_amount,
    };
  };

  if (multiTax && !prevAlreadyAllRefunded) {
    formulaPrevRemaining = prevRefSub <= 0.0001
      ? { ...normalizedOriginal }
      : rebuildSummaryWithTax(formulaPrevRemaining, multiTax.prevRemTaxSum, false);
  }

  // Detect whether stored prior refund matches the proportional formula (within 2 cents)
  // vs an older pre-enhancement partial refund that lacked `refunded_coupon_amount`.
  const formulaPrevCum = diffSummary(normalizedOriginal, formulaPrevRemaining, hasRoundOffSummary);
  const storedMatchesFormula =
    !hasPrevRefund ||
    (Math.abs(storedPrevCum.final_total - formulaPrevCum.final_total) <= 0.02 &&
      Math.abs(storedPrevCum.coupon_amount - formulaPrevCum.coupon_amount) <= 0.02);

  let effectivePrevRemaining;
  if (storedMatchesFormula) {
    effectivePrevRemaining = formulaPrevRemaining;
  } else if (prevAlreadyAllRefunded) {
    effectivePrevRemaining = rebuildSummaryWithTax({}, 0, true);
  } else {
    const remSub = round2(Math.max(0, normalizedOriginal.subtotal - storedPrevCum.subtotal));
    const remDisc = round2(Math.max(0, normalizedOriginal.discount_amount - storedPrevCum.discount_amount));
    const remCoup = round2(Math.max(0, normalizedOriginal.coupon_amount - storedPrevCum.coupon_amount));
    const remCoupSplit = splitCouponAmountProportional(
      remCoup,
      origBeforeCoupon,
      origAfterCoupon,
      deductionMode
    );
    const remTax = multiTax
      ? multiTax.prevRemTaxSum
      : round2(Math.max(0, normalizedOriginal.tax_amount - storedPrevCum.tax_amount));
    const remTaxable = round2(Math.max(0, remSub - remDisc - remCoupSplit.beforeGst));
    const remInclGst = round2(remTaxable + remTax);
    const remPreRo = round2(Math.max(0, remInclGst - remCoupSplit.afterGst));
    const remRo = computeRoundOff(remPreRo, roSettings);
    const remFinalFallback = round2(Math.max(0, normalizedOriginal.final_total - storedPrevCum.final_total));
    effectivePrevRemaining = {
      subtotal: remSub,
      discount_amount: remDisc,
      coupon_amount: remCoup,
      taxable_subtotal: remTaxable,
      tax_amount: remTax,
      total_incl_gst: remInclGst,
      ...(hasRoundOffSummary
        ? {
            original_amount: remRo.original_amount,
            round_off_amount: roSettings.enabled ? remRo.round_off_amount : 0,
            payable_amount: roSettings.enabled ? remRo.payable_amount : remFinalFallback,
          }
        : {}),
      final_total: roSettings.enabled ? remRo.payable_amount : remFinalFallback,
    };
  }

  const effectiveAlreadyRefunded = diffSummary(normalizedOriginal, effectivePrevRemaining, hasRoundOffSummary);

  const effectiveNewRemaining =
    curSub <= 0.0001 && !isAllRefunded
      ? effectivePrevRemaining
      : multiTax
        ? rebuildSummaryWithTax(prelimNewRemaining, nowAllRefunded ? 0 : multiTax.remTaxSum, nowAllRefunded)
        : prelimNewRemaining;

  const effectiveCumulativeRefunded = diffSummary(normalizedOriginal, effectiveNewRemaining, hasRoundOffSummary);

  // Current transaction delta = effectivePrevRemaining - effectiveNewRemaining
  // Guaranteed: sum(deltas) === original when fully refunded, no duplicate deductions!
  const currentReduction =
    curSub <= 0.0001 && !isAllRefunded
      ? {
          subtotal: 0,
          discount_amount: 0,
          coupon_amount: 0,
          taxable_subtotal: 0,
          tax_amount: 0,
          total_incl_gst: 0,
          ...(hasRoundOffSummary ? { original_amount: 0, round_off_amount: 0, payable_amount: 0 } : {}),
          final_total: 0,
        }
      : {
          subtotal: round2(Math.max(0, effectivePrevRemaining.subtotal - effectiveNewRemaining.subtotal)),
          discount_amount: round2(
            Math.max(0, effectivePrevRemaining.discount_amount - effectiveNewRemaining.discount_amount)
          ),
          coupon_amount: round2(
            Math.max(0, effectivePrevRemaining.coupon_amount - effectiveNewRemaining.coupon_amount)
          ),
          taxable_subtotal: round2(
            Math.max(0, effectivePrevRemaining.taxable_subtotal - effectiveNewRemaining.taxable_subtotal)
          ),
          tax_amount: round2(Math.max(0, effectivePrevRemaining.tax_amount - effectiveNewRemaining.tax_amount)),
          total_incl_gst: round2(
            Math.max(0, effectivePrevRemaining.total_incl_gst - effectiveNewRemaining.total_incl_gst)
          ),
          ...(hasRoundOffSummary
            ? {
                original_amount: round2(
                  Math.max(
                    0,
                    (effectivePrevRemaining.original_amount ?? effectivePrevRemaining.final_total) -
                      (effectiveNewRemaining.original_amount ?? effectiveNewRemaining.final_total)
                  )
                ),
                round_off_amount: round2(
                  (effectivePrevRemaining.round_off_amount ?? 0) -
                    (effectiveNewRemaining.round_off_amount ?? 0)
                ),
                payable_amount: round2(
                  Math.max(
                    0,
                    (effectivePrevRemaining.payable_amount ?? effectivePrevRemaining.final_total) -
                      (effectiveNewRemaining.payable_amount ?? effectiveNewRemaining.final_total)
                  )
                ),
              }
            : {}),
          final_total: round2(
            Math.max(
              0,
              (effectivePrevRemaining.payable_amount ?? effectivePrevRemaining.final_total) -
                (effectiveNewRemaining.payable_amount ?? effectiveNewRemaining.final_total)
            )
          ),
        };

  return {
    deduction_mode: deductionMode,
    tax_percentage: taxPercentage,
    round_off_enabled: roSettings.enabled,
    round_off_type: roSettings.enabled ? roSettings.type : null,
    round_off_value: roSettings.value,
    original: normalizedOriginal,
    already_refunded: effectiveAlreadyRefunded,
    previous_remaining: effectivePrevRemaining,
    current_reduction: currentReduction,
    new_remaining: effectiveNewRemaining,
    cumulative_refunded: effectiveCumulativeRefunded,
    ...(multiTax
      ? {
          original_tax_breakdown: multiTax.origBreakdown,
          already_refunded_tax_breakdown: multiTax.alreadyRefundedBreakdown,
          previous_remaining_tax_breakdown: multiTax.prevRemainingBreakdown,
          current_reduction_tax_breakdown:
            curSub <= 0.0001 && !isAllRefunded
              ? multiTax.origBreakdown.map((orig) => ({ ...orig, tax_amount: 0 }))
              : multiTax.currentReductionBreakdown,
          new_remaining_tax_breakdown:
            curSub <= 0.0001 && !isAllRefunded
              ? multiTax.prevRemainingBreakdown
              : multiTax.newRemainingBreakdown,
          cumulative_refunded_tax_breakdown:
            curSub <= 0.0001 && !isAllRefunded
              ? multiTax.alreadyRefundedBreakdown
              : multiTax.cumulativeBreakdown,
          item_tax_refunds: multiTax.itemTaxRefundsByOrderItemId,
        }
      : {
          original_tax_breakdown: [],
          already_refunded_tax_breakdown: [],
          previous_remaining_tax_breakdown: [],
          current_reduction_tax_breakdown: [],
          new_remaining_tax_breakdown: [],
          cumulative_refunded_tax_breakdown: [],
          item_tax_refunds: {},
        }),
  };
}

module.exports = {
  round2,
  resolveDeductionMode,
  extractOriginalSummary,
  computeRemainingSummaryAt,
  computeOrderRefundSnapshot,
  normalizeTaxBreakdownArray,
  scaleTaxBreakdownProportional,
  taxComponentKey,
};

