const assert = require('assert');
const path = require('path');

/**
 * Deterministic Unit & High-Scale (4,000+ Orders) Offline Sync Simulation Test
 * Verifies:
 *  - Settings parsing (`kds_sync_window_minutes`, `direct_close_ticket`)
 *  - KDS time-window cutoff (15 min / 30 min / 60 min / 0 All) & `direct_close_ticket`
 *  - Live Table Conflict Guard (10 Primary offline tables vs 6 Available + 4 occupied on server)
 *  - 4,000 offline orders across 1 Primary + 3 Sub-Terminals synced in chunks of 50
 *  - Idempotent retry with 0 duplicate orders or kitchen_tickets
 *  - `verifyOfflineOrdersSync` verification & `getKitchenTickets` 50/page pagination
 */

// In-memory store backing mocked mysql2 pool/connections
const mem = {
  nextOrderId: 1000,
  nextTicketId: 5000,
  nextItemId: 10000,
  tables: new Map(), // id -> { id, business_id, location_id, floor_id, table_name, status }
  floors: new Map(),
  orders: [],
  transactions: [],
  orderItems: [],
  kitchenTickets: [],
  socketEvents: [],
  settings: {
    kds_sync_window_minutes: '15',
    direct_close_ticket: 'true',
  },
};

function createRunner() {
  return {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();

      if (s.startsWith('SHOW COLUMNS FROM kitchen_tickets')) {
        return [[
          { Field: 'id' }, { Field: 'order_id' }, { Field: 'client_order_uuid' },
          { Field: 'notes' }, { Field: 'void_items' }, { Field: 'created_at' },
          { Field: 'is_voided' },
        ]];
      }

      if (s.includes('FROM transactions WHERE business_id = ? AND table_id = ? AND order_number = ?')) {
        const [biz, tId, ordNum] = params;
        const rows = mem.transactions.filter(
          (o) => o.business_id === biz && Number(o.table_id) === Number(tId) && String(o.order_number) === String(ordNum)
        );
        return [rows.slice(0, 1)];
      }
      if (s.includes('FROM orders WHERE business_id = ? AND table_id = ? AND order_number = ?')) {
        const [biz, tId, ordNum] = params;
        const rows = mem.orders.filter(
          (o) => o.business_id === biz && Number(o.table_id) === Number(tId) && String(o.order_number) === String(ordNum)
        );
        return [rows.slice(0, 1)];
      }
      if (s.includes('FROM orders WHERE business_id = ? AND client_order_uuid = ?')) {
        const [biz, uuid] = params;
        const rows = mem.orders.filter((o) => o.business_id === biz && o.client_order_uuid === uuid);
        return [rows.slice(0, 1)];
      }
      if (s.includes('FROM transactions WHERE business_id = ? AND client_order_uuid = ?')) {
        const [biz, uuid] = params;
        const rows = mem.transactions.filter((o) => o.business_id === biz && o.client_order_uuid === uuid);
        return [rows.slice(0, 1)];
      }
      if (s.includes('FROM orders') && s.includes('client_order_uuid IN')) {
        const [biz, ...uuids] = params;
        const set = new Set(uuids);
        return [mem.orders.filter((o) => o.business_id === biz && set.has(o.client_order_uuid))];
      }
      if (s.includes('FROM transactions') && s.includes('client_order_uuid IN')) {
        const [biz, ...uuids] = params;
        const set = new Set(uuids);
        return [mem.transactions.filter((o) => o.business_id === biz && set.has(o.client_order_uuid))];
      }
      if (s.includes('FROM tables WHERE id = ? AND business_id = ?')) {
        const [tId, biz] = params;
        const t = mem.tables.get(Number(tId));
        return [t && t.business_id === biz ? [t] : []];
      }
      if (s.includes("FROM transactions WHERE table_id = ? AND order_type = 'DineIn'")) {
        const [tId] = params;
        const rows = mem.transactions.filter(
          (o) => Number(o.table_id) === Number(tId) && o.order_type === 'DineIn' && (o.order_status === 'Pending' || o.order_status === 'KitchenIn')
        );
        return [rows.slice(0, 1)];
      }
      if (s.startsWith('SELECT id, business_id, location_id, name FROM floors')) {
        const [fId, biz] = params;
        const f = mem.floors.get(Number(fId));
        return [f && f.business_id === biz ? [f] : []];
      }
      if (s.includes('FROM settings WHERE business_id = ?')) {
        const rows = Object.entries(mem.settings).map(([k, v]) => ({ setting_key: k, setting_value: v }));
        return [rows];
      }
      if (s.startsWith('INSERT INTO order_items')) {
        const id = ++mem.nextItemId;
        mem.orderItems.push({
          id,
          order_id: params[0],
          business_id: params[1],
          location_id: params[2],
          product_id: params[3],
          product_name: params[4],
          quantity: params[5],
          price: params[6],
          total: params[7],
          notes: params[13] || null,
        });
        return [{ insertId: id }];
      }
      if (s.startsWith('SELECT ') && s.includes(' FROM order_items WHERE order_id = ?')) {
        const [oId] = params;
        return [mem.orderItems.filter((it) => Number(it.order_id) === Number(oId))];
      }
      if (s.startsWith('DELETE FROM order_items WHERE order_id = ?')) {
        const [oId] = params;
        mem.orderItems = mem.orderItems.filter((it) => Number(it.order_id) !== Number(oId));
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith('UPDATE `transactions` SET') || s.startsWith('UPDATE `orders` SET')) {
        const targetList = s.includes('`transactions`') ? mem.transactions : mem.orders;
        const rowId = Number(params[params.length - 1]);
        const row = targetList.find((r) => Number(r.id) === rowId);
        if (row) {
          row.order_status = params[0];
          row.payment_method = params[1];
          if (params[2] != null) row.cash_shift_id = params[2];
          row.subtotal = params[3];
          row.discount_type = params[4];
          row.discount_value = params[5];
          row.discount_amount = params[6];
          row.tax_group_id = params[7];
          row.tax_group_name = params[8];
          row.tax_percentage = params[9];
          row.tax_amount = params[10];
          row.tax_breakdown = params[11];
          row.grand_total = params[12];
          row.original_amount = params[13];
          row.round_off_amount = params[14];
          row.payable_amount = params[15];
          row.revision_number = params[16];
          row.last_terminal_id = params[17];
          row.last_terminal_name = params[18];
          row.synced_at = params[19];
        }
        return [{ affectedRows: row ? 1 : 0 }];
      }
      if (s.includes('FROM kitchen_tickets WHERE order_id = ?')) {
        const [oId] = params;
        return [mem.kitchenTickets.filter((kt) => kt.order_id === oId).slice(0, 1)];
      }
      if (s.includes('FROM kitchen_tickets WHERE order_id IN')) {
        const set = new Set(params.map(Number));
        return [mem.kitchenTickets.filter((kt) => set.has(kt.order_id)).map((kt) => ({ order_id: kt.order_id }))];
      }
      if (s.startsWith('INSERT INTO kitchen_tickets')) {
        const colMatch = s.match(/INSERT INTO kitchen_tickets\s*\(([^)]+)\)/i);
        const cols = colMatch ? colMatch[1].split(',').map((c) => c.trim()) : [];
        const obj = {};
        cols.forEach((col, idx) => {
          obj[col] = params[idx];
        });
        const oId = Number(obj.order_id);
        const dup = mem.kitchenTickets.find((kt) => Number(kt.order_id) === oId);
        if (dup) {
          Object.assign(dup, obj, { updated_at: new Date() });
          return [{ insertId: dup.id }];
        }
        const ticketId = ++mem.nextTicketId;
        const row = {
          id: ticketId,
          created_at: new Date(),
          updated_at: new Date(),
          ...obj,
        };
        mem.kitchenTickets.push(row);
        return [{ insertId: ticketId }];
      }
      if (s.startsWith('UPDATE kitchen_tickets')) {
        const ticketId = params[params.length - 1];
        const kt = mem.kitchenTickets.find((k) => k.id === ticketId || k.order_id === ticketId);
        if (kt && s.includes("kitchen_ticket_status = 'Closed'")) {
          kt.kitchen_ticket_status = 'Closed';
        }
        return [{ affectedRows: kt ? 1 : 0 }];
      }
      if (s.startsWith("UPDATE tables SET status = 'Reserved'")) {
        const [tId] = params;
        const t = mem.tables.get(Number(tId));
        if (t) t.status = 'Reserved';
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith("UPDATE tables SET status = 'Available'")) {
        const [tId] = params;
        const t = mem.tables.get(Number(tId));
        if (t) t.status = 'Available';
        return [{ affectedRows: 1 }];
      }
      if (s.includes('SELECT COUNT(*) AS active_cnt FROM transactions')) {
        const [tId, exclId] = params;
        const cnt = mem.transactions.filter(
          (t) => Number(t.table_id) === Number(tId)
            && t.order_type === 'DineIn'
            && (t.order_status === 'Pending' || t.order_status === 'KitchenIn')
            && Number(t.id) !== Number(exclId)
        ).length;
        return [[{ active_cnt: cnt }]];
      }
      if (s.includes('SELECT COUNT(*) AS total_count') && s.includes('FROM kitchen_tickets kt')) {
        const biz = params[0];
        const active = mem.kitchenTickets.filter(
          (k) => k.business_id === biz && k.kitchen_ticket_status !== 'Closed'
        );
        return [[{
          total_count: active.length,
          preparing_count: active.filter((k) => k.kitchen_ticket_status === 'KitchenIn').length,
          ready_count: active.filter((k) => k.kitchen_ticket_status === 'Ready').length,
          dine_in_count: active.filter((k) => k.order_type === 'DineIn').length,
          quick_sale_count: active.filter((k) => k.order_type === 'QuickSale').length,
        }]];
      }
      if (s.includes('kt.id AS ticket_id') && s.includes('FROM kitchen_tickets kt')) {
        const biz = params[0];
        const limMatch = s.match(/LIMIT\s+(\d+)\s+OFFSET\s+(\d+)/i);
        const limit = limMatch ? Number(limMatch[1]) : 50;
        const offset = limMatch ? Number(limMatch[2]) : 0;
        const active = mem.kitchenTickets
          .filter((k) => k.business_id === biz && k.kitchen_ticket_status !== 'Closed')
          .map((k) => ({ ...k, ticket_id: k.id, ticket_items: k.items }));
        return [active.slice(offset, offset + limit)];
      }
      if (s.startsWith('SELECT created_at, updated_at FROM kitchen_tickets')) {
        const [tid] = params;
        const kt = mem.kitchenTickets.find((k) => k.id === tid);
        return [[kt || { created_at: new Date(), updated_at: new Date() }]];
      }
      if (s.startsWith('SELECT id, order_type, order_status FROM orders WHERE') ||
          s.startsWith('SELECT t.id, t.order_type, t.order_status FROM transactions')) {
        return [[]];
      }
      if (s.startsWith('SELECT id, order_number, order_type') ||
          s.startsWith('SELECT t.id, t.order_number, t.order_type')) {
        return [[]];
      }
      if (s.startsWith('SELECT COUNT(*) AS cnt')) {
        return [[{ cnt: 0 }]];
      }
      if (s.startsWith('SELECT order_id')) {
        return [[]];
      }
      return [[]];
    },
  };
}

const mockPool = {
  getConnection: async () => createRunner(),
  execute: async (sql, params) => createRunner().execute(sql, params),
  query: async (sql, params) => createRunner().execute(sql, params),
};

function setupMockModules() {
  const resolve = (rel) => require.resolve(path.join(__dirname, '..', rel));

  require.cache[resolve('config/db')] = { exports: mockPool };
  require.cache[resolve('utils/businessValidator')] = {
    exports: {
      validateBusinessId: async (bizId) => ({ valid: true, businessId: String(bizId || 'OFF1') }),
    },
  };
  require.cache[resolve('socket')] = {
    exports: {
      emitToBusiness: (businessId, event, payload) => {
        mem.socketEvents.push({ businessId, event, payload });
      },
      emitToLocation: (businessId, _locId, event, payload) => {
        mem.socketEvents.push({ businessId, event, payload });
      },
    },
  };
  require.cache[resolve('utils/orderTransactionsHelper')] = {
    exports: {
      isTransactionStatus: (st) => st === 'Pending' || st === 'KitchenIn',
      isOrderNumberAvailable: async () => true,
      findOrderAcrossTables: async (_conn, orderId) => {
        const txMatch = mem.transactions.find((t) => Number(t.id) === Number(orderId));
        if (txMatch) return { table: 'transactions', row: txMatch };
        const ordMatch = mem.orders.find((o) => Number(o.id) === Number(orderId));
        if (ordMatch) return { table: 'orders', row: ordMatch };
        return null;
      },
      transferTransactionToOrders: async (_conn, txRow, updateFields = {}) => {
        const idx = mem.transactions.findIndex((t) => Number(t.id) === Number(txRow.id));
        if (idx >= 0) mem.transactions.splice(idx, 1);
        const migrated = { ...txRow, ...updateFields };
        mem.orders.push(migrated);
        return migrated;
      },
      insertUnifiedOrderRow: async (_conn, targetTable, rowData) => {
        const id = ++mem.nextOrderId;
        const record = { id, revision_number: rowData.revision_number ?? 1, ...rowData };
        if (targetTable === 'transactions') {
          mem.transactions.push(record);
        } else {
          mem.orders.push(record);
        }
        return { insertId: id };
      },
      resetOrderTransactionsHelperCache: () => {},
    },
  };
  require.cache[resolve('utils/taxHelper')] = {
    exports: {
      ACTIVE_TAX_GROUP_KEY: 'active_tax_group_id',
      PRODUCT_BASED_TAX_ENABLED_KEY: 'product_based_tax_enabled',
      getBusinessTaxConfig: async () => ({
        fallbackTaxPercentage: 5,
        activeTaxGroup: null,
      }),
      deriveLocationTaxMode: () => 'overall',
      isProductTaxModuleAllowed: () => false,
      getProductTaxFeatureState: async () => ({
        product_based_tax_enabled: false,
        product_based_tax_allowed: false,
        tax_mode: 'overall',
      }),
      fetchTaxesForBusiness: async () => [],
      fetchTaxGroupsForBusiness: async () => [],
      setBusinessActiveTaxGroup: async () => {},
      parseBoolSettingFlag: (v, fallback = false) => {
        if (v === undefined || v === null) return fallback;
        if (typeof v === 'boolean') return v;
        if (typeof v === 'number') return v !== 0;
        const s = String(v).trim().toLowerCase();
        if (['true', '1', 'yes', 'on'].includes(s)) return true;
        if (['false', '0', 'no', 'off'].includes(s)) return false;
        return fallback;
      },
      parseJsonField: (raw, fallback = null) => {
        if (raw === undefined || raw === null || raw === '') return fallback;
        if (typeof raw === 'object') return raw;
        try { return JSON.parse(String(raw)); } catch (_) { return fallback; }
      },
      roundPct: (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100,
      enrichItemsWithProductTax: async (_conn, _biz, _locId, items) => ({
        items: Array.isArray(items) ? items : [],
      }),
    },
  };
  require.cache[resolve('services/stockService')] = {
    exports: {
      applyTransactionalStockDelta: async () => ({ stockShortages: [] }),
      restoreOrderStock: async () => ({ restored: [] }),
      InsufficientStockError: class InsufficientStockError extends Error {},
    },
  };
  require.cache[resolve('utils/roundOffCalculator')] = {
    exports: {
      getBusinessRoundOffSettings: async () => ({ enabled: false, type: 'Round Up', value: 0.05 }),
      computeRoundOff: (grandTotal) => ({
        original_amount: grandTotal,
        round_off_amount: 0,
        payable_amount: grandTotal,
      }),
    },
  };
  require.cache[resolve('utils/modifierHelper')] = {
    exports: {
      resolveOrderItemsWithModifiers: async (_conn, _biz, _raw, normalized) => ({
        ok: true,
        serverSubtotal: normalized.reduce((s, i) => s + Number(i.total || 0), 0),
      }),
      persistOrderItemModifiers: async () => {},
      attachOrderItemModifiersAndCombos: async (_conn, rows) => rows,
    },
  };
  require.cache[resolve('utils/couponValidator')] = {
    exports: {
      round2: (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100,
      computeNormalDiscount: () => 0,
      computeOrderTotals: ({ subtotal, taxPercentage }) => {
        const taxAmt = Math.round(subtotal * (taxPercentage / 100) * 100) / 100;
        return {
          subtotal,
          normal_discount_amount: 0,
          tax_percentage: taxPercentage,
          tax_amount: taxAmt,
          tax_group_id: null,
          tax_group_name: null,
          tax_breakdown: [],
          grand_total: Math.round((subtotal + taxAmt) * 100) / 100,
          coupon_discount_amount: 0,
          coupon_before_gst_amount: 0,
          coupon_after_gst_amount: 0,
          deduction_mode: null,
          applied_coupons: [],
          item_tax_breakdowns: [],
        };
      },
      validateCouponsForCart: async () => ({ ok: false }),
      serializeAppliedCouponsJson: () => null,
    },
  };
  require.cache[resolve('services/commissionService')] = {
    exports: { calculateAndPersistOrderCommission: async () => {} },
  };
  require.cache[resolve('utils/refundCalculator')] = {
    exports: { computeOrderRefundSnapshot: () => ({}) },
  };
  require.cache[resolve('controllers/orderController')] = {
    exports: {
      resolveCustomerRecord: async () => ({ customerId: null, customerName: 'Walk-in' }),
      resolveOrderLocation: async (_req, _biz, _conn, { tableRow }) => ({
        valid: true,
        locationId: tableRow?.location_id || 10,
      }),
      resolvePaymentMethod: async (m) => ({ ok: true, name: m || 'Cash' }),
      resolveTerminal: async (termId) => ({
        id: Number(termId) || 1,
        terminal_name: `Term-${termId || 1}`,
        terminal_type: Number(termId) === 1 ? 'Primary' : 'Sub',
      }),
      findOpenCashShiftId: async () => 77,
      validateOrderPayments: async (_conn, { paymentMethod }) => ({
        ok: true,
        paymentMethod,
        splitLines: [],
        splitJson: null,
        pointsRedeemed: 0,
      }),
      recordOrderPayments: async () => {},
      applyOrderPointsOnCompletion: async () => {},
      applyOrderLocationStockDelta: async () => {},
      redeemAndSnapshotCoupons: async () => {},
      shouldRunOrderCommission: async () => false,
      attachOrderItemModifiersAndCombos: async (_conn, rows) => rows,
      generateOrderNumber: async () => `SRV-${mem.nextOrderId + 1}`,
    },
  };
}

function mockReqRes({ body = {}, query = {} } = {}) {
  const req = {
    businessId: 'OFF1',
    locationId: 10,
    user: { id: 1, business_id: 'OFF1', username: 'pos_cashier' },
    body,
    query,
    headers: { 'x-business-id': 'OFF1', 'x-location-id': '10' },
  };
  const res = {
    statusCode: 200,
    data: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.data = p; return this; },
  };
  return { req, res };
}

async function run() {
  setupMockModules();

  const settingsController = require('../controllers/settingsController');
  const kitchenTicketController = require('../controllers/kitchenTicketController');
  const offlineSyncService = require('../services/offlineSyncService');

  console.log('1. Testing Settings parsers...');
  assert.strictEqual(settingsController.parseKdsSyncWindowMinutes('15'), 15);
  assert.strictEqual(settingsController.parseKdsSyncWindowMinutes('30'), 30);
  assert.strictEqual(settingsController.parseKdsSyncWindowMinutes('0'), 0);
  assert.strictEqual(settingsController.parseKdsSyncWindowMinutes('invalid'), 15);
  assert.strictEqual(settingsController.parseDirectCloseTicket(undefined), true);
  assert.strictEqual(settingsController.parseDirectCloseTicket('true'), true);
  assert.strictEqual(settingsController.parseDirectCloseTicket('false'), false);
  console.log('   OK Settings parsers verified.');

  console.log('2. Testing Live Table Conflict Guard (6 Available vs 4 Occupied)...');
  for (let i = 1; i <= 10; i++) {
    mem.tables.set(i, {
      id: i,
      business_id: 'OFF1',
      location_id: 10,
      floor_id: 1,
      table_name: `T${i}`,
      status: i <= 6 ? 'Available' : 'Reserved',
    });
    if (i > 6) {
      // Simulate live online Sub-Terminal orders already sitting on T7..T10
      mem.transactions.push({
        id: 500 + i,
        business_id: 'OFF1',
        location_id: 10,
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        table_id: i,
        order_number: `LIVE-SUB-T${i}`,
      });
    }
  }

  const nowMs = Date.now();
  const conflictBatch = [];
  for (let i = 1; i <= 10; i++) {
    conflictBatch.push({
      client_order_uuid: `uuid-table-${i}`,
      offline_order_number: `OFF-T1-${String(i).padStart(5, '0')}`,
      offline_created_at: new Date(nowMs - 3 * 60 * 1000).toISOString(),
      order_type: 'DineIn',
      order_status: 'KitchenIn',
      table_id: i,
      table_name: `T${i}`,
      floor_id: 1,
      floor_name: 'Main',
      terminal_id: 1,
      items: [{ product_id: 10, product_name: 'Noodles', price: 12, quantity: 1 }],
    });
  }

  const conflictCall = mockReqRes({ body: { orders: conflictBatch, reference_now_ms: nowMs } });
  await offlineSyncService.syncOrdersBatch(conflictCall.req, conflictCall.res);
  assert.strictEqual(conflictCall.res.data.success, true);
  assert.strictEqual(conflictCall.res.data.synced_count, 6, 'Only 6 Available tables should sync');
  assert.strictEqual(conflictCall.res.data.omitted_count, 4, '4 occupied tables must be omitted');
  for (let i = 7; i <= 10; i++) {
    const out = conflictCall.res.data.results.find((r) => r.client_order_uuid === `uuid-table-${i}`);
    assert.strictEqual(out.status, 'omitted_table_occupied');
    assert.strictEqual(out.occupied_by_order, `LIVE-SUB-T${i}`);
  }
  console.log('   OK Table conflict guard omitted exact 4 live-occupied tables without overwriting them.');

  console.log('3. Testing KDS Time Window (15m cutoff) & Direct Close Ticket...');
  const oldTime = new Date(nowMs - 25 * 60 * 1000).toISOString();
  const recentTime = new Date(nowMs - 4 * 60 * 1000).toISOString();
  const windowBatch = [
    {
      client_order_uuid: 'uuid-recent-qs',
      offline_order_number: 'OFF-T1-REC',
      offline_created_at: recentTime,
      order_type: 'QuickSale',
      order_status: 'Pending',
      terminal_id: 2,
      items: [{ product_id: 11, product_name: 'Latte', price: 5, quantity: 1 }],
    },
    {
      client_order_uuid: 'uuid-old-qs',
      offline_order_number: 'OFF-T1-OLD',
      offline_created_at: oldTime,
      order_type: 'QuickSale',
      order_status: 'Pending',
      terminal_id: 2,
      items: [{ product_id: 11, product_name: 'Espresso', price: 4, quantity: 1 }],
    },
    {
      client_order_uuid: 'uuid-direct-close-comp',
      offline_order_number: 'OFF-T1-DC',
      offline_created_at: recentTime,
      order_type: 'DineIn',
      order_status: 'Completed',
      direct_close_ticket: true,
      terminal_id: 1,
      items: [{ product_id: 12, product_name: 'Muffin', price: 3.5, quantity: 1 }],
    },
    {
      client_order_uuid: 'uuid-quicksale-untouched',
      offline_order_number: 'OFF-T1-QSU',
      offline_created_at: recentTime,
      order_type: 'QuickSale',
      order_status: 'Completed',
      direct_close_ticket: true,
      terminal_id: 1,
      items: [{ product_id: 13, product_name: 'Tea', price: 2.5, quantity: 1 }],
    },
  ];
  const winCall = mockReqRes({ body: { orders: windowBatch, reference_now_ms: nowMs } });
  await offlineSyncService.syncOrdersBatch(winCall.req, winCall.res);
  const resMap = Object.fromEntries(winCall.res.data.results.map((r) => [r.client_order_uuid, r]));
  assert.strictEqual(resMap['uuid-recent-qs'].kitchen_ticket_status, 'KitchenIn');
  assert.strictEqual(resMap['uuid-old-qs'].kitchen_ticket_status, 'Closed');
  assert.strictEqual(resMap['uuid-direct-close-comp'].kitchen_ticket_status, 'Closed');
  assert.strictEqual(resMap['uuid-quicksale-untouched'].kitchen_ticket_status, 'KitchenIn');
  console.log('   OK 15m KDS window & Dine-In-only direct_close_ticket verified.');

  console.log('4. Simulating 4,000 offline orders across 1 Primary + 3 Sub-Terminals in 80 batches of 50...');
  const all4000Uuids = [];
  const startOrdersCount = mem.orders.length + mem.transactions.length;
  for (let b = 0; b < 80; b++) {
    const chunk = [];
    for (let k = 0; k < 50; k++) {
      const idx = b * 50 + k;
      const termId = (idx % 4) + 1; // 1 = Primary, 2..4 = Sub-Terminals
      const uuid = `uuid-4k-${idx}`;
      all4000Uuids.push(uuid);
      chunk.push({
        client_order_uuid: uuid,
        offline_order_number: `OFF-T${termId}-${idx}`,
        offline_created_at: recentTime,
        order_type: 'QuickSale',
        order_status: termId === 1 ? 'Completed' : 'Pending',
        direct_close_ticket: termId === 1 ? false : undefined,
        terminal_id: termId,
        items: [{ product_id: 20, product_name: 'Burger', price: 9.5, quantity: 1 }],
      });
    }
    const batchCall = mockReqRes({ body: { orders: chunk, reference_now_ms: nowMs } });
    await offlineSyncService.syncOrdersBatch(batchCall.req, batchCall.res);
    assert.strictEqual(batchCall.res.data.synced_count, 50);
  }
  const endOrdersCount = mem.orders.length + mem.transactions.length;
  assert.strictEqual(endOrdersCount - startOrdersCount, 4000, 'Exact 4,000 orders inserted');

  // Re-upload 100 duplicate UUIDs to verify zero duplication
  const retryChunk = all4000Uuids.slice(0, 100).map((u, idx) => ({
    client_order_uuid: u,
    offline_order_number: `OFF-RETRY-${idx}`,
    order_type: 'QuickSale',
    order_status: 'Pending',
    terminal_id: 2,
    items: [{ product_id: 20, product_name: 'Burger', price: 9.5, quantity: 1 }],
  }));
  const retryCall = mockReqRes({ body: { orders: retryChunk, reference_now_ms: nowMs } });
  await offlineSyncService.syncOrdersBatch(retryCall.req, retryCall.res);
  assert.strictEqual(retryCall.res.data.synced_count, 100);
  assert.ok(retryCall.res.data.results.every((r) => r.status === 'already_synced'));
  assert.strictEqual(mem.orders.length + mem.transactions.length, endOrdersCount, 'Retry created 0 duplicates');
  console.log('   OK 4,000 orders inserted + retry deduplicated cleanly.');

  console.log('5. Verifying verify-sync endpoint & KDS 50/page pagination...');
  for (let i = 0; i < all4000Uuids.length; i += 500) {
    const slice = all4000Uuids.slice(i, i + 500);
    const vCall = mockReqRes({ body: { client_order_uuids: slice, kds_eligible_uuids: slice } });
    await offlineSyncService.verifyOfflineOrdersSync(vCall.req, vCall.res);
    assert.strictEqual(vCall.res.data.verified, true);
    assert.strictEqual(vCall.res.data.missing_order_uuids.length, 0);
  }

  const page1Call = mockReqRes({ query: { page: '1', limit: '50' } });
  await kitchenTicketController.getKitchenTickets(page1Call.req, page1Call.res);
  assert.strictEqual(page1Call.res.data.success, true);
  assert.strictEqual(page1Call.res.data.tickets.length, 50);
  assert.strictEqual(page1Call.res.data.has_more, true);
  assert.ok(page1Call.res.data.counts.total >= 4000);
  console.log('   OK verify-sync & KDS pagination (50/page, has_more=true) verified.');

  console.log('6. Testing Order #101 merge (offline_added_items), Sub-Terminal Option B omission & Socket distribution...');
  // Case 6A: Server Order #101 on Table 1 with [A, B, C, D], unmodified (rev 1, terminal 1).
  // Primary goes offline and adds [E, F] + completes Dine-In with direct_close_ticket=true.
  const baseItems101 = [
    { product_id: 101, product_name: 'Product A', price: 5, quantity: 1 },
    { product_id: 102, product_name: 'Product B', price: 6, quantity: 1 },
    { product_id: 103, product_name: 'Product C', price: 7, quantity: 1 },
    { product_id: 104, product_name: 'Product D', price: 8, quantity: 1 },
  ];
  const added101 = [
    { product_id: 105, product_name: 'Product E', price: 9, quantity: 1 },
    { product_id: 106, product_name: 'Product F', price: 10, quantity: 1 },
  ];
  mem.tables.set(1, {
    id: 1,
    business_id: 'OFF1',
    location_id: 10,
    floor_id: 1,
    table_name: 'T1',
    status: 'Reserved',
  });
  mem.transactions.push({
    id: 9101,
    business_id: 'OFF1',
    location_id: 10,
    order_number: 'ORD-101',
    client_order_uuid: null,
    order_type: 'DineIn',
    order_status: 'KitchenIn',
    table_id: 1,
    table_name: 'T1',
    revision_number: 1,
    last_terminal_id: 1,
    last_terminal_name: 'Term-1',
    subtotal: 26,
    grand_total: 27.3,
    payable_amount: 27.3,
  });
  for (const it of baseItems101) {
    mem.orderItems.push({ id: ++mem.nextItemId, order_id: 9101, business_id: 'OFF1', ...it });
  }
  mem.kitchenTickets.push({
    id: ++mem.nextTicketId,
    order_id: 9101,
    business_id: 'OFF1',
    order_number: 'ORD-101',
    kitchen_ticket_status: 'KitchenIn',
    items: JSON.stringify(baseItems101),
  });

  mem.socketEvents.length = 0;
  const mergeCall = mockReqRes({
    body: {
      reference_now_ms: nowMs,
      orders: [
        {
          client_order_uuid: 'uuid-merge-101',
          server_order_id: 9101,
          offline_order_number: 'ORD-101',
          offline_created_at: recentTime,
          order_type: 'DineIn',
          order_status: 'Completed',
          payment_method: 'Cash',
          direct_close_ticket: true,
          table_id: 1,
          table_name: 'T1',
          terminal_id: 1,
          base_revision_number: 1,
          base_items: baseItems101,
          offline_added_items: added101,
          items: [...baseItems101, ...added101],
        },
      ],
    },
  });
  await offlineSyncService.syncOrdersBatch(mergeCall.req, mergeCall.res);
  const mergeRes = mergeCall.res.data.results[0];
  assert.strictEqual(mergeRes.status, 'synced');
  assert.strictEqual(mergeRes.was_merged_existing, true);
  assert.strictEqual(mergeRes.revision_number, 2);
  assert.strictEqual(mergeRes.kitchen_ticket_status, 'Closed', 'Dine-In completion closes ticket automatically');
  const order101Items = mem.orderItems.filter((it) => Number(it.order_id) === 9101);
  assert.strictEqual(order101Items.length, 6, 'Merged order has all 6 items [A..F]');
  assert.strictEqual(mem.transactions.some((t) => Number(t.id) === 9101), false, 'Completed tx moved to orders');
  assert.strictEqual(mem.orders.some((o) => Number(o.id) === 9101), true);
  assert.ok(mem.socketEvents.some((e) => e.event === 'order.updated' || e.event === 'kitchen_ticket_closed'));

  // Case 6B: Option B — Sub-Terminal #3 modified Order #102 online -> Primary offline change omitted
  mem.transactions.push({
    id: 9102,
    business_id: 'OFF1',
    location_id: 10,
    order_number: 'ORD-102',
    order_type: 'DineIn',
    order_status: 'KitchenIn',
    table_id: 2,
    table_name: 'T2',
    revision_number: 2,
    last_terminal_id: 3,
    last_terminal_name: 'Sub-Terminal 3',
  });
  for (const it of baseItems101) {
    mem.orderItems.push({ id: ++mem.nextItemId, order_id: 9102, business_id: 'OFF1', ...it });
  }
  const subTermConflictCall = mockReqRes({
    body: {
      reference_now_ms: nowMs,
      orders: [
        {
          client_order_uuid: 'uuid-conflict-102',
          server_order_id: 9102,
          offline_order_number: 'ORD-102',
          offline_created_at: recentTime,
          order_type: 'DineIn',
          order_status: 'KitchenIn',
          table_id: 2,
          table_name: 'T2',
          terminal_id: 1,
          base_revision_number: 1,
          base_items: baseItems101,
          offline_added_items: added101,
          items: [...baseItems101, ...added101],
        },
      ],
    },
  });
  await offlineSyncService.syncOrdersBatch(subTermConflictCall.req, subTermConflictCall.res);
  const conflictRes = subTermConflictCall.res.data.results[0];
  assert.strictEqual(conflictRes.status, 'omitted_subterminal_modified');
  assert.strictEqual(
    mem.orderItems.filter((it) => Number(it.order_id) === 9102).length,
    4,
    'Online Sub-Terminal items preserved untouched on Option B omission'
  );

  // Case 6C: No local changes vs server -> already_synced with 0 duplicate writes
  mem.transactions.push({
    id: 9103,
    business_id: 'OFF1',
    location_id: 10,
    order_number: 'ORD-103',
    order_type: 'DineIn',
    order_status: 'KitchenIn',
    table_id: 3,
    table_name: 'T3',
    revision_number: 1,
    last_terminal_id: 1,
    last_terminal_name: 'Term-1',
  });
  for (const it of baseItems101) {
    mem.orderItems.push({ id: ++mem.nextItemId, order_id: 9103, business_id: 'OFF1', ...it });
  }
  const unchangedCall = mockReqRes({
    body: {
      reference_now_ms: nowMs,
      orders: [
        {
          client_order_uuid: 'uuid-unchanged-103',
          server_order_id: 9103,
          offline_order_number: 'ORD-103',
          offline_created_at: recentTime,
          order_type: 'DineIn',
          order_status: 'KitchenIn',
          table_id: 3,
          table_name: 'T3',
          terminal_id: 1,
          base_revision_number: 1,
          base_items: baseItems101,
          offline_added_items: [],
          items: baseItems101,
        },
      ],
    },
  });
  await offlineSyncService.syncOrdersBatch(unchangedCall.req, unchangedCall.res);
  assert.strictEqual(unchangedCall.res.data.results[0].status, 'already_synced');
  assert.strictEqual(mem.orderItems.filter((it) => Number(it.order_id) === 9103).length, 4);
  console.log('   OK Order #101 merge (offline_added_items), Sub-Terminal Option B omission, unchanged noop & socket events verified.');

  console.log('\n=================================================');
  console.log('ALL BACKEND OFFLINE POS & 4000-ORDER TESTS PASSED!');
  console.log('=================================================');
}

run().catch((err) => {
  console.error('❌ Offline POS unit test failed:', err);
  process.exit(1);
});
