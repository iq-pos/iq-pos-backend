const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const db = require('../config/db');
const {
  createOrder,
  updateOrderStatus,
  getOrderById,
} = require('../controllers/orderController');

function mockReqRes(options = {}) {
  const req = {
    user: options.user === null
      ? undefined
      : {
          id: 999001,
          business_id: 'TEST_SPLIT_TENANT',
          username: 'split_tester',
          role: 'Admin',
          ...options.user,
        },
    _paymentChannel: options._paymentChannel || 'POS',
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

const TEST_BIZ = 'T99';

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
  await db.execute("DELETE FROM cash_shifts WHERE shift_number = 'SHIFT-TST-001' OR business_id = ?", [TEST_BIZ]);
  await db.execute("DELETE FROM terminals WHERE terminal_code = 'TST01' OR business_id = ?", [TEST_BIZ]);
  await db.execute("DELETE FROM customers WHERE phone LIKE '99999000%'");
}

async function runTests() {
  console.log('🧪 Starting Phase 2 Split Payments Backend Verification...\n');
  await cleanupTestData();

  let testCustomerId = null;
  let testTerminalId = null;
  let testOpenShiftId = null;

  try {
    // 0. Setup test terminal & open cash shift so order controller allows POS orders
    const [termRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status)
       VALUES (?, 'Test Split Terminal', 'TST01', 'Primary', 'Active')`,
      [TEST_BIZ]
    );
    testTerminalId = termRes.insertId;

    const [shiftRes] = await db.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, opening_float, status
       ) VALUES ('SHIFT-TST-001', ?, ?, 'Test Split Terminal', 'Primary', 999001, 'split_tester', 500.00, 'Open')`,
      [TEST_BIZ, testTerminalId]
    );
    testOpenShiftId = shiftRes.insertId;
    console.log(`✅ Seeded terminal (ID: ${testTerminalId}) and open shift (ID: ${testOpenShiftId})`);

    // Setup test customer with 50.00 credits
    const [custRes] = await db.execute(
      `INSERT INTO customers (name, phone, credits, status)
       VALUES ('Split Test Customer', '9999900001', 50.00, 'Active')`
    );
    testCustomerId = custRes.insertId;
    console.log(`✅ Seeded customer (ID: ${testCustomerId}) with initial credits: 50.00\n`);

    // ------------------------------------------------------------------------
    // Test 1: QuickSale createOrder with split payments (GPay ₹10 + Card ₹20 + Cash ₹30 = ₹60)
    // ------------------------------------------------------------------------
    console.log('--- Test 1: QuickSale createOrder with Split Payments (₹10 GPay + ₹20 Card + ₹30 Cash) ---');
    let test1OrderId = null;
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: testTerminalId,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: 'Split',
          tax_percentage: 0,
          items: [
            { product_name: 'Burger', quantity: 1, price: 50.0 },
            { product_name: 'Fries', quantity: 1, price: 10.0 },
          ],
          split_payments: [
            { payment_method: 'Google Pay', amount: 10.0, reference_number: 'GPAY-REF-001' },
            { payment_method: 'Card', amount: 20.0, reference_number: 'CARD-REF-002' },
            { payment_method: 'Cash', amount: 30.0 },
          ],
        },
      });

      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201, `Expected status 201, got ${res.statusCode}: ${JSON.stringify(res.data)}`);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.payment_method, 'Split');
      assert.strictEqual(res.data.payable_amount, 60.0);
      assert.ok(Array.isArray(res.data.split_payments), 'split_payments must be an array');
      assert.strictEqual(res.data.split_payments.length, 3);

      test1OrderId = res.data.order_id;

      // Verify orders table
      const [orderRows] = await db.execute('SELECT * FROM orders WHERE id = ?', [test1OrderId]);
      assert.strictEqual(orderRows.length, 1);
      assert.strictEqual(orderRows[0].payment_method, 'Split');
      const storedSplit = typeof orderRows[0].split_payments === 'string'
        ? JSON.parse(orderRows[0].split_payments)
        : orderRows[0].split_payments;
      assert.strictEqual(storedSplit.length, 3);
      assert.strictEqual(storedSplit[0].payment_method, 'Google Pay');
      assert.strictEqual(storedSplit[0].amount, 10.0);
      assert.strictEqual(storedSplit[0].reference_number, 'GPAY-REF-001');

      // Verify order_payments table
      const [payRows] = await db.execute(
        'SELECT * FROM order_payments WHERE order_id = ? ORDER BY id ASC',
        [test1OrderId]
      );
      assert.strictEqual(payRows.length, 3, `Expected 3 rows in order_payments, got ${payRows.length}`);
      assert.strictEqual(payRows[0].payment_method, 'Google Pay');
      assert.strictEqual(parseFloat(payRows[0].amount), 10.0);
      assert.strictEqual(payRows[0].reference_number, 'GPAY-REF-001');

      assert.strictEqual(payRows[1].payment_method, 'Card');
      assert.strictEqual(parseFloat(payRows[1].amount), 20.0);
      assert.strictEqual(payRows[1].reference_number, 'CARD-REF-002');

      assert.strictEqual(payRows[2].payment_method, 'Cash');
      assert.strictEqual(parseFloat(payRows[2].amount), 30.0);
      console.log('✅ Test 1 Passed: Order created with Split payment, JSON saved on order, 3 rows in order_payments\n');
    }

    // ------------------------------------------------------------------------
    // Test 2: DineIn KitchenIn order completed via updateOrderStatus with Split Payments
    // ------------------------------------------------------------------------
    console.log('--- Test 2: DineIn KitchenIn -> Completed via updateOrderStatus with Split Payments ---');
    {
      // Create KitchenIn DineIn order
      const { req: createReq, res: createRes } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: testTerminalId,
          order_type: 'DineIn',
          order_status: 'KitchenIn',
          payment_method: 'Cash',
          tax_percentage: 0,
          items: [{ product_name: 'Pasta', quantity: 1, price: 60.0 }],
        },
      });

      await createOrder(createReq, createRes);
      assert.strictEqual(createRes.statusCode, 201);
      const dineInOrderId = createRes.data.order_id;

      // Verify no payments recorded yet for KitchenIn
      const [initPayRows] = await db.execute('SELECT * FROM order_payments WHERE order_id = ?', [dineInOrderId]);
      assert.strictEqual(initPayRows.length, 0, 'KitchenIn order must not have order_payments rows');

      // Complete order with Split Payment: GPay ₹25 + Cash ₹35 = ₹60
      const { req: updateReq, res: updateRes } = mockReqRes({
        params: { id: dineInOrderId },
        body: {
          order_status: 'Completed',
          terminal_id: testTerminalId,
          split_payments: [
            { payment_method: 'Google Pay', amount: 25.0, reference_number: 'GPAY-DINE-25' },
            { payment_method: 'Cash', amount: 35.0 },
          ],
        },
      });

      await updateOrderStatus(updateReq, updateRes);
      assert.strictEqual(updateRes.statusCode, 200, `Expected 200, got ${updateRes.statusCode}: ${JSON.stringify(updateRes.data)}`);
      assert.strictEqual(updateRes.data.payment_method, 'Split');
      assert.strictEqual(updateRes.data.split_payments.length, 2);

      // Verify order_payments
      const [payRows] = await db.execute(
        'SELECT * FROM order_payments WHERE order_id = ? ORDER BY id ASC',
        [dineInOrderId]
      );
      assert.strictEqual(payRows.length, 2);
      assert.strictEqual(payRows[0].payment_method, 'Google Pay');
      assert.strictEqual(parseFloat(payRows[0].amount), 25.0);
      assert.strictEqual(payRows[1].payment_method, 'Cash');
      assert.strictEqual(parseFloat(payRows[1].amount), 35.0);
      console.log('✅ Test 2 Passed: DineIn transitioned to Completed with Split payment, order_payments recorded\n');
    }

    // ------------------------------------------------------------------------
    // Test 3: Split payment sum mismatch rejected with HTTP 400
    // ------------------------------------------------------------------------
    console.log('--- Test 3: Split payment sum mismatch rejected with HTTP 400 ---');
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: testTerminalId,
          order_type: 'QuickSale',
          order_status: 'Completed',
          tax_percentage: 0,
          items: [{ product_name: 'Pizza', quantity: 1, price: 60.0 }],
          split_payments: [
            { payment_method: 'Google Pay', amount: 10.0 },
            { payment_method: 'Card', amount: 20.0 },
            { payment_method: 'Cash', amount: 20.0 }, // Total = 50 != 60
          ],
        },
      });

      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 400, `Expected 400 for sum mismatch, got ${res.statusCode}`);
      assert.strictEqual(res.data.success, false);
      assert.ok(
        res.data.message.includes('must equal order payable amount') || res.data.message.includes('Split payment total'),
        `Unexpected error message: ${res.data.message}`
      );
      console.log(`✅ Test 3 Passed: Rejected with 400: "${res.data.message}"\n`);
    }

    // ------------------------------------------------------------------------
    // Test 4: Split payment with partial Customer Credits check and deduction
    // ------------------------------------------------------------------------
    console.log('--- Test 4: Split payment with partial Customer Credits (Credits ₹20 + Cash ₹40) ---');
    {
      // Customer has 50.00 credits
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: testTerminalId,
          customer_id: testCustomerId,
          order_type: 'QuickSale',
          order_status: 'Completed',
          tax_percentage: 0,
          items: [{ product_name: 'Combo Meal', quantity: 1, price: 60.0 }],
          split_payments: [
            { payment_method: 'Credits', amount: 20.0 },
            { payment_method: 'Cash', amount: 40.0 },
          ],
        },
      });

      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201, `Expected 201, got ${res.statusCode}: ${JSON.stringify(res.data)}`);
      assert.strictEqual(res.data.customer_credits, 30.0, 'Customer credits should be 30.00 after 20.00 deduction');

      // Check DB customer record
      const [cRows] = await db.execute('SELECT credits FROM customers WHERE id = ?', [testCustomerId]);
      assert.strictEqual(parseFloat(cRows[0].credits), 30.0, 'DB credits must be 30.00');

      // Check order_payments
      const [payRows] = await db.execute(
        'SELECT * FROM order_payments WHERE order_id = ? ORDER BY id ASC',
        [res.data.order_id]
      );
      assert.strictEqual(payRows.length, 2);
      assert.strictEqual(payRows[0].payment_method, 'Credits');
      assert.strictEqual(parseFloat(payRows[0].amount), 20.0);
      assert.strictEqual(payRows[1].payment_method, 'Cash');
      assert.strictEqual(parseFloat(payRows[1].amount), 40.0);
      console.log('✅ Test 4 Passed: Credits ₹20 deducted accurately from balance (50 -> 30), Cash ₹40 recorded\n');
    }

    // ------------------------------------------------------------------------
    // Test 5: Insufficient Customer Credits in split payment rejected
    // ------------------------------------------------------------------------
    console.log('--- Test 5: Insufficient Customer Credits rejected (requires ₹40, customer has ₹30) ---');
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: testTerminalId,
          customer_id: testCustomerId,
          order_type: 'QuickSale',
          order_status: 'Completed',
          tax_percentage: 0,
          items: [{ product_name: 'Combo Meal', quantity: 1, price: 60.0 }],
          split_payments: [
            { payment_method: 'Credits', amount: 40.0 }, // Customer only has 30.00!
            { payment_method: 'Cash', amount: 20.0 },
          ],
        },
      });

      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.data.success, false);
      assert.ok(res.data.message.includes('Insufficient customer credits'), `Unexpected message: ${res.data.message}`);

      // Customer credits must remain 30.00
      const [cRows] = await db.execute('SELECT credits FROM customers WHERE id = ?', [testCustomerId]);
      assert.strictEqual(parseFloat(cRows[0].credits), 30.0);
      console.log(`✅ Test 5 Passed: Rejected with 400: "${res.data.message}", credits untouched\n`);
    }

    // ------------------------------------------------------------------------
    // Test 6: Backward Compatibility: Single Payment Order
    // ------------------------------------------------------------------------
    console.log('--- Test 6: Single payment order backward compatibility (Cash ₹60) ---');
    let singleOrderId = null;
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: testTerminalId,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: 'Cash',
          tax_percentage: 0,
          items: [{ product_name: 'Coffee', quantity: 2, price: 30.0 }],
        },
      });

      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.data.payment_method, 'Cash');
      assert.strictEqual(res.data.split_payments, null);
      singleOrderId = res.data.order_id;

      // Verify orders table
      const [orderRows] = await db.execute('SELECT * FROM orders WHERE id = ?', [singleOrderId]);
      assert.strictEqual(orderRows[0].payment_method, 'Cash');
      assert.strictEqual(orderRows[0].split_payments, null);

      // Verify 1 row in order_payments
      const [payRows] = await db.execute('SELECT * FROM order_payments WHERE order_id = ?', [singleOrderId]);
      assert.strictEqual(payRows.length, 1);
      assert.strictEqual(payRows[0].payment_method, 'Cash');
      assert.strictEqual(parseFloat(payRows[0].amount), 60.0);
      console.log('✅ Test 6 Passed: Single payment order has payment_method=Cash, split_payments=null, 1 row in order_payments\n');
    }

    // ------------------------------------------------------------------------
    // Test 7: getOrderById returns parsed split_payments and attached order_payments
    // ------------------------------------------------------------------------
    console.log('--- Test 7: getOrderById returns parsed split_payments and attached order_payments ---');
    {
      const { req, res } = mockReqRes({
        params: { id: test1OrderId },
      });

      await getOrderById(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
      const ord = res.data.order;
      assert.strictEqual(ord.payment_method, 'Split');
      assert.ok(Array.isArray(ord.split_payments));
      assert.strictEqual(ord.split_payments.length, 3);
      assert.ok(Array.isArray(ord.order_payments));
      assert.strictEqual(ord.order_payments.length, 3);
      console.log('✅ Test 7 Passed: getOrderById returned parsed split_payments array & order_payments list\n');
    }

    // ------------------------------------------------------------------------
    // Test 8: Order cancellation deletes order_payments
    // ------------------------------------------------------------------------
    console.log('--- Test 8: Order cancellation deletes order_payments ---');
    {
      const { req, res } = mockReqRes({
        params: { id: singleOrderId },
        body: {
          order_status: 'Cancelled',
        },
      });

      await updateOrderStatus(req, res);
      assert.strictEqual(res.statusCode, 200);

      // Verify order_payments rows are cleaned up
      const [payRows] = await db.execute('SELECT * FROM order_payments WHERE order_id = ?', [singleOrderId]);
      assert.strictEqual(payRows.length, 0, 'Cancelled order must have 0 rows in order_payments');
      console.log('✅ Test 8 Passed: Cancelled order cleared from order_payments\n');
    }

    console.log('🎉 ALL 8 TESTS PASSED SUCCESSFULLY! Phase 2 Backend Logic is 100% verified.\n');
  } finally {
    await cleanupTestData();
    await db.end();
  }
}

runTests().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
