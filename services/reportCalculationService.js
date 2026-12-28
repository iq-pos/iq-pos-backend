const db = require('../config/db');
const {
  computeZReportRevenueFromOrders,
  mergeZReportRevenues,
} = require('../controllers/cashFloatController');
const { getBusinessRoundOffSettings } = require('../utils/roundOffCalculator');
const { buildOptionalLocationFilterSql } = require('../utils/locationValidator');

const round2 = (num) =>
  Math.round(((Number(num) || 0) + Number.EPSILON) * 100) / 100;

const DEFAULT_ORDER_BATCH_SIZE = Math.max(
  200,
  parseInt(process.env.REPORT_ORDER_BATCH_SIZE, 10) || 5000
);

function formatLocalDate(d = new Date()) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function resolveTargetDate(rawDate) {
  const target = rawDate ? String(rawDate).trim() : formatLocalDate(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(target)) {
    return null;
  }
  return target;
}

function resolveTargetDateRange(query = {}) {
  const today = formatLocalDate(new Date());
  const rawStart = (
    query.startDate ||
    query.start_date ||
    query.date ||
    today
  )
    .toString()
    .trim();
  const rawEnd = (
    query.endDate ||
    query.end_date ||
    query.date ||
    rawStart ||
    today
  )
    .toString()
    .trim();

  let startDate = resolveTargetDate(rawStart);
  let endDate = resolveTargetDate(rawEnd);

  if (!startDate || !endDate) {
    return null;
  }

  if (startDate > endDate) {
    const tmp = startDate;
    startDate = endDate;
    endDate = tmp;
  }

  const startDt = `${startDate} 00:00:00`;
  const endDt = `${endDate} 23:59:59`;
  const isRange = startDate !== endDate;
  const label = isRange ? `${startDate} to ${endDate}` : startDate;

  return {
    startDate,
    endDate,
    startDt,
    endDt,
    isRange,
    label,
  };
}

/**
 * Counts inclusive calendar days between YYYY-MM-DD bounds using UTC midnight arithmetic
 * so DST transitions never under/over-count days.
 */
function countInclusiveDays(startDate, endDate) {
  const [sy, sm, sd] = String(startDate).split('-').map(Number);
  const [ey, em, ed] = String(endDate).split('-').map(Number);
  if (!sy || !sm || !sd || !ey || !em || !ed) return 0;
  const startUtc = Date.UTC(sy, sm - 1, sd);
  const endUtc = Date.UTC(ey, em - 1, ed);
  return Math.floor((endUtc - startUtc) / 86400000) + 1;
}

function throwIfAborted(abortSignal) {
  if (abortSignal && abortSignal.aborted) {
    const err = new Error('Report calculation aborted');
    err.name = 'AbortError';
    throw err;
  }
}

async function emitProgress(onProgress, pct) {
  if (typeof onProgress === 'function') {
    await onProgress(Math.max(0, Math.min(100, Math.round(pct))));
  }
}

/**
 * Iterates completed orders in bounded keyset batches (`id > lastId ORDER BY id ASC LIMIT N`)
 * so multi-month / 1,000,000+ order datasets process in constant memory.
 */
async function iterateCompletedOrderBatches(
  businessId,
  startDt,
  endDt,
  {
    locationId = null,
    allowedLocationIds = null,
    selectColumns = 'id',
    batchSize = DEFAULT_ORDER_BATCH_SIZE,
    onBatch,
    onProgress = null,
    progressStart = 20,
    progressEnd = 65,
    abortSignal = null,
  }
) {
  const locFilter = buildOptionalLocationFilterSql('location_id', { locationId, allowedLocationIds });
  let totalOrders = 0;
  if (typeof onProgress === 'function') {
    const [[cntRow]] = await db.execute(
      `SELECT COUNT(*) AS total
         FROM orders
        WHERE business_id = ?
          AND order_status = 'Completed'
          AND created_at >= ? AND created_at <= ?${locFilter.clause}`,
      [businessId, startDt, endDt, ...locFilter.params]
    );
    totalOrders = Number(cntRow?.total || 0);
  }

  let lastId = 0;
  let processed = 0;
  const safeLimit = Math.max(100, Math.min(20000, Number(batchSize) || 5000));

  while (true) {
    throwIfAborted(abortSignal);
    const [orders] = await db.query(
      `SELECT ${selectColumns}
         FROM orders
        WHERE business_id = ?
          AND order_status = 'Completed'
          AND created_at >= ? AND created_at <= ?${locFilter.clause}
          AND id > ?
        ORDER BY id ASC
        LIMIT ${safeLimit}`,
      [businessId, startDt, endDt, ...locFilter.params, lastId]
    );

    if (!orders || orders.length === 0) {
      break;
    }

    lastId = Number(orders[orders.length - 1].id);
    await onBatch(orders);

    processed += orders.length;
    if (typeof onProgress === 'function' && totalOrders > 0) {
      const ratio = Math.min(1, processed / totalOrders);
      await emitProgress(
        onProgress,
        progressStart + ratio * (progressEnd - progressStart)
      );
    }

    if (orders.length < safeLimit) {
      break;
    }
  }

  if (typeof onProgress === 'function') {
    await emitProgress(onProgress, progressEnd);
  }
}

async function fetchOrderRowsWithCouponDetails(orderBatch) {
  if (!orderBatch || orderBatch.length === 0) return [];
  const orderIds = orderBatch.map((o) => o.id);
  const couponRowsByOrder = new Map();

  // Sub-chunk IN clauses at 2,000 IDs to stay well below max_allowed_packet
  const chunkSize = 2000;
  for (let i = 0; i < orderIds.length; i += chunkSize) {
    const idChunk = orderIds.slice(i, i + chunkSize);
    const placeholders = idChunk.map(() => '?').join(',');
    const [scdRows] = await db.query(
      `SELECT scd.sale_id,
              scd.coupon_id,
              scd.coupon_name AS scd_coupon_name,
              scd.coupon_code AS scd_coupon_code,
              scd.coupon_type AS scd_coupon_type,
              scd.actual_discount_amount AS scd_actual_discount_amount,
              c.coupon_name AS c_coupon_name,
              c.coupon_code AS c_coupon_code,
              c.coupon_type AS c_coupon_type
         FROM sales_coupon_details scd
         LEFT JOIN coupons c ON c.id = scd.coupon_id
        WHERE scd.sale_id IN (${placeholders})`,
      idChunk
    );
    for (const r of scdRows) {
      const oid = Number(r.sale_id);
      if (!couponRowsByOrder.has(oid)) couponRowsByOrder.set(oid, []);
      couponRowsByOrder.get(oid).push(r);
    }
  }

  const fallbackCouponIds = Array.from(
    new Set(
      orderBatch
        .filter((o) => o.applied_coupon_id != null && !couponRowsByOrder.has(Number(o.id)))
        .map((o) => Number(o.applied_coupon_id))
        .filter((id) => Number.isFinite(id) && id > 0)
    )
  );
  const directCoupons = new Map();
  if (fallbackCouponIds.length > 0) {
    const placeholders = fallbackCouponIds.map(() => '?').join(',');
    const [cRows] = await db.query(
      `SELECT id, coupon_name, coupon_code, coupon_type
         FROM coupons
        WHERE id IN (${placeholders})`,
      fallbackCouponIds
    );
    for (const c of cRows) {
      directCoupons.set(Number(c.id), c);
    }
  }

  const joined = [];
  for (const ord of orderBatch) {
    const scds = couponRowsByOrder.get(Number(ord.id));
    if (scds && scds.length > 0) {
      for (const s of scds) {
        joined.push({
          ...ord,
          scd_coupon_name: s.scd_coupon_name,
          scd_coupon_code: s.scd_coupon_code,
          scd_coupon_type: s.scd_coupon_type,
          scd_actual_discount_amount: s.scd_actual_discount_amount,
          c_coupon_name: s.c_coupon_name,
          c_coupon_code: s.c_coupon_code,
          c_coupon_type: s.c_coupon_type,
        });
      }
    } else {
      const dc =
        ord.applied_coupon_id != null
          ? directCoupons.get(Number(ord.applied_coupon_id))
          : null;
      joined.push({
        ...ord,
        scd_coupon_name: null,
        scd_coupon_code: null,
        scd_coupon_type: null,
        scd_actual_discount_amount: null,
        c_coupon_name: dc ? dc.coupon_name : null,
        c_coupon_code: dc ? dc.coupon_code : null,
        c_coupon_type: dc ? dc.coupon_type : null,
      });
    }
  }
  return joined;
}

/**
 * Calculates Today's Report summary payload reusing the exact Shift History Z-Report logic
 * with batched keyset iteration for bounded memory usage across huge date ranges.
 */
async function calculateTodaysReportData(
  businessId,
  range,
  {
    locationId = null,
    allowedLocationIds = null,
    onProgress = null,
    abortSignal = null,
    batchSize = DEFAULT_ORDER_BATCH_SIZE,
  } = {}
) {
  const { startDate, endDate, startDt, endDt, isRange, label } = range;

  await emitProgress(onProgress, 10);
  throwIfAborted(abortSignal);

  const ordLoc = buildOptionalLocationFilterSql('location_id', { locationId, allowedLocationIds });
  const orpLoc = buildOptionalLocationFilterSql('orp.location_id', { locationId, allowedLocationIds });
  const rLoc = buildOptionalLocationFilterSql('r.location_id', { locationId, allowedLocationIds });
  const bareLoc = buildOptionalLocationFilterSql('location_id', { locationId, allowedLocationIds });

  const [
    [orderRows],
    [refundRows],
    [totalRefundedOrdersRow],
    [txRows],
    [openShiftRows],
    reportRoundOffSettings,
  ] = await Promise.all([
    // 1. Payment method breakdown (bounded grouped result)
    db.execute(
      `SELECT pm,
              SUM(order_count) AS order_count,
              COALESCE(SUM(total_amount), 0) AS total_amount
         FROM (
           SELECT COALESCE(NULLIF(TRIM(op.payment_method), ''), 'Cash') AS pm,
                  COUNT(DISTINCT o.id) AS order_count,
                  COALESCE(SUM(op.amount), 0) AS total_amount
             FROM (
               SELECT id
                 FROM orders
                WHERE business_id = ?
                  AND order_status = 'Completed'
                  AND created_at >= ? AND created_at <= ?${ordLoc.clause}
             ) o
             JOIN order_payments op ON op.order_id = o.id
            GROUP BY COALESCE(NULLIF(TRIM(op.payment_method), ''), 'Cash')

           UNION ALL

           SELECT COALESCE(NULLIF(TRIM(o.payment_method), ''), 'Cash') AS pm,
                  COUNT(*) AS order_count,
                  COALESCE(SUM(o.payable_amount), 0) AS total_amount
             FROM (
               SELECT id, payment_method, COALESCE(NULLIF(payable_amount, 0), grand_total) AS payable_amount
                 FROM orders
                WHERE business_id = ?
                  AND order_status = 'Completed'
                  AND created_at >= ? AND created_at <= ?${ordLoc.clause}
             ) o
             LEFT JOIN order_payments op ON op.order_id = o.id
            WHERE op.id IS NULL
            GROUP BY COALESCE(NULLIF(TRIM(o.payment_method), ''), 'Cash')
         ) combined
        GROUP BY pm
        ORDER BY total_amount DESC`,
      [businessId, startDt, endDt, ...ordLoc.params, businessId, startDt, endDt, ...ordLoc.params]
    ),
    // 2. Refund breakdown by refund destination
    db.execute(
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
             FROM order_refund_payments orp
            WHERE orp.business_id = ?
              AND orp.refund_status = 'Completed'
              AND orp.created_at >= ? AND orp.created_at <= ?${orpLoc.clause}

           UNION ALL

           SELECT r.id AS refund_id,
                  r.order_id,
                  COALESCE(NULLIF(TRIM(r.refund_payment_method), ''), 'Cash') AS raw_pm,
                  r.refund_total_amount AS amount
             FROM order_refunds r
             LEFT JOIN order_refund_payments orp ON orp.refund_id = r.id
            WHERE r.business_id = ?
              AND r.refund_status = 'Completed'
              AND r.created_at >= ? AND r.created_at <= ?${rLoc.clause}
              AND orp.id IS NULL
         ) combined_refunds
        GROUP BY LOWER(TRIM(COALESCE(NULLIF(raw_pm, ''), 'Cash')))
        ORDER BY total_amount DESC`,
      [businessId, startDt, endDt, ...orpLoc.params, businessId, startDt, endDt, ...rLoc.params]
    ),
    db.execute(
      `SELECT COUNT(DISTINCT order_id) AS total_refunded_orders
         FROM order_refunds
        WHERE business_id = ?
          AND refund_status = 'Completed'
          AND created_at >= ? AND created_at <= ?${bareLoc.clause}`,
      [businessId, startDt, endDt, ...bareLoc.params]
    ),
    // 3. Cash float transactions
    db.execute(
      `SELECT transaction_type,
              COALESCE(SUM(amount), 0) AS total_amount,
              COUNT(*) AS tx_count
         FROM cash_float_transactions
        WHERE business_id = ?
          AND created_at >= ? AND created_at <= ?${bareLoc.clause}
        GROUP BY transaction_type`,
      [businessId, startDt, endDt, ...bareLoc.params]
    ),
    db.execute(
      `SELECT COUNT(*) AS cnt FROM cash_shifts WHERE business_id = ? AND status = 'Open'${bareLoc.clause}`,
      [businessId, ...bareLoc.params]
    ),
    getBusinessRoundOffSettings(db, businessId, locationId),
  ]);

  await emitProgress(onProgress, 20);

  // 4. Keyset-batched Z-Report Revenue & Deductions aggregation
  let mergedZRev = mergeZReportRevenues([]);
  await iterateCompletedOrderBatches(businessId, startDt, endDt, {
    locationId,
    allowedLocationIds,
    selectColumns: `id,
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
      original_amount,
      COALESCE(round_off_amount, 0) AS round_off_amount,
      payable_amount,
      tax_breakdown,
      refunded_tax_breakdown,
      round_off_enabled,
      round_off_type,
      round_off_value,
      COALESCE(refunded_round_off_amount, 0) AS refunded_round_off_amount`,
    batchSize,
    onProgress,
    progressStart: 20,
    progressEnd: 65,
    abortSignal,
    onBatch: async (orderBatch) => {
      const joinedRows = await fetchOrderRowsWithCouponDetails(orderBatch);
      const batchRev = computeZReportRevenueFromOrders(joinedRows, {
        roundOffSettings: reportRoundOffSettings,
      });
      mergedZRev = mergeZReportRevenues([mergedZRev, batchRev]);
    },
  });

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
    } else if (
      pm.includes('upi') ||
      pm.includes('qr') ||
      pm.includes('pay') ||
      pm.includes('gpay')
    ) {
      upiSales = round2(upiSales + amt);
      upiOrderCount += cnt;
    } else if (pm === 'credits' || pm === 'credit' || pm.includes('credit balance')) {
      creditsSales = round2(creditsSales + amt);
      creditsOrderCount += cnt;
    } else if (
      pm === 'points' ||
      pm === 'point' ||
      pm.includes('customer point') ||
      pm.includes('loyalty point')
    ) {
      pointsSales = round2(pointsSales + amt);
      pointsOrderCount += cnt;
    } else {
      otherSales = round2(otherSales + amt);
      otherOrderCount += cnt;
    }
  }

  const totalRefundedOrders = Number(
    totalRefundedOrdersRow[0]?.total_refunded_orders || 0
  );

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
    else if (pm.includes('card')) {
      displayName = rawName.toLowerCase().includes('credit') ? 'Card' : rawName;
    } else if (
      pm === 'upi' ||
      pm === 'gpay' ||
      pm === 'phonepe' ||
      pm === 'paytm'
    ) {
      displayName = 'UPI';
    } else if (pm === 'credits' || pm === 'credit' || pm.includes('credit balance')) {
      displayName = 'Credits';
    } else if (pm === 'points' || pm === 'point') {
      displayName = 'Points';
    }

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

  let openingFloat = 0;
  let cashIn = 0;
  let cashOut = 0;
  let closingCountSum = 0;
  let closingCountTx = 0;

  for (const row of txRows) {
    const amt = round2(row.total_amount);
    const cnt = Number(row.tx_count || 0);
    if (row.transaction_type === 'Opening Float') {
      openingFloat = round2(openingFloat + amt);
    } else if (row.transaction_type === 'Cash In') {
      cashIn = round2(cashIn + amt);
    } else if (
      row.transaction_type === 'Cash Out' ||
      row.transaction_type === 'Safe Drop'
    ) {
      cashOut = round2(cashOut + amt);
    } else if (row.transaction_type === 'Closing Count') {
      closingCountSum = round2(closingCountSum + amt);
      closingCountTx += cnt;
    }
  }

  const hasOpenShift = Number(openShiftRows[0]?.cnt || 0) > 0;
  const expectedCash = round2(
    openingFloat + cashIn - cashOut + cashSales - cashRefunds
  );
  const actualCash = !hasOpenShift && closingCountTx > 0 ? closingCountSum : null;
  const discrepancy = actualCash !== null ? round2(actualCash - expectedCash) : null;

  const grossSales = round2(
    cashSales + cardSales + upiSales + creditsSales + pointsSales + otherSales
  );
  const netSales = round2(grossSales - totalRefunds);
  const totalOrderCount =
    cashOrderCount +
    cardOrderCount +
    upiOrderCount +
    creditsOrderCount +
    pointsOrderCount +
    otherOrderCount;

  const todayNetSales = round2(
    mergedZRev.gross_sales - mergedZRev.discount - mergedZRev.coupons
  );
  const todayTotalCollection = round2(
    todayNetSales + mergedZRev.gst + mergedZRev.round_off
  );
  const zReportRevenue = {
    ...mergedZRev,
    net_sales: todayNetSales,
    total_collection: todayTotalCollection,
  };
  delete zReportRevenue.total_shift_revenue;

  return {
    success: true,
    date: label,
    startDate,
    endDate,
    summary: {
      is_todays_report: true,
      shift_id: null,
      shift_number: isRange ? `SUMMARY (${startDate} to ${endDate})` : `TODAY (${startDate})`,
      terminal_id: null,
      terminal_name: 'All Terminals',
      terminal_type: 'All',
      is_terminal_report: false,
      status: hasOpenShift ? 'Open' : 'Closed',
      opened_at: startDt,
      closed_at: hasOpenShift ? null : endDt,
      opened_by: 'All Staff',
      closed_by: hasOpenShift ? 'Active' : 'All Staff',
      opening_float: openingFloat,
      cash_in: cashIn,
      cash_out: cashOut,
      cash_sales: cashSales,
      cash_order_count: cashOrderCount,
      cash_refunds: cashRefunds,
      cash_refund_count: cashRefundCount,
      non_cash_refunds: nonCashRefunds,
      non_cash_refund_count: nonCashRefundCount,
      total_refunds: totalRefunds,
      total_refund_count: totalRefundCount,
      total_refunded_orders: totalRefundedOrders,
      refund_breakdown: refundBreakdown,
      card_sales: cardSales,
      card_order_count: cardOrderCount,
      upi_sales: upiSales,
      upi_order_count: upiOrderCount,
      credits_sales: creditsSales,
      credits_order_count: creditsOrderCount,
      credits: zReportRevenue.credits !== undefined ? zReportRevenue.credits : creditsSales,
      total_credits_sales: creditsSales,
      points_sales: pointsSales,
      points_order_count: pointsOrderCount,
      points: zReportRevenue.points !== undefined ? zReportRevenue.points : pointsSales,
      total_points_sales: pointsSales,
      other_sales: otherSales,
      other_order_count: otherOrderCount,
      total_order_count: totalOrderCount,
      payment_breakdown: paymentBreakdown,
      gross_sales: grossSales,
      net_sales: netSales,
      gst: zReportRevenue.gst,
      tax_breakdown: zReportRevenue.tax_breakdown || [],
      round_off: zReportRevenue.round_off,
      round_up: zReportRevenue.round_up,
      round_down: zReportRevenue.round_down,
      total_collection: zReportRevenue.total_collection,
      z_report_revenue: zReportRevenue,
      expected_cash: expectedCash,
      actual_cash: actualCash,
      discrepancy,
      denominations: {},
      closing_notes: null,
    },
  };
}

/**
 * Extracts modifier breakdown from legacy multiline `product_name` text when
 * `order_item_modifiers` rows are absent.
 */
function parseLegacyInlineModifiers(rawName, netQty, maxLineNet) {
  const lines = String(rawName || '').split(/\r?\n/).slice(1);
  if (lines.length === 0 || netQty <= 0) return [];

  let activeComboItem = '';
  const parsed = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('>')) {
      activeComboItem = trimmed.replace(/^>\s*/, '').trim();
      continue;
    }
    if (!trimmed.startsWith('•') && !trimmed.startsWith('*')) continue;

    let body = trimmed.replace(/^[•*]\s*/, '').trim();
    let perUnitAmount = 0;
    const priceMatch = body.match(/\(\+[^0-9]*([0-9]+(?:\.[0-9]+)?)\)\s*$/);
    if (priceMatch) {
      perUnitAmount = round2(parseFloat(priceMatch[1]) || 0);
      body = body.slice(0, priceMatch.index).trim();
    }

    let perUnitQty = 1;
    const qtyParenMatch = body.match(/\(x(\d+)\)\s*$/i);
    if (qtyParenMatch) {
      perUnitQty = Math.max(1, parseInt(qtyParenMatch[1], 10) || 1);
      body = body.slice(0, qtyParenMatch.index).trim();
    } else {
      const qtyPlainMatch = body.match(/\sx(\d+)\s*$/i);
      if (qtyPlainMatch) {
        perUnitQty = Math.max(1, parseInt(qtyPlainMatch[1], 10) || 1);
        body = body.slice(0, qtyPlainMatch.index).trim();
      }
    }

    if (!body) continue;
    const displayName =
      activeComboItem && rawLine.startsWith('  ')
        ? `${activeComboItem} - ${body}`
        : body;
    parsed.push({
      modifier_name: displayName,
      qty: perUnitQty * netQty,
      amount: round2(perUnitAmount * netQty),
    });
  }

  const totalParsedAmt = round2(parsed.reduce((s, m) => s + m.amount, 0));
  if (totalParsedAmt > maxLineNet + 0.01 && maxLineNet >= 0) {
    return parsed.map((m) => ({
      ...m,
      amount:
        totalParsedAmt > 0 ? round2((m.amount / totalParsedAmt) * maxLineNet) : 0,
    }));
  }
  return parsed;
}

/**
 * Parses `order_items.variation_options_json` safely into clean `{ attribute_name, option_name }` pairs.
 */
function parseVariationOptions(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch (_) {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((o) => {
      if (!o || typeof o !== 'object') return null;
      const optionName = String(o.option_name ?? o.value ?? '').trim();
      const attrName = String(o.attribute_name ?? o.name ?? '').trim();
      if (!optionName) return null;
      return { attribute_name: attrName, option_name: optionName };
    })
    .filter(Boolean);
}

/**
 * Extracts exact variation identity and display metadata from an `order_items` row
 * without ever losing variation attributes or collapsing distinct variations together.
 */
function extractVariationDetails(row, baseName, parentName) {
  const variationId = row.variation_id != null && Number(row.variation_id) > 0
    ? Number(row.variation_id)
    : null;
  const variationSku = row.variation_sku ? String(row.variation_sku).trim() : null;
  const variationOptions = parseVariationOptions(row.variation_options_json);

  let variationLabel = '';
  if (variationOptions.length > 0) {
    variationLabel = variationOptions
      .map((o) => (o.attribute_name ? `${o.attribute_name}: ${o.option_name}` : o.option_name))
      .join(', ');
  } else if (row.variation_label != null && String(row.variation_label).trim() !== '') {
    variationLabel = String(row.variation_label).trim();
  } else if (baseName && parentName && baseName.toLowerCase() !== parentName.toLowerCase()) {
    const prefix = `${parentName} (`;
    if (baseName.toLowerCase().startsWith(prefix.toLowerCase()) && baseName.endsWith(')')) {
      variationLabel = baseName.slice(prefix.length, -1).trim();
    } else if (baseName.includes('(') && baseName.endsWith(')')) {
      const openIdx = baseName.lastIndexOf('(');
      const inside = baseName.slice(openIdx + 1, -1).trim();
      if (inside) variationLabel = inside;
    }
  }

  let variationKey = '';
  if (variationId) {
    variationKey = `v:${variationId}`;
  } else if (variationLabel) {
    variationKey = `vl:${variationLabel.toLowerCase()}`;
  }

  return {
    variationId,
    variationSku,
    variationLabel: variationLabel || null,
    variationOptions,
    variationKey,
  };
}

/**
 * Calculates Product Report & Category Report data (shared structure) in keyset batches.
 */
async function calculateProductReportData(
  businessId,
  range,
  {
    locationId = null,
    allowedLocationIds = null,
    onProgress = null,
    abortSignal = null,
    batchSize = DEFAULT_ORDER_BATCH_SIZE,
  } = {}
) {
  const { startDate, endDate, startDt, endDt, label } = range;

  await emitProgress(onProgress, 10);
  throwIfAborted(abortSignal);

  const [catalogRows] = await db.execute(
    `SELECT p.id,
            p.name,
            p.category_id,
            COALESCE(NULLIF(TRIM(c.name), ''), 'General') AS category_name
       FROM products p
       LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.business_id = ?`,
    [businessId]
  );

  const productById = new Map();
  const productByName = new Map();
  for (const p of catalogRows) {
    productById.set(Number(p.id), p);
    const nameKey = String(p.name || '').trim().toLowerCase();
    if (nameKey && !productByName.has(nameKey)) {
      productByName.set(nameKey, p);
    }
  }

  const categoryMap = new Map();
  let totalQtySold = 0;
  let totalRefundQty = 0;
  let totalNetQty = 0;
  let totalProductSales = 0;
  let totalProducts = 0;

  await emitProgress(onProgress, 20);

  await iterateCompletedOrderBatches(businessId, startDt, endDt, {
    locationId,
    allowedLocationIds,
    selectColumns: 'id',
    batchSize,
    onProgress,
    progressStart: 20,
    progressEnd: 65,
    abortSignal,
    onBatch: async (orderBatch) => {
      const orderIds = orderBatch.map((o) => o.id);
      const chunkSize = 2000;
      for (let i = 0; i < orderIds.length; i += chunkSize) {
        throwIfAborted(abortSignal);
        const idChunk = orderIds.slice(i, i + chunkSize);
        const placeholders = idChunk.map(() => '?').join(',');
        const [itemRows] = await db.query(
          `SELECT oi.id,
                  oi.order_id,
                  oi.product_id,
                  oi.variation_id,
                  oi.variation_label,
                  oi.variation_sku,
                  oi.variation_options_json,
                  oi.product_name,
                  oi.quantity,
                  COALESCE(oi.refunded_quantity, 0) AS refunded_quantity,
                  oi.price,
                  oi.base_price,
                  oi.total
             FROM order_items oi
            WHERE oi.order_id IN (${placeholders})
            ORDER BY oi.id ASC`,
          idChunk
        );

        const modsByOrderItemId = new Map();
        if (itemRows.length > 0) {
          const oiIds = itemRows.map((r) => Number(r.id)).filter((id) => id > 0);
          for (let j = 0; j < oiIds.length; j += 1000) {
            const oiChunk = oiIds.slice(j, j + 1000);
            const oiPh = oiChunk.map(() => '?').join(',');
            try {
              const [modRows] = await db.query(
                `SELECT order_item_id,
                        included_product_name,
                        modifier_name,
                        unit_price,
                        quantity
                   FROM order_item_modifiers
                  WHERE order_item_id IN (${oiPh})
                  ORDER BY id ASC`,
                oiChunk
              );
              for (const m of modRows) {
                const oiId = Number(m.order_item_id);
                if (!modsByOrderItemId.has(oiId)) modsByOrderItemId.set(oiId, []);
                modsByOrderItemId.get(oiId).push(m);
              }
            } catch (_) {
              // Fallback safely if order_item_modifiers is unavailable in isolated test DBs
            }
          }
        }

        for (const row of itemRows) {
          const pid = row.product_id != null ? Number(row.product_id) : null;
          const rawName = String(row.product_name || 'Product');
          const baseName = rawName.split('\n')[0].trim() || 'Product';
          const baseNameLower = baseName.toLowerCase();
          const strippedName = baseName.includes('(') && baseName.endsWith(')')
            ? baseName.slice(0, baseName.lastIndexOf('(')).trim().toLowerCase()
            : baseNameLower;

          const matchedProd =
            (pid && productById.get(pid)) ||
            productByName.get(baseNameLower) ||
            productByName.get(strippedName) ||
            null;

          const catId =
            matchedProd?.category_id != null ? Number(matchedProd.category_id) : 0;
          const catName = matchedProd?.category_name
            ? String(matchedProd.category_name).trim()
            : 'General';
          const parentName = matchedProd?.name
            ? String(matchedProd.name).trim()
            : (baseName.includes('(') && baseName.endsWith(')') && (row.variation_id || row.variation_label || row.variation_options_json)
                ? baseName.slice(0, baseName.lastIndexOf('(')).trim()
                : baseName);

          const varDetails = extractVariationDetails(row, baseName, parentName);
          const displayName = varDetails.variationLabel
            ? `${parentName} (${varDetails.variationLabel})`
            : parentName;

          const qty = Math.max(0, parseInt(row.quantity, 10) || 0);
          const refQty = Math.min(
            qty,
            Math.max(0, parseInt(row.refunded_quantity, 10) || 0)
          );
          const netQty = Math.max(0, qty - refQty);
          const price = Number(row.price) || 0;
          const lineGross = row.total != null ? Number(row.total) : qty * price;
          const lineNet = round2(Math.max(0, lineGross - refQty * price));

          if (!categoryMap.has(catName)) {
            categoryMap.set(catName, {
              category_id: catId,
              category_name: catName,
              total_qty: 0,
              total_refund_qty: 0,
              total_net_qty: 0,
              total_amount: 0,
              total_base_amount: 0,
              total_modifiers_amount: 0,
              productsMap: new Map(),
            });
          }
          const catEntry = categoryMap.get(catName);
          const baseProdKey =
            pid && pid > 0 ? `id:${pid}` : `name:${parentName.toLowerCase()}`;
          const prodKey = varDetails.variationKey
            ? `${baseProdKey}|${varDetails.variationKey}`
            : baseProdKey;

          if (!catEntry.productsMap.has(prodKey)) {
            catEntry.productsMap.set(prodKey, {
              product_id: pid,
              parent_product_name: parentName,
              product_name: displayName,
              variation_id: varDetails.variationId,
              variation_sku: varDetails.variationSku,
              variation_label: varDetails.variationLabel,
              variation_options: varDetails.variationOptions,
              last_unit_price: round2(price),
              qty_sold: 0,
              refund_qty: 0,
              net_qty: 0,
              net_amount: 0,
              base_net_amount: 0,
              modifiers_net_amount: 0,
              _modsMap: new Map(),
            });
            totalProducts += 1;
          }

          const prodEntry = catEntry.productsMap.get(prodKey);
          prodEntry.last_unit_price = round2(price);
          prodEntry.qty_sold += qty;
          prodEntry.refund_qty += refQty;
          prodEntry.net_qty += netQty;
          prodEntry.net_amount = round2(prodEntry.net_amount + lineNet);

          let itemModsList = [];
          if (netQty > 0) {
            const structuredMods = modsByOrderItemId.get(Number(row.id)) || [];
            if (structuredMods.length > 0) {
              itemModsList = structuredMods.map((m) => {
                const perUnitQty = Math.max(1, parseInt(m.quantity, 10) || 1);
                const modQty = perUnitQty * netQty;
                const modAmt = round2((Number(m.unit_price) || 0) * modQty);
                const incName = m.included_product_name
                  ? String(m.included_product_name).trim()
                  : '';
                const modName =
                  String(m.modifier_name || 'Modifier').trim() || 'Modifier';
                return {
                  modifier_name: incName ? `${incName} - ${modName}` : modName,
                  qty: modQty,
                  amount: modAmt,
                };
              });
            } else {
              itemModsList = parseLegacyInlineModifiers(rawName, netQty, lineNet);
            }
          }

          const rawModsSum = round2(itemModsList.reduce((s, m) => s + m.amount, 0));
          const cappedModsSum = Math.min(lineNet, rawModsSum);
          const lineBaseNet = round2(Math.max(0, lineNet - cappedModsSum));
          prodEntry.base_net_amount = round2(prodEntry.base_net_amount + lineBaseNet);
          prodEntry.modifiers_net_amount = round2(
            prodEntry.modifiers_net_amount + cappedModsSum
          );

          if (itemModsList.length > 0) {
            const scaleFactor =
              rawModsSum > 0 && rawModsSum > cappedModsSum
                ? cappedModsSum / rawModsSum
                : 1;
            for (const m of itemModsList) {
              const modKey = m.modifier_name.toLowerCase();
              if (!prodEntry._modsMap.has(modKey)) {
                prodEntry._modsMap.set(modKey, {
                  modifier_name: m.modifier_name,
                  qty_sold: 0,
                  net_qty: 0,
                  net_amount: 0,
                });
              }
              const modEntry = prodEntry._modsMap.get(modKey);
              modEntry.qty_sold += m.qty;
              modEntry.net_qty += m.qty;
              modEntry.net_amount = round2(
                modEntry.net_amount + round2(m.amount * scaleFactor)
              );
            }
          }

          catEntry.total_qty += qty;
          catEntry.total_refund_qty += refQty;
          catEntry.total_net_qty += netQty;
          catEntry.total_amount = round2(catEntry.total_amount + lineNet);
          catEntry.total_base_amount = round2(catEntry.total_base_amount + lineBaseNet);
          catEntry.total_modifiers_amount = round2(
            catEntry.total_modifiers_amount + cappedModsSum
          );

          totalQtySold += qty;
          totalRefundQty += refQty;
          totalNetQty += netQty;
          totalProductSales = round2(totalProductSales + lineNet);
        }
      }
    },
  });

  const categories = Array.from(categoryMap.values())
    .map((c) => {
      const products = Array.from(c.productsMap.values())
        .map((p) => {
          const modifiers = Array.from(p._modsMap.values());
          const unitPrice = p.net_qty > 0
            ? round2(p.net_amount / p.net_qty)
            : p.last_unit_price;
          return {
            product_id: p.product_id,
            parent_product_name: p.parent_product_name,
            product_name: p.product_name,
            variation_id: p.variation_id,
            variation_sku: p.variation_sku,
            variation_label: p.variation_label,
            variation_options: p.variation_options,
            unit_price: unitPrice,
            qty_sold: p.qty_sold,
            refund_qty: p.refund_qty,
            net_qty: p.net_qty,
            net_amount: p.net_amount,
            base_net_amount: p.base_net_amount,
            modifiers_net_amount: p.modifiers_net_amount,
            modifiers,
          };
        })
        .sort((a, b) => a.product_name.localeCompare(b.product_name));
      const catTotal = round2(c.total_amount);
      const share =
        totalProductSales > 0 ? round2((catTotal / totalProductSales) * 100) : 0;
      return {
        category_id: c.category_id,
        category_name: c.category_name,
        product_count: products.length,
        total_qty: c.total_qty,
        total_refund_qty: c.total_refund_qty,
        total_net_qty: c.total_net_qty,
        total_amount: catTotal,
        total_base_amount: round2(c.total_base_amount),
        total_modifiers_amount: round2(c.total_modifiers_amount),
        percentage_share: share,
        products,
      };
    })
    .sort((a, b) => {
      if (a.category_name === 'General' && b.category_name !== 'General') return 1;
      if (b.category_name === 'General' && a.category_name !== 'General') return -1;
      return a.category_name.localeCompare(b.category_name);
    });

  return {
    success: true,
    date: label,
    startDate,
    endDate,
    categories,
    summary: {
      total_categories: categories.length,
      total_products: totalProducts,
      total_qty: totalQtySold,
      total_refund_qty: totalRefundQty,
      total_net_qty: totalNetQty,
      total_product_sales: round2(totalProductSales),
    },
  };
}

/**
 * Calculates Hourly Sales breakdown in bounded keyset batches.
 */
async function calculateHourlyReportData(
  businessId,
  range,
  {
    locationId = null,
    allowedLocationIds = null,
    onProgress = null,
    abortSignal = null,
    batchSize = DEFAULT_ORDER_BATCH_SIZE,
  } = {}
) {
  const { startDate, endDate, startDt, endDt, label } = range;

  await emitProgress(onProgress, 15);
  throwIfAborted(abortSignal);

  const hourBuckets = new Map();

  await iterateCompletedOrderBatches(businessId, startDt, endDt, {
    locationId,
    allowedLocationIds,
    selectColumns: 'id',
    batchSize,
    onProgress,
    progressStart: 20,
    progressEnd: 65,
    abortSignal,
    onBatch: async (orderBatch) => {
      const orderIds = orderBatch.map((o) => o.id);
      const chunkSize = 2000;
      for (let i = 0; i < orderIds.length; i += chunkSize) {
        throwIfAborted(abortSignal);
        const idChunk = orderIds.slice(i, i + chunkSize);
        const placeholders = idChunk.map(() => '?').join(',');
        const [rows] = await db.query(
          `SELECT
             HOUR(created_at) AS hour_num,
             COUNT(*) AS order_count,
             COALESCE(SUM(GREATEST(0, subtotal - COALESCE(refunded_subtotal, 0))), 0) AS gross_sales,
             COALESCE(SUM(
               GREATEST(0,
                 (CASE
                   WHEN tax_amount IS NOT NULL AND (tax_amount > 0 OR tax_breakdown IS NOT NULL) THEN tax_amount
                   WHEN applied_coupon_id IS NOT NULL OR COALESCE(coupon_discount_amount, 0) > 0 THEN COALESCE(tax_amount, 0)
                   WHEN tax_percentage IS NOT NULL AND tax_percentage > 0 THEN ROUND(GREATEST(0, subtotal - COALESCE(discount_amount, 0)) * (tax_percentage / 100.0), 2)
                   WHEN grand_total > GREATEST(0, subtotal - COALESCE(discount_amount, 0)) THEN ROUND(grand_total - GREATEST(0, subtotal - COALESCE(discount_amount, 0)), 2)
                   ELSE 0
                 END) - COALESCE(refunded_tax_amount, 0)
               )
             ), 0) AS gst,
             COALESCE(SUM(GREATEST(0, COALESCE(discount_amount, 0) - COALESCE(refunded_discount_amount, 0))), 0) AS discount,
             COALESCE(SUM(GREATEST(0, COALESCE(coupon_discount_amount, 0) - COALESCE(refunded_coupon_amount, 0))), 0) AS coupon,
             COALESCE(SUM(
               CASE
                 WHEN EXISTS (SELECT 1 FROM order_payments op WHERE op.order_id = orders.id)
                 THEN (SELECT COALESCE(SUM(op.amount), 0) FROM order_payments op WHERE op.order_id = orders.id AND LOWER(TRIM(op.payment_method)) IN ('credits', 'credit', 'credit balance'))
                 WHEN LOWER(TRIM(COALESCE(payment_method, ''))) IN ('credits', 'credit', 'credit balance')
                 THEN GREATEST(0, grand_total - COALESCE(total_refunded_amount, 0))
                 ELSE 0
               END
             ), 0) AS credits,
             COALESCE(SUM(
               CASE
                 WHEN EXISTS (SELECT 1 FROM order_payments op WHERE op.order_id = orders.id)
                 THEN (SELECT COALESCE(SUM(op.amount), 0) FROM order_payments op WHERE op.order_id = orders.id AND LOWER(TRIM(op.payment_method)) IN ('points', 'point', 'customer points', 'loyalty points'))
                 WHEN LOWER(TRIM(COALESCE(payment_method, ''))) IN ('points', 'point', 'customer points', 'loyalty points')
                 THEN GREATEST(0, grand_total - COALESCE(total_refunded_amount, 0))
                 ELSE 0
               END
             ), 0) AS points,
             COALESCE(SUM(GREATEST(0, grand_total - COALESCE(total_refunded_amount, 0))), 0) AS net_sales
           FROM orders
          WHERE id IN (${placeholders})
          GROUP BY HOUR(created_at)`,
          idChunk
        );

        for (const r of rows) {
          const h = Number(r.hour_num);
          const existing = hourBuckets.get(h) || {
            hour: h,
            order_count: 0,
            gross_sales: 0,
            gst: 0,
            discount: 0,
            coupon: 0,
            credits: 0,
            points: 0,
            net_sales: 0,
          };
          existing.order_count += Number(r.order_count || 0);
          existing.gross_sales = round2(existing.gross_sales + round2(r.gross_sales));
          existing.gst = round2(existing.gst + round2(r.gst));
          existing.discount = round2(existing.discount + round2(r.discount));
          existing.coupon = round2(existing.coupon + round2(r.coupon));
          existing.credits = round2(existing.credits + round2(r.credits));
          existing.points = round2(existing.points + round2(r.points));
          existing.net_sales = round2(existing.net_sales + round2(r.net_sales));
          hourBuckets.set(h, existing);
        }
      }
    },
  });

  let totalOrders = 0;
  let totalGross = 0;
  let totalGst = 0;
  let totalDiscount = 0;
  let totalCoupon = 0;
  let totalCredits = 0;
  let totalPoints = 0;
  let totalNet = 0;

  const hours = Array.from(hourBuckets.values())
    .sort((a, b) => a.hour - b.hour)
    .map((h) => {
      const nextHour = (h.hour + 1) % 24;
      const startLabel = `${String(h.hour).padStart(2, '0')}:00`;
      const endLabel = `${String(nextHour).padStart(2, '0')}:00`;

      totalOrders += h.order_count;
      totalGross = round2(totalGross + h.gross_sales);
      totalGst = round2(totalGst + h.gst);
      totalDiscount = round2(totalDiscount + h.discount);
      totalCoupon = round2(totalCoupon + h.coupon);
      totalCredits = round2(totalCredits + h.credits);
      totalPoints = round2(totalPoints + h.points);
      totalNet = round2(totalNet + h.net_sales);

      return {
        hour: h.hour,
        label: `${startLabel} - ${endLabel}`,
        order_count: h.order_count,
        gross_sales: h.gross_sales,
        gst: h.gst,
        discount: h.discount,
        coupon: h.coupon,
        credits: h.credits,
        points: h.points,
        net_sales: h.net_sales,
      };
    });

  return {
    success: true,
    date: label,
    startDate,
    endDate,
    hours,
    summary: {
      active_hours: hours.length,
      total_orders: totalOrders,
      gross_sales: totalGross,
      gst: totalGst,
      discount: totalDiscount,
      coupon: totalCoupon,
      credits: totalCredits,
      total_credits: totalCredits,
      points: totalPoints,
      total_points: totalPoints,
      net_sales: totalNet,
    },
  };
}

module.exports = {
  resolveTargetDate,
  resolveTargetDateRange,
  countInclusiveDays,
  calculateTodaysReportData,
  calculateProductReportData,
  calculateCategoryReportData: calculateProductReportData,
  calculateHourlyReportData,
};
