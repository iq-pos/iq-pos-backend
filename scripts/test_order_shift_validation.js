const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const db = require('../config/db');
const {
  createOrder,
  updateOrderStatus,
} = require('../controllers/orderController');

function mockReqRes(options = {}) {
  const req = {
    user: options.user === null
      ? undefined
      : {
          id: 998001,
          business_id: 'T98',
          username: 'shift_tester',
          role: 'Admin',
          ...options.user,
        },
    _paymentChannel: options._paymentChannel,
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
  const [orderRows] = await db.execute("SELECT id FROM orders WHERE business_id = 'T98'");
  const orderIds = orderRows.map((r) => r.id);
  if (orderIds.length > 0) {
    const placeholders = orderIds.map(() => '?').join(',');
    await db.execute(`DELETE FROM kitchen_tickets WHERE order_id IN (${placeholders})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_items WHERE order_id IN (${placeholders})`, orderIds);
  }
  await db.execute("DELETE FROM orders WHERE business_id = 'T98'");
  await db.execute("DELETE FROM cash_float_transactions WHERE business_id = 'T98'");
  await db.execute("DELETE FROM cash_shifts WHERE business_id = 'T98'");
  await db.execute("DELETE FROM terminals WHERE business_id = 'T98'");
  await db.execute("DELETE FROM payment_method_locations WHERE business_id = 'T98'").catch(() => {});
  await db.execute("DELETE FROM payment_methods WHERE business_id = 'T98'").catch(() => {});
  await db.execute("DELETE FROM settings WHERE business_id = 'T98'").catch(() => {});
  await db.execute("DELETE FROM locations WHERE business_id = 'T98'").catch(() => {});
  await db.execute("DELETE FROM businesses WHERE business_id = 'T98'").catch(() => {});
}

async function runTests() {
  console.log('Running order controller cash-shift validation integration tests on isolated tenant T98...');
  await cleanupTestTenant();

  try {
    await db.execute(
      `INSERT INTO businesses (business_id, company_name, owner_name, email, status)
       VALUES ('T98', 'T98 Shift Cafe', 'Owner', 't98@example.com', 'Active')`
    );
    // Setup Primary & Sub terminals in synthetic tenant T98
    const [primRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status)
       VALUES ('T98', 'T98 Primary', 'T98P1', 'Primary', 'Active')`
    );
    const primaryId = primRes.insertId;

    const [subRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status)
       VALUES ('T98', 'T98 Sub', 'T98S1', 'Sub', 'Active')`
    );
    const subId = subRes.insertId;

    // Seed a closed shift #1 so tenant has historical shift state = Closed
    const [shift1Res] = await db.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, opening_float, status, closed_at
       ) VALUES ('SHIFT-T98-001', 'T98', ?, 'T98 Primary', 'Primary', 998001, 'shift_tester', 1000.00, 'Closed', NOW())`,
      [primaryId]
    );
    const closedShiftId = shift1Res.insertId;

    // Seed default payment methods for T98 location and pick enabled POS/Smart Ordering methods
    const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
    const defLoc = await getDefaultLocationForBusiness('T98');
    const [pmRows] = await db.execute(
      `SELECT pm.name, COALESCE(pml.available_in, 'Both') AS available_in
         FROM payment_methods pm
         LEFT JOIN payment_method_locations pml ON pml.payment_method_id = pm.id AND pml.location_id = ?
        WHERE pm.business_id = 'T98' AND COALESCE(pml.is_enabled, 1) = 1
        ORDER BY COALESCE(pml.display_order, 0) ASC, pm.id ASC`,
      [defLoc.id]
    );
    const posMethods = pmRows
      .filter((r) => r.available_in === 'POS' || r.available_in === 'Both')
      .map((r) => r.name);
    const smartMethods = pmRows
      .filter((r) => r.available_in === 'Smart Ordering' || r.available_in === 'Both')
      .map((r) => r.name);
    const nonCashMethod = posMethods.find((m) => m.toLowerCase() !== 'cash') || posMethods[0] || 'Cash';
    const smartMethod = smartMethods[0] || 'Cash';
    const sampleItems = [{ product_id: null, product_name: 'Test Burger', quantity: 1, price: 150 }];

    // Seed a legacy uncompleted order linked to closedShiftId to test updateOrderStatus
    const [legacyOrdRes] = await db.execute(
      `INSERT INTO orders (
         order_number, business_id, subtotal, grand_total,
         order_status, order_type, payment_method, terminal_id, cash_shift_id
       ) VALUES ('ORD-T98-LEG', 'T98', 150.00, 150.00, 'KitchenIn', 'DineIn', 'Cash', ?, ?)`,
      [primaryId, closedShiftId]
    );
    const legacyDineInId = legacyOrdRes.insertId;

    const [cancelOrdRes] = await db.execute(
      `INSERT INTO orders (
         order_number, business_id, subtotal, grand_total,
         order_status, order_type, payment_method, terminal_id, cash_shift_id
       ) VALUES ('ORD-T98-CAN', 'T98', 100.00, 100.00, 'Pending', 'QuickSale', 'Cash', ?, ?)`,
      [subId, closedShiftId]
    );
    const cancelPendingId = cancelOrdRes.insertId;

    // ── CASE 1: Shift CLOSED — Primary Terminal must reject all 4 POS actions ──
    for (const action of [
      { label: 'Dine-In KitchenIn', order_type: 'DineIn', order_status: 'KitchenIn', payment_method: 'Cash' },
      { label: 'Dine-In Complete (Cash)', order_type: 'DineIn', order_status: 'Completed', payment_method: 'Cash' },
      { label: `Dine-In Complete (${nonCashMethod})`, order_type: 'DineIn', order_status: 'Completed', payment_method: nonCashMethod },
      { label: 'QuickSale Pending', order_type: 'QuickSale', order_status: 'Pending', payment_method: 'Cash' },
      { label: 'QuickSale Complete (Cash)', order_type: 'QuickSale', order_status: 'Completed', payment_method: 'Cash' },
      { label: `QuickSale Complete (${nonCashMethod})`, order_type: 'QuickSale', order_status: 'Completed', payment_method: nonCashMethod },
    ]) {
      const { req, res } = mockReqRes({
        body: {
          business_id: 'T98',
          terminal_id: primaryId,
          items: sampleItems,
          subtotal: 150,
          tax_percentage: 0,
          tax_amount: 0,
          grand_total: 150,
          order_type: action.order_type,
          order_status: action.order_status,
          payment_method: action.payment_method,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 400, `Primary createOrder (${action.label}) expected 400`);
      assert.strictEqual(res.data.success, false);
      assert.strictEqual(res.data.register_closed, true);
      assert.strictEqual(res.data.terminal_type, 'Primary');
    }

    // updateOrderStatus Completed on existing Dine-In KitchenIn order from Primary while closed
    {
      const { req, res } = mockReqRes({
        params: { id: String(legacyDineInId) },
        body: { order_status: 'Completed', payment_method: nonCashMethod, terminal_id: primaryId },
      });
      await updateOrderStatus(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.data.register_closed, true);
      assert.strictEqual(res.data.terminal_type, 'Primary');
    }
    console.log('✓ Case 1 passed: Primary Terminal rejected all 4 POS actions when shift is Closed.');

    // ── CASE 2: Shift CLOSED — Subterminal must reject all 4 POS actions ──
    for (const action of [
      { label: 'Sub Dine-In KitchenIn', order_type: 'DineIn', order_status: 'KitchenIn', payment_method: 'Cash' },
      { label: 'Sub QuickSale Pending', order_type: 'QuickSale', order_status: 'Pending', payment_method: 'Cash' },
      { label: `Sub QuickSale Complete (${nonCashMethod})`, order_type: 'QuickSale', order_status: 'Completed', payment_method: nonCashMethod },
    ]) {
      const { req, res } = mockReqRes({
        body: {
          business_id: 'T98',
          terminal_id: subId,
          items: sampleItems,
          subtotal: 150,
          tax_percentage: 0,
          tax_amount: 0,
          grand_total: 150,
          order_type: action.order_type,
          order_status: action.order_status,
          payment_method: action.payment_method,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 400, `Sub createOrder (${action.label}) expected 400`);
      assert.strictEqual(res.data.register_closed, true);
      assert.strictEqual(res.data.terminal_type, 'Sub');
    }

    {
      const { req, res } = mockReqRes({
        params: { id: String(legacyDineInId) },
        body: { order_status: 'Completed', payment_method: 'Cash', terminal_id: subId },
      });
      await updateOrderStatus(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.data.register_closed, true);
      assert.strictEqual(res.data.terminal_type, 'Sub');
    }
    console.log('✓ Case 2 passed: Subterminal rejected all POS actions when shift is Closed.');

    // Verify NO extra orders were inserted in T98 during closed rejections
    const [countAfterRejects] = await db.execute("SELECT COUNT(*) AS cnt FROM orders WHERE business_id = 'T98'");
    assert.strictEqual(countAfterRejects[0].cnt, 2);

    // ── CASE 3: Exemptions (Smart Ordering & Cancelled status remain allowed) ──
    {
      const { req, res } = mockReqRes({
        user: null,
        _paymentChannel: 'Smart Ordering',
        body: {
          business_id: 'T98',
          items: sampleItems,
          subtotal: 150,
          tax_percentage: 0,
          tax_amount: 0,
          grand_total: 150,
          order_type: 'DineIn',
          order_status: 'KitchenIn',
          payment_method: smartMethod,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201, `Smart Ordering failed: ${JSON.stringify(res.data)}`);
      assert.strictEqual(res.data.success, true);
    }
    {
      const { req, res } = mockReqRes({
        params: { id: String(cancelPendingId) },
        body: { order_status: 'Cancelled', terminal_id: subId },
      });
      await updateOrderStatus(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.success, true);
    }
    console.log('✓ Case 3 passed: Smart Ordering and Cancelled transitions remain unblocked.');

    // ── CASE 4: Open Shift #2 -> all 4 POS actions succeed and link to Shift #2 ──
    const [shift2Res] = await db.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, opening_float, status
       ) VALUES ('SHIFT-T98-002', 'T98', ?, 'T98 Primary', 'Primary', 998001, 'shift_tester', 1000.00, 'Open')`,
      [primaryId]
    );
    const openShiftId = shift2Res.insertId;

    for (const action of [
      { term: primaryId, order_type: 'DineIn', order_status: 'KitchenIn', payment_method: 'Cash' },
      { term: primaryId, order_type: 'QuickSale', order_status: 'Pending', payment_method: 'Cash' },
      { term: subId, order_type: 'QuickSale', order_status: 'Completed', payment_method: nonCashMethod },
    ]) {
      const { req, res } = mockReqRes({
        body: {
          business_id: 'T98',
          terminal_id: action.term,
          items: sampleItems,
          subtotal: 150,
          tax_percentage: 0,
          tax_amount: 0,
          grand_total: 150,
          order_type: action.order_type,
          order_status: action.order_status,
          payment_method: action.payment_method,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201, `Expected 201 when open: ${JSON.stringify(res.data)}`);
      const tableName = (action.order_status === 'Pending' || action.order_status === 'KitchenIn') ? 'transactions' : 'orders';
      const [ordRow] = await db.execute(`SELECT cash_shift_id FROM ${tableName} WHERE id = ?`, [res.data.order_id]);
      assert.strictEqual(ordRow[0].cash_shift_id, openShiftId);
    }

    // Completing legacy KitchenIn order from closedShiftId must reassign cash_shift_id -> openShiftId
    {
      const { req, res } = mockReqRes({
        params: { id: String(legacyDineInId) },
        body: { order_status: 'Completed', payment_method: nonCashMethod, terminal_id: primaryId },
      });
      await updateOrderStatus(req, res);
      assert.strictEqual(res.statusCode, 200);
      const [ordRow] = await db.execute('SELECT order_status, cash_shift_id FROM orders WHERE id = ?', [legacyDineInId]);
      assert.strictEqual(ordRow[0].order_status, 'Completed');
      assert.strictEqual(ordRow[0].cash_shift_id, openShiftId);
    }
    console.log('✓ Case 4 passed: Open shift allows all 4 actions and reassigns completed legacy orders to active shift.');

    console.log('\nALL ORDER CONTROLLER SHIFT VALIDATION TESTS PASSED!');
    return 0;
  } catch (err) {
    console.error('\nTEST FAILED:', err);
    return 1;
  } finally {
    await cleanupTestTenant().catch(() => {});
  }
}

runTests().then((code) => process.exit(code));
