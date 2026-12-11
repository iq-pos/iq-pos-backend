/**
 * E2E Verification Test for:
 *  1. Modifier & Modifier Set Sync Tracking (`product_sync_tracking` + `/api/products/sync-status`,
 *     `/api/products/sync-delta`, `/api/products/sync-ack`, and 409 `PRODUCT_SYNC_REQUIRED`)
 *     without unnecessary tracking/syncing of unrelated products.
 *  2. Fast Lightweight Floor & Table Status API (`GET /api/floors/statuses`) for App Launch.
 *
 * Uses isolated `business_id = '996'` and cleans up all seeded rows on exit.
 */

const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const {
  ensureDashboardSchema,
  ensureFloorTableSchema,
  ensureProductSyncTrackingSchema,
  ensureTransactionsSchema,
  ensureModifierSetsSchema,
  ensurePaymentMethodsSchema,
} = require('../config/ensureSchema');

const modifierController = require('../controllers/modifierController');
const productController = require('../controllers/productController');
const orderController = require('../controllers/orderController');
const floorController = require('../controllers/floorController');

const BIZ = '996';

function mockReqRes(options = {}) {
  const req = {
    user: {
      id: 996001,
      business_id: BIZ,
      username: 'sync_floor_tester',
      role: 'Admin',
      ...options.user,
    },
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
  await db.execute('DELETE FROM floors WHERE business_id = ?', [BIZ]).catch(() => {});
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
  await ensureFloorTableSchema();
  await ensureProductSyncTrackingSchema();
  await ensureTransactionsSchema();
  await ensureModifierSetsSchema();
  await ensurePaymentMethodsSchema();
  const { ensureLocationSchema } = require('../config/ensureSchema');
  const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
  await ensureLocationSchema();

  await cleanup();

  try {
    console.log('1️⃣  Seeding business, terminal, shift, unrelated & linked products...');
    await db.execute(
      `INSERT INTO businesses (business_id, company_name, status, module_quick_sale, module_dine_in)
       VALUES (?, 'Sync & Floor Test Co', 'Active', 1, 1)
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

    const [tRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
       VALUES (?, '996 Primary', 'T996-1', 'Primary', 'Active', 0)`,
      [BIZ]
    );
    const terminalId = tRes.insertId;

    await db.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, opening_float, status
       ) VALUES (?, ?, ?, '996 Primary', 'Primary', 996001, 'sync_floor_tester', 0.00, 'Open')`,
      [`SHIFT-996-${Date.now()}`, BIZ, terminalId]
    );

    const [catRes] = await db.execute(
      `INSERT INTO categories (business_id, name) VALUES (?, 'Mains')`,
      [BIZ]
    );
    const catId = catRes.insertId;
    await db.execute(
      `INSERT INTO category_locations (business_id, category_id, location_id, status, display_order)
       VALUES (?, ?, ?, 'Active', 0)`,
      [BIZ, catId, defLoc.id]
    );

    const burgerRes = await runCall(productController.addProduct, {
      body: { name: 'Linked Burger', price: 10.0, category_id: catId, status: 'Active' },
    });
    const burgerId = burgerRes.data.product.id;

    const saladRes = await runCall(productController.addProduct, {
      body: { name: 'Unrelated Salad', price: 8.0, category_id: catId, status: 'Active' },
    });
    const saladId = saladRes.data.product.id;

    // Acknowledge initial product creations so tracking is clean before testing modifiers
    await runCall(productController.acknowledgeProductSync, {
      body: { terminal_id: terminalId, business_id: BIZ },
    });

    console.log('2️⃣  Testing standalone Modifier create -> modifier-only sync tracking...');
    const cheeseRes = await runCall(modifierController.createModifier, {
      body: { name: 'Aged Cheddar', price: 2.0, status: 'Active' },
    });
    assert.strictEqual(cheeseRes.statusCode, 201);
    const cheeseId = cheeseRes.data.modifier.id;

    const statusAfterModCreate = await runCall(productController.getProductSyncStatus, {
      query: { terminal_id: String(terminalId), business_id: BIZ },
    });
    assert.strictEqual(statusAfterModCreate.data.sync_required, true);
    assert.deepStrictEqual(statusAfterModCreate.data.pending_modifier_ids, [cheeseId]);
    assert.deepStrictEqual(statusAfterModCreate.data.pending_product_ids, [], 'Unrelated products must not be queued on standalone modifier add');

    // Delta sync + acknowledge clears modifier sync cleanly
    const deltaModCreate = await runCall(productController.getProductSyncDelta, {
      query: { terminal_id: String(terminalId), business_id: BIZ },
    });
    assert.strictEqual(deltaModCreate.statusCode, 200);
    assert.strictEqual(deltaModCreate.data.upserted_products.length, 0);
    assert.strictEqual(deltaModCreate.data.upserted_modifiers.length, 1);
    assert.strictEqual(deltaModCreate.data.upserted_modifiers[0].id, cheeseId);

    await runCall(productController.acknowledgeProductSync, {
      body: {
        terminal_id: terminalId,
        business_id: BIZ,
        modifier_ids: deltaModCreate.data.synced_modifier_ids,
        synced_before: deltaModCreate.data.server_time,
      },
    });

    const statusClean1 = await runCall(productController.getProductSyncStatus, {
      query: { terminal_id: String(terminalId), business_id: BIZ },
    });
    assert.strictEqual(statusClean1.data.sync_required, false);

    console.log('3️⃣  Testing Modifier Set create & Modifier update tracking + 409 guard...');
    const setRes = await runCall(modifierController.createModifierSet, {
      body: {
        name: 'Burger Extras',
        min_selection: 0,
        max_selection: 2,
        status: 'Active',
        product_ids: [burgerId],
        modifier_ids: [cheeseId],
      },
    });
    assert.strictEqual(setRes.statusCode, 201);
    const setId = setRes.data.modifier_set.id;

    const statusAfterSetCreate = await runCall(productController.getProductSyncStatus, {
      query: { terminal_id: String(terminalId), business_id: BIZ },
    });
    assert.strictEqual(statusAfterSetCreate.data.sync_required, true);
    assert.deepStrictEqual(statusAfterSetCreate.data.pending_modifier_set_ids, [setId]);
    assert(statusAfterSetCreate.data.pending_product_ids.includes(burgerId));
    assert(!statusAfterSetCreate.data.pending_product_ids.includes(saladId), 'Unrelated Salad must NEVER be marked');

    // Trying to place Quick Sale or Dine-In order before sync returns 409 PRODUCT_SYNC_REQUIRED with pending_modifier_set_ids
    const blockedOrderRes = await runCall(orderController.createOrder, {
      headers: { 'x-terminal-id': String(terminalId) },
      body: {
        terminal_id: terminalId,
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        items: [{ product_id: burgerId, product_name: 'Linked Burger', quantity: 1, price: 10.0 }],
      },
    });
    assert.strictEqual(blockedOrderRes.statusCode, 409);
    assert.strictEqual(blockedOrderRes.data.code, 'PRODUCT_SYNC_REQUIRED');
    assert.deepStrictEqual(blockedOrderRes.data.pending_modifier_set_ids, [setId]);

    // Delta sync & ack unblocks order placement
    const deltaAfterSet = await runCall(productController.getProductSyncDelta, {
      query: { terminal_id: String(terminalId), business_id: BIZ },
    });
    assert.strictEqual(deltaAfterSet.data.upserted_modifier_sets.length, 1);
    assert(!deltaAfterSet.data.synced_product_ids.includes(saladId));

    await runCall(productController.acknowledgeProductSync, {
      body: {
        terminal_id: terminalId,
        business_id: BIZ,
        product_ids: deltaAfterSet.data.synced_product_ids,
        modifier_ids: deltaAfterSet.data.synced_modifier_ids,
        modifier_set_ids: deltaAfterSet.data.synced_modifier_set_ids,
        synced_before: deltaAfterSet.data.server_time,
      },
    });

    // Updating modifier price queues modifier + linked set + linked product, not unrelated Salad
    const updModRes = await runCall(modifierController.updateModifier, {
      params: { id: String(cheeseId) },
      body: { name: 'Aged Cheddar', price: 3.5, status: 'Active' },
    });
    assert.strictEqual(updModRes.statusCode, 200);
    const updStatus = await runCall(productController.getProductSyncStatus, {
      query: { terminal_id: String(terminalId), business_id: BIZ },
    });
    assert.deepStrictEqual(updStatus.data.pending_modifier_ids, [cheeseId]);
    assert.deepStrictEqual(updStatus.data.pending_modifier_set_ids, [setId]);
    assert(!updStatus.data.pending_product_ids.includes(saladId));

    console.log('4️⃣  Testing lightweight GET /api/floors/statuses API...');
    const [f1Res] = await db.execute(
      `INSERT INTO floors (business_id, name) VALUES (?, 'Ground 996')`,
      [BIZ]
    );
    const floor1Id = f1Res.insertId;
    const [f2Res] = await db.execute(
      `INSERT INTO floors (business_id, name) VALUES (?, 'Rooftop 996')`,
      [BIZ]
    );
    const floor2Id = f2Res.insertId;

    const [tb1Res] = await db.execute(
      `INSERT INTO tables (business_id, floor_id, table_name, status, pax, shape, position_x, position_y, width, height)
       VALUES (?, ?, 'T1', 'Available', 0, 'Circle', 120, 80, 90, 90)`,
      [BIZ, floor1Id]
    );
    const t1Id = tb1Res.insertId;

    const [tb2Res] = await db.execute(
      `INSERT INTO tables (business_id, floor_id, table_name, status, pax, shape, position_x, position_y, width, height)
       VALUES (?, ?, 'T2', 'Reserved', 4, 'Square', 250, 80, 100, 100)`,
      [BIZ, floor2Id]
    );
    const t2Id = tb2Res.insertId;

    // Seed active DineIn KitchenIn transaction on T2
    await db.execute(
      `INSERT INTO transactions (
         order_number, business_id, order_type, order_status, table_id, table_name,
         floor_id, floor_name, subtotal, grand_total, payable_amount, payment_method
       ) VALUES ('ORD-996-T2', ?, 'DineIn', 'KitchenIn', ?, 'T2', ?, 'Rooftop 996', 10.0, 10.0, 10.0, 'Cash')`,
      [BIZ, t2Id, floor2Id]
    );

    const floorStatusRes = await runCall(floorController.getFloorTableStatuses, {
      query: { business_id: BIZ },
    });
    assert.strictEqual(floorStatusRes.statusCode, 200);
    assert.strictEqual(floorStatusRes.data.success, true);
    assert.strictEqual(floorStatusRes.data.floors.length, 2);

    const gFloor = floorStatusRes.data.floors.find((f) => f.id === floor1Id);
    const rFloor = floorStatusRes.data.floors.find((f) => f.id === floor2Id);
    assert(gFloor && rFloor);
    assert.strictEqual(gFloor.tables.length, 1);
    assert.strictEqual(gFloor.tables[0].id, t1Id);
    assert.strictEqual(gFloor.tables[0].status, 'Available');
    assert.strictEqual(gFloor.tables[0].has_active_order, false);
    // Ensure heavy geometry/QR/order-item fields are NOT returned by the lightweight API
    assert.strictEqual(gFloor.tables[0].qr_url, undefined);
    assert.strictEqual(gFloor.tables[0].qr_data_url, undefined);
    assert.strictEqual(gFloor.tables[0].position_x, undefined);
    assert.strictEqual(gFloor.tables[0].shape, undefined);

    assert.strictEqual(rFloor.tables[0].id, t2Id);
    assert.strictEqual(rFloor.tables[0].status, 'Reserved');
    assert.strictEqual(rFloor.tables[0].has_active_order, true);
    assert.strictEqual(rFloor.tables[0].active_order_number, 'ORD-996-T2');

    console.log('\n🎉 ALL MODIFIER SYNC TRACKING & FLOOR STATUS LAUNCH API TESTS PASSED!');
  } finally {
    await cleanup();
    await db.end();
  }
}

main().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
