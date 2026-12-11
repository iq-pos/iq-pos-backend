require('dotenv').config();
const assert = require('assert');
const db = require('../config/db');
const {
  computeZReportRevenueFromOrders,
  mergeZReportRevenues,
  getShiftSummary,
  getShiftDetails,
  getDailyConsolidated,
  getTerminalShiftReport,
} = require('../controllers/cashFloatController');
const { getTodaysReport } = require('../controllers/reportController');

function approxEq(actual, expected, msg) {
  assert(
    Math.abs(Number(actual) - Number(expected)) <= 0.015,
    `${msg || 'Expected equality'}: got ${actual}, expected ${expected}`
  );
}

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

async function runUnitMathTests() {
  console.log('🧪 Testing computeZReportRevenueFromOrders Round-Off math...');

  const orders = [
    // Order 1: original $100, round_up +$0.05
    {
      id: 101,
      subtotal: 100.0,
      discount_amount: 0,
      coupon_discount_amount: 0,
      tax_amount: 0,
      grand_total: 100.05,
      original_amount: 100.0,
      round_off_amount: 0.05,
      payable_amount: 100.05,
      refund_status: 'None',
    },
    // Order 2: original $50, round_up +$0.08
    {
      id: 102,
      subtotal: 50.0,
      discount_amount: 0,
      coupon_discount_amount: 0,
      tax_amount: 0,
      grand_total: 50.08,
      original_amount: 50.0,
      round_off_amount: 0.08,
      payable_amount: 50.08,
      refund_status: 'None',
    },
    // Order 3: original $80, round_down -$0.03
    {
      id: 103,
      subtotal: 80.0,
      discount_amount: 10.0,
      coupon_discount_amount: 0,
      tax_amount: 0,
      grand_total: 69.97,
      original_amount: 70.0,
      round_off_amount: -0.03,
      payable_amount: 69.97,
      refund_status: 'None',
    },
    // Order 4: original $40, round_down -$0.04
    {
      id: 104,
      subtotal: 40.0,
      discount_amount: 0,
      coupon_discount_amount: 0,
      tax_amount: 0,
      grand_total: 39.96,
      original_amount: 40.0,
      round_off_amount: -0.04,
      payable_amount: 39.96,
      refund_status: 'None',
    },
    // Order 5: Fully refunded order with round-off (must be ignored)
    {
      id: 105,
      subtotal: 25.0,
      discount_amount: 0,
      coupon_discount_amount: 0,
      tax_amount: 0,
      grand_total: 25.05,
      original_amount: 25.0,
      round_off_amount: 0.05,
      payable_amount: 25.05,
      refund_status: 'Fully Refunded',
      refunded_subtotal: 25.0,
    },
  ];

  const res = computeZReportRevenueFromOrders(orders);

  // Gross sales = 100 + 50 + 80 + 40 = 270
  approxEq(res.gross_sales, 270.0, 'Gross sales');
  // Discount = 10
  approxEq(res.discount, 10.0, 'Discount');
  // Net sales = 270 - 10 = 260
  approxEq(res.net_sales, 260.0, 'Net sales');
  assert.strictEqual(res.total_shift_revenue, undefined, 'Omits Total Shift Revenue');

  // Round Up = 0.05 + 0.08 = 0.13
  approxEq(res.round_up, 0.13, 'Round Up');
  // Round Down = -0.03 + (-0.04) = -0.07
  approxEq(res.round_down, -0.07, 'Round Down');
  // Round Off = 0.13 + (-0.07) = 0.06
  approxEq(res.round_off, 0.06, 'Net Round Off');

  // Total Collection = Net sales (260) + GST (0) + Round Off (0.06) = 260.06
  approxEq(res.total_collection, 260.06, 'Total Collection reflects round-off');

  console.log('✅ Unit Math Tests Passed!');
}

async function runMergeRevenueTests() {
  console.log('🧪 Testing mergeZReportRevenues for multi-shift aggregations...');

  const rev1 = {
    gross_sales: 100,
    discount: 5,
    coupons: 10,
    gst: 4,
    net_sales: 85,
    round_off: 0.04,
    round_up: 0.05,
    round_down: -0.01,
    total_collection: 89.04,
    coupon_breakdown: {},
  };

  const rev2 = {
    gross_sales: 200,
    discount: 10,
    coupons: 0,
    gst: 8,
    net_sales: 190,
    round_off: -0.03,
    round_up: 0.02,
    round_down: -0.05,
    total_collection: 197.97,
    coupon_breakdown: {},
  };

  const merged = mergeZReportRevenues([rev1, rev2]);

  approxEq(merged.gross_sales, 300, 'Merged Gross Sales');
  approxEq(merged.round_up, 0.07, 'Merged Round Up (0.05 + 0.02)');
  approxEq(merged.round_down, -0.06, 'Merged Round Down (-0.01 + -0.05)');
  approxEq(merged.round_off, 0.01, 'Merged Round Off (0.07 - 0.06)');
  approxEq(merged.net_sales, 275, 'Merged Net Sales excl GST (85 + 190)');
  assert.strictEqual(merged.total_shift_revenue, undefined, 'Merged omits total_shift_revenue');
  approxEq(merged.total_collection, 287.01, 'Merged Total Collection incl GST + RoundOff (275 + 12 + 0.01)');

  console.log('✅ Merge Revenue Tests Passed!');
}

async function runDbIntegrationTests() {
  console.log('🧪 Testing Database & Endpoints for Round-Off...');
  const BIZ = '995';
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  async function cleanup() {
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
    const [term1Res] = await db.execute(
      "INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt) VALUES (?, 'T1 Primary', 'T1-PRI', 'Primary', 'Active', 1)",
      [BIZ]
    );
    const term1Id = term1Res.insertId;

    const [shiftRes] = await db.execute(
      `INSERT INTO cash_shifts
         (shift_number, business_id, terminal_id, terminal_name, terminal_type,
          opened_by_user_id, opened_by_username, status, opened_at, opening_float, expected_cash)
       VALUES (?, ?, ?, 'T1 Primary', 'Primary', 1, 'cashier', 'Open', ?, 500.00, 500.00)`,
      [`SHIFT-RO-${Date.now()}`, BIZ, term1Id, `${todayStr} 09:00:00`]
    );
    const shiftId = shiftRes.insertId;

    // Insert Order 1 with round-up +0.03
    await db.execute(
      `INSERT INTO orders
         (order_number, business_id, terminal_id, terminal_name, terminal_type, cash_shift_id,
          subtotal, discount_amount, tax_amount, grand_total, original_amount, round_off_amount, payable_amount,
          payment_method, order_status, created_at)
       VALUES (?, ?, ?, 'T1 Primary', 'Primary', ?, 100.00, 0.00, 5.00, 105.03, 105.00, 0.03, 105.03, 'Cash', 'Completed', ?)`,
      [`ORD-RO-1`, BIZ, term1Id, shiftId, `${todayStr} 10:00:00`]
    );

    // Insert Order 2 with round-down -0.02
    await db.execute(
      `INSERT INTO orders
         (order_number, business_id, terminal_id, terminal_name, terminal_type, cash_shift_id,
          subtotal, discount_amount, tax_amount, grand_total, original_amount, round_off_amount, payable_amount,
          payment_method, order_status, created_at)
       VALUES (?, ?, ?, 'T1 Primary', 'Primary', ?, 200.00, 10.00, 9.50, 199.48, 199.50, -0.02, 199.48, 'Cash', 'Completed', ?)`,
      [`ORD-RO-2`, BIZ, term1Id, shiftId, `${todayStr} 11:00:00`]
    );

    // 1. Test getShiftDetails
    const reqDetails = { user: { business_id: BIZ }, params: { id: shiftId }, query: {} };
    const resDetails = mockRes();
    await getShiftDetails(reqDetails, resDetails);
    assert.strictEqual(resDetails.statusCode, 200);
    const sum = resDetails.body.summary;
    approxEq(sum.round_up, 0.03, 'ShiftDetails Round Up');
    approxEq(sum.round_down, -0.02, 'ShiftDetails Round Down');
    approxEq(sum.round_off, 0.01, 'ShiftDetails Net Round Off');
    assert(sum.z_report_revenue != null, 'ShiftDetails z_report_revenue exists');
    approxEq(sum.z_report_revenue.round_up, 0.03, 'z_report_revenue Round Up');
    approxEq(sum.z_report_revenue.round_down, -0.02, 'z_report_revenue Round Down');
    approxEq(sum.z_report_revenue.round_off, 0.01, 'z_report_revenue Net Round Off');
    approxEq(sum.z_report_revenue.net_sales, 290.0, 'ShiftDetails Net Sales excl. GST');
    approxEq(sum.total_collection, 304.51, 'ShiftDetails Total Collection incl. GST + Round Off');

    // 2. Test getShiftSummary
    const reqSummary = { user: { business_id: BIZ }, params: { id: shiftId }, query: {} };
    const resSummary = mockRes();
    await getShiftSummary(reqSummary, resSummary);
    assert.strictEqual(resSummary.statusCode, 200);
    approxEq(resSummary.body.summary.round_up, 0.03, 'ShiftSummary Round Up');
    approxEq(resSummary.body.summary.round_down, -0.02, 'ShiftSummary Round Down');
    approxEq(resSummary.body.summary.round_off, 0.01, 'ShiftSummary Net Round Off');
    approxEq(resSummary.body.summary.z_report_revenue.net_sales, 290.0, 'ShiftSummary Net Sales excl. GST');
    approxEq(resSummary.body.summary.total_collection, 304.51, 'ShiftSummary Total Collection incl. GST + Round Off');

    // 3. Test getDailyConsolidated
    const reqDaily = { user: { business_id: BIZ }, query: { date: todayStr } };
    const resDaily = mockRes();
    await getDailyConsolidated(reqDaily, resDaily);
    assert.strictEqual(resDaily.statusCode, 200);
    const dailySum = resDaily.body.summary;
    approxEq(dailySum.round_up, 0.03, 'DailyConsolidated Round Up');
    approxEq(dailySum.round_down, -0.02, 'DailyConsolidated Round Down');
    approxEq(dailySum.round_off, 0.01, 'DailyConsolidated Net Round Off');
    assert(dailySum.z_report_revenue != null, 'DailyConsolidated z_report_revenue exists');
    approxEq(dailySum.z_report_revenue.net_sales, 290.0, 'DailyConsolidated Net Sales excl. GST');
    approxEq(dailySum.total_collection, 304.51, 'DailyConsolidated Total Collection incl. GST + Round Off');

    // 4. Test getTerminalShiftReport
    const reqTerm = { user: { business_id: BIZ }, query: { date: todayStr } };
    const resTerm = mockRes();
    await getTerminalShiftReport(reqTerm, resTerm);
    assert.strictEqual(resTerm.statusCode, 200);
    const tReports = resTerm.body.terminals;
    assert(tReports.length > 0, 'Terminal reports returned');
    const t1Report = tReports.find((t) => t.terminal_id === term1Id);
    assert(t1Report != null, 'T1 report found');
    approxEq(t1Report.summary.round_up, 0.03, 'TerminalReport Round Up');
    approxEq(t1Report.summary.round_down, -0.02, 'TerminalReport Round Down');
    approxEq(t1Report.summary.round_off, 0.01, 'TerminalReport Net Round Off');
    approxEq(t1Report.summary.z_report_revenue.net_sales, 290.0, 'TerminalReport Net Sales excl. GST');
    approxEq(t1Report.summary.total_collection, 304.51, 'TerminalReport Total Collection incl. GST + Round Off');

    // 5. Test getTodaysReport (Reports Screen - Today's Report)
    const reqToday = { user: { business_id: BIZ }, query: { date: todayStr } };
    const resToday = mockRes();
    await getTodaysReport(reqToday, resToday);
    assert.strictEqual(resToday.statusCode, 200);
    const todaySum = resToday.body.summary;
    assert(todaySum != null, "Today's report summary returned");
    approxEq(todaySum.round_up, 0.03, "Today's Report Round Up");
    approxEq(todaySum.round_down, -0.02, "Today's Report Round Down");
    approxEq(todaySum.round_off, 0.01, "Today's Report Net Round Off");
    approxEq(todaySum.z_report_revenue.round_up, 0.03, "Today's Report z_report_revenue Round Up");
    approxEq(todaySum.z_report_revenue.round_down, -0.02, "Today's Report z_report_revenue Round Down");
    approxEq(todaySum.z_report_revenue.round_off, 0.01, "Today's Report z_report_revenue Net Round Off");
    assert.strictEqual(todaySum.total_shift_revenue, undefined, "Today's Report omits total_shift_revenue");
    approxEq(todaySum.z_report_revenue.net_sales, 290.0, "Today's Report Net Sales (excl. GST)");
    approxEq(todaySum.total_collection, 304.51, "Today's Report Total Collection (incl. GST + round-off)");

    console.log('✅ DB Integration & Endpoints Tests Passed!');
  } finally {
    await cleanup();
  }
}

async function main() {
  try {
    await runUnitMathTests();
    await runMergeRevenueTests();
    await runDbIntegrationTests();
    console.log('\n🎉 ALL ROUND-OFF REPORT BACKEND TESTS PASSED!\n');
    process.exit(0);
  } catch (err) {
    console.error('❌ Test failed:', err);
    process.exit(1);
  }
}

main();
