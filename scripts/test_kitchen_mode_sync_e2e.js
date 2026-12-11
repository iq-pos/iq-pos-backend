const assert = require('assert');
const http = require('http');
const path = require('path');
const jwt = require('jsonwebtoken');
const { io: ioClient } = require(path.join(
  __dirname,
  '..',
  '..',
  'smart_ordering',
  'node_modules',
  'socket.io-client'
));

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const ensureSchema = require('../config/ensureSchema');
const socketLayer = require('../socket');
const orderController = require('../controllers/orderController');
const kitchenTicketController = require('../controllers/kitchenTicketController');
const { resetOrderTransactionsHelperCache } = require('../utils/orderTransactionsHelper');

const TEST_BIZ = 'K99';

function mockReqRes({ user = {}, query = {}, params = {}, body = {}, headers = {} } = {}) {
  const req = {
    businessId: TEST_BIZ,
    user: {
      id: 9901,
      business_id: TEST_BIZ,
      username: 'kds_tester',
      role: 'Admin',
      ...user,
    },
    query,
    params,
    body,
    headers,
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

async function cleanupTenant() {
  await db.execute('DELETE FROM kitchen_tickets WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE oki FROM order_kitchen_items oki JOIN transactions t ON t.id = oki.order_id WHERE t.business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE kpb FROM kitchen_print_batches kpb JOIN transactions t ON t.id = kpb.order_id WHERE t.business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE oi FROM order_items oi JOIN transactions t ON t.id = oi.order_id WHERE t.business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE oi FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM transactions WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM orders WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM tables WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM floors WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM terminals WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM settings WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM businesses WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
}

async function run() {
  let httpServer;
  let staffSocket;

  try {
    resetOrderTransactionsHelperCache();
    await ensureSchema.ensureTransactionsSchema();
    await ensureSchema.ensureKitchenDeltaSchema();
    await ensureSchema.ensureKitchenTicketsSchema();
    await ensureSchema.ensureProductSyncTrackingSchema();
    await ensureSchema.ensureModifierSetsSchema();
    await cleanupTenant();

    await db.execute(
      `INSERT INTO businesses (business_id, company_name, owner_name, email, status)
       VALUES (?, 'KDS Sync Cafe', 'Owner', 'kds_sync@example.com', 'Active')`,
      [TEST_BIZ]
    );
    await db.execute(
      `INSERT INTO settings (business_id, setting_key, setting_value)
       VALUES (?, 'tax_percentage', '5.0'), (?, 'round_off_enabled', 'false'), (?, 'qr_order_type', '0')
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [TEST_BIZ, TEST_BIZ, TEST_BIZ]
    );

    const [termPrimaryRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
       VALUES (?, 'Primary KDS', 'K9901', 'Primary', 'Active', 1)`,
      [TEST_BIZ]
    );
    const primaryTermId = termPrimaryRes.insertId;

    const [termSubRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
       VALUES (?, 'Waiter Sub', 'K9902', 'Sub', 'Active', 0)`,
      [TEST_BIZ]
    );
    const subTermId = termSubRes.insertId;

    const [shiftRes] = await db.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, opening_float, status
       ) VALUES ('SHIFT-K99-1', ?, ?, 'Primary KDS', 'Primary', 9901, 'kds_tester', 100.00, 'Open')`,
      [TEST_BIZ, primaryTermId]
    );
    const shiftId = shiftRes.insertId;

    const [floorRes] = await db.execute(
      `INSERT INTO floors (business_id, name) VALUES (?, 'K99 Main')`,
      [TEST_BIZ]
    );
    const floorId = floorRes.insertId;

    const [tableRes] = await db.execute(
      `INSERT INTO tables (business_id, floor_id, table_name, status) VALUES (?, ?, 'Table K1', 'Available')`,
      [TEST_BIZ, floorId]
    );
    const tableId = tableRes.insertId;

    // Spin up real HTTP + Socket.IO server and real socket.io-client to verify single-delivery!
    httpServer = http.createServer();
    socketLayer.init(httpServer);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;

    const token = jwt.sign(
      { id: 9901, business_id: TEST_BIZ, username: 'kds_tester', role: 'Admin' },
      process.env.JWT_SECRET || 'test_secret'
    );

    const receivedSocketEvents = [];
    staffSocket = ioClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      auth: {
        token,
        terminal: { id: primaryTermId, name: 'Primary KDS', type: 'Primary' },
      },
    });
    await new Promise((resolve, reject) => {
      staffSocket.on('connect', resolve);
      staffSocket.on('connect_error', reject);
    });

    for (const evtName of [
      'kitchen_ticket_created',
      'kitchen_ticket_updated',
      'kitchen_ticket_ready',
      'kitchen_ticket_closed',
    ]) {
      staffSocket.on(evtName, (payload) => {
        receivedSocketEvents.push({ event: evtName, payload });
      });
    }

    const waitTicks = () => new Promise((r) => setTimeout(r, 80));

    // 1. Sub Terminal creates a new Dine-In KitchenIn order
    const subCreate = mockReqRes({
      body: {
        business_id: TEST_BIZ,
        terminal_id: subTermId,
        shift_id: shiftId,
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        floor_id: floorId,
        floor_name: 'K99 Main',
        table_id: tableId,
        table_name: 'Table K1',
        items: [
          { product_name: 'Chicken Biryani', price: 200, quantity: 2 },
          { product_name: 'Paneer Tikka', price: 150, quantity: 1 },
        ],
      },
    });
    await orderController.createOrder(subCreate.req, subCreate.res);
    assert.strictEqual(subCreate.res.statusCode, 201);
    const orderId = subCreate.res.data.order_id;
    await waitTicks();

    // Verify SINGLE kitchen_ticket_created (NOT duplicated via 2 rooms and NOT duplicated as created+updated!)
    assert.strictEqual(receivedSocketEvents.length, 1, `Expected 1 socket event on create, got ${receivedSocketEvents.length}`);
    assert.strictEqual(receivedSocketEvents[0].event, 'kitchen_ticket_created');
    assert.strictEqual(receivedSocketEvents[0].payload.items.length, 2);
    assert.strictEqual(receivedSocketEvents[0].payload.void_items.length, 0);
    assert.ok(receivedSocketEvents[0].payload.grand_total > 0);
    assert.ok(receivedSocketEvents[0].payload.created_at);

    // 2. POS triggers Kitchen In again after removing Paneer Tikka, reducing Biryani 2->1, and adding Lassi x2 (WITHOUT printer batches!)
    receivedSocketEvents.length = 0;
    const posUpdate = mockReqRes({
      body: {
        business_id: TEST_BIZ,
        terminal_id: primaryTermId,
        shift_id: shiftId,
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        floor_id: floorId,
        floor_name: 'K99 Main',
        table_id: tableId,
        table_name: 'Table K1',
        items: [
          { product_name: 'Chicken Biryani', price: 200, quantity: 1 },
          { product_name: 'Mango Lassi', price: 80, quantity: 2 },
        ],
      },
    });
    await orderController.createOrder(posUpdate.req, posUpdate.res);
    assert.strictEqual(posUpdate.res.statusCode, 201);
    await waitTicks();

    assert.strictEqual(receivedSocketEvents.length, 1, `Expected 1 socket event on update, got ${receivedSocketEvents.length}`);
    assert.strictEqual(receivedSocketEvents[0].event, 'kitchen_ticket_updated');
    const updatedPayload = receivedSocketEvents[0].payload;
    assert.strictEqual(updatedPayload.items.length, 2);
    assert.strictEqual(updatedPayload.void_items.length, 2, 'Expected both Paneer Tikka (1) and Chicken Biryani (1) in void_items');
    const biryaniVoid = updatedPayload.void_items.find((v) => v.product_name === 'Chicken Biryani');
    const paneerVoid = updatedPayload.void_items.find((v) => v.product_name === 'Paneer Tikka');
    assert.strictEqual(biryaniVoid.quantity, 1);
    assert.strictEqual(paneerVoid.quantity, 1);

    // 3. Smart Ordering appends a dessert to the existing table order
    receivedSocketEvents.length = 0;
    const smartAppend = mockReqRes({
      user: undefined,
      body: {
        business_id: TEST_BIZ,
        items: [{ product_name: 'Gulab Jamun', price: 60, quantity: 2 }],
      },
      params: { tableId: String(tableId) },
    });
    smartAppend.req.user = null;
    await orderController.appendItemsToTableOrder(smartAppend.req, smartAppend.res);
    assert.strictEqual(smartAppend.res.statusCode, 200);
    await waitTicks();

    assert.strictEqual(receivedSocketEvents.length, 1);
    assert.strictEqual(receivedSocketEvents[0].event, 'kitchen_ticket_updated');
    assert.strictEqual(receivedSocketEvents[0].payload.items.length, 3);
    assert.strictEqual(receivedSocketEvents[0].payload.void_items.length, 2, 'Previously voided items preserved after Smart Ordering append');

    // 4. Verify GET /api/kitchen-tickets matches socket state with zero double-counting even if a printed batch exists
    await db.execute(
      `INSERT INTO kitchen_print_batches (order_id, terminal_id, status, payload, settled_at)
       VALUES (?, ?, 'Printed', ?, NOW())`,
      [orderId, primaryTermId, JSON.stringify({ new_items: [], void_items: updatedPayload.void_items })]
    );

    const getReq = mockReqRes({ query: { business_id: TEST_BIZ } });
    await kitchenTicketController.getKitchenTickets(getReq.req, getReq.res);
    assert.strictEqual(getReq.res.statusCode, 200);
    assert.strictEqual(getReq.res.data.tickets.length, 1);
    const fetchedTicket = getReq.res.data.tickets[0];
    assert.strictEqual(fetchedTicket.items.length, 3);
    assert.strictEqual(fetchedTicket.void_items.length, 2);
    assert.strictEqual(fetchedTicket.void_items.find((v) => v.product_name === 'Paneer Tikka').quantity, 1);

    // 5. Cancelling the order closes the kitchen ticket and emits kitchen_ticket_closed once
    receivedSocketEvents.length = 0;
    const cancelRes = mockReqRes({
      params: { id: String(orderId) },
      body: { order_status: 'Cancelled', terminal_id: primaryTermId, business_id: TEST_BIZ },
    });
    await orderController.updateOrderStatus(cancelRes.req, cancelRes.res);
    assert.strictEqual(cancelRes.res.statusCode, 200);
    await waitTicks();

    assert.strictEqual(receivedSocketEvents.length, 1);
    assert.strictEqual(receivedSocketEvents[0].event, 'kitchen_ticket_closed');

    const getAfterCancel = mockReqRes({ query: { business_id: TEST_BIZ } });
    await kitchenTicketController.getKitchenTickets(getAfterCancel.req, getAfterCancel.res);
    assert.strictEqual(getAfterCancel.res.data.tickets.length, 0);

    console.log('✅ ALL Kitchen Mode Socket.IO & void_items E2E checks passed!');
  } finally {
    if (staffSocket) staffSocket.close();
    if (httpServer) await new Promise((r) => httpServer.close(r));
    await cleanupTenant();
    await db.end();
  }
}

run().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
