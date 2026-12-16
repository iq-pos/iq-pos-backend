const db = require('../config/db');
const { emitToBusiness } = require('../socket');
const {
  extractRawLocationId,
  isAllLocationsToken,
  buildLocationFilterSql,
  buildOptionalLocationFilterSql,
  validateLocationIdsForBusiness,
  getDefaultLocationForBusiness,
} = require('../utils/locationValidator');

const round2 = (num) => Math.round((Number(num || 0) + Number.EPSILON) * 100) / 100;

// In-memory cache for fast, zero-query shift checks: Map<`${businessId}:${locationId}`, { shiftId: number, status: 'Open', updatedAt: number }>
const activeShiftCache = new Map();

function resolveBusinessId(req) {
  const b = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.query.business_id || req.body?.business_id;
  return b ? String(b).trim() : null;
}

function buildShiftCacheKey(businessId, locationId = null) {
  const key = String(businessId).trim();
  const locNum = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
    ? Number(locationId)
    : 'default';
  return `${key}:${locNum}`;
}

function getActiveShiftFromCache(businessId, locationId = null) {
  if (!businessId) return null;
  const entry = activeShiftCache.get(buildShiftCacheKey(businessId, locationId));
  if (entry && entry.status === 'Open' && entry.shiftId > 0) {
    return entry.shiftId;
  }
  return null;
}

function setActiveShiftInCache(businessId, shiftId, locationId = null) {
  if (!businessId) return;
  const cacheKey = buildShiftCacheKey(businessId, locationId);
  if (shiftId && Number(shiftId) > 0) {
    activeShiftCache.set(cacheKey, { shiftId: Number(shiftId), status: 'Open', updatedAt: Date.now() });
  } else {
    activeShiftCache.delete(cacheKey);
  }
}

async function resolveShiftWriteLocation(req, businessId, runner, { terminalRow = null, shiftRow = null, requireActive = false } = {}) {
  const rawExplicit = extractRawLocationId(req);
  if (isAllLocationsToken(rawExplicit)) {
    return {
      valid: false,
      statusCode: 400,
      message: 'Please select a specific location before performing cash shift operations.',
    };
  }

  let explicitLocId = null;
  if (rawExplicit !== null && rawExplicit !== undefined && String(rawExplicit).trim() !== '') {
    const check = await validateLocationIdsForBusiness(businessId, rawExplicit, {
      runner,
      requireActive,
      user: req.user,
    });
    if (!check.valid) return check;
    explicitLocId = check.locationIds[0];
  }

  if (terminalRow?.location_id && explicitLocId && Number(terminalRow.location_id) !== explicitLocId) {
    return {
      valid: false,
      statusCode: 400,
      message: 'Selected terminal belongs to a different business location.',
    };
  }

  if (shiftRow?.location_id && explicitLocId && Number(shiftRow.location_id) !== explicitLocId) {
    return {
      valid: false,
      statusCode: 403,
      message: 'Cash shift belongs to a different business location.',
    };
  }

  if (terminalRow?.location_id && shiftRow?.location_id && Number(terminalRow.location_id) !== Number(shiftRow.location_id)) {
    return {
      valid: false,
      statusCode: 400,
      message: 'Terminal and cash shift belong to different business locations.',
    };
  }

  let resolvedLocId = shiftRow?.location_id || terminalRow?.location_id || explicitLocId || req.locationId || null;
  if (!resolvedLocId) {
    const defaultLoc = await getDefaultLocationForBusiness(businessId, runner);
    resolvedLocId = defaultLoc ? defaultLoc.id : null;
  }
  if (!resolvedLocId) {
    return {
      valid: false,
      statusCode: 400,
      message: 'No business location configured for this cash shift.',
    };
  }

  const finalCheck = await validateLocationIdsForBusiness(businessId, resolvedLocId, {
    runner,
    requireActive,
    user: req.user,
  });
  if (!finalCheck.valid) return finalCheck;

  return {
    valid: true,
    locationId: finalCheck.locationIds[0],
  };
}

/**
 * Build SQL predicate scoping orders/order_refunds to a single shift without
 * leaking unlinked orders across shift boundaries.
 * Optionally restricts to a single terminal when options.terminalId is given.
 */
function buildShiftScope(shift, options = {}) {
  const shiftId = shift.id;
  const businessId = String(shift.business_id || '').trim();
  const openedAt = shift.opened_at;
  const isClosed = shift.status === 'Closed' && shift.closed_at != null;
  const hasLoc = shift.location_id !== undefined && shift.location_id !== null && Number.isFinite(Number(shift.location_id));
  const locSql = hasLoc ? ' AND location_id = ?' : '';

  const baseClause = isClosed
    ? `(cash_shift_id = ? OR (cash_shift_id IS NULL AND business_id = ?${locSql} AND created_at >= ? AND created_at <= ?))`
    : `(cash_shift_id = ? OR (cash_shift_id IS NULL AND business_id = ?${locSql} AND created_at >= ?))`;
  const baseParams = hasLoc
    ? (isClosed
      ? [shiftId, businessId, Number(shift.location_id), openedAt, shift.closed_at]
      : [shiftId, businessId, Number(shift.location_id), openedAt])
    : (isClosed
      ? [shiftId, businessId, openedAt, shift.closed_at]
      : [shiftId, businessId, openedAt]);

  if (options.terminalId != null) {
    return {
      clause: `(${baseClause} AND terminal_id = ?)`,
      params: [...baseParams, Number(options.terminalId)],
    };
  }
  return { clause: baseClause, params: baseParams };
}

/**
 * Dynamically calculate authoritative shift figures from completed orders,
 * completed refunds, and cash float movements.
 * When options.terminalId is supplied, all sales, refunds, float movements,
 * and expected drawer cash are scoped strictly to that terminal.
 */
async function computeShiftMetrics(runner, shift, options = {}) {
  const hasTerminalFilter = options.terminalId != null;
  const filterTerminalId = hasTerminalFilter ? Number(options.terminalId) : null;
  const scope = buildShiftScope(shift, hasTerminalFilter ? { terminalId: filterTerminalId } : {});

  // 1. Completed sales grouped by payment method (itemized via order_payments with legacy fallback)
  const [orderRows] = await runner.execute(
    `SELECT pm,
            SUM(order_count) AS order_count,
            COALESCE(SUM(total_amount), 0) AS total_amount
       FROM (
         -- Itemized payments recorded in order_payments (includes split tender and completed single payments)
         SELECT COALESCE(NULLIF(TRIM(op.payment_method), ''), 'Cash') AS pm,
                COUNT(DISTINCT o.id) AS order_count,
                COALESCE(SUM(op.amount), 0) AS total_amount
           FROM (
             SELECT id
               FROM orders
              WHERE ${scope.clause}
                AND order_status = 'Completed'
           ) o
           JOIN order_payments op ON op.order_id = o.id
          GROUP BY COALESCE(NULLIF(TRIM(op.payment_method), ''), 'Cash')

         UNION ALL

         -- Legacy completed orders without order_payments records
         SELECT COALESCE(NULLIF(TRIM(o.payment_method), ''), 'Cash') AS pm,
                COUNT(*) AS order_count,
                COALESCE(SUM(o.payable_amount), 0) AS total_amount
           FROM (
             SELECT id, payment_method, COALESCE(NULLIF(payable_amount, 0), grand_total) AS payable_amount
               FROM orders
              WHERE ${scope.clause}
                AND order_status = 'Completed'
           ) o
           LEFT JOIN order_payments op ON op.order_id = o.id
          WHERE op.id IS NULL
          GROUP BY COALESCE(NULLIF(TRIM(o.payment_method), ''), 'Cash')
       ) combined
      GROUP BY pm
      ORDER BY total_amount DESC`,
    [...scope.params, ...scope.params]
  );

  let cashSales = 0;
  let cashOrderCount = 0;
  let cardSales = 0;
  let cardOrderCount = 0;
  let upiSales = 0;
  let upiOrderCount = 0;
  let creditsSales = 0;
  let creditsOrderCount = 0;
  let pointsSales = 0;
  let pointsOrderCount = 0;
  let otherSales = 0;
  let otherOrderCount = 0;
  const paymentBreakdown = [];

  for (const row of orderRows) {
    const methodName = String(row.pm || 'Cash').trim();
    const pm = methodName.toLowerCase();
    const amt = round2(row.total_amount);
    const cnt = Number(row.order_count || 0);
    paymentBreakdown.push({
      payment_method: methodName,
      order_count: cnt,
      total_amount: amt,
    });

    if (pm === 'cash') {
      cashSales = round2(cashSales + amt);
      cashOrderCount += cnt;
    } else if (pm.includes('card')) {
      cardSales = round2(cardSales + amt);
      cardOrderCount += cnt;
    } else if (pm.includes('upi') || pm.includes('qr') || pm.includes('pay') || pm.includes('gpay')) {
      upiSales = round2(upiSales + amt);
      upiOrderCount += cnt;
    } else if (pm === 'credits' || pm === 'credit' || pm.includes('credit balance')) {
      creditsSales = round2(creditsSales + amt);
      creditsOrderCount += cnt;
    } else if (pm === 'points' || pm === 'point' || pm.includes('customer point') || pm.includes('loyalty point')) {
      pointsSales = round2(pointsSales + amt);
      pointsOrderCount += cnt;
    } else {
      otherSales = round2(otherSales + amt);
      otherOrderCount += cnt;
    }
  }

  // 2. Completed refunds grouped by refund payment destination (itemized via order_refund_payments with legacy fallback)
  const [refundRows] = await runner.execute(
    `SELECT COALESCE(NULLIF(TRIM(MAX(raw_pm)), ''), 'Cash') AS raw_pm,
            LOWER(TRIM(COALESCE(NULLIF(raw_pm, ''), 'Cash'))) AS pm,
            COUNT(DISTINCT refund_id) AS refund_count,
            COUNT(DISTINCT order_id) AS refunded_order_count,
            COALESCE(SUM(amount), 0) AS total_amount
       FROM (
         SELECT orp.refund_id,
                orp.order_id,
                COALESCE(NULLIF(TRIM(orp.refund_method), ''), 'Cash') AS raw_pm,
                orp.amount
           FROM (
             SELECT id
               FROM order_refunds
              WHERE ${scope.clause}
                AND refund_status = 'Completed'
           ) r
           JOIN order_refund_payments orp ON orp.refund_id = r.id
          WHERE orp.refund_status = 'Completed'

         UNION ALL

         SELECT r.id AS refund_id,
                r.order_id,
                COALESCE(NULLIF(TRIM(r.refund_payment_method), ''), 'Cash') AS raw_pm,
                r.refund_total_amount AS amount
           FROM (
             SELECT id, order_id, refund_payment_method, refund_total_amount
               FROM order_refunds
              WHERE ${scope.clause}
                AND refund_status = 'Completed'
           ) r
           LEFT JOIN order_refund_payments orp ON orp.refund_id = r.id
          WHERE orp.id IS NULL
       ) combined_refunds
      GROUP BY LOWER(TRIM(COALESCE(NULLIF(raw_pm, ''), 'Cash')))
      ORDER BY total_amount DESC`,
    [...scope.params, ...scope.params]
  );

  const [totalRefundedOrdersRow] = await runner.execute(
    `SELECT COUNT(DISTINCT order_id) AS total_refunded_orders
       FROM order_refunds
      WHERE ${scope.clause}
        AND refund_status = 'Completed'`,
    scope.params
  );
  const totalRefundedOrders = Number(totalRefundedOrdersRow[0]?.total_refunded_orders || 0);

  let cashRefunds = 0;
  let cashRefundCount = 0;
  let nonCashRefunds = 0;
  let nonCashRefundCount = 0;
  const refundBreakdown = [];

  for (const row of refundRows) {
    const rawName = String(row.raw_pm || 'Cash').trim();
    const pm = String(row.pm || rawName).toLowerCase();
    let displayName = rawName;
    if (pm === 'cash') displayName = 'Cash';
    else if (pm.includes('card')) displayName = rawName.toLowerCase().includes('credit') ? 'Card' : rawName;
    else if (pm === 'upi' || pm === 'gpay' || pm === 'phonepe' || pm === 'paytm') displayName = 'UPI';
    else if (pm === 'credits' || pm === 'credit' || pm.includes('credit balance')) displayName = 'Credits';
    else if (pm === 'points' || pm === 'point') displayName = 'Points';

    const amt = round2(row.total_amount);
    const cnt = Number(row.refund_count || 0);
    const ordCnt = Number(row.refunded_order_count || cnt);

    refundBreakdown.push({
      payment_method: displayName,
      refunded_order_count: ordCnt,
      refund_count: cnt,
      total_amount: amt,
    });

    if (pm === 'cash') {
      cashRefunds = round2(cashRefunds + amt);
      cashRefundCount += cnt;
    } else {
      nonCashRefunds = round2(nonCashRefunds + amt);
      nonCashRefundCount += cnt;
    }
  }

  const totalRefunds = round2(cashRefunds + nonCashRefunds);
  const totalRefundCount = cashRefundCount + nonCashRefundCount;

  // 3. Mid-shift cash movements
  const txWhere = hasTerminalFilter ? 'shift_id = ? AND terminal_id = ?' : 'shift_id = ?';
  const txParams = hasTerminalFilter ? [shift.id, filterTerminalId] : [shift.id];
  const [txRows] = await runner.execute(
    `SELECT transaction_type, COALESCE(SUM(amount), 0) AS total_amount, COUNT(*) AS tx_count
       FROM cash_float_transactions
      WHERE ${txWhere}
      GROUP BY transaction_type`,
    txParams
  );

  let cashIn = 0;
  let cashOut = 0;
  let openingFloatTx = 0;
  let movementCount = 0;
  for (const row of txRows) {
    const amt = round2(row.total_amount);
    const txCnt = Number(row.tx_count || 0);
    if (row.transaction_type !== 'Closing Count') {
      movementCount += txCnt;
    }
    if (row.transaction_type === 'Opening Float') {
      openingFloatTx = round2(openingFloatTx + amt);
    } else if (row.transaction_type === 'Cash In') {
      cashIn = round2(cashIn + amt);
    } else if (row.transaction_type === 'Cash Out' || row.transaction_type === 'Safe Drop') {
      cashOut = round2(cashOut + amt);
    }
  }

  const openingFloat = !hasTerminalFilter
    ? round2(shift.opening_float)
    : (Number(shift.terminal_id) === filterTerminalId
      ? round2(shift.opening_float)
      : openingFloatTx);

  const expectedCash = round2(
    openingFloat + cashIn - cashOut + cashSales - cashRefunds
  );

  let actualCash = null;
  let discrepancy = null;
  if (!hasTerminalFilter) {
    actualCash = shift.actual_cash != null ? round2(shift.actual_cash) : null;
    discrepancy = (shift.status === 'Closed' && actualCash !== null)
      ? round2(actualCash - expectedCash)
      : null;
  } else if (
    Number(shift.terminal_id) === filterTerminalId &&
    shift.status === 'Closed' &&
    shift.actual_cash != null
  ) {
    // Only attribute whole-drawer counted cash & discrepancy to Primary when no other terminal
    // contributed cash transactions/sales/refunds into this shared physical drawer.
    const wholeScope = buildShiftScope(shift);
    const [otherOrders] = await runner.execute(
      `SELECT COUNT(*) AS cnt FROM orders
        WHERE ${wholeScope.clause}
          AND order_status = 'Completed'
          AND (
            LOWER(TRIM(COALESCE(NULLIF(payment_method, ''), 'Cash'))) = 'cash'
            OR EXISTS (
              SELECT 1 FROM order_payments op
               WHERE op.order_id = orders.id
                 AND LOWER(TRIM(op.payment_method)) = 'cash'
            )
          )
          AND (terminal_id IS NULL OR terminal_id <> ?)`,
      [...wholeScope.params, filterTerminalId]
    );
    const [otherRefunds] = await runner.execute(
      `SELECT COUNT(*) AS cnt FROM order_refunds
        WHERE ${wholeScope.clause}
          AND refund_status = 'Completed'
          AND (
            LOWER(TRIM(COALESCE(NULLIF(refund_payment_method, ''), 'Cash'))) = 'cash'
            OR EXISTS (
              SELECT 1 FROM order_refund_payments orp
               WHERE orp.refund_id = order_refunds.id
                 AND orp.refund_status = 'Completed'
                 AND LOWER(TRIM(orp.refund_method)) = 'cash'
            )
          )
          AND (terminal_id IS NULL OR terminal_id <> ?)`,
      [...wholeScope.params, filterTerminalId]
    );
    const [otherTx] = await runner.execute(
      `SELECT COUNT(*) AS cnt FROM cash_float_transactions
        WHERE shift_id = ?
          AND transaction_type IN ('Cash In', 'Cash Out', 'Safe Drop')
          AND (terminal_id IS NULL OR terminal_id <> ?)`,
      [shift.id, filterTerminalId]
    );
    const hasOtherCashActivity =
      Number(otherOrders[0]?.cnt || 0) > 0 ||
      Number(otherRefunds[0]?.cnt || 0) > 0 ||
      Number(otherTx[0]?.cnt || 0) > 0;
    if (!hasOtherCashActivity) {
      actualCash = round2(shift.actual_cash);
      discrepancy = round2(actualCash - expectedCash);
    }
  }

  const grossSales = round2(cashSales + cardSales + upiSales + creditsSales + pointsSales + otherSales);
  const netSales = round2(grossSales - totalRefunds);
  const totalOrderCount = cashOrderCount + cardOrderCount + upiOrderCount + creditsOrderCount + pointsOrderCount + otherOrderCount;

  // 4. Discount, Coupon Breakdown & Z-Report Revenue Metrics (refund-adjusted)
  const [revenueRows] = await runner.execute(
    `SELECT ord.id,
            ord.payment_method,
            ord.split_payments,
            ord.subtotal,
            ord.discount_amount,
            ord.coupon_discount_amount,
            ord.tax_amount,
            ord.tax_percentage,
            ord.grand_total,
            ord.refund_status,
            ord.refunded_subtotal,
            ord.refunded_discount_amount,
            ord.refunded_coupon_amount,
            ord.refunded_tax_amount,
            ord.applied_coupon_id,
            ord.applied_coupon_code,
            ord.coupon_before_gst_amount,
            ord.coupon_after_gst_amount,
            ord.coupon_deduction_mode,
            ord.original_amount,
            ord.round_off_amount,
            ord.payable_amount,
            ord.round_off_enabled,
            ord.round_off_type,
            ord.round_off_value,
            ord.refunded_round_off_amount,
            ord.tax_breakdown,
            ord.refunded_tax_breakdown,
            scd.coupon_name AS scd_coupon_name,
            scd.coupon_code AS scd_coupon_code,
            scd.coupon_type AS scd_coupon_type,
            scd.actual_discount_amount AS scd_actual_discount_amount,
            c.coupon_name AS c_coupon_name,
            c.coupon_code AS c_coupon_code,
            c.coupon_type AS c_coupon_type
       FROM (
         SELECT id,
                payment_method,
                split_payments,
                subtotal,
                discount_amount,
                coupon_discount_amount,
                tax_amount,
                tax_percentage,
                grand_total,
                refund_status,
                refunded_subtotal,
                refunded_discount_amount,
                refunded_coupon_amount,
                refunded_tax_amount,
                applied_coupon_id,
                applied_coupon_code,
                coupon_before_gst_amount,
                coupon_after_gst_amount,
                coupon_deduction_mode,
                COALESCE(original_amount, 0) AS original_amount,
                COALESCE(round_off_amount, 0) AS round_off_amount,
                COALESCE(payable_amount, grand_total) AS payable_amount,
                round_off_enabled,
                round_off_type,
                round_off_value,
                COALESCE(refunded_round_off_amount, 0) AS refunded_round_off_amount,
                tax_breakdown,
                refunded_tax_breakdown
           FROM orders
          WHERE ${scope.clause}
            AND order_status = 'Completed'
       ) ord
       LEFT JOIN sales_coupon_details scd ON scd.sale_id = ord.id
       LEFT JOIN coupons c ON c.id = COALESCE(scd.coupon_id, ord.applied_coupon_id)`,
    scope.params
  );

  const { getBusinessRoundOffSettings } = require('../utils/roundOffCalculator');
  const shiftRoSettings = await getBusinessRoundOffSettings(runner, shift.business_id || null, shift.location_id || null);
  const zReportRevenue = computeZReportRevenueFromOrders(revenueRows, {
    roundOffSettings: shiftRoSettings,
  });

  return {
    opening_float: openingFloat,
    total_cash_in: cashIn,
    total_cash_out: cashOut,
    total_cash_sales: cashSales,
    total_cash_refunds: cashRefunds,
    total_card_sales: cardSales,
    total_upi_sales: upiSales,
    total_credits_sales: creditsSales,
    credits_order_count: creditsOrderCount,
    total_points_sales: pointsSales,
    points_order_count: pointsOrderCount,
    total_other_sales: otherSales,
    expected_cash: expectedCash,
    actual_cash: actualCash,
    discrepancy,
    cash_order_count: cashOrderCount,
    cash_refund_count: cashRefundCount,
    non_cash_refunds: nonCashRefunds,
    non_cash_refund_count: nonCashRefundCount,
    total_refunds: totalRefunds,
    total_refund_count: totalRefundCount,
    total_refunded_orders: totalRefundedOrders,
    refund_breakdown: refundBreakdown,
    card_order_count: cardOrderCount,
    upi_order_count: upiOrderCount,
    other_order_count: otherOrderCount,
    total_order_count: totalOrderCount,
    movement_count: movementCount,
    payment_breakdown: paymentBreakdown,
    gross_sales: grossSales,
    net_sales: netSales,
    credits: zReportRevenue.credits !== undefined ? zReportRevenue.credits : creditsSales,
    points: zReportRevenue.points !== undefined ? zReportRevenue.points : pointsSales,
    round_off: zReportRevenue.round_off,
    round_up: zReportRevenue.round_up,
    round_down: zReportRevenue.round_down,
    total_collection: zReportRevenue.total_collection,
    z_report_revenue: zReportRevenue,
  };
}

/**
 * Computes refund-adjusted Discount, Categorized Coupon Breakdown (without double counting),
 * GST, Gross Sales, Round Off, Round Up, Round Down, Net Sales (= Gross - Discount - Coupons, excl. GST),
 * and Total Collection (= Net Sales + GST + Round Off) from completed order rows.
 */
function computeZReportRevenueFromOrders(orderRows = [], options = {}) {
  const { roundOffSettings = null } = options || {};
  const { computeRoundOff, resolveOrderRoundOffSettings } = require('../utils/roundOffCalculator');
  const { allocateProportionalPaise } = require('../utils/couponValidator');

  // Group SQL rows by order id so multi-row sales_coupon_details joins count order financials once
  // while collecting every applied coupon row for bucket attribution.
  const orderGroups = [];
  const groupByOrderId = new Map();
  let anonymousIdx = 0;

  for (const row of orderRows) {
    const key = row.id != null ? `id:${row.id}` : `anon:${anonymousIdx++}`;
    let group = groupByOrderId.get(key);
    if (!group) {
      group = { ord: row, scdRows: [] };
      groupByOrderId.set(key, group);
      orderGroups.push(group);
    }
    const cName = row.scd_coupon_name ? String(row.scd_coupon_name).trim() : '';
    const cCode = row.scd_coupon_code ? String(row.scd_coupon_code).trim() : '';
    const cType = row.scd_coupon_type ? String(row.scd_coupon_type).trim() : '';
    const cAmt = Math.max(0, Number(row.scd_actual_discount_amount ?? 0));
    if (cName || cCode || cType || cAmt > 0) {
      group.scdRows.push({
        coupon_name: cName,
        coupon_code: cCode,
        coupon_type: cType,
        actual_discount_amount: round2(cAmt),
      });
    }
  }

  let revGrossSales = 0;
  let revDiscount = 0;
  let revCredits = 0;
  let revPoints = 0;
  let revGst = 0;
  let revProductBasedTax = 0;
  let revRoundUp = 0;
  let revRoundDown = 0;
  const taxBucket = new Map();

  const discountBucket = new Map();
  const promoBucket = new Map();
  const voucherBucket = new Map();

  const addToBucket = (bucketMap, rawTitle, amount) => {
    const title = String(rawTitle || '').trim() || 'Coupon';
    const key = title.toLowerCase();
    const existing = bucketMap.get(key) || { title, amount: 0 };
    existing.amount = round2(existing.amount + amount);
    bucketMap.set(key, existing);
  };

  for (const { ord, scdRows } of orderGroups) {

    const origSub = Math.max(0, Number(ord.subtotal || 0));
    const refSub = Math.max(0, Number(ord.refunded_subtotal || 0));
    const isFullyRefunded =
      String(ord.refund_status || '').trim() === 'Fully Refunded' ||
      (origSub > 0 && refSub >= origSub - 0.001);

    const remGross = isFullyRefunded ? 0 : round2(Math.max(0, origSub - refSub));

    const origDiscount = Math.max(0, Number(ord.discount_amount || 0));
    const refDiscount = Math.max(0, Number(ord.refunded_discount_amount || 0));
    const remDiscount = isFullyRefunded ? 0 : round2(Math.max(0, origDiscount - refDiscount));

    const origCoupon = Math.max(0, Number(ord.coupon_discount_amount || 0));
    const refCoupon = Math.max(0, Number(ord.refunded_coupon_amount || 0));
    const remCoupon = isFullyRefunded ? 0 : round2(Math.max(0, origCoupon - refCoupon));

    let origTax = 0;
    const rawTax = ord.tax_amount != null ? Number(ord.tax_amount) : null;
    const taxPct = ord.tax_percentage != null ? Number(ord.tax_percentage) : null;
    const grandTotal = Number(ord.grand_total || 0);
    const hasCoupon = ord.applied_coupon_id != null || origCoupon > 0;
    const baseAfterDiscount = Math.max(0, origSub - origDiscount);

    if (rawTax != null && !isNaN(rawTax)) {
      origTax = Math.max(0, rawTax);
    } else if (hasCoupon) {
      origTax = 0;
    } else if (taxPct != null && taxPct > 0) {
      origTax = round2(baseAfterDiscount * (taxPct / 100.0));
    } else if (grandTotal > baseAfterDiscount) {
      const excess = round2(grandTotal - baseAfterDiscount - Number(ord.round_off_amount || 0));
      origTax = Math.max(0, excess);
    }

    const refTax = Math.max(0, Number(ord.refunded_tax_amount || 0));
    const remTax = isFullyRefunded ? 0 : round2(Math.max(0, origTax - refTax));

    revGrossSales = round2(revGrossSales + remGross);
    revDiscount = round2(revDiscount + remDiscount);
    revGst = round2(revGst + remTax);

    // Aggregate individual tax breakdown (refund-adjusted from stored snapshots)
    if (!isFullyRefunded) {
      const {
        normalizeTaxBreakdownArray,
        scaleTaxBreakdownProportional,
        taxComponentKey,
      } = require('../utils/refundCalculator');
      const origTb = normalizeTaxBreakdownArray(ord.tax_breakdown);
      if (origTb.length > 0) {
        const storedRefTb = normalizeTaxBreakdownArray(ord.refunded_tax_breakdown);
        const refTb =
          storedRefTb.length > 0
            ? storedRefTb
            : refTax > 0
              ? scaleTaxBreakdownProportional(origTb, 0, refTax)
              : [];
        const refByKey = new Map();
        for (const rItem of refTb) {
          const rk = taxComponentKey(rItem);
          refByKey.set(rk, round2((refByKey.get(rk) || 0) + (Number(rItem.tax_amount) || 0)));
        }
        for (const tItem of origTb) {
          const tk = taxComponentKey(tItem);
          const remComp = round2(Math.max(0, (Number(tItem.tax_amount) || 0) - (refByKey.get(tk) || 0)));
          if (remComp <= 0) continue;
          if (tItem.tax_source === 'product_wise') {
            revProductBasedTax = round2(revProductBasedTax + remComp);
          }
          const displayKey = `${String(tItem.name || 'Tax').trim().toLowerCase()}:${Number(tItem.percentage) || 0}`;
          if (!taxBucket.has(displayKey)) {
            taxBucket.set(displayKey, {
              tax_id: tItem.tax_id ?? null,
              name: String(tItem.name || 'Tax').trim() || 'Tax',
              percentage: Number(tItem.percentage) || 0,
              tax_amount: 0,
              is_default: Boolean(tItem.is_default),
              ...(tItem.tax_source ? { tax_source: tItem.tax_source } : {}),
            });
          }
          const entry = taxBucket.get(displayKey);
          entry.tax_amount = round2(entry.tax_amount + remComp);
        }
      } else if (remTax > 0) {
        const pct = taxPct != null && taxPct > 0 ? round2(taxPct) : 0;
        const displayKey = `tax:${pct}`;
        if (!taxBucket.has(displayKey)) {
          taxBucket.set(displayKey, {
            tax_id: null,
            name: 'Tax',
            percentage: pct,
            tax_amount: 0,
            is_default: true,
          });
        }
        const entry = taxBucket.get(displayKey);
        entry.tax_amount = round2(entry.tax_amount + remTax);
      }
    }

    const isPartiallyRefunded =
      !isFullyRefunded &&
      (refSub > 0.001 ||
        String(ord.refund_status || '').trim() === 'Partially Refunded' ||
        (Number(ord.total_refunded_amount) || 0) > 0.001);

    let ro = 0;
    if (isFullyRefunded) {
      ro = 0;
    } else if (isPartiallyRefunded) {
      const remPreRound = round2(Math.max(0, remGross - remDiscount - remCoupon + remTax));
      const ordRoCfg = resolveOrderRoundOffSettings(ord, roundOffSettings);
      if (ordRoCfg.enabled && remPreRound > 0) {
        ro = computeRoundOff(remPreRound, ordRoCfg).round_off_amount;
      }
    } else {
      ro = round2(Number(ord.round_off_amount || 0));
    }
    if (ro > 0) {
      revRoundUp = round2(revRoundUp + ro);
    } else if (ro < 0) {
      revRoundDown = round2(revRoundDown + ro);
    }

    const pm = String(ord.payment_method || '').trim().toLowerCase();
    const isCredits = pm === 'credits' || pm === 'credit' || pm.includes('credit balance');
    const isPoints = pm === 'points' || pm === 'point' || pm.includes('customer point') || pm.includes('loyalty point');

    // Calculate customer credits & points portions (supporting both single payment and split lines)
    let orderCreditsAmount = 0;
    let orderPointsAmount = 0;
    if (pm === 'split' || ord.split_payments) {
      let splitList = [];
      if (Array.isArray(ord.split_payments)) {
        splitList = ord.split_payments;
      } else if (typeof ord.split_payments === 'string' && ord.split_payments.trim()) {
        try { splitList = JSON.parse(ord.split_payments); } catch (_) { splitList = []; }
      }
      if (Array.isArray(splitList) && splitList.length > 0) {
        for (const line of splitList) {
          const lineMethod = String(line.payment_method || line.paymentMethod || '').trim().toLowerCase();
          if (lineMethod === 'credits' || lineMethod === 'credit' || lineMethod.includes('credit balance')) {
            orderCreditsAmount = round2(orderCreditsAmount + (parseFloat(line.amount) || 0));
          } else if (lineMethod === 'points' || lineMethod === 'point' || lineMethod.includes('customer point') || lineMethod.includes('loyalty point')) {
            orderPointsAmount = round2(orderPointsAmount + (parseFloat(line.amount) || 0));
          }
        }
      }
    } else if (isCredits) {
      orderCreditsAmount = isFullyRefunded ? 0 : round2(Math.max(0, remGross - remDiscount - remCoupon + remTax + ro));
    } else if (isPoints) {
      orderPointsAmount = isFullyRefunded ? 0 : round2(Math.max(0, remGross - remDiscount - remCoupon + remTax + ro));
    }

    if (orderCreditsAmount > 0 && !isFullyRefunded) {
      revCredits = round2(revCredits + orderCreditsAmount);
    }
    if (orderPointsAmount > 0 && !isFullyRefunded) {
      revPoints = round2(revPoints + orderPointsAmount);
    }

    if (remCoupon > 0) {
      if (scdRows.length > 0) {
        const shares = scdRows.length === 1
          ? [remCoupon]
          : allocateProportionalPaise(
              remCoupon,
              scdRows.map((r) => (r.actual_discount_amount > 0 ? r.actual_discount_amount : 1))
            );
        for (let idx = 0; idx < scdRows.length; idx++) {
          const sRow = scdRows[idx];
          const shareAmt = shares[idx] || 0;
          if (shareAmt <= 0) continue;

          let cat = sRow.coupon_type;
          if (cat !== 'Discount' && cat !== 'Promo Code' && cat !== 'Voucher') {
            if (String(ord.coupon_deduction_mode || '').trim() === 'before_gst') {
              cat = 'Discount';
            } else if (sRow.coupon_code) {
              cat = 'Promo Code';
            } else {
              cat = 'Voucher';
            }
          }
          const nameCand = (sRow.coupon_name || sRow.coupon_code || '').trim();
          const codeCand = (sRow.coupon_code || sRow.coupon_name || '').trim();
          if (cat === 'Discount') {
            addToBucket(discountBucket, nameCand || 'Coupon Discount', shareAmt);
          } else if (cat === 'Promo Code') {
            addToBucket(promoBucket, codeCand || 'Promo Code', shareAmt);
          } else {
            addToBucket(voucherBucket, nameCand || 'Voucher', shareAmt);
          }
        }
      } else {
        const explicitType = String(ord.c_coupon_type || '').trim();
        let couponCategory = explicitType;
        if (
          couponCategory !== 'Discount' &&
          couponCategory !== 'Promo Code' &&
          couponCategory !== 'Voucher'
        ) {
          if (String(ord.coupon_deduction_mode || '').trim() === 'before_gst') {
            couponCategory = 'Discount';
          } else if (ord.applied_coupon_code && String(ord.applied_coupon_code).trim()) {
            couponCategory = 'Promo Code';
          } else {
            couponCategory = 'Voucher';
          }
        }

        const nameCandidate = String(
          ord.c_coupon_name ||
          ord.c_coupon_code ||
          ord.applied_coupon_code ||
          ''
        ).trim();
        const codeCandidate = String(
          ord.c_coupon_code ||
          ord.applied_coupon_code ||
          ord.c_coupon_name ||
          ''
        ).trim();

        if (couponCategory === 'Discount') {
          addToBucket(discountBucket, nameCandidate || 'Coupon Discount', remCoupon);
        } else if (couponCategory === 'Promo Code') {
          addToBucket(promoBucket, codeCandidate || 'Promo Code', remCoupon);
        } else {
          addToBucket(voucherBucket, nameCandidate || 'Voucher', remCoupon);
        }
      }
    }
  }

  const toSortedList = (map) =>
    Array.from(map.values())
      .filter((item) => item.amount > 0)
      .sort((a, b) => a.title.localeCompare(b.title));

  const discountItems = toSortedList(discountBucket);
  const promoCodeItems = toSortedList(promoBucket);
  const voucherItems = toSortedList(voucherBucket);

  const totalCouponDiscount = round2(discountItems.reduce((s, item) => s + item.amount, 0));
  const totalCouponPromoCode = round2(promoCodeItems.reduce((s, item) => s + item.amount, 0));
  const totalCouponVoucher = round2(voucherItems.reduce((s, item) => s + item.amount, 0));
  const totalCoupons = round2(totalCouponDiscount + totalCouponPromoCode + totalCouponVoucher);

  const revNetSales = round2(revGrossSales - revDiscount - totalCoupons);
  const revRoundOff = round2(revRoundUp + revRoundDown);
  const totalCollection = round2(revNetSales + revGst + revRoundOff);

  const taxBreakdown = Array.from(taxBucket.values())
    .filter((t) => t.tax_amount > 0)
    .sort((a, b) => a.name.localeCompare(b.name) || a.percentage - b.percentage);

  return {
    gross_sales: revGrossSales,
    discount: revDiscount,
    coupons: totalCoupons,
    credits: revCredits,
    points: revPoints,
    gst: revGst,
    product_based_tax: revProductBasedTax,
    tax_breakdown: taxBreakdown,
    net_sales: revNetSales,
    round_off: revRoundOff,
    round_up: revRoundUp,
    round_down: revRoundDown,
    total_collection: totalCollection,
    coupon_breakdown: {
      discount_items: discountItems,
      total_coupon_discount: totalCouponDiscount,
      promo_code_items: promoCodeItems,
      total_coupon_promo_code: totalCouponPromoCode,
      voucher_items: voucherItems,
      total_coupon_voucher: totalCouponVoucher,
      total_coupons: totalCoupons,
    },
  };
}

function mergeZReportRevenues(revenues = []) {
  let grossSales = 0;
  let discount = 0;
  let credits = 0;
  let points = 0;
  let gst = 0;
  let productBasedTax = 0;
  let roundUp = 0;
  let roundDown = 0;
  const discountBucket = new Map();
  const promoBucket = new Map();
  const voucherBucket = new Map();
  const taxBucket = new Map();

  const mergeItems = (bucketMap, items) => {
    for (const item of items || []) {
      const title = String(item.title || '').trim();
      const amt = round2(item.amount);
      if (!title || amt <= 0) continue;
      const key = title.toLowerCase();
      const existing = bucketMap.get(key) || { title, amount: 0 };
      existing.amount = round2(existing.amount + amt);
      bucketMap.set(key, existing);
    }
  };

  for (const rev of revenues) {
    if (!rev) continue;
    grossSales = round2(grossSales + round2(rev.gross_sales));
    discount = round2(discount + round2(rev.discount));
    credits = round2(credits + round2(rev.credits || rev.total_credits_sales || 0));
    points = round2(points + round2(rev.points || rev.total_points_sales || 0));
    gst = round2(gst + round2(rev.gst));
    if (rev.product_based_tax !== undefined && rev.product_based_tax !== null) {
      productBasedTax = round2(productBasedTax + round2(rev.product_based_tax));
    } else if (Array.isArray(rev.tax_breakdown)) {
      const pwFromTb = rev.tax_breakdown
        .filter((tb) => tb && tb.tax_source === 'product_wise')
        .reduce((s, tb) => s + round2(tb.tax_amount), 0);
      productBasedTax = round2(productBasedTax + pwFromTb);
    }
    roundUp = round2(roundUp + round2(rev.round_up));
    roundDown = round2(roundDown + round2(rev.round_down));
    const cb = rev.coupon_breakdown || {};
    mergeItems(discountBucket, cb.discount_items);
    mergeItems(promoBucket, cb.promo_code_items);
    mergeItems(voucherBucket, cb.voucher_items);
    for (const tb of rev.tax_breakdown || []) {
      const amt = round2(tb?.tax_amount);
      if (amt <= 0) continue;
      const tName = String(tb.name || 'Tax').trim() || 'Tax';
      const tPct = Number(tb.percentage) || 0;
      const key = `${tName.toLowerCase()}:${tPct}`;
      if (!taxBucket.has(key)) {
        taxBucket.set(key, {
          tax_id: tb.tax_id ?? null,
          name: tName,
          percentage: tPct,
          tax_amount: 0,
          is_default: Boolean(tb.is_default),
          ...(tb.tax_source ? { tax_source: tb.tax_source } : {}),
        });
      }
      const ex = taxBucket.get(key);
      ex.tax_amount = round2(ex.tax_amount + amt);
    }
  }

  const toSorted = (m) => Array.from(m.values()).sort((a, b) => a.title.localeCompare(b.title));
  const discountItems = toSorted(discountBucket);
  const promoItems = toSorted(promoBucket);
  const voucherItems = toSorted(voucherBucket);

  const totalCouponDiscount = round2(discountItems.reduce((s, i) => s + i.amount, 0));
  const totalCouponPromoCode = round2(promoItems.reduce((s, i) => s + i.amount, 0));
  const totalCouponVoucher = round2(voucherItems.reduce((s, i) => s + i.amount, 0));
  let totalCoupons = round2(totalCouponDiscount + totalCouponPromoCode + totalCouponVoucher);
  if (totalCoupons === 0 && revenues.some((r) => Number(r?.coupons || 0) > 0)) {
    totalCoupons = round2(revenues.reduce((s, r) => s + round2(r?.coupons || 0), 0));
  }
  const netSales = round2(grossSales - discount - totalCoupons);
  const roundOff = round2(roundUp + roundDown);
  const totalCollection = round2(netSales + gst + roundOff);

  const mergedTaxBreakdown = Array.from(taxBucket.values())
    .filter((t) => t.tax_amount > 0)
    .sort((a, b) => a.name.localeCompare(b.name) || a.percentage - b.percentage);

  return {
    gross_sales: grossSales,
    discount,
    coupons: totalCoupons,
    credits,
    points,
    gst,
    product_based_tax: productBasedTax,
    tax_breakdown: mergedTaxBreakdown,
    net_sales: netSales,
    round_off: roundOff,
    round_up: roundUp,
    round_down: roundDown,
    total_collection: totalCollection,
    coupon_breakdown: {
      discount_items: discountItems,
      total_coupon_discount: totalCouponDiscount,
      promo_code_items: promoItems,
      total_coupon_promo_code: totalCouponPromoCode,
      voucher_items: voucherItems,
      total_coupon_voucher: totalCouponVoucher,
      total_coupons: totalCoupons,
    },
  };
}

function formatEnrichedShiftRow(shift, m, selectedTerminal = null) {
  return {
    ...shift,
    ...(selectedTerminal ? {
      terminal_id: selectedTerminal.id,
      terminal_name: selectedTerminal.terminal_name,
      terminal_type: selectedTerminal.terminal_type,
      report_terminal_id: selectedTerminal.id,
      report_terminal_name: selectedTerminal.terminal_name,
      report_terminal_type: selectedTerminal.terminal_type,
    } : {}),
    opening_float: m.opening_float,
    total_cash_in: m.total_cash_in,
    total_cash_out: m.total_cash_out,
    total_cash_sales: m.total_cash_sales,
    total_cash_refunds: m.total_cash_refunds,
    total_card_sales: m.total_card_sales,
    total_upi_sales: m.total_upi_sales,
    total_credits_sales: m.total_credits_sales,
    credits_order_count: m.credits_order_count,
    credits: m.credits,
    total_points_sales: m.total_points_sales,
    points_order_count: m.points_order_count,
    points: m.points,
    total_other_sales: m.total_other_sales,
    expected_cash: m.expected_cash,
    actual_cash: m.actual_cash,
    discrepancy: m.discrepancy,
    gross_sales: m.gross_sales,
    net_sales: m.net_sales,
    round_off: m.round_off,
    round_up: m.round_up,
    round_down: m.round_down,
    total_collection: m.total_collection,
    cash_order_count: m.cash_order_count,
    card_order_count: m.card_order_count,
    upi_order_count: m.upi_order_count,
    other_order_count: m.other_order_count,
    total_order_count: m.total_order_count,
    cash_refund_count: m.cash_refund_count,
    total_refund_count: m.total_refund_count,
    total_refunded_orders: m.total_refunded_orders,
    total_refunds: m.total_refunds,
    movement_count: m.movement_count,
    payment_breakdown: m.payment_breakdown,
    refund_breakdown: m.refund_breakdown,
    z_report_revenue: m.z_report_revenue,
  };
}

async function enrichShiftRow(runner, shift, options = {}) {
  const m = await computeShiftMetrics(runner, shift, options);
  return formatEnrichedShiftRow(shift, m, options.selectedTerminal || null);
}

async function resolveReportTerminal(businessId, rawTerminalId, req = null) {
  if (rawTerminalId === undefined || rawTerminalId === null || String(rawTerminalId).trim() === '') {
    return null;
  }
  const termId = parseInt(rawTerminalId, 10);
  if (isNaN(termId) || termId <= 0) {
    const err = new Error('Invalid terminalId parameter.');
    err.status = 400;
    throw err;
  }
  const locFilter = req ? buildLocationFilterSql('location_id', req) : { clause: '1=1', params: [] };
  const [rows] = await db.execute(
    `SELECT id, business_id, location_id, terminal_name, terminal_code, terminal_type, status, print_receipt
       FROM terminals
      WHERE id = ? AND business_id = ? AND ${locFilter.clause}
      LIMIT 1`,
    [termId, businessId, ...locFilter.params]
  );
  if (rows.length === 0) {
    const err = new Error('Terminal not found.');
    err.status = 404;
    throw err;
  }
  return rows[0];
}

function mergePaymentBreakdowns(breakdowns) {
  const map = new Map();
  for (const list of breakdowns) {
    for (const item of list || []) {
      const name = String(item.payment_method || 'Cash').trim();
      const key = name.toLowerCase();
      const existing = map.get(key) || {
        payment_method: name,
        order_count: 0,
        total_amount: 0,
      };
      existing.order_count += Number(item.order_count || 0);
      existing.total_amount = round2(existing.total_amount + round2(item.total_amount));
      map.set(key, existing);
    }
  }
  return Array.from(map.values()).sort((a, b) => b.total_amount - a.total_amount);
}

function mergeRefundBreakdowns(breakdowns) {
  const map = new Map();
  for (const list of breakdowns) {
    for (const item of list || []) {
      const name = String(item.payment_method || 'Cash').trim();
      const key = name.toLowerCase();
      const existing = map.get(key) || {
        payment_method: name,
        refunded_order_count: 0,
        refund_count: 0,
        total_amount: 0,
      };
      existing.refunded_order_count += Number(item.refunded_order_count ?? item.order_count ?? item.refund_count ?? 0);
      existing.refund_count += Number(item.refund_count || 0);
      existing.total_amount = round2(existing.total_amount + round2(item.total_amount));
      map.set(key, existing);
    }
  }
  return Array.from(map.values()).sort((a, b) => b.total_amount - a.total_amount);
}

/**
 * GET /api/cash-float/status
 * Fast status check for login/startup on both Primary and Subterminals.
 * Returns whether an active shift is open for this business, and details of
 * the Primary terminal that controls the cash drawer.
 */
async function getCashFloatStatus(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const locFilter = buildLocationFilterSql('location_id', req);

    // 1. Find the Primary Terminal for this business & location
    const [primaryRows] = await db.execute(
      `SELECT id, location_id, terminal_name, terminal_code, terminal_type, status 
         FROM terminals 
        WHERE business_id = ? AND ${locFilter.clause} AND terminal_type = 'Primary' AND status = 'Active' 
        LIMIT 1`,
      [businessId, ...locFilter.params]
    );
    const primaryTerminal = primaryRows[0] || null;

    // 2. Check for an active open shift
    const [activeRows] = await db.execute(
      `SELECT id, shift_number, business_id, location_id, terminal_id, terminal_name, terminal_type,
              opened_by_user_id, opened_by_username, status, opened_at, closed_at,
              opening_float, total_cash_in, total_cash_out, total_cash_sales,
              total_cash_refunds, total_card_sales, total_upi_sales, total_other_sales,
              expected_cash, actual_cash, discrepancy
         FROM cash_shifts 
        WHERE business_id = ? AND ${locFilter.clause} AND status = 'Open' 
        ORDER BY id DESC LIMIT 1`,
      [businessId, ...locFilter.params]
    );

    const activeShift = activeRows[0] ? await enrichShiftRow(db, activeRows[0]) : null;

    return res.status(200).json({
      success: true,
      isOpen: activeShift !== null,
      activeShift,
      primaryTerminal,
    });
  } catch (error) {
    console.error('getCashFloatStatus error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve cash register status.',
      error: error.message,
    });
  }
}

/**
 * GET /api/cash-float/current
 * Returns detailed active shift with dynamically calculated live figures:
 * - Live cash sales (from orders table for Pri + Subterminals)
 * - Live cash refunds (from order_refunds table)
 * - Live non-cash sales (Card, UPI / QR, Other)
 * - Live cash in and cash out totals
 * - Live expected cash in drawer
 * - Recent cash transactions
 */
async function getCurrentShift(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const locFilter = buildLocationFilterSql('location_id', req);
    const [shiftRows] = await db.execute(
      `SELECT * FROM cash_shifts 
        WHERE business_id = ? AND ${locFilter.clause} AND status = 'Open' 
        ORDER BY id DESC LIMIT 1`,
      [businessId, ...locFilter.params]
    );

    if (shiftRows.length === 0) {
      return res.status(200).json({
        success: true,
        isOpen: false,
        shift: null,
      });
    }

    const shift = shiftRows[0];
    const m = await computeShiftMetrics(db, shift);

    // Recent 20 transactions
    const [recentTx] = await db.execute(
      `SELECT * FROM cash_float_transactions 
        WHERE shift_id = ? 
        ORDER BY id DESC LIMIT 20`,
      [shift.id]
    );

    return res.status(200).json({
      success: true,
      isOpen: true,
      shift: {
        ...shift,
        opening_float: m.opening_float,
        total_cash_sales: m.total_cash_sales,
        total_cash_refunds: m.total_cash_refunds,
        total_cash_in: m.total_cash_in,
        total_cash_out: m.total_cash_out,
        total_card_sales: m.total_card_sales,
        total_upi_sales: m.total_upi_sales,
        total_credits_sales: m.total_credits_sales,
        total_points_sales: m.total_points_sales,
        total_other_sales: m.total_other_sales,
        live_cash_sales: m.total_cash_sales,
        live_cash_order_count: m.cash_order_count,
        live_cash_refunds: m.total_cash_refunds,
        live_cash_refund_count: m.cash_refund_count,
        live_cash_in: m.total_cash_in,
        live_cash_out: m.total_cash_out,
        live_card_sales: m.total_card_sales,
        live_upi_sales: m.total_upi_sales,
        live_credits_sales: m.total_credits_sales,
        live_points_sales: m.total_points_sales,
        live_other_sales: m.total_other_sales,
        gross_sales: m.gross_sales,
        net_sales: m.net_sales,
        total_refunds: m.total_refunds,
        total_refunded_orders: m.total_refunded_orders,
        refund_breakdown: m.refund_breakdown,
        expected_cash: m.expected_cash,
        cash_order_count: m.cash_order_count,
        card_order_count: m.card_order_count,
        upi_order_count: m.upi_order_count,
        other_order_count: m.other_order_count,
        total_order_count: m.total_order_count,
        payment_breakdown: m.payment_breakdown,
        recent_transactions: recentTx,
      },
    });
  } catch (error) {
    console.error('getCurrentShift error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve current active shift.',
      error: error.message,
    });
  }
}

/**
 * POST /api/cash-float/open
 * Opens a new Cash Register shift on the Primary Terminal.
 * Enforces:
 * - Only Primary Terminal can open.
 * - Atomic row-level lock ensures no two active shifts can exist concurrently.
 * - Records Initial 'Opening Float' transaction.
 * - Broadcasts `cash_float:opened` via socket.
 */
async function openShift(req, res) {
  const businessId = resolveBusinessId(req);
  if (!businessId) {
    return res.status(400).json({ success: false, message: 'Business ID is required.' });
  }
  const userId = req.user?.id;
  const username = req.user?.username || 'Cashier';
  const { terminal_id, opening_float = 0, opening_notes, denominations } = req.body || {};

  if (!userId) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required. Please log in again.',
    });
  }

  if (!terminal_id) {
    return res.status(400).json({
      success: false,
      message: 'terminal_id is required to open a Cash Register.',
    });
  }

  let terminal;
  let targetLocationId;
  try {
    // 1. Verify that terminal is Primary and resolve authorized location
    const [termRows] = await db.execute(
      'SELECT * FROM terminals WHERE id = ? AND business_id = ?',
      [terminal_id, businessId]
    );
    if (termRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Terminal not found.' });
    }
    terminal = termRows[0];
    if (terminal.terminal_type !== 'Primary') {
      return res.status(403).json({
        success: false,
        message: 'Only the Primary Terminal can open a Cash Register.',
      });
    }
    const locCheck = await resolveShiftWriteLocation(req, businessId, db, {
      terminalRow: terminal,
      requireActive: true,
    });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode).json({ success: false, message: locCheck.message });
    }
    targetLocationId = locCheck.locationId;
  } catch (lookupErr) {
    console.error('openShift terminal lookup error:', lookupErr);
    return res.status(500).json({
      success: false,
      message: 'Failed to verify terminal details.',
      error: lookupErr.message,
    });
  }

  const openingFloatNum = round2(opening_float);
  if (isNaN(openingFloatNum) || openingFloatNum < 0) {
    return res.status(400).json({
      success: false,
      message: 'Opening float must be a valid non-negative number.',
    });
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    // 2. Lock & check if an active shift is already open for this business location
    const [existing] = await connection.execute(
      `SELECT id, shift_number FROM cash_shifts 
        WHERE business_id = ? AND location_id = ? AND status = 'Open' 
        FOR UPDATE`,
      [businessId, targetLocationId]
    );

    if (existing.length > 0) {
      await connection.rollback();
      connection.release();
      return res.status(409).json({
        success: false,
        message: `A Cash Register shift is already open for this location (Shift #${existing[0].shift_number}).`,
        shift_id: existing[0].id,
      });
    }

    // 3. Generate unique sequential shift number: SHIFT-YYYYMMDD-XXX
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const datePrefix = `SHIFT-${yyyy}${mm}${dd}-`;

    const [existingNumRows] = await connection.execute(
      `SELECT shift_number FROM cash_shifts 
        WHERE shift_number LIKE ? 
        FOR UPDATE`,
      [`${datePrefix}%`]
    );
    let maxSeq = 0;
    for (const row of existingNumRows) {
      const rawSuffix = String(row.shift_number || '').slice(datePrefix.length);
      const parsed = parseInt(rawSuffix, 10);
      if (Number.isFinite(parsed) && parsed > maxSeq) {
        maxSeq = parsed;
      }
    }
    const seq = String(maxSeq + 1).padStart(3, '0');
    const shiftNumber = `${datePrefix}${seq}`;

    const denomsJson = denominations ? JSON.stringify(denominations) : null;

    // 4. Insert cash_shifts row
    const [insertRes] = await connection.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, location_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, status, opened_at,
         opening_float, expected_cash, opening_notes, denominations_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Open', NOW(), ?, ?, ?, ?)`,
      [
        shiftNumber, businessId, targetLocationId, terminal.id, terminal.terminal_name, terminal.terminal_type,
        userId, username, openingFloatNum, openingFloatNum,
        opening_notes || null, denomsJson,
      ]
    );
    const shiftId = insertRes.insertId;

    // 5. Insert Opening Float into cash_float_transactions audit ledger
    await connection.execute(
      `INSERT INTO cash_float_transactions (
         shift_id, business_id, location_id, terminal_id, transaction_type,
         amount, reason, notes, user_id, username
       ) VALUES (?, ?, ?, ?, 'Opening Float', ?, 'Initial Opening Float', ?, ?, ?)`,
      [shiftId, businessId, targetLocationId, terminal.id, openingFloatNum, opening_notes || null, userId, username]
    );

    await connection.commit();
    connection.release();

    setActiveShiftInCache(businessId, shiftId, targetLocationId);

    // 6. Socket broadcast
    try {
      emitToBusiness(businessId, 'cash_float:opened', {
        business_id: businessId,
        location_id: targetLocationId,
        shift_id: shiftId,
        shift_number: shiftNumber,
        terminal_id: terminal.id,
        terminal_name: terminal.terminal_name,
        opened_by: username,
        opening_float: openingFloatNum,
      });
    } catch (sockErr) {
      console.warn('Socket broadcast error (non-fatal):', sockErr.message);
    }

    return res.status(201).json({
      success: true,
      message: 'Cash Register opened successfully.',
      shift_id: shiftId,
      shift_number: shiftNumber,
      location_id: targetLocationId,
      opening_float: openingFloatNum,
    });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error('openShift error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to open Cash Register.',
      error: error.message,
    });
  }
}

/**
 * POST /api/cash-float/transaction
 * Mid-shift cash movement:
 * - Cash In (Float addition / change replenishment)
 * - Cash Out (Petty cash payout / vendor payment)
 * - Safe Drop (Excess cash skimmed to drop safe)
 * - No Sale (Drawer kick audit)
 */
async function addTransaction(req, res) {
  const businessId = resolveBusinessId(req);
  if (!businessId) {
    return res.status(400).json({ success: false, message: 'Business ID is required.' });
  }
  const userId = req.user?.id;
  const username = req.user?.username || 'Cashier';
  const { shift_id, terminal_id, transaction_type, amount = 0, reason, notes } = req.body || {};

  if (!userId) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required. Please log in again.',
    });
  }

  const validTypes = ['Cash In', 'Cash Out', 'Safe Drop', 'No Sale'];
  if (!validTypes.includes(transaction_type)) {
    return res.status(400).json({
      success: false,
      message: `Invalid transaction_type. Must be one of: ${validTypes.join(', ')}`,
    });
  }

  const amtNum = round2(amount);
  if (transaction_type !== 'No Sale' && (isNaN(amtNum) || amtNum <= 0)) {
    return res.status(400).json({
      success: false,
      message: 'Amount must be a positive number for cash movements.',
    });
  }

  if (transaction_type !== 'No Sale' && (!reason || String(reason).trim() === '')) {
    return res.status(400).json({
      success: false,
      message: 'Reason is required for cash movements.',
    });
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    let terminalRow = null;
    if (terminal_id) {
      const [termRows] = await connection.execute(
        'SELECT * FROM terminals WHERE id = ? AND business_id = ?',
        [terminal_id, businessId]
      );
      if (termRows.length === 0) {
        await connection.rollback();
        connection.release();
        return res.status(404).json({ success: false, message: 'Terminal not found.' });
      }
      terminalRow = termRows[0];
    }

    // 1. Fetch shift with lock
    let targetShiftId = shift_id;
    let lockedShift;
    let targetLocationId = null;
    if (!targetShiftId) {
      const initialLocCheck = await resolveShiftWriteLocation(req, businessId, connection, {
        terminalRow,
        requireActive: false,
      });
      if (!initialLocCheck.valid) {
        await connection.rollback();
        connection.release();
        return res.status(initialLocCheck.statusCode).json({
          success: false,
          message: initialLocCheck.message,
        });
      }
      targetLocationId = initialLocCheck.locationId;
      const [openShifts] = await connection.execute(
        `SELECT * FROM cash_shifts WHERE business_id = ? AND location_id = ? AND status = 'Open' FOR UPDATE`,
        [businessId, targetLocationId]
      );
      if (openShifts.length === 0) {
        await connection.rollback();
        connection.release();
        return res.status(400).json({
          success: false,
          message: 'No active Cash Register shift is open for this location.',
        });
      }
      lockedShift = openShifts[0];
      targetShiftId = lockedShift.id;
    } else {
      const [shiftRows] = await connection.execute(
        `SELECT * FROM cash_shifts WHERE id = ? AND business_id = ? FOR UPDATE`,
        [targetShiftId, businessId]
      );
      if (shiftRows.length === 0 || shiftRows[0].status !== 'Open') {
        await connection.rollback();
        connection.release();
        return res.status(400).json({
          success: false,
          message: 'Target shift is not open.',
        });
      }
      lockedShift = shiftRows[0];
      const shiftLocCheck = await resolveShiftWriteLocation(req, businessId, connection, {
        terminalRow,
        shiftRow: lockedShift,
        requireActive: false,
      });
      if (!shiftLocCheck.valid) {
        await connection.rollback();
        connection.release();
        return res.status(shiftLocCheck.statusCode).json({
          success: false,
          message: shiftLocCheck.message,
        });
      }
      targetLocationId = shiftLocCheck.locationId;
    }

    // 1b. Compute live shift balance & enforce available drawer balance for Cash Out / Safe Drop
    const preMetrics = await computeShiftMetrics(connection, lockedShift);
    if (transaction_type === 'Cash Out' || transaction_type === 'Safe Drop') {
      const availableBalance = preMetrics.expected_cash;

      if (amtNum > availableBalance) {
        await connection.rollback();
        connection.release();
        return res.status(400).json({
          success: false,
          message: 'The cash drawer does not have sufficient balance.',
          available_balance: availableBalance,
        });
      }
    }

    const termId = terminal_id || lockedShift.terminal_id || 1;

    // 2. Insert into cash_float_transactions
    const [txRes] = await connection.execute(
      `INSERT INTO cash_float_transactions (
         shift_id, business_id, location_id, terminal_id, transaction_type,
         amount, reason, notes, user_id, username
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        targetShiftId, businessId, targetLocationId, termId, transaction_type,
        amtNum, reason || 'No Sale Drawer Open', notes || null, userId, username,
      ]
    );

    // 3. Keep cached totals and expected_cash on cash_shifts synchronized
    let nextCashIn = preMetrics.total_cash_in;
    let nextCashOut = preMetrics.total_cash_out;
    let nextExpectedCash = preMetrics.expected_cash;
    if (transaction_type === 'Cash In') {
      nextCashIn = round2(nextCashIn + amtNum);
      nextExpectedCash = round2(nextExpectedCash + amtNum);
    } else if (transaction_type === 'Cash Out' || transaction_type === 'Safe Drop') {
      nextCashOut = round2(nextCashOut + amtNum);
      nextExpectedCash = round2(nextExpectedCash - amtNum);
    }

    await connection.execute(
      `UPDATE cash_shifts
          SET total_cash_in = ?,
              total_cash_out = ?,
              total_cash_sales = ?,
              total_cash_refunds = ?,
              total_card_sales = ?,
              total_upi_sales = ?,
              total_other_sales = ?,
              expected_cash = ?
        WHERE id = ?`,
      [
        nextCashIn,
        nextCashOut,
        preMetrics.total_cash_sales,
        preMetrics.total_cash_refunds,
        preMetrics.total_card_sales,
        preMetrics.total_upi_sales,
        preMetrics.total_other_sales,
        nextExpectedCash,
        targetShiftId,
      ]
    );

    await connection.commit();
    connection.release();

    // 4. Socket broadcast
    try {
      emitToBusiness(businessId, 'cash_float:transaction', {
        business_id: businessId,
        location_id: targetLocationId,
        shift_id: targetShiftId,
        transaction_type,
        amount: amtNum,
        reason: reason || 'No Sale',
        user: username,
      });
    } catch (sockErr) {
      console.warn('Socket broadcast error (non-fatal):', sockErr.message);
    }

    return res.status(201).json({
      success: true,
      message: `${transaction_type} recorded successfully.`,
      transaction_id: txRes.insertId,
      amount: amtNum,
      expected_cash: nextExpectedCash,
    });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error('addTransaction error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to record cash transaction.',
      error: error.message,
    });
  }
}

/**
 * Count uncompleted ('Pending' and 'KitchenIn') orders for a business, grouped
 * separately by Dine-In ('DineIn'), Takeaway / Quick Sale ('QuickSale'), and Smart Ordering.
 */
async function queryUncompletedOrdersSummary(runner, businessId, locationId = null, allowedLocationIds = null) {
  const locSql = buildOptionalLocationFilterSql('location_id', { locationId, allowedLocationIds });
  const [rows] = await runner.execute(
    `SELECT order_type, order_status, order_source, terminal_name, terminal_type, COUNT(*) AS cnt
       FROM transactions
      WHERE business_id = ?${locSql.clause}
        AND order_status IN ('Pending', 'KitchenIn')
      GROUP BY order_type, order_status, order_source, terminal_name, terminal_type`,
    [businessId, ...locSql.params]
  );

  let dineInPending = 0;
  let dineInKitchenIn = 0;
  let takeawayPending = 0;
  let takeawayKitchenIn = 0;
  let smartOrderingPending = 0;
  let smartOrderingKitchenIn = 0;
  let otherPending = 0;
  let otherKitchenIn = 0;

  for (const row of rows) {
    const type = String(row.order_type || '').trim().toLowerCase();
    const status = String(row.order_status || '').trim().toLowerCase();
    const source = String(row.order_source || '').trim().toLowerCase();
    const termName = String(row.terminal_name || '').trim().toLowerCase();
    const termType = String(row.terminal_type || '').trim().toLowerCase();
    const count = Number(row.cnt || 0);
    const isKitchenIn = status === 'kitchenin';

    const isSmartOrder =
      source === 'smart ordering' ||
      source === 'smart_ordering' ||
      termName === 'smart ordering' ||
      termType === 'smartordering';

    if (isSmartOrder) {
      if (isKitchenIn) smartOrderingKitchenIn += count;
      else smartOrderingPending += count;
    } else if (type === 'dinein' || type === 'dine-in' || type === 'dine_in') {
      if (isKitchenIn) dineInKitchenIn += count;
      else dineInPending += count;
    } else if (type === 'quicksale' || type === 'quick_sale' || type === 'takeaway') {
      if (isKitchenIn) takeawayKitchenIn += count;
      else takeawayPending += count;
    } else {
      if (isKitchenIn) otherKitchenIn += count;
      else otherPending += count;
    }
  }

  const dineInTotal = dineInPending + dineInKitchenIn;
  const takeawayTotal = takeawayPending + takeawayKitchenIn;
  const smartOrderingTotal = smartOrderingPending + smartOrderingKitchenIn;
  const otherTotal = otherPending + otherKitchenIn;
  const total = dineInTotal + takeawayTotal + smartOrderingTotal + otherTotal;

  return {
    dine_in_total: dineInTotal,
    dine_in_pending: dineInPending,
    dine_in_kitchen_in: dineInKitchenIn,
    takeaway_total: takeawayTotal,
    takeaway_pending: takeawayPending,
    takeaway_kitchen_in: takeawayKitchenIn,
    smart_ordering_total: smartOrderingTotal,
    smart_ordering_pending: smartOrderingPending,
    smart_ordering_kitchen_in: smartOrderingKitchenIn,
    other_total: otherTotal,
    other_pending: otherPending,
    other_kitchen_in: otherKitchenIn,
    total,
  };
}

function formatUncompletedOrdersMessage(summary) {
  const plural = (n) => (n === 1 ? 'order' : 'orders');
  const parts = [];
  if (summary.dine_in_total > 0) {
    parts.push(`Dine-In: ${summary.dine_in_total} ${plural(summary.dine_in_total)} not yet completed`);
  }
  if (summary.takeaway_total > 0) {
    parts.push(`Takeaway: ${summary.takeaway_total} ${plural(summary.takeaway_total)} not yet completed`);
  }
  if (summary.smart_ordering_total > 0) {
    parts.push(`Smart Ordering: ${summary.smart_ordering_total} ${plural(summary.smart_ordering_total)} not yet completed`);
  }
  if (summary.other_total > 0) {
    parts.push(`Other: ${summary.other_total} ${plural(summary.other_total)} not yet completed`);
  }
  if (parts.length === 0) {
    return 'No uncompleted orders found.';
  }
  return `Cannot close Cash Register shift while uncompleted orders exist (${parts.join('; ')}). Please complete or cancel all Pending and Kitchen In orders first.`;
}

/**
 * GET /api/cash-float/uncompleted-orders
 * Returns counts of uncompleted ('Pending' and 'KitchenIn') orders broken down
 * separately by Dine-In and Takeaway (Quick Sale) for the caller's business.
 */
async function getUncompletedOrders(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const locationId = req.locationScope === 'all' ? null : (req.locationId || null);
    const allowedLocationIds = req.locationScope === 'all' ? (req.locationIds || []) : null;
    const summary = await queryUncompletedOrdersSummary(db, businessId, locationId, allowedLocationIds);
    return res.status(200).json({
      success: true,
      has_uncompleted_orders: summary.total > 0,
      uncompleted_orders: summary,
    });
  } catch (error) {
    console.error('getUncompletedOrders error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to check uncompleted orders.',
      error: error.message,
    });
  }
}

/**
 * POST /api/cash-float/close
 * Reconciles and closes the active Cash Register shift on Primary Terminal.
 * Calculates:
 * - Expected Cash = Opening Float + Cash In - Cash Out + Cash Sales - Cash Refunds
 * - Discrepancy = Actual Cash - Expected Cash (0 = Balanced, >0 = Over, <0 = Short)
 * - Locks shift status to 'Closed' and records Closing Count audit entry.
 * - Broadcasts `cash_float:closed` via socket.
 */
async function closeShift(req, res) {
  const businessId = resolveBusinessId(req);
  if (!businessId) {
    return res.status(400).json({ success: false, message: 'Business ID is required.' });
  }
  const userId = req.user?.id;
  const username = req.user?.username || 'Cashier';
  const { shift_id, terminal_id, actual_cash, denominations_json, closing_notes } = req.body || {};

  if (!userId) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required. Please log in again.',
    });
  }

  if (actual_cash === undefined || actual_cash === null || String(actual_cash).trim() === '') {
    return res.status(400).json({
      success: false,
      message: 'actual_cash is required to close the shift.',
    });
  }

  const actualCashNum = round2(actual_cash);
  if (isNaN(actualCashNum) || actualCashNum < 0) {
    return res.status(400).json({
      success: false,
      message: 'actual_cash must be a valid non-negative number.',
    });
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    // Verify calling terminal is Primary (only Primary terminal owns physical cash drawer)
    let terminalRow = null;
    if (terminal_id) {
      const [termRows] = await connection.execute(
        `SELECT id, location_id, terminal_name, terminal_type FROM terminals WHERE id = ? AND business_id = ?`,
        [terminal_id, businessId]
      );
      if (termRows.length === 0 || termRows[0].terminal_type !== 'Primary') {
        await connection.rollback();
        connection.release();
        return res.status(403).json({
          success: false,
          message: 'Close Sale can only be performed from the Primary Terminal, which owns the physical cash drawer.',
        });
      }
      terminalRow = termRows[0];
    }

    // 1. Find and lock the target shift
    let targetShiftId = shift_id;
    let shift;
    let targetLocationId = null;
    if (!targetShiftId) {
      const initialLocCheck = await resolveShiftWriteLocation(req, businessId, connection, {
        terminalRow,
        requireActive: false,
      });
      if (!initialLocCheck.valid) {
        await connection.rollback();
        connection.release();
        return res.status(initialLocCheck.statusCode).json({
          success: false,
          message: initialLocCheck.message,
        });
      }
      targetLocationId = initialLocCheck.locationId;
      const [openShifts] = await connection.execute(
        `SELECT * FROM cash_shifts WHERE business_id = ? AND location_id = ? AND status = 'Open' FOR UPDATE`,
        [businessId, targetLocationId]
      );
      if (openShifts.length === 0) {
        await connection.rollback();
        connection.release();
        return res.status(400).json({
          success: false,
          message: 'No active Cash Register shift is open to close for this location.',
        });
      }
      shift = openShifts[0];
      targetShiftId = shift.id;
    } else {
      const [shiftRows] = await connection.execute(
        `SELECT * FROM cash_shifts WHERE id = ? AND business_id = ? FOR UPDATE`,
        [targetShiftId, businessId]
      );
      if (shiftRows.length === 0 || shiftRows[0].status !== 'Open') {
        await connection.rollback();
        connection.release();
        return res.status(400).json({
          success: false,
          message: 'Target shift is not open or does not exist.',
        });
      }
      shift = shiftRows[0];
      const shiftLocCheck = await resolveShiftWriteLocation(req, businessId, connection, {
        terminalRow,
        shiftRow: shift,
        requireActive: false,
      });
      if (!shiftLocCheck.valid) {
        await connection.rollback();
        connection.release();
        return res.status(shiftLocCheck.statusCode).json({
          success: false,
          message: shiftLocCheck.message,
        });
      }
      targetLocationId = shiftLocCheck.locationId;
    }

    // 1b. Block closing shift if any KitchenIn or Pending orders exist for this shift's location
    const uncompletedSummary = await queryUncompletedOrdersSummary(connection, businessId, targetLocationId);
    if (uncompletedSummary.total > 0) {
      await connection.rollback();
      connection.release();
      return res.status(400).json({
        success: false,
        has_uncompleted_orders: true,
        message: formatUncompletedOrdersMessage(uncompletedSummary),
        uncompleted_orders: uncompletedSummary,
      });
    }

    const openedAt = shift.opened_at;
    const [tsRows] = await connection.execute('SELECT NOW() AS close_ts');
    const closedAt = tsRows[0].close_ts;

    // 2. Compute authoritative totals up to closedAt
    const m = await computeShiftMetrics(connection, {
      ...shift,
      status: 'Closed',
      closed_at: closedAt,
      actual_cash: actualCashNum,
    });
    const openingFloat = m.opening_float;
    const finalCashIn = m.total_cash_in;
    const finalCashOut = m.total_cash_out;
    const finalCashSales = m.total_cash_sales;
    const finalCashRefunds = m.total_cash_refunds;
    const finalCardSales = m.total_card_sales;
    const finalUpiSales = m.total_upi_sales;
    const finalOtherSales = m.total_other_sales;
    const expectedCash = m.expected_cash;
    const discrepancy = m.discrepancy;

    const denomsStr = denominations_json
      ? (typeof denominations_json === 'string' ? denominations_json : JSON.stringify(denominations_json))
      : null;

    const resolvedClosingNotes =
      typeof closing_notes === 'string' && closing_notes.trim().length > 0
        ? closing_notes.trim()
        : 'Normal Close Sale';

    // 3. Update shift row to 'Closed'
    await connection.execute(
      `UPDATE cash_shifts SET
         status = 'Closed',
         closed_at = ?,
         closed_by_user_id = ?,
         closed_by_username = ?,
         total_cash_in = ?,
         total_cash_out = ?,
         total_cash_sales = ?,
         total_cash_refunds = ?,
         total_card_sales = ?,
         total_upi_sales = ?,
         total_other_sales = ?,
         expected_cash = ?,
         actual_cash = ?,
         discrepancy = ?,
         denominations_json = ?,
         closing_notes = ?
       WHERE id = ?`,
      [
        closedAt, userId, username,
        finalCashIn, finalCashOut, finalCashSales, finalCashRefunds,
        finalCardSales, finalUpiSales, finalOtherSales,
        expectedCash, actualCashNum, discrepancy,
        denomsStr, resolvedClosingNotes, targetShiftId,
      ]
    );

    // 4. Insert Closing Count into audit ledger
    await connection.execute(
      `INSERT INTO cash_float_transactions (
         shift_id, business_id, location_id, terminal_id, transaction_type,
         amount, reason, notes, user_id, username
       ) VALUES (?, ?, ?, ?, 'Closing Count', ?, 'Shift Closing Physical Cash Count', ?, ?, ?)`,
      [targetShiftId, businessId, targetLocationId, shift.terminal_id, actualCashNum, resolvedClosingNotes, userId, username]
    );

    // 5. Backfill any unlinked orders/refunds during this shift window for the same location
    await connection.execute(
      `UPDATE orders 
          SET cash_shift_id = ? 
        WHERE business_id = ? 
          AND location_id = ?
          AND cash_shift_id IS NULL 
          AND created_at >= ? AND created_at <= ?`,
      [targetShiftId, businessId, targetLocationId, openedAt, closedAt]
    );

    await connection.execute(
      `UPDATE order_refunds 
          SET cash_shift_id = ? 
        WHERE business_id = ? 
          AND location_id = ?
          AND cash_shift_id IS NULL 
          AND created_at >= ? AND created_at <= ?`,
      [targetShiftId, businessId, targetLocationId, openedAt, closedAt]
    );

    await connection.commit();
    connection.release();

    setActiveShiftInCache(businessId, null, targetLocationId);

    // 6. Broadcast shift closed via socket
    try {
      emitToBusiness(businessId, 'cash_float:closed', {
        business_id: businessId,
        location_id: targetLocationId,
        shift_id: targetShiftId,
        shift_number: shift.shift_number,
        closed_by: username,
        actual_cash: actualCashNum,
        expected_cash: expectedCash,
        discrepancy: discrepancy,
      });
    } catch (sockErr) {
      console.warn('Socket broadcast error (non-fatal):', sockErr.message);
    }

    return res.status(200).json({
      success: true,
      message: 'Cash Register shift closed successfully.',
      shift: {
        id: targetShiftId,
        shift_number: shift.shift_number,
        status: 'Closed',
        opening_float: openingFloat,
        total_cash_in: finalCashIn,
        total_cash_out: finalCashOut,
        total_cash_sales: finalCashSales,
        total_cash_refunds: finalCashRefunds,
        total_card_sales: finalCardSales,
        total_upi_sales: finalUpiSales,
        total_credits_sales: m.total_credits_sales,
        total_points_sales: m.total_points_sales,
        total_other_sales: finalOtherSales,
        gross_sales: m.gross_sales,
        net_sales: m.net_sales,
        expected_cash: expectedCash,
        actual_cash: actualCashNum,
        discrepancy: discrepancy,
        opened_by: shift.opened_by_username,
        closed_by: username,
      },
    });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error('closeShift error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to close Cash Register shift.',
      error: error.message,
    });
  }
}

/**
 * GET /api/cash-float/shifts
 * List historical and active cash shifts with filters, pagination, and live metrics.
 */
async function getShiftsHistory(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { startDate, endDate, status, terminalId, page = 1, limit = 20, include_active = 'true' } = req.query;

    const locFilter = buildLocationFilterSql('location_id', req);
    let sql = `SELECT * FROM cash_shifts WHERE business_id = ? AND ${locFilter.clause}`;
    const params = [businessId, ...locFilter.params];

    const shouldIncludeActive = String(include_active) !== 'false' && (!status || status === 'All' || status === 'Open');

    if (startDate && endDate) {
      if (shouldIncludeActive) {
        sql += ' AND (((opened_at >= ? AND opened_at <= ?) OR (closed_at >= ? AND closed_at <= ?)) OR status = \'Open\')';
        params.push(`${startDate} 00:00:00`, `${endDate} 23:59:59`, `${startDate} 00:00:00`, `${endDate} 23:59:59`);
      } else {
        sql += ' AND ((opened_at >= ? AND opened_at <= ?) OR (closed_at >= ? AND closed_at <= ?))';
        params.push(`${startDate} 00:00:00`, `${endDate} 23:59:59`, `${startDate} 00:00:00`, `${endDate} 23:59:59`);
      }
    } else if (startDate) {
      if (shouldIncludeActive) {
        sql += ' AND (opened_at >= ? OR closed_at >= ? OR status = \'Open\')';
        params.push(`${startDate} 00:00:00`, `${startDate} 00:00:00`);
      } else {
        sql += ' AND (opened_at >= ? OR closed_at >= ?)';
        params.push(`${startDate} 00:00:00`, `${startDate} 00:00:00`);
      }
    } else if (endDate) {
      if (shouldIncludeActive) {
        sql += ' AND (opened_at <= ? OR closed_at <= ? OR status = \'Open\')';
        params.push(`${endDate} 23:59:59`, `${endDate} 23:59:59`);
      } else {
        sql += ' AND (opened_at <= ? OR closed_at <= ?)';
        params.push(`${endDate} 23:59:59`, `${endDate} 23:59:59`);
      }
    }

    if (status && status !== 'All') {
      sql += ' AND status = ?';
      params.push(status);
    }
    if (terminalId) {
      sql += ' AND terminal_id = ?';
      params.push(terminalId);
    }

    // Count query
    const countSql = sql.replace('SELECT *', 'SELECT COUNT(*) AS total');
    const [countRows] = await db.query(countSql, params);
    const total = countRows[0].total;

    // Order & paginate: Active shifts ('Open') always prioritized at the top, then newest by id
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 20));
    const offset = (pageNum - 1) * limitNum;

    sql += ' ORDER BY (CASE WHEN status = \'Open\' THEN 0 ELSE 1 END), id DESC LIMIT ? OFFSET ?';
    params.push(limitNum, offset);

    const [rows] = await db.query(sql, params);
    const enrichedShifts = await Promise.all(rows.map((row) => enrichShiftRow(db, row)));

    return res.status(200).json({
      success: true,
      total,
      page: pageNum,
      limit: limitNum,
      shifts: enrichedShifts,
    });
  } catch (error) {
    console.error('getShiftsHistory error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch shifts history.',
      error: error.message,
    });
  }
}

/**
 * GET /api/cash-float/shifts/:id
 * Retrieve full details for a single shift: enriched shift, transactions, orders, refunds.
 * Optional ?terminalId=<id> strictly filters shift metrics, Z-Report summary,
 * transactions, orders, and refunds to that Primary or Subterminal.
 */
async function getShiftDetails(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { id } = req.params;
    const selectedTerminal = await resolveReportTerminal(businessId, req.query.terminalId, req);
    const locFilter = buildLocationFilterSql('location_id', req);

    const [shiftRows] = await db.execute(
      `SELECT * FROM cash_shifts WHERE id = ? AND business_id = ? AND ${locFilter.clause}`,
      [id, businessId, ...locFilter.params]
    );

    if (shiftRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Shift not found.' });
    }

    const rawShift = shiftRows[0];
    const scopeOptions = selectedTerminal ? { terminalId: selectedTerminal.id } : {};
    const m = await computeShiftMetrics(db, rawShift, scopeOptions);
    const shift = formatEnrichedShiftRow(rawShift, m, selectedTerminal);
    const scope = buildShiftScope(rawShift, scopeOptions);

    // Transactions
    const [transactions] = selectedTerminal
      ? await db.execute(
        'SELECT * FROM cash_float_transactions WHERE shift_id = ? AND terminal_id = ? ORDER BY id ASC',
        [id, selectedTerminal.id]
      )
      : await db.execute(
        'SELECT * FROM cash_float_transactions WHERE shift_id = ? ORDER BY id ASC',
        [id]
      );

    // Orders linked or within unlinked shift window
    const [orders] = await db.execute(
      `SELECT id, order_number, order_type, payment_method, split_payments, grand_total, order_status,
              original_amount, round_off_amount, payable_amount,
              terminal_id, terminal_name, terminal_type, created_at, username
         FROM orders
        WHERE ${scope.clause}
        ORDER BY id ASC`,
      scope.params
    );

    for (const ord of orders) {
      if (typeof ord.split_payments === 'string' && ord.split_payments.trim()) {
        try { ord.split_payments = JSON.parse(ord.split_payments); } catch (_) { ord.split_payments = null; }
      }
    }

    // Refunds linked or within unlinked shift window
    const [refunds] = await db.execute(
      `SELECT id, refund_number, order_id, customer_id, refund_type, refund_payment_method, refund_breakdown, refund_total_amount,
              refund_reason, refund_status, terminal_id, terminal_name, terminal_type, created_at, username
         FROM order_refunds
        WHERE ${scope.clause}
        ORDER BY id ASC`,
      scope.params
    );

    return res.status(200).json({
      success: true,
      selected_terminal: selectedTerminal,
      shift,
      summary: {
        shift_id: rawShift.id,
        shift_number: rawShift.shift_number,
        terminal_id: selectedTerminal ? selectedTerminal.id : rawShift.terminal_id,
        terminal_name: selectedTerminal ? selectedTerminal.terminal_name : rawShift.terminal_name,
        terminal_type: selectedTerminal ? selectedTerminal.terminal_type : rawShift.terminal_type,
        is_terminal_report: Boolean(selectedTerminal),
        status: rawShift.status,
        opened_at: rawShift.opened_at,
        closed_at: rawShift.closed_at,
        opened_by: rawShift.opened_by_username,
        closed_by: rawShift.closed_by_username,
        opening_float: m.opening_float,
        cash_in: m.total_cash_in,
        cash_out: m.total_cash_out,
        cash_sales: m.total_cash_sales,
        cash_order_count: m.cash_order_count,
        cash_refunds: m.total_cash_refunds,
        cash_refund_count: m.cash_refund_count,
        non_cash_refunds: m.non_cash_refunds,
        non_cash_refund_count: m.non_cash_refund_count,
        total_refunds: m.total_refunds,
        total_refund_count: m.total_refund_count,
        total_refunded_orders: m.total_refunded_orders,
        refund_breakdown: m.refund_breakdown,
        card_sales: m.total_card_sales,
        card_order_count: m.card_order_count,
        upi_sales: m.total_upi_sales,
        upi_order_count: m.upi_order_count,
        credits_sales: m.total_credits_sales,
        credits_order_count: m.credits_order_count,
        credits: m.credits,
        points_sales: m.total_points_sales,
        points_order_count: m.points_order_count,
        points: m.points,
        other_sales: m.total_other_sales,
        other_order_count: m.other_order_count,
        total_order_count: m.total_order_count,
        payment_breakdown: m.payment_breakdown,
        gross_sales: m.gross_sales,
        net_sales: m.net_sales,
        round_off: m.round_off,
        round_up: m.round_up,
        round_down: m.round_down,
        total_collection: m.total_collection,
        z_report_revenue: m.z_report_revenue,
        expected_cash: m.expected_cash,
        actual_cash: m.actual_cash,
        discrepancy: m.discrepancy,
      },
      transactions,
      orders,
      refunds,
    });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('getShiftDetails error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch shift details.',
      error: error.message,
    });
  }
}

/**
 * GET /api/cash-float/summary/:id
 * Pre-formatted structured payload ready for Shift Z-Report thermal printing.
 * Always computes live metrics from orders, order_refunds, and cash_float_transactions.
 * Optional ?terminalId=<id> scopes the Z-Report strictly to that terminal.
 */
async function getShiftSummary(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { id } = req.params;
    const selectedTerminal = await resolveReportTerminal(businessId, req.query.terminalId, req);
    const locFilter = buildLocationFilterSql('location_id', req);

    const [shiftRows] = await db.execute(
      `SELECT * FROM cash_shifts WHERE id = ? AND business_id = ? AND ${locFilter.clause}`,
      [id, businessId, ...locFilter.params]
    );

    if (shiftRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Shift not found.' });
    }

    const shift = shiftRows[0];
    const scopeOptions = selectedTerminal ? { terminalId: selectedTerminal.id } : {};
    const m = await computeShiftMetrics(db, shift, scopeOptions);

    const includeDrawerDenoms = !selectedTerminal ||
      (Number(selectedTerminal.id) === Number(shift.terminal_id) && m.actual_cash !== null);

    let denoms = {};
    if (includeDrawerDenoms) {
      try {
        if (shift.denominations_json) {
          denoms = typeof shift.denominations_json === 'string'
            ? JSON.parse(shift.denominations_json)
            : shift.denominations_json;
        }
      } catch (_) { }
    }

    return res.status(200).json({
      success: true,
      summary: {
        shift_id: shift.id,
        shift_number: shift.shift_number,
        terminal_id: selectedTerminal ? selectedTerminal.id : shift.terminal_id,
        terminal_name: selectedTerminal ? selectedTerminal.terminal_name : shift.terminal_name,
        terminal_type: selectedTerminal ? selectedTerminal.terminal_type : shift.terminal_type,
        is_terminal_report: Boolean(selectedTerminal),
        status: shift.status,
        opened_at: shift.opened_at,
        closed_at: shift.closed_at,
        opened_by: shift.opened_by_username,
        closed_by: shift.closed_by_username,
        opening_float: m.opening_float,
        cash_in: m.total_cash_in,
        cash_out: m.total_cash_out,
        cash_sales: m.total_cash_sales,
        cash_order_count: m.cash_order_count,
        cash_refunds: m.total_cash_refunds,
        cash_refund_count: m.cash_refund_count,
        non_cash_refunds: m.non_cash_refunds,
        non_cash_refund_count: m.non_cash_refund_count,
        total_refunds: m.total_refunds,
        total_refund_count: m.total_refund_count,
        total_refunded_orders: m.total_refunded_orders,
        refund_breakdown: m.refund_breakdown,
        card_sales: m.total_card_sales,
        card_order_count: m.card_order_count,
        upi_sales: m.total_upi_sales,
        upi_order_count: m.upi_order_count,
        credits_sales: m.total_credits_sales,
        credits_order_count: m.credits_order_count,
        credits: m.credits,
        points_sales: m.total_points_sales,
        points_order_count: m.points_order_count,
        points: m.points,
        other_sales: m.total_other_sales,
        other_order_count: m.other_order_count,
        total_order_count: m.total_order_count,
        payment_breakdown: m.payment_breakdown,
        gross_sales: m.gross_sales,
        net_sales: m.net_sales,
        round_off: m.round_off,
        round_up: m.round_up,
        round_down: m.round_down,
        total_collection: m.total_collection,
        z_report_revenue: m.z_report_revenue,
        expected_cash: m.expected_cash,
        actual_cash: m.actual_cash,
        discrepancy: m.discrepancy,
        denominations: denoms,
        closing_notes: includeDrawerDenoms ? shift.closing_notes : null,
      },
    });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('getShiftSummary error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve shift summary.',
      error: error.message,
    });
  }
}

/**
 * GET /api/cash-float/daily-consolidated
 * Admin / Manager endpoint: Aggregates all shifts on a given business day.
 */
async function getDailyConsolidated(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { date, startDate, endDate } = req.query;

    const now = new Date();
    const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const targetStart = String(startDate || date || localToday).trim();
    const targetEnd = String(endDate || date || localToday).trim();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetStart) || !/^\d{4}-\d{2}-\d{2}$/.test(targetEnd)) {
      return res.status(400).json({
        success: false,
        message: 'Date parameters must use YYYY-MM-DD format.',
      });
    }

    const locFilter = buildLocationFilterSql('location_id', req);
    const [rawShifts] = await db.execute(
      `SELECT * FROM cash_shifts 
        WHERE business_id = ? AND ${locFilter.clause}
          AND (((opened_at >= ? AND opened_at <= ?) OR (closed_at >= ? AND closed_at <= ?)) OR status = 'Open')
        ORDER BY (CASE WHEN status = 'Open' THEN 0 ELSE 1 END), id ASC`,
      [businessId, ...locFilter.params, `${targetStart} 00:00:00`, `${targetEnd} 23:59:59`, `${targetStart} 00:00:00`, `${targetEnd} 23:59:59`]
    );

    const shifts = await Promise.all(rawShifts.map((s) => enrichShiftRow(db, s)));

    let totalOpeningFloat = 0;
    let totalCashIn = 0;
    let totalCashOut = 0;
    let totalCashSales = 0;
    let totalCashRefunds = 0;
    let totalRefunds = 0;
    let totalCardSales = 0;
    let totalUpiSales = 0;
    let totalCreditsSales = 0;
    let totalPointsSales = 0;
    let totalOtherSales = 0;
    let totalGrossSales = 0;
    let totalNetSales = 0;
    let totalExpectedCash = 0;
    let totalActualCash = 0;
    let totalDiscrepancy = 0;
    let closedShiftsCount = 0;
    let dailyTotalRefundedOrders = 0;
    const shiftRefundBreakdowns = [];
    const shiftBreakdowns = [];

    for (const s of shifts) {
      dailyTotalRefundedOrders += Number(s.total_refunded_orders || 0);
      if (s.refund_breakdown) shiftRefundBreakdowns.push(s.refund_breakdown);
      if (s.payment_breakdown) shiftBreakdowns.push(s.payment_breakdown);
      totalOpeningFloat = round2(totalOpeningFloat + round2(s.opening_float));
      totalCashIn = round2(totalCashIn + round2(s.total_cash_in));
      totalCashOut = round2(totalCashOut + round2(s.total_cash_out));
      totalCashSales = round2(totalCashSales + round2(s.total_cash_sales));
      totalCashRefunds = round2(totalCashRefunds + round2(s.total_cash_refunds));
      totalRefunds = round2(totalRefunds + round2(s.total_refunds));
      totalCardSales = round2(totalCardSales + round2(s.total_card_sales));
      totalUpiSales = round2(totalUpiSales + round2(s.total_upi_sales));
      totalCreditsSales = round2(totalCreditsSales + round2(s.total_credits_sales || s.credits || 0));
      totalPointsSales = round2(totalPointsSales + round2(s.total_points_sales || s.points || 0));
      totalOtherSales = round2(totalOtherSales + round2(s.total_other_sales));
      totalGrossSales = round2(totalGrossSales + round2(s.gross_sales));
      totalNetSales = round2(totalNetSales + round2(s.net_sales));
      totalExpectedCash = round2(totalExpectedCash + round2(s.expected_cash));
      if (s.status === 'Closed' && s.actual_cash != null) {
        totalActualCash = round2(totalActualCash + round2(s.actual_cash));
        totalDiscrepancy = round2(totalDiscrepancy + round2(s.discrepancy));
        closedShiftsCount++;
      }
    }

    const shiftZRevenues = shifts.map((s) => s.z_report_revenue).filter(Boolean);
    const dailyZRevenue = mergeZReportRevenues(shiftZRevenues);
    const mergedDailyBreakdown = mergePaymentBreakdowns(shiftBreakdowns);
    const mergedDailyRefundBreakdown = mergeRefundBreakdowns(shiftRefundBreakdowns);

    return res.status(200).json({
      success: true,
      date: targetStart,
      start_date: targetStart,
      end_date: targetEnd,
      total_shifts: shifts.length,
      closed_shifts_count: closedShiftsCount,
      summary: {
        total_opening_float: totalOpeningFloat,
        total_cash_in: totalCashIn,
        total_cash_out: totalCashOut,
        total_cash_sales: totalCashSales,
        total_cash_refunds: totalCashRefunds,
        total_refunds: totalRefunds,
        total_refunded_orders: dailyTotalRefundedOrders,
        refund_breakdown: mergedDailyRefundBreakdown,
        payment_breakdown: mergedDailyBreakdown,
        total_card_sales: totalCardSales,
        total_upi_sales: totalUpiSales,
        total_credits_sales: totalCreditsSales,
        credits: dailyZRevenue.credits !== undefined ? dailyZRevenue.credits : totalCreditsSales,
        total_points_sales: totalPointsSales,
        points: dailyZRevenue.points !== undefined ? dailyZRevenue.points : totalPointsSales,
        total_other_sales: totalOtherSales,
        total_gross_sales: totalGrossSales,
        total_net_sales: totalNetSales,
        total_expected_cash: totalExpectedCash,
        total_actual_cash: totalActualCash,
        total_discrepancy: totalDiscrepancy,
        round_off: dailyZRevenue.round_off,
        round_up: dailyZRevenue.round_up,
        round_down: dailyZRevenue.round_down,
        total_collection: dailyZRevenue.total_collection,
        product_based_tax: dailyZRevenue.product_based_tax,
        z_report_revenue: dailyZRevenue,
      },
      shifts,
    });
  } catch (error) {
    console.error('getDailyConsolidated error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve daily consolidated report.',
      error: error.message,
    });
  }
}

/**
 * GET /api/cash-float/terminal-report
 * Terminal-wise shift report across all Primary and Subterminals for a date
 * (or startDate/endDate range).
 * When ?terminalId=<id> is supplied, also returns the selected terminal's
 * filtered cash movements, orders, and refunds across those shifts.
 */
async function getTerminalShiftReport(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { date, startDate, endDate, terminalId } = req.query;

    const now = new Date();
    const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const targetStart = (startDate || date || localToday).trim();
    const targetEnd = (endDate || date || localToday).trim();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetStart) || !/^\d{4}-\d{2}-\d{2}$/.test(targetEnd)) {
      return res.status(400).json({
        success: false,
        message: 'Date parameters must use YYYY-MM-DD format.',
      });
    }

    const selectedTerminal = await resolveReportTerminal(businessId, terminalId, req);
    const locFilter = buildLocationFilterSql('location_id', req);

    // Fetch all terminals for this business & authorized location(s) (Primary first, then Subterminals)
    const [allTerminalRows] = await db.execute(
      `SELECT id, business_id, location_id, terminal_name, terminal_code, terminal_type, status, print_receipt
         FROM terminals
        WHERE business_id = ? AND ${locFilter.clause}
        ORDER BY (terminal_type = 'Primary') DESC, (status = 'Active') DESC, terminal_name ASC, id ASC`,
      [businessId, ...locFilter.params]
    );

    // Fetch shifts opened or active in the requested date range & authorized location(s)
    const [rawShifts] = await db.execute(
      `SELECT * FROM cash_shifts
        WHERE business_id = ? AND ${locFilter.clause}
          AND (((opened_at >= ? AND opened_at <= ?) OR (closed_at >= ? AND closed_at <= ?)) OR status = 'Open')
        ORDER BY (CASE WHEN status = 'Open' THEN 0 ELSE 1 END), id DESC`,
      [businessId, ...locFilter.params, `${targetStart} 00:00:00`, `${targetEnd} 23:59:59`, `${targetStart} 00:00:00`, `${targetEnd} 23:59:59`]
    );

    // Build report card for every terminal
    const terminalReports = [];
    for (const term of allTerminalRows) {
      const termShifts = [];
      let openingFloat = 0;
      let cashIn = 0;
      let cashOut = 0;
      let cashSales = 0;
      let cashOrderCount = 0;
      let cashRefunds = 0;
      let cashRefundCount = 0;
      let nonCashRefunds = 0;
      let nonCashRefundCount = 0;
      let cardSales = 0;
      let cardOrderCount = 0;
      let upiSales = 0;
      let upiOrderCount = 0;
      let creditsSales = 0;
      let creditsOrderCount = 0;
      let pointsSales = 0;
      let pointsOrderCount = 0;
      let otherSales = 0;
      let otherOrderCount = 0;
      let totalRefunds = 0;
      let refundCount = 0;
      let totalRefundedOrders = 0;
      let grossSales = 0;
      let netSales = 0;
      let expectedCash = 0;
      let orderCount = 0;
      let movementCount = 0;
      let activeShiftCount = 0;
      const shiftBreakdowns = [];
      const shiftRefundBreakdowns = [];
      const shiftZRevenues = [];

      for (const rawShift of rawShifts) {
        if (term.location_id && rawShift.location_id && Number(term.location_id) !== Number(rawShift.location_id)) {
          continue;
        }
        const m = await computeShiftMetrics(db, rawShift, { terminalId: term.id });
        const enriched = formatEnrichedShiftRow(rawShift, m, term);
        const hasActivity =
          m.total_order_count > 0 ||
          m.total_refund_count > 0 ||
          m.movement_count > 0 ||
          Number(rawShift.terminal_id) === Number(term.id);

        if (hasActivity) {
          activeShiftCount++;
        }

        openingFloat = round2(openingFloat + m.opening_float);
        cashIn = round2(cashIn + m.total_cash_in);
        cashOut = round2(cashOut + m.total_cash_out);
        cashSales = round2(cashSales + m.total_cash_sales);
        cashOrderCount += m.cash_order_count;
        cashRefunds = round2(cashRefunds + m.total_cash_refunds);
        cashRefundCount += m.cash_refund_count;
        nonCashRefunds = round2(nonCashRefunds + m.non_cash_refunds);
        nonCashRefundCount += m.non_cash_refund_count;
        cardSales = round2(cardSales + m.total_card_sales);
        cardOrderCount += m.card_order_count;
        upiSales = round2(upiSales + m.total_upi_sales);
        upiOrderCount += m.upi_order_count;
        creditsSales = round2(creditsSales + (m.total_credits_sales || 0));
        creditsOrderCount += (m.credits_order_count || 0);
        pointsSales = round2(pointsSales + (m.total_points_sales || 0));
        pointsOrderCount += (m.points_order_count || 0);
        otherSales = round2(otherSales + m.total_other_sales);
        otherOrderCount += m.other_order_count;
        totalRefunds = round2(totalRefunds + m.total_refunds);
        refundCount += m.total_refund_count;
        totalRefundedOrders += Number(m.total_refunded_orders || 0);
        grossSales = round2(grossSales + m.gross_sales);
        netSales = round2(netSales + m.net_sales);
        expectedCash = round2(expectedCash + m.expected_cash);
        orderCount += m.total_order_count;
        movementCount += m.movement_count;
        shiftBreakdowns.push(m.payment_breakdown);
        if (m.refund_breakdown) shiftRefundBreakdowns.push(m.refund_breakdown);
        if (m.z_report_revenue) shiftZRevenues.push(m.z_report_revenue);

        termShifts.push({
          ...enriched,
          has_activity: hasActivity,
        });
      }

      // Show all Active terminals plus any Inactive terminal that had activity on these shifts
      if (term.status !== 'Active' && activeShiftCount === 0 && orderCount === 0 && movementCount === 0) {
        continue;
      }

      const nonCashSales = round2(cardSales + upiSales + creditsSales + pointsSales + otherSales);
      const nonCashOrderCount = cardOrderCount + upiOrderCount + creditsOrderCount + pointsOrderCount + otherOrderCount;
      const mergedBreakdown = mergePaymentBreakdowns(shiftBreakdowns);
      const mergedRefundBreakdown = mergeRefundBreakdowns(shiftRefundBreakdowns);
      const mergedZRevenue = mergeZReportRevenues(shiftZRevenues);

      terminalReports.push({
        terminal_id: term.id,
        location_id: term.location_id,
        terminal_name: term.terminal_name,
        terminal_code: term.terminal_code,
        terminal_type: term.terminal_type,
        status: term.status,
        print_receipt: term.print_receipt,
        summary: {
          shift_count: activeShiftCount,
          evaluated_shifts_count: rawShifts.length,
          order_count: orderCount,
          refund_count: refundCount,
          movement_count: movementCount,
          opening_float: openingFloat,
          cash_in: cashIn,
          cash_out: cashOut,
          cash_sales: cashSales,
          cash_order_count: cashOrderCount,
          cash_refunds: cashRefunds,
          cash_refund_count: cashRefundCount,
          non_cash_refunds: nonCashRefunds,
          non_cash_refund_count: nonCashRefundCount,
          card_sales: cardSales,
          card_order_count: cardOrderCount,
          upi_sales: upiSales,
          upi_order_count: upiOrderCount,
          credits_sales: creditsSales,
          credits_order_count: creditsOrderCount,
          credits: mergedZRevenue.credits !== undefined ? mergedZRevenue.credits : creditsSales,
          points_sales: pointsSales,
          points_order_count: pointsOrderCount,
          points: mergedZRevenue.points !== undefined ? mergedZRevenue.points : pointsSales,
          other_sales: otherSales,
          other_order_count: otherOrderCount,
          non_cash_sales: nonCashSales,
          non_cash_order_count: nonCashOrderCount,
          total_refunds: totalRefunds,
          total_refunded_orders: totalRefundedOrders,
          gross_sales: grossSales,
          net_sales: netSales,
          round_off: mergedZRevenue.round_off,
          round_up: mergedZRevenue.round_up,
          round_down: mergedZRevenue.round_down,
          total_collection: mergedZRevenue.total_collection,
          product_based_tax: mergedZRevenue.product_based_tax,
          z_report_revenue: mergedZRevenue,
          expected_cash: expectedCash,
          payment_breakdown: mergedBreakdown,
          refund_breakdown: mergedRefundBreakdown,
        },
        shifts: termShifts,
      });
    }

    // Populate detail tables strictly filtered to selectedTerminal when ?terminalId= is given
    let selectedReport = null;
    let selectedShifts = [];
    let selectedTransactions = [];
    let selectedOrders = [];
    let selectedRefunds = [];

    if (selectedTerminal) {
      selectedReport = terminalReports.find(
        (t) => Number(t.terminal_id) === Number(selectedTerminal.id)
      ) || null;
      selectedShifts = selectedReport ? selectedReport.shifts : [];

      const seenOrderIds = new Set();
      const seenRefundIds = new Set();

      for (const rawShift of rawShifts) {
        if (selectedTerminal.location_id && rawShift.location_id && Number(selectedTerminal.location_id) !== Number(rawShift.location_id)) {
          continue;
        }
        const [txRows] = await db.execute(
          `SELECT * FROM cash_float_transactions
            WHERE shift_id = ? AND terminal_id = ?
            ORDER BY id DESC`,
          [rawShift.id, selectedTerminal.id]
        );
        for (const tx of txRows) {
          selectedTransactions.push({
            ...tx,
            shift_number: rawShift.shift_number,
          });
        }

        const scope = buildShiftScope(rawShift, { terminalId: selectedTerminal.id });
        const [ordRows] = await db.execute(
          `SELECT id, order_number, order_type, payment_method, split_payments, grand_total, order_status,
                  original_amount, round_off_amount, payable_amount,
                  terminal_id, terminal_name, terminal_type, created_at, username
             FROM orders
            WHERE ${scope.clause}
            ORDER BY id DESC`,
          scope.params
        );
        for (const ord of ordRows) {
          if (!seenOrderIds.has(ord.id)) {
            seenOrderIds.add(ord.id);
            if (typeof ord.split_payments === 'string' && ord.split_payments.trim()) {
              try { ord.split_payments = JSON.parse(ord.split_payments); } catch (_) { ord.split_payments = null; }
            }
            selectedOrders.push({
              ...ord,
              shift_id: rawShift.id,
              shift_number: rawShift.shift_number,
            });
          }
        }

        const [refRows] = await db.execute(
          `SELECT id, refund_number, order_id, customer_id, refund_type, refund_payment_method, refund_breakdown,
                  refund_total_amount, refund_reason, refund_status,
                  terminal_id, terminal_name, terminal_type, created_at, username
             FROM order_refunds
            WHERE ${scope.clause}
            ORDER BY id DESC`,
          scope.params
        );
        for (const ref of refRows) {
          if (!seenRefundIds.has(ref.id)) {
            seenRefundIds.add(ref.id);
            selectedRefunds.push({
              ...ref,
              shift_id: rawShift.id,
              shift_number: rawShift.shift_number,
            });
          }
        }
      }

      selectedTransactions.sort((a, b) => Number(b.id) - Number(a.id));
      selectedOrders.sort((a, b) => Number(b.id) - Number(a.id));
      selectedRefunds.sort((a, b) => Number(b.id) - Number(a.id));
    }

    return res.status(200).json({
      success: true,
      date: targetStart,
      startDate: targetStart,
      endDate: targetEnd,
      total_shifts: rawShifts.length,
      terminals: terminalReports,
      selected_terminal: selectedReport,
      shifts: selectedShifts,
      transactions: selectedTransactions,
      orders: selectedOrders,
      refunds: selectedRefunds,
    });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('getTerminalShiftReport error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve terminal shift report.',
      error: error.message,
    });
  }
}

/**
 * POST /api/cash-float/sync-batch
 * Idempotently syncs offline cash shifts and mid-shift cash movements created
 * while Offline Mode was enabled. Returns `client_shift_uuid -> server_shift_id`
 * mappings so subsequent offline order batch syncs bind cleanly to shifts.
 */
async function syncCashFloatBatch(req, res) {
  const businessId = resolveBusinessId(req);
  if (!businessId) {
    return res.status(400).json({ success: false, message: 'Business ID is required.' });
  }

  const shiftsInput = Array.isArray(req.body?.shifts) ? req.body.shifts : [];
  const txInput = Array.isArray(req.body?.transactions) ? req.body.transactions : [];
  const defaultTermId = req.body?.terminal_id || req.headers?.['x-terminal-id'] || null;

  const shiftIdMap = {};
  const shiftResults = [];
  const txResults = [];

  for (const s of shiftsInput) {
    const clientShiftUuid = String(s?.client_shift_uuid || '').trim();
    if (!clientShiftUuid) {
      shiftResults.push({ client_shift_uuid: null, status: 'failed', error: 'client_shift_uuid is required.' });
      continue;
    }

    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      const [existing] = await conn.execute(
        'SELECT id, shift_number, status, location_id FROM cash_shifts WHERE business_id = ? AND client_shift_uuid = ? LIMIT 1 FOR UPDATE',
        [businessId, clientShiftUuid]
      );

      let serverShiftId;
      let shiftNumber;
      const targetTermId = parseInt(s.terminal_id || defaultTermId || 0, 10) || null;
      let termRow = null;
      if (targetTermId) {
        const [tRows] = await conn.execute(
          'SELECT id, location_id, terminal_name, terminal_type FROM terminals WHERE id = ? AND business_id = ? LIMIT 1',
          [targetTermId, businessId]
        );
        termRow = tRows[0] || null;
      }
      const locCheck = await resolveShiftWriteLocation(req, businessId, conn, {
        terminalRow: termRow,
        shiftRow: existing[0] || null,
        requireActive: false,
      });
      const targetLocationId = locCheck.valid ? locCheck.locationId : (parseInt(s.location_id, 10) || null);

      const openedAtDate = s.opened_at ? new Date(s.opened_at) : new Date();
      const openedAtSql = Number.isNaN(openedAtDate.getTime())
        ? new Date().toISOString().slice(0, 19).replace('T', ' ')
        : openedAtDate.toISOString().slice(0, 19).replace('T', ' ');
      const closedAtSql = s.closed_at && !Number.isNaN(new Date(s.closed_at).getTime())
        ? new Date(s.closed_at).toISOString().slice(0, 19).replace('T', ' ')
        : null;
      const targetStatus = String(s.status || 'Open') === 'Closed' ? 'Closed' : 'Open';

      if (existing.length > 0) {
        serverShiftId = existing[0].id;
        shiftNumber = existing[0].shift_number;
        if (targetStatus === 'Closed' && existing[0].status !== 'Closed') {
          const actualCashNum = round2(s.actual_cash ?? 0);
          const m = await computeShiftMetrics(conn, {
            ...existing[0],
            status: 'Closed',
            closed_at: closedAtSql || new Date(),
            actual_cash: actualCashNum,
          });
          await conn.execute(
            `UPDATE cash_shifts
                SET status = 'Closed',
                    closed_at = COALESCE(?, NOW()),
                    closed_by_user_id = ?,
                    closed_by_username = ?,
                    total_cash_in = ?, total_cash_out = ?, total_cash_sales = ?,
                    total_cash_refunds = ?, total_card_sales = ?, total_upi_sales = ?,
                    total_other_sales = ?, expected_cash = ?, actual_cash = ?, discrepancy = ?,
                    closing_notes = ?
              WHERE id = ?`,
            [
              closedAtSql,
              s.closed_by_user_id || req.user?.id || 1,
              s.closed_by_username || req.user?.username || 'Cashier',
              m.total_cash_in, m.total_cash_out, m.total_cash_sales,
              m.total_cash_refunds, m.total_card_sales, m.total_upi_sales,
              m.total_other_sales, m.expected_cash, actualCashNum, m.discrepancy,
              s.closing_notes || 'Offline Shift Close',
              serverShiftId,
            ]
          );
        }
        await conn.commit();
        shiftIdMap[clientShiftUuid] = serverShiftId;
        shiftResults.push({ client_shift_uuid: clientShiftUuid, status: 'already_synced', server_shift_id: serverShiftId, shift_number: shiftNumber });
        continue;
      }

      // If another Open shift exists for this location and incoming offline shift is also Open, bind cleanly
      if (targetStatus === 'Open' && targetLocationId) {
        const [activeLoc] = await conn.execute(
          `SELECT id, shift_number FROM cash_shifts WHERE business_id = ? AND location_id = ? AND status = 'Open' LIMIT 1 FOR UPDATE`,
          [businessId, targetLocationId]
        );
        if (activeLoc.length > 0) {
          serverShiftId = activeLoc[0].id;
          shiftNumber = activeLoc[0].shift_number;
          await conn.commit();
          shiftIdMap[clientShiftUuid] = serverShiftId;
          shiftResults.push({ client_shift_uuid: clientShiftUuid, status: 'already_synced', server_shift_id: serverShiftId, shift_number: shiftNumber });
          continue;
        }
      }

      const yyyy = openedAtDate.getFullYear();
      const mm = String(openedAtDate.getMonth() + 1).padStart(2, '0');
      const dd = String(openedAtDate.getDate()).padStart(2, '0');
      const prefix = `SHIFT-${yyyy}${mm}${dd}-`;
      const [numRows] = await conn.execute('SELECT shift_number FROM cash_shifts WHERE shift_number LIKE ? FOR UPDATE', [`${prefix}%`]);
      let maxSeq = 0;
      for (const nr of numRows) {
        const parsed = parseInt(String(nr.shift_number || '').slice(prefix.length), 10);
        if (Number.isFinite(parsed) && parsed > maxSeq) maxSeq = parsed;
      }
      shiftNumber = s.shift_number && await (async () => {
        const [dupe] = await conn.execute('SELECT id FROM cash_shifts WHERE shift_number = ? LIMIT 1', [s.shift_number]);
        return dupe.length === 0;
      })() ? String(s.shift_number).slice(0, 50) : `${prefix}${String(maxSeq + 1).padStart(3, '0')}`;

      const openingFloatNum = round2(s.opening_float ?? 0);
      const actualCashVal = targetStatus === 'Closed' ? round2(s.actual_cash ?? openingFloatNum) : null;
      const denomsStr = s.denominations_json
        ? (typeof s.denominations_json === 'string' ? s.denominations_json : JSON.stringify(s.denominations_json))
        : null;

      const [ins] = await conn.execute(
        `INSERT INTO cash_shifts (
           shift_number, client_shift_uuid, business_id, location_id,
           terminal_id, terminal_name, terminal_type,
           opened_by_user_id, opened_by_username,
           closed_by_user_id, closed_by_username,
           status, opened_at, closed_at,
           opening_float, expected_cash, actual_cash,
           denominations_json, opening_notes, closing_notes, is_offline_synced
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          shiftNumber,
          clientShiftUuid,
          businessId,
          targetLocationId,
          termRow?.id || targetTermId || 1,
          termRow?.terminal_name || s.terminal_name || 'Primary POS',
          termRow?.terminal_type || s.terminal_type || 'Primary',
          s.opened_by_user_id || req.user?.id || 1,
          s.opened_by_username || req.user?.username || 'Cashier',
          targetStatus === 'Closed' ? (s.closed_by_user_id || req.user?.id || 1) : null,
          targetStatus === 'Closed' ? (s.closed_by_username || req.user?.username || 'Cashier') : null,
          targetStatus,
          openedAtSql,
          closedAtSql,
          openingFloatNum,
          openingFloatNum,
          actualCashVal,
          denomsStr,
          s.opening_notes || null,
          s.closing_notes || null,
        ]
      );
      serverShiftId = ins.insertId;
      await conn.execute(
        `INSERT INTO cash_float_transactions (
           shift_id, client_tx_uuid, business_id, location_id, terminal_id,
           transaction_type, amount, reason, notes, user_id, username, created_at
         ) VALUES (?, ?, ?, ?, ?, 'Opening Float', ?, 'Initial Opening Float', ?, ?, ?, ?)`,
        [
          serverShiftId,
          `open:${clientShiftUuid}`,
          businessId,
          targetLocationId,
          termRow?.id || targetTermId || 1,
          openingFloatNum,
          s.opening_notes || null,
          s.opened_by_user_id || req.user?.id || 1,
          s.opened_by_username || req.user?.username || 'Cashier',
          openedAtSql,
        ]
      );

      await conn.commit();
      if (targetStatus === 'Open') {
        setActiveShiftInCache(businessId, serverShiftId, targetLocationId);
      }
      shiftIdMap[clientShiftUuid] = serverShiftId;
      shiftResults.push({ client_shift_uuid: clientShiftUuid, status: 'synced', server_shift_id: serverShiftId, shift_number: shiftNumber });
    } catch (err) {
      await conn.rollback();
      shiftResults.push({ client_shift_uuid: clientShiftUuid, status: 'failed', error: err.message });
    } finally {
      conn.release();
    }
  }

  for (const tx of txInput) {
    const clientTxUuid = String(tx?.client_tx_uuid || '').trim();
    if (!clientTxUuid) {
      txResults.push({ client_tx_uuid: null, status: 'failed', error: 'client_tx_uuid is required.' });
      continue;
    }

    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [existingTx] = await conn.execute(
        'SELECT id, shift_id FROM cash_float_transactions WHERE business_id = ? AND client_tx_uuid = ? LIMIT 1',
        [businessId, clientTxUuid]
      );
      if (existingTx.length > 0) {
        await conn.commit();
        txResults.push({ client_tx_uuid: clientTxUuid, status: 'already_synced', server_tx_id: existingTx[0].id });
        continue;
      }

      let resolvedShiftId = tx.client_shift_uuid && shiftIdMap[tx.client_shift_uuid]
        ? shiftIdMap[tx.client_shift_uuid]
        : (parseInt(tx.shift_id, 10) || null);
      if (!resolvedShiftId || resolvedShiftId <= 0) {
        if (tx.client_shift_uuid) {
          const [sLookup] = await conn.execute(
            'SELECT id FROM cash_shifts WHERE business_id = ? AND client_shift_uuid = ? LIMIT 1',
            [businessId, tx.client_shift_uuid]
          );
          if (sLookup.length > 0) resolvedShiftId = sLookup[0].id;
        }
      }
      if (!resolvedShiftId || resolvedShiftId <= 0) {
        await conn.rollback();
        txResults.push({ client_tx_uuid: clientTxUuid, status: 'failed', error: 'Unable to resolve cash shift for transaction.' });
        continue;
      }

      const [shiftRows] = await conn.execute(
        'SELECT * FROM cash_shifts WHERE id = ? AND business_id = ? LIMIT 1 FOR UPDATE',
        [resolvedShiftId, businessId]
      );
      if (shiftRows.length === 0) {
        await conn.rollback();
        txResults.push({ client_tx_uuid: clientTxUuid, status: 'failed', error: 'Target shift not found.' });
        continue;
      }
      const lockedShift = shiftRows[0];
      const txType = ['Cash In', 'Cash Out', 'Safe Drop', 'No Sale'].includes(tx.transaction_type)
        ? tx.transaction_type
        : 'Cash In';
      const amtNum = round2(tx.amount ?? 0);
      const createdSql = tx.created_at && !Number.isNaN(new Date(tx.created_at).getTime())
        ? new Date(tx.created_at).toISOString().slice(0, 19).replace('T', ' ')
        : new Date().toISOString().slice(0, 19).replace('T', ' ');

      const [insTx] = await conn.execute(
        `INSERT INTO cash_float_transactions (
           shift_id, client_tx_uuid, business_id, location_id, terminal_id,
           transaction_type, amount, reason, notes, user_id, username, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          resolvedShiftId,
          clientTxUuid,
          businessId,
          lockedShift.location_id || null,
          tx.terminal_id || lockedShift.terminal_id || 1,
          txType,
          amtNum,
          tx.reason || 'Offline Cash Movement',
          tx.notes || null,
          tx.user_id || req.user?.id || 1,
          tx.username || req.user?.username || 'Cashier',
          createdSql,
        ]
      );

      const m = await computeShiftMetrics(conn, lockedShift);
      await conn.execute(
        `UPDATE cash_shifts
            SET total_cash_in = ?, total_cash_out = ?, total_cash_sales = ?,
                total_cash_refunds = ?, total_card_sales = ?, total_upi_sales = ?,
                total_other_sales = ?, expected_cash = ?
          WHERE id = ?`,
        [
          m.total_cash_in, m.total_cash_out, m.total_cash_sales,
          m.total_cash_refunds, m.total_card_sales, m.total_upi_sales,
          m.total_other_sales, m.expected_cash, resolvedShiftId,
        ]
      );

      await conn.commit();
      txResults.push({ client_tx_uuid: clientTxUuid, status: 'synced', server_tx_id: insTx.insertId });
    } catch (err) {
      await conn.rollback();
      txResults.push({ client_tx_uuid: clientTxUuid, status: 'failed', error: err.message });
    } finally {
      conn.release();
    }
  }

  return res.status(200).json({
    success: true,
    shift_id_map: shiftIdMap,
    shift_results: shiftResults,
    tx_results: txResults,
  });
}

module.exports = {
  getCashFloatStatus,
  getCurrentShift,
  getUncompletedOrders,
  queryUncompletedOrdersSummary,
  openShift,
  addTransaction,
  closeShift,
  syncCashFloatBatch,
  getShiftsHistory,
  getShiftDetails,
  getShiftSummary,
  getDailyConsolidated,
  getTerminalShiftReport,
  computeShiftMetrics,
  computeZReportRevenueFromOrders,
  mergeZReportRevenues,
  mergeRefundBreakdowns,
  buildShiftScope,
  getActiveShiftFromCache,
  setActiveShiftInCache,
};

