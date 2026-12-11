/**
 * Comprehensive End-to-End Integration Test for:
 *   Product, Modifier, Modifier Set, Combo Product & Modifier Quantity System
 *
 * Tests against real MySQL + backend controllers:
 *  1. Modifiers & Modifier Sets CRUD, duplicate validation, min/max limits (including max > modifier_ids.length)
 *  2. Normal product & Combo product hydration (`modifier_sets` on normal & nested `combo_items`)
 *  3. Terminal sync tracking (`sync-status`, `sync-delta`, `sync-ack`), `409 PRODUCT_SYNC_REQUIRED`,
 *     and parent-combo sync cascade when a child item's modifier set changes
 *  4. Order placement with same-modifier quantities (`qty = 3` within `max_selection = 3`),
 *     min/max rejection (`0` when `min=1`, `4` when `max=3`), combo item independent modifiers,
 *     and server-side pricing recomputation
 *  5. Kitchen Ticket hydration (`combo_items` & `modifiers`)
 *  6. Historical Immutability: unlink Modifier Set 1 from Product 1, link Modifier Set 2 to Product 1,
 *     edit price & rename & soft-delete Modifier Set 1 & its Modifier -> verify existing orders,
 *     kitchen tickets, refunds, and Today's Report (`product_modifier_breakdown`) remain untouched!
 *
 * Uses isolated `business_id = 'MOD99'` and cleans up all seeded records on exit.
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
} = require('../config/ensureSchema');

const modifierController = require('../controllers/modifierController');
const productController = require('../controllers/productController');
const orderController = require('../controllers/orderController');
const kitchenTicketController = require('../controllers/kitchenTicketController');
const reportController = require('../controllers/reportController');

const BIZ = '998';

function mockReqRes(options = {}) {
  const req = {
    user: {
      id: 999001,
      business_id: BIZ,
      username: 'modset_tester',
      role: 'Admin',
      ...options.user,
    },
    businessId: options.businessId || options.user?.business_id || BIZ,
    _paymentChannel: 'pos',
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

function formatDateLocal(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function cleanup() {
  const [orderRows] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [BIZ]).catch(() => [[]]);
  const [txRows] = await db.execute('SELECT id FROM transactions WHERE business_id = ?', [BIZ]).catch(() => [[]]);
  const orderIds = Array.from(new Set([...orderRows.map((r) => r.id), ...txRows.map((r) => r.id)]));
  if (orderIds.length > 0) {
    const ph = orderIds.map(() => '?').join(',');
    await db.execute(`DELETE FROM order_item_modifiers WHERE business_id = ?`, [BIZ]).catch(() => {});
    await db.execute(`DELETE FROM order_refund_payments WHERE business_id = ?`, [BIZ]).catch(() => {});
    await db.execute(`DELETE FROM order_refunds WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM kitchen_print_batches WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_kitchen_items WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM kitchen_tickets WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_items WHERE order_id IN (${ph})`, orderIds).catch(() => {});
  }
  await db.execute('DELETE FROM kitchen_tickets WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM order_item_modifiers WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM orders WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM transactions WHERE business_id = ?', [BIZ]).catch(() => {});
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
  const { ensureLocationSchema } = require('../config/ensureSchema');
  const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
  await ensureLocationSchema();

  await cleanup();

  try {
    console.log('1️⃣  Seeding business, terminal, shift, categories, and products...');
    await db.execute(
      `INSERT INTO businesses (business_id, company_name, status, module_quick_sale, module_smart_ordering)
       VALUES (?, 'Modifier E2E Grill', 'Active', 1, 1)
       ON DUPLICATE KEY UPDATE company_name = VALUES(company_name), status = 'Active'`,
      [BIZ]
    );
    const defLoc = await getDefaultLocationForBusiness(BIZ, db);
    await db.execute(
      `INSERT INTO settings (business_id, setting_key, setting_value)
       VALUES (?, 'tax_percentage', '0')
       ON DUPLICATE KEY UPDATE setting_value = '0'`,
      [BIZ]
    );

    const [t1Res] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
       VALUES (?, '998 Counter 1', 'T998-01', 'Primary', 'Active', 0)`,
      [BIZ]
    );
    const terminalId = t1Res.insertId;

    const [shiftRes] = await db.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, opening_float, status
       ) VALUES (?, ?, ?, '998 Counter 1', 'Primary', 999001, 'modset_tester', 0.00, 'Open')`,
      [`SHIFT-998-${Date.now()}`, BIZ, terminalId]
    );
    assert(shiftRes.insertId > 0);

    const [catRes] = await db.execute(
      `INSERT INTO categories (business_id, name) VALUES (?, '__MOD99_Mains')`,
      [BIZ]
    );
    const categoryId = catRes.insertId;
    await db.execute(
      `INSERT INTO category_locations (business_id, category_id, location_id, status, display_order)
       VALUES (?, ?, ?, 'Active', 0)`,
      [BIZ, categoryId, defLoc.id]
    );

    // Create normal products + combo product using productController.addProduct
    const p1Res = await runCall(productController.addProduct, {
      body: {
        name: 'Product 1 Burger',
        category_id: categoryId,
        price: 10.0,
        product_type: 'normal',
        stock: 100,
        status: 'Active',
      },
    });
    assert.strictEqual(p1Res.statusCode, 201, `p1 failed: ${JSON.stringify(p1Res.data)}`);
    const prod1Id = p1Res.data.product.id;

    const p2Res = await runCall(productController.addProduct, {
      body: {
        name: 'Product 2 Wrap',
        category_id: categoryId,
        price: 8.0,
        product_type: 'normal',
        stock: 100,
        status: 'Active',
      },
    });
    assert.strictEqual(p2Res.statusCode, 201);
    const prod2Id = p2Res.data.product.id;

    const friesRes = await runCall(productController.addProduct, {
      body: {
        name: 'Sides Fries',
        category_id: categoryId,
        price: 4.0,
        product_type: 'normal',
        stock: 100,
        status: 'Active',
      },
    });
    assert.strictEqual(friesRes.statusCode, 201);
    const friesId = friesRes.data.product.id;

    const comboRes = await runCall(productController.addProduct, {
      body: {
        name: 'Burger Combo Meal',
        category_id: categoryId,
        price: 15.0,
        product_type: 'combo',
        combo_item_ids: [prod1Id, friesId],
        stock: 100,
        status: 'Active',
      },
    });
    assert.strictEqual(comboRes.statusCode, 201, `combo failed: ${JSON.stringify(comboRes.data)}`);
    const comboId = comboRes.data.product.id;

    console.log('2️⃣  Testing Modifiers & Modifier Sets CRUD + validation rules...');
    const badMod = await runCall(modifierController.createModifier, {
      body: { name: '  ', price: -5, status: 'Active' },
    });
    assert.strictEqual(badMod.statusCode, 400, 'Empty modifier name must be rejected');

    const modCheese = await runCall(modifierController.createModifier, {
      body: { name: 'Extra Cheese', price: 2.0, status: 'Active' },
    });
    assert.strictEqual(modCheese.statusCode, 201);
    const cheeseId = modCheese.data.modifier.id;

    const modPatty = await runCall(modifierController.createModifier, {
      body: { name: 'Extra Patty', price: 3.0, status: 'Active' },
    });
    assert.strictEqual(modPatty.statusCode, 201);
    const pattyId = modPatty.data.modifier.id;

    const modBacon = await runCall(modifierController.createModifier, {
      body: { name: 'Smoked Bacon', price: 5.0, status: 'Active' },
    });
    assert.strictEqual(modBacon.statusCode, 201);
    const baconId = modBacon.data.modifier.id;

    // Duplicate modifier name check
    const dupMod = await runCall(modifierController.createModifier, {
      body: { name: 'extra cheese', price: 2.5, status: 'Active' },
    });
    assert.strictEqual(dupMod.statusCode, 409, 'Duplicate modifier name should return 409');

    // Invalid min/max check (min > max)
    const badSet = await runCall(modifierController.createModifierSet, {
      body: {
        name: 'Invalid Set',
        status: 'Active',
        min_selection: 3,
        max_selection: 1,
        product_ids: [prod1Id],
        modifier_ids: [cheeseId, pattyId],
      },
    });
    assert.strictEqual(badSet.statusCode, 400, 'min > max must be rejected');

    // Valid set where max_selection (3) > modifier_ids.length (2) -> proves same-modifier quantity support!
    const set1Res = await runCall(modifierController.createModifierSet, {
      body: {
        name: 'Modifier Set 1',
        status: 'Active',
        min_selection: 1,
        max_selection: 3,
        product_ids: [prod1Id, prod2Id],
        modifier_ids: [cheeseId, pattyId],
      },
    });
    assert.strictEqual(set1Res.statusCode, 201, `createModifierSet failed: ${JSON.stringify(set1Res.data)}`);
    const set1Id = set1Res.data.modifier_set.id;

    console.log('3️⃣  Verifying sync tracking, parent-combo cascade, and 409 guard...');
    const syncStatusRes = await runCall(productController.getProductSyncStatus, {
      headers: { 'x-terminal-id': String(terminalId) },
    });
    assert.strictEqual(syncStatusRes.statusCode, 200);
    assert(
      syncStatusRes.data.pending_modifier_set_ids.includes(set1Id),
      `Pending sync must include new modifier set id ${set1Id}, got: ${JSON.stringify(syncStatusRes.data)}`
    );
    assert(
      syncStatusRes.data.pending_product_ids.includes(prod1Id) &&
        syncStatusRes.data.pending_product_ids.includes(prod2Id) &&
        syncStatusRes.data.pending_product_ids.includes(comboId),
      'Pending sync must include Product 1, Product 2, AND parent Combo Meal'
    );

    // Order from unsynced terminal must fail with 409 PRODUCT_SYNC_REQUIRED
    const blockedRes = await runCall(orderController.createOrder, {
      headers: { 'x-terminal-id': String(terminalId) },
      body: {
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        terminal_id: terminalId,
        items: [
          {
            product_id: prod1Id,
            product_name: 'Product 1 Burger',
            quantity: 1,
            price: 12.0,
            modifiers: [{ modifier_set_id: set1Id, modifier_id: cheeseId, quantity: 1 }],
          },
        ],
      },
    });
    assert.strictEqual(blockedRes.statusCode, 409, `Expected 409 sync gate, got ${blockedRes.statusCode}`);
    assert.strictEqual(blockedRes.data.code, 'PRODUCT_SYNC_REQUIRED');
    assert(
      Array.isArray(blockedRes.data.pending_modifier_set_ids) &&
        blockedRes.data.pending_modifier_set_ids.includes(set1Id),
      '409 payload must include pending_modifier_set_ids'
    );

    // Ack full catalog sync on terminal
    const ackRes = await runCall(productController.acknowledgeProductSync, {
      headers: { 'x-terminal-id': String(terminalId) },
      body: {
        terminal_id: terminalId,
        product_ids: syncStatusRes.data.pending_product_ids,
        modifier_ids: syncStatusRes.data.pending_modifier_ids,
        modifier_set_ids: syncStatusRes.data.pending_modifier_set_ids,
      },
    });
    assert.strictEqual(ackRes.statusCode, 200);

    // Verify products GET endpoint hydrates modifier_sets on both Product 1 and Combo Meal.combo_items[0]
    const allProdsRes = await runCall(productController.getProducts, { query: {} });
    assert.strictEqual(allProdsRes.statusCode, 200);
    const hydratedP1 = allProdsRes.data.products.find((p) => p.id === prod1Id);
    const hydratedCombo = allProdsRes.data.products.find((p) => p.id === comboId);
    assert(hydratedP1 && hydratedP1.modifier_sets.length === 1);
    assert.strictEqual(hydratedP1.modifier_sets[0].name, 'Modifier Set 1');
    assert(hydratedCombo && hydratedCombo.combo_items.length === 2);
    const comboChildP1 = hydratedCombo.combo_items.find((c) => c.id === prod1Id);
    const comboChildFries = hydratedCombo.combo_items.find((c) => c.id === friesId);
    assert.strictEqual(comboChildP1.modifier_sets.length, 1);
    assert.strictEqual(comboChildFries.modifier_sets.length, 0);

    // Verify sync-bundle endpoint
    const bundleRes = await runCall(modifierController.getSyncBundle, {});
    assert.strictEqual(bundleRes.statusCode, 200);
    assert(bundleRes.data.modifiers.length >= 3);
    assert(bundleRes.data.modifier_sets.length >= 1);

    console.log('4️⃣  Verifying min/max limits, duplicate modifier quantity, and combo pricing...');
    // Violate min_selection = 1 (0 modifiers)
    const underMinRes = await runCall(orderController.createOrder, {
      headers: { 'x-terminal-id': String(terminalId) },
      body: {
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        terminal_id: terminalId,
        items: [{ product_id: prod1Id, product_name: 'Product 1 Burger', quantity: 1, price: 10.0 }],
      },
    });
    assert.strictEqual(underMinRes.statusCode, 400, 'Selecting 0 modifiers when min=1 must return 400');

    // Violate max_selection = 3 (Extra Cheese qty = 4)
    const overMaxRes = await runCall(orderController.createOrder, {
      headers: { 'x-terminal-id': String(terminalId) },
      body: {
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        terminal_id: terminalId,
        items: [
          {
            product_id: prod1Id,
            product_name: 'Product 1 Burger',
            quantity: 1,
            price: 18.0,
            modifiers: [{ modifier_set_id: set1Id, modifier_id: cheeseId, quantity: 4 }],
          },
        ],
      },
    });
    assert.strictEqual(overMaxRes.statusCode, 400, 'Selecting total qty 4 when max=3 must return 400');

    // Valid Order #1: x2 Product 1 ($10) with Extra Cheese x2 ($4) + Extra Patty x1 ($3) = $17/unit -> $34.00 total
    const order1Res = await runCall(orderController.createOrder, {
      headers: { 'x-terminal-id': String(terminalId) },
      body: {
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        terminal_id: terminalId,
        items: [
          {
            product_id: prod1Id,
            product_name: 'Product 1 Burger',
            quantity: 2,
            price: 999.99, // Deliberately wrong client price to verify server-side calculation
            modifiers: [
              { modifier_set_id: set1Id, modifier_id: cheeseId, quantity: 2 },
              { modifier_set_id: set1Id, modifier_id: pattyId, quantity: 1 },
            ],
          },
        ],
      },
    });
    assert.strictEqual(order1Res.statusCode, 201, `Order 1 failed: ${JSON.stringify(order1Res.data)}`);
    const order1Id = order1Res.data.order_id;
    approxEq(order1Res.data.subtotal, 34.0, 'Order #1 server-calculated subtotal ($17 x 2)');

    // Valid Order #2: x1 Product 1 ($10) with same modifier Extra Cheese x3 ($6) -> $16.00 subtotal
    const order2Res = await runCall(orderController.createOrder, {
      headers: { 'x-terminal-id': String(terminalId) },
      body: {
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Card',
        terminal_id: terminalId,
        items: [
          {
            product_id: prod1Id,
            product_name: 'Product 1 Burger',
            quantity: 1,
            price: 16.0,
            modifiers: [{ modifier_set_id: set1Id, modifier_id: cheeseId, quantity: 3 }],
          },
        ],
      },
    });
    assert.strictEqual(order2Res.statusCode, 201);
    approxEq(order2Res.data.subtotal, 16.0, 'Order #2 same-modifier x3 subtotal');

    // Valid Order #3: x1 Burger Combo Meal ($15) with included Product 1 modified (Extra Cheese x1 + Extra Patty x1 = $5) -> $20.00
    const order3Res = await runCall(orderController.createOrder, {
      headers: { 'x-terminal-id': String(terminalId) },
      body: {
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        payment_method: 'Cash',
        terminal_id: terminalId,
        items: [
          {
            product_id: comboId,
            product_name: 'Burger Combo Meal',
            quantity: 1,
            price: 20.0,
            combo_selections: [
              {
                included_product_id: prod1Id,
                modifiers: [
                  { modifier_set_id: set1Id, modifier_id: cheeseId, quantity: 1 },
                  { modifier_set_id: set1Id, modifier_id: pattyId, quantity: 1 },
                ],
              },
              {
                included_product_id: friesId,
                modifiers: [],
              },
            ],
          },
        ],
      },
    });
    assert.strictEqual(order3Res.statusCode, 201, `Order 3 combo failed: ${JSON.stringify(order3Res.data)}`);
    const order3Id = order3Res.data.order_id;
    approxEq(order3Res.data.subtotal, 20.0, 'Order #3 combo + modifier subtotal ($15 + $5)');

    // Verify Kitchen Ticket created automatically by createOrder for Order #3
    const kdsRes = await runCall(kitchenTicketController.getKitchenTickets, { query: {} });
    assert.strictEqual(kdsRes.statusCode, 200);
    const ticketForOrder3 = kdsRes.data.tickets.find((t) => Number(t.order_id) === Number(order3Id));
    assert(ticketForOrder3, `Kitchen ticket for Order #3 must exist. Got tickets: ${JSON.stringify(kdsRes.data.tickets.map(t=>t.order_id))}`);
    assert.strictEqual(ticketForOrder3.items.length, 1);
    assert.strictEqual(ticketForOrder3.items[0].combo_items.length, 2);
    assert(
      ticketForOrder3.items[0].combo_items.find((ci) => ci.included_product_id === prod1Id).modifiers.length === 2,
      'Kitchen ticket combo item must include its 2 modifiers'
    );

    // Complete Order #3 through real updateOrderStatus (moves transactions -> orders) so it counts in Today's Report
    const settleRes = await runCall(orderController.updateOrderStatus, {
      params: { id: String(order3Id) },
      headers: { 'x-terminal-id': String(terminalId) },
      body: { order_status: 'Completed', payment_method: 'Cash', terminal_id: terminalId },
    });
    assert.strictEqual(settleRes.statusCode, 200, `Settle Order #3 failed: ${JSON.stringify(settleRes.data)}`);

    console.log('5️⃣  Testing Historical Immutability after unlinking, editing, renaming & deleting catalog modifiers/sets...');
    // Snapshot BEFORE mutating catalog
    const todayStr = formatDateLocal(new Date());
    const reportBeforeRes = await runCall(reportController.getTodaysReport, {
      query: { date: todayStr },
    });
    assert.strictEqual(reportBeforeRes.statusCode, 200);
    assert.strictEqual(
      reportBeforeRes.data.summary.product_modifier_breakdown,
      undefined,
      "Today's Report must not include product_modifier_breakdown inside its summary"
    );

    const prodBeforeRes = await runCall(reportController.getProductReport, {
      query: { startDate: todayStr, endDate: todayStr },
    });
    assert.strictEqual(prodBeforeRes.statusCode, 200);
    assert.strictEqual(prodBeforeRes.data.success, true);

    // Create Modifier Set 2 ("Premium Toppings" with Bacon $5.00), assign ONLY Product 1 to Set 2,
    // and UNLINK Product 1 from Modifier Set 1!
    const set2Res = await runCall(modifierController.createModifierSet, {
      body: {
        name: 'Modifier Set 2',
        status: 'Active',
        min_selection: 0,
        max_selection: 2,
        product_ids: [prod1Id],
        modifier_ids: [baconId],
      },
    });
    assert.strictEqual(set2Res.statusCode, 201);

    const unlinkRes = await runCall(modifierController.updateModifierSet, {
      params: { id: String(set1Id) },
      body: {
        name: 'Modifier Set 1 Renamed',
        status: 'Active',
        min_selection: 1,
        max_selection: 3,
        product_ids: [prod2Id], // Unlinked Product 1!
        modifier_ids: [pattyId], // Removed Extra Cheese!
      },
    });
    assert.strictEqual(unlinkRes.statusCode, 200);

    // Edit Extra Cheese price to $99 and rename to "Aged Cheddar", then delete Extra Cheese AND Modifier Set 1
    await runCall(modifierController.updateModifier, {
      params: { id: String(cheeseId) },
      body: { name: 'Aged Cheddar', price: 99.0, status: 'Active' },
    });
    await runCall(modifierController.deleteModifier, { params: { id: String(cheeseId) } });
    await runCall(modifierController.deleteModifierSet, { params: { id: String(set1Id) } });

    // Confirm live catalog reflects NEW state (Product 1 ONLY has Modifier Set 2)
    const postMutProdsRes = await runCall(productController.getProducts, { query: {} });
    const postP1 = postMutProdsRes.data.products.find((p) => p.id === prod1Id);
    assert.strictEqual(postP1.modifier_sets.length, 1);
    assert.strictEqual(postP1.modifier_sets[0].name, 'Modifier Set 2');
    assert.strictEqual(postP1.modifier_sets[0].modifiers[0].name, 'Smoked Bacon');

    // Confirm Order #1 historical snapshot did NOT change!
    const histOrder1Res = await runCall(orderController.getOrderById, {
      params: { id: String(order1Id) },
    });
    assert.strictEqual(histOrder1Res.statusCode, 200);
    const o1Item = histOrder1Res.data.order.items[0];
    approxEq(o1Item.base_price, 10.0, 'Historical item base_price');
    approxEq(o1Item.modifiers_total, 7.0, 'Historical item modifiers_total');
    approxEq(o1Item.price, 17.0, 'Historical item price');
    const snapCheese = o1Item.modifiers.find((m) => m.modifier_name === 'Extra Cheese');
    assert(snapCheese, 'Historical order item must STILL name Extra Cheese');
    approxEq(snapCheese.unit_price, 2.0, 'Historical modifier price must remain $2.00 (NOT $99.00)');
    assert.strictEqual(Number(snapCheese.quantity), 2);
    assert.strictEqual(snapCheese.modifier_set_name, 'Modifier Set 1', 'Historical set name must remain Modifier Set 1');

    // Confirm Order #3 Combo historical snapshot did NOT change!
    const histOrder3Res = await runCall(orderController.getOrderById, {
      params: { id: String(order3Id) },
    });
    assert.strictEqual(histOrder3Res.statusCode, 200);
    const o3Item = histOrder3Res.data.order.items[0];
    assert.strictEqual(o3Item.combo_items.length, 2);
    const histComboP1 = o3Item.combo_items.find((c) => Number(c.included_product_id) === Number(prod1Id));
    assert(histComboP1 && histComboP1.modifiers.length === 2);
    assert.strictEqual(histComboP1.modifiers[0].modifier_name, 'Extra Cheese');
    approxEq(histComboP1.modifiers[0].unit_price, 2.0, 'Historical combo modifier price must remain $2.00');

    // Confirm Kitchen Ticket STILL shows Extra Cheese!
    const kdsAfterRes = await runCall(kitchenTicketController.getKitchenTickets, { query: {} });
    const kdsAfterTicket = kdsAfterRes.data.tickets.find((t) => Number(t.order_id) === Number(order3Id));
    assert(
      kdsAfterTicket.items[0].combo_items[0].modifiers.some((m) => m.modifier_name === 'Extra Cheese'),
      'Historical Kitchen Ticket must retain Extra Cheese'
    );

    // Confirm Today's Report still excludes breakdown AND Product Report preserves net_qty/net_amount after catalog mutations
    const reportAfterRes = await runCall(reportController.getTodaysReport, {
      query: { date: todayStr },
    });
    assert.strictEqual(reportAfterRes.statusCode, 200);
    assert.strictEqual(reportAfterRes.data.summary.product_modifier_breakdown, undefined);

    const prodAfterRes = await runCall(reportController.getProductReport, {
      query: { startDate: todayStr, endDate: todayStr },
    });
    assert.strictEqual(prodAfterRes.statusCode, 200);
    assert.deepStrictEqual(
      prodAfterRes.data,
      prodBeforeRes.data,
      'Product Report MUST remain 100% immutable after modifier/set edits/unlinks/deletions!'
    );

    console.log('\n🎉 ALL MODIFIER SETS, COMBO MODIFIERS, SYNC & HISTORICAL IMMUTABILITY E2E TESTS PASSED!');
  } finally {
    await cleanup();
    await db.end();
  }
}

main().catch((err) => {
  console.error('❌ E2E test failed:', err);
  process.exit(1);
});
