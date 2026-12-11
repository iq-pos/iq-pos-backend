/**
 * Verification script for SHIFT Z-REPORT Discount, Coupon Breakdown & Total Shift Revenue:
 *   - computeZReportRevenueFromOrders (unit math + partial/full refunds + no double-counting)
 *   - GET /api/cash-float/summary/:id (whole shift & ?terminalId=)
 *   - GET /api/cash-float/shifts/:id (whole shift & ?terminalId=)
 *   - GET /api/cash-float/terminal-report
 *   - Verifies Cash Reconciliation (Expected in Drawer) is completely unaltered
 *
 * Uses isolated business_id = '996' and cleans up all seeded rows.
 */
require('dotenv').config();
const assert = require('assert');
const db = require('../config/db');
const {
  computeZReportRevenueFromOrders,
  getShiftSummary,
  getShiftDetails,
  getTerminalShiftReport,
} = require('../controllers/cashFloatController');

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function approxEq(actual, expected, msg) {
  assert(
    Math.abs(Number(actual) - Number(expected)) <= 0.015,
    `${msg || 'Expected equality'}: got ${actual}, expected ${expected}`
  );
}

async function runUnitTests() {
  const sampleRows = [
    // Order 1: Normal discount 20, Coupon Discount "Lunch Deal" 30, GST 7.50, Subtotal 200
    {
      id: 1,
      subtotal: 200,
      discount_amount: 20,
      coupon_discount_amount: 30,
      tax_amount: 7.5,
      tax_percentage: 5,
      grand_total: 157.5,
      refund_status: 'None',
      refunded_subtotal: 0,
      refunded_discount_amount: 0,
      refunded_coupon_amount: 0,
      refunded_tax_amount: 0,
      scd_coupon_name: 'Lunch Deal',
      scd_coupon_code: 'LUNCH30',
      scd_coupon_type: 'Discount',
    },
    // Order 2: Promo Code "SAVE10" 10 on Subtotal 100 (partial refund: 40% refunded -> remaining sub 60, coup 6, gst 3)
    {
      id: 2,
      subtotal: 100,
      discount_amount: 0,
      coupon_discount_amount: 10,
      tax_amount: 5,
      tax_percentage: 5,
      grand_total: 95,
      refund_status: 'Partially Refunded',
      refunded_subtotal: 40,
      refunded_discount_amount: 0,
      refunded_coupon_amount: 4,
      refunded_tax_amount: 2,
      scd_coupon_name: 'Ten Off Promo',
      scd_coupon_code: 'SAVE10',
      scd_coupon_type: 'Promo Code',
    },
    // Order 3: Voucher "VIP Gift" 25, Normal discount 10, Subtotal 150, GST 7
    {
      id: 3,
      subtotal: 150,
      discount_amount: 10,
      coupon_discount_amount: 25,
      tax_amount: 7,
      tax_percentage: 5,
      grand_total: 122,
      refund_status: 'None',
      refunded_subtotal: 0,
      refunded_discount_amount: 0,
      refunded_coupon_amount: 0,
      refunded_tax_amount: 0,
      scd_coupon_name: 'VIP Gift',
      scd_coupon_code: 'VIP25',
      scd_coupon_type: 'Voucher',
    },
    // Order 4: Duplicate join guard check (same id = 3 must be ignored if somehow duplicated)
    {
      id: 3,
      subtotal: 150,
      discount_amount: 10,
      coupon_discount_amount: 25,
      tax_amount: 7,
      scd_coupon_name: 'VIP Gift',
      scd_coupon_code: 'VIP25',
      scd_coupon_type: 'Voucher',
    },
    // Order 5: Fully refunded order -> contributes 0
    {
      id: 5,
      subtotal: 80,
      discount_amount: 5,
      coupon_discount_amount: 15,
      tax_amount: 3.75,
      grand_total: 63.75,
      refund_status: 'Fully Refunded',
      refunded_subtotal: 80,
      refunded_discount_amount: 5,
      refunded_coupon_amount: 15,
      refunded_tax_amount: 3.75,
      scd_coupon_name: 'Refunded Voucher',
      scd_coupon_code: 'REF15',
      scd_coupon_type: 'Voucher',
    },
  ];

  const rev = computeZReportRevenueFromOrders(sampleRows);

  // Remaining Gross = 200 + 60 + 150 + 0 = 410
  approxEq(rev.gross_sales, 410, 'Unit Gross Sales');
  // Remaining Discount = 20 + 0 + 10 + 0 = 30
  approxEq(rev.discount, 30, 'Unit Normal Discount');
  // Remaining Coupons = 30 (Lunch Deal) + 6 (SAVE10) + 25 (VIP Gift) = 61
  approxEq(rev.coupons, 61, 'Unit Total Coupons');
  approxEq(rev.coupon_breakdown.total_coupon_discount, 30, 'Unit Coupon Discount');
  approxEq(rev.coupon_breakdown.total_coupon_promo_code, 6, 'Unit Coupon Promo Code');
  approxEq(rev.coupon_breakdown.total_coupon_voucher, 25, 'Unit Coupon Voucher');
  approxEq(rev.coupon_breakdown.total_coupons, 61, 'Unit Combined Coupons');
  assert.strictEqual(rev.coupon_breakdown.discount_items.length, 1);
  assert.strictEqual(rev.coupon_breakdown.discount_items[0].title, 'Lunch Deal');
  assert.strictEqual(rev.coupon_breakdown.promo_code_items.length, 1);
  assert.strictEqual(rev.coupon_breakdown.promo_code_items[0].title, 'SAVE10');
  assert.strictEqual(rev.coupon_breakdown.voucher_items.length, 1);
  assert.strictEqual(rev.coupon_breakdown.voucher_items[0].title, 'VIP Gift');

  // Remaining GST = 7.5 + 3 + 7 = 17.50
  approxEq(rev.gst, 17.5, 'Unit GST');
  // Net Sales = Gross (410) - Discount (30) - Coupons (61) = 319.00 (excluding GST)
  approxEq(rev.net_sales, 319.0, 'Unit Net Sales');
  // Total Collection = Net Sales (319.00) + GST (17.50) = 336.50
  approxEq(rev.total_collection, 336.5, 'Unit Total Collection incl GST');
  assert.strictEqual(rev.total_shift_revenue, undefined, 'Unit omits total_shift_revenue');
  console.log('✅ Unit tests passed.');
}

async function runDbTests() {
  const BIZ = '996';
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  async function cleanup() {
    await db.execute('DELETE FROM sales_coupon_details WHERE business_id = ?', [BIZ]);
    await db.execute('DELETE FROM coupons WHERE business_id = ?', [BIZ]);
    await db.execute('DELETE FROM order_refunds WHERE business_id = ?', [BIZ]);
    await db.execute(
      'DELETE oi FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.business_id = ?',
      [BIZ]
    );
    await db.execute('DELETE FROM orders WHERE business_id = ?', [BIZ]);
    await db.execute('DELETE FROM cash_float_transactions WHERE business_id = ?', [BIZ]);
    await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [BIZ]);
    await db.execute('DELETE FROM terminals WHERE business_id = ?', [BIZ]);
  }

  await cleanup();

  try {
    const [termPrimary] = await db.execute(
      "INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt) VALUES (?, 'Primary ZTest', 'ZTP-1', 'Primary', 'Active', 1)",
      [BIZ]
    );
    const [termSub] = await db.execute(
      "INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt) VALUES (?, 'Sub ZTest', 'ZTS-1', 'Sub', 'Active', 0)",
      [BIZ]
    );

    const [shiftRes] = await db.execute(
      `INSERT INTO cash_shifts
         (shift_number, business_id, terminal_id, terminal_name, terminal_type,
          opened_by_user_id, opened_by_username, status, opened_at, opening_float, expected_cash)
       VALUES (?, ?, ?, 'Primary ZTest', 'Primary', 1, 'cashier1', 'Open', ?, 1000.00, 1000.00)`,
      [`SHIFT-ZTEST-${Date.now()}`, BIZ, termPrimary.insertId, `${todayStr} 08:00:00`]
    );
    const shiftId = shiftRes.insertId;

    const [existingLocs] = await db.execute(
      'SELECT id FROM locations WHERE business_id = ? ORDER BY is_default DESC, id ASC LIMIT 1',
      [BIZ]
    );
    let locId;
    if (existingLocs.length > 0) {
      locId = existingLocs[0].id;
    } else {
      const [locIns] = await db.execute(
        "INSERT INTO locations (business_id, name, status, is_default) VALUES (?, 'Main Branch', 'Active', 1)",
        [BIZ]
      );
      locId = locIns.insertId;
    }

    // Seed 3 coupon definitions (Discount, Promo Code, Voucher)
    const [cDisc] = await db.execute(
      `INSERT INTO coupons (business_id, coupon_name, coupon_code, coupon_type)
       VALUES (?, 'Early Bird', 'EARLY20', 'Discount')`,
      [BIZ]
    );
    const [cPromo] = await db.execute(
      `INSERT INTO coupons (business_id, coupon_name, coupon_code, coupon_type)
       VALUES (?, 'Weekend Promo', 'SAVE15', 'Promo Code')`,
      [BIZ]
    );
    const [cVoucher] = await db.execute(
      `INSERT INTO coupons (business_id, coupon_name, coupon_code, coupon_type)
       VALUES (?, 'VIP Voucher 50', 'VIP50', 'Voucher')`,
      [BIZ]
    );
    await db.execute(
      `INSERT INTO coupon_locations (business_id, coupon_id, location_id, discount_type, discount_value, min_purchase_amount, min_quantity, total_quantity, start_date, end_date, start_time, end_time, status)
       VALUES (?, ?, ?, 'fixed', 20, 0, 1, 100, ?, ?, '00:00:00', '23:59:59', 'Active'),
              (?, ?, ?, 'fixed', 15, 0, 1, 100, ?, ?, '00:00:00', '23:59:59', 'Active'),
              (?, ?, ?, 'fixed', 50, 0, 1, 100, ?, ?, '00:00:00', '23:59:59', 'Active')`,
      [
        BIZ, cDisc.insertId, locId, todayStr, todayStr,
        BIZ, cPromo.insertId, locId, todayStr, todayStr,
        BIZ, cVoucher.insertId, locId, todayStr, todayStr,
      ]
    );

    const rnd = Math.floor(100000 + Math.random() * 800000);

    // Order A (Primary Terminal, Cash): Subtotal 300, Discount 30, Coupon Discount "Early Bird" 20 (before_gst), GST 12.50, GrandTotal 262.50
    // Partial refund on Order A: 1/3 refunded -> refunded_subtotal 100, refunded_discount 10, refunded_coupon 6.67, refunded_tax 4.17, refund_total 87.50
    const [ordA] = await db.execute(
      `INSERT INTO orders
         (business_id, cash_shift_id, terminal_id, terminal_name, terminal_type,
          order_number, order_type, subtotal, discount_amount, coupon_discount_amount,
          applied_coupon_id, applied_coupon_code, coupon_deduction_mode,
          tax_percentage, tax_amount, grand_total, payment_method, order_status,
          refund_status, total_refunded_amount, refunded_subtotal, refunded_discount_amount, refunded_coupon_amount, refunded_tax_amount,
          created_at)
       VALUES (?, ?, ?, 'Primary ZTest', 'Primary', ?, 'QuickSale',
               300.00, 30.00, 20.00, ?, 'EARLY20', 'before_gst',
               5.00, 12.50, 262.50, 'Cash', 'Completed',
               'Partially Refunded', 87.50, 100.00, 10.00, 6.67, 4.17, ?)`,
      [BIZ, shiftId, termPrimary.insertId, `ORD-ZA-${rnd}`, cDisc.insertId, `${todayStr} 10:00:00`]
    );
    await db.execute(
      `INSERT INTO sales_coupon_details (sale_id, coupon_id, business_id, coupon_name, coupon_code, coupon_type, discount_type, coupon_value, actual_discount_amount)
       VALUES (?, ?, ?, 'Early Bird', 'EARLY20', 'Discount', 'fixed', 20.00, 20.00)`,
      [ordA.insertId, cDisc.insertId, BIZ]
    );
    await db.execute(
      `INSERT INTO order_refunds
         (business_id, cash_shift_id, terminal_id, order_id, refund_number, refund_type, refund_payment_method, refund_total_amount, refund_reason, refund_status, created_at)
       VALUES (?, ?, ?, ?, ?, 'Partial', 'Cash', 87.50, 'Partial item return', 'Completed', ?)`,
      [BIZ, shiftId, termPrimary.insertId, ordA.insertId, `REF-ZA-${rnd}`, `${todayStr} 10:30:00`]
    );

    // Order B (Sub Terminal, Card): Subtotal 200, Discount 0, Promo Code "SAVE15" 15 (after_gst), GST 10.00, GrandTotal 195.00
    const [ordB] = await db.execute(
      `INSERT INTO orders
         (business_id, cash_shift_id, terminal_id, terminal_name, terminal_type,
          order_number, order_type, subtotal, discount_amount, coupon_discount_amount,
          applied_coupon_id, applied_coupon_code, coupon_deduction_mode,
          tax_percentage, tax_amount, grand_total, payment_method, order_status, created_at)
       VALUES (?, ?, ?, 'Sub ZTest', 'Sub', ?, 'QuickSale',
               200.00, 0.00, 15.00, ?, 'SAVE15', 'after_gst',
               5.00, 10.00, 195.00, 'Credit Card', 'Completed', ?)`,
      [BIZ, shiftId, termSub.insertId, `ORD-ZB-${rnd}`, cPromo.insertId, `${todayStr} 11:00:00`]
    );
    await db.execute(
      `INSERT INTO sales_coupon_details (sale_id, coupon_id, business_id, coupon_name, coupon_code, coupon_type, discount_type, coupon_value, actual_discount_amount)
       VALUES (?, ?, ?, 'Weekend Promo', 'SAVE15', 'Promo Code', 'fixed', 15.00, 15.00)`,
      [ordB.insertId, cPromo.insertId, BIZ]
    );

    // Order C (Primary Terminal, UPI): Subtotal 400, Discount 20, Voucher "VIP Voucher 50" 50 (after_gst), GST 19.00, GrandTotal 349.00
    const [ordC] = await db.execute(
      `INSERT INTO orders
         (business_id, cash_shift_id, terminal_id, terminal_name, terminal_type,
          order_number, order_type, subtotal, discount_amount, coupon_discount_amount,
          applied_coupon_id, applied_coupon_code, coupon_deduction_mode,
          tax_percentage, tax_amount, grand_total, payment_method, order_status, created_at)
       VALUES (?, ?, ?, 'Primary ZTest', 'Primary', ?, 'QuickSale',
               400.00, 20.00, 50.00, ?, 'VIP50', 'after_gst',
               5.00, 19.00, 349.00, 'UPI', 'Completed', ?)`,
      [BIZ, shiftId, termPrimary.insertId, `ORD-ZC-${rnd}`, cVoucher.insertId, `${todayStr} 12:00:00`]
    );
    await db.execute(
      `INSERT INTO sales_coupon_details (sale_id, coupon_id, business_id, coupon_name, coupon_code, coupon_type, discount_type, coupon_value, actual_discount_amount)
       VALUES (?, ?, ?, 'VIP Voucher 50', 'VIP50', 'Voucher', 'fixed', 50.00, 50.00)`,
      [ordC.insertId, cVoucher.insertId, BIZ]
    );

    // 1. Check getShiftSummary (Whole Shift)
    const sumRes = mockRes();
    await getShiftSummary({ user: { business_id: BIZ }, params: { id: shiftId }, query: {} }, sumRes);
    assert.strictEqual(sumRes.statusCode, 200);
    const s = sumRes.body.summary;

    // Cash Reconciliation unaltered: Opening 1000 + Cash Sales 262.50 - Cash Refunds 87.50 = 1175.00
    approxEq(s.expected_cash, 1175.0, 'Whole shift Expected in Drawer unaltered');

    const zRev = s.z_report_revenue;
    assert(zRev, 'z_report_revenue present on getShiftSummary');
    // Gross = (300-100) + 200 + 400 = 800
    approxEq(zRev.gross_sales, 800.0, 'Whole shift Z-Report Gross Sales');
    // Normal Discount = (30-10) + 0 + 20 = 40
    approxEq(zRev.discount, 40.0, 'Whole shift Z-Report Discount');
    // Coupons = (20-6.67=13.33) + 15 + 50 = 78.33
    approxEq(zRev.coupons, 78.33, 'Whole shift Z-Report Coupons');
    approxEq(zRev.coupon_breakdown.total_coupon_discount, 13.33, 'Coupon Discount total');
    approxEq(zRev.coupon_breakdown.total_coupon_promo_code, 15.0, 'Coupon Promo Code total');
    approxEq(zRev.coupon_breakdown.total_coupon_voucher, 50.0, 'Coupon Voucher total');
    assert.strictEqual(zRev.coupon_breakdown.discount_items[0].title, 'Early Bird');
    approxEq(zRev.coupon_breakdown.discount_items[0].amount, 13.33, 'Early Bird remaining');
    assert.strictEqual(zRev.coupon_breakdown.promo_code_items[0].title, 'SAVE15');
    approxEq(zRev.coupon_breakdown.promo_code_items[0].amount, 15.0, 'SAVE15 amount');
    assert.strictEqual(zRev.coupon_breakdown.voucher_items[0].title, 'VIP Voucher 50');
    approxEq(zRev.coupon_breakdown.voucher_items[0].amount, 50.0, 'VIP Voucher 50 amount');
    // GST = (12.50-4.17=8.33) + 10 + 19 = 37.33
    approxEq(zRev.gst, 37.33, 'Whole shift Z-Report GST');
    // Net Sales = 800 - 40 - 78.33 = 681.67 (excl. GST)
    approxEq(zRev.net_sales, 681.67, 'Whole shift Z-Report Net Sales');
    // Total Collection = 681.67 + 37.33 = 719.00 (incl. GST)
    approxEq(zRev.total_collection, 719.0, 'Whole shift Z-Report Total Collection');
    assert.strictEqual(zRev.total_shift_revenue, undefined, 'Whole shift omits total_shift_revenue');

    // 2. Check getShiftDetails returns identical z_report_revenue
    const detRes = mockRes();
    await getShiftDetails({ user: { business_id: BIZ }, params: { id: shiftId }, query: {} }, detRes);
    assert.strictEqual(detRes.statusCode, 200);
    assert.deepStrictEqual(detRes.body.summary.z_report_revenue, zRev);

    // 3. Check terminal-scoped summary (?terminalId=Sub)
    const subSumRes = mockRes();
    await getShiftSummary(
      { user: { business_id: BIZ }, params: { id: shiftId }, query: { terminalId: String(termSub.insertId) } },
      subSumRes
    );
    assert.strictEqual(subSumRes.statusCode, 200);
    const subZ = subSumRes.body.summary.z_report_revenue;
    approxEq(subZ.gross_sales, 200.0, 'Subterminal Gross Sales');
    approxEq(subZ.discount, 0.0, 'Subterminal Discount');
    approxEq(subZ.coupons, 15.0, 'Subterminal Coupons');
    approxEq(subZ.gst, 10.0, 'Subterminal GST');
    approxEq(subZ.net_sales, 185.0, 'Subterminal Net Sales (200 - 0 - 15)');
    approxEq(subZ.total_collection, 195.0, 'Subterminal Total Collection (185 + 10 GST)');

    // 4. Check getTerminalShiftReport includes z_report_revenue
    const trRes = mockRes();
    await getTerminalShiftReport(
      { user: { business_id: BIZ }, query: { startDate: todayStr, endDate: todayStr } },
      trRes
    );
    assert.strictEqual(trRes.statusCode, 200);
    const subTermEntry = trRes.body.terminals.find((t) => Number(t.terminal_id) === Number(termSub.insertId));
    assert(subTermEntry, 'Subterminal present in terminal-report');
    approxEq(subTermEntry.summary.z_report_revenue.net_sales, 185.0, 'Terminal report merged z_report_revenue net_sales');
    approxEq(subTermEntry.summary.z_report_revenue.total_collection, 195.0, 'Terminal report merged z_report_revenue total_collection');

    console.log('✅ DB integration tests passed.');
  } finally {
    await cleanup();
  }
}

async function main() {
  await runUnitTests();
  await runDbTests();
  console.log('\n🎉 ALL SHIFT Z-REPORT REVENUE VERIFICATIONS PASSED!');
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});

