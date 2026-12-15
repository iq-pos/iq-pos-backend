// ══════════════════════════════════════════════════════
//  REPORT WORKER
//
//  Background processor for analytics PDF reports.
//
//  Flow:
//    createReportJob()          — controller inserts PENDING row, calls us
//    processReportJob(jobId)    — we run optimised aggregation SQL,
//                                 render a multi-section PDF with PDFKit,
//                                 save to IQPOS/Reports, mark COMPLETED
//
//  The caller does NOT await the result — the request returns the job_id
//  immediately and this runs in the Node event loop until done.
// ══════════════════════════════════════════════════════

const db = require('../config/db');
const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { buildOptionalLocationFilterSql } = require('../utils/locationValidator');

// ── Resolve the reports output directory ────────────────────────────

function resolveReportsDir() {
  // Try common locations for IQPOS/Reports
  const candidates = [
    // User Downloads (Windows / macOS / Linux)
    path.join(os.homedir(), 'Downloads', 'IQPOS', 'Reports'),
    // User Documents (Windows / macOS / Linux)
    path.join(os.homedir(), 'Documents', 'IQPOS', 'Reports'),
    // User home directly
    path.join(os.homedir(), 'IQPOS', 'Reports'),
    // Server-local fallback
    path.join(__dirname, '..', 'IQPOS', 'Reports'),
  ];

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch (_) {
      // try next
    }
  }

  // Ultimate fallback
  const fallback = path.join(__dirname, '..', 'IQPOS', 'Reports');
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

// ── Update job progress in DB ───────────────────────────────────────

async function updateProgress(jobId, progress, status) {
  await db.execute(
    `UPDATE report_jobs SET progress = ?, status = ? WHERE job_id = ?`,
    [progress, status, jobId]
  );
}

// ── Run the aggregation queries ─────────────────────────────────────

async function fetchReportData(startDate, endDate, businessId, locOpts = {}) {
  const startDateTime = `${startDate} 00:00:00`;
  const endDateTime = `${endDate} 23:59:59`;
  const ordLoc = buildOptionalLocationFilterSql('location_id', locOpts);
  const txLoc = buildOptionalLocationFilterSql('t.location_id', locOpts);
  const oLoc = buildOptionalLocationFilterSql('o.location_id', locOpts);

  const combinedSource = `
    SELECT
      'orders' AS source_table,
      id, order_status, order_type, subtotal, discount_amount,
      coupon_discount_amount, refunded_subtotal, refunded_discount_amount,
      refunded_coupon_amount, tax_amount, tax_breakdown, applied_coupon_id, tax_percentage,
      grand_total, refunded_tax_amount, total_refunded_amount
    FROM orders
    WHERE business_id = ? AND created_at >= ? AND created_at <= ?${ordLoc.clause}
      AND order_status NOT IN ('Pending', 'KitchenIn')
    UNION ALL
    SELECT
      'transactions' AS source_table,
      t.id, t.order_status, t.order_type, t.subtotal, t.discount_amount,
      t.coupon_discount_amount, t.refunded_subtotal, t.refunded_discount_amount,
      t.refunded_coupon_amount, t.tax_amount, t.tax_breakdown, t.applied_coupon_id, t.tax_percentage,
      t.grand_total, t.refunded_tax_amount, t.total_refunded_amount
    FROM transactions t
    WHERE t.business_id = ? AND t.created_at >= ? AND t.created_at <= ?${txLoc.clause}
      AND t.order_status IN ('Pending', 'KitchenIn')
      AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)
  `;

  // 1. Combined summary — combines eligible orders across `orders` and `transactions`
  const [statsRows] = await db.execute(
    `SELECT
      COUNT(*) as total_orders,
      COUNT(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN 1 END) as completed_orders,
      COUNT(CASE WHEN source_table = 'transactions' AND order_status IN ('Pending', 'KitchenIn') THEN 1 END) as pending_orders,
      COUNT(CASE WHEN source_table = 'orders' AND order_status IN ('Cancelled', 'Canceled') THEN 1 END) as cancelled_orders,
      COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN GREATEST(0, subtotal - COALESCE(refunded_subtotal, 0)) ELSE 0 END), 0) as gross_sales,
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
      ), 0) as total_tax,
      COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN GREATEST(0, GREATEST(0, subtotal - COALESCE(refunded_subtotal, 0)) - GREATEST(0, COALESCE(discount_amount, 0) + COALESCE(coupon_discount_amount, 0) - COALESCE(refunded_discount_amount, 0) - COALESCE(refunded_coupon_amount, 0))) ELSE 0 END), 0) as net_sales,
      COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN GREATEST(0, grand_total - COALESCE(total_refunded_amount, 0)) ELSE 0 END), 0) as total_revenue
    FROM (${combinedSource}) report_combined`,
    [businessId, startDateTime, endDateTime, ...ordLoc.params, businessId, startDateTime, endDateTime, ...txLoc.params]
  );

  // 2–5 run in parallel
  const [
    [paymentRows],
    [orderTypeRows],
    [topProducts],
    [topCategories],
    [unitsResult],
  ] = await Promise.all([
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
               SELECT id FROM orders WHERE business_id = ? AND created_at >= ? AND created_at <= ?${ordLoc.clause} AND order_status = 'Completed'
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
      [businessId, startDateTime, endDateTime, ...ordLoc.params, businessId, startDateTime, endDateTime, ...oLoc.params]),
    db.execute(
      `SELECT
        COALESCE(order_type, 'QuickSale') as order_type,
        COUNT(*) as order_count,
        COALESCE(SUM(CASE WHEN source_table = 'orders' AND order_status = 'Completed' THEN GREATEST(0, grand_total - COALESCE(total_refunded_amount, 0)) ELSE 0 END), 0) as revenue
      FROM (${combinedSource}) ot_combined
      GROUP BY COALESCE(order_type, 'QuickSale')`,
      [businessId, startDateTime, endDateTime, ...ordLoc.params, businessId, startDateTime, endDateTime, ...txLoc.params]
    ),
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
    db.execute(
      `SELECT COALESCE(SUM(GREATEST(0, oi.quantity - COALESCE(oi.refunded_quantity, 0))), 0) as total_units_sold
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE o.business_id = ? AND o.created_at >= ? AND o.created_at <= ?${oLoc.clause}
        AND o.order_status = 'Completed'`,
      [businessId, startDateTime, endDateTime, ...oLoc.params]
    ),
  ]);

  const stats = statsRows[0] || {};
  const totalOrders = parseInt(stats.total_orders, 10) || 0;
  const completedOrders = parseInt(stats.completed_orders, 10) || 0;
  const pendingOrders = parseInt(stats.pending_orders, 10) || 0;
  const cancelledOrders = parseInt(stats.cancelled_orders, 10) || 0;
  const grossSales = parseFloat(stats.gross_sales) || 0;
  const totalDiscount = parseFloat(stats.total_discount) || 0;
  const totalTax = parseFloat(stats.total_tax) || 0;
  const netSales = parseFloat(Math.max(0, grossSales - totalDiscount).toFixed(2));
  const totalRevenue = parseFloat(stats.total_revenue) || 0;
  const totalUnitsSold = parseInt(unitsResult[0]?.total_units_sold, 10) || 0;
  const avgOrderValue = completedOrders > 0
    ? parseFloat((netSales / completedOrders).toFixed(2))
    : 0;

  return {
    summary: {
      totalOrders,
      completedOrders,
      pendingOrders,
      cancelledOrders,
      grossSales,
      totalDiscount,
      totalTax,
      netSales,
      totalRevenue,
      avgOrderValue,
      totalUnitsSold,
      completionRate: totalOrders > 0
        ? parseFloat(((completedOrders / totalOrders) * 100).toFixed(1))
        : 0,
      cancellationRate: totalOrders > 0
        ? parseFloat(((cancelledOrders / totalOrders) * 100).toFixed(1))
        : 0,
    },
    paymentBreakdown: paymentRows.map((r) => ({
      method: (r.payment_method || 'Cash').trim(),
      count: parseInt(r.transaction_count, 10) || 0,
      amount: parseFloat(r.total_amount) || 0,
    })),
    orderTypeBreakdown: orderTypeRows.map((r) => ({
      type: (r.order_type || 'QuickSale').trim(),
      count: parseInt(r.order_count, 10) || 0,
      revenue: parseFloat(r.revenue) || 0,
    })),
    topProducts: topProducts.map((p) => ({
      name: p.product_name,
      quantity: parseInt(p.total_quantity, 10) || 0,
      sales: parseFloat(p.total_sales) || 0,
    })),
    topCategories: topCategories.map((c) => ({
      name: c.category_name,
      orderCount: parseInt(c.order_count, 10) || 0,
      sales: parseFloat(c.total_sales) || 0,
    })),
  };
}

// ── PDF generation ──────────────────────────────────────────────────

function money(n) {
  return `Rs ${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function drawSectionHeader(doc, title, margin, width) {
  doc.x = margin;
  doc.moveDown(0.4);
  doc.fontSize(11).font('Helvetica-Bold').fillColor('#111827')
    .text(title, margin, doc.y, { width, align: 'left' });
  doc.moveDown(0.25);
  doc.x = margin;
}

function generatePdf(filePath, data, startDate, endDate, locationName = null) {
  return new Promise((resolve, reject) => {
    const margin = 50;
    const doc = new PDFDocument({ size: 'A4', margin });
    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    const pageWidth = doc.page.width - (margin * 2);
    const now = new Date();
    const generatedAt = `${now.toLocaleDateString('en-IN')} ${now.toLocaleTimeString('en-IN')}`;

    // ── Header ──
    doc.x = margin;
    doc.fontSize(18).font('Helvetica-Bold').fillColor('#111827')
      .text('IQ Restaurant POS', margin, doc.y, { width: pageWidth, align: 'center' });
    doc.moveDown(0.2);
    doc.fontSize(13).font('Helvetica').fillColor('#374151')
      .text('Analytics Report', margin, doc.y, { width: pageWidth, align: 'center' });
    doc.moveDown(0.2);
    doc.fontSize(9.5).fillColor('#6b7280')
      .text(`Period: ${startDate} to ${endDate}${locationName ? `  |  Location: ${locationName}` : ''}`, margin, doc.y, { width: pageWidth, align: 'center' });
    doc.text(`Generated: ${generatedAt}`, margin, doc.y, { width: pageWidth, align: 'center' });
    doc.moveDown(0.4);

    // Separator
    doc.moveTo(margin, doc.y).lineTo(margin + pageWidth, doc.y).strokeColor('#e5e7eb').stroke();

    // ── 1. Overall Sales Summary ──
    drawSectionHeader(doc, '1. Overall Sales Summary', margin, pageWidth);
    const s = data.summary;
    const salesRows = [
      ['Gross Sales', money(s.grossSales)],
      ['Total Discounts', `- ${money(s.totalDiscount)}`],
      ['Total Tax', `+ ${money(s.totalTax)}`],
      ['Net Sales', money(s.netSales)],
      ['Total Revenue (incl. Tax)', money(s.totalRevenue)],
    ];
    drawTable(doc, salesRows, pageWidth, margin, false, [pageWidth * 0.65, pageWidth * 0.35], ['left', 'right']);

    // ── 2. Order Statistics ──
    drawSectionHeader(doc, '2. Order Statistics', margin, pageWidth);
    const orderRows = [
      ['Total Orders', String(s.totalOrders)],
      ['Completed Orders', `${s.completedOrders} (${s.completionRate}%)`],
      ['Pending Orders', String(s.pendingOrders)],
      ['Cancelled Orders', `${s.cancelledOrders} (${s.cancellationRate}%)`],
      ['Average Order Value', money(s.avgOrderValue)],
      ['Total Units Sold', String(s.totalUnitsSold)],
    ];
    drawTable(doc, orderRows, pageWidth, margin, false, [pageWidth * 0.65, pageWidth * 0.35], ['left', 'right']);

    // ── 3. Payment Method Breakdown ──
    drawSectionHeader(doc, '3. Payment Method Breakdown', margin, pageWidth);
    if (data.paymentBreakdown.length > 0) {
      const payHead = [['Method', 'Transactions', 'Amount']];
      const payRows = data.paymentBreakdown.map((p) => [
        p.method,
        String(p.count),
        money(p.amount),
      ]);
      drawTable(doc, [...payHead, ...payRows], pageWidth, margin, true, [pageWidth * 0.40, pageWidth * 0.30, pageWidth * 0.30], ['left', 'center', 'right']);
    } else {
      doc.x = margin;
      doc.fontSize(9.5).font('Helvetica').fillColor('#6b7280')
        .text('No payment data available.', margin, doc.y, { width: pageWidth, align: 'left' });
      doc.x = margin;
    }

    // ── 4. Order Type Breakdown ──
    drawSectionHeader(doc, '4. Order Type Breakdown', margin, pageWidth);
    if (data.orderTypeBreakdown.length > 0) {
      const otHead = [['Type', 'Orders', 'Revenue']];
      const otRows = data.orderTypeBreakdown.map((t) => [
        t.type === 'DineIn' ? 'Dine-In' : t.type === 'QuickSale' ? 'Quick Sale' : t.type,
        String(t.count),
        money(t.revenue),
      ]);
      drawTable(doc, [...otHead, ...otRows], pageWidth, margin, true, [pageWidth * 0.40, pageWidth * 0.30, pageWidth * 0.30], ['left', 'center', 'right']);
    } else {
      doc.x = margin;
      doc.fontSize(9.5).font('Helvetica').fillColor('#6b7280')
        .text('No order type data available.', margin, doc.y, { width: pageWidth, align: 'left' });
      doc.x = margin;
    }

    // ── 5. Top 5 Products ──
    drawSectionHeader(doc, '5. Top 5 Products', margin, pageWidth);
    if (data.topProducts.length > 0) {
      const prodHead = [['#', 'Product', 'Units Sold', 'Sales Value']];
      const prodRows = data.topProducts.map((p, i) => [
        String(i + 1),
        p.name,
        String(p.quantity),
        money(p.sales),
      ]);
      drawTable(doc, [...prodHead, ...prodRows], pageWidth, margin, true, [pageWidth * 0.08, pageWidth * 0.47, pageWidth * 0.20, pageWidth * 0.25], ['center', 'left', 'center', 'right']);
    } else {
      doc.x = margin;
      doc.fontSize(9.5).font('Helvetica').fillColor('#6b7280')
        .text('No product data available.', margin, doc.y, { width: pageWidth, align: 'left' });
      doc.x = margin;
    }

    // ── 6. Top Categories ──
    drawSectionHeader(doc, '6. Top Categories', margin, pageWidth);
    if (data.topCategories.length > 0) {
      const catHead = [['#', 'Category', 'Orders', 'Sales Value']];
      const catRows = data.topCategories.map((c, i) => [
        String(i + 1),
        c.name,
        String(c.orderCount),
        money(c.sales),
      ]);
      drawTable(doc, [...catHead, ...catRows], pageWidth, margin, true, [pageWidth * 0.08, pageWidth * 0.47, pageWidth * 0.20, pageWidth * 0.25], ['center', 'left', 'center', 'right']);
    } else {
      doc.x = margin;
      doc.fontSize(9.5).font('Helvetica').fillColor('#6b7280')
        .text('No category data available.', margin, doc.y, { width: pageWidth, align: 'left' });
      doc.x = margin;
    }

    // ── Footer ──
    doc.x = margin;
    doc.moveDown(0.8);
    doc.moveTo(margin, doc.y).lineTo(margin + pageWidth, doc.y).strokeColor('#e5e7eb').stroke();
    doc.moveDown(0.3);
    doc.fontSize(8).font('Helvetica').fillColor('#9ca3af')
      .text('This report was generated automatically by IQ Restaurant POS.', margin, doc.y, { width: pageWidth, align: 'center' });
    doc.x = margin;

    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });
}

/**
 * Draws a clean table with custom column widths and alignments.
 * Always pins doc.x to startX (margin) to ensure all tables and headings align to column 1.
 */
function drawTable(doc, rows, width, margin = 50, hasHeader = false, customColWidths = null, colAlignments = null) {
  const cols = rows[0]?.length || 2;
  const startX = margin;
  const rowHeight = 15;

  let colWidths;
  if (customColWidths && customColWidths.length === cols) {
    colWidths = customColWidths;
  } else if (cols === 2) {
    colWidths = [width * 0.65, width * 0.35];
  } else {
    colWidths = Array(cols).fill(width / cols);
  }

  doc.x = startX;

  for (let r = 0; r < rows.length; r++) {
    const y = doc.y;
    const isHeader = hasHeader && r === 0;
    const font = isHeader ? 'Helvetica-Bold' : 'Helvetica';
    const size = 9.5;

    // Background for header or alternating rows
    if (isHeader) {
      doc.save()
        .rect(startX, y - 2, width, rowHeight)
        .fill('#f3f4f6')
        .restore();
    } else if (r % 2 === 0) {
      doc.save()
        .rect(startX, y - 2, width, rowHeight)
        .fill('#f9fafb')
        .restore();
    }

    doc.fontSize(size).font(font).fillColor(isHeader ? '#111827' : '#374151');

    let currentX = startX;
    for (let c = 0; c < cols; c++) {
      const cellText = rows[r][c] || '';
      const cWidth = colWidths[c];

      let align = 'left';
      if (colAlignments && colAlignments[c]) {
        align = colAlignments[c];
      } else if (c === cols - 1) {
        align = 'right';
      }

      doc.text(cellText, currentX + 4, y, {
        width: cWidth - 8,
        align,
        lineBreak: false,
      });

      currentX += cWidth;
    }

    doc.y = y + rowHeight;
    doc.x = startX;
  }

  // Ensure doc.x is restored to the left margin
  doc.x = startX;
}

function formatMonthDay(dateStr) {
  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];
  const parts = dateStr.split('-');
  const monthIdx = parseInt(parts[1], 10) - 1;
  const day = parseInt(parts[2], 10);
  return `${months[monthIdx]} ${day}`;
}

function formatReportTimestamp(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const sec = String(d.getSeconds()).padStart(2, '0');
  return `${y}-${m}-${day} ${h}-${min}-${sec}`;
}

function generateAnalyticsReportFileName(startDate, endDate, now = new Date()) {
  const isSingleDate = startDate === endDate;
  const datePart = isSingleDate
    ? formatMonthDay(startDate)
    : `${formatMonthDay(startDate)} to ${formatMonthDay(endDate)}`;
  const timeStr = formatReportTimestamp(now);
  return `Analytics Report - ${datePart} - ${timeStr}.pdf`;
}

// ── Main worker entry point ─────────────────────────────────────────

async function processReportJob(jobId, startDate, endDate, businessId = null, locOpts = {}) {
  if (!businessId) {
    const [jobRows] = await db.execute('SELECT business_id, location_id FROM report_jobs WHERE job_id = ?', [jobId]);
    if (jobRows.length > 0) {
      businessId = jobRows[0].business_id;
      if (!locOpts.locationId && jobRows[0].location_id) locOpts.locationId = jobRows[0].location_id;
    }
  }
  try {
    await updateProgress(jobId, 10, 'PROCESSING');

    // 1. Fetch aggregated data
    const data = await fetchReportData(startDate, endDate, businessId, locOpts);
    await updateProgress(jobId, 50, 'PROCESSING');

    // 2. Resolve output directory
    const reportsDir = resolveReportsDir();
    const fileName = generateAnalyticsReportFileName(startDate, endDate, new Date());
    const filePath = path.join(reportsDir, fileName);

    // 3. Generate PDF
    await generatePdf(filePath, data, startDate, endDate, locOpts.locationName || null);
    await updateProgress(jobId, 90, 'PROCESSING');

    // 4. Mark complete
    await db.execute(
      `UPDATE report_jobs
       SET status = 'COMPLETED',
           progress = 100,
           file_name = ?,
           file_path = ?,
           summary_data = ?,
           completed_at = NOW()
       WHERE job_id = ?`,
      [fileName, filePath, JSON.stringify(data.summary), jobId]
    );

    console.log(`✅ Report job ${jobId} completed → ${filePath}`);
  } catch (error) {
    console.error(`❌ Report job ${jobId} failed:`, error);
    try {
      await db.execute(
        `UPDATE report_jobs
         SET status = 'FAILED',
             error_message = ?,
             completed_at = NOW()
         WHERE job_id = ?`,
        [error.message || 'Unknown error', jobId]
      );
    } catch (_) {
      // can't even update the row — nothing more to do
    }
    throw error;
  }
}

module.exports = {
  processReportJob,
  fetchReportData,
  generatePdf,
  resolveReportsDir,
  generateAnalyticsReportFileName,
};
