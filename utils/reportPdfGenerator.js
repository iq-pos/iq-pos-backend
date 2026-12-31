const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');

const GENERATED_REPORTS_ROOT = path.resolve(__dirname, '../storage/generated-reports');
const TAMIL_FONT_REGULAR = path.resolve(__dirname, '../assets/fonts/NotoSansTamil-Regular.ttf');
const TAMIL_FONT_BOLD = path.resolve(__dirname, '../assets/fonts/NotoSansTamil-Bold.ttf');
const TAMIL_CHAR_RE = /[\u0B80-\u0BFF]/;
const TAMIL_RUN_RE = /([\u0B80-\u0BFF]+|[^\u0B80-\u0BFF]+)/g;

function hasTamilText(text) {
  return typeof text === 'string' && TAMIL_CHAR_RE.test(text);
}

function registerTamilFonts(doc) {
  try {
    if (fs.existsSync(TAMIL_FONT_REGULAR)) {
      doc.registerFont('NotoSansTamil', TAMIL_FONT_REGULAR);
    }
    if (fs.existsSync(TAMIL_FONT_BOLD)) {
      doc.registerFont('NotoSansTamil-Bold', TAMIL_FONT_BOLD);
    }
    doc.__hasTamilFonts =
      fs.existsSync(TAMIL_FONT_REGULAR) && fs.existsSync(TAMIL_FONT_BOLD);
  } catch (err) {
    doc.__hasTamilFonts = false;
    console.warn('reportPdfGenerator: could not register NotoSansTamil font:', err.message);
  }
}

/**
 * Renders text that may mix English/Latin and Tamil scripts.
 *
 * PDFKit's fontkit shaper picks the script from the first character of each
 * `.text()` call — passing `"Parotta பரோட்டா"` in one call skips Tamil Indic
 * vowel reordering (`ரோ`). Splitting into contiguous pure-Tamil runs rendered
 * with `NotoSansTamil` and Latin runs rendered with `Helvetica` ensures both
 * accurate OpenType shaping and crisp Latin typography.
 */
function renderTextWithTamil(doc, rawText, x, y, options = {}, isBold = false) {
  const text = String(rawText ?? '');
  const latinFont = isBold ? 'Helvetica-Bold' : 'Helvetica';
  const tamilFont = isBold ? 'NotoSansTamil-Bold' : 'NotoSansTamil';

  if (!doc.__hasTamilFonts || !hasTamilText(text)) {
    doc.font(latinFont).text(text, x, y, options);
    return;
  }

  const runs = text.match(TAMIL_RUN_RE) || [text];
  if (runs.length === 1) {
    doc.font(hasTamilText(runs[0]) ? tamilFont : latinFont).text(runs[0], x, y, options);
    return;
  }

  const baseOpts = { ...options };
  delete baseOpts.continued;
  runs.forEach((run, idx) => {
    const isLast = idx === runs.length - 1;
    const runFont = hasTamilText(run) ? tamilFont : latinFont;
    doc.font(runFont);
    if (idx === 0) {
      doc.text(run, x, y, { ...baseOpts, continued: !isLast });
    } else {
      doc.text(run, { ...baseOpts, continued: !isLast });
    }
  });
}

function measureTextHeightWithTamil(doc, rawText, width, fontSize, isBold = false) {
  const text = String(rawText ?? '');
  const useTamil = doc.__hasTamilFonts && hasTamilText(text);
  const fontName = useTamil
    ? isBold
      ? 'NotoSansTamil-Bold'
      : 'NotoSansTamil'
    : isBold
      ? 'Helvetica-Bold'
      : 'Helvetica';
  return doc.font(fontName).fontSize(fontSize).heightOfString(text, { width });
}

const REPORT_TITLES = {
  today: "Today's Sales & Z-Report",
  products: 'Product Sales & Quantity Report',
  category: 'Category Performance Report',
  hourly: 'Hourly Sales Breakdown Report',
};

function getReportTitle(reportType) {
  return REPORT_TITLES[reportType] || REPORT_TITLES.today;
}

function fmtNum(val) {
  const n = Number(val) || 0;
  return n.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function fmtMoney(val) {
  return `Rs. ${fmtNum(val)}`;
}

function fmtInt(val) {
  return (parseInt(val, 10) || 0).toLocaleString('en-IN');
}

function formatDateTime(val) {
  const d = val ? new Date(val) : new Date();
  if (Number.isNaN(d.getTime())) return String(val || '');
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Ensures there is enough vertical room on the current A4 page before rendering a block or row.
 */
function ensureSpace(doc, neededHeight, onNewPage = null) {
  const bottomLimit = doc.page.height - doc.page.margins.bottom - 24;
  if (doc.y + neededHeight > bottomLimit) {
    doc.addPage();
    if (typeof onNewPage === 'function') {
      onNewPage();
    }
  }
}

function drawSectionHeading(doc, title, subtitleRight = '') {
  ensureSpace(doc, 38);
  const startX = doc.page.margins.left;
  const usableWidth =
    doc.page.width - doc.page.margins.left - doc.page.margins.right;

  doc.moveDown(0.5);
  const y = doc.y;
  doc.save();
  doc.fillColor('#0f172a').fontSize(11);
  renderTextWithTamil(doc, title, startX, y, { width: usableWidth * 0.72, align: 'left' }, true);
  if (subtitleRight) {
    doc.fillColor('#64748b').fontSize(8.5);
    renderTextWithTamil(doc, subtitleRight, startX, y + 2, { width: usableWidth, align: 'right' }, false);
  }
  doc
    .moveTo(startX, y + 15)
    .lineTo(startX + usableWidth, y + 15)
    .strokeColor('#cbd5e1')
    .lineWidth(0.75)
    .stroke();
  doc.restore();
  doc.y = y + 20;
}

/**
 * Renders a paginated table with repeating header on page breaks and styled total/highlight rows.
 */
function drawStyledTable(doc, columns, rows, emptyText = 'No records for this period.') {
  const startX = doc.page.margins.left;
  const usableWidth =
    doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const totalWeight = columns.reduce((s, c) => s + (c.weight || 1), 0);
  const colWidths = columns.map((c) => ((c.weight || 1) / totalWeight) * usableWidth);

  const renderHeader = () => {
    const headerH = 22;
    const headerY = doc.y;
    doc.save();
    doc.rect(startX, headerY, usableWidth, headerH).fill('#0f766e');
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8.5);
    let x = startX;
    columns.forEach((col, idx) => {
      const w = colWidths[idx];
      doc.text(col.label, x + 5, headerY + 6, {
        width: w - 10,
        align: col.align || 'left',
        lineBreak: false,
        ellipsis: true,
      });
      x += w;
    });
    doc.restore();
    doc.y = headerY + headerH;
  };

  if (!rows || rows.length === 0) {
    ensureSpace(doc, 30);
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#64748b')
      .text(emptyText, startX, doc.y + 4, { width: usableWidth });
    doc.moveDown(0.5);
    return;
  }

  ensureSpace(doc, 46);
  renderHeader();

  rows.forEach((row, rIdx) => {
    const variant = row.__variant || 'normal';
    const isBoldRow =
      variant === 'total' || variant === 'net' || variant === 'subbold';
    const fontSize = variant === 'net' ? 9 : 8.5;

    let rowHeight = 20;
    columns.forEach((col, cIdx) => {
      const cellText = String(row[col.key] ?? '');
      const h = measureTextHeightWithTamil(doc, cellText, colWidths[cIdx] - 10, fontSize, isBoldRow);
      rowHeight = Math.max(rowHeight, Math.ceil(h) + 10);
    });

    ensureSpace(doc, rowHeight, renderHeader);
    const y = doc.y;

    doc.save();
    if (variant === 'net') {
      doc.rect(startX, y, usableWidth, rowHeight).fill('#ecfdf5');
    } else if (variant === 'total') {
      doc.rect(startX, y, usableWidth, rowHeight).fill('#f1f5f9');
    } else if (rIdx % 2 === 1) {
      doc.rect(startX, y, usableWidth, rowHeight).fill('#f8fafc');
    }

    doc
      .moveTo(startX, y + rowHeight)
      .lineTo(startX + usableWidth, y + rowHeight)
      .strokeColor('#e2e8f0')
      .lineWidth(0.5)
      .stroke();

    let x = startX;
    columns.forEach((col, cIdx) => {
      const w = colWidths[cIdx];
      const cellText = String(row[col.key] ?? '');
      const textColor =
        (row.__colors && row.__colors[col.key]) ||
        (variant === 'net' ? '#047857' : variant === 'indent' ? '#475569' : '#0f172a');
      doc.fontSize(fontSize).fillColor(textColor);
      renderTextWithTamil(
        doc,
        cellText,
        x + 5,
        y + 5,
        {
          width: w - 10,
          align: col.align || 'left',
        },
        isBoldRow
      );
      x += w;
    });
    doc.restore();
    doc.y = y + rowHeight;
  });

  doc.y += 4;
}

function drawDocumentBanner(doc, meta) {
  const startX = doc.page.margins.left;
  const usableWidth =
    doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const boxY = doc.y;
  const boxH = 74;

  doc.save();
  doc.roundedRect(startX, boxY, usableWidth, boxH, 6).fill('#0f172a');

  doc.fillColor('#34d399').fontSize(8.5);
  renderTextWithTamil(
    doc,
    String(meta.businessName || 'Restaurant POS').toUpperCase(),
    startX + 14,
    boxY + 11,
    { width: usableWidth * 0.65 },
    true
  );

  doc.fillColor('#ffffff').fontSize(15);
  renderTextWithTamil(
    doc,
    meta.title || getReportTitle(meta.reportType),
    startX + 14,
    boxY + 24,
    { width: usableWidth * 0.68 },
    true
  );

  doc.fillColor('#cbd5e1').fontSize(9);
  renderTextWithTamil(
    doc,
    `Date Range: ${meta.rangeLabel}${meta.locationName ? `  |  Location: ${meta.locationName}` : ''}`,
    startX + 14,
    boxY + 46,
    { width: usableWidth * 0.68 },
    false
  );

  const rightX = startX + usableWidth * 0.56;
  const rightW = usableWidth * 0.44 - 14;
  doc
    .fillColor('#94a3b8')
    .font('Helvetica')
    .fontSize(8)
    .text(`Status: ${meta.statusLabel || 'Generated'}`, rightX, boxY + 14, {
      width: rightW,
      align: 'right',
    })
    .text(`Generated By: ${meta.generatedByName || 'Admin'}`, rightX, boxY + 28, {
      width: rightW,
      align: 'right',
    })
    .text(`Generated At: ${formatDateTime(meta.generatedAt)}`, rightX, boxY + 42, {
      width: rightW,
      align: 'right',
    })
    .text(`Report ID: #${meta.reportJobId || '-'}`, rightX, boxY + 55, {
      width: rightW,
      align: 'right',
    });

  doc.restore();
  doc.y = boxY + boxH + 10;
}

function drawKpiRow(doc, cards) {
  if (!cards || cards.length === 0) return;
  const gap = 8;
  const startX = doc.page.margins.left;
  const usableWidth =
    doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const cardW = (usableWidth - gap * (cards.length - 1)) / cards.length;
  const cardH = 48;

  ensureSpace(doc, cardH + 8);
  const y = doc.y;

  doc.save();
  cards.forEach((c, idx) => {
    const x = startX + idx * (cardW + gap);
    doc
      .roundedRect(x, y, cardW, cardH, 4)
      .fillAndStroke('#f8fafc', c.borderColor || '#e2e8f0');
    doc
      .fillColor('#64748b')
      .font('Helvetica-Bold')
      .fontSize(7.5)
      .text(String(c.label || '').toUpperCase(), x + 8, y + 7, {
        width: cardW - 16,
        lineBreak: false,
      });
    doc.fillColor(c.valueColor || '#0f172a').fontSize(11);
    renderTextWithTamil(
      doc,
      String(c.value ?? ''),
      x + 8,
      y + 19,
      { width: cardW - 16, lineBreak: false },
      true
    );
    if (c.sub) {
      doc.fillColor('#64748b').fontSize(7);
      renderTextWithTamil(
        doc,
        String(c.sub),
        x + 8,
        y + 34,
        { width: cardW - 16, lineBreak: false, ellipsis: true },
        false
      );
    }
  });
  doc.restore();
  doc.y = y + cardH + 10;
}

function renderTodaysReportPdf(doc, data, meta) {
  const sum = data?.summary || {};
  const z = sum.z_report_revenue || {};
  const pBreakdown = sum.payment_breakdown || [];
  const rBreakdown = sum.refund_breakdown || [];
  const couponBk = z.coupon_breakdown || {};
  const taxBk = z.tax_breakdown || sum.tax_breakdown || [];

  drawKpiRow(doc, [
    {
      label: 'Gross Sales',
      value: fmtMoney(sum.gross_sales),
      sub: `${fmtInt(sum.total_order_count || 0)} completed orders`,
    },
    {
      label: 'Net Sales (After Refunds)',
      value: fmtMoney(sum.net_sales),
      valueColor: '#047857',
      borderColor: '#a7f3d0',
      sub: `Excl. GST Net: ${fmtMoney(z.net_sales)}`,
    },
    {
      label: 'Total Refunds',
      value: fmtMoney(sum.total_refunds),
      valueColor: '#be123c',
      borderColor: '#fecdd3',
      sub: `${fmtInt(sum.total_refund_count || 0)} refunds / ${fmtInt(sum.total_refunded_orders || 0)} orders`,
    },
    {
      label: 'Total Collection',
      value: fmtMoney(z.total_collection),
      valueColor: '#0f766e',
      borderColor: '#99f6e4',
      sub: `GST: ${fmtMoney(z.gst)}`,
    },
  ]);

  // 1. Payment Methods Breakdown
  drawSectionHeading(
    doc,
    'Payment Methods Breakdown',
    `Scope: ${sum.terminal_name || 'All Terminals'} | ${sum.shift_number || ''}`
  );
  const paymentRows = pBreakdown.map((pm) => ({
    method: pm.payment_method,
    orders: fmtInt(pm.order_count),
    amount: fmtMoney(pm.total_amount),
  }));
  if (paymentRows.length > 0) {
    paymentRows.push({
      method: 'Total Sales Collected',
      orders: fmtInt(sum.total_order_count || 0),
      amount: fmtMoney(sum.gross_sales),
      __variant: 'total',
    });
  }
  drawStyledTable(
    doc,
    [
      { key: 'method', label: 'Payment Method', weight: 3 },
      { key: 'orders', label: 'Orders', weight: 1, align: 'center' },
      { key: 'amount', label: 'Amount', weight: 2, align: 'right' },
    ],
    paymentRows,
    'No completed payments recorded for this date range.'
  );

  // 2. Refunds Breakdown
  drawSectionHeading(
    doc,
    'Refunds Breakdown',
    `${fmtInt(rBreakdown.length)} refund methods`
  );
  const refundRows = rBreakdown.map((rm) => ({
    method: rm.payment_method,
    orders: fmtInt(rm.refunded_order_count || 0),
    count: fmtInt(rm.refund_count || 0),
    amount: `- ${fmtMoney(rm.total_amount)}`,
    __colors: { amount: '#be123c' },
  }));
  if (refundRows.length > 0) {
    if (Number(sum.cash_refunds || 0) > 0) {
      refundRows.push({
        method: 'Total Cash Refunds',
        orders: '',
        count: fmtInt(sum.cash_refund_count || 0),
        amount: `- ${fmtMoney(sum.cash_refunds)}`,
        __variant: 'subbold',
        __colors: { amount: '#be123c' },
      });
    }
    if (Number(sum.non_cash_refunds || 0) > 0) {
      refundRows.push({
        method: 'Total Non-Cash Refunds',
        orders: '',
        count: fmtInt(sum.non_cash_refund_count || 0),
        amount: `- ${fmtMoney(sum.non_cash_refunds)}`,
        __variant: 'subbold',
        __colors: { amount: '#be123c' },
      });
    }
    refundRows.push({
      method: 'Total Refunds',
      orders: fmtInt(sum.total_refunded_orders || 0),
      count: fmtInt(sum.total_refund_count || 0),
      amount: `- ${fmtMoney(sum.total_refunds)}`,
      __variant: 'total',
      __colors: { amount: '#be123c' },
    });
  }
  drawStyledTable(
    doc,
    [
      { key: 'method', label: 'Refund Method', weight: 3 },
      { key: 'orders', label: 'Orders', weight: 1, align: 'center' },
      { key: 'count', label: 'Refund Count', weight: 1, align: 'center' },
      { key: 'amount', label: 'Amount', weight: 2, align: 'right' },
    ],
    refundRows,
    'No refunds recorded for this period.'
  );

  // 3. Revenue & Deductions Breakdown (Z-Report Sales Summary)
  drawSectionHeading(doc, 'Revenue & Deductions Breakdown (Z-Report)', 'Sales Summary');
  const zRows = [
    { item: 'Gross Sales (Items Total)', val: fmtMoney(z.gross_sales) },
    {
      item: 'Discounts (Item & Cart)',
      val: `- ${fmtMoney(z.discount)}`,
      __colors: { val: '#be123c' },
    },
    {
      item: 'Coupons & Vouchers',
      val: `- ${fmtMoney(z.coupons)}`,
      __colors: { val: '#be123c' },
    },
  ];

  // Coupon sub-sections matching POS Frontend
  const appendCouponGroup = (label, items, subtotalAmt) => {
    if ((!items || items.length === 0) && !(Number(subtotalAmt) > 0)) return;
    zRows.push({
      item: `  ${label}`,
      val: fmtMoney(subtotalAmt),
      __variant: 'indent',
    });
    for (const ci of items || []) {
      zRows.push({
        item: `     • ${ci.title}`,
        val: `- ${fmtMoney(ci.amount)}`,
        __variant: 'indent',
      });
    }
  };
  appendCouponGroup('1. Coupon Discount', couponBk.discount_items, couponBk.total_coupon_discount);
  appendCouponGroup('2. Coupon Promo Code', couponBk.promo_code_items, couponBk.total_coupon_promo_code);
  appendCouponGroup('3. Coupon Voucher', couponBk.voucher_items, couponBk.total_coupon_voucher);

  const creditsAmt = Number(z.credits ?? sum.credits_sales ?? 0);
  const pointsAmt = Number(z.points ?? sum.points_sales ?? 0);
  if (creditsAmt > 0 || Number(sum.credits_order_count || 0) > 0) {
    zRows.push({
      item: `Credits (${fmtInt(sum.credits_order_count || 0)} orders)`,
      val: fmtMoney(creditsAmt),
    });
  }
  if (pointsAmt > 0 || Number(sum.points_order_count || 0) > 0) {
    zRows.push({
      item: `Points (${fmtInt(sum.points_order_count || 0)} orders)`,
      val: fmtMoney(pointsAmt),
    });
  }

  zRows.push({
    item: 'Tax / GST Collection',
    val: `+ ${fmtMoney(z.gst)}`,
    __colors: { val: '#047857' },
  });

  for (const t of taxBk) {
    const tAmt = Number(t?.tax_amount || 0);
    if (tAmt <= 0) continue;
    const tPct = Number(t?.percentage);
    const pctStr =
      Number.isFinite(tPct) && tPct > 0 ? ` (${parseFloat(tPct.toFixed(4))}%)` : '';
    zRows.push({
      item: `   ↳ ${t.name || 'Tax'}${pctStr}`,
      val: `+ ${fmtMoney(tAmt)}`,
      __variant: 'indent',
      __colors: { val: '#0284c7' },
    });
  }

  const productBasedTaxVal = Number(
    z.product_based_tax !== undefined
      ? z.product_based_tax
      : (sum.product_based_tax !== undefined
          ? sum.product_based_tax
          : taxBk
              .filter((t) => t && t.tax_source === 'product_wise')
              .reduce((s, t) => s + (Number(t.tax_amount) || 0), 0))
  ) || 0;
  zRows.push({
    item: 'Product Based Tax',
    val: fmtMoney(productBasedTaxVal),
    __colors: { val: '#047857' },
  });

  zRows.push({
    item: 'Round Off Adjustment',
    val: fmtMoney(z.round_off),
  });
  if (Number(z.round_up || 0) > 0) {
    zRows.push({
      item: '   ↳ Round Up',
      val: `+ ${fmtMoney(z.round_up)}`,
      __variant: 'indent',
    });
  }
  if (Math.abs(Number(z.round_down || 0)) > 0) {
    zRows.push({
      item: '   ↳ Round Down',
      val: fmtMoney(z.round_down),
      __variant: 'indent',
    });
  }

  zRows.push({
    item: 'Net Sales (Excl. GST)',
    val: fmtMoney(z.net_sales),
    __variant: 'total',
  });
  zRows.push({
    item: 'Total Net Collection (Net Sales + GST + Round Off)',
    val: fmtMoney(z.total_collection),
    __variant: 'net',
  });

  drawStyledTable(
    doc,
    [
      { key: 'item', label: 'Revenue & Deduction Line', weight: 4 },
      { key: 'val', label: 'Amount', weight: 2, align: 'right' },
    ],
    zRows
  );

  // 4. Cash Drawer Reconciliation
  drawSectionHeading(doc, 'Cash Drawer Reconciliation', `Drawer Status: ${sum.status || 'Closed'}`);
  const actualCash = sum.actual_cash;
  const discrepancy = sum.discrepancy;
  drawStyledTable(
    doc,
    [
      { key: 'item', label: 'Drawer Reconciliation Line', weight: 4 },
      { key: 'val', label: 'Amount', weight: 2, align: 'right' },
    ],
    [
      { item: 'Opening Float', val: fmtMoney(sum.opening_float) },
      {
        item: 'Cash In (Additions)',
        val: `+ ${fmtMoney(sum.cash_in)}`,
        __colors: { val: '#047857' },
      },
      {
        item: 'Cash Out (Payouts & Safe Drops)',
        val: `- ${fmtMoney(sum.cash_out)}`,
        __colors: { val: '#be123c' },
      },
      {
        item: `Cash Sales (${fmtInt(sum.cash_order_count || 0)} orders)`,
        val: `+ ${fmtMoney(sum.cash_sales)}`,
        __colors: { val: '#047857' },
      },
      {
        item: `Cash Refunds (${fmtInt(sum.cash_refund_count || 0)} refunds)`,
        val: `- ${fmtMoney(sum.cash_refunds)}`,
        __colors: { val: '#be123c' },
      },
      {
        item: 'Expected Cash in Drawer',
        val: fmtMoney(sum.expected_cash),
        __variant: 'total',
      },
      {
        item: 'Actual Counted Cash',
        val: actualCash != null ? fmtMoney(actualCash) : 'Shift Active (Uncounted)',
      },
      {
        item: 'Variance / Discrepancy',
        val: discrepancy != null ? fmtMoney(discrepancy) : '-',
        __variant: 'net',
      },
    ]
  );
}

function renderProductReportPdf(doc, data) {
  const cats = data?.categories || [];
  const sum = data?.summary || {};
  const totalQty = parseInt(sum.total_qty, 10) || 0;
  const totalRefundQty = parseInt(sum.total_refund_qty, 10) || 0;
  const refundRate = totalQty > 0 ? ((totalRefundQty / totalQty) * 100).toFixed(1) : '0.0';

  drawKpiRow(doc, [
    {
      label: 'Net Product Sales',
      value: fmtMoney(sum.total_product_sales),
      valueColor: '#047857',
      borderColor: '#a7f3d0',
      sub: 'Total excluding refunds',
    },
    {
      label: 'Net Quantity Sold',
      value: fmtInt(sum.total_net_qty),
      sub: `${fmtInt(totalQty)} gross - ${fmtInt(totalRefundQty)} refunded`,
    },
    {
      label: 'Products Active',
      value: fmtInt(sum.total_products),
      sub: `Across ${fmtInt(cats.length)} categories`,
    },
    {
      label: 'Refunded Items',
      value: fmtInt(totalRefundQty),
      valueColor: '#be123c',
      borderColor: '#fecdd3',
      sub: `${refundRate}% refund rate`,
    },
  ]);

  if (cats.length === 0) {
    drawSectionHeading(doc, 'Product Sales Breakdown');
    drawStyledTable(
      doc,
      [{ key: 'msg', label: 'Status', weight: 1 }],
      [],
      'No product sales recorded for this date range.'
    );
    return;
  }

  for (const cat of cats) {
    const prods = cat.products || [];
    drawSectionHeading(
      doc,
      `${cat.category_name} (${fmtInt(prods.length)} items)`,
      `Net Qty: ${fmtInt(cat.total_net_qty)} | Net Sales: ${fmtMoney(cat.total_amount)} (${cat.percentage_share}% share)`
    );
    const rows = prods.map((p) => ({
      product_name: p.product_name,
      qty_sold: fmtInt(p.qty_sold),
      refund_qty: fmtInt(p.refund_qty),
      net_qty: fmtInt(p.net_qty),
      net_amount: fmtMoney(p.net_amount),
      __colors: p.refund_qty > 0 ? { refund_qty: '#be123c' } : undefined,
    }));
    rows.push({
      product_name: `${cat.category_name} Subtotal`,
      qty_sold: fmtInt(cat.total_qty),
      refund_qty: fmtInt(cat.total_refund_qty),
      net_qty: fmtInt(cat.total_net_qty),
      net_amount: fmtMoney(cat.total_amount),
      __variant: 'total',
    });

    drawStyledTable(
      doc,
      [
        { key: 'product_name', label: 'Product Name', weight: 3.4 },
        { key: 'qty_sold', label: 'Qty Sold', weight: 1, align: 'center' },
        { key: 'refund_qty', label: 'Refund Qty', weight: 1, align: 'center' },
        { key: 'net_qty', label: 'Net Qty', weight: 1, align: 'center' },
        { key: 'net_amount', label: 'Net Sales', weight: 1.6, align: 'right' },
      ],
      rows
    );
  }
}

function renderCategoryReportPdf(doc, data) {
  const cats = data?.categories || [];
  const sum = data?.summary || {};

  drawKpiRow(doc, [
    {
      label: 'Total Category Sales',
      value: fmtMoney(sum.total_product_sales),
      valueColor: '#047857',
      borderColor: '#a7f3d0',
      sub: `${fmtInt(cats.length)} active categories`,
    },
    {
      label: 'Products Sold',
      value: fmtInt(sum.total_products),
      sub: 'Unique active items',
    },
    {
      label: 'Net Quantity Sold',
      value: fmtInt(sum.total_net_qty),
      sub: `${fmtInt(sum.total_qty)} gross - ${fmtInt(sum.total_refund_qty)} refunded`,
    },
  ]);

  drawSectionHeading(
    doc,
    'Category Performance Summary',
    `${fmtInt(cats.length)} categories`
  );
  const rows = cats.map((c) => ({
    category_name: c.category_name,
    product_count: fmtInt(c.product_count),
    total_qty: fmtInt(c.total_qty),
    total_refund_qty: fmtInt(c.total_refund_qty),
    total_net_qty: fmtInt(c.total_net_qty),
    total_amount: fmtMoney(c.total_amount),
    share: `${c.percentage_share}%`,
  }));
  if (rows.length > 0) {
    rows.push({
      category_name: 'Total',
      product_count: fmtInt(sum.total_products),
      total_qty: fmtInt(sum.total_qty),
      total_refund_qty: fmtInt(sum.total_refund_qty),
      total_net_qty: fmtInt(sum.total_net_qty),
      total_amount: fmtMoney(sum.total_product_sales),
      share: '100%',
      __variant: 'net',
    });
  }

  drawStyledTable(
    doc,
    [
      { key: 'category_name', label: 'Category', weight: 2.5 },
      { key: 'product_count', label: 'Products', weight: 0.9, align: 'center' },
      { key: 'total_qty', label: 'Sold Qty', weight: 0.9, align: 'center' },
      { key: 'total_refund_qty', label: 'Refund Qty', weight: 1, align: 'center' },
      { key: 'total_net_qty', label: 'Net Qty', weight: 0.9, align: 'center' },
      { key: 'total_amount', label: 'Net Sales', weight: 1.5, align: 'right' },
      { key: 'share', label: '% Share', weight: 0.9, align: 'right' },
    ],
    rows,
    'No category sales recorded for this date range.'
  );
}

function renderHourlyReportPdf(doc, data) {
  const hours = data?.hours || [];
  const sum = data?.summary || {};

  drawKpiRow(doc, [
    {
      label: 'Active Trading Hours',
      value: `${fmtInt(sum.active_hours)} hrs`,
      sub: 'With completed sales',
    },
    {
      label: 'Total Orders',
      value: fmtInt(sum.total_orders),
      sub: 'Completed orders',
    },
    {
      label: 'Gross Sales',
      value: fmtMoney(sum.gross_sales),
      sub: `GST: ${fmtMoney(sum.gst)}`,
    },
    {
      label: 'Net Sales',
      value: fmtMoney(sum.net_sales),
      valueColor: '#047857',
      borderColor: '#a7f3d0',
      sub: `Discounts: ${fmtMoney(sum.discount)} | Coupons: ${fmtMoney(sum.coupon)}`,
    },
  ]);

  drawSectionHeading(
    doc,
    'Hourly Sales Breakdown',
    `${fmtInt(hours.length)} active hours`
  );
  const rows = hours.map((h) => ({
    label: h.label,
    order_count: fmtInt(h.order_count),
    gross_sales: fmtMoney(h.gross_sales),
    gst: fmtMoney(h.gst),
    discount: fmtMoney(h.discount),
    coupon: fmtMoney(h.coupon),
    credits: fmtMoney(h.credits),
    points: fmtMoney(h.points),
    net_sales: fmtMoney(h.net_sales),
  }));
  if (rows.length > 0) {
    rows.push({
      label: 'Total',
      order_count: fmtInt(sum.total_orders),
      gross_sales: fmtMoney(sum.gross_sales),
      gst: fmtMoney(sum.gst),
      discount: fmtMoney(sum.discount),
      coupon: fmtMoney(sum.coupon),
      credits: fmtMoney(sum.total_credits ?? sum.credits),
      points: fmtMoney(sum.total_points ?? sum.points),
      net_sales: fmtMoney(sum.net_sales),
      __variant: 'net',
    });
  }

  drawStyledTable(
    doc,
    [
      { key: 'label', label: 'Time Interval', weight: 1.5 },
      { key: 'order_count', label: 'Orders', weight: 0.7, align: 'center' },
      { key: 'gross_sales', label: 'Gross', weight: 1.2, align: 'right' },
      { key: 'gst', label: 'GST', weight: 1.0, align: 'right' },
      { key: 'discount', label: 'Discount', weight: 1.0, align: 'right' },
      { key: 'coupon', label: 'Coupon', weight: 1.0, align: 'right' },
      { key: 'credits', label: 'Credits', weight: 1.0, align: 'right' },
      { key: 'points', label: 'Points', weight: 1.0, align: 'right' },
      { key: 'net_sales', label: 'Net Sales', weight: 1.3, align: 'right' },
    ],
    rows,
    'No hourly sales recorded for this date range.'
  );
}

/**
 * Generates a complete PDF to `outputFilePath` using a temp file rename pattern so
 * partially written PDFs are never exposed.
 */
async function generateReportPdfToFile({
  reportType = 'today',
  data,
  meta = {},
  outputFilePath,
}) {
  const dir = path.dirname(outputFilePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tempPath = `${outputFilePath}.tmp.${process.pid}.${Date.now()}`;

  try {
    await new Promise((resolve, reject) => {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 32,
        bufferPages: false,
        info: {
          Title: meta.title || getReportTitle(reportType),
          Author: meta.businessName || 'IQ Restaurant POS',
          Subject: `${getReportTitle(reportType)} (${meta.rangeLabel || ''})`,
        },
      });

      const stream = fs.createWriteStream(tempPath);
      stream.on('error', reject);
      doc.on('error', reject);
      stream.on('finish', resolve);

      doc.pipe(stream);
      registerTamilFonts(doc);

      drawDocumentBanner(doc, {
        ...meta,
        reportType,
        title: meta.title || getReportTitle(reportType),
      });

      if (reportType === 'products') {
        renderProductReportPdf(doc, data);
      } else if (reportType === 'category') {
        renderCategoryReportPdf(doc, data);
      } else if (reportType === 'hourly') {
        renderHourlyReportPdf(doc, data);
      } else {
        renderTodaysReportPdf(doc, data, meta);
      }

      doc.end();
    });

    await fs.promises.rename(tempPath, outputFilePath);
    const stat = await fs.promises.stat(outputFilePath);
    if (!stat || stat.size < 100) {
      throw new Error('Generated PDF file is empty or invalid.');
    }
    return stat.size;
  } catch (err) {
    try {
      await fs.promises.unlink(tempPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

module.exports = {
  GENERATED_REPORTS_ROOT,
  REPORT_TITLES,
  getReportTitle,
  generateReportPdfToFile,
};
