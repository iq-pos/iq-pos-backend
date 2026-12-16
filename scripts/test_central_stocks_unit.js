/**
 * Centralized `stocks` table unit & concurrency tests.
 * Verifies:
 *  - Track Stock filtering, aggregation, and missing-record OOS handling
 *  - Business + location + variation isolation inside `stocks`
 *  - Open Dine-In incremental validation (`excludeOrderId`)
 *  - Concurrent order placement atomic deduction (`409 OUT_OF_STOCK`, no negative stock)
 *  - Duplicate cancellation / refund restoration prevention (`restored_quantity` cap)
 *  - Strict write isolation: `upsertStock` writes only to `stocks` (never `products` or `product_locations` stock)
 *
 * Run: node scripts/test_central_stocks_unit.js
 */
const assert = require('assert');
const db = require('../config/db');
const stockService = require('../services/stockService');
const stockController = require('../controllers/stockController');

function createMockDbState() {
  return {
    businesses: [{ id: 'biz-a' }, { id: 'biz-b' }],
    locations: [
      { id: 10, business_id: 'biz-a', is_default: 1, is_active: 1 },
      { id: 20, business_id: 'biz-a', is_default: 0, is_active: 1 },
      { id: 30, business_id: 'biz-b', is_default: 1, is_active: 1 },
    ],
    products: [
      { id: 1, business_id: 'biz-a', name: 'Tracked Burger', sku: 'BG-1', has_variations: 0, track_stock_loc10: 1, track_stock_loc20: 1 },
      { id: 2, business_id: 'biz-a', name: 'Unlimited Cola', sku: 'CL-1', has_variations: 0, track_stock_loc10: 0, track_stock_loc20: 0 },
      { id: 3, business_id: 'biz-a', name: 'Missing Record Soup', sku: 'SP-1', has_variations: 0, track_stock_loc10: 1, track_stock_loc20: 1 },
      { id: 4, business_id: 'biz-a', name: 'T-Shirt', sku: 'TS-0', has_variations: 1, track_stock_loc10: 0, track_stock_loc20: 0 },
      { id: 5, business_id: 'biz-b', name: 'Other Biz Item', sku: 'OB-1', has_variations: 0, track_stock_loc30: 1 },
    ],
    variations: [
      { id: 101, business_id: 'biz-a', product_id: 4, combination_label: 'Size: M', sku: 'TS-M', track_stock_loc10: 1 },
      { id: 102, business_id: 'biz-a', product_id: 4, combination_label: 'Size: L', sku: 'TS-L', track_stock_loc10: 1 },
      { id: 103, business_id: 'biz-a', product_id: 4, combination_label: 'Size: XL', sku: 'TS-XL', track_stock_loc10: 0 },
    ],
    stocks: [
      { id: 901, business_id: 'biz-a', location_id: 10, product_id: 1, variation_id: null, variation_scope_id: 0, stock: 8 },
      { id: 902, business_id: 'biz-a', location_id: 20, product_id: 1, variation_id: null, variation_scope_id: 0, stock: 2 },
      { id: 903, business_id: 'biz-a', location_id: 10, product_id: 4, variation_id: 101, variation_scope_id: 101, stock: 5 },
      { id: 904, business_id: 'biz-a', location_id: 10, product_id: 4, variation_id: 102, variation_scope_id: 102, stock: 0 },
      { id: 905, business_id: 'biz-b', location_id: 30, product_id: 5, variation_id: null, variation_scope_id: 0, stock: 12 },
    ],
    transactions: [
      { id: 700, business_id: 'biz-a', location_id: 10, order_status: 'KitchenIn' },
    ],
    orderItems: [
      { id: 5001, order_id: 700, product_id: 1, variation_id: null, quantity: 3, refunded_quantity: 0, restored_quantity: 0 },
    ],
    movements: [],
    executedSql: [],
    lockChain: Promise.resolve(),
  };
}

function makeRunner(state) {
  const execute = async (sql, params = []) => {
    const clean = sql.replace(/\s+/g, ' ').trim();
    state.executedSql.push({ sql: clean, params: [...params] });

    // Never allow product/location direct stock writes during stock operations!
    if (/UPDATE\s+products\s+SET\s+[^\n]*\bstock\b/i.test(clean) ||
        /UPDATE\s+product_locations\s+SET\s+[^\n]*\bstock\b/i.test(clean) ||
        /UPDATE\s+product_variation_locations\s+SET\s+[^\n]*\bstock\b/i.test(clean)) {
      throw new Error(`FORBIDDEN_DIRECT_STOCK_WRITE: ${clean}`);
    }

    if (/SELECT .*FROM (business_)?locations WHERE business_id = \? AND id IN/i.test(clean)) {
      const [bizId, ...ids] = params;
      const numIds = ids.map(Number);
      const locs = state.locations
        .filter((l) => l.business_id === String(bizId) && numIds.includes(l.id))
        .map((l) => ({ ...l, status: 'Active' }));
      return [locs];
    }

    if (/SELECT id, name, is_default FROM business_locations/i.test(clean) ||
        /SELECT id FROM business_locations/i.test(clean)) {
      const bizId = String(params[0]);
      const match = state.locations.find((l) => l.business_id === bizId && l.is_default === 1) ||
        state.locations.find((l) => l.business_id === bizId);
      return [match ? [match] : []];
    }

    if (/SELECT .*FROM business_locations WHERE id = \? AND business_id = \?/i.test(clean)) {
      const [locId, bizId] = params;
      const loc = state.locations.find((l) => l.id === Number(locId) && l.business_id === String(bizId));
      return [loc ? [loc] : []];
    }

    if (/FROM products p LEFT JOIN product_locations pl/i.test(clean) &&
        /WHERE p\.id = \? AND p\.business_id = \?/i.test(clean)) {
      const [locId, pid, bizId] = params;
      const p = state.products.find((pr) => pr.id === Number(pid) && pr.business_id === String(bizId));
      if (!p) return [[]];
      return [[{
        id: p.id,
        name: p.name,
        has_variations: p.has_variations,
        pl_id: Number(locId) * 10 + p.id,
        track_stock: p[`track_stock_loc${locId}`] ?? 0,
      }]];
    }

    if (/FROM products p LEFT JOIN product_locations pl/i.test(clean)) {
      const locId = Number(params[0]);
      const bizId = String(params[2]);
      const ids = params.slice(3).map(Number);
      const out = state.products
        .filter((p) => p.business_id === bizId && ids.includes(p.id))
        .map((p) => ({
          product_id: p.id,
          product_name: p.name,
          sku: p.sku,
          has_variations: p.has_variations,
          track_stock: p[`track_stock_loc${locId}`] ?? 0,
        }));
      return [out];
    }

    if (/FROM product_variations pv LEFT JOIN product_variation_locations pvl/i.test(clean)) {
      const [locId, vid, pid, bizId] = params;
      const v = state.variations.find((vr) => vr.id === Number(vid) && vr.product_id === Number(pid) && vr.business_id === String(bizId));
      if (!v) return [[]];
      return [[{
        id: v.id,
        combination_label: v.combination_label,
        sku: v.sku,
        pvl_id: Number(locId) * 100 + v.id,
        track_stock: locId === 10 ? (v.track_stock_loc10 ?? 0) : 0,
      }]];
    }

    if (/FROM product_variations pv JOIN products p/i.test(clean)) {
      const locId = Number(params[0]);
      const bizId = String(params[2]);
      const ids = params.slice(3).map(Number);
      const out = state.variations
        .filter((v) => v.business_id === bizId && ids.includes(v.id))
        .map((v) => {
          const p = state.products.find((pr) => pr.id === v.product_id);
          return {
            variation_id: v.id,
            product_id: v.product_id,
            combination_label: v.combination_label,
            sku: v.sku,
            product_name: p ? p.name : 'Unknown',
            track_stock: locId === 10 ? (v.track_stock_loc10 ?? 0) : 0,
          };
        });
      return [out];
    }

    if (/FROM transactions t JOIN order_items oi ON oi\.order_id = t\.id/i.test(clean)) {
      const [orderId, bizId, locId] = params;
      const tx = state.transactions.find(
        (t) => t.id === Number(orderId) && t.business_id === String(bizId) && t.location_id === Number(locId)
      );
      if (!tx) return [[]];
      const rows = state.orderItems
        .filter((oi) => oi.order_id === tx.id)
        .map((oi) => ({
          product_id: oi.product_id,
          variation_scope_id: oi.variation_id || 0,
          total_qty: oi.quantity,
        }));
      return [rows];
    }

    if (/SELECT product_id, variation_scope_id, stock FROM stocks/i.test(clean)) {
      const [bizId, locId, ...rest] = params;
      const pids = rest.map(Number);
      const rows = state.stocks.filter(
        (s) => s.business_id === String(bizId) && s.location_id === Number(locId) && pids.includes(s.product_id)
      );
      return [rows];
    }

    if (/SELECT id, stock FROM stocks WHERE business_id = \? AND location_id = \? AND product_id = \? AND variation_scope_id = \?/i.test(clean)) {
      const [bizId, locId, prodId, vScope] = params;
      const row = state.stocks.find(
        (s) =>
          s.business_id === String(bizId) &&
          s.location_id === Number(locId) &&
          s.product_id === Number(prodId) &&
          s.variation_scope_id === Number(vScope)
      );
      return [row ? [{ ...row }] : []];
    }

    if (/UPDATE stocks SET stock = stock - \?, updated_at = NOW\(\) WHERE id = \? AND stock >= \?/i.test(clean)) {
      const [delta, id, minReq] = params;
      const row = state.stocks.find((s) => s.id === Number(id) && s.stock >= Number(minReq));
      if (!row) return [{ affectedRows: 0 }];
      row.stock -= Number(delta);
      return [{ affectedRows: 1 }];
    }

    if (/UPDATE stocks SET stock = stock \+ \?, updated_at = NOW\(\) WHERE id = \?/i.test(clean)) {
      const [addQty, id] = params;
      const row = state.stocks.find((s) => s.id === Number(id));
      if (!row) return [{ affectedRows: 0 }];
      row.stock += Number(addQty);
      return [{ affectedRows: 1 }];
    }

    if (/UPDATE stocks SET stock = \?, updated_at = NOW\(\) WHERE id = \?/i.test(clean)) {
      const [nextStock, id] = params;
      const row = state.stocks.find((s) => s.id === Number(id));
      if (!row) return [{ affectedRows: 0 }];
      row.stock = Number(nextStock);
      return [{ affectedRows: 1 }];
    }

    if (/INSERT INTO stocks/i.test(clean)) {
      const [bizId, locId, pid, vid, qty] = params;
      const vScope = vid ? Number(vid) : 0;
      let existing = state.stocks.find(
        (s) => s.business_id === String(bizId) && s.location_id === Number(locId) && s.product_id === Number(pid) && s.variation_scope_id === vScope
      );
      if (existing) {
        if (/stock \+ VALUES\(stock\)/i.test(clean)) {
          existing.stock += Number(qty);
        } else {
          existing.stock = Number(qty);
        }
      } else {
        state.stocks.push({
          id: 900 + state.stocks.length + 1,
          business_id: String(bizId),
          location_id: Number(locId),
          product_id: Number(pid),
          variation_id: vid ? Number(vid) : null,
          variation_scope_id: vScope,
          stock: Number(qty),
        });
      }
      return [{ affectedRows: 1, insertId: 999 }];
    }

    if (/INSERT INTO stock_movements/i.test(clean)) {
      state.movements.push({ sql: clean, params });
      return [{ affectedRows: 1, insertId: state.movements.length }];
    }

    if (/SELECT id, quantity, COALESCE\(refunded_quantity, 0\) AS refunded_quantity, COALESCE\(restored_quantity, 0\) AS restored_quantity FROM order_items/i.test(clean)) {
      const [oiId] = params;
      const oi = state.orderItems.find((o) => o.id === Number(oiId));
      return [oi ? [{ ...oi }] : []];
    }

    if (/UPDATE order_items SET restored_quantity = COALESCE\(restored_quantity, 0\) \+ \? WHERE id = \?/i.test(clean)) {
      const [qty, oiId] = params;
      const oi = state.orderItems.find((o) => o.id === Number(oiId));
      if (oi) oi.restored_quantity += Number(qty);
      return [{ affectedRows: oi ? 1 : 0 }];
    }

    throw new Error(`Unhandled mock SQL query: ${clean}`);
  };

  return {
    execute,
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };
}

async function runTests() {
  const origExecute = db.execute;
  const origGetConn = db.getConnection;

  try {
    // 1. Validate Track Stock filtering, aggregation, and untracked exclusion
    {
      const state = createMockDbState();
      const runner = makeRunner(state);

      // Product 2 (untracked) requests 999 units -> ignored; Product 1 requests 3+4=7 <= 8 -> valid!
      const okRes = await stockService.validateStockAvailability(runner, {
        businessId: 'biz-a',
        locationId: 10,
        items: [
          { product_id: 1, stock: 3 },
          { product_id: 1, stock: 4 },
          { product_id: 2, stock: 999 },
        ],
      });
      assert.strictEqual(okRes.valid, true);
      assert.strictEqual(okRes.insufficient_items.length, 0);

      // Missing stock record for tracked Product 3
      const missingRes = await stockService.validateStockAvailability(runner, {
        businessId: 'biz-a',
        locationId: 10,
        items: [{ product_id: 3, stock: 1 }],
      });
      assert.strictEqual(missingRes.valid, false);
      assert.strictEqual(missingRes.insufficient_items.length, 1);
      assert.strictEqual(missingRes.insufficient_items[0].reason, 'MISSING_STOCK_RECORD');
      assert.strictEqual(missingRes.insufficient_items[0].available_stock, 0);

      // Stock ID vs quantity check: stocks.id is 901, stock available is 8, requested 9 fails
      const overRes = await stockService.validateStockAvailability(runner, {
        businessId: 'biz-a',
        locationId: 10,
        items: [{ product_id: 1, stock: 9 }],
      });
      assert.strictEqual(overRes.valid, false);
      assert.strictEqual(overRes.insufficient_items[0].requested_stock, 9);
      assert.strictEqual(overRes.insufficient_items[0].available_stock, 8);

      // Variation validation: var 101 has 5 (valid for 2), var 102 has 0 (fails for 1), var 103 untracked (ignored)
      const varFail = await stockService.validateStockAvailability(runner, {
        businessId: 'biz-a',
        locationId: 10,
        items: [
          { product_id: 4, variation_id: 101, stock: 2 },
          { product_id: 4, variation_id: 102, stock: 1 },
          { product_id: 4, variation_id: 103, stock: 500 },
        ],
      });
      assert.strictEqual(varFail.valid, false);
      assert.strictEqual(varFail.insufficient_items.length, 1);
      assert.strictEqual(varFail.insufficient_items[0].variation_id, 102);

      // Branch isolation: biz-a loc 20 has stock=2 for product 1, even though loc 10 has 8
      const branchOver = await stockService.validateStockAvailability(runner, {
        businessId: 'biz-a',
        locationId: 20,
        items: [{ product_id: 1, stock: 3 }],
      });
      assert.strictEqual(branchOver.valid, false);
      assert.strictEqual(branchOver.insufficient_items[0].available_stock, 2);

      // Open Dine-In order excludeOrderId=700 already holds 3 units -> cart requesting 6 needs net 3 <= 8 (valid!)
      const dineInRes = await stockService.validateStockAvailability(runner, {
        businessId: 'biz-a',
        locationId: 10,
        excludeOrderId: 700,
        items: [{ product_id: 1, stock: 6 }],
      });
      assert.strictEqual(dineInRes.valid, true);
      console.log('✓ 1. Tracked validation, aggregation, variation & branch isolation passed');
    }

    // 2. Concurrent order placement atomic deduction & 409 conflict prevention
    {
      const state = createMockDbState();
      const baseRunner = makeRunner(state);

      // Two simultaneous orders each request 6 units when stock=8 -> first takes 6 (rem 2), second fails 409!
      const runSerializedLock = async (fn) => {
        const prev = state.lockChain;
        let release;
        state.lockChain = new Promise((res) => { release = res; });
        await prev;
        try {
          return await fn();
        } finally {
          release();
        }
      };

      const orderAttempt = (orderNum) =>
        runSerializedLock(async () => {
          // Simulate yielded microtask before lock write so both overlap in JS event loop
          await Promise.resolve();
          return stockService.applyTransactionalStockDelta(baseRunner, {
            businessId: 'biz-a',
            locationId: 10,
            orderNumber: orderNum,
            items: [
              { product_id: 1, quantity: 6 },
              { product_id: 2, quantity: 10 }, // untracked -> skipped!
            ],
            throwOnInsufficient: true,
          });
        });

      const results = await Promise.allSettled([orderAttempt('ORD-1'), orderAttempt('ORD-2')]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      assert.strictEqual(fulfilled.length, 1);
      assert.strictEqual(rejected.length, 1);
      assert.strictEqual(rejected[0].reason.statusCode, 409);
      assert.strictEqual(rejected[0].reason.code, 'OUT_OF_STOCK');

      // Stock should be exactly 2, never negative, and untracked item 2 must never be written
      const stockRow = state.stocks.find((s) => s.product_id === 1 && s.location_id === 10);
      assert.strictEqual(stockRow.stock, 2);
      assert.strictEqual(
        state.movements.filter((m) => m.params[2] === 2).length,
        0
      );
      console.log('✓ 2. Concurrency lock & atomic deduction prevented overselling (409 OUT_OF_STOCK)');
    }

    // 3. Cancellation / refund duplicate stock restoration guard (`restored_quantity` cap)
    {
      const state = createMockDbState();
      const runner = makeRunner(state);
      // Initially stock=8, order item 5001 had quantity=3
      // First restore (partial refund of 1 unit) -> stock becomes 9, restored_quantity=1
      const r1 = await stockService.restoreOrderStock(runner, {
        businessId: 'biz-a',
        locationId: 10,
        orderId: 700,
        items: [{ order_item_id: 5001, product_id: 1, quantity: 1 }],
        enforceOrderItemCap: true,
      });
      assert.strictEqual(r1[0].stock, 9);
      assert.strictEqual(state.orderItems[0].restored_quantity, 1);

      // Second restore (order cancelled: tries to restore full 3 units) -> capped at remaining 2! Total=11
      const r2 = await stockService.restoreOrderStock(runner, {
        businessId: 'biz-a',
        locationId: 10,
        orderId: 700,
        items: [{ order_item_id: 5001, product_id: 1, quantity: 3 }],
        enforceOrderItemCap: true,
      });
      assert.strictEqual(r2[0].stock, 11);
      assert.strictEqual(state.orderItems[0].restored_quantity, 3);

      // Third duplicate call -> 0 restored, no duplicate movement!
      const r3 = await stockService.restoreOrderStock(runner, {
        businessId: 'biz-a',
        locationId: 10,
        orderId: 700,
        items: [{ order_item_id: 5001, product_id: 1, quantity: 3 }],
        enforceOrderItemCap: true,
      });
      assert.strictEqual(r3.length, 0);
      assert.strictEqual(
        state.stocks.find((s) => s.product_id === 1 && s.location_id === 10).stock,
        11
      );
      console.log('✓ 3. Duplicate cancellation / refund restoration prevented via restored_quantity cap');
    }

    // 4. Controller `/api/stocks/validate` & `PUT /api/stocks` isolation
    {
      const state = createMockDbState();
      const runner = makeRunner(state);
      db.execute = runner.execute;
      db.getConnection = async () => runner;

      const makeRes = () => {
        const res = { statusCode: 200, payload: null };
        res.status = (c) => { res.statusCode = c; return res; };
        res.json = (p) => { res.payload = p; return res; };
        return res;
      };

      // Validate insufficient item -> 409 OUT_OF_STOCK with valid: false
      const res409 = makeRes();
      await stockController.validateStocks(
        { businessId: 'biz-a', headers: {}, query: {}, body: { location_id: 10, items: [{ product_id: 4, variation_id: 102, stock: 1 }] } },
        res409
      );
      assert.strictEqual(res409.statusCode, 409);
      assert.strictEqual(res409.payload.valid, false);
      assert.strictEqual(res409.payload.code, 'OUT_OF_STOCK');

      // Validate valid tracked variation -> 200 valid: true
      const res200 = makeRes();
      await stockController.validateStocks(
        { businessId: 'biz-a', headers: {}, query: {}, body: { location_id: 10, items: [{ product_id: 4, variation_id: 101, stock: 5 }] } },
        res200
      );
      assert.strictEqual(res200.statusCode, 200);
      assert.strictEqual(res200.payload.valid, true);

      // Upsert missing stock record for variation 102 -> writes strictly to `stocks`, never `products` or `product_locations`
      const resUpsert = makeRes();
      await stockController.upsertStock(
        {
          businessId: 'biz-a',
          headers: {},
          query: {},
          body: { location_id: 10, product_id: 4, variation_id: 102, stock: 15 },
          user: { id: 1, role: 'Admin' },
        },
        resUpsert
      );
      assert.strictEqual(resUpsert.statusCode, 200);
      assert.strictEqual(resUpsert.payload.success, true);
      assert.strictEqual(resUpsert.payload.data.stock, 15);
      assert.strictEqual(
        state.stocks.find((s) => s.variation_id === 102 && s.location_id === 10).stock,
        15
      );
      console.log('✓ 4. Controller validateStocks & upsertStock isolated strictly to `stocks`');
    }

    console.log('\nALL CENTRALIZED STOCKS BACKEND TESTS PASSED!');
  } finally {
    db.execute = origExecute;
    db.getConnection = origGetConn;
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
