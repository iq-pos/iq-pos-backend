const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const db = require('../config/db');
const {
  createOrder,
  getOrderById,
} = require('../controllers/orderController');
const {
  computeShiftMetrics,
  getShiftDetails,
} = require('../controllers/cashFloatController');
const {
  getTodaysReport,
} = require('../controllers/reportController');

function mockReqRes(options = {}) {
  const req = {
    user: options.user === null
      ? undefined
      : {
          id: 999002,
          business_id: 'R99',
          username: 'report_tester',
          role: 'Admin',
          ...options.user,
        },
    query: options.query || {},
    params: options.params || {},
    body: options.body || {},
    headers: options.headers || {},
  };

  const res = {
    statusCode: 200,
    data: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.data = payload;
      return this;
    },
  };

  return { req, res };
}

const TEST_BIZ = 'R99';

async function cleanupTestData() {
  const [orderRows] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [TEST_BIZ]);
  const orderIds = orderRows.map((r) => r.id);
  if (orderIds.length > 0) {
    const placeholders = orderIds.map(() => '?').join(',');
    await db.execute(`DELETE FROM kitchen_tickets WHERE order_id IN (${placeholders})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_items WHERE order_id IN (${placeholders})`, orderIds);
    await db.execute(`DELETE FROM order_payments WHERE order_id IN (${placeholders})`, orderIds);
    await db.execute(`DELETE FROM orders WHERE id IN (${placeholders})`, orderIds);
  }
  await db.execute('DELETE FROM cash_float_transactions WHERE business_id = ?', [TEST_BIZ]);
  await db.execute("DELETE FROM cash_shifts WHERE shift_number LIKE 'SHIFT-R99%' OR business_id = ?", [TEST_BIZ]);
  await db.execute("DELETE FROM terminals WHERE terminal_code = 'R99P1' OR business_id = ?", [TEST_BIZ]);
  await db.execute("DELETE FROM customers WHERE phone LIKE '99999002%'");
}

async function runTests() {
  console.log('🧪 Starting Phase 3 Split Payments Reports & Shift Calculations Verification...\n');
  await cleanupTestData();

  let testTerminalId = null;
  let testShiftId = null;
  let testCustomerId = null;

  try {
    // 0. Seed terminal and active cash shift
    const [termRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status)
       VALUES (?, 'Report Primary Terminal', 'R99P1', 'Primary', 'Active')`,
      [TEST_BIZ]
    );
    testTerminalId = termRes.insertId;

    const [shiftRes] = await db.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, opening_float, status, opened_at
       ) VALUES ('SHIFT-R99-001', ?, ?, 'Report Primary Terminal', 'Primary', 999002, 'report_tester', 1000.00, 'Open', NOW())`,
      [TEST_BIZ, testTerminalId]
    );
    testShiftId = shiftRes.insertId;

    const [custRes] = await db.execute(
      `INSERT INTO customers (name, phone, credits, status)
       VALUES ('Report Test Customer', '9999900201', 100.00, 'Active')`
    );
    testCustomerId = custRes.insertId;
    console.log(`✅ Seeded terminal (${testTerminalId}), shift (${testShiftId}) with opening_float 1000.00, customer (${testCustomerId})\n`);

    // ------------------------------------------------------------------------
    // Step 1: Place 3 distinct orders:
    //   Order 1: Split payment ₹60 (GPay ₹10, Card ₹20, Cash ₹30)
    //   Order 2: Single payment ₹40 (Cash ₹40)
    //   Order 3: Split payment ₹60 (Credits ₹25, GPay ₹35)
    // ------------------------------------------------------------------------
    console.log('--- Step 1: Placing test orders (Split, Single Cash, and Split Credits) ---');
    let order1Id, order2Id, order3Id;

    // Order 1: Split GPay 10, Card 20, Cash 30 (Total 60)
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: testTerminalId,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: 'Split',
          tax_percentage: 0,
          items: [{ product_name: 'Item A', quantity: 1, price: 60.0 }],
          split_payments: [
            { payment_method: 'Google Pay', amount: 10.0 },
            { payment_method: 'Card', amount: 20.0 },
            { payment_method: 'Cash', amount: 30.0 },
          ],
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      order1Id = res.data.order_id;
    }

    // Order 2: Single Cash 40 (Total 40)
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: testTerminalId,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: 'Cash',
          tax_percentage: 0,
          items: [{ product_name: 'Item B', quantity: 1, price: 40.0 }],
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      order2Id = res.data.order_id;
    }

    // Order 3: Split Credits 25 + GPay 35 (Total 60)
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: testTerminalId,
          customer_id: testCustomerId,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: 'Split',
          tax_percentage: 0,
          items: [{ product_name: 'Item C', quantity: 1, price: 60.0 }],
          split_payments: [
            { payment_method: 'Credits', amount: 25.0 },
            { payment_method: 'Google Pay', amount: 35.0 },
          ],
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      order3Id = res.data.order_id;
    }
    console.log(`✅ Created Order 1 (ID: ${order1Id}), Order 2 (ID: ${order2Id}), Order 3 (ID: ${order3Id})`);
    console.log('   Expected Totals: Cash = 30 + 40 = 70.00; GPay = 10 + 35 = 45.00; Card = 20.00; Credits = 25.00 (Gross = 160.00)\n');

    // ------------------------------------------------------------------------
    // Step 2: Verify computeShiftMetrics (Cash Float calculations & Drawer Cash)
    // ------------------------------------------------------------------------
    console.log('--- Step 2: Verifying computeShiftMetrics & Drawer Cash Reconciliation ---');
    const [shiftRows] = await db.execute('SELECT * FROM cash_shifts WHERE id = ?', [testShiftId]);
    const metrics = await computeShiftMetrics(db, shiftRows[0]);

    // Check sales breakdown
    assert.strictEqual(metrics.total_cash_sales, 70.0, `Expected total_cash_sales = 70.00, got ${metrics.total_cash_sales}`);
    assert.strictEqual(metrics.total_card_sales, 20.0, `Expected total_card_sales = 20.00, got ${metrics.total_card_sales}`);
    assert.strictEqual(metrics.total_upi_sales, 45.0, `Expected total_upi_sales = 45.00, got ${metrics.total_upi_sales}`);
    assert.strictEqual(metrics.total_credits_sales, 25.0, `Expected total_credits_sales = 25.00, got ${metrics.total_credits_sales}`);
    assert.strictEqual(metrics.gross_sales, 160.0, `Expected gross_sales = 160.00, got ${metrics.gross_sales}`);

    // Check Expected Drawer Cash: 1000.00 (float) + 70.00 (cash sales) = 1070.00
    assert.strictEqual(metrics.expected_cash, 1070.0, `Expected drawer cash = 1070.00, got ${metrics.expected_cash}`);

    // Check payment_breakdown array
    const breakdownMap = Object.fromEntries(metrics.payment_breakdown.map((b) => [b.payment_method, b.total_amount]));
    assert.strictEqual(breakdownMap['Cash'], 70.0);
    assert.strictEqual(breakdownMap['Google Pay'], 45.0);
    assert.strictEqual(breakdownMap['Card'], 20.0);
    assert.strictEqual(breakdownMap['Credits'], 25.0);

    // Check Z-Report revenue credits
    assert.strictEqual(metrics.z_report_revenue.credits, 25.0, `Z-Report credits must be 25.00, got ${metrics.z_report_revenue.credits}`);
    console.log('✅ Step 2 Passed: computeShiftMetrics correctly aggregated itemized cash (₹70) & expected drawer cash (₹1070.00)\n');

    // ------------------------------------------------------------------------
    // Step 3: Verify getShiftSummaryReport (Daily / Range Report API)
    // ------------------------------------------------------------------------
    console.log('--- Step 3: Verifying getShiftSummaryReport in reportController ---');
    {
      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      const todayStr = `${yyyy}-${mm}-${dd}`;

      const { req, res } = mockReqRes({
        query: { date: todayStr },
      });

      await getTodaysReport(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
      const summary = res.data.summary;

      assert.strictEqual(summary.cash_sales, 70.0);
      assert.strictEqual(summary.card_sales, 20.0);
      assert.strictEqual(summary.upi_sales, 45.0);
      assert.strictEqual(summary.credits_sales, 25.0);
      assert.strictEqual(summary.gross_sales, 160.0);

      const reportBreakdownMap = Object.fromEntries(summary.payment_breakdown.map((b) => [b.payment_method, b.total_amount]));
      assert.strictEqual(reportBreakdownMap['Cash'], 70.0);
      assert.strictEqual(reportBreakdownMap['Google Pay'], 45.0);
      assert.strictEqual(reportBreakdownMap['Card'], 20.0);
      assert.strictEqual(reportBreakdownMap['Credits'], 25.0);
      console.log('✅ Step 3 Passed: getShiftSummaryReport returned accurate per-method breakdown\n');
    }

    // ------------------------------------------------------------------------
    // Step 4: Verify getShiftDetails includes split_payments array
    // ------------------------------------------------------------------------
    console.log('--- Step 4: Verifying getShiftDetails orders list includes parsed split_payments ---');
    {
      const { req, res } = mockReqRes({
        params: { id: testShiftId },
      });

      await getShiftDetails(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
      const orders = res.data.orders;
      assert.strictEqual(orders.length, 3);

      const o1 = orders.find((o) => o.id === order1Id);
      assert.ok(Array.isArray(o1.split_payments));
      assert.strictEqual(o1.split_payments.length, 3);

      const o2 = orders.find((o) => o.id === order2Id);
      assert.strictEqual(o2.split_payments, null);

      const o3 = orders.find((o) => o.id === order3Id);
      assert.ok(Array.isArray(o3.split_payments));
      assert.strictEqual(o3.split_payments.length, 2);
      console.log('✅ Step 4 Passed: getShiftDetails returned orders with parsed split_payments\n');
    }

    // ------------------------------------------------------------------------
    // Step 5: Legacy Orders Backward Compatibility (Order without order_payments)
    // ------------------------------------------------------------------------
    console.log('--- Step 5: Legacy orders without order_payments records ---');
    {
      const [legacyRes] = await db.execute(
        `INSERT INTO orders (
           order_number, business_id, subtotal, grand_total, payable_amount,
           order_status, order_type, payment_method, terminal_id, cash_shift_id, created_at
         ) VALUES ('ORD-R99-LEG', ?, 50.00, 50.00, 50.00, 'Completed', 'QuickSale', 'Cash', ?, ?, NOW())`,
        [TEST_BIZ, testTerminalId, testShiftId]
      );
      const legacyOrderId = legacyRes.insertId;

      // Note: No rows inserted into order_payments for this legacy order!
      const metricsWithLegacy = await computeShiftMetrics(db, shiftRows[0]);
      // Cash sales should now be 70.00 + 50.00 = 120.00
      assert.strictEqual(metricsWithLegacy.total_cash_sales, 120.0, `Expected 120.00 cash sales, got ${metricsWithLegacy.total_cash_sales}`);
      // Gross sales should be 160.00 + 50.00 = 210.00
      assert.strictEqual(metricsWithLegacy.gross_sales, 210.0, `Expected 210.00 gross sales, got ${metricsWithLegacy.gross_sales}`);
      // Drawer cash should be 1000.00 + 120.00 = 1120.00
      assert.strictEqual(metricsWithLegacy.expected_cash, 1120.0, `Expected 1120.00 drawer cash, got ${metricsWithLegacy.expected_cash}`);
      console.log('✅ Step 5 Passed: Legacy completed order smoothly integrated into metrics without duplicate or dropped amounts\n');
    }

    console.log('🎉 ALL PHASE 3 REPORTS & SHIFT VERIFICATION TESTS PASSED!\n');
  } finally {
    await cleanupTestData();
    await db.end();
  }
}

runTests().catch((err) => {
  console.error('❌ Phase 3 verification failed:', err);
  process.exit(1);
});
