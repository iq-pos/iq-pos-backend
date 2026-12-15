/**
 * Real-MySQL E2E verification for the Food Delivery Module:
 *  1. Schema checks (`delivery_partners`, `delivery_configurations`, `delivery_banners`, `delivery_orders`, `orders`/`transactions` extensions)
 *  2. Zero Socket.IO dependency across Food Delivery backend, storefront, and POS files
 *  3. Exact Product & Category API reuse + strict `(business_id, location_id)` isolation
 *  4. Mandatory password authentication & guest checkout block for Delivery channel
 *  5. Admin Delivery Partners & Delivery Configurations/Banners CRUD (logo + banners only, no background image)
 *  6. Order placement strictly into `delivery_orders` (`Pending`) — absent from `orders` while in progress, scheduled orders excluded from POS list
 *  7. Partner assignment, status lifecycle (`Accepted -> Started -> OutForDelivery -> Completed`), idempotent promotion into `orders`, `Cancelled` exclusion, `Delete`, and Sales History integration
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const {
  ensureFloorTableSchema,
  ensureDeliverySchema,
  ensureTransactionsSchema,
  ensureLocationSchema,
  ensureCustomerSchema,
  seedDefaultSettingsForLocation,
} = require('../config/ensureSchema');
const deliveryController = require('../controllers/deliveryController');
const customerController = require('../controllers/customerController');
const categoryController = require('../controllers/categoryController');
const smartOrderController = require('../controllers/smartOrderController');
const orderController = require('../controllers/orderController');

const BIZ_A = 'FD1';
const BIZ_B = 'FD2';

async function runCall(handler, options = {}) {
  const biz = options.businessId !== undefined ? options.businessId : BIZ_A;
  const req = {
    body: options.body || {},
    query: options.query || {},
    params: options.params || {},
    headers: { 'x-business-id': biz, ...(options.headers || {}) },
    user: options.user !== undefined ? options.user : { id: 1, role: 'Admin', username: 'admin', business_id: biz },
    customer: options.customer || null,
    file: options.file || undefined,
    businessId: biz,
    locationId: options.locationId ?? null,
    locationIds: options.locationIds || undefined,
    locationScope: options.locationScope || (options.locationId ? 'single' : 'all'),
    protocol: 'http',
    get(h) {
      if (String(h).toLowerCase() === 'host') return 'localhost:5000';
      return '';
    },
  };
  let statusCode = 200;
  let body = null;
  const res = {
    status(c) {
      statusCode = c;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };
  await handler(req, res);
  return { status: statusCode, body };
}

async function cleanupTenants() {
  await db.execute(
    'DELETE oi FROM order_items oi INNER JOIN orders o ON o.id = oi.order_id WHERE o.business_id IN (?, ?)',
    [BIZ_A, BIZ_B]
  ).catch(() => {});
  await db.execute(
    'DELETE op FROM order_payments op INNER JOIN orders o ON o.id = op.order_id WHERE o.business_id IN (?, ?)',
    [BIZ_A, BIZ_B]
  ).catch(() => {});
  await db.execute(
    'DELETE oi FROM order_items oi INNER JOIN transactions t ON t.id = oi.order_id WHERE t.business_id IN (?, ?)',
    [BIZ_A, BIZ_B]
  ).catch(() => {});

  const tables = [
    'delivery_orders',
    'delivery_banners',
    'delivery_configurations',
    'delivery_partners',
    'stock_movements',
    'product_locations',
    'category_locations',
    'payment_method_locations',
    'products',
    'categories',
    'payment_methods',
    'orders',
    'transactions',
    'customers',
    'pos_modules',
    'settings',
    'locations',
    'users',
    'businesses',
  ];
  for (const tbl of tables) {
    await db.execute(`DELETE FROM \`${tbl}\` WHERE business_id IN (?, ?)`, [BIZ_A, BIZ_B]).catch(() => {});
  }
}

async function main() {
  console.log('1. Checking DB schemas & static zero-socket constraints...');
  await ensureFloorTableSchema();
  await ensureLocationSchema();
  await ensureCustomerSchema();
  await ensureDeliverySchema();
  await ensureTransactionsSchema();

  // Verify required tables exist and `orders` / `transactions` support 'Delivery'
  const [tblRows] = await db.execute(
    `SELECT TABLE_NAME FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME IN ('delivery_partners', 'delivery_configurations', 'delivery_banners', 'delivery_orders')`
  );
  assert.equal(tblRows.length, 4, 'All 4 Food Delivery tables must exist');

  const [ordCols] = await db.execute(
    `SELECT COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'
        AND COLUMN_NAME IN ('order_type', 'delivery_order_id', 'delivery_partner_id', 'delivery_fee', 'delivery_address')`
  );
  const otCol = ordCols.find((c) => c.COLUMN_NAME === 'order_type');
  assert(otCol && String(otCol.COLUMN_TYPE).includes('Delivery'), 'orders.order_type ENUM must include Delivery');
  assert.equal(ordCols.length, 5, 'orders must have all Delivery columns');

  // Verify NO Socket.IO references exist inside Food Delivery files
  const rootDir = path.join(__dirname, '..', '..');
  const deliveryFiles = [
    path.join(rootDir, 'pos_backend', 'controllers', 'deliveryController.js'),
    path.join(rootDir, 'pos_backend', 'routes', 'deliveryRoutes.js'),
    path.join(rootDir, 'smart_ordering', 'src', 'pages', 'DeliveryHistoryView.jsx'),
    path.join(rootDir, 'pos_frontend', 'lib', 'services', 'delivery_service.dart'),
    path.join(rootDir, 'pos_frontend', 'lib', 'screens', 'delivery_screen.dart'),
  ];
  for (const fp of deliveryFiles) {
    const src = fs.readFileSync(fp, 'utf8');
    assert(!/socket\.io|SocketService|connectTableSocket/i.test(src), `No socket usage allowed in ${path.basename(fp)}`);
  }

  console.log('2. Seeding multi-business / multi-location test fixtures...');
  await cleanupTenants();

  await db.execute("INSERT INTO businesses (business_id, name, status) VALUES (?, 'Food Hub A', 'Active'), (?, 'Food Hub B', 'Active')", [BIZ_A, BIZ_B]);
  const [loc1Res] = await db.execute(
    "INSERT INTO locations (business_id, name, status, is_default) VALUES (?, 'Main Branch', 'Active', 1)",
    [BIZ_A]
  );
  const loc1 = loc1Res.insertId;
  const [loc2Res] = await db.execute(
    "INSERT INTO locations (business_id, name, status, is_default) VALUES (?, 'Airport Branch', 'Active', 0)",
    [BIZ_A]
  );
  const loc2 = loc2Res.insertId;
  const [locBRes] = await db.execute(
    "INSERT INTO locations (business_id, name, status, is_default) VALUES (?, 'Tenant B Branch', 'Active', 1)",
    [BIZ_B]
  );
  const locB = locBRes.insertId;

  await seedDefaultSettingsForLocation(BIZ_A, loc1, db);
  await seedDefaultSettingsForLocation(BIZ_A, loc2, db);
  await seedDefaultSettingsForLocation(BIZ_B, locB, db);

  // Set global tax 5% and enable Smart Ordering Cash & UPI payments on loc1
  await db.execute(
    "UPDATE settings SET setting_value = '5' WHERE business_id = ? AND location_id = ? AND setting_key = 'tax_percentage'",
    [BIZ_A, loc1]
  );
  await db.execute(
    "UPDATE settings SET setting_value = 'false' WHERE business_id = ? AND setting_key = 'register_with_password'",
    [BIZ_A]
  );

  // Seed categories & products scoped to loc1 vs loc2
  const [cat1Res] = await db.execute(
    "INSERT INTO categories (business_id, location_id, name, status) VALUES (?, ?, 'Burgers', 'Active')",
    [BIZ_A, loc1]
  );
  const cat1 = cat1Res.insertId;
  await db.execute('INSERT INTO category_locations (business_id, category_id, location_id, status) VALUES (?, ?, ?, ?)', [BIZ_A, cat1, loc1, 'Active']);

  const [prod1Res] = await db.execute(
    "INSERT INTO products (business_id, location_id, category_id, name, price, stock, status, is_deleted) VALUES (?, ?, ?, 'Spicy Smash Burger', 100.00, 10, 'Active', 0)",
    [BIZ_A, loc1, cat1]
  );
  const prod1 = prod1Res.insertId;
  await db.execute(
    "INSERT INTO product_locations (business_id, product_id, location_id, price, stock, status) VALUES (?, ?, ?, 100.00, 10, 'Active')",
    [BIZ_A, prod1, loc1]
  );

  // Verify exact Category & Product APIs work cleanly for Delivery business/location
  const catRes = await runCall(categoryController.getCategories, {
    query: { status: 'Active', all: 'true', business_id: BIZ_A, location_id: String(loc1) },
    locationId: loc1,
    user: null,
  });
  assert.equal(catRes.status, 200);
  assert(catRes.body.categories.some((c) => Number(c.id) === cat1), 'Exact category API returns Burgers for loc1');

  const prodRes = await runCall(smartOrderController.getSmartOrderProducts, {
    query: { page: '1', limit: '20', business_id: BIZ_A, location_id: String(loc1) },
    locationId: loc1,
    user: null,
  });
  assert.equal(prodRes.status, 200);
  assert(prodRes.body.products.some((p) => Number(p.id) === prod1), 'Exact product API returns Burger for loc1');

  const loc2ProdRes = await runCall(smartOrderController.getSmartOrderProducts, {
    query: { page: '1', limit: '20', business_id: BIZ_A, location_id: String(loc2) },
    locationId: loc2,
    user: null,
  });
  assert.equal(loc2ProdRes.status, 200);
  assert.equal(loc2ProdRes.body.products.some((p) => Number(p.id) === prod1), false, 'loc2 cannot see loc1-only product');

  console.log('3. Verifying mandatory Customer password auth & guest block in Delivery channel...');
  // Missing password must fail on delivery signup even though store QR setting is passwordless
  const badReg = await runCall(customerController.registerCustomer, {
    body: { name: 'Alice', phone: '9000011111', channel: 'delivery', business_id: BIZ_A },
    user: null,
  });
  assert.equal(badReg.status, 400);

  const okReg = await runCall(customerController.registerCustomer, {
    body: {
      name: 'Alice',
      phone: '9000011111',
      dob: '1995-04-12',
      email: 'alice@example.com',
      address: '42 Green Street, Flat 3A',
      password: 'secret123',
      channel: 'delivery',
      business_id: BIZ_A,
    },
    user: null,
  });
  assert.equal(okReg.status, 201);
  assert.equal(okReg.body.customer.address, '42 Green Street, Flat 3A');

  // Phone-only login (missing password) MUST fail in delivery mode!
  const noPwLogin = await runCall(customerController.loginCustomer, {
    body: { phone: '9000011111', name: 'Guest Hack', channel: 'delivery', business_id: BIZ_A },
    user: null,
  });
  assert.equal(noPwLogin.status, 400);

  // Unknown phone cannot auto-register on delivery login!
  const unknownLogin = await runCall(customerController.loginCustomer, {
    body: { phone: '9999988888', name: 'Unregistered', password: 'abcd', channel: 'delivery', business_id: BIZ_A },
    user: null,
  });
  assert.equal(unknownLogin.status, 404);

  const goodLogin = await runCall(customerController.loginCustomer, {
    body: { phone: '9000011111', password: 'secret123', channel: 'delivery', business_id: BIZ_A },
    user: null,
  });
  assert.equal(goodLogin.status, 200);
  const aliceToken = goodLogin.body.token;
  const aliceId = goodLogin.body.customer.id;

  // Register a second customer Bob to verify History isolation
  const bobReg = await runCall(customerController.registerCustomer, {
    body: { name: 'Bob', phone: '9000022222', password: 'bobpass', channel: 'delivery', business_id: BIZ_A },
    user: null,
  });
  assert.equal(bobReg.status, 201);
  const bobToken = bobReg.body.token;

  console.log('4. Verifying Admin Delivery Partners & Delivery Config/Banners...');
  const pCreate = await runCall(deliveryController.createDeliveryPartner, {
    body: { name: 'Rider Ravi', phone: '9811111111', status: 'Active', location_id: loc1 },
    locationId: loc1,
  });
  assert.equal(pCreate.status, 201);
  const raviId = pCreate.body.partner.id;

  const pCreateLoc2 = await runCall(deliveryController.createDeliveryPartner, {
    body: { name: 'Airport Rider', phone: '9822222222', status: 'Active', location_id: loc2 },
    locationId: loc2,
  });
  assert.equal(pCreateLoc2.status, 201);
  const airportPartnerId = pCreateLoc2.body.partner.id;

  // Admin Delivery Config (fee 30.00, no background image column)
  const cfgSave = await runCall(deliveryController.saveAdminDeliveryConfig, {
    body: {
      location_id: loc1,
      delivery_fee: 30,
      heading_1: 'Hot & Fresh',
      color_1: '#111827',
      heading_2: 'At Your Door',
      color_2: '#16a34a',
      product_layout: 'layout_1',
    },
    locationId: loc1,
  });
  assert.equal(cfgSave.status, 200);
  assert.equal(cfgSave.body.config.delivery_fee, 30);

  const logoUp = await runCall(deliveryController.uploadDeliveryLogo, {
    file: { filename: 'del-logo.png' },
    body: { location_id: loc1 },
    locationId: loc1,
  });
  assert.equal(logoUp.status, 200);

  const banUp = await runCall(deliveryController.uploadDeliveryBanner, {
    file: { filename: 'del-banner.jpg' },
    body: { location_id: loc1, title: 'Free Dessert', display_order: '1', is_active: 'true' },
    locationId: loc1,
  });
  assert.equal(banUp.status, 201);

  const pubCfg = await runCall(deliveryController.getDeliveryPublicConfig, {
    query: { business_id: BIZ_A, location_id: String(loc1) },
    locationId: loc1,
    user: null,
  });
  assert.equal(pubCfg.status, 200);
  assert.equal(pubCfg.body.config.delivery_fee, 30);
  assert(pubCfg.body.logo_url.includes('del-logo.png'));
  assert.equal(pubCfg.body.banners.length, 1);

  console.log('5. Verifying Customer order placement -> `delivery_orders` ONLY (`Pending`)...');
  // Unauthenticated checkout blocked (no guest checkout)
  const unauthOrder = await runCall(deliveryController.placeDeliveryOrder, {
    body: {
      items: [{ product_id: prod1, product_name: 'Spicy Smash Burger', price: 100, quantity: 2 }],
      delivery_address: '42 Green Street',
      payment_method: 'Cash',
    },
    locationId: loc1,
    user: null,
  });
  assert.equal(unauthOrder.status, 401);

  const placeRes = await runCall(deliveryController.placeDeliveryOrder, {
    headers: { authorization: `Bearer ${aliceToken}`, 'x-business-id': BIZ_A },
    body: {
      items: [{ product_id: prod1, product_name: 'Spicy Smash Burger', price: 100, quantity: 2 }],
      delivery_address: '42 Green Street, Flat 3A',
      payment_method: 'Cash',
    },
    locationId: loc1,
    user: null,
  });
  assert.equal(placeRes.status, 201);
  const delOrd = placeRes.body.order;
  assert.equal(delOrd.delivery_status, 'Pending');
  assert.equal(delOrd.payment_status, 'Pending');
  assert.equal(delOrd.subtotal, 200);
  assert.equal(delOrd.tax_amount, 10);
  assert.equal(delOrd.delivery_fee, 30);
  assert.equal(delOrd.grand_total, 240);

  // Confirm NOTHING entered `orders` or `transactions` yet!
  const [prematureOrders] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [BIZ_A]);
  const [prematureTx] = await db.execute('SELECT id FROM transactions WHERE business_id = ?', [BIZ_A]);
  assert.equal(prematureOrders.length, 0, 'Pending delivery order must NOT exist in orders');
  assert.equal(prematureTx.length, 0, 'Pending delivery order must NOT exist in transactions');

  // Insert a scheduled order to verify POS Delivery excludes scheduled orders
  await db.execute(
    `INSERT INTO delivery_orders
      (order_number, business_id, location_id, customer_id, order_items, subtotal, delivery_fee, grand_total, delivery_address, payment_method, payment_status, delivery_status, is_scheduled)
     VALUES ('DL-SCHED-1', ?, ?, ?, '[]', 100, 0, 100, 'Later St', 'Cash', 'Pending', 'Pending', 1)`,
    [BIZ_A, loc1, aliceId]
  );

  // Customer history isolation: Alice sees 2 (or 1 active + sched), Bob sees 0
  const aliceHist = await runCall(deliveryController.getCustomerDeliveryOrders, {
    headers: { authorization: `Bearer ${aliceToken}`, 'x-business-id': BIZ_A },
    query: { business_id: BIZ_A, location_id: String(loc1) },
    locationId: loc1,
    user: null,
  });
  assert(aliceHist.body.orders.some((o) => o.id === delOrd.id));

  const bobHist = await runCall(deliveryController.getCustomerDeliveryOrders, {
    headers: { authorization: `Bearer ${bobToken}`, 'x-business-id': BIZ_A },
    query: { business_id: BIZ_A, location_id: String(loc1) },
    locationId: loc1,
    user: null,
  });
  assert.equal(bobHist.body.orders.length, 0, 'Bob must not see Alice delivery orders');

  console.log('6. Verifying POS Delivery management, Partner isolation & Status Lifecycle -> Completed -> Sales History...');
  const posList1 = await runCall(deliveryController.getPosDeliveryOrders, {
    query: { business_id: BIZ_A, location_id: String(loc1) },
    locationId: loc1,
  });
  assert.equal(posList1.status, 200);
  assert.equal(posList1.body.orders.length, 1, 'Scheduled order excluded; only 1 active unscheduled delivery order shown');

  // Cannot advance without assigning a partner first
  const failAdvance = await runCall(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrd.id) },
    body: { delivery_status: 'Accepted' },
    locationId: loc1,
  });
  assert.equal(failAdvance.status, 400);

  // Cannot assign partner from loc2
  const failCrossPartner = await runCall(deliveryController.assignDeliveryPartner, {
    params: { id: String(delOrd.id) },
    body: { delivery_partner_id: airportPartnerId },
    locationId: loc1,
  });
  assert.equal(failCrossPartner.status, 404);

  // Assign Ravi (loc1 partner)
  const okAssign = await runCall(deliveryController.assignDeliveryPartner, {
    params: { id: String(delOrd.id) },
    body: { delivery_partner_id: raviId },
    locationId: loc1,
  });
  assert.equal(okAssign.status, 200);
  assert.equal(okAssign.body.order.delivery_partner_id, raviId);
  assert.equal(okAssign.body.order.partner_name, 'Rider Ravi');

  // Advance Accepted -> Started -> OutForDelivery
  for (const nextSt of ['Accepted', 'Started', 'OutForDelivery']) {
    const stepRes = await runCall(deliveryController.updateDeliveryOrderStatus, {
      params: { id: String(delOrd.id) },
      body: { delivery_status: nextSt },
      locationId: loc1,
    });
    assert.equal(stepRes.status, 200);
    assert.equal(stepRes.body.order.delivery_status, nextSt);
  }

  // Backward transition blocked
  const backRes = await runCall(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrd.id) },
    body: { delivery_status: 'Started' },
    locationId: loc1,
  });
  assert.equal(backRes.status, 400);

  // Still not in `orders` while OutForDelivery!
  const [stillNone] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [BIZ_A]);
  assert.equal(stillNone.length, 0);

  // Complete order -> creates single main order + disappears from active POS list
  const compRes1 = await runCall(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrd.id) },
    body: { delivery_status: 'Completed' },
    locationId: loc1,
  });
  assert.equal(compRes1.status, 200);
  assert.equal(compRes1.body.order.delivery_status, 'Completed');
  assert.equal(compRes1.body.order.payment_status, 'Paid');
  assert(compRes1.body.main_order_id > 0);

  // Idempotent second completion call -> returns same main_order_id without duplicating `orders` row or double stock deduction
  const compRes2 = await runCall(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(delOrd.id) },
    body: { delivery_status: 'Completed' },
    locationId: loc1,
  });
  assert.equal(compRes2.status, 200);
  assert.equal(compRes2.body.main_order_id, compRes1.body.main_order_id);

  const [mainOrdRows] = await db.execute('SELECT * FROM orders WHERE business_id = ?', [BIZ_A]);
  assert.equal(mainOrdRows.length, 1, 'Exactly one main orders row created');
  assert.equal(mainOrdRows[0].order_type, 'Delivery');
  assert.equal(mainOrdRows[0].order_status, 'Completed');
  assert.equal(Number(mainOrdRows[0].delivery_order_id), delOrd.id);
  assert.equal(Number(mainOrdRows[0].delivery_partner_id), raviId);

  // Verify stock deducted ONCE (10 - 2 = 8)
  const [[plRow]] = await db.execute(
    'SELECT stock FROM product_locations WHERE product_id = ? AND location_id = ?',
    [prod1, loc1]
  );
  assert.equal(Number(plRow.stock), 8, 'Location stock must be deducted once on Completed');

  // Verify completed order disappeared from POS Delivery list
  const posListAfter = await runCall(deliveryController.getPosDeliveryOrders, {
    query: { business_id: BIZ_A, location_id: String(loc1) },
    locationId: loc1,
  });
  assert.equal(posListAfter.body.orders.length, 0, 'Completed order removed from active POS Delivery page');

  // Verify completed order appears in Sales History (`orderController.getOrders`) with partner details
  const salesRes = await runCall(orderController.getOrders, {
    query: { business_id: BIZ_A, location_id: String(loc1), status: 'Completed' },
    locationId: loc1,
  });
  assert.equal(salesRes.status, 200);
  assert.equal(salesRes.body.orders.length, 1);
  assert.equal(salesRes.body.orders[0].order_type, 'Delivery');
  assert.equal(salesRes.body.orders[0].delivery_partner_name, 'Rider Ravi');

  console.log('7. Verifying Cancel & Delete flows...');
  const place2 = await runCall(deliveryController.placeDeliveryOrder, {
    headers: { authorization: `Bearer ${aliceToken}`, 'x-business-id': BIZ_A },
    body: {
      items: [{ product_id: prod1, product_name: 'Spicy Smash Burger', price: 100, quantity: 1 }],
      delivery_address: '42 Green Street',
      payment_method: 'Cash',
    },
    locationId: loc1,
    user: null,
  });
  const ord2Id = place2.body.order.id;
  const cancelRes = await runCall(deliveryController.updateDeliveryOrderStatus, {
    params: { id: String(ord2Id) },
    body: { delivery_status: 'Cancelled' },
    locationId: loc1,
  });
  assert.equal(cancelRes.status, 200);

  const [ordersAfterCancel] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [BIZ_A]);
  assert.equal(ordersAfterCancel.length, 1, 'Cancelled delivery order must NOT create a main orders row');

  const delRes = await runCall(deliveryController.deleteDeliveryOrder, {
    params: { id: String(ord2Id) },
    locationId: loc1,
  });
  assert.equal(delRes.status, 200);

  await cleanupTenants();
  console.log('ALL FOOD DELIVERY E2E VERIFICATIONS PASSED.');
}

main()
  .catch((err) => {
    console.error('Food Delivery E2E verification failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.end().catch(() => {});
  });
