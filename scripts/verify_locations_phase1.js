/**
 * Comprehensive Phase 1 Multi-Location Integration & Authorization Test Suite.
 *
 * Spins up a real Express + Socket.IO server backed by MySQL with all production
 * middlewares (`requireBusinessId`, `requireLocationId`, JWT auth, controllers)
 * on isolated test tenants `L91` and `L92`, then verifies:
 *  1. 4-location CRUD, default uniqueness, active/inactive toggle, tenant isolation
 *  2. Multi-location (all 4) vs subset (3) assignment & filtering across catalog & CRM
 *  3. Per-location single-location hardware/operational constraints (Primary terminal, printers, floors/tables, settings, modules, commission config)
 *  4. Staff RBAC location enforcement (403 on unassigned, filtered `'all'`, Socket.IO room isolation)
 *  5. Transactional shift isolation, order/refund isolation, dashboard, analytics, reports
 *  6. Legacy POS (`terminal_id`) & Smart Ordering (`table_id`) backward compatibility without `X-Location-Id`
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const express = require('express');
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
const { requireBusinessId } = require('../middleware/requireBusinessId');
const { requireLocationId } = require('../middleware/requireLocationId');

const locationRoutes = require('../routes/locationRoutes');
const categoryRoutes = require('../routes/categoryRoutes');
const productRoutes = require('../routes/productRoutes');
const modifierRoutes = require('../routes/modifierRoutes');
const modifierSetRoutes = require('../routes/modifierSetRoutes');
const couponRoutes = require('../routes/couponRoutes');
const taxRoutes = require('../routes/taxRoutes');
const paymentMethodRoutes = require('../routes/paymentMethodRoutes');
const printerGroupRoutes = require('../routes/printerGroupRoutes');
const printerRoutes = require('../routes/printerRoutes');
const terminalRoutes = require('../routes/terminalRoutes');
const floorRoutes = require('../routes/floorRoutes');
const tableRoutes = require('../routes/tableRoutes');
const settingsRoutes = require('../routes/settingsRoutes');
const accountRoutes = require('../routes/accountRoutes');
const userRoutes = require('../routes/userRoutes');
const customerRoutes = require('../routes/customerRoutes');
const salesCommissionRoutes = require('../routes/salesCommissionRoutes');
const cashFloatRoutes = require('../routes/cashFloatRoutes');
const orderRoutes = require('../routes/orderRoutes');
const dashboardRoutes = require('../routes/dashboardRoutes');
const analyticsRoutes = require('../routes/analyticsRoutes');
const reportRoutes = require('../routes/reportRoutes');
const smartOrderRoutes = require('../routes/smartOrderRoutes');

const BIZ_A = 'L91';
const BIZ_B = 'L92';
const ADMIN_A_ID = 989101;
const ADMIN_B_ID = 989201;

const JWT_SECRET = process.env.JWT_SECRET || 'your_fallback_secret_here';

function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function cleanupTenants() {
  const tables = [
    'order_commissions',
    'order_refund_payments',
    'order_refunds',
    'order_payments',
    'sales_coupon_details',
    'kitchen_print_batches',
    'order_kitchen_items',
    'kitchen_tickets',
    'dynamic_qr_tokens',
    'stock_movements',
    'customer_credit_transactions',
    'orders',
    'transactions',
    'cash_float_transactions',
    'cash_shifts',
    'printers',
    'printer_group_locations',
    'printer_groups',
    'commission_group_products',
    'commission_group_categories',
    'commission_group_locations',
    'user_commission_groups',
    'commission_groups',
    'sales_commission_configs',
    'modifier_set_products',
    'modifier_set_modifiers',
    'modifier_set_locations',
    'modifier_sets',
    'modifier_locations',
    'modifiers',
    'product_locations',
    'products',
    'category_locations',
    'categories',
    'coupon_locations',
    'coupons',
    'tax_group_taxes',
    'tax_group_locations',
    'tax_groups',
    'tax_locations',
    'taxes',
    'payment_method_locations',
    'payment_methods',
    'customer_locations',
    'customers',
    'smart_order_image_locations',
    'smart_order_images',
    'tables',
    'floors',
    'terminals',
    'user_locations',
    'pos_modules',
    'settings',
    'locations',
    'users',
    'businesses',
  ];

  await db.execute('DELETE oi FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.business_id IN (?, ?)', [BIZ_A, BIZ_B]).catch(() => {});
  await db.execute('DELETE oi FROM order_items oi JOIN transactions t ON t.id = oi.order_id WHERE t.business_id IN (?, ?)', [BIZ_A, BIZ_B]).catch(() => {});
  for (const tbl of tables) {
    await db.execute(`DELETE FROM \`${tbl}\` WHERE business_id IN (?, ?)`, [BIZ_A, BIZ_B]).catch(() => {});
  }
}

async function apiCall(baseUrl, method, urlPath, { token = null, locationId = undefined, body = undefined } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (locationId !== undefined && locationId !== null) headers['X-Location-Id'] = String(locationId);
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_) {
    json = { raw: text };
  }
  return { status: res.status, data: json };
}

function connectSocket(url, auth) {
  return new Promise((resolve, reject) => {
    const s = ioClient(url, {
      transports: ['websocket'],
      reconnection: false,
      auth,
    });
    const timer = setTimeout(() => {
      s.close();
      reject(new Error('Socket connect timeout'));
    }, 4000);
    s.on('connect', () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.on('connect_error', (err) => {
      clearTimeout(timer);
      s.close();
      reject(err);
    });
  });
}

async function run() {
  let httpServer = null;
  const openSockets = [];

  try {
    console.log('🚀 Starting Phase 1 Multi-Location E2E Verification Suite...');

    await ensureSchema.ensureDashboardSchema();
    await ensureSchema.ensureTerminalPortalSchema();
    await ensureSchema.ensureFloorTableSchema();
    await ensureSchema.ensureCustomerSchema();
    await ensureSchema.ensurePaymentMethodsSchema();
    await ensureSchema.ensureCashFloatSchema();
    await ensureSchema.ensureCouponSchema();
    await ensureSchema.ensureStockManagementSchema();
    await ensureSchema.ensurePrintersSchema();
    await ensureSchema.ensurePrinterGroupsSchema();
    await ensureSchema.ensureMultiTaxSchema();
    await ensureSchema.ensureModifierSetsSchema();
    await ensureSchema.ensureSalesCommissionSchema();
    await ensureSchema.ensureTransactionsSchema();
    await ensureSchema.ensureBusinessModulesSchema();
    await ensureSchema.ensureLocationSchema();

    await cleanupTenants();

    // Seed isolated test businesses & admin users
    await db.execute(
      `INSERT INTO businesses (
         business_id, company_name, owner_name, email, status
       ) VALUES
         (?, 'Phase1 Bistro L91', 'Owner L91', 'l91@example.com', 'Active'),
         (?, 'Phase1 Bistro L92', 'Owner L92', 'l92@example.com', 'Active')`,
      [BIZ_A, BIZ_B]
    );
    await db.execute(
      `UPDATE locations
          SET module_dine_in = 1, module_quick_sale = 1, module_analytics_dashboard = 1, module_printers = 1,
              module_barcode = 1, module_stock_management = 1, module_smart_ordering = 1, module_sales_commission = 1
        WHERE business_id IN (?, ?)`,
      [BIZ_A, BIZ_B]
    );
    await db.execute(
      `INSERT INTO users (id, business_id, company_name, username, email, password, role)
       VALUES
         (?, ?, 'Phase1 Bistro L91', 'admin_l91', 'admin_l91@example.com', '$2a$10$hashhashhash', 'Admin'),
         (?, ?, 'Phase1 Bistro L92', 'admin_l92', 'admin_l92@example.com', '$2a$10$hashhashhash', 'Admin')`,
      [ADMIN_A_ID, BIZ_A, ADMIN_B_ID, BIZ_B]
    );

    const adminTokenA = jwt.sign({ id: ADMIN_A_ID, business_id: BIZ_A, username: 'admin_l91', role: 'Admin' }, JWT_SECRET);
    const adminTokenB = jwt.sign({ id: ADMIN_B_ID, business_id: BIZ_B, username: 'admin_l92', role: 'Admin' }, JWT_SECRET);

    // Mount real production Express routes on ephemeral port
    const app = express();
    app.use(express.json());
    app.use('/api/locations', requireBusinessId, locationRoutes);
    app.use('/api/categories', requireBusinessId, requireLocationId, categoryRoutes);
    app.use('/api/products', requireBusinessId, requireLocationId, productRoutes);
    app.use('/api/modifiers', requireBusinessId, requireLocationId, modifierRoutes);
    app.use('/api/modifier-sets', requireBusinessId, requireLocationId, modifierSetRoutes);
    app.use('/api/coupons', requireBusinessId, requireLocationId, couponRoutes);
    app.use('/api/taxes', requireBusinessId, requireLocationId, taxRoutes);
    app.use('/api/payment-methods', requireBusinessId, requireLocationId, paymentMethodRoutes);
    app.use('/api/printer-groups', requireBusinessId, requireLocationId, printerGroupRoutes);
    app.use('/api/printers', requireBusinessId, requireLocationId, printerRoutes);
    app.use('/api/terminals', requireBusinessId, requireLocationId, terminalRoutes);
    app.use('/api/floors', requireBusinessId, requireLocationId, floorRoutes);
    app.use('/api/tables', requireBusinessId, requireLocationId, tableRoutes);
    app.use('/api/settings', requireBusinessId, requireLocationId, settingsRoutes);
    app.use('/api/account', requireBusinessId, requireLocationId, accountRoutes);
    app.use('/api/users', requireBusinessId, requireLocationId, userRoutes);
    app.use('/api/customers', requireBusinessId, requireLocationId, customerRoutes);
    app.use('/api/sales-commission', requireBusinessId, requireLocationId, salesCommissionRoutes);
    app.use('/api/cash-float', requireBusinessId, requireLocationId, cashFloatRoutes);
    app.use('/api/orders', requireBusinessId, requireLocationId, orderRoutes);
    app.use('/api/dashboard', requireBusinessId, requireLocationId, dashboardRoutes);
    app.use('/api/analytics', requireBusinessId, requireLocationId, analyticsRoutes);
    app.use('/api/reports', requireBusinessId, requireLocationId, reportRoutes);
    app.use('/api/smart-order', requireBusinessId, requireLocationId, smartOrderRoutes);

    httpServer = http.createServer(app);
    socketLayer.init(httpServer);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

    // ───────────────────────────────────────────────────────────────────────────
    // 1. Business Location CRUD & Creation of 4 Locations
    // ───────────────────────────────────────────────────────────────────────────
    const initLocsRes = await apiCall(baseUrl, 'GET', '/api/locations', { token: adminTokenA });
    assert.strictEqual(initLocsRes.status, 200);
    assert.strictEqual(initLocsRes.data.locations.length, 1, 'Expected auto-provisioned Main Location');
    const L1 = initLocsRes.data.locations[0].id;
    assert.strictEqual(initLocsRes.data.locations[0].is_default, true);

    const locBRes = await apiCall(baseUrl, 'GET', '/api/locations', { token: adminTokenB });
    assert.strictEqual(locBRes.status, 200);
    const L_BIZ_B = locBRes.data.locations[0].id;

    const createLoc = async (code, name) => {
      const r = await apiCall(baseUrl, 'POST', '/api/locations', {
        token: adminTokenA,
        body: { location_code: code, name, phone: '9000011111', address: `${name} Street` },
      });
      assert.strictEqual(r.status, 201, `Create location ${name} failed: ${JSON.stringify(r.data)}`);
      return r.data.location.id;
    };
    const L2 = await createLoc('BR2', 'North Branch');
    const L3 = await createLoc('BR3', 'Airport Kiosk');
    const L4 = await createLoc('BR4', 'Westside Mall');
    const ALL4 = [L1, L2, L3, L4];

    // Duplicate location code rejected
    const dupLoc = await apiCall(baseUrl, 'POST', '/api/locations', {
      token: adminTokenA,
      body: { location_code: 'BR2', name: 'Another Name' },
    });
    assert.strictEqual(dupLoc.status, 409, 'Duplicate location_code must return 409');

    // Cross-tenant location access blocked
    const crossLocGet = await apiCall(baseUrl, 'GET', `/api/locations/${L_BIZ_B}`, { token: adminTokenA });
    assert.ok(crossLocGet.status === 403 || crossLocGet.status === 404, 'Cross-business location fetch must fail');

    // Set default switch & restore
    const setDef2 = await apiCall(baseUrl, 'PATCH', `/api/locations/${L2}/default`, { token: adminTokenA });
    assert.strictEqual(setDef2.status, 200);
    const getL2Def = await apiCall(baseUrl, 'GET', `/api/locations/${L2}`, { token: adminTokenA });
    assert.strictEqual(getL2Def.data.location.is_default, true);
    const setDef1 = await apiCall(baseUrl, 'PATCH', `/api/locations/${L1}/default`, { token: adminTokenA });
    assert.strictEqual(setDef1.status, 200);

    // Status toggle inactive -> active
    const deactL4 = await apiCall(baseUrl, 'PATCH', `/api/locations/${L4}/status`, { token: adminTokenA, body: { status: 'Inactive' } });
    assert.strictEqual(deactL4.status, 200);
    const actL4 = await apiCall(baseUrl, 'PATCH', `/api/locations/${L4}/status`, { token: adminTokenA, body: { status: 'Active' } });
    assert.strictEqual(actL4.status, 200);
    console.log('✅ 1. Business Location CRUD (4 branches, default switching, toggles, tenant isolation) passed');

    // ───────────────────────────────────────────────────────────────────────────
    // 2. Multi-Location Assignment Across 4 Locations & Dynamic Filtering
    // ───────────────────────────────────────────────────────────────────────────
    const catRes = await apiCall(baseUrl, 'POST', '/api/categories', {
      token: adminTokenA,
      locationId: 'all',
      body: { name: 'All4 Signature', status: 'Active', location_ids: ALL4 },
    });
    assert.strictEqual(catRes.status, 201, JSON.stringify(catRes.data));
    const catId = catRes.data.category.id;
    assert.strictEqual(catRes.data.category.location_ids.length, 4);

    const modRes = await apiCall(baseUrl, 'POST', '/api/modifiers', {
      token: adminTokenA,
      locationId: 'all',
      body: { name: 'All4 Truffle Dip', price: 25, status: 'Active', location_ids: ALL4 },
    });
    assert.strictEqual(modRes.status, 201, JSON.stringify(modRes.data));
    const modId = modRes.data.modifier.id;
    assert.strictEqual(modRes.data.modifier.location_ids.length, 4);

    const prodRes = await apiCall(baseUrl, 'POST', '/api/products', {
      token: adminTokenA,
      locationId: 'all',
      body: {
        name: 'All4 Burger',
        category_id: catId,
        price: 100,
        sku: 'L91-BURGER',
        stock: 50,
        track_stock: true,
        status: 'Active',
        location_ids: ALL4,
      },
    });
    assert.strictEqual(prodRes.status, 201, JSON.stringify(prodRes.data));
    const prodId = prodRes.data.product.id;
    assert.strictEqual(prodRes.data.product.location_ids.length, 4);

    // Product assigned only to L2 (to verify positive isolation)
    const prodL2Only = await apiCall(baseUrl, 'POST', '/api/products', {
      token: adminTokenA,
      locationId: L2,
      body: {
        name: 'North Exclusive Wrap',
        category_id: catId,
        price: 225,
        sku: 'L91-WRAP-L2',
        status: 'Active',
        location_ids: [L2],
      },
    });
    assert.strictEqual(prodL2Only.status, 201);
    const prodL2Id = prodL2Only.data.product.id;

    // Modifier Set assigned to ALL 4
    const modSetRes = await apiCall(baseUrl, 'POST', '/api/modifier-sets', {
      token: adminTokenA,
      locationId: 'all',
      body: {
        name: 'All4 Sauces',
        status: 'Active',
        min_selection: 0,
        max_selection: 1,
        product_ids: [prodId],
        modifier_ids: [modId],
        location_ids: ALL4,
      },
    });
    assert.strictEqual(modSetRes.status, 201, JSON.stringify(modSetRes.data));

    // Coupon assigned to ALL 4
    const coupRes = await apiCall(baseUrl, 'POST', '/api/coupons', {
      token: adminTokenA,
      locationId: 'all',
      body: {
        coupon_name: 'All4 10 Off',
        coupon_code: 'L91ALL4',
        coupon_type: 'Discount',
        discount_type: 'fixed',
        discount_value: 10,
        min_purchase_amount: 10,
        min_quantity: 1,
        total_quantity: 100,
        start_date: '2025-01-01',
        end_date: '2029-12-31',
        start_time: '00:00:00',
        end_time: '23:59:59',
        status: 'Active',
        location_ids: ALL4,
      },
    });
    assert.strictEqual(coupRes.status, 201, JSON.stringify(coupRes.data));
    const coupId = coupRes.data.coupon.id;

    // Tax + TaxGroup + PaymentMethod + PrinterGroup + Customer all on 4 locations
    const taxRes = await apiCall(baseUrl, 'POST', '/api/taxes', {
      token: adminTokenA,
      locationId: 'all',
      body: { name: 'GST 5', percentage: 5, status: 'Active', location_ids: ALL4 },
    });
    assert.strictEqual(taxRes.status, 201, JSON.stringify(taxRes.data));
    const taxId = taxRes.data.tax.id;

    const tgRes = await apiCall(baseUrl, 'POST', '/api/taxes/groups', {
      token: adminTokenA,
      locationId: 'all',
      body: { name: 'All4 Tax Group', status: 'Active', tax_ids: [taxId], location_ids: ALL4 },
    });
    assert.strictEqual(tgRes.status, 201, JSON.stringify(tgRes.data));

    const pmRes = await apiCall(baseUrl, 'POST', '/api/payment-methods', {
      token: adminTokenA,
      locationId: 'all',
      body: { name: 'All4 Wallet', code: 'l91wallet', available_in: 'POS', is_enabled: 1, location_ids: ALL4 },
    });
    assert.strictEqual(pmRes.status, 201, JSON.stringify(pmRes.data));

    const pgRes = await apiCall(baseUrl, 'POST', '/api/printer-groups', {
      token: adminTokenA,
      locationId: 'all',
      body: { name: 'All4 Kitchen', assignment_type: 'Category', category_ids: [catId], location_ids: ALL4 },
    });
    assert.strictEqual(pgRes.status, 201, JSON.stringify(pgRes.data));
    const pgId = pgRes.data.printer_group.id;

    const custRes = await apiCall(baseUrl, 'POST', '/api/customers/add', {
      token: adminTokenA,
      locationId: 'all',
      body: { business_id: BIZ_A, name: 'VIP Alice', phone: '9888877777', email: 'alice_l91@example.com', location_ids: ALL4 },
    });
    assert.strictEqual(custRes.status, 201, JSON.stringify(custRes.data));
    const custId = custRes.data.customer.id;

    // Verify presence across EVERY single one of the 4 locations + 'all'
    for (const locCheck of [...ALL4, 'all']) {
      const pGet = await apiCall(baseUrl, 'GET', '/api/products?all=true', { token: adminTokenA, locationId: locCheck });
      assert.strictEqual(pGet.status, 200);
      assert.ok(pGet.data.products.some((p) => p.id === prodId), `Product missing in location ${locCheck}`);

      const cGet = await apiCall(baseUrl, 'GET', '/api/categories?all=true', { token: adminTokenA, locationId: locCheck });
      assert.ok(cGet.data.categories.some((c) => c.id === catId), `Category missing in location ${locCheck}`);

      const mGet = await apiCall(baseUrl, 'GET', '/api/modifiers', { token: adminTokenA, locationId: locCheck });
      assert.ok(mGet.data.modifiers.some((m) => m.id === modId), `Modifier missing in location ${locCheck}`);

      const cpGet = await apiCall(baseUrl, 'GET', '/api/coupons', { token: adminTokenA, locationId: locCheck });
      assert.ok(cpGet.data.coupons.some((c) => c.id === coupId), `Coupon missing in location ${locCheck}`);

      const custGet = await apiCall(baseUrl, 'GET', '/api/customers/all', { token: adminTokenA, locationId: locCheck });
      assert.ok(custGet.data.customers.some((c) => c.id === custId), `Customer missing in location ${locCheck}`);
    }

    // Search filter isolation for L2-only product
    const searchL1 = await apiCall(baseUrl, 'GET', '/api/products?search=North%20Exclusive', { token: adminTokenA, locationId: L1 });
    assert.strictEqual(searchL1.data.products.length, 0, 'L2-only product leaked into L1 search');
    const searchL2 = await apiCall(baseUrl, 'GET', '/api/products?search=North%20Exclusive', { token: adminTokenA, locationId: L2 });
    assert.strictEqual(searchL2.data.products.length, 1, 'L2-only product missing in L2 search');

    // Remove L4 from All4 Burger -> should stay in L1, L2, L3 and disappear from L4
    const updProd = await apiCall(baseUrl, 'PUT', `/api/products/${prodId}`, {
      token: adminTokenA,
      locationId: L1,
      body: {
        name: 'All4 Burger',
        category_id: catId,
        price: 100,
        sku: 'L91-BURGER',
        stock: 50,
        track_stock: true,
        status: 'Active',
        location_ids: [L1, L2, L3],
      },
    });
    assert.strictEqual(updProd.status, 200);
    for (const locCheck of [L1, L2, L3, 'all']) {
      const pGet = await apiCall(baseUrl, 'GET', '/api/products?all=true', { token: adminTokenA, locationId: locCheck });
      assert.ok(pGet.data.products.some((p) => p.id === prodId), `Burger should still appear in ${locCheck}`);
    }
    const pGetL4 = await apiCall(baseUrl, 'GET', '/api/products?all=true', { token: adminTokenA, locationId: L4 });
    assert.ok(!pGetL4.data.products.some((p) => p.id === prodId), 'Burger should no longer appear in L4');
    console.log('✅ 2. 4-location assignment & dynamic unassignment isolation passed across catalog, tax, coupons & CRM');

    // ───────────────────────────────────────────────────────────────────────────
    // 3. Per-Location Terminals, Printers, Tables, Settings & Commission Config
    // ───────────────────────────────────────────────────────────────────────────
    const termPrim = {};
    for (const [idx, loc] of ALL4.entries()) {
      const tRes = await apiCall(baseUrl, 'POST', '/api/terminals', {
        token: adminTokenA,
        locationId: loc,
        body: {
          location_id: loc,
          terminal_name: `L${idx + 1} Primary`,
          terminal_code: `L91P${idx + 1}`,
          terminal_type: 'Primary',
          status: 'Active',
        },
      });
      assert.strictEqual(tRes.status, 201, `Primary terminal for loc ${loc} failed: ${JSON.stringify(tRes.data)}`);
      termPrim[loc] = tRes.data.terminal.id;
    }

    // 2nd Primary terminal inside L1 must fail 409
    const dupPrim = await apiCall(baseUrl, 'POST', '/api/terminals', {
      token: adminTokenA,
      locationId: L1,
      body: {
        location_id: L1,
        terminal_name: 'L1 Second Primary',
        terminal_code: 'L91P1B',
        terminal_type: 'Primary',
        status: 'Active',
      },
    });
    assert.strictEqual(dupPrim.status, 409, '2nd Primary in same location must return 409');

    // Printer L1 & Printer L2 isolation
    const pr1 = await apiCall(baseUrl, 'POST', '/api/printers', {
      token: adminTokenA,
      locationId: L1,
      body: {
        location_id: L1,
        printer_name: 'Kitchen L1',
        connection_type: 'lan',
        ip_address: '192.168.91.10',
        port: 9100,
        printer_group_ids: [pgId],
      },
    });
    assert.strictEqual(pr1.status, 201, JSON.stringify(pr1.data));

    const pr1Get = await apiCall(baseUrl, 'GET', '/api/printers', { token: adminTokenA, locationId: L1 });
    assert.strictEqual(pr1Get.data.printers.length, 1);
    const pr2Get = await apiCall(baseUrl, 'GET', '/api/printers', { token: adminTokenA, locationId: L2 });
    assert.strictEqual(pr2Get.data.printers.length, 0);

    // Floors & Tables in L1 vs L2 (QR URL stays unchanged ?tableId=&business_id=)
    const fl1 = await apiCall(baseUrl, 'POST', '/api/floors', {
      token: adminTokenA,
      locationId: L1,
      body: { name: 'Floor L1', location_id: L1 },
    });
    assert.strictEqual(fl1.status, 201);
    const tb1 = await apiCall(baseUrl, 'POST', '/api/tables', {
      token: adminTokenA,
      locationId: L1,
      body: { floor_id: fl1.data.floor.id, table_name: 'T1-A', pax: 4 },
    });
    assert.strictEqual(tb1.status, 201);
    assert.ok(tb1.data.table.qr_url.includes(`/?tableId=${tb1.data.table.id}&business_id=${BIZ_A}`));

    const fl2 = await apiCall(baseUrl, 'POST', '/api/floors', {
      token: adminTokenA,
      locationId: L2,
      body: { name: 'Floor L2', location_id: L2 },
    });
    assert.strictEqual(fl2.status, 201);
    const tb2 = await apiCall(baseUrl, 'POST', '/api/tables', {
      token: adminTokenA,
      locationId: L2,
      body: { floor_id: fl2.data.floor.id, table_name: 'T2-A', pax: 2 },
    });
    assert.strictEqual(tb2.status, 201);

    // Cross-location table/floor rejected
    const badCrossTable = await apiCall(baseUrl, 'POST', '/api/tables', {
      token: adminTokenA,
      locationId: L1,
      body: { floor_id: fl2.data.floor.id, table_name: 'BadCross' },
    });
    assert.strictEqual(badCrossTable.status, 400);

    // Per-location Settings, Modules, Commission Config isolation
    const setL2 = await apiCall(baseUrl, 'POST', '/api/settings', {
      token: adminTokenA,
      locationId: L2,
      body: { setting_key: 'tax_percentage', setting_value: '12.5' },
    });
    assert.strictEqual(setL2.status, 200, JSON.stringify(setL2.data));
    const getSetL1 = await apiCall(baseUrl, 'GET', '/api/settings', { token: adminTokenA, locationId: L1 });
    assert.notStrictEqual(String(getSetL1.data.tax_percentage), '12.5', 'L2 settings leaked into L1');

    const modL1On = await apiCall(baseUrl, 'PUT', '/api/account/modules', {
      token: adminTokenA,
      locationId: L1,
      body: { location_id: L1, module_sales_commission: true, module_dine_in: true, module_printers: true },
    });
    assert.strictEqual(modL1On.status, 200, JSON.stringify(modL1On.data));
    const modL2Off = await apiCall(baseUrl, 'PUT', '/api/account/modules', {
      token: adminTokenA,
      locationId: L2,
      body: { location_id: L2, module_sales_commission: false, module_dine_in: false },
    });
    assert.strictEqual(modL2Off.status, 200, JSON.stringify(modL2Off.data));
    const getModL1 = await apiCall(baseUrl, 'GET', '/api/account/modules', { token: adminTokenA, locationId: L1 });
    assert.strictEqual(getModL1.data.effective_modules.module_sales_commission, true);

    const scL1 = await apiCall(baseUrl, 'PUT', '/api/sales-commission/config', {
      token: adminTokenA,
      locationId: L1,
      body: { location_id: L1, is_commission_enabled: true, commission_type: 'Fixed', fixed_commission_amount: 15, status: 'Active' },
    });
    assert.strictEqual(scL1.status, 200, JSON.stringify(scL1.data));
    const scL2 = await apiCall(baseUrl, 'GET', '/api/sales-commission/config', { token: adminTokenA, locationId: L2 });
    assert.strictEqual(scL2.data.config.is_commission_enabled, false, 'L1 commission toggle leaked into L2');
    console.log('✅ 3. Per-location Primary terminals, printers, tables/floors, settings & commission configs isolated');

    // ───────────────────────────────────────────────────────────────────────────
    // 4. Staff RBAC Location Authorization + Socket.IO Location Room Isolation
    // ───────────────────────────────────────────────────────────────────────────
    const staffAdd = await apiCall(baseUrl, 'POST', '/api/users', {
      token: adminTokenA,
      locationId: 'all',
      body: {
        username: 'staff_l91_12',
        email: 'staff_l91_12@example.com',
        password: 'Password123',
        status: 'Active',
        location_ids: [L1, L2],
      },
    });
    assert.strictEqual(staffAdd.status, 201, JSON.stringify(staffAdd.data));
    const staffId = staffAdd.data.user.id;
    const staffToken = jwt.sign(
      { id: staffId, business_id: BIZ_A, username: 'staff_l91_12', role: 'Staff' },
      JWT_SECRET
    );

    const staffLocs = await apiCall(baseUrl, 'GET', '/api/locations', { token: staffToken });
    assert.strictEqual(staffLocs.status, 200);
    assert.deepStrictEqual(
      staffLocs.data.locations.map((l) => l.id).sort((a, b) => a - b),
      [L1, L2].sort((a, b) => a - b),
      'Staff /api/locations must return ONLY assigned locations'
    );

    const okL2 = await apiCall(baseUrl, 'GET', '/api/products', { token: staffToken, locationId: L2 });
    assert.strictEqual(okL2.status, 200);

    const forbidL3 = await apiCall(baseUrl, 'GET', '/api/products', { token: staffToken, locationId: L3 });
    assert.strictEqual(forbidL3.status, 403, 'Staff accessing unassigned L3 must receive 403');

    const forbidL4 = await apiCall(baseUrl, 'POST', '/api/orders', {
      token: staffToken,
      locationId: L4,
      body: { order_type: 'QuickSale', order_status: 'Completed', items: [{ product_name: 'X', price: 10, quantity: 1 }] },
    });
    assert.strictEqual(forbidL4.status, 403, 'Staff writing to unassigned L4 must receive 403');

    const staffAllTerms = await apiCall(baseUrl, 'GET', '/api/terminals', { token: staffToken, locationId: 'all' });
    assert.strictEqual(staffAllTerms.status, 200);
    assert.ok(
      staffAllTerms.data.terminals.every((t) => [L1, L2].includes(Number(t.location_id))),
      'Staff with X-Location-Id=all saw unassigned L3/L4 terminals!'
    );

    // Socket.IO: Staff rejected from L3, allowed in L1 & L2, and L1 order event never reaches L2 socket
    await assert.rejects(
      () => connectSocket(`http://127.0.0.1:${httpServer.address().port}`, { token: staffToken, location_id: L3 }),
      'Socket claiming unassigned L3 must be rejected'
    );
    const sockL1 = await connectSocket(`http://127.0.0.1:${httpServer.address().port}`, {
      token: staffToken,
      terminal: { id: termPrim[L1], name: 'L1 Primary', type: 'Primary', location_id: L1 },
    });
    const sockL2 = await connectSocket(`http://127.0.0.1:${httpServer.address().port}`, {
      token: adminTokenA,
      terminal: { id: termPrim[L2], name: 'L2 Primary', type: 'Primary', location_id: L2 },
    });
    openSockets.push(sockL1, sockL2);

    const sockEventsL1 = [];
    const sockEventsL2 = [];
    sockL1.on('order.created', (p) => sockEventsL1.push(p));
    sockL2.on('order.created', (p) => sockEventsL2.push(p));
    console.log('✅ 4. Staff RBAC 403/filtered-all enforcement and Socket.IO auth passed');

    // ───────────────────────────────────────────────────────────────────────────
    // 5. Shifts, Orders, Refunds, Credits, Reports, Analytics & Dashboard Isolation
    // ───────────────────────────────────────────────────────────────────────────
    // Open Shift in L1 only
    const openL1 = await apiCall(baseUrl, 'POST', '/api/cash-float/open', {
      token: staffToken,
      locationId: L1,
      body: { terminal_id: termPrim[L1], opening_float: 500 },
    });
    assert.strictEqual(openL1.status, 201, JSON.stringify(openL1.data));

    // Order in L2 while L2 shift CLOSED -> blocked 400 register_closed: true
    const blockedL2Order = await apiCall(baseUrl, 'POST', '/api/orders', {
      token: staffToken,
      locationId: L2,
      body: {
        terminal_id: termPrim[L2],
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        tax_percentage: 0,
        items: [{ product_id: prodL2Id, product_name: 'North Exclusive Wrap', quantity: 1, price: 225 }],
      },
    });
    assert.strictEqual(blockedL2Order.status, 400);
    assert.strictEqual(blockedL2Order.data.register_closed, true, 'L2 closed shift must block L2 order even when L1 shift is Open');

    // Open Shift in L2
    const openL2 = await apiCall(baseUrl, 'POST', '/api/cash-float/open', {
      token: staffToken,
      locationId: L2,
      body: { terminal_id: termPrim[L2], opening_float: 1000 },
    });
    assert.strictEqual(openL2.status, 201);

    // Order #1 in L1: 2x All4 Burger (200 total, 0 tax)
    const ordL1 = await apiCall(baseUrl, 'POST', '/api/orders', {
      token: staffToken,
      locationId: L1,
      body: {
        terminal_id: termPrim[L1],
        shift_id: openL1.data.shift_id,
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        tax_percentage: 0,
        customer_id: custId,
        items: [{ product_id: prodId, product_name: 'All4 Burger', quantity: 2, price: 100 }],
      },
    });
    assert.strictEqual(ordL1.status, 201, JSON.stringify(ordL1.data));

    // Order #2 in L2: 2x North Exclusive Wrap (450 total, 0 tax)
    const ordL2 = await apiCall(baseUrl, 'POST', '/api/orders', {
      token: staffToken,
      locationId: L2,
      body: {
        terminal_id: termPrim[L2],
        shift_id: openL2.data.shift_id,
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        tax_percentage: 0,
        items: [{ product_id: prodL2Id, product_name: 'North Exclusive Wrap', quantity: 2, price: 225 }],
      },
    });
    assert.strictEqual(ordL2.status, 201, JSON.stringify(ordL2.data));

    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(sockEventsL1.length, 1, 'L1 socket should receive L1 order only');
    assert.strictEqual(sockEventsL2.length, 1, 'L2 socket should receive L2 order only');
    assert.strictEqual(sockEventsL1[0].order_id, ordL1.data.order_id);
    assert.strictEqual(sockEventsL2[0].order_id, ordL2.data.order_id);

    // Customer credit topup in L1 only
    const topupL1 = await apiCall(baseUrl, 'POST', '/api/customers/credits/topup', {
      token: adminTokenA,
      locationId: L1,
      body: { customer_id: custId, amount: 300, payment_method: 'Cash' },
    });
    assert.strictEqual(topupL1.status, 201, JSON.stringify(topupL1.data));
    const creditsL1 = await apiCall(baseUrl, 'GET', '/api/customers/credits/transactions', { token: adminTokenA, locationId: L1 });
    assert.strictEqual(creditsL1.data.transactions.length, 1);
    const creditsL2 = await apiCall(baseUrl, 'GET', '/api/customers/credits/transactions', { token: adminTokenA, locationId: L2 });
    assert.strictEqual(creditsL2.data.transactions.length, 0, 'L1 credit topup leaked to L2');

    // Dashboard / Analytics / Reports / Orders Isolation
    const today = todayYmd();
    const sumL1 = await apiCall(baseUrl, 'GET', `/api/dashboard/summary?date=${today}`, { token: adminTokenA, locationId: L1 });
    const sumL2 = await apiCall(baseUrl, 'GET', `/api/dashboard/summary?date=${today}`, { token: adminTokenA, locationId: L2 });
    const sumAll = await apiCall(baseUrl, 'GET', `/api/dashboard/summary?date=${today}`, { token: adminTokenA, locationId: 'all' });
    assert.strictEqual(sumL1.data.summary.total_revenue, 200);
    assert.strictEqual(sumL2.data.summary.total_revenue, 450);
    assert.strictEqual(sumAll.data.summary.total_revenue, 650);

    const anaL1 = await apiCall(baseUrl, 'GET', `/api/analytics?start_date=${today}&end_date=${today}`, { token: adminTokenA, locationId: L1 });
    assert.strictEqual(anaL1.data.stats.total_revenue, 200);
    const repL2 = await apiCall(baseUrl, 'GET', `/api/reports/today?date=${today}`, { token: adminTokenA, locationId: L2 });
    assert.strictEqual(repL2.status, 200, JSON.stringify(repL2.data));
    assert.strictEqual(Number(repL2.data.summary.total_collection), 450);
    assert.strictEqual(Number(repL2.data.summary.gross_sales), 450);
    const repHourL1 = await apiCall(baseUrl, 'GET', `/api/reports/hourly?date=${today}`, { token: adminTokenA, locationId: L1 });
    assert.strictEqual(repHourL1.status, 200);
    assert.strictEqual(Number(repHourL1.data.summary.gross_sales), 200);
    const repProdAll = await apiCall(baseUrl, 'GET', `/api/reports/products?date=${today}`, { token: adminTokenA, locationId: 'all' });
    assert.strictEqual(repProdAll.status, 200);
    assert.strictEqual(Number(repProdAll.data.summary.total_product_sales), 650);

    const ordsL1 = await apiCall(baseUrl, 'GET', '/api/orders', { token: adminTokenA, locationId: L1 });
    assert.strictEqual(ordsL1.data.orders.length, 1);
    assert.strictEqual(ordsL1.data.orders[0].id, ordL1.data.order_id);

    // Cross-location order delete/access blocked
    const crossOrdDel = await apiCall(baseUrl, 'DELETE', `/api/orders/${ordL1.data.order_id}`, { token: adminTokenA, locationId: L2 });
    assert.ok(crossOrdDel.status === 403 || crossOrdDel.status === 404, 'Deleting L1 order under L2 must fail');
    console.log('✅ 5. Transactional shifts, orders, credits, socket rooms, dashboard, analytics & reports isolated per location');

    // ───────────────────────────────────────────────────────────────────────────
    // 6. Legacy POS / Smart Ordering Callers Without X-Location-Id
    // ───────────────────────────────────────────────────────────────────────────
    const syncNoHeader = await apiCall(baseUrl, 'GET', `/api/settings/sync?business_id=${BIZ_A}&terminal_id=${termPrim[L2]}`, {
      token: staffToken,
    });
    assert.strictEqual(syncNoHeader.status, 200);
    assert.strictEqual(syncNoHeader.data.location_id, L2, 'Legacy POS sync with terminal_id must resolve L2 without X-Location-Id');
    assert.ok(syncNoHeader.data.tables.some((t) => t.id === tb2.data.table.id), 'Legacy sync must return L2 tables');
    assert.ok(!syncNoHeader.data.tables.some((t) => t.id === tb1.data.table.id), 'Legacy sync must not leak L1 tables');

    const smartNoHeader = await apiCall(baseUrl, 'GET', `/api/smart-order/products?business_id=${BIZ_A}&table_id=${tb2.data.table.id}`);
    assert.strictEqual(smartNoHeader.status, 200);
    assert.ok(smartNoHeader.data.products.some((p) => p.id === prodL2Id), 'Smart Ordering table context must resolve L2');
    console.log('✅ 6. Legacy POS & Smart Ordering backward-compatible fallback passed');

    console.log('\n🎉 ALL PHASE 1 MULTI-LOCATION E2E & RBAC VERIFICATION TESTS PASSED!');
  } finally {
    for (const s of openSockets) {
      try { s.close(); } catch (_) {}
    }
    if (httpServer) {
      await new Promise((r) => httpServer.close(r));
    }
    await cleanupTenants().catch(() => {});
    await db.end();
  }
}

run().catch((err) => {
  console.error('❌ Phase 1 multi-location verification failed:', err);
  process.exit(1);
});
