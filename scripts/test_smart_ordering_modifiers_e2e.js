/**
 * End-to-End Integration Test for Smart Ordering Product, Modifier, Modifier Set & Combo Flow
 *
 * Tests against real MySQL + backend controllers:
 *  1. `smartOrderController.getSmartOrderProducts` & `searchSmartOrderProducts`:
 *     Returns active `modifier_sets` & active nested modifiers on normal products and on combo `combo_items`
 *     (and excludes inactive modifiers / inactive modifier sets).
 *  2. `orderController.createTakeawayOrder` (Smart Ordering Takeaway flow):
 *     - Rejects missing required modifier (`min_selection = 1`) -> 400
 *     - Rejects over-max duplicate modifier (`qty = 4 > max_selection = 3`) -> 400
 *     - Accepts normal product with duplicate modifier (`qty = 2`) + second modifier (`qty = 1`) AND combo
 *       product with per-included-item modifiers; recomputes authoritative totals (ignoring client total),
 *       persists `order_item_modifiers` & `combo_items_json`, creates `kitchen_tickets`, and hydrates via
 *       `customerController.getCustomerOrders`.
 *  3. `orderController.appendItemsToTableOrder` & `getActiveOrderByTable` (Smart Ordering Dine-In flow):
 *     - Round 1 creates initial Dine-In order with modified product (`subtotal` recomputed + kitchen ticket)
 *     - Round 2 appends modified combo product, accumulates subtotal cleanly, persists modifiers, and
 *       returns structured `modifiers` + `combo_items` on `getActiveOrderByTable`.
 *
 * Uses isolated `business_id = '997'` and cleans up all seeded rows on exit.
 */

const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const {
  ensureDashboardSchema,
  ensureKitchenTicketsSchema,
  ensureRefundSchema,
  ensureCashFloatSchema,
  ensureRoundOffSchema,
  ensureSplitPaymentsSchema,
  ensureMultiTaxSchema,
  ensureProductSyncTrackingSchema,
  ensureTransactionsSchema,
  ensureModifierSetsSchema,
  ensureCustomerSchema,
  ensureFloorTableSchema,
  ensurePaymentMethodsSchema,
} = require('../config/ensureSchema');

const modifierController = require('../controllers/modifierController');
const productController = require('../controllers/productController');
const smartOrderController = require('../controllers/smartOrderController');
const orderController = require('../controllers/orderController');
const kitchenTicketController = require('../controllers/kitchenTicketController');
const customerController = require('../controllers/customerController');

const BIZ = '997';

function mockReqRes(options = {}) {
  const req = {
    user: options.noUser
      ? undefined
      : {
          id: 997001,
          business_id: BIZ,
          username: 'smart_order_tester',
          role: 'Admin',
          ...options.user,
        },
    customer: options.customer,
    businessId: options.businessId || BIZ,
    query: options.query || {},
    params: options.params || {},
    body: options.body || {},
    headers: { 'x-business-id': BIZ, ...(options.headers || {}) },
    protocol: 'http',
    get: () => 'localhost:5000',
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

async function runCall(handler, options = {}) {
  const { req, res } = mockReqRes(options);
  await handler(req, res);
  return res;
}

function approxEq(actual, expected, msg) {
  assert(
    Math.abs(Number(actual) - Number(expected)) <= 0.015,
    `${msg || 'Expected equality'}: got ${actual}, expected ${expected}`
  );
}

async function cleanup() {
  const [orderRows] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [BIZ]).catch(() => [[]]);
  const [txRows] = await db.execute('SELECT id FROM transactions WHERE business_id = ?', [BIZ]).catch(() => [[]]);
  const orderIds = Array.from(new Set([...orderRows.map((r) => r.id), ...txRows.map((r) => r.id)]));
  if (orderIds.length > 0) {
    const ph = orderIds.map(() => '?').join(',');
    await db.execute(`DELETE FROM order_item_modifiers WHERE business_id = ?`, [BIZ]).catch(() => {});
    await db.execute(`DELETE FROM kitchen_print_batches WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_kitchen_items WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM kitchen_tickets WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_items WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_payments WHERE order_id IN (${ph})`, orderIds).catch(() => {});
  }
  await db.execute('DELETE FROM order_item_modifiers WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM orders WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM transactions WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM tables WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM floors WHERE name = ?', ['Smart Order Test Floor 997']).catch(() => {});
  await db.execute('DELETE FROM customers WHERE phone = ?', ['9970000997']).catch(() => {});
  await db.execute('DELETE FROM product_sync_tracking WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM modifier_set_products WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM modifier_set_modifiers WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM modifier_sets WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM modifiers WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM products WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM categories WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM cash_float_transactions WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM terminals WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM settings WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM businesses WHERE business_id = ?', [BIZ]).catch(() => {});
}

async function main() {
  await ensureDashboardSchema();
  await ensureKitchenTicketsSchema();
  await ensureRefundSchema();
  await ensureCashFloatSchema();
  await ensureRoundOffSchema();
  await ensureSplitPaymentsSchema();
  await ensureMultiTaxSchema();
  await ensureProductSyncTrackingSchema();
  await ensureTransactionsSchema();
  await ensureModifierSetsSchema();
  await ensureCustomerSchema();
  await ensureFloorTableSchema();
  await ensurePaymentMethodsSchema();

  await cleanup();

  try {
    console.log('1️⃣  Seeding business, customer, floor/table, products, modifiers & sets...');
    await db.execute(
      `INSERT INTO businesses (business_id, company_name, status, module_quick_sale, module_smart_ordering)
       VALUES (?, 'Smart Order Modifier Test', 'Active', 1, 1)
       ON DUPLICATE KEY UPDATE company_name = VALUES(company_name), status = 'Active'`,
      [BIZ]
    );
    await db.execute(
      `INSERT INTO settings (business_id, setting_key, setting_value)
       VALUES (?, 'tax_percentage', '0')
       ON DUPLICATE KEY UPDATE setting_value = '0'`,
      [BIZ]
    );

    const [custRes] = await db.execute(
      `INSERT INTO customers (name, phone, status, business_id)
       VALUES ('Smart Order Guest', '9970000997', 'Active', ?)`,
      [BIZ]
    );
    const customerId = custRes.insertId;

    const [floorRes] = await db.execute(
      `INSERT INTO floors (business_id, name) VALUES (?, 'Smart Order Test Floor 997')`,
      [BIZ]
    ).catch(() =>
      db.execute(`INSERT INTO floors (name) VALUES ('Smart Order Test Floor 997')`)
    );
    const floorId = floorRes.insertId;

    const [tableRes] = await db.execute(
      `INSERT INTO tables (business_id, floor_id, table_name, status, pax)
       VALUES (?, ?, 'SO-T1', 'Available', 0)`,
      [BIZ, floorId]
    );
    const tableId = tableRes.insertId;

    const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
    const defLoc = await getDefaultLocationForBusiness(BIZ, db);
    const [catRes] = await db.execute(
      `INSERT INTO categories (business_id, name) VALUES (?, 'Smart Burgers')`,
      [BIZ]
    );
    const categoryId = catRes.insertId;
    await db.execute(
      `INSERT INTO category_locations (business_id, category_id, location_id, status, display_order) VALUES (?, ?, ?, 'Active', 0)`,
      [BIZ, categoryId, defLoc.id]
    );

    // Products: Burger ($10), Fries ($4), and Burger + Fries Combo ($13)
    const burgerRes = await runCall(productController.addProduct, {
      body: {
        name: 'SO Burger',
        price: 10.0,
        category_id: categoryId,
        status: 'Active',
        product_type: 'normal',
      },
    });
    assert.strictEqual(burgerRes.statusCode, 201, JSON.stringify(burgerRes.data));
    const burgerId = burgerRes.data.product.id;

    const friesRes = await runCall(productController.addProduct, {
      body: {
        name: 'SO Fries',
        price: 4.0,
        category_id: categoryId,
        status: 'Active',
        product_type: 'normal',
      },
    });
    assert.strictEqual(friesRes.statusCode, 201, JSON.stringify(friesRes.data));
    const friesId = friesRes.data.product.id;

    const comboRes = await runCall(productController.addProduct, {
      body: {
        name: 'SO Combo Meal',
        price: 13.0,
        category_id: categoryId,
        status: 'Active',
        product_type: 'combo',
        combo_item_ids: [burgerId, friesId],
      },
    });
    assert.strictEqual(comboRes.statusCode, 201, JSON.stringify(comboRes.data));
    const comboId = comboRes.data.product.id;

    // Modifiers: Extra Cheese ($2), Bacon ($3), Inactive Onion ($1)
    const cheeseRes = await runCall(modifierController.createModifier, {
      body: { name: 'Extra Cheese', price: 2.0, status: 'Active' },
    });
    const cheeseId = cheeseRes.data.modifier.id;

    const baconRes = await runCall(modifierController.createModifier, {
      body: { name: 'Crispy Bacon', price: 3.0, status: 'Active' },
    });
    const baconId = baconRes.data.modifier.id;

    const inactiveModRes = await runCall(modifierController.createModifier, {
      body: { name: 'Hidden Herb', price: 1.0, status: 'Inactive' },
    });
    const inactiveModId = inactiveModRes.data.modifier.id;

    // Active required set on SO Burger: min 1, max 3
    const activeSetRes = await runCall(modifierController.createModifierSet, {
      body: {
        name: 'Burger Toppings',
        min_selection: 1,
        max_selection: 3,
        status: 'Active',
        product_ids: [burgerId],
        modifier_ids: [cheeseId, baconId, inactiveModId],
      },
    });
    assert.strictEqual(activeSetRes.statusCode, 201, JSON.stringify(activeSetRes.data));
    const activeSetId = activeSetRes.data.modifier_set.id;

    // Inactive set (must NEVER appear on Smart Ordering menu)
    const inactiveSetRes = await runCall(modifierController.createModifierSet, {
      body: {
        name: 'Seasonal Disabled Set',
        min_selection: 0,
        max_selection: 2,
        status: 'Inactive',
        product_ids: [burgerId],
        modifier_ids: [cheeseId],
      },
    });
    assert.strictEqual(inactiveSetRes.statusCode, 201);

    console.log('2️⃣  Verifying Smart Ordering products & search return active modifier_sets...');
    const listRes = await runCall(smartOrderController.getSmartOrderProducts, {
      noUser: true,
      query: { business_id: BIZ, limit: '20' },
    });
    assert.strictEqual(listRes.statusCode, 200);
    const listProds = listRes.data.products;

    const fetchedBurger = listProds.find((p) => Number(p.id) === Number(burgerId));
    assert(fetchedBurger, 'SO Burger missing from /smart-order/products');
    assert.strictEqual(fetchedBurger.modifier_sets.length, 1, 'Only active modifier set must be exposed');
    assert.strictEqual(fetchedBurger.modifier_sets[0].name, 'Burger Toppings');
    assert.deepStrictEqual(
      fetchedBurger.modifier_sets[0].modifiers.map((m) => m.name),
      ['Extra Cheese', 'Crispy Bacon'],
      'Inactive modifiers must not be returned in active Smart Ordering menu sets'
    );

    const fetchedCombo = listProds.find((p) => Number(p.id) === Number(comboId));
    assert(fetchedCombo && fetchedCombo.combo_items.length === 2, 'SO Combo items missing');
    const comboBurger = fetchedCombo.combo_items.find((c) => Number(c.id) === Number(burgerId));
    assert(comboBurger && comboBurger.modifier_sets.length === 1, 'Combo item must carry its active modifier_sets');

    const searchRes = await runCall(smartOrderController.searchSmartOrderProducts, {
      noUser: true,
      query: { business_id: BIZ, q: 'SO Combo' },
    });
    assert.strictEqual(searchRes.statusCode, 200);
    assert.strictEqual(searchRes.data.products[0].combo_items[0].modifier_sets.length, 1);

    console.log('3️⃣  Testing Takeaway Smart Order validation & creation...');
    // Reject missing required modifier
    const missingModRes = await runCall(orderController.createTakeawayOrder, {
      noUser: true,
      body: {
        business_id: BIZ,
        customer_id: customerId,
        items: [{ product_id: burgerId, product_name: 'SO Burger', quantity: 1, price: 10 }],
      },
    });
    assert.strictEqual(missingModRes.statusCode, 400, 'Must reject missing required modifier');

    // Reject exceeding max_selection=3 via duplicate quantity=4
    const overMaxRes = await runCall(orderController.createTakeawayOrder, {
      noUser: true,
      body: {
        business_id: BIZ,
        customer_id: customerId,
        items: [
          {
            product_id: burgerId,
            product_name: 'SO Burger',
            quantity: 1,
            price: 18,
            modifiers: [{ modifier_set_id: activeSetId, modifier_id: cheeseId, quantity: 4 }],
          },
        ],
      },
    });
    assert.strictEqual(overMaxRes.statusCode, 400, 'Must reject duplicate quantity > max_selection');

    // Valid Takeaway Order:
    //  Item 1: x2 SO Burger ($10) + Cheese x2 ($4) + Bacon x1 ($3) => $17 each * 2 = $34.00
    //  Item 2: x1 SO Combo ($13) + Burger Cheese x1 ($2) => $15.00
    //  Expected server subtotal = $49.00 (send tampered price 1.00 to verify server recomputation!)
    const takeawayRes = await runCall(orderController.createTakeawayOrder, {
      noUser: true,
      body: {
        business_id: BIZ,
        customer_id: customerId,
        payment_method: 'Card',
        items: [
          {
            product_id: burgerId,
            product_name: 'SO Burger\n  + Extra Cheese x2\n  + Crispy Bacon',
            product_type: 'normal',
            base_price: 10.0,
            quantity: 2,
            price: 1.0, // Tampered -> server recomputes 17.00
            total: 2.0,
            modifiers: [
              { modifier_set_id: activeSetId, modifier_id: cheeseId, quantity: 2 },
              { modifier_set_id: activeSetId, modifier_id: baconId, quantity: 1 },
            ],
          },
          {
            product_id: comboId,
            product_name: 'SO Combo Meal',
            product_type: 'combo',
            base_price: 13.0,
            quantity: 1,
            price: 1.0, // Tampered -> server recomputes 15.00
            total: 1.0,
            combo_selections: [
              {
                included_product_id: burgerId,
                modifiers: [{ modifier_set_id: activeSetId, modifier_id: cheeseId, quantity: 1 }],
              },
              { included_product_id: friesId, modifiers: [] },
            ],
          },
        ],
      },
    });
    assert.strictEqual(takeawayRes.statusCode, 201, JSON.stringify(takeawayRes.data));
    const takeawayOrderId = takeawayRes.data.order_id;
    approxEq(takeawayRes.data.subtotal, 49.0, 'Takeaway Smart Order server subtotal ($34 + $15)');

    // Verify customerController.getCustomerOrders hydrates modifiers & combo_items
    const custOrdersRes = await runCall(customerController.getCustomerOrders, {
      noUser: true,
      customer: { id: customerId, business_id: BIZ },
      query: { business_id: BIZ, limit: '10' },
    });
    assert.strictEqual(custOrdersRes.statusCode, 200, JSON.stringify(custOrdersRes.data));
    const fetchedTakeaway = custOrdersRes.data.orders.find((o) => Number(o.id) === Number(takeawayOrderId));
    assert(fetchedTakeaway, 'Takeaway order missing from getCustomerOrders');
    assert.strictEqual(fetchedTakeaway.items[0].modifiers.length, 2);
    assert.strictEqual(fetchedTakeaway.items[0].modifiers[0].quantity, 2);
    assert.strictEqual(fetchedTakeaway.items[1].combo_items.length, 2);
    assert.strictEqual(fetchedTakeaway.items[1].combo_items[0].modifiers.length, 1);

    // Verify Kitchen Ticket for Takeaway Order
    const kdsRes = await runCall(kitchenTicketController.getKitchenTickets, { query: {} });
    assert.strictEqual(kdsRes.statusCode, 200);
    const takeawayTicket = kdsRes.data.tickets.find((t) => Number(t.order_id) === Number(takeawayOrderId));
    assert(takeawayTicket, 'Kitchen ticket must be created for Smart Ordering takeaway order');
    assert.strictEqual(takeawayTicket.items[0].modifiers.length, 2);
    assert.strictEqual(takeawayTicket.items[1].combo_items[0].modifiers.length, 1);

    console.log('4️⃣  Testing Dine-In Smart Order (Round 1 create + Round 2 append via appendItemsToTableOrder)...');
    // Round 1 via appendItemsToTableOrder when table has no active order yet:
    //  x1 SO Burger ($10) + Extra Cheese x3 ($6) = $16.00
    const round1Res = await runCall(orderController.appendItemsToTableOrder, {
      noUser: true,
      params: { tableId: String(tableId) },
      body: {
        business_id: BIZ,
        customer_id: customerId,
        payment_method: 'Cash',
        items: [
          {
            product_id: burgerId,
            product_name: 'SO Burger\n  + Extra Cheese x3',
            product_type: 'normal',
            base_price: 10.0,
            quantity: 1,
            price: 16.0,
            modifiers: [{ modifier_set_id: activeSetId, modifier_id: cheeseId, quantity: 3 }],
          },
        ],
      },
    });
    assert.strictEqual(round1Res.statusCode, 201, `Dine-In Round 1 failed: ${JSON.stringify(round1Res.data)}`);
    approxEq(round1Res.data.subtotal, 16.0, 'Dine-In Round 1 subtotal');

    // Round 2 append to same active table order:
    //  Add x1 SO Combo ($13) + Burger Crispy Bacon x1 ($3) = $16.00 -> Cumulative $32.00
    const round2Res = await runCall(orderController.appendItemsToTableOrder, {
      noUser: true,
      params: { tableId: String(tableId) },
      body: {
        business_id: BIZ,
        customer_id: customerId,
        payment_method: 'Cash',
        items: [
          {
            product_id: comboId,
            product_name: 'SO Combo Meal',
            product_type: 'combo',
            base_price: 13.0,
            quantity: 1,
            price: 16.0,
            combo_selections: [
              {
                included_product_id: burgerId,
                modifiers: [{ modifier_set_id: activeSetId, modifier_id: baconId, quantity: 1 }],
              },
              { included_product_id: friesId, modifiers: [] },
            ],
          },
        ],
      },
    });
    assert.strictEqual(round2Res.statusCode, 200, `Dine-In Round 2 append failed: ${JSON.stringify(round2Res.data)}`);
    approxEq(round2Res.data.order.subtotal, 32.0, 'Dine-In cumulative subtotal after Round 2 ($16 + $16)');
    assert.strictEqual(round2Res.data.order.items.length, 2);
    assert.strictEqual(round2Res.data.order.items[0].modifiers.length, 1);
    assert.strictEqual(round2Res.data.order.items[1].combo_items.length, 2);
    assert.strictEqual(
      round2Res.data.order.items[1].combo_items[0].modifiers[0].modifier_name,
      'Crispy Bacon'
    );

    // Confirm getActiveOrderByTable hydrates both items and their modifiers cleanly
    const activeTblRes = await runCall(orderController.getActiveOrderByTable, {
      noUser: true,
      params: { tableId: String(tableId) },
      query: { business_id: BIZ },
    });
    assert.strictEqual(activeTblRes.statusCode, 200);
    assert.strictEqual(activeTblRes.data.has_active_order, true);
    assert.strictEqual(activeTblRes.data.order.items.length, 2);
    assert.strictEqual(activeTblRes.data.order.items[0].modifiers[0].quantity, 3);
    assert.strictEqual(
      activeTblRes.data.order.items[1].combo_items[0].modifiers[0].modifier_name,
      'Crispy Bacon'
    );

    console.log('\n🎉 ALL SMART ORDERING MODIFIER & COMBO E2E TESTS PASSED!');
  } finally {
    await cleanup();
    await db.end();
  }
}

main().catch((err) => {
  console.error('❌ Smart Ordering E2E test failed:', err);
  process.exit(1);
});
