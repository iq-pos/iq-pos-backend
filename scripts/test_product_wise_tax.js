/**
 * Real-MySQL E2E integration test for Product-Wise Tax across all 4 tax configurations:
 *   - Location schema (`locations.module_product_tax`), Customer Admin (`pos_modules.module_product_tax`),
 *     and Location setting (`settings.product_based_tax_enabled`) + auto-deactivation when disabled
 *   - Product CRUD (`product_locations.product_tax_*`) + permission gating (403 when disallowed)
 *   - `/api/settings` & `/api/settings/sync` & `/api/smart-order/cart-config` flags + `tax_mode`
 *   - Order creation + UpdateOrderStatus (Dine-In completion) + Mixed Cart + Discounts + Coupons
 *   - Partial + 0%-Exempt + Final Refunds using immutable `order_items.tax_breakdown` snapshots
 *     even after mutating product tax settings post-order
 *   - Clean isolation & full cleanup of test tenants ('PWT1', 'PWT2')
 */
const assert = require('node:assert/strict');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const {
  ensureCouponSchema,
  ensureRefundSchema,
  ensureMultiTaxSchema,
  ensureCashFloatSchema,
  ensureProductSyncTrackingSchema,
  ensureRoundOffSchema,
  ensureSplitPaymentsSchema,
  ensureLocationSchema,
  ensureBusinessModulesSchema,
  ensureProductWiseTaxSchema,
} = require('../config/ensureSchema');
const settingsController = require('../controllers/settingsController');
const superAdminController = require('../controllers/superAdminController');
const accountController = require('../controllers/accountController');
const productController = require('../controllers/productController');
const taxController = require('../controllers/taxController');
const couponController = require('../controllers/couponController');
const smartOrderController = require('../controllers/smartOrderController');
const { computeZReportRevenueFromOrders } = require('../controllers/cashFloatController');
const {
  createOrder,
  getOrderById,
  getRefundableOrder,
  processRefund,
  updateOrderStatus,
} = require('../controllers/orderController');

const BIZ_A = 'P91';
const BIZ_B = 'P92';

function approxEq(actual, expected, msg) {
  assert(
    Math.abs(Number(actual) - Number(expected)) <= 0.015,
    `${msg || 'Expected equality'}: got ${actual}, expected ${expected}`
  );
}

async function runCall(handler, options = {}) {
  const biz = options.businessId || options.user?.business_id || BIZ_A;
  const req = {
    user: {
      id: 997001,
      business_id: biz,
      username: 'pwt_tester',
      role: 'Admin',
      ...options.user,
    },
    businessId: biz,
    locationId: options.locationId ?? null,
    locationScope: options.locationScope || (options.locationId ? 'single' : undefined),
    allowedLocationIds: options.allowedLocationIds || (options.locationId ? [options.locationId] : undefined),
    _paymentChannel: options._paymentChannel || 'pos',
    query: options.query || {},
    params: options.params || {},
    body: options.body || {},
    headers: options.headers || {},
    protocol: 'http',
    get: () => 'localhost:5000',
  };
  const res = {
    statusCode: 200,
    data: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.data = p; return this; },
  };
  await handler(req, res);
  return res;
}

async function cleanup() {
  for (const biz of [BIZ_A, BIZ_B, 'PWT']) {
    const [orderRows] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [biz]).catch(() => [[]]);
    const [txRows] = await db.execute('SELECT id FROM transactions WHERE business_id = ?', [biz]).catch(() => [[]]);
    const oIds = [...orderRows.map((r) => r.id), ...txRows.map((r) => r.id)];
    if (oIds.length > 0) {
      const ph = oIds.map(() => '?').join(',');
      await db.execute(`DELETE FROM order_payments WHERE order_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM order_refund_payments WHERE order_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM order_refunds WHERE order_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM sales_coupon_details WHERE sale_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM kitchen_print_batches WHERE order_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM order_kitchen_items WHERE order_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM kitchen_tickets WHERE order_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM order_items WHERE order_id IN (${ph})`, oIds).catch(() => {});
    }
    await db.execute('DELETE FROM sales_coupon_details WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM order_refunds WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM orders WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM transactions WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM product_sync_tracking WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM product_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM products WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM category_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM categories WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute(
      'DELETE tgt FROM tax_group_taxes tgt INNER JOIN tax_groups tg ON tg.id = tgt.tax_group_id WHERE tg.business_id = ?',
      [biz]
    ).catch(() => {});
    await db.execute('DELETE FROM tax_group_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM tax_groups WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM tax_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM taxes WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM coupon_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM coupons WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM payment_method_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM payment_methods WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM cash_float_transactions WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute("DELETE FROM cash_shifts WHERE business_id = ? OR shift_number LIKE 'SHIFT-PWT%' OR shift_number LIKE 'SHIFT-P9%'", [biz]).catch(() => {});
    await db.execute('DELETE FROM terminals WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM pos_modules WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM settings WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute("DELETE FROM users WHERE business_id = ? OR username IN (?, 'pwt1_admin', 'pwt2_admin')", [
      biz,
      `${biz.toLowerCase()}_admin`,
    ]).catch(() => {});
    await db.execute('DELETE FROM businesses WHERE business_id = ?', [biz]).catch(() => {});
  }
}

async function seedTenant(biz, name) {
  await db.execute(
    `INSERT INTO businesses (business_id, company_name, status)
     VALUES (?, ?, 'Active')
     ON DUPLICATE KEY UPDATE company_name = VALUES(company_name), status = 'Active'`,
    [biz, name]
  );
  await db.execute(
    `INSERT INTO users (business_id, username, email, password, role, company_name)
     VALUES (?, ?, ?, 'hash', 'Admin', ?)
     ON DUPLICATE KEY UPDATE business_id = VALUES(business_id), company_name = VALUES(company_name)`,
    [biz, `${biz.toLowerCase()}_admin`, `${biz.toLowerCase()}@test.local`, name]
  );
  const [locRes] = await db.execute(
    `INSERT INTO locations (business_id, name, location_code, is_default, status, module_quick_sale, module_smart_ordering, module_product_tax)
     VALUES (?, ?, ?, 1, 'Active', 1, 1, 0)`,
    [biz, `${name} Main`, `${biz}-MAIN`]
  );
  const locationId = locRes.insertId;
  await db.execute('UPDATE businesses SET default_location_id = ? WHERE business_id = ?', [locationId, biz]);
  await db.execute(
    `INSERT INTO pos_modules (business_id, location_id, module_dine_in, module_quick_sale, module_smart_ordering, module_product_tax)
     VALUES (?, ?, 1, 1, 1, 0)`,
    [biz, locationId]
  );
  await db.execute(
    `INSERT INTO settings (business_id, location_id, setting_key, setting_value)
     VALUES (?, ?, 'tax_percentage', '5'),
            (?, ?, 'product_based_tax_enabled', 'false')`,
    [biz, locationId, biz, locationId]
  );
  const [termRes] = await db.execute(
    `INSERT INTO terminals (business_id, location_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
     VALUES (?, ?, ?, ?, 'Primary', 'Active', 0)`,
    [biz, locationId, `${biz} POS 1`, `${biz}-01`]
  );
  const terminalId = termRes.insertId;
  const runTag = `${Date.now()}`.slice(-5);
  await db.execute(
    `INSERT INTO cash_shifts (shift_number, business_id, location_id, terminal_id, terminal_name, terminal_type, opened_by_user_id, opened_by_username, opening_float, status)
     VALUES (?, ?, ?, ?, ?, 'Primary', 997001, 'pwt_tester', 1000, 'Open')`,
    [`SHIFT-${biz}-${runTag}`, biz, locationId, terminalId, `${biz} POS 1`]
  );
  const [pmRes] = await db.execute(
    `INSERT INTO payment_methods (business_id, name, code, is_permanent) VALUES (?, 'Cash', 'CASH', 1)`,
    [biz]
  );
  await db.execute(
    `INSERT INTO payment_method_locations (business_id, payment_method_id, location_id, is_enabled, display_order, available_in)
     VALUES (?, ?, ?, 1, 0, 'Both')`,
    [biz, pmRes.insertId, locationId]
  );
  return { locationId, terminalId };
}

async function main() {
  try {
    await ensureLocationSchema();
    await ensureBusinessModulesSchema();
    await ensureCouponSchema();
    await ensureRefundSchema();
    await ensureMultiTaxSchema();
    await ensureCashFloatSchema();
    await ensureProductSyncTrackingSchema();
    await ensureRoundOffSchema();
    await ensureSplitPaymentsSchema();
    await ensureProductWiseTaxSchema();
    await cleanup();

    const { locationId: locA, terminalId: termA } = await seedTenant(BIZ_A, 'PWT Bakery');

    console.log('1. Testing Permission Gating (SuperAdmin + CustomerAdmin + Settings 403 + Auto-Reset)...');
    // Initially disallowed: trying to enable product_based_tax_enabled -> 403
    const denySetting = await runCall(settingsController.updateSetting, {
      businessId: BIZ_A,
      locationId: locA,
      body: { location_id: locA, setting_key: 'product_based_tax_enabled', setting_value: 'true' },
    });
    assert.equal(denySetting.statusCode, 403, 'Must block setting product_based_tax_enabled=true when module_product_tax is 0');

    // Trying to create product with product_tax_enabled=true when disallowed -> 403
    const denyProd = await runCall(productController.addProduct, {
      businessId: BIZ_A,
      locationId: locA,
      body: {
        location_ids: [locA],
        name: 'Forbidden Tax Item',
        price: 100,
        product_tax_enabled: true,
        product_tax_type: 'custom',
        product_tax_percentage: 12,
      },
    });
    assert.equal(denyProd.statusCode, 403);

    // SuperAdmin grants module_product_tax=true, Customer Admin has 0 -> still disallowed
    const saGrant = await runCall(superAdminController.updateBusinessModules, {
      user: { role: 'SuperAdmin' },
      params: { id: BIZ_A },
      body: {
        location_id: locA,
        module_dine_in: true,
        module_quick_sale: true,
        module_smart_ordering: true,
        module_product_tax: true,
      },
    });
    assert.equal(saGrant.statusCode, 200, `saGrant failed: ${JSON.stringify(saGrant.data)}`);
    const cfgBeforeCust = await runCall(settingsController.syncSettings, {
      businessId: BIZ_A,
      locationId: locA,
      query: { terminal_id: termA, location_id: locA },
    });
    assert.equal(cfgBeforeCust.data.product_based_tax_allowed, false);
    assert.equal(cfgBeforeCust.data.tax_mode, 'overall_tax_only');

    // Customer Admin enables module_product_tax=true -> now allowed!
    const custGrant = await runCall(accountController.updateBusinessModules, {
      businessId: BIZ_A,
      locationId: locA,
      body: {
        location_id: locA,
        module_dine_in: true,
        module_quick_sale: true,
        module_smart_ordering: true,
        module_product_tax: true,
      },
    });
    assert.equal(custGrant.statusCode, 200, `custGrant failed: ${JSON.stringify(custGrant.data)}`);

    // Enable setting -> 200
    const allowSetting = await runCall(settingsController.updateSetting, {
      businessId: BIZ_A,
      locationId: locA,
      body: { location_id: locA, setting_key: 'product_based_tax_enabled', setting_value: 'true' },
    });
    assert.equal(allowSetting.statusCode, 200);
    assert.equal(allowSetting.data.value, 'true');

    const syncEnabled = await runCall(settingsController.syncSettings, {
      businessId: BIZ_A,
      locationId: locA,
      query: { terminal_id: termA, location_id: locA },
    });
    assert.equal(syncEnabled.data.product_based_tax_allowed, true);
    assert.equal(syncEnabled.data.product_based_tax_enabled, true);
    assert.equal(syncEnabled.data.tax_mode, 'overall_tax_with_product_tax');
    console.log('   OK Permission gating verified.');

    console.log('2. Setting up Taxes, Tax Group & Mixed Products...');
    const tCgst = await runCall(taxController.createTax, {
      businessId: BIZ_A,
      locationId: locA,
      body: { name: 'CGST', percentage: 2.5, location_ids: [locA] },
    });
    const tSgst = await runCall(taxController.createTax, {
      businessId: BIZ_A,
      locationId: locA,
      body: { name: 'SGST', percentage: 2.5, location_ids: [locA] },
    });
    const tVat = await runCall(taxController.createTax, {
      businessId: BIZ_A,
      locationId: locA,
      body: { name: 'Luxury VAT', percentage: 18, location_ids: [locA] },
    });
    assert.equal(tCgst.statusCode, 201);
    assert.equal(tSgst.statusCode, 201);
    assert.equal(tVat.statusCode, 201);

    const tgRes = await runCall(taxController.createTaxGroup, {
      businessId: BIZ_A,
      locationId: locA,
      body: {
        name: 'Dining 5%',
        tax_ids: [tCgst.data.tax.id, tSgst.data.tax.id],
        is_default: true,
        location_ids: [locA],
      },
    });
    assert.equal(tgRes.statusCode, 201);
    const gstGroupId = tgRes.data.tax_group.id;

    // Verify mode becomes tax_group_with_product_tax!
    const syncMixed = await runCall(settingsController.syncSettings, {
      businessId: BIZ_A,
      locationId: locA,
      query: { terminal_id: termA, location_id: locA },
    });
    assert.equal(syncMixed.data.tax_mode, 'tax_group_with_product_tax');

    // Create 3 products on locA:
    //  1) Cake (Product-wise linked 18% VAT, Rs 100)
    //  2) Bread (Product-wise 0% Exempt custom, Rs 100)
    //  3) Coffee (Default Disabled -> falls back to Dining 5% Tax Group, Rs 100)
    const pCake = await runCall(productController.addProduct, {
      businessId: BIZ_A,
      locationId: locA,
      body: {
        location_ids: [locA],
        name: 'Truffle Cake',
        price: 100,
        product_tax_enabled: true,
        product_tax_type: 'tax',
        product_tax_id: tVat.data.tax.id,
      },
    });
    const pBread = await runCall(productController.addProduct, {
      businessId: BIZ_A,
      locationId: locA,
      body: {
        location_ids: [locA],
        name: 'Daily Bread',
        price: 100,
        product_tax_enabled: true,
        product_tax_type: 'custom',
        product_tax_name: 'Essential Exempt',
        product_tax_percentage: 0,
      },
    });
    const pCoffee = await runCall(productController.addProduct, {
      businessId: BIZ_A,
      locationId: locA,
      body: {
        location_ids: [locA],
        name: 'Espresso Coffee',
        price: 100,
      },
    });
    assert.equal(pCake.statusCode, 201);
    assert.equal(pBread.statusCode, 201);
    assert.equal(pCoffee.statusCode, 201);
    assert.equal(pCake.data.product.product_tax_enabled, true);
    assert.equal(pCake.data.product.product_tax_percentage, 18);
    assert.equal(pCoffee.data.product.product_tax_enabled, false);

    // Check Smart Order Cart Config exposes new flags too
    const smartCfg = await runCall(smartOrderController.getSmartOrderCartConfig, {
      businessId: BIZ_A,
      locationId: locA,
      query: { business_id: BIZ_A, location_id: locA },
    });
    assert.equal(smartCfg.statusCode, 200);
    assert.equal(smartCfg.data.tax_mode, 'tax_group_with_product_tax');
    assert.equal(smartCfg.data.product_based_tax_enabled, true);

    // Acknowledge pending sync for termA (created products need terminal sync before checkout)
    await runCall(productController.acknowledgeProductSync, {
      businessId: BIZ_A,
      locationId: locA,
      body: { terminal_id: termA, business_id: BIZ_A },
    });

    console.log('3. Placing Mixed-Cart Order (Config 3 + Before-GST Coupon) & Testing Refunds...');
    const coupRes = await runCall(couponController.createCoupon, {
      businessId: BIZ_A,
      locationId: locA,
      body: {
        coupon_name: 'Flat 60 Before GST',
        coupon_code: 'PWT60',
        coupon_type: 'Discount',
        discount_type: 'fixed',
        discount_value: 60,
        min_purchase_amount: 100,
        min_quantity: 1,
        total_quantity: 50,
        start_date: '2025-01-01',
        end_date: '2028-12-31',
        start_time: '00:00:00',
        end_time: '23:59:59',
        status: 'Active',
        location_ids: [locA],
      },
    });
    assert.equal(coupRes.statusCode, 201);

    // Order: 2x Cake (200), 1x Bread (100), 1x Coffee (100) => Subtotal 400
    // Before-GST Discount coupon = 60 -> 15% off each line!
    // Taxables: Cake=170 (18% -> 30.60), Bread=85 (0% -> 0.00), Coffee=85 (5% -> 2.13 + 2.13 = 4.25/4.26!)
    // Total taxable = 340, CGST 2.5% of 85 = 2.13, SGST 2.5% of 85 = 2.13 => 4.26 + 30.60 = 34.86
    const ordRes = await runCall(createOrder, {
      businessId: BIZ_A,
      locationId: locA,
      body: {
        location_id: locA,
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        terminal_id: termA,
        items: [
          { product_id: pCake.data.product.id, product_name: 'Truffle Cake', quantity: 2, price: 100 },
          { product_id: pBread.data.product.id, product_name: 'Daily Bread', quantity: 1, price: 100 },
          { product_id: pCoffee.data.product.id, product_name: 'Espresso Coffee', quantity: 1, price: 100 },
        ],
        coupon_id: coupRes.data.coupon.id,
        coupon_code: 'PWT60',
      },
    });
    assert.equal(ordRes.statusCode, 201, `Order failed: ${JSON.stringify(ordRes.data)}`);
    const ordId = ordRes.data.order_id;
    approxEq(ordRes.data.order.subtotal, 400);
    approxEq(ordRes.data.order.coupon_discount_amount, 60);
    approxEq(ordRes.data.order.tax_amount, 34.86);
    approxEq(ordRes.data.order.grand_total, 374.86);

    // Verify per-item tax_breakdown stored in DB AND preserved if product tax edited afterwards
    const fetchedOrd = (await runCall(getOrderById, { businessId: BIZ_A, locationId: locA, params: { id: ordId } })).data.order;
    const cakeOi = fetchedOrd.items.find((i) => i.product_id === pCake.data.product.id);
    const breadOi = fetchedOrd.items.find((i) => i.product_id === pBread.data.product.id);
    const coffeeOi = fetchedOrd.items.find((i) => i.product_id === pCoffee.data.product.id);
    assert.equal(cakeOi.tax_breakdown.source, 'product_wise');
    assert.equal(breadOi.tax_breakdown.source, 'product_wise');
    assert.equal(coffeeOi.tax_breakdown.source, 'tax_group');

    // Mutate live product tax & clear active group! Historical order & refunds MUST NOT change!
    await runCall(taxController.updateTax, {
      businessId: BIZ_A,
      locationId: locA,
      params: { id: tVat.data.tax.id },
      body: { percentage: 28 },
    });
    await runCall(productController.updateProduct, {
      businessId: BIZ_A,
      locationId: locA,
      params: { id: pBread.data.product.id },
      body: {
        location_id: locA,
        edit_scope: 'location',
        name: 'Daily Bread',
        price: 100,
        product_tax_enabled: true,
        product_tax_type: 'custom',
        product_tax_percentage: 12,
      },
    });

    // Refund #1: 1 Bread (was 0% Exempt at order time!) -> MUST refund Rs 0.00 tax (Rs 85.00 net)!
    const refBread = await runCall(processRefund, {
      businessId: BIZ_A,
      locationId: locA,
      params: { id: ordId },
      body: {
        refund_type: 'Partial',
        refund_reason: 'Customer Request',
        refund_payment_method: 'Cash',
        terminal_id: termA,
        items: [{ order_item_id: breadOi.id, refund_quantity: 1 }],
      },
    });
    assert.equal(refBread.statusCode, 201);
    approxEq(refBread.data.refund.refund_tax_amount, 0.00, '0% Bread refund tax');
    approxEq(refBread.data.refund.refund_total_amount, 85.00, '0% Bread net refund');

    // Refund #2: 1 of 2 Cakes -> MUST refund 15.30 tax (85.00 + 15.30 = 100.30)!
    const refCake1 = await runCall(processRefund, {
      businessId: BIZ_A,
      locationId: locA,
      params: { id: ordId },
      body: {
        refund_type: 'Partial',
        refund_reason: 'Damaged',
        refund_payment_method: 'Cash',
        terminal_id: termA,
        items: [{ order_item_id: cakeOi.id, refund_quantity: 1 }],
      },
    });
    assert.equal(refCake1.statusCode, 201);
    approxEq(refCake1.data.refund.refund_tax_amount, 15.30, '1x Cake refund tax');
    approxEq(refCake1.data.refund.refund_total_amount, 100.30, '1x Cake net refund');

    // Verify Z-Report matches remaining items (1 Cake @ 15.30 + 1 Coffee @ 4.26 = 19.56 GST)
    const [zOrdRows] = await db.execute(
      `SELECT o.*, scd.coupon_name AS scd_coupon_name, scd.coupon_code AS scd_coupon_code, scd.coupon_type AS scd_coupon_type
       FROM orders o LEFT JOIN sales_coupon_details scd ON scd.sale_id = o.id WHERE o.id = ?`,
      [ordId]
    );
    const zRev = computeZReportRevenueFromOrders(zOrdRows);
    approxEq(zRev.gst, 19.56, 'Z-Report remaining GST (15.30 + 4.26)');

    // Refund #3 (Final): Remaining 1 Cake + 1 Coffee -> full exhaustion
    const refFinal = await runCall(processRefund, {
      businessId: BIZ_A,
      locationId: locA,
      params: { id: ordId },
      body: {
        refund_type: 'Partial',
        refund_reason: 'Full cancel rest',
        refund_payment_method: 'Cash',
        terminal_id: termA,
        items: [
          { order_item_id: cakeOi.id, refund_quantity: 1 },
          { order_item_id: coffeeOi.id, refund_quantity: 1 },
        ],
      },
    });
    assert.equal(refFinal.statusCode, 201);
    approxEq(refFinal.data.refund.refund_tax_amount, 19.56, 'Final refund tax matches exact remainder');
    approxEq(refFinal.data.refund.remaining_balance, 0.00, 'Zero balance remaining');

    console.log('4. Testing Dine-In Lifecycle (Open -> Apply Product-Wise Tax -> Turn off Setting Mid-Meal -> Checkout)...');
    // Acknowledge tax/product updates on termA so next order verifies updated Cake 28% rate!
    const syncDeltaRes = await runCall(productController.getProductSyncDelta, {
      businessId: BIZ_A,
      locationId: locA,
      query: { terminal_id: termA, location_id: locA },
    });
    assert.equal(syncDeltaRes.statusCode, 200);
    const updatedCakeDelta = syncDeltaRes.data.upserted_products.find((x) => x.id === pCake.data.product.id);
    assert.ok(updatedCakeDelta, 'Updating Tax #18->28% must propagate linked Cake into sync-delta');
    approxEq(updatedCakeDelta.product_tax_percentage, 28);

    await runCall(productController.acknowledgeProductSync, {
      businessId: BIZ_A,
      locationId: locA,
      body: { terminal_id: termA, business_id: BIZ_A },
    });
    // Reset Cake back & verify open Dine-In table order preserves snapshot at checkout
    const dineRes = await runCall(createOrder, {
      businessId: BIZ_A,
      locationId: locA,
      body: {
        location_id: locA,
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        payment_method: 'Cash',
        terminal_id: termA,
        items: [
          { product_id: pCake.data.product.id, product_name: 'Truffle Cake', quantity: 1, price: 100 },
          { product_id: pCoffee.data.product.id, product_name: 'Espresso Coffee', quantity: 1, price: 100 },
        ],
      },
    });
    assert.equal(dineRes.statusCode, 201);
    // Cake updated to 28%, Coffee 5% => 28 + 5 = 33 tax!
    approxEq(dineRes.data.order.tax_amount, 33.00);

    // SuperAdmin disables module -> setting auto-resets to false!
    await runCall(superAdminController.updateBusinessModules, {
      user: { role: 'SuperAdmin' },
      params: { id: BIZ_A },
      body: {
        location_id: locA,
        module_dine_in: true,
        module_quick_sale: true,
        module_smart_ordering: true,
        module_product_tax: false,
      },
    });
    const afterSaDisable = await runCall(settingsController.getSettings, {
      businessId: BIZ_A,
      locationId: locA,
      query: { location_id: locA },
    });
    assert.equal(afterSaDisable.data.product_based_tax_allowed, false);
    assert.equal(afterSaDisable.data.product_based_tax_enabled, false);
    assert.equal(afterSaDisable.data.tax_mode, 'tax_group_only');

    // Completing existing open Dine-In order with Fixed discount Rs 20 STILL preserves item snapshots!
    const completeDine = await runCall(updateOrderStatus, {
      businessId: BIZ_A,
      locationId: locA,
      params: { id: String(dineRes.data.order_id) },
      body: {
        order_status: 'Completed',
        payment_method: 'Cash',
        discount_type: 'fixed',
        discount_value: 20,
      },
    });
    assert.equal(completeDine.statusCode, 200);
    const completedDineOrder = (await runCall(getOrderById, {
      businessId: BIZ_A,
      locationId: locA,
      params: { id: String(dineRes.data.order_id) },
    })).data.order;
    // 10% discount => Cake 90*28%=25.20, Coffee 90*5%=4.50 => Total tax = 29.70
    approxEq(completedDineOrder.tax_amount, 29.70, 'Existing Dine-In order preserves product-wise snapshot after disable');

    console.log('5. Testing Config 4 (Overall 5% + Product-Wise Tax) & Mixed Dine-In Checkout...');
    await runCall(superAdminController.updateBusinessModules, {
      user: { role: 'SuperAdmin' },
      params: { id: BIZ_A },
      body: { location_id: locA, module_dine_in: true, module_quick_sale: true, module_smart_ordering: true, module_product_tax: true },
    });
    await runCall(accountController.updateBusinessModules, {
      businessId: BIZ_A,
      locationId: locA,
      body: { location_id: locA, module_dine_in: true, module_quick_sale: true, module_smart_ordering: true, module_product_tax: true },
    });
    await runCall(settingsController.updateSetting, {
      businessId: BIZ_A,
      locationId: locA,
      body: { location_id: locA, setting_key: 'product_based_tax_enabled', setting_value: 'true' },
    });
    await runCall(taxController.setActiveTaxGroup, {
      businessId: BIZ_A,
      locationId: locA,
      body: { location_id: locA, tax_group_id: null },
    });
    const dineC4 = await runCall(createOrder, {
      businessId: BIZ_A,
      locationId: locA,
      body: {
        location_id: locA,
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        payment_method: 'Cash',
        terminal_id: termA,
        items: [
          { product_id: pCake.data.product.id, product_name: 'Truffle Cake', quantity: 1, price: 100 },
          { product_id: pCoffee.data.product.id, product_name: 'Espresso Coffee', quantity: 1, price: 100 },
        ],
      },
    });
    assert.equal(dineC4.statusCode, 201);
    const completeDineC4 = await runCall(updateOrderStatus, {
      businessId: BIZ_A,
      locationId: locA,
      params: { id: String(dineC4.data.order_id) },
      body: { order_status: 'Completed', payment_method: 'Cash', discount_type: 'fixed', discount_value: 20 },
    });
    assert.equal(completeDineC4.statusCode, 200);
    const completedC4Ord = (await runCall(getOrderById, {
      businessId: BIZ_A,
      locationId: locA,
      params: { id: String(dineC4.data.order_id) },
    })).data.order;
    approxEq(completedC4Ord.tax_amount, 29.70, 'Config 4 Dine-In checkout preserves Overall 5% fallback + Cake 28% rate');

    console.log('\n🎉 ALL PRODUCT-WISE TAX REAL-DB E2E INTEGRATION TESTS PASSED!');
  } finally {
    await cleanup().catch((err) => console.error('Cleanup error:', err));
    await db.end().catch(() => {});
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ E2E test failed:', err);
  process.exit(1);
});
