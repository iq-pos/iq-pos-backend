/**
 * Deterministic unit test suite for the Food Delivery Module (zero external DB needed):
 *  1. Schema & migration assertions (4 new tables, Delivery order_type, unique delivery_order_id, no background image)
 *  2. Zero Socket.IO across Food Delivery backend, Customer Storefront & Flutter POS
 *  3. Exact Product & Category API reuse assertions
 *  4. Mandatory password & guest-block enforcement in `customerController.js` for `channel: 'delivery'`
 *  5. Full `deliveryController.js` workflow simulation:
 *     - Unauth/guest checkout block -> `Pending` into `delivery_orders` only
 *     - Location-scoped partner assignment & active/cross-location guards
 *     - Forward-only status transitions (`Pending -> Accepted -> Started -> OutForDelivery -> Completed`)
 *     - Single idempotent promotion into `orders` ONLY upon `Completed` (`order_type = 'Delivery'`)
 *     - `Cancelled` never creates an `orders` row; `Delete` removes active delivery order cleanly
 *  6. Storefront `calculateCartTotals(..., { extraFee: deliveryFee })` math verification
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { io: ioClient } = require(path.join(
  __dirname,
  '..',
  '..',
  'smart_ordering',
  'node_modules',
  'socket.io-client'
));

const db = require('../config/db');
const socketLayer = require('../socket');
const deliveryController = require('../controllers/deliveryController');
const kitchenTicketController = require('../controllers/kitchenTicketController');
const customerController = require('../controllers/customerController');

const ROOT = path.join(__dirname, '..', '..');

function createRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

async function callHandler(fn, opts = {}) {
  const req = {
    body: opts.body || {},
    query: opts.query || {},
    params: opts.params || {},
    headers: { 'x-business-id': opts.businessId || 'BIZ1', ...(opts.headers || {}) },
    user: opts.user !== undefined ? opts.user : { id: 1, role: 'Admin', username: 'pos_staff', business_id: opts.businessId || 'BIZ1' },
    customer: opts.customer || null,
    file: opts.file,
    businessId: opts.businessId || 'BIZ1',
    locationId: opts.locationId ?? 11,
    locationScope: opts.locationScope || 'single',
    protocol: 'http',
    get(h) {
      return String(h).toLowerCase() === 'host' ? 'localhost:5000' : '';
    },
  };
  const res = createRes();
  await fn(req, res);
  return { status: res.statusCode, body: res.body };
}

function testStaticSchemaAndZeroSocketConstraints() {
  console.log('1. Checking schema definitions, zero Socket.IO & exact Product/Category API reuse...');
  const schemaSrc = fs.readFileSync(path.join(ROOT, 'pos_backend', 'config', 'ensureSchema.js'), 'utf8');
  assert(schemaSrc.includes('async function ensureDeliverySchema()'), 'ensureDeliverySchema must exist');
  for (const tbl of ['delivery_partners', 'delivery_configurations', 'delivery_banners', 'delivery_orders']) {
    assert(schemaSrc.includes(`CREATE TABLE ${tbl}`), `${tbl} table DDL must exist`);
  }
  assert(schemaSrc.includes("ENUM('QuickSale', 'DineIn', 'Delivery')"), 'kitchen_tickets.order_type ENUM must include Delivery');
  assert(schemaSrc.includes('uq_orders_delivery_order_id'), 'orders must link delivery_order_id uniquely');
  assert(schemaSrc.includes('uq_do_main_order'), 'delivery_orders must guard main_order_id uniquely');
  assert(schemaSrc.includes('uniq_kt_delivery_order_id'), 'kitchen_tickets must index delivery_order_id uniquely');

  const indexSrc = fs.readFileSync(path.join(ROOT, 'pos_backend', 'index.js'), 'utf8');
  assert(indexSrc.includes("app.use('/api/delivery', requireBusinessId, requireLocationId, deliveryRoutes);"), '/api/delivery must be mounted');
  assert(indexSrc.includes('await ensureDeliverySchema();'), 'ensureDeliverySchema must run on startup');

  // Strict NO-Socket check across Food Delivery code
  const noSocketFiles = [
    path.join(ROOT, 'pos_backend', 'controllers', 'deliveryController.js'),
    path.join(ROOT, 'pos_backend', 'routes', 'deliveryRoutes.js'),
    path.join(ROOT, 'smart_ordering', 'src', 'pages', 'DeliveryHistoryView.jsx'),
    path.join(ROOT, 'smart_ordering', 'src', 'admin', 'pages', 'DeliveryPartnersPage.jsx'),
    path.join(ROOT, 'smart_ordering', 'src', 'admin', 'pages', 'DeliveryConfigPage.jsx'),
    path.join(ROOT, 'pos_frontend', 'lib', 'services', 'delivery_service.dart'),
    path.join(ROOT, 'pos_frontend', 'lib', 'screens', 'delivery_screen.dart'),
  ];
  for (const file of noSocketFiles) {
    const text = fs.readFileSync(file, 'utf8');
    assert(
      !/require\(['"].*socket|from ['"].*socket|socket\.io-client|SocketService|connectTableSocket|emitToBusiness\(|getSocket\(/i.test(text),
      `Socket usage forbidden in ${path.basename(file)}`
    );
  }

  // App.jsx explicitly disables socket when isDelivery is true
  const appSrc = fs.readFileSync(path.join(ROOT, 'smart_ordering', 'src', 'App.jsx'), 'utf8');
  assert(appSrc.includes('if (isDelivery || usesTakeawayPayment || !tableId || !settings.enable_delivery_module)'), 'App.jsx must skip table socket when isDelivery is true');

  // Exact Product & Category API reuse check
  const apiSrc = fs.readFileSync(path.join(ROOT, 'smart_ordering', 'src', 'api', 'api.js'), 'utf8');
  assert(apiSrc.includes('/api/categories?'), 'Must reuse exact /api/categories API');
  assert(apiSrc.includes("params.set('all', 'true')"), 'fetchCategories passes all=true for complete menu category list');
  assert(apiSrc.includes('/api/smart-order/products?'), 'Must reuse exact /api/smart-order/products API');
  assert(apiSrc.includes('/api/smart-order/products/search?'), 'Must reuse exact /api/smart-order/products/search API');

  const routesSrc = fs.readFileSync(path.join(ROOT, 'pos_backend', 'routes', 'deliveryRoutes.js'), 'utf8');
  assert(!/products|categories/i.test(routesSrc), 'deliveryRoutes must NOT duplicate product/category endpoints');
}

async function testCustomerDeliveryPasswordRules(origExecute, origQuery) {
  console.log('2. Testing mandatory password & guest-block on Customer register/login in Delivery channel...');
  const customers = [];
  let nextCustId = 100;

  db.execute = async (sql, params = []) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    if (norm.includes('FROM businesses WHERE business_id')) {
      return [[{ id: 1, business_id: params[0], company_name: 'Demo Biz', status: 'Active' }]];
    }
    if (norm.startsWith('SELECT id FROM locations WHERE business_id')) {
      return [[{ id: 11 }]];
    }
    if (norm.includes('FROM settings WHERE setting_key')) {
      // Simulate QR store setting having password disabled globally — Delivery must STILL require it!
      return [[{ setting_value: 'false' }]];
    }
    if (norm.startsWith('SELECT id, name, phone, business_id, password_hash')) {
      const hit = customers.find((c) => c.phone === params[0] && c.business_id === params[1]);
      return [hit ? [hit] : []];
    }
    if (norm.startsWith("SELECT id, name, phone, password_hash, DATE_FORMAT(dob")) {
      const hit = customers.find((c) => c.phone === params[0] && c.business_id === params[1]);
      return [hit ? [hit] : []];
    }
    if (norm.startsWith('INSERT INTO customers')) {
      const [name, phone, passwordHash, dob, email, address, status, bizId] = params;
      const row = {
        id: nextCustId++,
        name,
        phone,
        password_hash: passwordHash,
        dob,
        email,
        address,
        credits: 0,
        points: 0,
        status,
        business_id: bizId,
      };
      customers.push(row);
      return [{ insertId: row.id }];
    }
    if (norm.startsWith('UPDATE customers SET name = ?')) {
      const [name, passwordHash, dob, email, address, bizId, id] = params;
      const hit = customers.find((c) => c.id === id);
      if (hit) {
        Object.assign(hit, { name, password_hash: passwordHash, dob, email, address, business_id: bizId });
      }
      return [{ affectedRows: 1 }];
    }
    return [[]];
  };
  db.query = db.execute;

  // Missing password rejected on delivery signup even though setting is 'false'
  const r1 = await callHandler(customerController.registerCustomer, {
    body: { name: 'Jane', phone: '9111111111', channel: 'delivery', business_id: 'BIZ1' },
    user: null,
  });
  assert.equal(r1.status, 400);

  // Registration with all fields + password succeeds
  const r2 = await callHandler(customerController.registerCustomer, {
    body: {
      name: 'Jane',
      phone: '9111111111',
      dob: '1997-08-20',
      email: 'jane@example.com',
      address: '101 Main Apt 2B',
      password: 'mypassword',
      channel: 'delivery',
      business_id: 'BIZ1',
    },
    user: null,
  });
  assert.equal(r2.status, 201);
  assert.equal(r2.body.customer.address, '101 Main Apt 2B');

  // Auto-register / phone-only login blocked for delivery channel
  const r3 = await callHandler(customerController.loginCustomer, {
    body: { phone: '9222222222', name: 'Guest Attempt', channel: 'delivery', business_id: 'BIZ1' },
    user: null,
  });
  assert.equal(r3.status, 404);

  const r4 = await callHandler(customerController.loginCustomer, {
    body: { phone: '9111111111', channel: 'delivery', business_id: 'BIZ1' },
    user: null,
  });
  assert.equal(r4.status, 400);

  // Valid login with password succeeds
  const r5 = await callHandler(customerController.loginCustomer, {
    body: { phone: '9111111111', password: 'mypassword', channel: 'delivery', business_id: 'BIZ1' },
    user: null,
  });
  assert.equal(r5.status, 200);
  assert(r5.body.token);

  // Passwordless POS customer activates password on Delivery Sign Up cleanly
  customers.push({
    id: 999,
    name: 'POS Walkin',
    phone: '9333333333',
    password_hash: null,
    dob: null,
    email: null,
    address: null,
    credits: 25,
    points: 10,
    status: 'Active',
    business_id: 'BIZ1',
  });
  const r6 = await callHandler(customerController.registerCustomer, {
    body: {
      name: 'POS Walkin',
      phone: '9333333333',
      password: 'newpw123',
      address: 'Oak Ave',
      channel: 'delivery',
      business_id: 'BIZ1',
    },
    user: null,
  });
  assert.equal(r6.status, 200);
  assert.equal(r6.body.customer.credits, 25);
  const r7 = await callHandler(customerController.loginCustomer, {
    body: { phone: '9333333333', password: 'newpw123', channel: 'delivery', business_id: 'BIZ1' },
    user: null,
  });
  assert.equal(r7.status, 200);

  db.execute = origExecute;
  db.query = origQuery;
}

async function testDeliveryLifecycleStateMachine(origExecute, origQuery, origGetConn) {
  console.log('3. Testing Food Delivery controller lifecycle, isolation & main order promotion...');
  const CUST_JWT_SECRET = process.env.CUSTOMER_JWT_SECRET || process.env.JWT_SECRET || 'iq_pos_smart_ordering_jwt_secret_key_2026';
  const aliceToken = jwt.sign({ id: 50, name: 'Alice', phone: '9888888888', business_id: 'BIZ1', type: 'customer' }, CUST_JWT_SECRET);

  const partners = [
    { id: 1, business_id: 'BIZ1', location_id: 11, name: 'Ravi', phone: '9001', status: 'Active' },
    { id: 2, business_id: 'BIZ1', location_id: 12, name: 'Loc12 Partner', phone: '9002', status: 'Active' },
    { id: 3, business_id: 'BIZ1', location_id: 11, name: 'Inactive Rider', phone: '9003', status: 'Inactive' },
  ];
  const deliveryOrders = [];
  const mainOrders = [];
  const mainOrderItems = [];
  const kitchenTickets = [];
  let nextDelId = 10;
  let nextMainId = 500;
  let nextTicketId = 900;
  let stockRemaining = 10;
  let recordedPaymentCount = 0;

  const mockRunner = async (sql, params = []) => {
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (norm.includes('FROM businesses WHERE business_id')) return [[{ id: 1, business_id: 'BIZ1', company_name: 'Demo Biz', status: 'Active' }]];
    if (norm.startsWith('SELECT business_id, location_id, name FROM locations WHERE id')) {
      return [[{ business_id: 'BIZ1', location_id: 11, name: 'Branch 11' }]];
    }
    if (norm.includes('FROM customers WHERE id = ?')) {
      return [[{ id: 50, name: 'Alice', phone: '9888888888', status: 'Active', business_id: 'BIZ1' }]];
    }
    if (norm.startsWith('SELECT * FROM locations WHERE id = ? AND business_id = ?')) {
      return [[{ id: 11, business_id: 'BIZ1', status: 'Active' }]];
    }
    if (norm.startsWith('SELECT setting_key, setting_value FROM settings')) {
      return [[
        { setting_key: 'tax_percentage', setting_value: '5' },
        { setting_key: 'active_tax_group_id', setting_value: '' },
        { setting_key: 'product_based_tax_enabled', setting_value: 'false' },
        { setting_key: 'round_off_enabled', setting_value: 'false' },
      ]];
    }
    if (norm.includes('FROM delivery_configurations')) {
      return [[{ id: 1, business_id: 'BIZ1', location_id: 11, delivery_fee: 40, heading_1: 'Fresh Food,', color_1: '#111827', heading_2: 'Delivered Fast', color_2: '#16a34a', product_layout: 'layout_1', is_active: 1 }]];
    }
    if (norm.includes('FROM payment_methods')) {
      return [[{ id: 1, code: 'cash', name: 'Cash', is_active: 1, status: 'Active', smart_ordering_enabled: 1, loc_enabled: 1 }]];
    }
    if (norm.includes('FROM products')) {
      return [[{ id: 77, name: 'Pasta', price: 100, status: 'Active', product_type: 'normal', stock: stockRemaining, tax_id: null, tax_type: null, tax_group_id: null, tax_percentage: null, product_tax_enabled: 0, product_tax_type: null, product_tax_id: null, product_tax_group_id: null, product_tax_percentage: null }]];
    }
    if (norm.startsWith('SELECT COUNT(*) AS cnt FROM delivery_orders')) return [[{ cnt: deliveryOrders.length }]];
    if (norm.startsWith('SELECT order_number FROM orders WHERE order_number') || norm.startsWith('SELECT order_number FROM transactions WHERE order_number')) {
      return [[]];
    }
    if (norm.startsWith('INSERT INTO delivery_orders')) {
      const [orderNum, biz, loc, custId, itemsJson, subtotal, delFee, tgId, tgName, taxPct, taxAmt, taxBk, roAmt, grandTotal, addr, notes, payMethod, payStatus] = params;
      const row = {
        id: nextDelId++,
        order_number: orderNum,
        business_id: biz,
        location_id: loc,
        customer_id: custId,
        delivery_partner_id: null,
        main_order_id: null,
        order_items: itemsJson,
        subtotal,
        delivery_fee: delFee,
        tax_group_id: tgId,
        tax_group_name: tgName,
        tax_percentage: taxPct,
        tax_amount: taxAmt,
        tax_breakdown: taxBk,
        discount_amount: 0,
        round_off_amount: roAmt,
        grand_total: grandTotal,
        delivery_address: addr,
        notes,
        payment_method: payMethod,
        payment_status: payStatus,
        delivery_status: 'Pending',
        is_scheduled: 0,
        created_at: new Date().toISOString(),
      };
      deliveryOrders.push(row);
      return [{ insertId: row.id }];
    }
    if (norm.includes('FROM delivery_orders d') && norm.includes('WHERE d.id = ?') && !norm.includes('AND d.business_id')) {
      const row = deliveryOrders.find((o) => o.id === Number(params[0]));
      if (!row) return [[]];
      const p = partners.find((x) => x.id === row.delivery_partner_id);
      return [[{ ...row, customer_name: 'Alice', customer_phone: '9888888888', partner_name: p?.name || null, partner_phone: p?.phone || null }]];
    }
    if (norm.includes('FROM delivery_orders d') && norm.includes('WHERE d.customer_id = ?')) {
      const [custId, bizId, locId] = params;
      const rows = deliveryOrders
        .filter((o) => o.customer_id === custId && o.business_id === bizId && (!locId || o.location_id === locId))
        .map((r) => {
          const p = partners.find((x) => x.id === r.delivery_partner_id);
          return { ...r, customer_name: 'Alice', customer_phone: '9888888888', partner_name: p?.name || null, partner_phone: p?.phone || null };
        });
      return [rows];
    }
    if (norm.includes('FROM delivery_orders d') && norm.includes('COALESCE(d.is_scheduled, 0) = 0')) {
      const [bizId, locId, ...allowedStatuses] = params;
      const rows = deliveryOrders
        .filter((o) => o.business_id === bizId && o.location_id === locId && !o.is_scheduled && allowedStatuses.includes(o.delivery_status))
        .map((r) => {
          const p = partners.find((x) => x.id === r.delivery_partner_id);
          return { ...r, customer_name: 'Alice', customer_phone: '9888888888', partner_name: p?.name || null, partner_phone: p?.phone || null };
        });
      return [rows];
    }
    if (norm.startsWith('SELECT') && norm.includes('FROM delivery_orders WHERE id = ? AND business_id = ?')) {
      const row = deliveryOrders.find((o) => o.id === Number(params[0]) && o.business_id === params[1]);
      return [row ? [row] : []];
    }
    if (norm.startsWith('SELECT * FROM delivery_partners WHERE id = ? AND business_id = ? AND location_id = ?')) {
      const [pid, biz, loc] = params;
      const p = partners.find((x) => x.id === Number(pid) && x.business_id === biz && x.location_id === Number(loc));
      return [p ? [p] : []];
    }
    if (norm.startsWith('UPDATE delivery_orders SET delivery_partner_id = ?')) {
      const [pid, oid, biz] = params;
      const o = deliveryOrders.find((x) => x.id === Number(oid) && x.business_id === biz);
      if (o) o.delivery_partner_id = pid;
      return [{ affectedRows: 1 }];
    }
    if (norm.startsWith('UPDATE delivery_orders SET ')) {
      const setPart = norm.slice('UPDATE delivery_orders SET '.length, norm.indexOf(' WHERE '));
      const oid = Number(params[params.length - 2]);
      const o = deliveryOrders.find((x) => x.id === oid);
      if (o) {
        let idx = 0;
        for (const seg of setPart.split(',')) {
          const s = seg.trim();
          if (s === 'delivery_status = ?') o.delivery_status = params[idx++];
          else if (s.startsWith('accepted_at')) o.accepted_at = new Date().toISOString();
          else if (s.startsWith('started_at')) o.started_at = new Date().toISOString();
          else if (s.startsWith('out_for_delivery_at')) o.out_for_delivery_at = new Date().toISOString();
          else if (s.startsWith('completed_at')) o.completed_at = new Date().toISOString();
          else if (s.startsWith('cancelled_at')) o.cancelled_at = new Date().toISOString();
          else if (s.startsWith("payment_status = 'Paid'")) o.payment_status = 'Paid';
          else if (s === 'main_order_id = ?') o.main_order_id = params[idx++];
        }
      }
      return [{ affectedRows: 1 }];
    }
    if (norm.startsWith('DELETE FROM delivery_orders WHERE id = ?')) {
      const idx = deliveryOrders.findIndex((x) => x.id === Number(params[0]));
      if (idx >= 0) deliveryOrders.splice(idx, 1);
      return [{ affectedRows: 1 }];
    }
    if (norm.startsWith('SELECT id, order_number FROM orders WHERE delivery_order_id = ?')) {
      const hit = mainOrders.find((m) => Number(m.delivery_order_id) === Number(params[0]));
      return [hit ? [hit] : []];
    }
    if (norm.startsWith('SELECT id, order_number FROM orders WHERE id = ?')) {
      const hit = mainOrders.find((m) => m.id === Number(params[0]));
      return [hit ? [hit] : []];
    }
    if (norm.startsWith('SELECT id FROM orders WHERE order_number = ?') || norm.startsWith('SELECT id FROM transactions WHERE order_number = ?')) {
      return [[]];
    }
    if (norm.startsWith('SELECT id FROM cash_shifts')) return [[]];
    if (norm.startsWith('INSERT INTO `orders`') || norm.startsWith('INSERT INTO orders')) {
      // Extract column names & align params dynamically so insertUnifiedOrderRow works identically
      const colMatch = norm.match(/\(([^)]+)\)\s*VALUES/i);
      const cols = colMatch ? colMatch[1].split(',').map((c) => c.replace(/`/g, '').trim()) : [];
      const row = { id: nextMainId++ };
      cols.forEach((col, i) => {
        if (i < params.length) row[col] = params[i];
      });
      mainOrders.push(row);
      return [{ insertId: row.id }];
    }
    if (norm.startsWith('INSERT INTO order_items')) {
      mainOrderItems.push({ order_id: params[0], product_name: params[9], quantity: params[10] });
      return [{ insertId: mainOrderItems.length }];
    }
    if (norm.startsWith('SELECT stock, name FROM products') || norm.startsWith('SELECT id, stock FROM products')) {
      return [[{ id: 77, stock: stockRemaining, name: 'Pasta' }]];
    }
    if (norm.startsWith('SELECT stock FROM product_locations')) {
      return [[{ stock: stockRemaining }]];
    }
    if (norm.startsWith('UPDATE product_locations SET stock =')) {
      stockRemaining = Math.max(0, stockRemaining - 2);
      return [{ affectedRows: 1 }];
    }
    if (norm.startsWith('SELECT id, code, name FROM payment_methods WHERE business_id')) {
      return [[{ id: 1, code: 'cash', name: 'Cash' }]];
    }
    if (norm === "SHOW COLUMNS FROM kitchen_tickets LIKE 'void_items'") {
      return [[{ Field: 'void_items' }]];
    }
    if (norm.startsWith('SELECT id, kitchen_ticket_status, created_at FROM kitchen_tickets WHERE delivery_order_id = ?')) {
      const hit = kitchenTickets.find((kt) => Number(kt.delivery_order_id) === Number(params[0]));
      return [hit ? [hit] : []];
    }
    if (norm.startsWith('SELECT id, order_id, delivery_order_id, order_number, order_type, business_id, location_id, customer_name, kitchen_ticket_status FROM kitchen_tickets WHERE delivery_order_id = ?')) {
      return [kitchenTickets.filter((kt) => Number(kt.delivery_order_id) === Number(params[0]) && kt.kitchen_ticket_status !== 'Closed')];
    }
    if (norm.startsWith('INSERT INTO kitchen_tickets')) {
      const [delId, orderNum, biz, locId, custName, notes, itemsJson] = params;
      const nowIso = new Date().toISOString();
      const row = {
        id: nextTicketId++,
        order_id: null,
        delivery_order_id: Number(delId),
        order_number: orderNum,
        order_type: 'Delivery',
        business_id: biz,
        location_id: Number(locId),
        customer_name: custName,
        notes,
        kitchen_ticket_status: 'KitchenIn',
        items: itemsJson,
        created_at: nowIso,
        updated_at: nowIso,
      };
      kitchenTickets.push(row);
      return [{ insertId: row.id }];
    }
    if (norm.startsWith('UPDATE kitchen_tickets SET kitchen_ticket_status = \'Closed\'') && norm.includes('delivery_order_id = ?')) {
      const delId = Number(params[0]);
      for (const kt of kitchenTickets) {
        if (Number(kt.delivery_order_id) === delId && kt.kitchen_ticket_status !== 'Closed') {
          kt.kitchen_ticket_status = 'Closed';
          kt.updated_at = new Date().toISOString();
        }
      }
      return [{ affectedRows: 1 }];
    }
    if (norm.startsWith('UPDATE kitchen_tickets SET ') && norm.includes('WHERE id = ?')) {
      const tid = Number(params[params.length - 1]);
      const kt = kitchenTickets.find((x) => Number(x.id) === tid);
      if (kt) {
        kt.kitchen_ticket_status = 'KitchenIn';
        kt.location_id = params[0] ?? kt.location_id;
        kt.order_number = params[1] ?? kt.order_number;
        kt.customer_name = params[2] ?? kt.customer_name;
        kt.notes = params[3] ?? kt.notes;
        kt.items = params[4] ?? kt.items;
        kt.updated_at = new Date().toISOString();
      }
      return [{ affectedRows: 1 }];
    }
    if (norm.startsWith('SELECT created_at, updated_at FROM kitchen_tickets WHERE id = ?')) {
      const kt = kitchenTickets.find((x) => Number(x.id) === Number(params[0]));
      return [kt ? [{ created_at: kt.created_at, updated_at: kt.updated_at }] : []];
    }
    if (norm.startsWith('INSERT INTO order_payments')) {
      recordedPaymentCount++;
      return [{ insertId: recordedPaymentCount }];
    }
    return [[]];
  };

  db.execute = mockRunner;
  db.query = mockRunner;
  db.getConnection = async () => ({
    execute: mockRunner,
    query: mockRunner,
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  });

  // Unauthenticated checkout blocked
  const unauthPlace = await callHandler(deliveryController.placeDeliveryOrder, {
    body: { items: [{ product_id: 77, product_name: 'Pasta', price: 100, quantity: 2 }], delivery_address: 'Addr' },
    user: null,
  });
  assert.equal(unauthPlace.status, 401);

  // Authenticated placement creates `Pending` in delivery_orders ONLY
  const okPlace = await callHandler(deliveryController.placeDeliveryOrder, {
    headers: { authorization: `Bearer ${aliceToken}`, 'x-business-id': 'BIZ1' },
    body: {
      items: [{ product_id: 77, product_name: 'Pasta', price: 100, quantity: 2 }],
      delivery_address: '42 Maple St',
      payment_method: 'Cash',
    },
    locationId: 11,
    user: null,
  });
  assert.equal(okPlace.status, 201, `Expected 201 from placeDeliveryOrder, got ${okPlace.status}: ${JSON.stringify(okPlace.body)}`);
  assert.equal(okPlace.body.order.delivery_status, 'Pending');
  assert.equal(okPlace.body.order.payment_status, 'Pending');
  assert.equal(okPlace.body.order.subtotal, 200);
  assert.equal(okPlace.body.order.tax_amount, 10);
  assert.equal(okPlace.body.order.delivery_fee, 40);
  assert.equal(okPlace.body.order.grand_total, 250);
  assert.equal(mainOrders.length, 0, 'Must NOT insert into orders on Pending');

  const delOrderId = okPlace.body.order.id;

  // Cannot advance status without assigned partner
  const noPartnerAdvance = await callHandler(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrderId) },
    body: { delivery_status: 'Accepted' },
  });
  assert.equal(noPartnerAdvance.status, 400);

  // Cannot assign partner from loc 12 or inactive partner
  const wrongLocPartner = await callHandler(deliveryController.assignDeliveryPartner, {
    params: { id: String(delOrderId) },
    body: { delivery_partner_id: 2 },
  });
  assert.equal(wrongLocPartner.status, 404);

  const inactivePartner = await callHandler(deliveryController.assignDeliveryPartner, {
    params: { id: String(delOrderId) },
    body: { delivery_partner_id: 3 },
  });
  assert.equal(inactivePartner.status, 400);

  // Assign valid branch partner
  const assignOk = await callHandler(deliveryController.assignDeliveryPartner, {
    params: { id: String(delOrderId) },
    body: { delivery_partner_id: 1 },
  });
  assert.equal(assignOk.status, 200);
  assert.equal(assignOk.body.order.partner_name, 'Ravi');

  // Accepted -> NO kitchen ticket yet; Started -> creates KitchenIn ticket; OutForDelivery -> auto closes ticket
  const accRes = await callHandler(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrderId) },
    body: { delivery_status: 'Accepted' },
  });
  assert.equal(accRes.status, 200);
  assert.equal(kitchenTickets.length, 0, 'Accepted must NOT create kitchen ticket before Started');

  const startRes = await callHandler(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrderId) },
    body: { delivery_status: 'Started' },
  });
  assert.equal(startRes.status, 200);
  assert.equal(kitchenTickets.length, 1, 'Started MUST create Kitchen Mode ticket');
  assert.equal(kitchenTickets[0].order_id, null);
  assert.equal(kitchenTickets[0].delivery_order_id, delOrderId);
  assert.equal(kitchenTickets[0].order_type, 'Delivery');
  assert.equal(kitchenTickets[0].location_id, 11);
  assert.equal(kitchenTickets[0].kitchen_ticket_status, 'KitchenIn');
  const ktItems = JSON.parse(kitchenTickets[0].items);
  assert.equal(ktItems[0].product_name, 'Pasta');
  assert.equal(ktItems[0].quantity, 2);

  const outRes = await callHandler(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrderId) },
    body: { delivery_status: 'OutForDelivery' },
  });
  assert.equal(outRes.status, 200);
  assert.equal(kitchenTickets[0].kitchen_ticket_status, 'Closed', 'OutForDelivery must close open Kitchen Mode ticket');
  assert.equal(mainOrders.length, 0, 'Must NOT insert into orders while OutForDelivery');

  // Backward transition rejected
  const back = await callHandler(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrderId) },
    body: { delivery_status: 'Started' },
  });
  assert.equal(back.status, 400);

  // Completed promotes ONCE to `orders`
  const comp1 = await callHandler(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrderId) },
    body: { delivery_status: 'Completed' },
  });
  assert.equal(comp1.status, 200);
  assert.equal(comp1.body.order.delivery_status, 'Completed');
  assert.equal(comp1.body.order.payment_status, 'Paid');
  assert.equal(mainOrders.length, 1);
  assert.equal(mainOrders[0].order_type, 'Delivery');
  assert.equal(mainOrders[0].delivery_order_id, delOrderId);
  assert.equal(mainOrders[0].delivery_partner_id, 1);

  // Repeat Completed triggers idempotent return without duplicate order row
  const comp2 = await callHandler(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrderId) },
    body: { delivery_status: 'Completed' },
  });
  assert.equal(comp2.status, 200);
  assert.equal(mainOrders.length, 1, 'Idempotent completion must NOT duplicate orders row');

  // Completed order disappears from active POS list
  const posList = await callHandler(deliveryController.getPosDeliveryOrders, { query: { location_id: '11' } });
  assert.equal(posList.status, 200);
  assert.equal(posList.body.orders.length, 0);

  // Second order Cancelled must NOT insert into orders; Delete removes cleanly
  const okPlace2 = await callHandler(deliveryController.placeDeliveryOrder, {
    headers: { authorization: `Bearer ${aliceToken}`, 'x-business-id': 'BIZ1' },
    body: { items: [{ product_id: 77, product_name: 'Pasta', price: 100, quantity: 1 }], delivery_address: '42 Maple St' },
    locationId: 11,
    user: null,
  });
  const ord2Id = okPlace2.body.order.id;
  await callHandler(deliveryController.assignDeliveryPartner, {
    params: { id: String(ord2Id) },
    body: { delivery_partner_id: 1 },
  });
  await callHandler(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(ord2Id) },
    body: { delivery_status: 'Started' },
  });
  assert.equal(kitchenTickets.length, 2);
  assert.equal(kitchenTickets[1].kitchen_ticket_status, 'KitchenIn');

  const cancelRes = await callHandler(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(ord2Id) },
    body: { delivery_status: 'Cancelled' },
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(kitchenTickets[1].kitchen_ticket_status, 'Closed', 'Cancelled must immediately close/remove Kitchen Mode ticket');
  assert.equal(mainOrders.length, 1, 'Cancelled delivery order must never become a sale');

  const delRes = await callHandler(deliveryController.deleteDeliveryOrder, {
    params: { id: String(ord2Id) },
  });
  assert.equal(delRes.status, 200);
  assert.equal(deliveryOrders.length, 1);

  db.execute = origExecute;
  db.query = origQuery;
  db.getConnection = origGetConn;
}

async function testPricingWithDeliveryFee() {
  console.log('4. Verifying Storefront calculateCartTotals with Delivery Fee...');
  const pricingMod = await import('../../smart_ordering/src/utils/pricing.js');
  const totals = pricingMod.calculateCartTotals(
    [{ product_id: 1, quantity: 2, unitPrice: 100, total: 200 }],
    { taxPercentage: 5, extraFee: 35, roundOff: { enabled: false } }
  );
  assert.equal(totals.subtotal, 200);
  assert.equal(totals.taxAmount, 10);
  assert.equal(totals.payableAmount, 245);
}

async function testDeliveryKitchenSocketRoomIsolation(origExecute, origQuery) {
  console.log('5. Verifying Food Delivery Kitchen Mode socket room isolation (exact business + location)...');
  const kitchenTickets = [];
  let nextTicketId = 700;

  const mockRunner = async (sql, params = []) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    if (norm.includes('FROM businesses WHERE business_id')) {
      const b = String(params[0] || '');
      if (b === 'D1' || b === 'D2') {
        return [[{ business_id: b, status: 'Active' }]];
      }
      return [[]];
    }
    if (norm.startsWith('SELECT id, business_id, role FROM users')) return [[]];
    if (norm.startsWith('SELECT id, business_id, location_id FROM terminals')) return [[]];
    if (norm.startsWith('SELECT id FROM locations WHERE id = ? AND business_id = ?')) {
      return [[{ id: Number(params[0]) }]];
    }
    if (norm === "SHOW COLUMNS FROM kitchen_tickets LIKE 'void_items'") return [[{ Field: 'void_items' }]];
    if (norm.startsWith('SELECT id, kitchen_ticket_status, created_at FROM kitchen_tickets WHERE delivery_order_id = ?')) {
      const hit = kitchenTickets.find((x) => Number(x.delivery_order_id) === Number(params[0]));
      return [hit ? [hit] : []];
    }
    if (norm.startsWith('SELECT id, order_id, delivery_order_id, order_number, order_type, business_id, location_id, customer_name, kitchen_ticket_status FROM kitchen_tickets WHERE delivery_order_id = ?')) {
      return [kitchenTickets.filter((x) => Number(x.delivery_order_id) === Number(params[0]) && x.kitchen_ticket_status !== 'Closed')];
    }
    if (norm.startsWith('INSERT INTO kitchen_tickets')) {
      const [delId, orderNum, biz, locId, custName, notes, itemsJson] = params;
      const row = {
        id: nextTicketId++,
        order_id: null,
        delivery_order_id: Number(delId),
        order_number: orderNum,
        order_type: 'Delivery',
        business_id: biz,
        location_id: Number(locId),
        customer_name: custName,
        notes,
        kitchen_ticket_status: 'KitchenIn',
        items: itemsJson,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      kitchenTickets.push(row);
      return [{ insertId: row.id }];
    }
    if (norm.startsWith("UPDATE kitchen_tickets SET kitchen_ticket_status = 'Closed'")) {
      const delId = Number(params[0]);
      for (const kt of kitchenTickets) {
        if (Number(kt.delivery_order_id) === delId && kt.kitchen_ticket_status !== 'Closed') {
          kt.kitchen_ticket_status = 'Closed';
        }
      }
      return [{ affectedRows: 1 }];
    }
    if (norm.startsWith('SELECT created_at, updated_at FROM kitchen_tickets WHERE id = ?')) {
      const kt = kitchenTickets.find((x) => Number(x.id) === Number(params[0]));
      return [kt ? [{ created_at: kt.created_at, updated_at: kt.updated_at }] : []];
    }
    return [[]];
  };

  db.execute = mockRunner;
  db.query = mockRunner;

  const secret = process.env.JWT_SECRET || 'iq_pos_test_secret';
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;

  const srv = http.createServer();
  socketLayer.init(srv);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const mkSock = async (biz, loc) => {
    const token = jwt.sign({ id: 1, business_id: biz, username: 'tester', role: 'Admin' }, secret);
    const s = ioClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      auth: { token, business_id: biz, location_id: loc },
    });
    await new Promise((resolve, reject) => {
      s.on('connect', resolve);
      s.on('connect_error', reject);
    });
    await new Promise((r) => setTimeout(r, 80));
    return s;
  };

  let sD1L11;
  let sD1L12;
  let sD2L11;
  try {
    sD1L11 = await mkSock('D1', 11);
    sD1L12 = await mkSock('D1', 12);
    sD2L11 = await mkSock('D2', 11);

    const logD1L11 = [];
    const logD1L12 = [];
    const logD2L11 = [];
    for (const ev of ['kitchen_ticket_created', 'kitchen_ticket_closed']) {
      sD1L11.on(ev, (p) => logD1L11.push({ ev, p }));
      sD1L12.on(ev, (p) => logD1L12.push({ ev, p }));
      sD2L11.on(ev, (p) => logD2L11.push({ ev, p }));
    }

    await kitchenTicketController.createTicketForDeliveryOrder({
      id: 88,
      order_number: 'DEL-888888',
      business_id: 'D1',
      location_id: 11,
      customer_name: 'Alice',
      delivery_address: '42 Maple St',
      grand_total: 250,
      subtotal: 200,
      delivery_status: 'Started',
      order_items: JSON.stringify([{ product_id: 77, product_name: 'Pasta', quantity: 2, price: 100, total: 200 }]),
    });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(logD1L11.length, 1);
    assert.equal(logD1L11[0].ev, 'kitchen_ticket_created');
    assert.equal(logD1L11[0].p.business_id, 'D1');
    assert.equal(logD1L11[0].p.location_id, 11);
    assert.equal(logD1L11[0].p.delivery_order_id, 88);
    assert.equal(logD1L12.length, 0, 'Other location D1:12 must NOT receive D1:11 delivery ticket');
    assert.equal(logD2L11.length, 0, 'Other business D2 must NOT receive D1:11 delivery ticket');

    await kitchenTicketController.closeTicketsForDeliveryOrder(88, 'D1', { location_id: 11 }, { isVoided: true });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(logD1L11.length, 2);
    assert.equal(logD1L11[1].ev, 'kitchen_ticket_closed');
    assert.equal(logD1L12.length, 0);
    assert.equal(logD2L11.length, 0);
  } finally {
    if (sD1L11) sD1L11.disconnect();
    if (sD1L12) sD1L12.disconnect();
    if (sD2L11) sD2L11.disconnect();
    await new Promise((r) => srv.close(r));
    db.execute = origExecute;
    db.query = origQuery;
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
}

async function main() {
  const origExecute = db.execute;
  const origQuery = db.query;
  const origGetConn = db.getConnection;

  testStaticSchemaAndZeroSocketConstraints();
  await testCustomerDeliveryPasswordRules(origExecute, origQuery);
  await testDeliveryLifecycleStateMachine(origExecute, origQuery, origGetConn);
  await testPricingWithDeliveryFee();
  await testDeliveryKitchenSocketRoomIsolation(origExecute, origQuery);

  console.log('ALL FOOD DELIVERY UNIT TESTS PASSED.');
}

main()
  .catch((err) => {
    console.error('Food Delivery unit tests failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.end().catch(() => {});
  });
