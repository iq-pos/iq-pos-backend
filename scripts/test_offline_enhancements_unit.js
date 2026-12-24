const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Comprehensive verification suite covering Offline-to-Online Enhancements:
 *  - Req 1: Closed Completed/Cancelled Dine-In omission, Sub-Terminal conflict Omitted Changes,
 *           non-conflicting Dine-In merge preserving existing order_items & modifiers with zero
 *           duplication, KitchenIn transfer, client_order_uuid persistence, & verify-sync.
 *  - Req 2 & 3: Offline discount/coupon-only edits on existing Dine-In orders, percentage discount
 *           recomputation on merge, explicit Overall Tax (tax_group_id: null) vs Tax Group override
 *           vs Product-Based Tax sync.
 *  - Req 5: Z-Report `product_based_tax` calculation, refund deduction, shift consolidation, and PDF output.
 *  - Req 6: `validateOfflineSyncBatchStocks` + `syncOrdersBatch(validate_stock: true)` on a 300-order
 *           batch (200 valid synced, 100 out-of-stock skipped, existing online Dine-In base_items
 *           excluded from stock validation, retry after fix without re-syncing valid orders).
 */

const BIZ = 'ENH1';
const LOC_ID = 20;

const mem = {
  nextOrderId: 6000,
  nextItemId: 20000,
  nextTicketId: 9000,
  nextModId: 30000,
  nextStockId: 40000,
  locations: [{ id: LOC_ID, business_id: BIZ, name: 'Main Branch', is_default: 1, module_product_tax: 1, status: 'Active' }],
  tables: new Map(),
  floors: new Map(),
  orders: [],
  transactions: [],
  orderItems: [],
  orderItemModifiers: [],
  kitchenTickets: [],
  taxes: [
    { id: 1, business_id: BIZ, location_id: LOC_ID, name: 'CGST', percentage: 2.5, status: 'Active' },
    { id: 2, business_id: BIZ, location_id: LOC_ID, name: 'SGST', percentage: 2.5, status: 'Active' },
    { id: 3, business_id: BIZ, location_id: LOC_ID, name: 'Luxury Tax', percentage: 18, status: 'Active' },
  ],
  taxGroups: [
    { id: 10, business_id: BIZ, name: 'GST 5%', description: 'CGST+SGST', status: 'Active', is_default: 1, taxIds: [1, 2] },
  ],
  products: [
    { id: 1, business_id: BIZ, name: 'Classic Burger', sku: 'BRG-1', price: 100, has_variations: 0, track_stock_loc20: 0, product_tax_enabled: 0 },
    { id: 2, business_id: BIZ, name: 'Margherita Pizza', sku: 'PIZ-1', price: 200, has_variations: 0, track_stock_loc20: 0, product_tax_enabled: 0 },
    { id: 301, business_id: BIZ, name: 'Truffle Pasta', sku: 'TRF-1', price: 500, has_variations: 0, track_stock_loc20: 0, product_tax_enabled: 1, product_tax_type: 'tax', product_tax_id: 3, product_tax_group_id: null, product_tax_name: 'Luxury Tax', product_tax_percentage: 18 },
    { id: 101, business_id: BIZ, name: 'Online Kitchened Item (0 Stock)', sku: 'ONL-101', price: 120, has_variations: 0, track_stock_loc20: 1, product_tax_enabled: 0 },
    { id: 102, business_id: BIZ, name: 'Added Dessert', sku: 'ADD-102', price: 80, has_variations: 0, track_stock_loc20: 1, product_tax_enabled: 0 },
    { id: 201, business_id: BIZ, name: 'Offline Valid Item', sku: 'OFF-201', price: 50, has_variations: 0, track_stock_loc20: 1, product_tax_enabled: 0 },
    { id: 202, business_id: BIZ, name: 'Out Of Stock Coffee', sku: 'OOS-202', price: 90, has_variations: 0, track_stock_loc20: 1, product_tax_enabled: 0 },
    { id: 203, business_id: BIZ, name: 'Low Stock Brownie', sku: 'LOW-203', price: 60, has_variations: 0, track_stock_loc20: 1, product_tax_enabled: 0 },
  ],
  variations: [],
  stocks: [
    { id: 40001, business_id: BIZ, location_id: LOC_ID, product_id: 101, variation_id: null, variation_scope_id: 0, stock: 0 },
    { id: 40002, business_id: BIZ, location_id: LOC_ID, product_id: 102, variation_id: null, variation_scope_id: 0, stock: 50 },
    { id: 40003, business_id: BIZ, location_id: LOC_ID, product_id: 201, variation_id: null, variation_scope_id: 0, stock: 200 },
    { id: 40004, business_id: BIZ, location_id: LOC_ID, product_id: 202, variation_id: null, variation_scope_id: 0, stock: 0 },
    { id: 40005, business_id: BIZ, location_id: LOC_ID, product_id: 203, variation_id: null, variation_scope_id: 0, stock: 1 },
  ],
  coupons: [
    {
      id: 71,
      business_id: BIZ,
      coupon_name: 'Save 50',
      coupon_code: 'SAVE50',
      coupon_type: 'Discount',
      deduction_mode: 'before_gst',
      discount_type: 'fixed',
      discount_value: 50,
      min_purchase_amount: 100,
      min_quantity: 1,
      max_usage_limit: 0,
      usage_count: 0,
      status: 'Active',
      valid_from: null,
      valid_until: null,
      start_time: null,
      end_time: null,
    },
  ],
  settings: {
    tax_percentage: '8',
    active_tax_group_id: '10',
    product_based_tax_enabled: 'true',
    kds_sync_window_minutes: '15',
    direct_close_ticket: 'true',
    round_off_enabled: 'false',
    round_off_type: 'Round Up',
    round_off_value: '0.05',
  },
  stockMovements: [],
  couponRedemptions: [],
  socketEvents: [],
};

function parseWhereAssigns(setClause, params, row) {
  // Maps `col = COALESCE(?, col)` or `col = ?` cleanly from SQL SET assignments.
  const parts = setClause.split(/,(?![^()]*\))/);
  let pIdx = 0;
  for (const part of parts) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx < 0) continue;
    const col = trimmed.slice(0, eqIdx).trim().replace(/`/g, '');
    const rhs = trimmed.slice(eqIdx + 1).trim();
    const qMatches = rhs.match(/\?/g);
    const qCount = qMatches ? qMatches.length : 0;
    if (qCount === 0) {
      if (rhs === '1' || rhs === '0') row[col] = Number(rhs);
      continue;
    }
    const val = params[pIdx];
    pIdx += qCount;
    if (/^COALESCE\(\s*\?,/i.test(rhs)) {
      if (val !== undefined && val !== null) row[col] = val;
    } else {
      row[col] = val;
    }
  }
}

function createRunner() {
  let txSnapshot = null;
  return {
    beginTransaction: async () => {
      txSnapshot = {
        ordersLen: mem.orders.length,
        txLen: mem.transactions.length,
        itemsLen: mem.orderItems.length,
        modsLen: mem.orderItemModifiers.length,
        ktLen: mem.kitchenTickets.length,
        movLen: mem.stockMovements.length,
        stocksCopy: mem.stocks.map((s) => ({ ...s })),
        ordersCopy: mem.orders.map((o) => ({ ...o })),
        txCopy: mem.transactions.map((t) => ({ ...t })),
      };
    },
    commit: async () => {
      txSnapshot = null;
    },
    rollback: async () => {
      if (txSnapshot) {
        mem.orders.splice(0, mem.orders.length, ...txSnapshot.ordersCopy);
        mem.transactions.splice(0, mem.transactions.length, ...txSnapshot.txCopy);
        mem.orderItems.length = txSnapshot.itemsLen;
        mem.orderItemModifiers.length = txSnapshot.modsLen;
        mem.kitchenTickets.length = txSnapshot.ktLen;
        mem.stockMovements.length = txSnapshot.movLen;
        mem.stocks.splice(0, mem.stocks.length, ...txSnapshot.stocksCopy);
        txSnapshot = null;
      }
    },
    release: () => {},
    execute: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();

      if (s.startsWith('SHOW COLUMNS FROM kitchen_tickets')) {
        return [[
          { Field: 'id' }, { Field: 'order_id' }, { Field: 'client_order_uuid' },
          { Field: 'client_ticket_uuid' }, { Field: 'notes' }, { Field: 'void_items' },
          { Field: 'created_at' }, { Field: 'is_voided' },
        ]];
      }

      // Locations & modules
      if (/SELECT id, name, is_default FROM business_locations/i.test(s) ||
          /SELECT id, name, is_default FROM locations/i.test(s) ||
          /SELECT id FROM (business_)?locations/i.test(s)) {
        const biz = String(params[0]);
        const loc = mem.locations.find((l) => l.business_id === biz && l.is_default === 1) || mem.locations[0];
        return [loc ? [loc] : []];
      }
      if (/SELECT id, module_product_tax FROM locations/i.test(s)) {
        const [biz, lid] = params;
        const loc = mem.locations.find((l) => l.business_id === String(biz) && l.id === Number(lid));
        return [loc ? [{ id: loc.id, module_product_tax: loc.module_product_tax }] : []];
      }
      if (/SELECT .*module_product_tax/i.test(s)) {
        return [[{ module_product_tax: 1 }]];
      }

      // Settings lookups
      if (/FROM settings WHERE/i.test(s)) {
        if (/setting_key IN \('tax_percentage'/i.test(s)) {
          return [[
            { setting_key: 'tax_percentage', setting_value: mem.settings.tax_percentage },
            { setting_key: 'active_tax_group_id', setting_value: mem.settings.active_tax_group_id },
          ]];
        }
        if (/setting_key IN \('round_off_enabled'/i.test(s)) {
          return [[
            { setting_key: 'round_off_enabled', setting_value: mem.settings.round_off_enabled },
            { setting_key: 'round_off_type', setting_value: mem.settings.round_off_type },
            { setting_key: 'round_off_value', setting_value: mem.settings.round_off_value },
          ]];
        }
        if (/setting_key = \?/i.test(s)) {
          const key = params[params.length - 1];
          return [mem.settings[key] !== undefined ? [{ setting_value: mem.settings[key] }] : []];
        }
        if (/setting_key = 'tax_percentage'/i.test(s)) {
          return [[{ setting_value: mem.settings.tax_percentage }]];
        }
        return [Object.entries(mem.settings).map(([k, v]) => ({ setting_key: k, setting_value: v }))];
      }

      // Tax & tax groups
      if (/FROM taxes t/i.test(s)) {
        const biz = String(params[params.length - 1]);
        return [mem.taxes.filter((t) => t.business_id === biz)];
      }
      if (/FROM tax_groups g/i.test(s)) {
        const biz = String(params[params.length - 1]);
        return [mem.taxGroups.filter((g) => g.business_id === biz)];
      }
      if (/FROM tax_groups tg WHERE tg\.id = \? AND tg\.business_id = \?/i.test(s) ||
          /SELECT id FROM tax_groups WHERE id = \? AND business_id = \?/i.test(s)) {
        const [gid, biz] = params;
        const found = mem.taxGroups.find((g) => g.id === Number(gid) && g.business_id === String(biz));
        return [found ? [{ id: found.id }] : []];
      }
      if (/FROM tax_group_taxes tgt/i.test(s)) {
        const biz = String(params[params.length - 1]);
        const rows = [];
        for (const g of mem.taxGroups.filter((gr) => gr.business_id === biz)) {
          g.taxIds.forEach((tid, idx) => {
            const tx = mem.taxes.find((t) => t.id === tid);
            if (tx) rows.push({ tax_group_id: g.id, display_order: idx, ...tx });
          });
        }
        return [rows];
      }

      // Product tax & stock catalog queries
      if (/FROM product_locations pl/i.test(s)) {
        const biz = String(params[0]);
        const ids = params.slice(2).map(Number);
        const rows = mem.products
          .filter((p) => p.business_id === biz && ids.includes(p.id))
          .map((p) => ({
            product_id: p.id,
            product_tax_enabled: p.product_tax_enabled ? 1 : 0,
            product_tax_type: p.product_tax_type || null,
            product_tax_id: p.product_tax_id || null,
            product_tax_group_id: p.product_tax_group_id || null,
            product_tax_name: p.product_tax_name || null,
            product_tax_percentage: p.product_tax_percentage ?? null,
          }));
        return [rows];
      }
      if (/FROM products p LEFT JOIN product_locations pl/i.test(s) && /\bp\.id IN/i.test(s)) {
        const locId = Number(params[0]);
        const biz = String(params[2]);
        const ids = params.slice(3).map(Number);
        return [mem.products
          .filter((p) => p.business_id === biz && ids.includes(p.id))
          .map((p) => ({
            product_id: p.id,
            product_name: p.name,
            sku: p.sku,
            has_variations: p.has_variations || 0,
            track_stock: p[`track_stock_loc${locId}`] ?? 0,
          }))];
      }
      if (/FROM products p INNER JOIN product_locations pl/i.test(s)) {
        const locId = Number(params[0]);
        const biz = String(params[1]);
        return [mem.products
          .filter((p) => p.business_id === biz && !p.has_variations)
          .map((p) => {
            const st = mem.stocks.find(
              (x) => x.business_id === biz && x.location_id === locId && x.product_id === p.id && x.variation_scope_id === 0
            );
            return {
              product_id: p.id,
              variation_id: null,
              product_name: p.name,
              variation_label: null,
              sku: p.sku,
              has_variations: 0,
              price: p.price || 0,
              track_stock: p[`track_stock_loc${locId}`] ?? 0,
              status: 'Active',
              stock_record_id: st ? st.id : null,
              stock_qty: st ? st.stock : null,
            };
          })];
      }
      if (/FROM product_variations pv JOIN products p/i.test(s)) {
        return [[]];
      }

      // Stocks & movements
      if (/SELECT product_id, variation_scope_id, stock FROM stocks/i.test(s)) {
        const [biz, lid, ...rest] = params;
        if (rest.length > 0) {
          const pids = rest.map(Number);
          return [mem.stocks.filter((st) => st.business_id === String(biz) && st.location_id === Number(lid) && pids.includes(st.product_id))];
        }
        return [mem.stocks.filter((st) => st.business_id === String(biz) && st.location_id === Number(lid))];
      }
      if (/SELECT id, stock FROM stocks WHERE business_id = \? AND location_id = \? AND product_id = \? AND variation_scope_id = \?/i.test(s)) {
        const [biz, lid, pid, vScope] = params;
        const found = mem.stocks.find(
          (st) => st.business_id === String(biz) && st.location_id === Number(lid) && st.product_id === Number(pid) && st.variation_scope_id === Number(vScope)
        );
        return [found ? [{ ...found }] : []];
      }
      if (/UPDATE stocks SET stock = stock - \?/i.test(s)) {
        const [delta, id, minReq] = params;
        const st = mem.stocks.find((x) => x.id === Number(id) && x.stock >= Number(minReq));
        if (!st) return [{ affectedRows: 0 }];
        st.stock -= Number(delta);
        return [{ affectedRows: 1 }];
      }
      if (/UPDATE stocks SET stock = stock \+ \?/i.test(s)) {
        const [delta, id] = params;
        const st = mem.stocks.find((x) => x.id === Number(id));
        if (!st) return [{ affectedRows: 0 }];
        st.stock += Number(delta);
        return [{ affectedRows: 1 }];
      }
      if (/INSERT INTO stock_movements/i.test(s)) {
        mem.stockMovements.push({ params });
        return [{ affectedRows: 1, insertId: mem.stockMovements.length }];
      }

      // Coupons
      if (/FROM coupons c/i.test(s)) {
        const byId = /WHERE c\.id = \? AND c\.business_id = \?/i.test(s);
        if (byId) {
          const [, cid, biz] = params;
          const match = mem.coupons.find((c) => c.id === Number(cid) && c.business_id === String(biz));
          return [match ? [{ ...match }] : []];
        }
        const [, biz, code] = params;
        const match = mem.coupons.find(
          (c) => c.business_id === String(biz) && c.coupon_code.toUpperCase() === String(code).toUpperCase()
        );
        return [match ? [{ ...match }] : []];
      }
      if (/FROM coupon_locations WHERE coupon_id = \?/i.test(s)) {
        return [[{ location_id: LOC_ID }]];
      }

      // Orders & transactions lookups
      if (/FROM orders WHERE business_id = \? AND client_order_uuid = \?/i.test(s)) {
        const [biz, uuid] = params;
        return [mem.orders.filter((o) => o.business_id === biz && o.client_order_uuid === uuid).slice(0, 1)];
      }
      if (/FROM transactions WHERE business_id = \? AND client_order_uuid = \?/i.test(s)) {
        const [biz, uuid] = params;
        return [mem.transactions.filter((o) => o.business_id === biz && o.client_order_uuid === uuid).slice(0, 1)];
      }
      if (/FROM orders .* client_order_uuid IN/i.test(s)) {
        const [biz, ...uuids] = params;
        const set = new Set(uuids);
        return [mem.orders.filter((o) => o.business_id === biz && set.has(o.client_order_uuid))];
      }
      if (/FROM transactions .* client_order_uuid IN/i.test(s)) {
        const [biz, ...uuids] = params;
        const set = new Set(uuids);
        return [mem.transactions.filter((o) => o.business_id === biz && set.has(o.client_order_uuid))];
      }
      if (/FROM transactions WHERE business_id = \? AND table_id = \? AND order_number = \?/i.test(s)) {
        const [biz, tId, oNum] = params;
        return [mem.transactions.filter((o) => o.business_id === biz && Number(o.table_id) === Number(tId) && o.order_number === oNum).slice(0, 1)];
      }
      if (/FROM orders WHERE business_id = \? AND table_id = \? AND order_number = \?/i.test(s)) {
        const [biz, tId, oNum] = params;
        return [mem.orders.filter((o) => o.business_id === biz && Number(o.table_id) === Number(tId) && o.order_number === oNum).slice(0, 1)];
      }
      if (/FROM transactions WHERE table_id = \? AND order_type = 'DineIn'/i.test(s)) {
        const [tId] = params;
        return [mem.transactions.filter((o) => Number(o.table_id) === Number(tId) && o.order_type === 'DineIn' && (o.order_status === 'Pending' || o.order_status === 'KitchenIn')).slice(0, 1)];
      }
      if (/FROM tables WHERE id = \? AND business_id = \?/i.test(s)) {
        const [tId, biz] = params;
        const t = mem.tables.get(Number(tId));
        return [t && t.business_id === biz ? [t] : []];
      }
      if (s.startsWith('SELECT id, business_id, location_id, name FROM floors')) {
        const [fId, biz] = params;
        const f = mem.floors.get(Number(fId));
        return [f && f.business_id === biz ? [f] : []];
      }
      if (/UPDATE tables SET status = 'Reserved'/i.test(s)) {
        const t = mem.tables.get(Number(params[0]));
        if (t) t.status = 'Reserved';
        return [{ affectedRows: 1 }];
      }
      if (/UPDATE tables SET status = 'Available'/i.test(s)) {
        const t = mem.tables.get(Number(params[0]));
        if (t) t.status = 'Available';
        return [{ affectedRows: 1 }];
      }
      if (/SELECT COUNT\(\*\) AS active_cnt FROM transactions/i.test(s)) {
        const [tId, exclId] = params;
        const cnt = mem.transactions.filter(
          (t) => Number(t.table_id) === Number(tId) && t.order_type === 'DineIn' &&
            (t.order_status === 'Pending' || t.order_status === 'KitchenIn') && Number(t.id) !== Number(exclId)
        ).length;
        return [[{ active_cnt: cnt }]];
      }

      // Order items & modifiers
      if (/SELECT product_id, variation_id, quantity FROM order_items WHERE order_id = \?/i.test(s)) {
        const [oId] = params;
        return [mem.orderItems.filter((it) => Number(it.order_id) === Number(oId))];
      }
      if (s.startsWith('SELECT ') && /FROM order_items WHERE order_id = \?/i.test(s)) {
        const [oId] = params;
        return [mem.orderItems.filter((it) => Number(it.order_id) === Number(oId))];
      }
      if (/FROM order_item_modifiers WHERE order_item_id IN/i.test(s)) {
        const ids = new Set(params.map(Number));
        return [mem.orderItemModifiers.filter((m) => ids.has(Number(m.order_item_id)))];
      }
      if (s.startsWith('INSERT INTO order_items')) {
        const colMatch = s.match(/INSERT INTO order_items\s*\(([^)]+)\)/i);
        const cols = colMatch ? colMatch[1].split(',').map((c) => c.trim()) : [];
        const obj = { id: ++mem.nextItemId };
        cols.forEach((c, i) => { obj[c] = params[i]; });
        mem.orderItems.push(obj);
        return [{ insertId: obj.id }];
      }
      if (/UPDATE order_items SET/i.test(s)) {
        const id = Number(params[params.length - 1]);
        const it = mem.orderItems.find((r) => Number(r.id) === id);
        if (it) {
          const setPart = s.slice(s.indexOf(' SET ') + 5, s.lastIndexOf(' WHERE '));
          parseWhereAssigns(setPart, params.slice(0, -1), it);
        }
        return [{ affectedRows: it ? 1 : 0 }];
      }
      if (/UPDATE order_item_modifiers SET total_quantity/i.test(s)) {
        const [q1, q2, oiId] = params;
        for (const m of mem.orderItemModifiers.filter((x) => Number(x.order_item_id) === Number(oiId))) {
          m.total_quantity = Number(m.quantity ?? m.per_unit_quantity ?? 1) * Number(q1);
          m.total_price = Math.round(Number(m.unit_price || 0) * Number(m.quantity ?? m.per_unit_quantity ?? 1) * Number(q2) * 100) / 100;
        }
        return [{ affectedRows: 1 }];
      }

      // Update orders / transactions dynamically
      if (/^UPDATE `(transactions|orders)` SET /i.test(s)) {
        const isTx = s.startsWith('UPDATE `transactions`');
        const list = isTx ? mem.transactions : mem.orders;
        const rowId = Number(params[params.length - 1]);
        const row = list.find((r) => Number(r.id) === rowId);
        if (row) {
          const setPart = s.slice(s.indexOf(' SET ') + 5, s.lastIndexOf(' WHERE '));
          parseWhereAssigns(setPart, params.slice(0, -1), row);
        }
        return [{ affectedRows: row ? 1 : 0 }];
      }

      // Kitchen tickets
      if (/FROM kitchen_tickets WHERE order_id = \?/i.test(s)) {
        const [oId] = params;
        return [mem.kitchenTickets.filter((kt) => Number(kt.order_id) === Number(oId)).slice(0, 1)];
      }
      if (/FROM kitchen_tickets WHERE order_id IN/i.test(s)) {
        const set = new Set(params.map(Number));
        return [mem.kitchenTickets.filter((kt) => set.has(Number(kt.order_id))).map((kt) => ({ order_id: kt.order_id }))];
      }
      if (s.startsWith('INSERT INTO kitchen_tickets')) {
        const colMatch = s.match(/INSERT INTO kitchen_tickets\s*\(([^)]+)\)/i);
        const cols = colMatch ? colMatch[1].split(',').map((c) => c.trim()) : [];
        const obj = {};
        cols.forEach((c, i) => { obj[c] = params[i]; });
        const oId = Number(obj.order_id);
        const dup = mem.kitchenTickets.find((kt) => Number(kt.order_id) === oId);
        if (dup) {
          Object.assign(dup, obj, { updated_at: new Date() });
          return [{ insertId: dup.id }];
        }
        const ticketId = ++mem.nextTicketId;
        mem.kitchenTickets.push({ id: ticketId, created_at: new Date(), updated_at: new Date(), ...obj });
        return [{ insertId: ticketId }];
      }
      if (s.startsWith('UPDATE kitchen_tickets')) {
        const ticketId = Number(params[params.length - 1]);
        const kt = mem.kitchenTickets.find((k) => Number(k.id) === ticketId || Number(k.order_id) === ticketId);
        if (kt && s.includes("kitchen_ticket_status = 'Closed'")) kt.kitchen_ticket_status = 'Closed';
        return [{ affectedRows: kt ? 1 : 0 }];
      }
      if (/FROM transactions t JOIN order_items oi ON oi\.order_id = t\.id/i.test(s)) {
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
    exports: { validateBusinessId: async (id) => ({ valid: true, businessId: String(id || BIZ) }) },
  };
  require.cache[resolve('socket')] = {
    exports: {
      emitToBusiness: (businessId, event, payload) => mem.socketEvents.push({ businessId, event, payload }),
      emitToLocation: (businessId, _locId, event, payload) => mem.socketEvents.push({ businessId, event, payload }),
      emitToTable: () => {},
    },
  };
  require.cache[resolve('utils/orderTransactionsHelper')] = {
    exports: {
      isTransactionStatus: (st) => st === 'Pending' || st === 'KitchenIn',
      isOrderNumberAvailable: async (_conn, num, biz) =>
        !mem.orders.some((o) => o.business_id === biz && o.order_number === num) &&
        !mem.transactions.some((t) => t.business_id === biz && t.order_number === num),
      findOrderAcrossTables: async (_conn, orderId) => {
        const tx = mem.transactions.find((t) => Number(t.id) === Number(orderId));
        if (tx) return { table: 'transactions', row: tx };
        const ord = mem.orders.find((o) => Number(o.id) === Number(orderId));
        if (ord) return { table: 'orders', row: ord };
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
        const rec = { id, revision_number: rowData.revision_number ?? 1, ...rowData };
        if (targetTable === 'transactions') mem.transactions.push(rec);
        else mem.orders.push(rec);
        return { insertId: id };
      },
      resetOrderTransactionsHelperCache: () => {},
    },
  };
  require.cache[resolve('utils/modifierHelper')] = {
    exports: {
      resolveOrderItemsWithModifiers: async (_conn, _biz, _raw, normalized) => {
        let sum = 0;
        for (const it of normalized) {
          const mods = Array.isArray(it.resolved_modifiers) ? it.resolved_modifiers : [];
          const modUnit = mods.reduce((m, x) => m + (Number(x.unit_price || 0) * Math.max(1, Number(x.quantity || 1))), 0);
          if (modUnit > 0 && (Number(it.modifiers_total) || 0) === 0) {
            it.base_price = it.price;
            it.modifiers_total = modUnit;
            it.price = Math.round((Number(it.price) + modUnit) * 100) / 100;
          }
          it.total = Math.round(Number(it.price) * Number(it.quantity || 1) * 100) / 100;
          sum += it.total;
        }
        return { ok: true, serverSubtotal: Math.round(sum * 100) / 100 };
      },
      persistOrderItemModifiers: async (_conn, _orderId, orderItemId, _biz, itemQty, resolvedMods) => {
        for (const m of resolvedMods || []) {
          mem.orderItemModifiers.push({
            id: ++mem.nextModId,
            order_item_id: orderItemId,
            modifier_id: m.modifier_id || null,
            modifier_name: m.modifier_name,
            unit_price: m.unit_price || 0,
            per_unit_quantity: m.quantity || 1,
            total_quantity: (m.quantity || 1) * itemQty,
            total_price: Math.round((m.unit_price || 0) * (m.quantity || 1) * itemQty * 100) / 100,
          });
        }
      },
      attachOrderItemModifiersAndCombos: async (_conn, rows) => {
        for (const r of rows || []) {
          r.modifiers = mem.orderItemModifiers.filter((m) => Number(m.order_item_id) === Number(r.id));
        }
        return rows;
      },
    },
  };
  require.cache[resolve('services/commissionService')] = {
    exports: { calculateAndPersistOrderCommission: async () => {} },
  };
  require.cache[resolve('controllers/orderController')] = {
    exports: {
      resolveCustomerRecord: async () => ({ customerId: null, customerName: 'Walk-in', customerPhone: null }),
      resolveOrderLocation: async () => ({ valid: true, locationId: LOC_ID }),
      resolvePaymentMethod: async (m) => ({ ok: true, name: m || 'Cash' }),
      resolveTerminal: async (termId) => ({ id: Number(termId) || 1, terminal_name: `Term-${termId || 1}`, terminal_type: Number(termId) === 1 ? 'Primary' : 'Sub' }),
      findOpenCashShiftId: async () => 501,
      validateOrderPayments: async (_conn, { paymentMethod }) => ({ ok: true, paymentMethod, splitLines: [], splitJson: null, pointsRedeemed: 0 }),
      recordOrderPayments: async () => {},
      applyOrderPointsOnCompletion: async () => {},
      applyOrderLocationStockDelta: async () => {},
      redeemAndSnapshotCoupons: async (_conn, payload) => { mem.couponRedemptions.push(payload); },
      shouldRunOrderCommission: async () => false,
      generateOrderNumber: async () => `ENH-${mem.nextOrderId + 1}`,
    },
  };
}

function mockReqRes({ body = {}, query = {} } = {}) {
  return {
    req: {
      businessId: BIZ,
      locationId: LOC_ID,
      user: { id: 1, business_id: BIZ, username: 'cashier1' },
      body,
      query,
      headers: { 'x-business-id': BIZ, 'x-location-id': String(LOC_ID) },
    },
    res: {
      statusCode: 200,
      data: null,
      status(c) { this.statusCode = c; return this; },
      json(p) { this.data = p; return this; },
    },
  };
}

function approx(a, b, msg) {
  assert(Math.abs(Number(a) - Number(b)) <= 0.011, `${msg || 'Approx equal'}: ${a} !== ${b}`);
}

async function run() {
  setupMockModules();
  const offlineSyncService = require('../services/offlineSyncService');
  const stockService = require('../services/stockService');
  const cashFloatController = require('../controllers/cashFloatController');
  const { generateReportPdfToFile } = require('../utils/reportPdfGenerator');

  const recentIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();

  // ── 1. Req 1: Closed order protection, Sub-Terminal conflict Omitted Changes, & clean Dine-In merge ──
  console.log('1. Testing Req 1: Closed order guard, Sub-Terminal conflict Omitted Changes, & Dine-In merge without duplication...');
  mem.tables.set(1, { id: 1, business_id: BIZ, location_id: LOC_ID, floor_id: 1, table_name: 'T1', status: 'Available' });
  mem.tables.set(2, { id: 2, business_id: BIZ, location_id: LOC_ID, floor_id: 1, table_name: 'T2', status: 'Reserved' });
  mem.tables.set(3, { id: 3, business_id: BIZ, location_id: LOC_ID, floor_id: 1, table_name: 'T3', status: 'Reserved' });
  mem.tables.set(4, { id: 4, business_id: BIZ, location_id: LOC_ID, floor_id: 1, table_name: 'T4', status: 'Reserved' });

  // 1A: Completed order
  mem.orders.push({ id: 5001, business_id: BIZ, location_id: LOC_ID, order_number: 'ORD-C1', order_type: 'DineIn', order_status: 'Completed', table_id: 1, table_name: 'T1', client_order_uuid: 'srv-orig-5001', revision_number: 2, subtotal: 100, grand_total: 105 });
  mem.orderItems.push({ id: 8001, order_id: 5001, business_id: BIZ, product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1, total: 100 });

  // 1B: Cancelled order
  mem.orders.push({ id: 5002, business_id: BIZ, location_id: LOC_ID, order_number: 'ORD-CAN1', order_type: 'DineIn', order_status: 'Cancelled', table_id: 2, table_name: 'T2', client_order_uuid: 'srv-orig-5002', revision_number: 2, subtotal: 100, grand_total: 105 });
  mem.orderItems.push({ id: 8002, order_id: 5002, business_id: BIZ, product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1, total: 100 });

  // 1C: Sub-Terminal conflict (server rev 2, items A+B+C, offline rev 1 had A+B and added D + fixed disc 10)
  mem.transactions.push({ id: 5003, business_id: BIZ, location_id: LOC_ID, order_number: 'ORD-SUB1', order_type: 'DineIn', order_status: 'KitchenIn', table_id: 3, table_name: 'T3', revision_number: 2, last_terminal_id: 3, last_terminal_name: 'Sub-Terminal 3', subtotal: 400, grand_total: 420 });
  mem.orderItems.push({ id: 8003, order_id: 5003, business_id: BIZ, product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 2, total: 200 });
  mem.orderItems.push({ id: 8004, order_id: 5003, business_id: BIZ, product_id: 2, product_name: 'Margherita Pizza', price: 200, quantity: 1, total: 200 });

  // 1D: Non-conflicting open Dine-In order with existing modifier -> Primary adds Pizza (200) and closes order
  mem.transactions.push({ id: 5004, business_id: BIZ, location_id: LOC_ID, order_number: 'ORD-MERGE1', order_type: 'DineIn', order_status: 'KitchenIn', table_id: 4, table_name: 'T4', revision_number: 1, last_terminal_id: 1, last_terminal_name: 'Term-1', subtotal: 240, grand_total: 252 });
  mem.orderItems.push({ id: 8005, order_id: 5004, business_id: BIZ, product_id: 1, product_name: 'Classic Burger', product_type: 'normal', base_price: 100, modifiers_total: 20, price: 120, quantity: 2, total: 240 });
  mem.orderItemModifiers.push({ id: 30001, order_item_id: 8005, modifier_id: 55, modifier_name: 'Extra Cheese', unit_price: 20, quantity: 1, total_quantity: 2, total_price: 40 });
  mem.kitchenTickets.push({ id: ++mem.nextTicketId, order_id: 5004, business_id: BIZ, location_id: LOC_ID, order_number: 'ORD-MERGE1', kitchen_ticket_status: 'KitchenIn', items: JSON.stringify([{ product_id: 1, product_name: 'Classic Burger', quantity: 2, price: 120, total: 240 }]) });

  const req1Call = mockReqRes({
    body: {
      orders: [
        {
          client_order_uuid: 'off-upd-5001',
          server_order_id: 5001,
          offline_order_number: 'ORD-C1',
          offline_created_at: recentIso,
          order_type: 'DineIn',
          order_status: 'KitchenIn',
          table_id: 1,
          terminal_id: 1,
          base_revision_number: 1,
          base_items: [{ product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1 }],
          offline_added_items: [{ product_id: 2, product_name: 'Margherita Pizza', price: 200, quantity: 1 }],
          items: [
            { product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1 },
            { product_id: 2, product_name: 'Margherita Pizza', price: 200, quantity: 1 },
          ],
        },
        {
          client_order_uuid: 'off-upd-5002',
          server_order_id: 5002,
          offline_order_number: 'ORD-CAN1',
          offline_created_at: recentIso,
          order_type: 'DineIn',
          order_status: 'Completed',
          table_id: 2,
          terminal_id: 1,
          base_revision_number: 1,
          items: [
            { product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1 },
            { product_id: 2, product_name: 'Margherita Pizza', price: 200, quantity: 1 },
          ],
        },
        {
          client_order_uuid: 'off-upd-5003',
          server_order_id: 5003,
          offline_order_number: 'ORD-SUB1',
          offline_created_at: recentIso,
          order_type: 'DineIn',
          order_status: 'Completed',
          discount_type: 'fixed',
          discount_value: 10,
          table_id: 3,
          terminal_id: 1,
          base_revision_number: 1,
          base_items: [{ product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 2 }],
          offline_added_items: [{ product_id: 301, product_name: 'Truffle Pasta', price: 500, quantity: 1 }],
          items: [
            { product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 2 },
            { product_id: 301, product_name: 'Truffle Pasta', price: 500, quantity: 1 },
          ],
        },
        {
          client_order_uuid: 'off-merge-5004',
          server_order_id: 5004,
          offline_order_number: 'ORD-MERGE1',
          offline_created_at: recentIso,
          order_type: 'DineIn',
          order_status: 'Completed',
          payment_method: 'Cash',
          direct_close_ticket: true,
          table_id: 4,
          terminal_id: 1,
          base_revision_number: 1,
          base_items: [{ product_id: 1, product_name: 'Classic Burger', base_price: 100, modifiers_total: 20, price: 120, quantity: 2, modifiers: [{ modifier_id: 55, modifier_name: 'Extra Cheese', unit_price: 20, per_unit_quantity: 1 }] }],
          offline_added_items: [{ product_id: 2, product_name: 'Margherita Pizza', price: 200, quantity: 1 }],
          items: [
            { product_id: 1, product_name: 'Classic Burger', base_price: 100, modifiers_total: 20, price: 120, quantity: 2, modifiers: [{ modifier_id: 55, modifier_name: 'Extra Cheese', unit_price: 20, per_unit_quantity: 1 }] },
            { product_id: 2, product_name: 'Margherita Pizza', price: 200, quantity: 1 },
          ],
        },
      ],
    },
  });
  await offlineSyncService.syncOrdersBatch(req1Call.req, req1Call.res);
  const r1Map = Object.fromEntries(req1Call.res.data.results.map((r) => [r.client_order_uuid, r]));

  assert.equal(r1Map['off-upd-5001'].status, 'omitted_order_closed');
  assert.equal(r1Map['off-upd-5001'].order_closed, true);
  assert.equal(r1Map['off-upd-5001'].omitted_changes?.added_items?.[0]?.product_name, 'Margherita Pizza');
  assert.equal(r1Map['off-upd-5001'].omitted_changes?.server_order_status, 'Completed');
  assert.equal(mem.orderItems.filter((it) => Number(it.order_id) === 5001).length, 1, 'Closed order 5001 items untouched');

  assert.equal(r1Map['off-upd-5002'].status, 'omitted_order_closed');
  assert.equal(mem.orderItems.filter((it) => Number(it.order_id) === 5002).length, 1, 'Cancelled order 5002 items untouched');

  assert.equal(r1Map['off-upd-5003'].status, 'omitted_subterminal_modified');
  assert.equal(r1Map['off-upd-5003'].conflict_type, 'subterminal_modified');
  assert.equal(r1Map['off-upd-5003'].omitted_changes.added_items[0].product_name, 'Truffle Pasta');
  assert.equal(r1Map['off-upd-5003'].omitted_changes.offline_discount_type, 'fixed');
  assert.equal(mem.orderItems.filter((it) => Number(it.order_id) === 5003).length, 2, 'Sub-Terminal items preserved');

  assert.equal(r1Map['off-merge-5004'].status, 'synced');
  assert.equal(r1Map['off-merge-5004'].was_merged_existing, true);
  const merged5004Items = mem.orderItems.filter((it) => Number(it.order_id) === 5004);
  assert.equal(merged5004Items.length, 2, 'No duplicate Burger row created');
  assert.ok(merged5004Items.some((it) => it.id === 8005), 'Original server item ID 8005 preserved without deletion');
  assert.equal(mem.orderItemModifiers.filter((m) => m.order_item_id === 8005).length, 1, 'Existing Extra Cheese modifier intact');
  assert.equal(mem.transactions.some((t) => Number(t.id) === 5004), false, '5004 transferred out of transactions');
  const migrated5004 = mem.orders.find((o) => Number(o.id) === 5004);
  assert.ok(migrated5004, '5004 moved to orders table');
  assert.equal(migrated5004.client_order_uuid, 'off-merge-5004', 'client_order_uuid persisted after merge');
  assert.equal(r1Map['off-merge-5004'].kitchen_ticket_status, 'Closed');

  const vCall = mockReqRes({ body: { client_order_uuids: ['off-merge-5004'] } });
  await offlineSyncService.verifyOfflineOrdersSync(vCall.req, vCall.res);
  assert.equal(vCall.res.data.verified, true);
  assert.equal(vCall.res.data.missing_order_uuids.length, 0);
  console.log('   OK Req 1 closed guard, Sub-Terminal Omitted Changes, modifier preservation, transfer & verify-sync verified.');

  // ── 2. Req 2 & 3: Discounts, Coupons, Overall Tax (tax_group_id: null) vs Tax Group vs Product-Based Tax ──
  console.log('2. Testing Req 2 & 3: Discount/coupon-only offline edit, % discount recomputation, Overall vs Tax Group vs Product-Based Tax...');
  mem.tables.set(5, { id: 5, business_id: BIZ, location_id: LOC_ID, floor_id: 1, table_name: 'T5', status: 'Reserved' });
  mem.tables.set(6, { id: 6, business_id: BIZ, location_id: LOC_ID, floor_id: 1, table_name: 'T6', status: 'Reserved' });

  // 2A: Existing tx with NO item changes, only offline discount (10%) + coupon SAVE50 (50) + explicit Overall Tax (tax_group_id: null, 8%)
  mem.transactions.push({ id: 5005, business_id: BIZ, location_id: LOC_ID, order_number: 'ORD-DISC1', order_type: 'DineIn', order_status: 'KitchenIn', table_id: 5, table_name: 'T5', revision_number: 1, last_terminal_id: 1, subtotal: 200, discount_type: 'none', discount_value: 0, discount_amount: 0, tax_group_id: 10, tax_percentage: 5, tax_amount: 10, grand_total: 210 });
  mem.orderItems.push({ id: 8006, order_id: 5005, business_id: BIZ, product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 2, total: 200 });

  // 2B: Existing tx with 20% discount; offline adds 100 item (100 -> 200 subtotal) -> % discount recomputes 20 -> 40!
  mem.transactions.push({ id: 5006, business_id: BIZ, location_id: LOC_ID, order_number: 'ORD-PERC20', order_type: 'DineIn', order_status: 'KitchenIn', table_id: 6, table_name: 'T6', revision_number: 1, last_terminal_id: 1, subtotal: 100, discount_type: 'percentage', discount_value: 20, discount_amount: 20, tax_group_id: null, tax_percentage: 8, tax_amount: 6.4, grand_total: 86.4 });
  mem.orderItems.push({ id: 8007, order_id: 5006, business_id: BIZ, product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1, total: 100 });

  const req2Call = mockReqRes({
    body: {
      orders: [
        {
          client_order_uuid: 'off-disc-coupon-5005',
          server_order_id: 5005,
          offline_order_number: 'ORD-DISC1',
          offline_created_at: recentIso,
          order_type: 'DineIn',
          order_status: 'Completed',
          payment_method: 'Cash',
          discount_type: 'percentage',
          discount_value: 10,
          discount_amount: 20,
          coupons: [{ coupon_id: 71, coupon_code: 'SAVE50', quantity: 1 }],
          tax_group_id: null,
          tax_percentage: 8,
          product_based_tax_enabled: false,
          table_id: 5,
          terminal_id: 1,
          base_revision_number: 1,
          base_items: [{ product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 2 }],
          offline_added_items: [],
          items: [{ product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 2 }],
        },
        {
          client_order_uuid: 'off-perc-recomp-5006',
          server_order_id: 5006,
          offline_order_number: 'ORD-PERC20',
          offline_created_at: recentIso,
          order_type: 'DineIn',
          order_status: 'Completed',
          payment_method: 'Cash',
          discount_type: 'percentage',
          discount_value: 20,
          tax_group_id: 10,
          product_based_tax_enabled: false,
          table_id: 6,
          terminal_id: 1,
          base_revision_number: 1,
          base_items: [{ product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1 }],
          offline_added_items: [{ product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1 }],
          items: [
            { product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1 },
            { product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1 },
          ],
        },
        {
          client_order_uuid: 'off-mixed-ptax-new',
          offline_order_number: 'OFF-PTAX-1',
          offline_created_at: recentIso,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: 'Cash',
          tax_group_id: 10,
          product_based_tax_enabled: true,
          terminal_id: 1,
          items: [
            { product_id: 301, product_name: 'Truffle Pasta', price: 500, quantity: 1, product_tax_enabled: true, product_tax_type: 'tax', product_tax_id: 3, product_tax_name: 'Luxury Tax', product_tax_percentage: 18 },
            { product_id: 1, product_name: 'Classic Burger', price: 100, quantity: 1 },
          ],
        },
      ],
    },
  });
  await offlineSyncService.syncOrdersBatch(req2Call.req, req2Call.res);
  const r2Map = Object.fromEntries(req2Call.res.data.results.map((r) => [r.client_order_uuid, r]));

  assert.equal(r2Map['off-disc-coupon-5005'].status, 'synced', 'Discount/coupon/tax-only edit must not short-circuit as no-op');
  const ord5005 = mem.orders.find((o) => Number(o.id) === 5005);
  assert.equal(ord5005.discount_type, 'percentage');
  approx(ord5005.discount_amount, 20, 'Normal 10% discount on 200');
  approx(ord5005.coupon_discount_amount, 50, 'SAVE50 coupon discount');
  assert.equal(ord5005.tax_group_id, null, 'Explicit tax_group_id: null selects Overall Tax');
  approx(ord5005.tax_percentage, 8, 'Overall tax rate 8% applied');
  approx(ord5005.tax_amount, 10.4, '8% of (200 - 20 - 50 = 130)');
  assert.ok(mem.couponRedemptions.some((c) => Number(c.orderId) === 5005), 'Coupon redemption recorded for 5005');

  const ord5006 = mem.orders.find((o) => Number(o.id) === 5006);
  approx(ord5006.subtotal, 200);
  approx(ord5006.discount_amount, 40, 'Percentage discount 20% recomputed against merged subtotal 200');
  assert.equal(ord5006.tax_group_id, 10, 'Override Tax Group 10 applied');
  approx(ord5006.tax_amount, 8, '5% GST on (200 - 40 = 160)');

  const ordPtax = mem.orders.find((o) => o.client_order_uuid === 'off-mixed-ptax-new');
  assert.ok(ordPtax, 'Mixed product-based tax order created');
  // Luxury 18% of 500 = 90 (product_wise) + GST 5% of 100 = 5 (tax_group) => total tax 95
  approx(ordPtax.tax_amount, 95, 'Product-wise 90 + Tax Group 5 = 95');
  const pTaxBk = JSON.parse(ordPtax.tax_breakdown);
  assert.ok(pTaxBk.some((b) => b.tax_source === 'product_wise' && Math.abs(b.tax_amount - 90) < 0.02));
  const nonProductWiseSum = pTaxBk
    .filter((b) => b.tax_source !== 'product_wise')
    .reduce((s, b) => s + Number(b.tax_amount || 0), 0);
  approx(nonProductWiseSum, 5, 'Tax group CGST 2.5 + SGST 2.5 = 5');
  console.log('   OK Req 2 & 3 discounts, coupons, Overall vs Tax Group vs Product-Based Tax sync verified.');

  // ── 3. Req 5: Z-Report `product_based_tax` calculation, shift consolidation & PDF ──
  console.log('3. Testing Req 5: Z-Report product_based_tax with refunds, shift consolidation & PDF generation...');
  const zOrders = [
    {
      id: 1,
      subtotal: 1000,
      discount_amount: 0,
      coupon_discount_amount: 0,
      tax_amount: 115,
      grand_total: 1115,
      payable_amount: 1115,
      order_status: 'Completed',
      tax_breakdown: JSON.stringify([
        { tax_id: 10, name: 'CGST', percentage: 9, tax_amount: 45, tax_source: 'product_wise' },
        { tax_id: 11, name: 'SGST', percentage: 9, tax_amount: 45, tax_source: 'product_wise' },
        { tax_id: 12, name: 'VAT', percentage: 5, tax_amount: 25, tax_source: 'tax_group' },
      ]),
    },
    {
      id: 2,
      subtotal: 400,
      discount_amount: 0,
      coupon_discount_amount: 0,
      tax_amount: 48,
      grand_total: 448,
      payable_amount: 448,
      order_status: 'Completed',
      tax_breakdown: JSON.stringify([
        { tax_id: 3, name: 'Luxury Tax', percentage: 12, tax_amount: 48, tax_source: 'product_wise' },
      ]),
      refund_status: 'Partially Refunded',
      refunded_subtotal: 200,
      refunded_tax_amount: 24,
      refunded_tax_breakdown: JSON.stringify([
        { tax_id: 3, name: 'Luxury Tax', percentage: 12, tax_amount: 24, tax_source: 'product_wise' },
      ]),
    },
    {
      id: 3,
      subtotal: 500,
      tax_amount: 90,
      grand_total: 590,
      order_status: 'Completed',
      refund_status: 'Fully Refunded',
      tax_breakdown: JSON.stringify([{ tax_id: 3, name: 'Fully Refunded Tax', percentage: 18, tax_amount: 90, tax_source: 'product_wise' }]),
    },
  ];
  const shift1Rev = cashFloatController.computeZReportRevenueFromOrders(zOrders);
  approx(shift1Rev.product_based_tax, 114, 'Product-based tax (45+45+24) excluding Fully Refunded & deducted partial refund');
  approx(shift1Rev.gst, 139, 'Total GST (114 product-wise + 25 tax_group)');

  const mergedZ = cashFloatController.mergeZReportRevenues([
    shift1Rev,
    { gross_sales: 200, discount: 0, credits: 0, points: 0, gst: 36, product_based_tax: 36, net_sales: 200, round_off: 0, round_up: 0, round_down: 0, total_collection: 236, tax_breakdown: [] },
  ]);
  approx(mergedZ.product_based_tax, 150, 'Merged shift product_based_tax (114 + 36)');

  const pdfOutPath = path.join(os.tmpdir(), `iqpos_zreport_ptax_test_${Date.now()}.pdf`);
  const pdfSize = await generateReportPdfToFile({
    reportType: 'today',
    outputFilePath: pdfOutPath,
    meta: { businessName: 'Test Biz', rangeLabel: 'Today' },
    data: {
      summary: { total_sales: 1000, net_revenue: 1000, total_tax: 150, order_count: 2 },
      z_report_revenue: mergedZ,
      payment_breakdown: {},
    },
  });
  assert.ok(pdfSize > 500 && fs.existsSync(pdfOutPath), 'Z-Report PDF with product_based_tax rendered');
  fs.unlinkSync(pdfOutPath);
  console.log('   OK Req 5 Z-Report product_based_tax, refund adjustment, shift merge & PDF verified.');

  // ── 4. Req 6: Stock Validation on 300-order batch (200 valid synced, 100 out of stock skipped) ──
  console.log('4. Testing Req 6: 300-order pre-sync stock validation (200 valid, 100 out-of-stock, excluding online base_items)...');
  // Open Dine-In order #7001 has 4 units of Product 101 ALREADY kitchened-in online (live stock of 101 is 0!).
  // Primary offline completes Order #7001 + adds 1 unit of Added Dessert (product 102, stock 50).
  mem.tables.set(7, { id: 7, business_id: BIZ, location_id: LOC_ID, floor_id: 1, table_name: 'T7', status: 'Reserved' });
  mem.transactions.push({ id: 7001, business_id: BIZ, location_id: LOC_ID, order_number: 'ORD-7001', order_type: 'DineIn', order_status: 'KitchenIn', table_id: 7, table_name: 'T7', revision_number: 1, last_terminal_id: 1, subtotal: 480, grand_total: 504 });
  mem.orderItems.push({ id: 8099, order_id: 7001, business_id: BIZ, product_id: 101, product_name: 'Online Kitchened Item (0 Stock)', price: 120, quantity: 4, total: 480 });

  const batch300 = [];
  // Order #0: Existing Dine-In 7001 (base_items: 4x pid 101 [0 stock, excluded!], added: 1x pid 102 [50 stock])
  batch300.push({
    client_order_uuid: 'batch300-valid-dinein-7001',
    server_order_id: 7001,
    offline_order_number: 'ORD-7001',
    offline_created_at: recentIso,
    order_type: 'DineIn',
    order_status: 'Completed',
    payment_method: 'Cash',
    table_id: 7,
    terminal_id: 1,
    base_revision_number: 1,
    base_items: [{ product_id: 101, product_name: 'Online Kitchened Item (0 Stock)', price: 120, quantity: 4 }],
    offline_added_items: [{ product_id: 102, product_name: 'Added Dessert', price: 80, quantity: 1 }],
    items: [
      { product_id: 101, product_name: 'Online Kitchened Item (0 Stock)', price: 120, quantity: 4 },
      { product_id: 102, product_name: 'Added Dessert', price: 80, quantity: 1 },
    ],
  });
  // Orders #1..199: 199 valid QuickSale orders each consuming 1x Product 201 (stock = 200 -> 199 valid!)
  for (let i = 1; i < 200; i++) {
    batch300.push({
      client_order_uuid: `batch300-valid-${i}`,
      offline_order_number: `B300-V-${i}`,
      offline_created_at: recentIso,
      order_type: 'QuickSale',
      order_status: 'Completed',
      payment_method: 'Cash',
      terminal_id: 1,
      items: [{ product_id: 201, product_name: 'Offline Valid Item', price: 50, quantity: 1 }],
    });
  }
  // Orders #200..299: 100 affected orders (50 out of stock pid 202 [stock 0], 50 insufficient stock pid 203 [req 5 vs stock 1])
  for (let i = 0; i < 100; i++) {
    const useZero = i % 2 === 0;
    batch300.push({
      client_order_uuid: `batch300-oos-${i}`,
      offline_order_number: `B300-OOS-${i}`,
      offline_created_at: recentIso,
      order_type: i % 5 === 0 ? 'DineIn' : 'QuickSale',
      order_status: i % 5 === 0 ? 'KitchenIn' : 'Completed',
      payment_method: 'Cash',
      terminal_id: 1,
      items: useZero
        ? [
            { product_id: 201, product_name: 'Offline Valid Item', price: 50, quantity: 1 },
            { product_id: 202, product_name: 'Out Of Stock Coffee', price: 90, quantity: 1 },
          ]
        : [{ product_id: 203, product_name: 'Low Stock Brownie', price: 60, quantity: 5 }],
    });
  }

  const preValRes = await stockService.validateOfflineSyncBatchStocks(mockPool, {
    businessId: BIZ,
    locationId: LOC_ID,
    orders: batch300,
  });
  assert.equal(preValRes.valid_count, 200, 'Pre-validation must report exact 200 valid orders');
  assert.equal(preValRes.invalid_count, 100, 'Pre-validation must report exact 100 out-of-stock orders');
  const dineInCheck = preValRes.results.find((r) => r.client_order_uuid === 'batch300-valid-dinein-7001');
  assert.equal(dineInCheck.valid, true, 'Dine-In online base_items (pid 101 stock=0) excluded from validation');
  const oosSample = preValRes.results.find((r) => r.client_order_uuid === 'batch300-oos-0');
  assert.equal(oosSample.valid, false);
  assert.equal(oosSample.status, 'out_of_stock');
  assert.equal(oosSample.message, 'Out of Stock – Please Update Order');
  assert.equal(oosSample.insufficient_items[0].product_id, 202);

  // Sync valid + invalid in 3 chunks of 100 via validate_stock: true to prove server-side per-order isolation too
  let totalSynced = 0;
  let totalOutOfStock = 0;
  for (let i = 0; i < batch300.length; i += 100) {
    const chunk = batch300.slice(i, i + 100);
    const sCall = mockReqRes({ body: { orders: chunk, validate_stock: true } });
    await offlineSyncService.syncOrdersBatch(sCall.req, sCall.res);
    totalSynced += sCall.res.data.synced_count;
    totalOutOfStock += sCall.res.data.out_of_stock_count;
  }
  assert.equal(totalSynced, 200, 'Server synced exact 200 valid orders');
  assert.equal(totalOutOfStock, 100, 'Server skipped exact 100 out-of-stock orders individually');

  const st101 = mem.stocks.find((s) => s.product_id === 101);
  const st102 = mem.stocks.find((s) => s.product_id === 102);
  const st201 = mem.stocks.find((s) => s.product_id === 201);
  assert.equal(st101.stock, 0, 'Online base_items stock 101 untouched');
  assert.equal(st102.stock, 49, 'Added Dessert 102 deducted cleanly (50 -> 49)');
  assert.equal(st201.stock, 1, 'Product 201 deducted for 199 valid orders only (200 -> 1), zero deduction from failed OOS orders');
  assert.equal(mem.orders.some((o) => o.client_order_uuid === 'batch300-oos-0'), false, 'Failed OOS order rolled back cleanly (orders)');
  assert.equal(mem.transactions.some((t) => t.client_order_uuid === 'batch300-oos-0'), false, 'Failed OOS order rolled back cleanly (transactions)');

  // Remove out-of-stock item from first OOS order (leaving 1x pid 201 where stock remaining = 1), retry with an already-synced order -> no duplicate deduction
  const fixedOrder = {
    ...batch300.find((o) => o.client_order_uuid === 'batch300-oos-0'),
    items: [{ product_id: 201, product_name: 'Offline Valid Item', price: 50, quantity: 1 }],
  };
  const retryCall = mockReqRes({
    body: {
      orders: [batch300[1], fixedOrder],
      validate_stock: true,
    },
  });
  await offlineSyncService.syncOrdersBatch(retryCall.req, retryCall.res);
  assert.equal(retryCall.res.data.results[0].status, 'already_synced', 'Confirmed order not re-synced');
  assert.equal(retryCall.res.data.results[1].status, 'synced', 'Updated affected order succeeds on retry');
  assert.equal(st201.stock, 0, 'Product 201 decremented 1 -> 0 for retried order only');

  console.log('   OK Req 6 pre-sync validation & 300-order batch (200 valid synced, 100 OOS skipped, retry succeeded) verified.');
  console.log('\n=================================================');
  console.log('ALL OFFLINE ENHANCEMENTS BACKEND TESTS PASSED!');
  console.log('=================================================');
}

run().catch((err) => {
  console.error('❌ Offline enhancements test failed:', err);
  process.exit(1);
});
