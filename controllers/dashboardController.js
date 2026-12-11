const db = require('../config/db');
const { buildOptionalLocationFilterSql } = require('../utils/locationValidator');

// ── Helpers ───────────────────────────────────────────────────

/** Format a Date as YYYY-MM-DD in local time. */
function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Parse a YYYY-MM-DD string into a local midnight Date; falls back to today. */
function parseDate(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parsed = new Date(`${value}T00:00:00`);
    if (!isNaN(parsed.getTime())) return parsed;
  }
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function num(value) {
  const parsed = parseFloat(value);
  return isNaN(parsed) ? 0 : parsed;
}

function int(value) {
  const parsed = parseInt(value, 10);
  return isNaN(parsed) ? 0 : parsed;
}

function round2(value) {
  return Math.round((num(value) + Number.EPSILON) * 100) / 100;
}

/**
 * Percentage change from `previous` to `current`.
 * With no previous value a non-zero current counts as +100%.
 */
function growth(current, previous) {
  if (previous > 0) return round2(((current - previous) / previous) * 100);
  return current > 0 ? 100 : 0;
}

/** Money-bearing statuses. Cancelled orders never contribute to totals. */
const COMPLETED = 'Completed';

/**
 * Totals for one [start, end] window, counted over completed orders only.
 * Order counts additionally exclude cancelled orders but keep open ones,
 * so "Total Orders" reflects everything taken in that day.
 */
async function fetchTotals(startDateTime, endDateTime, businessId, locReq = {}) {
  const ordLoc = buildOptionalLocationFilterSql('location_id', locReq);
  const txLoc = buildOptionalLocationFilterSql('t.location_id', locReq);
  const [rows] = await db.execute(
    `SELECT
       COUNT(*)                                                                  AS total_orders,
       COUNT(CASE WHEN source_table = 'orders' AND order_status IN ('Cancelled', 'Canceled') THEN 1 END) AS cancelled_orders,
       COUNT(CASE WHEN source_table = 'orders' AND order_status = ? THEN 1 END)  AS completed_orders,
       COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = ? THEN GREATEST(0, subtotal - COALESCE(refunded_subtotal, 0)) ELSE 0 END), 0) AS total_sales,
       COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = ? THEN GREATEST(0, grand_total - COALESCE(total_refunded_amount, 0)) ELSE 0 END), 0) AS total_revenue,
       COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = ? THEN GREATEST(0, COALESCE(discount_amount, 0) + COALESCE(coupon_discount_amount, 0) - COALESCE(refunded_discount_amount, 0) - COALESCE(refunded_coupon_amount, 0)) ELSE 0 END), 0) AS total_discount,
       COALESCE(SUM(
         CASE 
           WHEN source_table = 'orders' AND order_status = ? THEN 
             GREATEST(0,
               (CASE 
                 WHEN tax_amount IS NOT NULL AND tax_amount > 0 THEN tax_amount
                 WHEN applied_coupon_id IS NOT NULL OR COALESCE(coupon_discount_amount, 0) > 0 THEN COALESCE(tax_amount, 0)
                 WHEN tax_percentage IS NOT NULL AND tax_percentage > 0 THEN ROUND(GREATEST(0, subtotal - COALESCE(discount_amount, 0)) * (tax_percentage / 100.0), 2)
                 WHEN grand_total > GREATEST(0, subtotal - COALESCE(discount_amount, 0)) THEN ROUND(grand_total - GREATEST(0, subtotal - COALESCE(discount_amount, 0)), 2)
                 ELSE 0
               END) - COALESCE(refunded_tax_amount, 0)
             )
           ELSE 0 
         END
       ), 0) AS total_tax
     FROM (
       SELECT 'orders' AS source_table, id, order_status, subtotal, discount_amount,
              coupon_discount_amount, refunded_subtotal, refunded_discount_amount,
              refunded_coupon_amount, tax_amount, applied_coupon_id, tax_percentage,
              grand_total, refunded_tax_amount, total_refunded_amount
         FROM orders
        WHERE business_id = ? AND created_at >= ? AND created_at <= ?${ordLoc.clause}
          AND order_status NOT IN ('Pending', 'KitchenIn')
       UNION ALL
       SELECT 'transactions' AS source_table, t.id, t.order_status, t.subtotal, t.discount_amount,
              t.coupon_discount_amount, t.refunded_subtotal, t.refunded_discount_amount,
              t.refunded_coupon_amount, t.tax_amount, t.applied_coupon_id, t.tax_percentage,
              t.grand_total, t.refunded_tax_amount, t.total_refunded_amount
         FROM transactions t
        WHERE t.business_id = ? AND t.created_at >= ? AND t.created_at <= ?${txLoc.clause}
          AND t.order_status IN ('Pending', 'KitchenIn')
          AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)
     ) combined_dashboard`,
    [
      COMPLETED,
      COMPLETED,
      COMPLETED,
      COMPLETED,
      COMPLETED,
      businessId,
      startDateTime,
      endDateTime,
      ...ordLoc.params,
      businessId,
      startDateTime,
      endDateTime,
      ...txLoc.params,
    ]
  );

  const row = rows[0] || {};
  const totalOrders = int(row.total_orders) - int(row.cancelled_orders);
  const completedOrders = int(row.completed_orders);
  const totalSales = round2(row.total_sales);
  const totalDiscount = round2(row.total_discount);

  return {
    total_orders: totalOrders < 0 ? 0 : totalOrders,
    completed_orders: completedOrders,
    cancelled_orders: int(row.cancelled_orders),
    total_sales: totalSales,
    total_revenue: round2(row.total_revenue),
    total_discount: totalDiscount,
    total_tax: round2(row.total_tax),
    net_sales: round2(Math.max(0, totalSales - totalDiscount)),
    avg_order_value: completedOrders > 0 ? round2(num(row.total_revenue) / completedOrders) : 0,
  };
}

/** Best-selling product (by units) in a window, with its image for the UI. */
async function fetchTopProduct(startDateTime, endDateTime, businessId, locReq = {}) {
  const oLoc = buildOptionalLocationFilterSql('o.location_id', locReq);
  const [rows] = await db.execute(
    `SELECT
       oi.product_name,
       MAX(p.image_url)          AS image_url,
       SUM(GREATEST(0, oi.quantity - COALESCE(oi.refunded_quantity, 0))) AS quantity,
       COALESCE(SUM(GREATEST(0, COALESCE(oi.total, oi.quantity * oi.price) - (COALESCE(oi.refunded_quantity, 0) * oi.price))), 0) AS revenue
     FROM order_items oi
     JOIN orders o        ON o.id = oi.order_id
     LEFT JOIN products p ON p.id = oi.product_id
     WHERE o.business_id = ? AND o.created_at >= ? AND o.created_at <= ?${oLoc.clause}
       AND o.order_status = ?
     GROUP BY oi.product_name
     HAVING quantity > 0
     ORDER BY quantity DESC, revenue DESC
     LIMIT 1`,
    [businessId, startDateTime, endDateTime, ...oLoc.params, COMPLETED]
  );

  if (rows.length === 0) return null;

  return {
    product_name: rows[0].product_name,
    image_url: rows[0].image_url || null,
    quantity: int(rows[0].quantity),
    revenue: round2(rows[0].revenue),
  };
}

// ── GET /api/dashboard/summary ────────────────────────────────
// Query: date=YYYY-MM-DD (defaults to today)
//
// Every card on the dashboard's top row comes from this one call, together
// with the previous day's equivalents that drive the trend badges.
async function getSummary(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.query?.business_id || req.headers?.['x-business-id'];
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const day = parseDate(req.query.date);
    const dayStr = formatDate(day);

    const prevDay = new Date(day);
    prevDay.setDate(prevDay.getDate() - 1);
    const prevDayStr = formatDate(prevDay);

    const [current, previous, topProduct] = await Promise.all([
      fetchTotals(`${dayStr} 00:00:00`, `${dayStr} 23:59:59`, businessId, req),
      fetchTotals(`${prevDayStr} 00:00:00`, `${prevDayStr} 23:59:59`, businessId, req),
      fetchTopProduct(`${dayStr} 00:00:00`, `${dayStr} 23:59:59`, businessId, req),
    ]);

    // Share of gross sales given away as discount, and the blended tax rate
    // actually applied — both shown as the cards' sub-labels.
    const discountRate = current.total_sales > 0
      ? round2((current.total_discount / current.total_sales) * 100)
      : 0;
    const taxRate = current.net_sales > 0
      ? round2((current.total_tax / current.net_sales) * 100)
      : 0;

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: req.locationId ?? null,
      date: dayStr,
      summary: {
        ...current,
        discount_rate: discountRate,
        tax_rate: taxRate,
        top_product: topProduct,
      },
      previous: {
        date: prevDayStr,
        ...previous,
      },
      growth: {
        sales: growth(current.total_sales, previous.total_sales),
        revenue: growth(current.total_revenue, previous.total_revenue),
        orders: growth(current.total_orders, previous.total_orders),
        avg_order_value: growth(current.avg_order_value, previous.avg_order_value),
        net_sales: growth(current.net_sales, previous.net_sales),
      },
    });
  } catch (error) {
    console.error('getSummary error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while fetching dashboard summary.',
    });
  }
}

// ── GET /api/dashboard/sales-trend ────────────────────────────
// Query: mode=daily|weekly, points=<2..30> (default 7), end=YYYY-MM-DD
//
// daily  → one point per day for the last `points` days.
// weekly → one point per week (Mon–Sun) for the last `points` weeks.
async function getSalesTrend(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.query?.business_id || req.headers?.['x-business-id'];
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const mode = req.query.mode === 'weekly' ? 'weekly' : 'daily';
    const points = Math.min(30, Math.max(2, int(req.query.points) || 7));
    const end = parseDate(req.query.end);

    // Build the buckets first so days without orders still appear as zeros.
    const buckets = [];

    if (mode === 'daily') {
      for (let i = points - 1; i >= 0; i--) {
        const d = new Date(end);
        d.setDate(d.getDate() - i);
        buckets.push({
          start: d,
          end: d,
          label: DAY_LABELS[d.getDay()],
          sub_label: `${MONTH_LABELS[d.getMonth()]} ${d.getDate()}`,
        });
      }
    } else {
      // Week containing `end`, anchored to Monday.
      const weekStart = new Date(end);
      const shift = (weekStart.getDay() + 6) % 7; // Mon = 0
      weekStart.setDate(weekStart.getDate() - shift);

      for (let i = points - 1; i >= 0; i--) {
        const start = new Date(weekStart);
        start.setDate(start.getDate() - i * 7);
        const finish = new Date(start);
        finish.setDate(finish.getDate() + 6);
        buckets.push({
          start,
          end: finish,
          label: `${MONTH_LABELS[start.getMonth()]} ${start.getDate()}`,
          sub_label: `${MONTH_LABELS[start.getMonth()]} ${start.getDate()} - ${MONTH_LABELS[finish.getMonth()]} ${finish.getDate()}`,
        });
      }
    }

    const rangeStart = `${formatDate(buckets[0].start)} 00:00:00`;
    const rangeEnd = `${formatDate(buckets[buckets.length - 1].end)} 23:59:59`;

    const ordLoc = buildOptionalLocationFilterSql('location_id', req);
    const [rows] = await db.execute(
      `SELECT
         DATE(created_at)          AS order_date,
         COUNT(*)                  AS orders,
         COALESCE(SUM(GREATEST(0, grand_total - COALESCE(total_refunded_amount, 0))), 0) AS revenue,
         COALESCE(SUM(GREATEST(0, subtotal - COALESCE(refunded_subtotal, 0))), 0) AS sales
       FROM orders
       WHERE business_id = ? AND created_at >= ? AND created_at <= ?${ordLoc.clause}
         AND order_status = ?
       GROUP BY DATE(created_at)`,
      [businessId, rangeStart, rangeEnd, ...ordLoc.params, COMPLETED]
    );

    const byDate = {};
    rows.forEach((row) => {
      const key = row.order_date instanceof Date
        ? formatDate(row.order_date)
        : String(row.order_date).substring(0, 10);
      byDate[key] = {
        orders: int(row.orders),
        revenue: num(row.revenue),
        sales: num(row.sales),
      };
    });

    const series = buckets.map((bucket) => {
      let orders = 0;
      let revenue = 0;
      let sales = 0;

      const cursor = new Date(bucket.start);
      while (cursor <= bucket.end) {
        const hit = byDate[formatDate(cursor)];
        if (hit) {
          orders += hit.orders;
          revenue += hit.revenue;
          sales += hit.sales;
        }
        cursor.setDate(cursor.getDate() + 1);
      }

      return {
        label: bucket.label,
        sub_label: bucket.sub_label,
        start_date: formatDate(bucket.start),
        end_date: formatDate(bucket.end),
        orders,
        revenue: round2(revenue),
        sales: round2(sales),
      };
    });

    const totalRevenue = series.reduce((sum, point) => sum + point.revenue, 0);

    return res.status(200).json({
      success: true,
      business_id: businessId,
      mode,
      points: series.length,
      total_revenue: round2(totalRevenue),
      average_revenue: series.length > 0 ? round2(totalRevenue / series.length) : 0,
      series,
    });
  } catch (error) {
    console.error('getSalesTrend error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while fetching sales trend.',
    });
  }
}

// ── GET /api/dashboard/top-products ───────────────────────────
// Query: limit=<1..20> (default 5), period=today|week|month|all
//
// Ranked by units sold, with the change against the previous equal-length
// period so the list can show a growth badge.
async function getTopProducts(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.query?.business_id || req.headers?.['x-business-id'];
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const limit = Math.min(20, Math.max(1, int(req.query.limit) || 5));
    const period = ['today', 'week', 'month', 'all'].includes(req.query.period)
      ? req.query.period
      : 'today';

    const today = parseDate(req.query.date);
    const spanDays = { today: 1, week: 7, month: 30, all: 3650 }[period];

    const start = new Date(today);
    start.setDate(start.getDate() - (spanDays - 1));

    const prevEnd = new Date(start);
    prevEnd.setDate(prevEnd.getDate() - 1);
    const prevStart = new Date(prevEnd);
    prevStart.setDate(prevStart.getDate() - (spanDays - 1));

    const startDateTime = `${formatDate(start)} 00:00:00`;
    const endDateTime = `${formatDate(today)} 23:59:59`;

    const oLoc = buildOptionalLocationFilterSql('o.location_id', req);
    const [rows] = await db.execute(
      `SELECT
         oi.product_name,
         MAX(p.image_url)           AS image_url,
         SUM(GREATEST(0, oi.quantity - COALESCE(oi.refunded_quantity, 0))) AS quantity,
         COALESCE(SUM(GREATEST(0, COALESCE(oi.total, oi.quantity * oi.price) - (COALESCE(oi.refunded_quantity, 0) * oi.price))), 0) AS revenue
       FROM order_items oi
       JOIN orders o        ON o.id = oi.order_id
       LEFT JOIN products p ON p.id = oi.product_id
       WHERE o.business_id = ? AND o.created_at >= ? AND o.created_at <= ?${oLoc.clause}
         AND o.order_status = ?
       GROUP BY oi.product_name
       HAVING quantity > 0
       ORDER BY quantity DESC, revenue DESC
       LIMIT ${limit}`,
      [businessId, startDateTime, endDateTime, ...oLoc.params, COMPLETED]
    );

    // Previous-period revenue for the same products, for the growth badge.
    const [prevRows] = await db.execute(
      `SELECT
         oi.product_name,
         COALESCE(SUM(GREATEST(0, COALESCE(oi.total, oi.quantity * oi.price) - (COALESCE(oi.refunded_quantity, 0) * oi.price))), 0) AS revenue
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE o.business_id = ? AND o.created_at >= ? AND o.created_at <= ?${oLoc.clause}
         AND o.order_status = ?
       GROUP BY oi.product_name`,
      [businessId, `${formatDate(prevStart)} 00:00:00`, `${formatDate(prevEnd)} 23:59:59`, ...oLoc.params, COMPLETED]
    );

    const prevByName = {};
    prevRows.forEach((row) => {
      prevByName[row.product_name] = num(row.revenue);
    });

    const products = rows.map((row, index) => ({
      rank: index + 1,
      product_name: row.product_name,
      image_url: row.image_url || null,
      quantity: int(row.quantity),
      revenue: round2(row.revenue),
      growth: growth(num(row.revenue), prevByName[row.product_name] || 0),
    }));

    return res.status(200).json({
      success: true,
      business_id: businessId,
      period,
      start_date: formatDate(start),
      end_date: formatDate(today),
      products,
    });
  } catch (error) {
    console.error('getTopProducts error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while fetching top products.',
    });
  }
}

// ── GET /api/dashboard/recent-orders ──────────────────────────
// Query: page=1, limit=10, status=<order status>
//
// Server-side pagination: only the requested slice leaves the database.
async function getRecentOrders(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.query?.business_id || req.headers?.['x-business-id'];
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const page = Math.max(1, int(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, int(req.query.limit) || 10));
    const offset = (page - 1) * limit;

    const locCond = buildOptionalLocationFilterSql('o.location_id', req);
    const where = ['o.business_id = ?'];
    const params = [businessId];
    if (locCond.clause) {
      where.push(locCond.clause.replace(/^\s*AND\s+/i, ''));
      params.push(...locCond.params);
    }

    const status = req.query.status;
    if (status && ['Pending', 'KitchenIn', 'Completed', 'Cancelled', 'Canceled'].includes(status)) {
      where.push('o.order_status = ?');
      params.push(status === 'Canceled' ? 'Cancelled' : status);
    }

    const whereSql = ` WHERE ${where.join(' AND ')}`;

    let recentFrom = `FROM (
      SELECT * FROM orders WHERE business_id = ?
      UNION ALL
      SELECT t.* FROM transactions t WHERE t.business_id = ? AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)
    ) o LEFT JOIN customers c ON o.customer_id = c.id LEFT JOIN locations l ON l.id = o.location_id`;
    let recentFromParams = [businessId, businessId];
    if (status === 'Pending' || status === 'KitchenIn') {
      recentFrom = 'FROM transactions o LEFT JOIN customers c ON o.customer_id = c.id LEFT JOIN locations l ON l.id = o.location_id';
      recentFromParams = [];
    } else if (status === 'Completed' || status === 'Cancelled' || status === 'Canceled') {
      recentFrom = 'FROM orders o LEFT JOIN customers c ON o.customer_id = c.id LEFT JOIN locations l ON l.id = o.location_id';
      recentFromParams = [];
    }

    const [countRows] = await db.execute(
      `SELECT COUNT(*) AS total ${recentFrom}${whereSql}`,
      [...recentFromParams, ...params]
    );
    const total = int(countRows[0] && countRows[0].total);

    const [rows] = await db.execute(
      `SELECT
         o.id, o.order_number, o.location_id, l.name AS location_name,
         c.name AS customer_name, o.table_name, o.order_type,
         o.grand_total, o.payment_method, o.payment_status, o.order_status, o.created_at
       ${recentFrom}
       ${whereSql}
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT ${limit} OFFSET ${offset}`,
      [...recentFromParams, ...params]
    );

    const orders = rows.map((row) => ({
      id: row.id,
      order_number: row.order_number,
      location_id: row.location_id != null ? Number(row.location_id) : null,
      location_name: row.location_name || null,
      // Dine-in orders identify the guest by table when no name was taken.
      customer_name: row.customer_name
        || (row.order_type === 'DineIn' && row.table_name ? row.table_name : 'Walk-in Customer'),
      table_name: row.table_name || null,
      order_type: row.order_type,
      grand_total: round2(row.grand_total),
      payment_method: row.payment_method || 'Cash',
      payment_status: row.payment_status,
      order_status: row.order_status,
      created_at: row.created_at,
    }));

    return res.status(200).json({
      success: true,
      business_id: businessId,
      orders,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    console.error('getRecentOrders error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while fetching recent orders.',
    });
  }
}

// ── GET /api/dashboard/category-sales ─────────────────────────
// Query: date=YYYY-MM-DD (defaults to today)
//
// Category-wise sales contribution for the donut chart.
const CATEGORY_CHART_COLORS = [
  '#10B981', // Emerald
  '#3B82F6', // Blue
  '#8B5CF6', // Purple
  '#F59E0B', // Amber
  '#06B6D4', // Cyan
  '#EC4899', // Pink
  '#6366F1', // Indigo
  '#14B8A6', // Teal
  '#F97316', // Orange
];

async function getCategorySales(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.query?.business_id || req.headers?.['x-business-id'];
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const day = parseDate(req.query.date);
    const dayStr = formatDate(day);
    const startDateTime = `${dayStr} 00:00:00`;
    const endDateTime = `${dayStr} 23:59:59`;

    const oLoc = buildOptionalLocationFilterSql('o.location_id', req);
    const [rows] = await db.execute(
      `SELECT
         COALESCE(c.id, 0) AS category_id,
         COALESCE(c.name, 'General') AS category_name,
         COALESCE(SUM(GREATEST(0, oi.quantity - COALESCE(oi.refunded_quantity, 0))), 0) AS units_sold,
         COALESCE(SUM(GREATEST(0, COALESCE(oi.total, oi.quantity * oi.price) - (COALESCE(oi.refunded_quantity, 0) * oi.price))), 0) AS sales_amount,
         COUNT(DISTINCT oi.order_id) AS orders_count
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN products p ON (oi.product_id IS NOT NULL AND oi.product_id = p.id) OR (oi.product_name = p.name)
       LEFT JOIN categories c ON p.category_id = c.id
       WHERE o.business_id = ? AND o.created_at >= ? AND o.created_at <= ?${oLoc.clause}
         AND (o.order_status = 'Completed' OR o.payment_status = 'Paid')
         AND o.order_status NOT IN ('Cancelled', 'Canceled')
       GROUP BY COALESCE(c.id, 0), COALESCE(c.name, 'General')
       HAVING sales_amount > 0
       ORDER BY sales_amount DESC`,
      [businessId, startDateTime, endDateTime, ...oLoc.params]
    );

    const totalSales = rows.reduce((sum, r) => sum + num(r.sales_amount), 0);

    const categories = rows.map((row, index) => {
      const amount = round2(row.sales_amount);
      const percentage = totalSales > 0 ? round2((amount / totalSales) * 100) : 0;
      return {
        category_id: int(row.category_id),
        category_name: row.category_name,
        sales_amount: amount,
        units_sold: int(row.units_sold),
        orders_count: int(row.orders_count),
        percentage,
        color: CATEGORY_CHART_COLORS[index % CATEGORY_CHART_COLORS.length],
      };
    });

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: req.locationId ?? null,
      date: dayStr,
      total_sales: round2(totalSales),
      categories,
    });
  } catch (error) {
    console.error('getCategorySales error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while fetching category sales.',
    });
  }
}


module.exports = {
  getSummary,
  getSalesTrend,
  getTopProducts,
  getRecentOrders,
  getCategorySales,
};

