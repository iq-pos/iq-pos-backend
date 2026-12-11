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
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'isolation_test_jwt_secret';
}

const db = require('../config/db');
const ensureSchema = require('../config/ensureSchema');
const socketLayer = require('../socket');
const orderController = require('../controllers/orderController');
const kitchenTicketController = require('../controllers/kitchenTicketController');
const tableController = require('../controllers/tableController');
const terminalController = require('../controllers/terminalController');
const modifierController = require('../controllers/modifierController');
const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
const { resetOrderTransactionsHelperCache } = require('../utils/orderTransactionsHelper');

const BIZ_A = 'T91';
const BIZ_B = 'T92';
const USER_ID_A = 99101;
const USER_ID_B = 99102;

function mockReqRes({
  businessId = null,
  user = null,
  query = {},
  params = {},
  body = {},
  headers = {},
} = {}) {
  const req = {
    businessId: businessId || undefined,
    user: user || undefined,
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

function makeStaffReqRes(bizId, userId, username, opts = {}) {
  return mockReqRes({
    businessId: bizId,
    user: {
      id: userId,
      business_id: bizId,
      username,
      role: 'Admin',
    },
    ...opts,
  });
}

async function cleanupTenants() {
  for (const biz of [BIZ_A, BIZ_B, 'ISO']) {
    await db.execute('DELETE FROM modifiers WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM kitchen_tickets WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE oki FROM order_kitchen_items oki JOIN transactions t ON t.id = oki.order_id WHERE t.business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE kpb FROM kitchen_print_batches kpb JOIN transactions t ON t.id = kpb.order_id WHERE t.business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE oi FROM order_items oi JOIN transactions t ON t.id = oi.order_id WHERE t.business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE oi FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM transactions WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM orders WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM tables WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM floors WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM terminals WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM settings WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM users WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM businesses WHERE business_id = ?', [biz]).catch(() => {});
  }
}

function attachCollector(socket) {
  const events = [];
  const evtNames = [
    'order.created',
    'order.updated',
    'order.completed',
    'order.refunded',
    'order:deleted',
    'order:changed',
    'kitchen_ticket_created',
    'kitchen_ticket_updated',
    'kitchen_ticket_ready',
    'kitchen_ticket_closed',
    'table.updated',
    'table_order.updated',
    'table_order.completed',
    'terminal.updated',
    'cash_float:opened',
    'cash_float:transaction',
    'cash_float:closed',
    'product.created',
    'product.updated',
    'product.deleted',
    'products.bulk_imported',
    'stock.updated',
    'modifier.created',
    'modifier.updated',
    'modifier.deleted',
    'modifier_set.created',
    'modifier_set.updated',
    'modifier_set.deleted',
  ];
  for (const name of evtNames) {
    socket.on(name, (payload) => {
      events.push({ event: name, payload });
    });
  }
  return events;
}

async function connectSocket(url, options) {
  const socket = ioClient(url, {
    transports: ['websocket'],
    reconnection: false,
    ...options,
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Socket connect timeout')), 4000);
    socket.on('connect', () => {
      clearTimeout(t);
      resolve();
    });
    socket.on('connect_error', (err) => {
      clearTimeout(t);
      reject(err);
    });
  });
  return socket;
}

async function expectConnectRejected(url, options) {
  const socket = ioClient(url, {
    transports: ['websocket'],
    reconnection: false,
    ...options,
  });
  return await new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      socket.close();
      reject(new Error('Expected rejection timed out'));
    }, 4000);
    socket.on('connect', () => {
      clearTimeout(t);
      socket.close();
      reject(new Error('Expected connection rejection but client connected!'));
    });
    socket.on('connect_error', (err) => {
      clearTimeout(t);
      socket.close();
      resolve(err.message);
    });
  });
}

async function run() {
  let httpServer;
  const openSockets = [];
  const track = (s) => {
    openSockets.push(s);
    return s;
  };
  const waitTicks = (ms = 90) => new Promise((r) => setTimeout(r, ms));

  try {
    resetOrderTransactionsHelperCache();
    await ensureSchema.ensureTransactionsSchema();
    await ensureSchema.ensureKitchenDeltaSchema();
    await ensureSchema.ensureKitchenTicketsSchema();
    await ensureSchema.ensureProductSyncTrackingSchema();
    await ensureSchema.ensureModifierSetsSchema();
    await cleanupTenants();

    // Seed businesses
    await db.execute(
      `INSERT INTO businesses (business_id, company_name, owner_name, email, status)
       VALUES (?, 'Isolation Bistro A', 'Owner A', 'iso_a@example.com', 'Active'),
              (?, 'Isolation Kitchen B', 'Owner B', 'iso_b@example.com', 'Active')`,
      [BIZ_A, BIZ_B]
    );

    // Seed users
    await db.execute(
      `INSERT INTO users (id, business_id, company_name, username, email, password, role)
       VALUES (?, ?, 'Isolation Bistro A', 'staff_a', 'staff_a@example.com', 'hash', 'Admin'),
              (?, ?, 'Isolation Kitchen B', 'staff_b', 'staff_b@example.com', 'hash', 'Admin')`,
      [USER_ID_A, BIZ_A, USER_ID_B, BIZ_B]
    );

    // Seed settings: Delivery Module ON for BIZ_A only initially (tests no cross-tenant leak!)
    await db.execute(
      `INSERT INTO settings (business_id, setting_key, setting_value)
       VALUES (?, 'enable_delivery_module', 'true'),
              (?, 'enable_delivery_module', 'false'),
              (?, 'tax_percentage', '5.0'),
              (?, 'tax_percentage', '5.0'),
              (?, 'round_off_enabled', 'false'),
              (?, 'round_off_enabled', 'false'),
              (?, 'qr_order_type', '0'),
              (?, 'qr_order_type', '0')`,
      [BIZ_A, BIZ_B, BIZ_A, BIZ_B, BIZ_A, BIZ_B, BIZ_A, BIZ_B]
    );

    // Seed locations for BIZ_A & BIZ_B before connecting terminals
    const defLocA = (await getDefaultLocationForBusiness(BIZ_A, db)).id;
    const defLocB = (await getDefaultLocationForBusiness(BIZ_B, db)).id;

    // Seed terminals (Primary, Sub, KDS, ODS for each business)
    const insertTerminal = async (biz, name, code, type, printReceipt = 1) => {
      const [res] = await db.execute(
        `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
         VALUES (?, ?, ?, ?, 'Active', ?)`,
        [biz, name, code, type, printReceipt]
      );
      return res.insertId;
    };

    const termA = {
      primary: await insertTerminal(BIZ_A, 'A-Primary', 'ISOA1', 'Primary', 1),
      sub: await insertTerminal(BIZ_A, 'A-Sub', 'ISOA2', 'Sub', 0),
      kds: await insertTerminal(BIZ_A, 'A-KDS', 'ISOA3', 'Sub', 0),
      ods: await insertTerminal(BIZ_A, 'A-ODS', 'ISOA4', 'Sub', 0),
    };
    const termB = {
      primary: await insertTerminal(BIZ_B, 'B-Primary', 'ISOB1', 'Primary', 1),
      sub: await insertTerminal(BIZ_B, 'B-Sub', 'ISOB2', 'Sub', 0),
      kds: await insertTerminal(BIZ_B, 'B-KDS', 'ISOB3', 'Sub', 0),
      ods: await insertTerminal(BIZ_B, 'B-ODS', 'ISOB4', 'Sub', 0),
    };

    // Open cash shifts
    const [shiftARes] = await db.execute(
      `INSERT INTO cash_shifts (shift_number, business_id, terminal_id, terminal_name, terminal_type, opened_by_user_id, opened_by_username, opening_float, status)
       VALUES ('SHIFT-ISO-A', ?, ?, 'A-Primary', 'Primary', ?, 'staff_a', 100.00, 'Open')`,
      [BIZ_A, termA.primary, USER_ID_A]
    );
    const shiftA = shiftARes.insertId;

    const [shiftBRes] = await db.execute(
      `INSERT INTO cash_shifts (shift_number, business_id, terminal_id, terminal_name, terminal_type, opened_by_user_id, opened_by_username, opening_float, status)
       VALUES ('SHIFT-ISO-B', ?, ?, 'B-Primary', 'Primary', ?, 'staff_b', 100.00, 'Open')`,
      [BIZ_B, termB.primary, USER_ID_B]
    );
    const shiftB = shiftBRes.insertId;

    // Seed floors & tables
    const [floorARes] = await db.execute(`INSERT INTO floors (business_id, name) VALUES (?, 'Floor A')`, [BIZ_A]);
    const floorA = floorARes.insertId;
    const [tableARes] = await db.execute(`INSERT INTO tables (business_id, floor_id, table_name, status) VALUES (?, ?, 'Table A1', 'Available')`, [BIZ_A, floorA]);
    const tableA = tableARes.insertId;

    const [floorBRes] = await db.execute(`INSERT INTO floors (business_id, name) VALUES (?, 'Floor B')`, [BIZ_B]);
    const floorB = floorBRes.insertId;
    const [tableBRes] = await db.execute(`INSERT INTO tables (business_id, floor_id, table_name, status) VALUES (?, ?, 'Table B1', 'Available')`, [BIZ_B, floorB]);
    const tableB = tableBRes.insertId;

    // Boot Socket.IO
    httpServer = http.createServer();
    const io = socketLayer.init(httpServer);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;
    const url = `http://127.0.0.1:${port}`;

    const secret = process.env.JWT_SECRET;
    const tokenA = jwt.sign({ id: USER_ID_A, business_id: BIZ_A, username: 'staff_a', role: 'Admin' }, secret);
    const tokenB = jwt.sign({ id: USER_ID_B, business_id: BIZ_B, username: 'staff_b', role: 'Admin' }, secret);

    // 1. Handshake Auth Security Checks
    const noBizToken = jwt.sign({ id: USER_ID_A, username: 'staff_a', role: 'Admin' }, secret);
    await expectConnectRejected(url, { auth: { token: noBizToken } });
    await expectConnectRejected(url, { auth: { token: tokenA, business_id: BIZ_B } });
    await expectConnectRejected(url, { auth: { token: tokenA, terminal: { id: termB.primary, name: 'Spoofed', type: 'Primary' } } });
    const forgedUserBizToken = jwt.sign({ id: USER_ID_A, business_id: BIZ_B, username: 'staff_a', role: 'Admin' }, secret);
    await expectConnectRejected(url, { auth: { token: forgedUserBizToken } });

    // Table handshake rejection BEFORE Delivery module enabled for BIZ_B (proves BIZ_A's true does NOT leak to BIZ_B)
    await expectConnectRejected(url, { auth: { client_type: 'table', table_id: tableB, business_id: BIZ_B } });
    // Table handshake rejection when tableA claimed under BIZ_B
    await expectConnectRejected(url, { auth: { client_type: 'table', table_id: tableA, business_id: BIZ_B } });
    console.log('✓ Handshake rejection tests (missing/spoofed business, cross-business terminal, table ownership, disabled module) passed');

    // 2. Connect Multi-Terminal Sockets for Business A & Business B + Smart Ordering Table A
    const aPrimary = track(await connectSocket(url, { auth: { token: tokenA, business_id: BIZ_A, terminal: { id: termA.primary, name: 'A-Primary', type: 'Primary' } } }));
    const aSub = track(await connectSocket(url, { auth: { token: tokenA, business_id: BIZ_A, terminal: { id: termA.sub, name: 'A-Sub', type: 'Sub' } } }));
    const aKds = track(await connectSocket(url, { auth: { token: tokenA, business_id: BIZ_A, terminal: { id: termA.kds, name: 'A-KDS', type: 'KDS' } } }));
    const aOds = track(await connectSocket(url, { auth: { token: tokenA, business_id: BIZ_A, terminal: { id: termA.ods, name: 'A-ODS', type: 'ODS' } } }));

    const bPrimary = track(await connectSocket(url, { auth: { token: tokenB, business_id: BIZ_B, terminal: { id: termB.primary, name: 'B-Primary', type: 'Primary' } } }));
    const bSub = track(await connectSocket(url, { auth: { token: tokenB, business_id: BIZ_B, terminal: { id: termB.sub, name: 'B-Sub', type: 'Sub' } } }));
    const bKds = track(await connectSocket(url, { auth: { token: tokenB, business_id: BIZ_B, terminal: { id: termB.kds, name: 'B-KDS', type: 'KDS' } } }));
    const bOds = track(await connectSocket(url, { auth: { token: tokenB, business_id: BIZ_B, terminal: { id: termB.ods, name: 'B-ODS', type: 'ODS' } } }));

    // Enable Delivery module for BIZ_B too and connect both customer table sockets
    await db.execute(`UPDATE settings SET setting_value = 'true' WHERE business_id = ? AND setting_key = 'enable_delivery_module'`, [BIZ_B]);
    const custA = track(await connectSocket(url, { auth: { client_type: 'table', table_id: tableA, business_id: BIZ_A } }));
    const custB = track(await connectSocket(url, { auth: { client_type: 'table', table_id: tableB, business_id: BIZ_B } }));

    // Verify no staff:all room exists and rooms are strictly isolated
    assert.strictEqual(io.sockets.adapter.rooms.has('staff:all'), false, 'staff:all room must never exist');
    assert.strictEqual(socketLayer.connectedTerminals(BIZ_A).length, 4);
    assert.strictEqual(socketLayer.connectedTerminals(BIZ_B).length, 4);

    // terminal.register cross-business rejection check
    let terminalErrReceived = false;
    aSub.once('terminal.error', () => { terminalErrReceived = true; });
    aSub.emit('terminal.register', { id: termB.sub, name: 'Hijack B', type: 'Sub', business_id: BIZ_B });
    await waitTicks(60);
    assert.strictEqual(terminalErrReceived, true, 'Cross-business terminal.register must emit terminal.error');

    const evA = [aPrimary, aSub, aKds, aOds].map(attachCollector);
    const evB = [bPrimary, bSub, bKds, bOds].map(attachCollector);
    const evCustA = attachCollector(custA);
    const evCustB = attachCollector(custB);
    const clearAll = () => {
      evA.forEach((arr) => { arr.length = 0; });
      evB.forEach((arr) => { arr.length = 0; });
      evCustA.length = 0;
      evCustB.length = 0;
    };

    // 3. Business A creates Order -> ONLY Business A receives it
    clearAll();
    const createA = makeStaffReqRes(BIZ_A, USER_ID_A, 'staff_a', {
      body: {
        business_id: BIZ_A,
        terminal_id: termA.sub,
        shift_id: shiftA,
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        floor_id: floorA,
        floor_name: 'Floor A',
        table_id: tableA,
        table_name: 'Table A1',
        items: [{ product_name: 'A Burger', price: 120, quantity: 1 }],
      },
    });
    await orderController.createOrder(createA.req, createA.res);
    assert.strictEqual(createA.res.statusCode, 201);
    const orderIdA = createA.res.data.order_id;
    await waitTicks();

    for (const [idx, arr] of evA.entries()) {
      const names = arr.map((e) => e.event);
      assert(names.includes('order.created'), `A terminal ${idx} missing order.created`);
      assert(names.includes('kitchen_ticket_created'), `A terminal ${idx} missing kitchen_ticket_created`);
      assert(names.includes('table.updated'), `A terminal ${idx} missing table.updated`);
      for (const e of arr) {
        assert.strictEqual(String(e.payload.business_id), BIZ_A, `Expected BIZ_A payload on ${e.event}`);
      }
    }
    for (const [idx, arr] of evB.entries()) {
      assert.strictEqual(arr.length, 0, `B terminal ${idx} received A events: ${JSON.stringify(arr)}`);
    }
    assert.strictEqual(evCustB.length, 0, 'Customer B must never receive A order events');
    console.log('✓ Business A order & kitchen ticket creation isolated from Business B');

    // 4. Business B creates Order -> ONLY Business B receives it
    clearAll();
    const createB = makeStaffReqRes(BIZ_B, USER_ID_B, 'staff_b', {
      body: {
        business_id: BIZ_B,
        terminal_id: termB.primary,
        shift_id: shiftB,
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        floor_id: floorB,
        floor_name: 'Floor B',
        table_id: tableB,
        table_name: 'Table B1',
        items: [{ product_name: 'B Pasta', price: 220, quantity: 1 }],
      },
    });
    await orderController.createOrder(createB.req, createB.res);
    assert.strictEqual(createB.res.statusCode, 201);
    await waitTicks();

    for (const [idx, arr] of evB.entries()) {
      assert(arr.some((e) => e.event === 'order.created'), `B terminal ${idx} missing order.created`);
      assert(arr.some((e) => e.event === 'kitchen_ticket_created'), `B terminal ${idx} missing kitchen_ticket_created`);
      for (const e of arr) {
        assert.strictEqual(String(e.payload.business_id), BIZ_B);
      }
    }
    for (const [idx, arr] of evA.entries()) {
      assert.strictEqual(arr.length, 0, `A terminal ${idx} leaked B events!`);
    }
    assert.strictEqual(evCustA.length, 0, 'Customer A must never receive B order events');
    console.log('✓ Business B order & kitchen ticket creation isolated from Business A');

    // 5. Kitchen ticket ready & close on A -> isolated to A staff and Customer A
    clearAll();
    const [ktRowsA] = await db.execute('SELECT id FROM kitchen_tickets WHERE order_id = ? AND business_id = ?', [orderIdA, BIZ_A]);
    const ticketIdA = ktRowsA[0].id;
    const readyReq = makeStaffReqRes(BIZ_A, USER_ID_A, 'staff_a', { params: { id: String(ticketIdA) } });
    await kitchenTicketController.markTicketReady(readyReq.req, readyReq.res);
    assert.strictEqual(readyReq.res.statusCode, 200);
    await waitTicks();

    for (const arr of evA) {
      assert(arr.some((e) => e.event === 'kitchen_ticket_ready' && e.payload.business_id === BIZ_A));
    }
    for (const arr of evB) assert.strictEqual(arr.length, 0);
    assert(evCustA.some((e) => e.event === 'kitchen_ticket_ready' && e.payload.business_id === BIZ_A));
    assert.strictEqual(evCustB.length, 0);

    clearAll();
    const closeReq = makeStaffReqRes(BIZ_A, USER_ID_A, 'staff_a', { params: { id: String(ticketIdA) } });
    await kitchenTicketController.closeTicket(closeReq.req, closeReq.res);
    assert.strictEqual(closeReq.res.statusCode, 200);
    await waitTicks();
    for (const arr of evA) assert(arr.some((e) => e.event === 'kitchen_ticket_closed' && e.payload.business_id === BIZ_A));
    for (const arr of evB) assert.strictEqual(arr.length, 0);
    assert(evCustA.some((e) => e.event === 'kitchen_ticket_closed' && e.payload.business_id === BIZ_A));
    assert.strictEqual(evCustB.length, 0);
    console.log('✓ Kitchen ticket ready/closed isolated across staff and Smart Ordering table rooms');

    // 6. Complete Business A order -> check table.updated & table_order.completed isolated
    clearAll();
    const completeReq = makeStaffReqRes(BIZ_A, USER_ID_A, 'staff_a', {
      params: { id: String(orderIdA) },
      body: { order_status: 'Completed', payment_method: 'Cash', business_id: BIZ_A },
    });
    await orderController.updateOrderStatus(completeReq.req, completeReq.res);
    assert.strictEqual(completeReq.res.statusCode, 200);
    await waitTicks();

    assert(evA[0].some((e) => e.event === 'order.updated' && e.payload.business_id === BIZ_A));
    assert(evA[0].some((e) => e.event === 'order.completed' && e.payload.business_id === BIZ_A));
    assert(evA[0].some((e) => e.event === 'table.updated' && e.payload.business_id === BIZ_A));
    for (const arr of evB) assert.strictEqual(arr.length, 0);
    assert(evCustA.some((e) => e.event === 'table_order.completed' && e.payload.business_id === BIZ_A));
    assert.strictEqual(evCustB.length, 0);

    // 7. Anonymous Smart Ordering QR Order on fresh tableB2 WITHOUT business_id -> resolves BIZ_B from DB
    const [tableB2Res] = await db.execute(
      `INSERT INTO tables (business_id, floor_id, table_name, status) VALUES (?, ?, 'Table B2', 'Available')`,
      [BIZ_B, floorB]
    );
    const tableB2 = tableB2Res.insertId;
    clearAll();
    const anonSmartReq = mockReqRes({
      body: {
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        order_source: 'Smart Ordering',
        table_id: tableB2,
        items: [{ product_name: 'QR Noodles', price: 180, quantity: 1 }],
      },
    });
    await orderController.createOrder(anonSmartReq.req, anonSmartReq.res);
    assert.strictEqual(anonSmartReq.res.statusCode, 201);
    assert.strictEqual(anonSmartReq.res.data.business_id, BIZ_B);
    await waitTicks();

    assert(evB[0].some((e) => e.event === 'order.created' && e.payload.business_id === BIZ_B));
    for (const arr of evA) assert.strictEqual(arr.length, 0, 'Anonymous Smart Ordering B leaked to A!');

    // Also test anonymous Smart Ordering append to existing table order on tableB (no business_id in req)
    clearAll();
    const anonAppendReq = mockReqRes({
      params: { tableId: String(tableB) },
      body: {
        items: [{ product_name: 'QR Tea', price: 40, quantity: 1 }],
      },
    });
    await orderController.appendItemsToTableOrder(anonAppendReq.req, anonAppendReq.res);
    assert.strictEqual(anonAppendReq.res.statusCode, 200);
    await waitTicks();

    assert(evB[0].some((e) => e.event === 'order.updated' && e.payload.business_id === BIZ_B));
    assert(evCustB.some((e) => e.event === 'table_order.updated' && e.payload.business_id === BIZ_B));
    for (const arr of evA) assert.strictEqual(arr.length, 0, 'Anonymous append on B leaked to A!');
    assert.strictEqual(evCustA.length, 0, 'Customer A must never receive Customer B table_order.updated!');
    console.log('✓ Anonymous Smart Ordering DB business resolution & table_order isolation passed');

    // 8. Modifier, Table, Terminal, Product, Stock, Cash Float events + missing business_id guard
    clearAll();
    const modReq = makeStaffReqRes(BIZ_A, USER_ID_A, 'staff_a', {
      body: { name: 'Extra Cheese ISO', price: 25, status: 'Active' },
    });
    await modifierController.createModifier(modReq.req, modReq.res);
    assert.strictEqual(modReq.res.statusCode, 201);

    const tblReq = makeStaffReqRes(BIZ_A, USER_ID_A, 'staff_a', {
      params: { id: String(tableA) },
      body: { status: 'Reserved' },
    });
    await tableController.updateTableStatus(tblReq.req, tblReq.res);
    assert.strictEqual(tblReq.res.statusCode, 200);

    const termReq = makeStaffReqRes(BIZ_A, USER_ID_A, 'staff_a', {
      params: { id: String(termA.primary) },
      body: { print_receipt: false, business_id: BIZ_A },
    });
    await terminalController.updateTerminalPrintReceipt(termReq.req, termReq.res);
    assert.strictEqual(termReq.res.statusCode, 200);

    socketLayer.emitToBusiness(BIZ_A, 'product.created', { id: 777, name: 'Test Product A', location_id: defLocA });
    socketLayer.emitToBusiness(BIZ_A, 'stock.updated', { location_id: defLocA, updates: [{ product_id: 777, stock: 5 }] });
    socketLayer.emitToBusiness(BIZ_A, 'cash_float:opened', { location_id: defLocA, shift_id: shiftA, opening_float: 100 });

    // Missing or mismatched emits MUST fail closed and deliver ZERO events
    assert.strictEqual(socketLayer.emitToBusiness('', 'order.created', { order_id: 999, location_id: defLocA }), false);
    assert.strictEqual(socketLayer.emitToBusiness(null, 'product.created', { id: 999, location_id: defLocA }), false);
    assert.strictEqual(socketLayer.emitToBusiness(BIZ_A, 'order.created', { order_id: 999, business_id: BIZ_B, location_id: defLocA }), false);
    assert.strictEqual(socketLayer.emitToBusiness(BIZ_A, 'order.created', { order_id: 999 }), false);
    assert.strictEqual(socketLayer.emitToLocation(BIZ_A, null, 'terminal.updated', { id: termA.primary }), false);
    assert.strictEqual(socketLayer.emitToTable(tableA, 'table.updated', { table_id: tableA }), false);
    assert.strictEqual(socketLayer.emitToTable(tableA, 'table.updated', { table_id: tableA, business_id: BIZ_B }, BIZ_A), false);

    await waitTicks();

    const namesA = evA[0].map((e) => e.event);
    for (const expected of ['modifier.created', 'table.updated', 'terminal.updated', 'product.created', 'stock.updated', 'cash_float:opened']) {
      assert(namesA.includes(expected), `BIZ_A missing ${expected}`);
    }
    for (const e of evA[0]) assert.strictEqual(e.payload.business_id, BIZ_A);
    assert(evCustA.some((e) => e.event === 'table.updated' && e.payload.business_id === BIZ_A));
    assert.strictEqual(evCustB.length, 0);
    for (const arr of evB) assert.strictEqual(arr.length, 0);
    console.log('✓ Modifier, Table, Terminal, Product, Stock, Cash Float & fail-closed guards passed');

    // 9. Reconnection preserves correct business room isolation
    aPrimary.disconnect();
    await waitTicks(40);
    const aPrimaryReconnected = track(await connectSocket(url, {
      auth: { token: tokenA, business_id: BIZ_A, terminal: { id: termA.primary, name: 'A-Primary', type: 'Primary' } },
    }));
    const evReconn = attachCollector(aPrimaryReconnected);
    clearAll();

    socketLayer.emitToBusiness(BIZ_B, 'terminal.updated', { id: termB.primary, print_receipt: false, location_id: defLocB });
    socketLayer.emitToBusiness(BIZ_A, 'terminal.updated', { id: termA.primary, print_receipt: true, location_id: defLocA });
    await waitTicks();

    assert.strictEqual(evReconn.length, 1);
    assert.strictEqual(evReconn[0].payload.business_id, BIZ_A);
    console.log('✓ Reconnection restores authorized business room cleanly');

    console.log('\n✅ ALL MULTI-BUSINESS SOCKET.IO ISOLATION TESTS PASSED!');
  } finally {
    for (const s of openSockets) {
      try { s.close(); } catch (_) {}
    }
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await cleanupTenants();
    if (typeof db.end === 'function') {
      await db.end().catch(() => {});
    }
  }
}

run().catch((err) => {
  console.error('❌ Isolation test failed:', err);
  process.exit(1);
});
