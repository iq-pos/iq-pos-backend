const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const db = require('../config/db');
const {
  getUncompletedOrders,
  closeShift,
} = require('../controllers/cashFloatController');

function mockReqRes(options = {}) {
  const req = {
    user: {
      id: 999001,
      business_id: 'T99',
      username: 'test_cashier',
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

async function cleanupTestTenant() {
  await db.execute("DELETE FROM orders WHERE business_id = 'T99'");
  await db.execute("DELETE FROM cash_float_transactions WHERE business_id = 'T99'");
  await db.execute("DELETE FROM cash_shifts WHERE business_id = 'T99'");
  await db.execute("DELETE FROM terminals WHERE business_id = 'T99'");
}

async function runTests() {
  console.log('Running close-shift uncompleted order validation integration tests on isolated tenant T99...');
  await cleanupTestTenant();

  try {
    // 1. Setup synthetic Primary terminal + open cash shift for business 'T99'
    const [termRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status)
       VALUES ('T99', 'T99 Primary', 'T9901', 'Primary', 'Active')`
    );
    const terminalId = termRes.insertId;

    const [shiftRes] = await db.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, opening_float, status
       ) VALUES ('SHIFT-T99-001', 'T99', ?, 'T99 Primary', 'Primary', 999001, 'test_cashier', 1000.00, 'Open')`,
      [terminalId]
    );
    const shiftId = shiftRes.insertId;

    const insertOrder = async (orderNumber, orderType, orderStatus) => {
      await db.execute(
        `INSERT INTO orders (
           order_number, business_id, subtotal, grand_total,
           order_status, order_type, payment_method, terminal_id, cash_shift_id
         ) VALUES (?, 'T99', 100.00, 100.00, ?, ?, 'Cash', ?, ?)`,
        [orderNumber, orderStatus, orderType, terminalId, shiftId]
      );
    };

    // Seed: 2 DineIn KitchenIn, 3 QuickSale Pending, 2 QuickSale KitchenIn, plus 1 Completed (ignored) & 1 Cancelled (ignored)
    await insertOrder('T99-ORD-1', 'DineIn', 'KitchenIn');
    await insertOrder('T99-ORD-2', 'DineIn', 'KitchenIn');
    await insertOrder('T99-ORD-3', 'QuickSale', 'Pending');
    await insertOrder('T99-ORD-4', 'QuickSale', 'Pending');
    await insertOrder('T99-ORD-5', 'QuickSale', 'Pending');
    await insertOrder('T99-ORD-6', 'QuickSale', 'KitchenIn');
    await insertOrder('T99-ORD-7', 'QuickSale', 'KitchenIn');
    await insertOrder('T99-ORD-8', 'DineIn', 'Completed');
    await insertOrder('T99-ORD-9', 'QuickSale', 'Cancelled');

    // 2. Verify GET /api/cash-float/uncompleted-orders returns separated counts
    {
      const { req, res } = mockReqRes();
      await getUncompletedOrders(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.has_uncompleted_orders, true);
      assert.deepStrictEqual(res.data.uncompleted_orders, {
        dine_in_total: 2,
        dine_in_pending: 0,
        dine_in_kitchen_in: 2,
        takeaway_total: 5,
        takeaway_pending: 3,
        takeaway_kitchen_in: 2,
        smart_ordering_total: 0,
        smart_ordering_pending: 0,
        smart_ordering_kitchen_in: 0,
        other_total: 0,
        other_pending: 0,
        other_kitchen_in: 0,
        total: 7,
      });
      console.log('✓ Case 1 passed: getUncompletedOrders returns 2 Dine-In and 5 Takeaway.');
    }

    // 3. Verify POST /api/cash-float/close blocks closure while both exist & keeps shift Open
    {
      const { req, res } = mockReqRes({
        body: { shift_id: shiftId, terminal_id: terminalId, actual_cash: 1100 },
      });
      await closeShift(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.data.success, false);
      assert.strictEqual(res.data.has_uncompleted_orders, true);
      assert.strictEqual(res.data.uncompleted_orders.dine_in_total, 2);
      assert.strictEqual(res.data.uncompleted_orders.takeaway_total, 5);
      const [rows] = await db.execute('SELECT status FROM cash_shifts WHERE id = ?', [shiftId]);
      assert.strictEqual(rows[0].status, 'Open');
      console.log('✓ Case 2 passed: closeShift blocks when both Dine-In & Takeaway orders are open.');
    }

    // 4. Complete Takeaway orders only (Dine-In still has 2 KitchenIn) -> still blocked!
    await db.execute(
      `UPDATE orders SET order_status = 'Completed' WHERE business_id = 'T99' AND order_type = 'QuickSale' AND order_status IN ('Pending', 'KitchenIn')`
    );
    {
      const { req, res } = mockReqRes({
        body: { shift_id: shiftId, terminal_id: terminalId, actual_cash: 1600 },
      });
      await closeShift(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.data.has_uncompleted_orders, true);
      assert.strictEqual(res.data.uncompleted_orders.dine_in_total, 2);
      assert.strictEqual(res.data.uncompleted_orders.takeaway_total, 0);
      console.log('✓ Case 3 passed: closeShift blocks when only Dine-In orders are uncompleted.');
    }

    // 5. Swap: complete Dine-In, leave 1 QuickSale Pending -> still blocked!
    await db.execute(`UPDATE orders SET order_status = 'Completed' WHERE business_id = 'T99' AND order_type = 'DineIn'`);
    await db.execute(`UPDATE orders SET order_status = 'Pending' WHERE business_id = 'T99' AND order_number = 'T99-ORD-3'`);
    {
      const { req, res } = mockReqRes({
        body: { shift_id: shiftId, terminal_id: terminalId, actual_cash: 1700 },
      });
      await closeShift(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.data.has_uncompleted_orders, true);
      assert.strictEqual(res.data.uncompleted_orders.dine_in_total, 0);
      assert.strictEqual(res.data.uncompleted_orders.takeaway_total, 1);
      console.log('✓ Case 4 passed: closeShift blocks when only Takeaway orders are uncompleted.');
    }

    // 5b. Smart Ordering ongoing order blocks closeShift!
    await db.execute(`UPDATE orders SET order_status = 'Completed' WHERE business_id = 'T99' AND order_number = 'T99-ORD-3'`);
    await db.execute(
      `INSERT INTO orders (
         order_number, business_id, subtotal, grand_total,
         order_status, order_type, order_source, terminal_name, terminal_type,
         payment_method, terminal_id, cash_shift_id
       ) VALUES ('T99-SMART-1', 'T99', 150.00, 150.00, 'KitchenIn', 'DineIn', 'Smart Ordering', 'Smart Ordering', 'SmartOrdering', 'Cash', ?, ?)`,
      [terminalId, shiftId]
    );
    {
      const { req: sReq, res: sRes } = mockReqRes();
      await getUncompletedOrders(sReq, sRes);
      assert.strictEqual(sRes.statusCode, 200);
      assert.strictEqual(sRes.data.has_uncompleted_orders, true);
      assert.strictEqual(sRes.data.uncompleted_orders.smart_ordering_total, 1);
      assert.strictEqual(sRes.data.uncompleted_orders.smart_ordering_kitchen_in, 1);
      assert.strictEqual(sRes.data.uncompleted_orders.dine_in_total, 0);
      assert.strictEqual(sRes.data.uncompleted_orders.takeaway_total, 0);

      const { req, res } = mockReqRes({
        body: { shift_id: shiftId, terminal_id: terminalId, actual_cash: 1700 },
      });
      await closeShift(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.data.has_uncompleted_orders, true);
      assert.strictEqual(res.data.uncompleted_orders.smart_ordering_total, 1);
      console.log('✓ Case 4b passed: closeShift blocks when Smart Ordering ongoing orders exist.');
    }

    // Complete the Smart Ordering order
    await db.execute(`UPDATE orders SET order_status = 'Completed' WHERE business_id = 'T99' AND order_number = 'T99-SMART-1'`);

    // 6. Complete remaining QuickSale order -> getUncompletedOrders shows 0 & closeShift succeeds!
    await db.execute(`UPDATE orders SET order_status = 'Completed' WHERE business_id = 'T99' AND order_number = 'T99-ORD-3'`);
    {
      const { req: uReq, res: uRes } = mockReqRes();
      await getUncompletedOrders(uReq, uRes);
      assert.strictEqual(uRes.statusCode, 200);
      assert.strictEqual(uRes.data.has_uncompleted_orders, false);
      assert.strictEqual(uRes.data.uncompleted_orders.total, 0);

      const { req, res } = mockReqRes({
        body: { shift_id: shiftId, terminal_id: terminalId, actual_cash: 1800 },
      });
      await closeShift(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.shift.status, 'Closed');
      const [closedShiftRows] = await db.execute(
        'SELECT closing_notes FROM cash_shifts WHERE id = ?',
        [shiftId]
      );
      assert.strictEqual(closedShiftRows[0].closing_notes, 'Normal Close Sale');
      const [txnRows] = await db.execute(
        "SELECT notes FROM cash_float_transactions WHERE shift_id = ? AND transaction_type = 'Closing Count'",
        [shiftId]
      );
      assert.strictEqual(txnRows[0].notes, 'Normal Close Sale');
      console.log('✓ Case 5 passed: closeShift succeeds once all Pending & KitchenIn orders are completed and sets default "Normal Close Sale".');
    }

    console.log('\nALL CLOSE-SHIFT UNCOMPLETED ORDER VALIDATION TESTS PASSED!');
    return 0;
  } catch (err) {
    console.error('\nTEST FAILED:', err);
    return 1;
  } finally {
    await cleanupTestTenant().catch(() => {});
  }
}

runTests().then((code) => process.exit(code));
