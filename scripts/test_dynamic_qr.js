const assert = require('assert');
const db = require('../config/db');
const tableController = require('../controllers/tableController');
const smartOrderController = require('../controllers/smartOrderController');
const orderController = require('../controllers/orderController');
const { ensureDynamicQrTable } = require('../services/dynamicQrService');

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
}

async function runTests() {
  console.log('--- Testing Dynamic QR Implementation (Dine-In) ---');
  await ensureDynamicQrTable();

  // Locate an existing active business that has a floor
  const [floorRows] = await db.execute(
    'SELECT f.id AS floor_id, f.business_id FROM floors f ORDER BY f.id DESC'
  );
  let businessId = '';
  let floorId = null;
  for (const fr of floorRows) {
    const [b] = await db.execute(
      "SELECT business_id FROM businesses WHERE business_id = ? AND status = 'Active' LIMIT 1",
      [fr.business_id]
    );
    if (b.length > 0) {
      businessId = String(fr.business_id).trim();
      floorId = fr.floor_id;
      break;
    }
  }
  assert(floorId != null && businessId, 'Need an active business with at least one floor in DB');

  let testTableId = null;
  const createdOrderIds = [];
  const createdTokens = [];

  try {
    // Create an isolated test table
    const addRes = mockRes();
    await tableController.addTable(
      {
        businessId,
        body: {
          floor_id: floorId,
          table_name: `DynQR Test ${Date.now()}`,
          status: 'Available',
          pax: 4,
        },
        query: { business_id: businessId },
        headers: { 'x-business-id': businessId },
      },
      addRes
    );
    assert.strictEqual(addRes.statusCode, 201, `addTable failed: ${JSON.stringify(addRes.body)}`);
    testTableId = addRes.body.table.id;

    // 1. Static QR remains unchanged (no token)
    const staticRes = mockRes();
    await tableController.getTableQR(
      {
        businessId,
        params: { id: String(testTableId) },
        query: { business_id: businessId },
        headers: { 'x-business-id': businessId },
      },
      staticRes
    );
    assert.strictEqual(staticRes.statusCode, 200);
    assert.strictEqual(staticRes.body.success, true);
    assert(!staticRes.body.qr_url.includes('token='), 'Static QR URL must NOT contain a token');
    assert(!staticRes.body.token, 'Static QR payload must NOT emit a token');
    console.log('✅ 1. Static QR generation remains untouched');

    // 2. Dynamic QR generates unique tokens associated with business_id & table_id
    const dynRes1 = mockRes();
    await tableController.createDynamicTableQR(
      {
        businessId,
        params: { id: String(testTableId) },
        body: { business_id: businessId },
        query: { business_id: businessId },
        headers: { 'x-business-id': businessId },
      },
      dynRes1
    );
    assert.strictEqual(dynRes1.statusCode, 201);
    assert.strictEqual(dynRes1.body.success, true);
    assert.strictEqual(dynRes1.body.is_dynamic, true);
    assert(dynRes1.body.token && dynRes1.body.token.length >= 16);
    assert(dynRes1.body.qr_url.includes(`tableId=${testTableId}`));
    assert(dynRes1.body.qr_url.includes(`business_id=${encodeURIComponent(businessId)}`));
    assert(dynRes1.body.qr_url.includes(`token=${encodeURIComponent(dynRes1.body.token)}`));
    createdTokens.push(dynRes1.body.token);

    const dynRes2 = mockRes();
    await tableController.createDynamicTableQR(
      {
        businessId,
        params: { id: String(testTableId) },
        body: { business_id: businessId },
        query: { business_id: businessId },
        headers: { 'x-business-id': businessId },
      },
      dynRes2
    );
    assert.strictEqual(dynRes2.statusCode, 201);
    assert.notStrictEqual(dynRes1.body.token, dynRes2.body.token, 'Every Print QR click must generate a unique token');
    createdTokens.push(dynRes2.body.token);
    console.log('✅ 2. Dynamic QR generates unique tokens per print');

    // 3. Validate Dynamic QR via backend API
    const valOk = mockRes();
    await smartOrderController.validateSmartOrderQr(
      {
        businessId,
        query: {
          business_id: businessId,
          tableId: String(testTableId),
          token: dynRes1.body.token,
        },
        headers: { 'x-business-id': businessId },
      },
      valOk
    );
    assert.strictEqual(valOk.statusCode, 200);
    assert.strictEqual(valOk.body.valid, true);
    assert.strictEqual(valOk.body.table_id, testTableId);

    // Mismatched table must be rejected
    const valWrongTable = mockRes();
    await smartOrderController.validateSmartOrderQr(
      {
        businessId,
        query: {
          business_id: businessId,
          tableId: String(testTableId + 9999),
          token: dynRes1.body.token,
        },
        headers: { 'x-business-id': businessId },
      },
      valWrongTable
    );
    assert.strictEqual(valWrongTable.statusCode, 403);
    assert.strictEqual(valWrongTable.body.valid, false);
    console.log('✅ 3. Backend validation allows valid token & rejects mismatched table');

    // 4. Customer places Dine-In order with valid Dynamic QR token
    const placeRes = mockRes();
    await orderController.appendItemsToTableOrder(
      {
        businessId,
        params: { tableId: String(testTableId) },
        query: { business_id: businessId },
        headers: { 'x-business-id': businessId },
        body: {
          business_id: businessId,
          qr_token: dynRes1.body.token,
          payment_method: 'Cash',
          items: [
            { product_name: 'Dynamic QR Burger', quantity: 2, price: 150 },
          ],
        },
      },
      placeRes
    );
    assert.strictEqual(placeRes.statusCode, 201, `place order failed: ${JSON.stringify(placeRes.body)}`);
    const orderId1 = placeRes.body.order_id;
    createdOrderIds.push(orderId1);

    // Re-scanning token while order is still KitchenIn remains valid & can append items
    const appendRes = mockRes();
    await orderController.appendItemsToTableOrder(
      {
        businessId,
        params: { tableId: String(testTableId) },
        query: { business_id: businessId },
        headers: { 'x-business-id': businessId },
        body: {
          business_id: businessId,
          qr_token: dynRes1.body.token,
          payment_method: 'Cash',
          items: [
            { product_name: 'Dynamic QR Fries', quantity: 1, price: 80 },
          ],
        },
      },
      appendRes
    );
    assert.strictEqual(appendRes.statusCode, 200, `append order failed: ${JSON.stringify(appendRes.body)}`);
    console.log('✅ 4. Ordering & appending works with active Dynamic QR token');

    // 5. Complete associated order -> token expires!
    const completeRes = mockRes();
    await orderController.updateOrderStatus(
      {
        businessId,
        params: { id: String(orderId1) },
        query: { business_id: businessId },
        headers: { 'x-business-id': businessId },
        body: {
          business_id: businessId,
          order_status: 'Completed',
          payment_method: 'Cash',
        },
      },
      completeRes
    );
    assert.strictEqual(completeRes.statusCode, 200, `complete order failed: ${JSON.stringify(completeRes.body)}`);

    // Scan expired QR -> displays exact expiration message
    const valExpired = mockRes();
    await smartOrderController.validateSmartOrderQr(
      {
        businessId,
        query: {
          business_id: businessId,
          tableId: String(testTableId),
          token: dynRes1.body.token,
        },
        headers: { 'x-business-id': businessId },
      },
      valExpired
    );
    assert.strictEqual(valExpired.statusCode, 403);
    assert.strictEqual(valExpired.body.valid, false);
    assert.strictEqual(valExpired.body.expired, true);
    assert.strictEqual(
      valExpired.body.message,
      'QR Code Expired. Please Scan a New QR Code.'
    );

    // Placing order with expired token must be blocked
    const blockedOrderRes = mockRes();
    await orderController.appendItemsToTableOrder(
      {
        businessId,
        params: { tableId: String(testTableId) },
        query: { business_id: businessId },
        headers: { 'x-business-id': businessId },
        body: {
          business_id: businessId,
          qr_token: dynRes1.body.token,
          payment_method: 'Cash',
          items: [{ product_name: 'Blocked Dish', quantity: 1, price: 100 }],
        },
      },
      blockedOrderRes
    );
    assert.strictEqual(blockedOrderRes.statusCode, 403);
    assert.strictEqual(blockedOrderRes.body.success, false);
    assert.strictEqual(blockedOrderRes.body.expired, true);
    assert.strictEqual(
      blockedOrderRes.body.message,
      'QR Code Expired. Please Scan a New QR Code.'
    );
    console.log('✅ 5. Completing order expires Dynamic QR & blocks reuse with exact message');

    // 6. Static QR ordering (no token) STILL works even after dynamic tokens expired!
    const staticOrderRes = mockRes();
    await orderController.appendItemsToTableOrder(
      {
        businessId,
        params: { tableId: String(testTableId) },
        query: { business_id: businessId },
        headers: { 'x-business-id': businessId },
        body: {
          business_id: businessId,
          payment_method: 'Cash',
          items: [{ product_name: 'Static QR Dish', quantity: 1, price: 90 }],
        },
      },
      staticOrderRes
    );
    assert.strictEqual(staticOrderRes.statusCode, 201, `Static QR order failed: ${JSON.stringify(staticOrderRes.body)}`);
    createdOrderIds.push(staticOrderRes.body.order_id);

    // 7. New Dynamic QR printed on active order binds & works while old expired token stays expired
    const dynRes3 = mockRes();
    await tableController.createDynamicTableQR(
      {
        businessId,
        params: { id: String(testTableId) },
        body: { business_id: businessId, order_id: staticOrderRes.body.order_id },
        query: { business_id: businessId },
        headers: { 'x-business-id': businessId },
      },
      dynRes3
    );
    assert.strictEqual(dynRes3.statusCode, 201);
    assert.strictEqual(dynRes3.body.order_id, staticOrderRes.body.order_id);
    createdTokens.push(dynRes3.body.token);

    const valNew = mockRes();
    await smartOrderController.validateSmartOrderQr(
      {
        businessId,
        query: {
          business_id: businessId,
          tableId: String(testTableId),
          token: dynRes3.body.token,
        },
        headers: { 'x-business-id': businessId },
      },
      valNew
    );
    assert.strictEqual(valNew.statusCode, 200);
    assert.strictEqual(valNew.body.valid, true);
    console.log('✅ 6. Static QR unchanged & newly generated Dynamic QR works cleanly');

    console.log('ALL BACKEND DYNAMIC QR TESTS PASSED!');
  } finally {
    // Cleanup test orders, tokens, and test table
    for (const oid of createdOrderIds) {
      try {
        await db.execute('DELETE FROM order_payments WHERE order_id = ?', [oid]);
        await db.execute('DELETE FROM order_kitchen_items WHERE order_id = ?', [oid]);
        await db.execute('DELETE FROM kitchen_print_batches WHERE order_id = ?', [oid]);
        await db.execute('DELETE FROM kitchen_tickets WHERE order_id = ?', [oid]);
        await db.execute('DELETE FROM order_items WHERE order_id = ?', [oid]);
        await db.execute('DELETE FROM orders WHERE id = ?', [oid]);
      } catch (_) {}
    }
    for (const tk of createdTokens) {
      try {
        await db.execute('DELETE FROM dynamic_qr_tokens WHERE token = ?', [tk]);
      } catch (_) {}
    }
    if (testTableId) {
      try {
        await db.execute('DELETE FROM tables WHERE id = ?', [testTableId]);
      } catch (_) {}
    }
    await db.end();
  }
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
