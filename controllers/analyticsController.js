const db = require('../config/db');
const { isTransactionStatus, insertUnifiedOrderRow } = require('../utils/orderTransactionsHelper');
const {
  buildOptionalLocationFilterSql,
  buildJunctionLocationFilterSql,
  buildDefaultOverrideJoinSql,
} = require('../utils/locationValidator');

function buildCombinedAnalyticsSourceSql(req = {}) {
  const ordLoc = buildOptionalLocationFilterSql('location_id', req);
  const txLoc = buildOptionalLocationFilterSql('t.location_id', req);
  const sql = `
    SELECT
      'orders' AS source_table,
      id, business_id, order_status, order_type, subtotal, discount_amount,
      coupon_discount_amount, refunded_subtotal, refunded_discount_amount,
      refunded_coupon_amount, tax_amount, tax_breakdown, applied_coupon_id, tax_percentage,
      grand_total, refunded_tax_amount, total_refunded_amount, created_at
    FROM orders
    WHERE business_id = ? AND created_at >= ? AND created_at <= ?${ordLoc.clause}
      AND order_status NOT IN ('Pending', 'KitchenIn')
    UNION ALL
    SELECT
      'transactions' AS source_table,
      t.id, t.business_id, t.order_status, t.order_type, t.subtotal, t.discount_amount,
      t.coupon_discount_amount, t.refunded_subtotal, t.refunded_discount_amount,
      t.refunded_coupon_amount, t.tax_amount, t.tax_breakdown, t.applied_coupon_id, t.tax_percentage,
      t.grand_total, t.refunded_tax_amount, t.total_refunded_amount, t.created_at
    FROM transactions t
    WHERE t.business_id = ? AND t.created_at >= ? AND t.created_at <= ?${txLoc.clause}
      AND t.order_status IN ('Pending', 'KitchenIn')
      AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)
  `;
  return {
    sql,
    buildParams: (bizId, startDt, endDt) => [
      bizId, startDt, endDt, ...ordLoc.params,
      bizId, startDt, endDt, ...txLoc.params,
    ],
  };
}

// Helper to format date as YYYY-MM-DD
function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Helper to get day name abbreviation
function getDayAbbr(dateStr) {
  const days = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  const date = new Date(dateStr + 'T00:00:00');
  return days[date.getDay()];
}

// Helper to format date string for display (e.g., "Jul 24")
function getFormattedDisplayDate(dateStr) {
  const date = new Date(dateStr + 'T00:00:00');
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// GET /api/analytics - Analytics Dashboard Data
async function getAnalyticsData(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.query.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    let { start_date, end_date } = req.query;

    const today = new Date();

    // Default to last 7 days if no dates provided
    if (!end_date) {
      end_date = formatDate(today);
    }

    if (!start_date) {
      const startDateObj = new Date(end_date + 'T00:00:00');
      startDateObj.setDate(startDateObj.getDate() - 6);
      start_date = formatDate(startDateObj);
    }

    const startDateTime = `${start_date} 00:00:00`;
    const endDateTime = `${end_date} 23:59:59`;
    const combinedSrc = buildCombinedAnalyticsSourceSql(req);
    const ordLoc = buildOptionalLocationFilterSql('location_id', req);
    const oLoc = buildOptionalLocationFilterSql('o.location_id', req);

    // 1. Fetch Summary Statistics for current date range
    const [statsResult] = await db.execute(
      `SELECT
        COUNT(*) as total_orders,
        COUNT(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN 1 END) as completed_orders,
        COUNT(CASE WHEN source_table = 'transactions' AND order_status IN ('Pending', 'KitchenIn') THEN 1 END) as pending_orders,
        COUNT(CASE WHEN source_table = 'orders' AND order_status IN ('Cancelled', 'Canceled') THEN 1 END) as cancelled_orders,
        COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN GREATEST(0, grand_total - COALESCE(total_refunded_amount, 0)) ELSE 0 END), 0) as total_revenue,
        COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN GREATEST(0, subtotal - COALESCE(refunded_subtotal, 0)) ELSE 0 END), 0) as total_sales,
        COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN GREATEST(0, COALESCE(discount_amount, 0) + COALESCE(coupon_discount_amount, 0) - COALESCE(refunded_discount_amount, 0) - COALESCE(refunded_coupon_amount, 0)) ELSE 0 END), 0) as total_discount,
        COALESCE(SUM(
          CASE 
            WHEN source_table = 'orders' AND order_status = 'Completed' THEN 
              GREATEST(0,
                (CASE 
                  WHEN tax_amount IS NOT NULL AND (tax_amount > 0 OR tax_breakdown IS NOT NULL) THEN tax_amount
                  WHEN applied_coupon_id IS NOT NULL OR COALESCE(coupon_discount_amount, 0) > 0 THEN COALESCE(tax_amount, 0)
                  WHEN tax_percentage IS NOT NULL AND tax_percentage > 0 THEN ROUND(GREATEST(0, subtotal - COALESCE(discount_amount, 0)) * (tax_percentage / 100.0), 2)
                  WHEN grand_total > GREATEST(0, subtotal - COALESCE(discount_amount, 0)) THEN ROUND(grand_total - GREATEST(0, subtotal - COALESCE(discount_amount, 0)), 2)
                  ELSE 0
                END) - COALESCE(refunded_tax_amount, 0)
              )
            ELSE 0 
          END
        ), 0) as total_tax
      FROM (${combinedSrc.sql}) combined_orders`,
      combinedSrc.buildParams(businessId, startDateTime, endDateTime)
    );

    const summary = statsResult[0] || {
      total_orders: 0,
      completed_orders: 0,
      pending_orders: 0,
      cancelled_orders: 0,
      total_revenue: 0,
      total_sales: 0,
      total_discount: 0,
      total_tax: 0,
    };

    const totalOrders = parseInt(summary.total_orders, 10) || 0;
    const completedOrders = parseInt(summary.completed_orders, 10) || 0;
    const pendingOrders = parseInt(summary.pending_orders, 10) || 0;
    const cancelledOrders = parseInt(summary.cancelled_orders, 10) || 0;
    const totalSales = parseFloat(summary.total_sales) || 0;
    const totalDiscount = parseFloat(summary.total_discount) || 0;
    const totalTax = parseFloat(summary.total_tax) || 0;
    const netSales = parseFloat(Math.max(0, totalSales - totalDiscount).toFixed(2));
    const totalRevenue = netSales; // Net Sales is the true net revenue after discount

    const completionRate = totalOrders > 0 ? parseFloat(((completedOrders / totalOrders) * 100).toFixed(1)) : 0;
    const cancellationRate = totalOrders > 0 ? parseFloat(((cancelledOrders / totalOrders) * 100).toFixed(1)) : 0;

    // 2. Fetch Summary Statistics for PREVIOUS equivalent period (for growth % comparison)
    const startDateObj = new Date(start_date + 'T00:00:00');
    const endDateObj = new Date(end_date + 'T00:00:00');
    const diffTime = Math.abs(endDateObj - startDateObj);
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1; // inclusive days count

    const prevEndDateObj = new Date(startDateObj);
    prevEndDateObj.setDate(prevEndDateObj.getDate() - 1);
    const prevStartDateObj = new Date(prevEndDateObj);
    prevStartDateObj.setDate(prevStartDateObj.getDate() - diffDays + 1);

    const prevStartDate = formatDate(prevStartDateObj);
    const prevEndDate = formatDate(prevEndDateObj);

    const prevStartDateTime = `${prevStartDate} 00:00:00`;
    const prevEndDateTime = `${prevEndDate} 23:59:59`;
    const [prevStatsResult] = await db.execute(
      `SELECT
        COUNT(*) as prev_total_orders,
        COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN GREATEST(0, GREATEST(0, subtotal - COALESCE(refunded_subtotal, 0)) - GREATEST(0, COALESCE(discount_amount, 0) + COALESCE(coupon_discount_amount, 0) - COALESCE(refunded_discount_amount, 0) - COALESCE(refunded_coupon_amount, 0))) ELSE 0 END), 0) as prev_total_revenue
      FROM (${combinedSrc.sql}) prev_combined`,
      combinedSrc.buildParams(businessId, prevStartDateTime, prevEndDateTime)
    );

    const prevSummary = prevStatsResult[0] || { prev_total_orders: 0, prev_total_revenue: 0 };
    const prevTotalOrders = parseInt(prevSummary.prev_total_orders, 10) || 0;
    const prevTotalRevenue = parseFloat(prevSummary.prev_total_revenue) || 0;

    const ordersGrowth = prevTotalOrders > 0
      ? parseFloat((((totalOrders - prevTotalOrders) / prevTotalOrders) * 100).toFixed(1))
      : (totalOrders > 0 ? 100.0 : 0.0);

    const revenueGrowth = prevTotalRevenue > 0
      ? parseFloat((((totalRevenue - prevTotalRevenue) / prevTotalRevenue) * 100).toFixed(1))
      : (totalRevenue > 0 ? 100.0 : 0.0);

    // 3. Fetch Daily Breakdown for every day in [start_date, end_date]
    const [dailyRows] = await db.execute(
      `SELECT
        DATE(created_at) as order_date,
        COUNT(*) as total_orders,
        COUNT(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN 1 END) as completed_orders,
        COUNT(CASE WHEN source_table = 'transactions' AND order_status IN ('Pending', 'KitchenIn') THEN 1 END) as pending_orders,
        COUNT(CASE WHEN source_table = 'orders' AND order_status IN ('Cancelled', 'Canceled') THEN 1 END) as cancelled_orders,
        COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN GREATEST(0, GREATEST(0, subtotal - COALESCE(refunded_subtotal, 0)) - GREATEST(0, COALESCE(discount_amount, 0) + COALESCE(coupon_discount_amount, 0) - COALESCE(refunded_discount_amount, 0) - COALESCE(refunded_coupon_amount, 0))) ELSE 0 END), 0) as revenue,
        COALESCE(SUM(
          CASE 
            WHEN source_table = 'orders' AND order_status = 'Completed' THEN 
              GREATEST(0,
                (CASE 
                  WHEN tax_amount IS NOT NULL AND (tax_amount > 0 OR tax_breakdown IS NOT NULL) THEN tax_amount
                  WHEN applied_coupon_id IS NOT NULL OR COALESCE(coupon_discount_amount, 0) > 0 THEN COALESCE(tax_amount, 0)
                  WHEN tax_percentage IS NOT NULL AND tax_percentage > 0 THEN ROUND(GREATEST(0, subtotal - COALESCE(discount_amount, 0)) * (tax_percentage / 100.0), 2)
                  WHEN grand_total > GREATEST(0, subtotal - COALESCE(discount_amount, 0)) THEN ROUND(grand_total - GREATEST(0, subtotal - COALESCE(discount_amount, 0)), 2)
                  ELSE 0
                END) - COALESCE(refunded_tax_amount, 0)
              )
            ELSE 0 
          END
        ), 0) as tax
      FROM (${combinedSrc.sql}) daily_combined
      GROUP BY DATE(created_at)
      ORDER BY order_date ASC`,
      combinedSrc.buildParams(businessId, startDateTime, endDateTime)
    );

    // Map daily database rows by date key
    const dailyMap = {};
    dailyRows.forEach((row) => {
      // row.order_date can be a Date object or string depending on mysql driver
      const dateStr = row.order_date instanceof Date
        ? formatDate(row.order_date)
        : String(row.order_date).substring(0, 10);
      dailyMap[dateStr] = {
        total_orders: parseInt(row.total_orders, 10) || 0,
        completed_orders: parseInt(row.completed_orders, 10) || 0,
        pending_orders: parseInt(row.pending_orders, 10) || 0,
        cancelled_orders: parseInt(row.cancelled_orders, 10) || 0,
        revenue: parseFloat(row.revenue) || 0,
        tax: parseFloat(row.tax) || 0,
      };
    });

    // Generate continuous list of dates from start_date to end_date
    const dailyData = [];
    let currentIterDate = new Date(startDateObj);
    while (currentIterDate <= endDateObj) {
      const dStr = formatDate(currentIterDate);
      const dayData = dailyMap[dStr] || {
        total_orders: 0,
        completed_orders: 0,
        pending_orders: 0,
        cancelled_orders: 0,
        revenue: 0,
        tax: 0,
      };

      dailyData.push({
        date: dStr,
        day: getDayAbbr(dStr),
        formatted_date: getFormattedDisplayDate(dStr),
        revenue: dayData.revenue,
        tax: dayData.tax || 0,
        total_orders: dayData.total_orders,
        completed_orders: dayData.completed_orders,
        pending_orders: dayData.pending_orders,
        cancelled_orders: dayData.cancelled_orders,
      });

      currentIterDate.setDate(currentIterDate.getDate() + 1);
    }

    // 4–7. Parallel aggregation queries — no individual records loaded
    const [
      [topProducts],
      [topCategories],
      [paymentRows],
      [orderTypeRows],
      [unitsResult],
    ] = await Promise.all([
      // 4. Top 5 Products (adjusted for refunded quantities)
      db.execute(
        `SELECT
          oi.product_name,
          SUM(GREATEST(0, oi.quantity - COALESCE(oi.refunded_quantity, 0))) as total_quantity,
          COALESCE(SUM(GREATEST(0, COALESCE(oi.total, oi.quantity * oi.price) - (COALESCE(oi.refunded_quantity, 0) * oi.price))), 0) as total_sales
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        WHERE o.business_id = ? AND o.created_at >= ? AND o.created_at <= ?${oLoc.clause}
          AND o.order_status = 'Completed'
        GROUP BY oi.product_name
        HAVING total_quantity > 0
        ORDER BY total_sales DESC
        LIMIT 5`,
        [businessId, startDateTime, endDateTime, ...oLoc.params]
      ),
      // 5. Top 5 Categories (adjusted for refunded quantities)
      db.execute(
        `SELECT
          COALESCE(c.name, 'General') as category_name,
          COUNT(DISTINCT o.id) as order_count,
          COALESCE(SUM(GREATEST(0, COALESCE(oi.total, oi.quantity * oi.price) - (COALESCE(oi.refunded_quantity, 0) * oi.price))), 0) as total_sales
        FROM orders o
        JOIN order_items oi ON o.id = oi.order_id
        LEFT JOIN products p ON oi.product_id = p.id
        LEFT JOIN categories c ON p.category_id = c.id
        WHERE o.business_id = ? AND o.created_at >= ? AND o.created_at <= ?${oLoc.clause}
          AND o.order_status = 'Completed'
        GROUP BY COALESCE(c.name, 'General')
        HAVING total_sales > 0
        ORDER BY total_sales DESC
        LIMIT 5`,
        [businessId, startDateTime, endDateTime, ...oLoc.params]
      ),
      // 6. Payment Method Breakdown — aggregates itemized tender from order_payments with legacy fallback
      db.execute(
        `SELECT pm AS payment_method,
                SUM(transaction_count) AS transaction_count,
                COALESCE(SUM(total_amount), 0) AS total_amount
           FROM (
             -- Itemized tender recorded in order_payments (includes split tender and completed single payments)
             SELECT COALESCE(NULLIF(TRIM(op.payment_method), ''), 'Cash') AS pm,
                    COUNT(DISTINCT o.id) AS transaction_count,
                    COALESCE(SUM(op.amount), 0) AS total_amount
               FROM (
                 SELECT id
                   FROM orders
                  WHERE business_id = ? AND created_at >= ? AND created_at <= ?${ordLoc.clause}
                    AND order_status = 'Completed'
               ) o
               JOIN order_payments op ON op.order_id = o.id
              GROUP BY COALESCE(NULLIF(TRIM(op.payment_method), ''), 'Cash')

             UNION ALL

             -- Legacy completed orders without order_payments records
             SELECT COALESCE(NULLIF(TRIM(o.payment_method), ''), 'Cash') AS pm,
                    COUNT(*) AS transaction_count,
                    COALESCE(SUM(GREATEST(0, o.grand_total - COALESCE(o.total_refunded_amount, 0))), 0) AS total_amount
               FROM orders o
               LEFT JOIN order_payments op ON op.order_id = o.id
              WHERE o.business_id = ? AND o.created_at >= ? AND o.created_at <= ?${oLoc.clause}
                AND o.order_status = 'Completed'
                AND op.id IS NULL
              GROUP BY COALESCE(NULLIF(TRIM(o.payment_method), ''), 'Cash')
           ) combined
          GROUP BY pm
          ORDER BY total_amount DESC`,
        [businessId, startDateTime, endDateTime, ...ordLoc.params, businessId, startDateTime, endDateTime, ...oLoc.params]
      ),
      // 7. Order Type Breakdown (combined across orders & transactions)
      db.execute(
        `SELECT
          COALESCE(order_type, 'QuickSale') as order_type,
          COUNT(*) as order_count,
          COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN GREATEST(0, grand_total - COALESCE(total_refunded_amount, 0)) ELSE 0 END), 0) as revenue
        FROM (${combinedSrc.sql}) ot_combined
        GROUP BY COALESCE(order_type, 'QuickSale')`,
        combinedSrc.buildParams(businessId, startDateTime, endDateTime)
      ),
      // 8. Total Units Sold (net of refunded_quantity)
      db.execute(
        `SELECT COALESCE(SUM(GREATEST(0, oi.quantity - COALESCE(oi.refunded_quantity, 0))), 0) as total_units_sold
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        WHERE o.business_id = ? AND o.created_at >= ? AND o.created_at <= ?${oLoc.clause}
          AND o.order_status = 'Completed'`,
        [businessId, startDateTime, endDateTime, ...oLoc.params]
      ),
    ]);

    const totalUnitsSold = parseInt(unitsResult[0]?.total_units_sold, 10) || 0;
    const averageOrderValue = completedOrders > 0
      ? parseFloat((totalRevenue / completedOrders).toFixed(2))
      : 0;

    // Build payment method breakdown map
    const paymentBreakdown = {};
    for (const row of paymentRows) {
      const method = (row.payment_method || 'Cash').trim();
      paymentBreakdown[method] = {
        total_amount: parseFloat(row.total_amount) || 0,
        transaction_count: parseInt(row.transaction_count, 10) || 0,
      };
    }

    // Build order type breakdown map
    const orderTypeBreakdown = {};
    for (const row of orderTypeRows) {
      const type = (row.order_type || 'QuickSale').trim();
      orderTypeBreakdown[type] = {
        order_count: parseInt(row.order_count, 10) || 0,
        revenue: parseFloat(row.revenue) || 0,
      };
    }

    return res.status(200).json({
      success: true,
      range: {
        start_date,
        end_date,
        total_days: dailyData.length,
      },
      stats: {
        total_orders: totalOrders,
        completed_orders: completedOrders,
        pending_orders: pendingOrders,
        cancelled_orders: cancelledOrders,
        completion_rate: completionRate,
        cancellation_rate: cancellationRate,
        total_revenue: totalRevenue,
        orders_growth: ordersGrowth,
        revenue_growth: revenueGrowth,
        total_sales: totalSales,
        total_discount: totalDiscount,
        total_tax: totalTax,
        net_sales: netSales,
        average_order_value: averageOrderValue,
        total_units_sold: totalUnitsSold,
      },
      daily_data: dailyData,
      product_analysis: topProducts.map((p) => ({
        product_name: p.product_name,
        quantity: parseInt(p.total_quantity, 10) || 0,
        total_sales: parseFloat(p.total_sales) || 0,
      })),
      category_analysis: topCategories.map((c) => ({
        category_name: c.category_name,
        order_count: parseInt(c.order_count, 10) || 0,
        total_sales: parseFloat(c.total_sales) || 0,
      })),
      payment_breakdown: paymentBreakdown,
      order_type_breakdown: orderTypeBreakdown,
    });
  } catch (error) {
    console.error('getAnalyticsData error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while fetching analytics data.',
    });
  }
}

// POST /api/analytics/seed - Seed sample analytics data for testing/demo
async function seedSampleData(req, res) {
  try {
    const today = new Date();
    const daysToSeed = 30;

    const sampleProducts = [
      { name: 'Burger Classic', price: 12.50 },
      { name: 'Cheese Pizza', price: 18.00 },
      { name: 'Caesar Salad', price: 9.50 },
      { name: 'Pasta Carbonara', price: 15.00 },
      { name: 'Iced Coffee', price: 4.50 },
      { name: 'Chocolate Cake', price: 7.00 },
      { name: 'Grilled Chicken', price: 16.50 },
    ];

    let totalOrdersCreated = 0;

    for (let i = daysToSeed; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const dateStr = formatDate(d);

      // Create random number of orders for this day (10 to 30)
      const numOrders = Math.floor(Math.random() * 15) + 10;

      for (let j = 0; j < numOrders; j++) {
        const orderNum = 'ORD-SEED-' + Math.floor(100000 + Math.random() * 900000);

        // Status distribution: 80% Completed, 12% Pending, 8% Cancelled
        const rand = Math.random();
        let status = 'Completed';
        if (rand > 0.92) status = 'Cancelled';
        else if (rand > 0.80) status = 'Pending';

        const randHour = Math.floor(Math.random() * 12) + 10; // 10:00 to 22:00
        const randMin = Math.floor(Math.random() * 60);
        const createdAt = `${dateStr} ${String(randHour).padStart(2, '0')}:${String(randMin).padStart(2, '0')}:00`;

        // Pick 1 to 4 items
        const itemCount = Math.floor(Math.random() * 3) + 1;
        let subtotal = 0;
        const itemsToInsert = [];

        for (let k = 0; k < itemCount; k++) {
          const prod = sampleProducts[Math.floor(Math.random() * sampleProducts.length)];
          const qty = Math.floor(Math.random() * 2) + 1;
          const lineTotal = prod.price * qty;
          subtotal += lineTotal;
          itemsToInsert.push({ name: prod.name, price: prod.price, qty, lineTotal });
        }

        const taxRatePct = [0.0, 5.0, 7.0, 9.0, 12.0, 18.0][Math.floor(Math.random() * 6)];
        const taxAmt = parseFloat(((subtotal) * (taxRatePct / 100.0)).toFixed(2));
        const grandTotal = parseFloat((subtotal + taxAmt).toFixed(2));

        const targetTable = isTransactionStatus(status) ? 'transactions' : 'orders';
        const seedBizId = req.businessId || '100';
        const seedLocId = req.locationId || (Array.isArray(req.allowedLocationIds) ? req.allowedLocationIds[0] : null) || null;
        const insertRes = await insertUnifiedOrderRow(db, targetTable, {
          order_number: orderNum,
          business_id: seedBizId,
          location_id: seedLocId,
          subtotal,
          discount_type: 'none',
          discount_value: 0,
          discount_amount: 0,
          tax_percentage: taxRatePct,
          tax_amount: taxAmt,
          grand_total: grandTotal,
          payment_status: 'Paid',
          order_status: status,
          order_type: 'QuickSale',
          created_at: createdAt,
        });

        const orderId = insertRes.insertId;

        for (const item of itemsToInsert) {
          await db.execute(
            `INSERT INTO order_items (business_id, location_id, order_id, product_name, quantity, price, total)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [seedBizId, seedLocId, orderId, item.name, item.qty, item.price, item.lineTotal]
          );
        }

        totalOrdersCreated++;
      }
    }

    return res.status(200).json({
      success: true,
      message: `Seeded ${totalOrdersCreated} orders across the past ${daysToSeed} days.`,
    });
  } catch (error) {
    console.error('seedSampleData error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while seeding sample data.',
    });
  }
}

// GET /api/analytics/product-analysis - Product Performance Analysis
async function getProductAnalysis(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.query.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    let { from_date, to_date, start_date, end_date } = req.query;
    const business_id = businessId;

    const today = new Date();
    const effectiveToDate = to_date || end_date || formatDate(today);

    let effectiveFromDate = from_date || start_date;
    if (!effectiveFromDate) {
      const startDateObj = new Date(effectiveToDate + 'T00:00:00');
      startDateObj.setDate(startDateObj.getDate() - 6);
      effectiveFromDate = formatDate(startDateObj);
    }

    const startDateTime = `${effectiveFromDate} 00:00:00`;
    const endDateTime = `${effectiveToDate} 23:59:59`;

    // 1. Fetch active products from catalog scoped to selected/authorized locations
    const prodLocFilter = buildJunctionLocationFilterSql('product_locations', 'product_id', 'p', req);
    const prodOvJoin = buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);
    const [catalogProducts] = await db.execute(
      `SELECT
        p.id as product_id,
        p.name as product_name,
        COALESCE(c.name, 'General') as category_name,
        COALESCE(p.image_url, '') as image_url,
        COALESCE(pl_ov.price, 0) as selling_price
      FROM products p
      ${prodOvJoin.joinSql}
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE p.business_id = ? AND COALESCE(pl_ov.status, 'Active') = 'Active' AND ${prodLocFilter.clause}`,
      [...prodOvJoin.params, businessId, ...prodLocFilter.params]
    );

    // 2. Fetch order items sold in date range for valid orders
    const oLocFilter = buildOptionalLocationFilterSql('o.location_id', req);
    const queryParams = [startDateTime, endDateTime, ...oLocFilter.params];
    let businessCondition = oLocFilter.clause;
    if (business_id) {
      businessCondition += ' AND o.business_id = ?';
      queryParams.push(business_id);
    }

    const [soldItems] = await db.execute(
      `SELECT
        COALESCE(oi.product_id, p.id) as product_id,
        oi.product_name,
        COALESCE(MAX(c.name), 'General') as category_name,
        COALESCE(MAX(p.image_url), '') as image_url,
        COALESCE(MAX(pl_ov.price), MAX(oi.price), 0) as selling_price,
        COALESCE(SUM(GREATEST(0, oi.quantity - COALESCE(oi.refunded_quantity, 0))), 0) as units_sold,
        COALESCE(SUM(GREATEST(0, COALESCE(oi.total, oi.quantity * oi.price) - (COALESCE(oi.refunded_quantity, 0) * oi.price))), 0) as sales_amount
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN products p ON (oi.product_id IS NOT NULL AND oi.product_id = p.id) OR (oi.product_name = p.name)
      LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = o.location_id
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE o.created_at >= ? AND o.created_at <= ?
        AND (o.order_status = 'Completed' OR o.payment_status = 'Paid' OR o.order_status = 'KitchenIn')
        AND o.order_status NOT IN ('Cancelled', 'Canceled')
        ${businessCondition}
      GROUP BY COALESCE(oi.product_id, p.id), oi.product_name`,
      queryParams
    );

    // 3. Merge catalog products with sold items
    const productMap = new Map();

    for (const p of catalogProducts) {
      const key = (p.name || '').trim().toLowerCase();
      productMap.set(key, {
        product_id: p.product_id,
        product_name: p.product_name,
        category_name: p.category_name,
        image_url: p.image_url,
        selling_price: parseFloat(p.selling_price) || 0.0,
        units_sold: 0,
        sales_amount: 0.0,
      });
    }

    for (const s of soldItems) {
      const key = (s.product_name || '').trim().toLowerCase();
      if (productMap.has(key)) {
        const item = productMap.get(key);
        item.units_sold += parseInt(s.units_sold, 10) || 0;
        item.sales_amount += parseFloat(s.sales_amount) || 0.0;
        if (s.image_url && !item.image_url) item.image_url = s.image_url;
        if (s.selling_price > 0 && item.selling_price === 0) item.selling_price = parseFloat(s.selling_price) || 0.0;
      } else {
        productMap.set(key, {
          product_id: s.product_id || null,
          product_name: s.product_name,
          category_name: s.category_name,
          image_url: s.image_url,
          selling_price: parseFloat(s.selling_price) || 0.0,
          units_sold: parseInt(s.units_sold, 10) || 0,
          sales_amount: parseFloat(s.sales_amount) || 0.0,
        });
      }
    }

    const allProducts = Array.from(productMap.values()).map((p) => {
      const uSold = p.units_sold;
      const sAmt = parseFloat(p.sales_amount.toFixed(2));
      let price = parseFloat(p.selling_price.toFixed(2));
      if (price <= 0 && uSold > 0) {
        price = parseFloat((sAmt / uSold).toFixed(2));
      }

      return {
        product_id: p.product_id,
        product_name: p.product_name,
        product_image: p.image_url,
        image_url: p.image_url,
        category: p.category_name,
        category_name: p.category_name,
        total_units_sold: uSold,
        units_sold: uSold,
        total_sales_value: sAmt,
        sales_amount: sAmt,
        selling_price: price,
        price: price,
      };
    });

    // 4. Fetch daily sales trend for products in date range
    const [dailySalesRows] = await db.execute(
      `SELECT
        DATE_FORMAT(o.created_at, '%Y-%m-%d') as sale_date,
        oi.product_name,
        COALESCE(SUM(GREATEST(0, oi.quantity - COALESCE(oi.refunded_quantity, 0))), 0) as units_sold,
        COALESCE(SUM(GREATEST(0, COALESCE(oi.total, oi.quantity * oi.price) - (COALESCE(oi.refunded_quantity, 0) * oi.price))), 0) as sales_amount
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE o.created_at >= ? AND o.created_at <= ?
        AND (o.order_status = 'Completed' OR o.payment_status = 'Paid' OR o.order_status = 'KitchenIn')
        AND o.order_status NOT IN ('Cancelled', 'Canceled')
        ${businessCondition}
      GROUP BY DATE_FORMAT(o.created_at, '%Y-%m-%d'), oi.product_name
      ORDER BY sale_date ASC`,
      queryParams
    );

    // Sort descending by sales amount for High-Value Products
    const sortedBySalesDesc = [...allProducts].sort((a, b) => {
      if (b.sales_amount !== a.sales_amount) return b.sales_amount - a.sales_amount;
      return b.units_sold - a.units_sold;
    });

    // Sort descending by units sold for Top Most Sold Products
    const sortedByUnitsDesc = [...allProducts].sort((a, b) => {
      if (b.units_sold !== a.units_sold) return b.units_sold - a.units_sold;
      return b.sales_amount - a.sales_amount;
    });

    // Sort ascending by units sold for Low Sales
    const sortedByUnitsAsc = [...allProducts].sort((a, b) => {
      if (a.units_sold !== b.units_sold) return a.units_sold - b.units_sold;
      return a.sales_amount - b.sales_amount;
    });

    const top5HighValueRaw = sortedBySalesDesc.slice(0, 5);
    const top5ByUnitsRaw = sortedByUnitsDesc.slice(0, 5);
    const low5 = sortedByUnitsAsc.slice(0, 5).map((p, idx) => ({ ...p, rank: idx + 1 }));

    // Calculate percentage contribution among Top 5 High-Value products
    const totalTop5HighValueSales = top5HighValueRaw.reduce((sum, p) => sum + p.sales_amount, 0);

    const top5HighValue = top5HighValueRaw.map((p, idx) => {
      const pct = totalTop5HighValueSales > 0 ? (p.sales_amount / totalTop5HighValueSales) * 100 : 0;
      return {
        ...p,
        rank: idx + 1,
        percentage: parseFloat(pct.toFixed(1)),
        percentage_contribution: parseFloat(pct.toFixed(1)),
        percentage_int: Math.round(pct),
      };
    });

    const top5ByUnits = top5ByUnitsRaw.map((p, idx) => ({
      ...p,
      rank: idx + 1,
    }));

    // Build daily date list between start and end date
    const dateList = [];
    const curDate = new Date(effectiveFromDate + 'T00:00:00');
    const endDateObj = new Date(effectiveToDate + 'T00:00:00');

    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    while (curDate <= endDateObj) {
      const dStr = formatDate(curDate);
      const m = months[curDate.getMonth()];
      const d = curDate.getDate();
      dateList.push({
        date: dStr,
        formatted_date: `${m} ${d}`,
      });
      curDate.setDate(curDate.getDate() + 1);
    }

    // Build trend dataset for top 5 high-value products
    const dailyTrend = dateList.map((dObj) => {
      const daySales = dailySalesRows.filter((r) => r.sale_date === dObj.date);
      let totalHighValueDaySales = 0.0;
      const productBreakdown = {};

      for (const p of top5HighValue) {
        const match = daySales.find(
          (r) => (r.product_name || '').trim().toLowerCase() === (p.product_name || '').trim().toLowerCase()
        );
        const pSales = match ? parseFloat(match.sales_amount) || 0.0 : 0.0;
        productBreakdown[p.product_name] = parseFloat(pSales.toFixed(2));
        totalHighValueDaySales += pSales;
      }

      return {
        date: dObj.date,
        formatted_date: dObj.formatted_date,
        total_sales: parseFloat(totalHighValueDaySales.toFixed(2)),
        products: productBreakdown,
      };
    });

    // Most Units Sold
    const mostUnitsProduct = sortedByUnitsDesc[0] || {};

    // Top Sales Value
    const topSalesProduct = sortedBySalesDesc[0] || {};

    // Attention Needed (lowest performing product)
    const lowPerfProduct = sortedByUnitsAsc[0] || {};

    // Best Performing Product (highest revenue + volume)
    const bestProduct = sortedBySalesDesc[0] || {};

    const summary = {
      most_units_sold: {
        product_name: mostUnitsProduct.product_name || 'None',
        total_units_sold: mostUnitsProduct.units_sold || 0,
        total_sales: mostUnitsProduct.sales_amount || 0.0,
        image_url: mostUnitsProduct.image_url || '',
        category_name: mostUnitsProduct.category_name || '-',
      },
      attention_needed: {
        product_name: lowPerfProduct.product_name || 'None',
        total_units_sold: lowPerfProduct.units_sold || 0,
        total_sales: lowPerfProduct.sales_amount || 0.0,
        image_url: lowPerfProduct.image_url || '',
        category_name: lowPerfProduct.category_name || '-',
        reason: (lowPerfProduct.units_sold || 0) === 0 ? 'Zero units sold' : `Only ${lowPerfProduct.units_sold} units sold`,
      },
      top_sales_value: {
        product_name: topSalesProduct.product_name || 'None',
        total_sales: topSalesProduct.sales_amount || 0.0,
        total_units_sold: topSalesProduct.units_sold || 0,
        image_url: topSalesProduct.image_url || '',
        category_name: topSalesProduct.category_name || '-',
      },
      best_performer: {
        product_name: bestProduct.product_name || 'None',
        total_units_sold: bestProduct.units_sold || 0,
        total_sales: bestProduct.sales_amount || 0.0,
        image_url: bestProduct.image_url || '',
        category_name: bestProduct.category_name || '-',
        overall_performance: 'High Volume & Revenue',
      },
    };

    return res.status(200).json({
      success: true,
      range: {
        from_date: effectiveFromDate,
        to_date: effectiveToDate,
      },
      summary,
      top_5_high_value: top5HighValue,
      top_5_most_sold: top5ByUnits,
      top_5_by_units: top5ByUnits,
      daily_trend: dailyTrend,
      top_5: top5ByUnits, // Backwards compatibility
      low_5: low5,
    });
  } catch (error) {
    console.error('getProductAnalysis error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while fetching product analysis.',
    });
  }
}

// GET /api/analytics/category-analysis - Category Performance Analysis
async function getCategoryAnalysis(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.query.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    let { from_date, to_date, start_date, end_date } = req.query;
    const business_id = businessId;

    const today = new Date();
    const effectiveToDate = to_date || end_date || formatDate(today);

    let effectiveFromDate = from_date || start_date;
    if (!effectiveFromDate) {
      const startDateObj = new Date(effectiveToDate + 'T00:00:00');
      startDateObj.setDate(startDateObj.getDate() - 6);
      effectiveFromDate = formatDate(startDateObj);
    }

    const startDateTime = `${effectiveFromDate} 00:00:00`;
    const endDateTime = `${effectiveToDate} 23:59:59`;

    // 1. Fetch active categories and their product counts scoped to location
    const catLocFilter = buildJunctionLocationFilterSql('category_locations', 'category_id', 'c', req);
    const catOvJoin = buildDefaultOverrideJoinSql('category_locations', 'category_id', 'c', 'cl_ov', req);
    const prodLocFilter = buildJunctionLocationFilterSql('product_locations', 'product_id', 'p', req);
    const prodOvJoin = buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);
    const [catalogCategories] = await db.execute(
      `SELECT
        c.id as category_id,
        c.name as category_name,
        COUNT(CASE WHEN COALESCE(pl_ov.status, 'Active') = 'Active' THEN p.id END) as product_count,
        COALESCE(AVG(CASE WHEN COALESCE(pl_ov.status, 'Active') = 'Active' THEN pl_ov.price END), 0) as avg_catalog_price
      FROM categories c
      ${catOvJoin.joinSql}
      LEFT JOIN products p ON p.category_id = c.id AND ${prodLocFilter.clause}
      ${prodOvJoin.joinSql}
      WHERE c.business_id = ? AND COALESCE(cl_ov.status, 'Active') = 'Active' AND ${catLocFilter.clause}
      GROUP BY c.id, c.name`,
      [...catOvJoin.params, ...prodLocFilter.params, ...prodOvJoin.params, businessId, ...catLocFilter.params]
    );

    // 2. Fetch category sales from valid orders in date range
    const oLocFilter = buildOptionalLocationFilterSql('o.location_id', req);
    const queryParams = [startDateTime, endDateTime, ...oLocFilter.params];
    let businessCondition = oLocFilter.clause;
    if (business_id) {
      businessCondition += ' AND o.business_id = ?';
      queryParams.push(business_id);
    }

    const [soldCategories] = await db.execute(
      `SELECT
        COALESCE(c.id, 0) as category_id,
        COALESCE(c.name, 'General') as category_name,
        COALESCE(SUM(GREATEST(0, oi.quantity - COALESCE(oi.refunded_quantity, 0))), 0) as units_sold,
        COALESCE(SUM(GREATEST(0, COALESCE(oi.total, oi.quantity * oi.price) - (COALESCE(oi.refunded_quantity, 0) * oi.price))), 0) as sales_amount
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN products p ON (oi.product_id IS NOT NULL AND oi.product_id = p.id) OR (oi.product_name = p.name)
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE o.created_at >= ? AND o.created_at <= ?
        AND (o.order_status = 'Completed' OR o.payment_status = 'Paid' OR o.order_status = 'KitchenIn')
        AND o.order_status NOT IN ('Cancelled', 'Canceled')
        ${businessCondition}
      GROUP BY COALESCE(c.id, 0), COALESCE(c.name, 'General')`,
      queryParams
    );

    // 3. Merge category catalog with sales data
    const categoryMap = new Map();

    for (const cat of catalogCategories) {
      const key = (cat.category_name || '').trim().toLowerCase();
      categoryMap.set(key, {
        category_id: cat.category_id,
        category_name: cat.category_name,
        product_count: parseInt(cat.product_count, 10) || 0,
        avg_catalog_price: parseFloat(cat.avg_catalog_price) || 0.0,
        units_sold: 0,
        sales_amount: 0.0,
      });
    }

    for (const sc of soldCategories) {
      const key = (sc.category_name || 'General').trim().toLowerCase();
      if (categoryMap.has(key)) {
        const item = categoryMap.get(key);
        item.units_sold += parseInt(sc.units_sold, 10) || 0;
        item.sales_amount += parseFloat(sc.sales_amount) || 0.0;
      } else {
        categoryMap.set(key, {
          category_id: sc.category_id || null,
          category_name: sc.category_name,
          product_count: 0,
          avg_catalog_price: 0.0,
          units_sold: parseInt(sc.units_sold, 10) || 0,
          sales_amount: parseFloat(sc.sales_amount) || 0.0,
        });
      }
    }

    const allCategories = Array.from(categoryMap.values()).map((c) => {
      const unitsSold = c.units_sold;
      const salesAmount = parseFloat(c.sales_amount.toFixed(2));
      const avgSellingValue = unitsSold > 0
        ? parseFloat((salesAmount / unitsSold).toFixed(2))
        : parseFloat((c.avg_catalog_price || 0.0).toFixed(2));

      return {
        category_id: c.category_id,
        category_name: c.category_name,
        product_count: c.product_count,
        total_units_sold: unitsSold,
        units_sold: unitsSold,
        total_sales_value: salesAmount,
        sales_amount: salesAmount,
        avg_selling_value: avgSellingValue,
      };
    });

    // 4. Fetch daily category trend for line chart
    const [dailyCategoryRows] = await db.execute(
      `SELECT
        DATE_FORMAT(o.created_at, '%Y-%m-%d') as sale_date,
        COALESCE(c.name, 'General') as category_name,
        COALESCE(SUM(GREATEST(0, oi.quantity - COALESCE(oi.refunded_quantity, 0))), 0) as units_sold,
        COALESCE(SUM(GREATEST(0, COALESCE(oi.total, oi.quantity * oi.price) - (COALESCE(oi.refunded_quantity, 0) * oi.price))), 0) as sales_amount
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN products p ON (oi.product_id IS NOT NULL AND oi.product_id = p.id) OR (oi.product_name = p.name)
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE o.created_at >= ? AND o.created_at <= ?
        AND (o.order_status = 'Completed' OR o.payment_status = 'Paid' OR o.order_status = 'KitchenIn')
        AND o.order_status NOT IN ('Cancelled', 'Canceled')
        ${businessCondition}
      GROUP BY DATE_FORMAT(o.created_at, '%Y-%m-%d'), COALESCE(c.name, 'General')
      ORDER BY sale_date ASC`,
      queryParams
    );

    // Sort descending by sales amount for Top High-Value Categories
    const sortedBySalesDesc = [...allCategories].sort((a, b) => {
      if (b.sales_amount !== a.sales_amount) return b.sales_amount - a.sales_amount;
      return b.units_sold - a.units_sold;
    });

    // Sort descending by units sold for Top Most Sold Categories
    const sortedByUnitsDesc = [...allCategories].sort((a, b) => {
      if (b.units_sold !== a.units_sold) return b.units_sold - a.units_sold;
      return b.sales_amount - a.sales_amount;
    });

    // Sort ascending by units sold for Low Sales Categories
    const sortedByUnitsAsc = [...allCategories].sort((a, b) => {
      if (a.units_sold !== b.units_sold) return a.units_sold - b.units_sold;
      return a.sales_amount - b.sales_amount;
    });

    const top5HighValueRaw = sortedBySalesDesc.slice(0, 5);
    const top5ByUnitsRaw = sortedByUnitsDesc.slice(0, 5);
    const low5 = sortedByUnitsAsc.slice(0, 5).map((c, idx) => ({ ...c, rank: idx + 1 }));

    // Calculate percentage contribution among Top 5 High-Value categories
    const totalTop5HighValueSales = top5HighValueRaw.reduce((sum, c) => sum + c.sales_amount, 0);

    const top5HighValue = top5HighValueRaw.map((c, idx) => {
      const pct = totalTop5HighValueSales > 0 ? (c.sales_amount / totalTop5HighValueSales) * 100 : 0;
      return {
        ...c,
        rank: idx + 1,
        percentage: parseFloat(pct.toFixed(1)),
        percentage_contribution: parseFloat(pct.toFixed(1)),
        percentage_int: Math.round(pct),
      };
    });

    const top5ByUnits = top5ByUnitsRaw.map((c, idx) => ({
      ...c,
      rank: idx + 1,
    }));

    // Build daily date list between start and end date
    const dateList = [];
    const curDate = new Date(effectiveFromDate + 'T00:00:00');
    const endDateObj = new Date(effectiveToDate + 'T00:00:00');

    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    while (curDate <= endDateObj) {
      const dStr = formatDate(curDate);
      const m = months[curDate.getMonth()];
      const d = curDate.getDate();
      dateList.push({
        date: dStr,
        formatted_date: `${m} ${d}`,
      });
      curDate.setDate(curDate.getDate() + 1);
    }

    // Build trend dataset for top 5 high-value categories
    const dailyTrend = dateList.map((dObj) => {
      const daySales = dailyCategoryRows.filter((r) => r.sale_date === dObj.date);
      let totalHighValueDaySales = 0.0;
      const categoryBreakdown = {};

      for (const c of top5HighValue) {
        const match = daySales.find(
          (r) => (r.category_name || '').trim().toLowerCase() === (c.category_name || '').trim().toLowerCase()
        );
        const cSales = match ? parseFloat(match.sales_amount) || 0.0 : 0.0;
        categoryBreakdown[c.category_name] = parseFloat(cSales.toFixed(2));
        totalHighValueDaySales += cSales;
      }

      return {
        date: dObj.date,
        formatted_date: dObj.formatted_date,
        total_sales: parseFloat(totalHighValueDaySales.toFixed(2)),
        categories: categoryBreakdown,
      };
    });

    // Most Units Sold
    const mostUnitsCategory = sortedByUnitsDesc[0] || {};

    // Top Sales Value
    const topSalesCategory = sortedBySalesDesc[0] || {};

    // Attention Needed (lowest performing category)
    const lowPerfCategory = sortedByUnitsAsc[0] || {};

    // Best Performing Category (highest revenue + volume)
    const bestCategory = sortedBySalesDesc[0] || {};

    const summary = {
      most_units_sold: {
        category_name: mostUnitsCategory.category_name || 'None',
        total_units_sold: mostUnitsCategory.units_sold || 0,
        total_sales: mostUnitsCategory.sales_amount || 0.0,
        product_count: mostUnitsCategory.product_count || 0,
      },
      attention_needed: {
        category_name: lowPerfCategory.category_name || 'None',
        total_units_sold: lowPerfCategory.units_sold || 0,
        total_sales: lowPerfCategory.sales_amount || 0.0,
        product_count: lowPerfCategory.product_count || 0,
        reason: (lowPerfCategory.units_sold || 0) === 0 ? 'Zero category units sold' : `Only ${lowPerfCategory.units_sold} units sold`,
      },
      top_sales_value: {
        category_name: topSalesCategory.category_name || 'None',
        total_sales: topSalesCategory.sales_amount || 0.0,
        total_units_sold: topSalesCategory.units_sold || 0,
        product_count: topSalesCategory.product_count || 0,
      },
      best_performer: {
        category_name: bestCategory.category_name || 'None',
        total_units_sold: bestCategory.units_sold || 0,
        total_sales: bestCategory.sales_amount || 0.0,
        product_count: bestCategory.product_count || 0,
        overall_performance: 'Top Category Performance',
      },
    };

    return res.status(200).json({
      success: true,
      range: {
        from_date: effectiveFromDate,
        to_date: effectiveToDate,
      },
      summary,
      top_5_high_value: top5HighValue,
      top_5_most_sold: top5ByUnits,
      top_5_by_units: top5ByUnits,
      daily_trend: dailyTrend,
      top_5: top5ByUnits, // Backwards compatibility
      low_5: low5,
    });
  } catch (error) {
    console.error('getCategoryAnalysis error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while fetching category analysis.',
    });
  }
}

// ── BACKGROUND REPORT JOB ENDPOINTS ────────────────────────────────

const crypto = require('crypto');
const path = require('path');

/**
 * POST /api/analytics/report-jobs
 * Creates a background report job and returns the job ID immediately.
 */
async function createReportJob(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.body?.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    let { start_date, end_date } = req.body;
    if (!start_date || !end_date) {
      return res.status(400).json({
        success: false,
        message: 'start_date and end_date are required.',
      });
    }

    const jobId = `RPT-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const jobLocId = req.locationId || null;
    const jobLocName = req.location?.name || (req.locationScope === 'all' ? 'All Locations' : null);

    await db.execute(
      `INSERT INTO report_jobs (job_id, business_id, location_id, start_date, end_date, status, progress)
       VALUES (?, ?, ?, ?, ?, 'PENDING', 0)`,
      [jobId, businessId, jobLocId, start_date, end_date]
    );

    // Fire and forget — the worker runs in the background
    try {
      delete require.cache[require.resolve('../services/reportWorker')];
    } catch (_) { }
    const { processReportJob } = require('../services/reportWorker');
    processReportJob(jobId, start_date, end_date, businessId, {
      locationId: jobLocId,
      allowedLocationIds: Array.isArray(req.allowedLocationIds) ? req.allowedLocationIds : null,
      locationName: jobLocName,
    }).catch((err) => {
      console.error(`Report job ${jobId} failed:`, err.message);
    });

    return res.status(201).json({
      success: true,
      job_id: jobId,
      message: 'Report job created. Poll for status.',
    });
  } catch (error) {
    console.error('createReportJob error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to create report job.',
    });
  }
}

/**
 * GET /api/analytics/report-jobs/latest
 * Returns the most recent report job so the app can resume on reopen.
 */
async function getLatestReportJob(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.query?.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    let latestSql = `SELECT job_id, business_id, location_id, start_date, end_date, status, progress,
              file_name, file_path, summary_data, error_message,
              created_at, completed_at
       FROM report_jobs
       WHERE business_id = ?`;
    const latestParams = [businessId];
    if (req.locationId) {
      latestSql += ' AND location_id = ?';
      latestParams.push(req.locationId);
    } else if (req.locationScope === 'all') {
      latestSql += ' AND location_id IS NULL';
    }
    latestSql += ' ORDER BY created_at DESC LIMIT 1';
    const [rows] = await db.execute(latestSql, latestParams);

    if (rows.length === 0) {
      return res.status(200).json({ success: true, job: null });
    }

    const job = rows[0];
    return res.status(200).json({
      success: true,
      job: {
        job_id: job.job_id,
        location_id: job.location_id != null ? Number(job.location_id) : null,
        start_date: job.start_date,
        end_date: job.end_date,
        status: job.status,
        progress: job.progress,
        file_name: job.file_name,
        summary_data: job.summary_data ? JSON.parse(job.summary_data) : null,
        error_message: job.error_message,
        created_at: job.created_at,
        completed_at: job.completed_at,
      },
    });
  } catch (error) {
    console.error('getLatestReportJob error:', error);
    return res.status(500).json({ success: false, message: 'Internal error.' });
  }
}

/**
 * GET /api/analytics/report-jobs/:id
 * Returns the status and details of a specific report job.
 */
async function getReportJobStatus(req, res) {
  try {
    const { id } = req.params;
    const [rows] = await db.execute(
      `SELECT job_id, business_id, location_id, start_date, end_date, status, progress,
              file_name, file_path, summary_data, error_message,
              created_at, completed_at
       FROM report_jobs
       WHERE job_id = ? AND business_id = ?`,
      [id, req.businessId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Job not found.' });
    }
    if (req.user?.role === 'Staff' && rows[0].location_id != null && !(req.allowedLocationIds || []).includes(Number(rows[0].location_id))) {
      return res.status(403).json({ success: false, message: 'Forbidden: Report outside your authorized locations.' });
    }

    const job = rows[0];
    return res.status(200).json({
      success: true,
      job: {
        job_id: job.job_id,
        location_id: job.location_id != null ? Number(job.location_id) : null,
        start_date: job.start_date,
        end_date: job.end_date,
        status: job.status,
        progress: job.progress,
        file_name: job.file_name,
        summary_data: job.summary_data ? JSON.parse(job.summary_data) : null,
        error_message: job.error_message,
        created_at: job.created_at,
        completed_at: job.completed_at,
      },
    });
  } catch (error) {
    console.error('getReportJobStatus error:', error);
    return res.status(500).json({ success: false, message: 'Internal error.' });
  }
}

/**
 * GET /api/analytics/report-jobs/:id/download
 * Streams the generated PDF file to the client.
 */
async function downloadReportPdf(req, res) {
  try {
    const { id } = req.params;
    const [rows] = await db.execute(
      `SELECT business_id, location_id, file_name, file_path, status
       FROM report_jobs
       WHERE job_id = ? AND business_id = ?`,
      [id, req.businessId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Job not found.' });
    }
    if (req.user?.role === 'Staff' && rows[0].location_id != null && !(req.allowedLocationIds || []).includes(Number(rows[0].location_id))) {
      return res.status(403).json({ success: false, message: 'Forbidden: Report outside your authorized locations.' });
    }

    const job = rows[0];
    if (job.status !== 'COMPLETED' || !job.file_path) {
      return res.status(400).json({
        success: false,
        message: `Report is not ready. Status: ${job.status}`,
      });
    }

    const fs = require('fs');
    if (!fs.existsSync(job.file_path)) {
      return res.status(404).json({
        success: false,
        message: 'Report file not found on disk.',
      });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${job.file_name || 'report.pdf'}"`
    );
    const stream = fs.createReadStream(job.file_path);
    stream.pipe(res);
  } catch (error) {
    console.error('downloadReportPdf error:', error);
    return res.status(500).json({ success: false, message: 'Internal error.' });
  }
}

module.exports = {
  getAnalyticsData,
  seedSampleData,
  getProductAnalysis,
  getCategoryAnalysis,
  createReportJob,
  getLatestReportJob,
  getReportJobStatus,
  downloadReportPdf,
};

