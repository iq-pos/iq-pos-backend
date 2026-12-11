/**
 * Offline Live Socket.IO Multi-Location Isolation Verification
 *
 * Boots the real Socket.IO server (`pos_backend/socket/index.js`) with real
 * `socket.io-client` sockets and an in-memory stubbed MySQL driver, verifying:
 *   1. Staff terminals on Business 1 (Location 1 vs Location 2 vs Location 3) and
 *      Business 2 join only their authorized business & location rooms (no `staff:all`).
 *   2. Location 2 orders, kitchen tickets, tables, cash floats, terminals, and
 *      single-location product/stock updates never reach Location 1 or Location 3.
 *   3. Excel imports (`<= 25` `product.created` & `> 25` `products.bulk_imported`)
 *      route strictly to the affected location room(s).
 *   4. Shared multi-location catalog items (`product`, `modifier`, `modifier_set`
 *      assigned to `[1, 2]`) reach Locations 1 and 2 ONLY (not Location 3 or Biz 2).
 *   5. Missing/invalid location payloads fail closed and NEVER fall back to
 *      `business:<id>`.
 *   6. Explicitly business-wide events (`settings.updated`, `business.updated`)
 *      reach all locations of that business only, while location-scoped event names
 *      cannot use `emitToBusinessWide`.
 *   7. Smart Ordering table sockets (`table:<biz>:<tableId>`) remain strictly isolated,
 *      and reconnection / location switching restores only the authorized room.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const jwt = require('jsonwebtoken');

let ioClient;
try {
  ({ io: ioClient } = require(path.join(__dirname, '..', 'node_modules', 'socket.io-client')));
} catch (_) {
  ({ io: ioClient } = require(path.join(__dirname, '..', '..', 'smart_ordering', 'node_modules', 'socket.io-client')));
}

process.env.JWT_SECRET = process.env.JWT_SECRET || 'location_iso_test_secret';

const backendRoot = path.resolve(__dirname, '..');
const dbModulePath = require.resolve(path.join(backendRoot, 'config', 'db'));

// ── In-memory DB Fixture ──────────────────────────────────────────────────────

const state = {
  nextProductId: 500,
  nextStockMoveId: 1,
  products: [],
  productLocations: [],
  locations: [
    { id: 1, business_id: '1', name: 'Location 1 Main', location_code: 'LOC1', status: 'Active', is_default: 1 },
    { id: 2, business_id: '1', name: 'Location 2 Airport', location_code: 'LOC2', status: 'Active', is_default: 0 },
    { id: 3, business_id: '1', name: 'Location 3 Mall', location_code: 'LOC3', status: 'Active', is_default: 0 },
    { id: 4, business_id: '2', name: 'Biz2 Branch', location_code: 'B2L1', status: 'Active', is_default: 1 },
  ],
  categories: [
    { id: 10, business_id: '1', name: 'Mains' },
  ],
  users: [
    { id: 1001, business_id: '1', username: 'admin_b1', role: 'Admin' },
    { id: 1002, business_id: '1', username: 'staff_l2', role: 'Staff' },
    { id: 2001, business_id: '2', username: 'admin_b2', role: 'Admin' },
  ],
  userLocations: [
    { user_id: 1002, location_id: 2, status: 'Active' },
  ],
  terminals: [
    { id: 11, business_id: '1', location_id: 1, terminal_name: 'B1-L1-Primary', terminal_code: 'L1P', terminal_type: 'Primary', print_receipt: 1, location_name: 'Location 1 Main', location_code: 'LOC1' },
    { id: 12, business_id: '1', location_id: 1, terminal_name: 'B1-L1-Sub', terminal_code: 'L1S', terminal_type: 'Sub', print_receipt: 0, location_name: 'Location 1 Main', location_code: 'LOC1' },
    { id: 13, business_id: '1', location_id: 1, terminal_name: 'B1-L1-KDS', terminal_code: 'L1K', terminal_type: 'KDS', print_receipt: 0, location_name: 'Location 1 Main', location_code: 'LOC1' },
    { id: 14, business_id: '1', location_id: 1, terminal_name: 'B1-L1-ODS', terminal_code: 'L1O', terminal_type: 'ODS', print_receipt: 0, location_name: 'Location 1 Main', location_code: 'LOC1' },
    { id: 21, business_id: '1', location_id: 2, terminal_name: 'B1-L2-Primary', terminal_code: 'L2P', terminal_type: 'Primary', print_receipt: 1, location_name: 'Location 2 Airport', location_code: 'LOC2' },
    { id: 22, business_id: '1', location_id: 2, terminal_name: 'B1-L2-Sub', terminal_code: 'L2S', terminal_type: 'Sub', print_receipt: 0, location_name: 'Location 2 Airport', location_code: 'LOC2' },
    { id: 23, business_id: '1', location_id: 2, terminal_name: 'B1-L2-KDS', terminal_code: 'L2K', terminal_type: 'KDS', print_receipt: 0, location_name: 'Location 2 Airport', location_code: 'LOC2' },
    { id: 24, business_id: '1', location_id: 2, terminal_name: 'B1-L2-ODS', terminal_code: 'L2O', terminal_type: 'ODS', print_receipt: 0, location_name: 'Location 2 Airport', location_code: 'LOC2' },
    { id: 31, business_id: '1', location_id: 3, terminal_name: 'B1-L3-Primary', terminal_code: 'L3P', terminal_type: 'Primary', print_receipt: 1, location_name: 'Location 3 Mall', location_code: 'LOC3' },
    { id: 41, business_id: '2', location_id: 4, terminal_name: 'B2-L4-Primary', terminal_code: 'B2P', terminal_type: 'Primary', print_receipt: 1, location_name: 'Biz2 Branch', location_code: 'B2L1' },
  ],
  tables: [
    { id: 101, business_id: '1', location_id: 1, floor_id: 1, floor_name: 'Floor 1', table_name: 'T1-L1', status: 'Available' },
    { id: 102, business_id: '1', location_id: 2, floor_id: 2, floor_name: 'Floor 2', table_name: 'T1-L2', status: 'Available' },
  ],
  kitchenTickets: [
    {
      id: 701,
      order_id: 9001,
      business_id: '1',
      location_id: 2,
      kitchen_ticket_status: 'KitchenIn',
      order_number: 'ORD-L2-1',
      order_type: 'DineIn',
      table_id: 102,
      table_name: 'T1-L2',
      customer_name: 'Guest L2',
    },
  ],
  settings: [
    { business_id: '1', location_id: 1, setting_key: 'enable_delivery_module', setting_value: 'true' },
    { business_id: '1', location_id: 2, setting_key: 'enable_delivery_module', setting_value: 'true' },
    { business_id: '1', location_id: null, setting_key: 'enable_delivery_module', setting_value: 'true' },
  ],
};

function normalizeSql(sql) {
  return String(sql || '').replace(/\s+/g, ' ').trim();
}

function makeRunner() {
  return {
    async execute(sql, params = []) {
      const s = normalizeSql(sql);

      if (s.startsWith('SHOW COLUMNS')) return [[{ Field: 'dummy' }], []];
      if (s.startsWith('CREATE TABLE') || s.startsWith('ALTER TABLE') || s.startsWith('CREATE INDEX')) return [[], []];

      // Businesses
      if (s.startsWith('SELECT business_id, status FROM businesses WHERE business_id = ?')) {
        const biz = String(params[0]);
        if (biz === '1' || biz === '2') {
          return [[{ business_id: biz, status: 'Active' }], []];
        }
        return [[], []];
      }

      // Users
      if (s.startsWith('SELECT id, business_id, role FROM users WHERE id = ?')) {
        const row = state.users.find((u) => u.id === Number(params[0]));
        return [row ? [row] : [], []];
      }

      // User locations
      if (s.includes('FROM user_locations ul') && s.includes('INNER JOIN locations l')) {
        const uid = Number(params[0]);
        const biz = String(params[1]);
        const rows = state.userLocations
          .filter((ul) => ul.user_id === uid && String(ul.status).toLowerCase() === 'active')
          .map((ul) => state.locations.find((l) => l.id === ul.location_id && l.business_id === biz && l.status === 'Active'))
          .filter(Boolean)
          .map((l) => ({ location_id: l.id }));
        return [rows, []];
      }
      if (s.startsWith('SELECT status FROM user_locations WHERE user_id = ?')) {
        const uid = Number(params[0]);
        return [state.userLocations.filter((ul) => ul.user_id === uid), []];
      }

      // Locations
      if (s.startsWith('SELECT id FROM locations WHERE id = ? AND business_id = ?')) {
        const lid = Number(params[0]);
        const biz = String(params[1]);
        const row = state.locations.find((l) => l.id === lid && l.business_id === biz);
        return [row ? [{ id: row.id }] : [], []];
      }
      if (s.includes('FROM locations l') || s.includes('FROM locations WHERE business_id = ?')) {
        const biz = String(params[params.length - 1] === 'Active' ? params[0] : params[0]);
        if (s.includes('ORDER BY is_default DESC')) {
          const locs = state.locations.filter((l) => l.business_id === String(params[0])).sort((a, b) => (b.is_default - a.is_default) || (a.id - b.id));
          return [locs, []];
        }
        return [state.locations.filter((l) => l.business_id === biz), []];
      }

      // Terminals
      if (s.startsWith('SELECT id, business_id, location_id FROM terminals WHERE id = ?')) {
        const tid = Number(params[0]);
        const row = state.terminals.find((t) => t.id === tid);
        return [row ? [row] : [], []];
      }
      if (s.startsWith('SELECT id, business_id, location_id, terminal_name, terminal_type FROM terminals WHERE id = ? AND business_id = ?')) {
        const [tid, biz] = params;
        const row = state.terminals.find((t) => t.id === Number(tid) && t.business_id === String(biz));
        return [row ? [row] : [], []];
      }
      if (s.startsWith('UPDATE terminals SET print_receipt = ? WHERE id = ? AND business_id = ?')) {
        const [val, tid, biz] = params;
        const row = state.terminals.find((t) => t.id === Number(tid) && t.business_id === String(biz));
        if (row) row.print_receipt = val;
        return [{ affectedRows: row ? 1 : 0 }, []];
      }
      if (s.startsWith('SELECT t.*, l.name AS location_name')) {
        const tid = Number(params[0]);
        const row = state.terminals.find((t) => t.id === tid);
        return [row ? [row] : [], []];
      }
      if (s.includes('FROM terminals') && s.includes('business_id = ?')) {
        const biz = String(params[0]);
        const excludeId = params.length > 1 ? Number(params[1]) : null;
        return [
          state.terminals
            .filter((t) => t.business_id === biz && (excludeId == null || t.id !== excludeId))
            .map((t) => ({ id: t.id, location_id: t.location_id })),
          [],
        ];
      }

      // Settings
      if (s.startsWith('SELECT setting_value FROM settings WHERE business_id = ? AND location_id = ? AND setting_key = ?')) {
        const [biz, lid, key] = params;
        const row = state.settings.find((r) => r.business_id === String(biz) && r.location_id === Number(lid) && r.setting_key === key);
        return [row ? [{ setting_value: row.setting_value }] : [], []];
      }
      if (s.startsWith('SELECT setting_value FROM settings WHERE business_id = ? AND setting_key = ?')) {
        const [biz, key] = params;
        const row = state.settings.find((r) => r.business_id === String(biz) && r.setting_key === key);
        return [row ? [{ setting_value: row.setting_value }] : [], []];
      }

      // Tables
      if (s.startsWith('SELECT id, business_id, location_id FROM tables WHERE id = ?')) {
        const tid = Number(params[0]);
        const row = state.tables.find((t) => t.id === tid);
        return [row ? [row] : [], []];
      }
      if (s.startsWith('SELECT id FROM tables WHERE id = ? AND business_id = ?')) {
        const [tid, biz] = params;
        const row = state.tables.find((t) => t.id === Number(tid) && t.business_id === String(biz));
        return [row ? [{ id: row.id }] : [], []];
      }
      if (s.startsWith("UPDATE tables SET status = ? WHERE id = ? AND business_id = ?")) {
        const [status, tid, biz] = params;
        const row = state.tables.find((t) => t.id === Number(tid) && t.business_id === String(biz));
        if (row) row.status = status;
        return [{ affectedRows: row ? 1 : 0 }, []];
      }
      if (s.includes('FROM tables t JOIN floors f')) {
        const [tid, biz] = params;
        const row = state.tables.find((t) => t.id === Number(tid) && t.business_id === String(biz));
        return [row ? [{ ...row, resolved_location_id: row.location_id }] : [], []];
      }

      // Kitchen Tickets
      if (s.includes('FROM kitchen_tickets kt') && s.includes('WHERE kt.id = ?')) {
        const ticketId = Number(params[2]);
        const biz = String(params[3]);
        const row = state.kitchenTickets.find((kt) => kt.id === ticketId && kt.business_id === biz);
        return [row ? [{ ...row }] : [], []];
      }
      if (s.startsWith("UPDATE kitchen_tickets SET kitchen_ticket_status = ? WHERE id = ?") ||
          s.startsWith("UPDATE kitchen_tickets SET kitchen_ticket_status = 'Ready'") ||
          s.startsWith("UPDATE kitchen_tickets SET kitchen_ticket_status = 'Closed'")) {
        const kt = state.kitchenTickets.find((k) => k.id === Number(params[0]) && k.business_id === String(params[1]));
        if (kt) {
          kt.kitchen_ticket_status = s.includes("'Closed'") ? 'Closed' : 'Ready';
        }
        return [{ affectedRows: kt ? 1 : 0 }, []];
      }

      // Categories & Products for Excel import
      if (s.startsWith('SELECT * FROM categories WHERE business_id = ?') || s.startsWith('SELECT id, name FROM categories WHERE business_id = ?')) {
        const biz = String(params[0]);
        return [state.categories.filter((c) => c.business_id === biz), []];
      }
      if (s.startsWith('SELECT id, business_id, name, sku FROM products')) {
        const biz = String(params[0]);
        const skuSet = new Set(params.slice(1).map((x) => String(x).toLowerCase()));
        return [
          state.products.filter((p) => p.business_id === biz && p.sku && skuSet.has(String(p.sku).toLowerCase())),
          [],
        ];
      }
      if (s.startsWith('SELECT id, name, category_id FROM products WHERE business_id = ?')) {
        const biz = String(params[0]);
        return [
          state.products
            .filter((p) => p.business_id === biz)
            .map((p) => ({ id: p.id, name: p.name, category_id: p.category_id })),
          [],
        ];
      }
      if (s.startsWith('SELECT id, LOWER(sku) AS sku_key FROM products')) {
        const biz = String(params[0]);
        return [state.products.filter((p) => p.business_id === biz && p.sku).map((p) => ({ id: p.id, sku_key: p.sku.toLowerCase() })), []];
      }
      if (s.startsWith('SELECT id, LOWER(name) AS name_key, LOWER(sku) AS sku_key FROM products') ||
          s.startsWith('SELECT LOWER(sku) AS sku_key FROM products')) {
        const biz = String(params[0]);
        return [state.products.filter((p) => p.business_id === biz).map((p) => ({
          id: p.id,
          name_key: String(p.name || '').toLowerCase(),
          sku_key: p.sku ? String(p.sku).toLowerCase() : null,
        })), []];
      }
      if (s.startsWith('INSERT INTO products')) {
        // Values in groups of 9: (business_id, name, subtitle, category_id, sku, barcode, brand, image_url, product_type)
        const stride = 9;
        const firstId = state.nextProductId;
        const count = params.length / stride;
        for (let i = 0; i < count; i++) {
          const base = i * stride;
          const id = state.nextProductId++;
          state.products.push({
            id,
            business_id: String(params[base]),
            name: params[base + 1],
            subtitle: params[base + 2],
            category_id: params[base + 3],
            sku: params[base + 4],
            barcode: params[base + 5],
            brand: params[base + 6],
            image_url: params[base + 7],
            product_type: params[base + 8],
          });
        }
        return [{ insertId: firstId, affectedRows: count }, []];
      }
      if (s.startsWith('SELECT id, name FROM products WHERE business_id = ? AND id >= ?')) {
        const biz = String(params[0]);
        const minId = Number(params[1]);
        return [state.products.filter((p) => p.business_id === biz && p.id >= minId), []];
      }
      if (s.startsWith('INSERT INTO product_locations') || s.startsWith('REPLACE INTO product_locations') || s.startsWith('INSERT INTO stock_movements') || s.startsWith('INSERT INTO product_sync_tracking') || s.startsWith('INSERT INTO terminal_product_sync') || s.startsWith('DELETE FROM terminal_product_sync') || s.startsWith('UPDATE terminals SET last_product_sync')) {
        return [{ affectedRows: 1 }, []];
      }
      if (s.includes('FROM products p') && s.includes('WHERE p.id IN')) {
        const idSet = new Set(params.map(Number).filter((n) => n > 0));
        const rows = state.products
          .filter((p) => idSet.has(p.id))
          .map((p) => ({
            ...p,
            price: 12.5,
            stock: 10,
            track_stock: 1,
            label_printer_enabled: 0,
            stock_status: 'InStock',
            status: 'Active',
            serving_sequence: 1,
            category_name: 'Mains',
          }));
        return [rows, []];
      }

      return [[], []];
    },
  };
}

const runner = makeRunner();
const dbStub = {
  execute: (...args) => runner.execute(...args),
  query: (...args) => runner.execute(...args),
  getConnection: async () => ({
    execute: (...args) => runner.execute(...args),
    query: (...args) => runner.execute(...args),
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  }),
};
require.cache[dbModulePath] = {
  id: dbModulePath,
  filename: dbModulePath,
  loaded: true,
  exports: dbStub,
};

const socketLayer = require(path.join(backendRoot, 'socket'));
const tableController = require(path.join(backendRoot, 'controllers', 'tableController'));
const terminalController = require(path.join(backendRoot, 'controllers', 'terminalController'));
const kitchenTicketController = require(path.join(backendRoot, 'controllers', 'kitchenTicketController'));
const { importValidatedExcelRows } = require(path.join(backendRoot, 'services', 'productExcelService'));

const ALL_EVENTS = [
  'order.created',
  'order.updated',
  'order.completed',
  'order.refunded',
  'order:deleted',
  'order:changed',
  'kitchen_ticket_created',
  'kitchen_ticket_updated',
  'kitchen_ticket_ready',
  'kitchen_ticket_closed',
  'table.updated',
  'terminal.updated',
  'cash_float:opened',
  'cash_float:transaction',
  'cash_float:closed',
  'stock.updated',
  'product.created',
  'product.updated',
  'product.deleted',
  'products.bulk_imported',
  'modifier.created',
  'modifier.updated',
  'modifier.deleted',
  'modifier_set.created',
  'modifier_set.updated',
  'modifier_set.deleted',
  'table_order.updated',
  'table_order.completed',
  'settings.updated',
  'business.updated',
  'license.updated',
  'business_modules.updated',
];

function connectSocket(url, opts) {
  return new Promise((resolve, reject) => {
    const s = ioClient(url, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      ...opts,
    });
    const timer = setTimeout(() => {
      s.close();
      reject(new Error('Socket connect timeout'));
    }, 5000);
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

function expectConnectRejected(url, opts) {
  return new Promise((resolve, reject) => {
    const s = ioClient(url, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      ...opts,
    });
    const timer = setTimeout(() => {
      s.close();
      reject(new Error('Expected rejection but timed out'));
    }, 4000);
    s.on('connect', () => {
      clearTimeout(timer);
      s.close();
      reject(new Error('Connection succeeded unexpectedly'));
    });
    s.on('connect_error', (err) => {
      clearTimeout(timer);
      s.close();
      resolve(err.message);
    });
  });
}

function attachCollector(socket) {
  const events = [];
  for (const ev of ALL_EVENTS) {
    socket.on(ev, (payload) => events.push({ event: ev, payload }));
  }
  return events;
}

function mockReqRes({ businessId = '1', userId = 1001, username = 'admin_b1', role = 'Admin', locationId = null, params = {}, body = {} }) {
  const req = {
    businessId,
    locationId,
    locationScope: locationId ? 'single' : 'all',
    user: { id: userId, business_id: businessId, username, role },
    params,
    query: {},
    body,
    headers: {},
  };
  const res = {
    statusCode: 200,
    data: null,
    status(c) { this.statusCode = c; return this; },
    json(d) { this.data = d; return this; },
  };
  return { req, res };
}

async function run() {
  const httpServer = http.createServer();
  const io = socketLayer.init(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const url = `http://127.0.0.1:${port}`;

  const openSockets = [];
  const track = (s) => { openSockets.push(s); return s; };
  const waitTicks = (ms = 80) => new Promise((r) => setTimeout(r, ms));

  try {
    const secret = process.env.JWT_SECRET;
    const tokenB1Admin = jwt.sign({ id: 1001, business_id: '1', username: 'admin_b1', role: 'Admin' }, secret);
    const tokenB1StaffL2 = jwt.sign({ id: 1002, business_id: '1', username: 'staff_l2', role: 'Staff' }, secret);
    const tokenB2Admin = jwt.sign({ id: 2001, business_id: '2', username: 'admin_b2', role: 'Admin' }, secret);

    // 1. Staff assigned ONLY to Location 2 cannot join Location 1
    await expectConnectRejected(url, {
      auth: { token: tokenB1StaffL2, business_id: '1', location_id: 1, terminal: { id: 11, name: 'B1-L1-Primary', type: 'Primary', location_id: 1 } },
    });
    // Table 102 (in Loc 2) cannot connect claiming Loc 1
    await expectConnectRejected(url, {
      auth: { client_type: 'table', table_id: 102, business_id: '1', location_id: 1 },
    });
    console.log('✓ Unauthorized staff-location and table-location handshakes rejected');

    // 2. Connect terminals across Business 1 (Location 1, 2, 3) and Business 2 (Location 4) + Smart Ordering tables
    const l1Primary = track(await connectSocket(url, { auth: { token: tokenB1Admin, business_id: '1', location_id: 1, terminal: { id: 11, name: 'B1-L1-Primary', type: 'Primary' } } }));
    const l1Sub = track(await connectSocket(url, { auth: { token: tokenB1Admin, business_id: '1', location_id: 1, terminal: { id: 12, name: 'B1-L1-Sub', type: 'Sub' } } }));
    const l1Kds = track(await connectSocket(url, { auth: { token: tokenB1Admin, business_id: '1', location_id: 1, terminal: { id: 13, name: 'B1-L1-KDS', type: 'KDS' } } }));

    const l2Primary = track(await connectSocket(url, { auth: { token: tokenB1Admin, business_id: '1', location_id: 2, terminal: { id: 21, name: 'B1-L2-Primary', type: 'Primary' } } }));
    const l2Sub = track(await connectSocket(url, { auth: { token: tokenB1StaffL2, business_id: '1', location_id: 2, terminal: { id: 22, name: 'B1-L2-Sub', type: 'Sub' } } }));
    const l2Kds = track(await connectSocket(url, { auth: { token: tokenB1Admin, business_id: '1', location_id: 2, terminal: { id: 23, name: 'B1-L2-KDS', type: 'KDS' } } }));
    const l2Ods = track(await connectSocket(url, { auth: { token: tokenB1Admin, business_id: '1', location_id: 2, terminal: { id: 24, name: 'B1-L2-ODS', type: 'ODS' } } }));

    const l3Primary = track(await connectSocket(url, { auth: { token: tokenB1Admin, business_id: '1', location_id: 3, terminal: { id: 31, name: 'B1-L3-Primary', type: 'Primary' } } }));
    const biz2Primary = track(await connectSocket(url, { auth: { token: tokenB2Admin, business_id: '2', location_id: 4, terminal: { id: 41, name: 'B2-L4-Primary', type: 'Primary' } } }));

    const custT101 = track(await connectSocket(url, { auth: { client_type: 'table', table_id: 101, business_id: '1', location_id: 1 } }));
    const custT102 = track(await connectSocket(url, { auth: { client_type: 'table', table_id: 102, business_id: '1', location_id: 2 } }));

    assert.equal(io.sockets.adapter.rooms.has('staff:all'), false);
    assert.equal(socketLayer.connectedTerminals('1', 1).length, 3);
    assert.equal(socketLayer.connectedTerminals('1', 2).length, 4);
    assert.equal(socketLayer.connectedTerminals('1', 3).length, 1);

    const evL1 = [l1Primary, l1Sub, l1Kds].map(attachCollector);
    const evL2 = [l2Primary, l2Sub, l2Kds, l2Ods].map(attachCollector);
    const evL3 = attachCollector(l3Primary);
    const evBiz2 = attachCollector(biz2Primary);
    const evCust101 = attachCollector(custT101);
    const evCust102 = attachCollector(custT102);

    const clearAll = () => {
      evL1.forEach((a) => { a.length = 0; });
      evL2.forEach((a) => { a.length = 0; });
      evL3.length = 0;
      evBiz2.length = 0;
      evCust101.length = 0;
      evCust102.length = 0;
    };

    // 3. Location 2 creates Order, Kitchen Ticket, Table status, Cash Float, Terminal update -> ONLY Location 2
    clearAll();
    assert.equal(socketLayer.emitToBusiness('1', 'order.created', {
      business_id: '1',
      location_id: 2,
      order_id: 9001,
      order_number: 'ORD-L2-1',
      order_status: 'KitchenIn',
    }), true);
    assert.equal(socketLayer.emitToBusiness('1', 'cash_float:opened', {
      business_id: '1',
      location_id: 2,
      shift_id: 55,
      opening_float: 200,
    }), true);

    const tblCtx = mockReqRes({ businessId: '1', locationId: 2, params: { id: '102' }, body: { status: 'Reserved' } });
    await tableController.updateTableStatus(tblCtx.req, tblCtx.res);
    assert.equal(tblCtx.res.statusCode, 200);

    const termCtx = mockReqRes({ businessId: '1', locationId: 2, params: { id: '21' }, body: { print_receipt: false, business_id: '1' } });
    await terminalController.updateTerminalPrintReceipt(termCtx.req, termCtx.res);
    assert.equal(termCtx.res.statusCode, 200);

    const ktReadyCtx = mockReqRes({ businessId: '1', locationId: 2, params: { id: '701' } });
    await kitchenTicketController.markTicketReady(ktReadyCtx.req, ktReadyCtx.res);
    assert.equal(ktReadyCtx.res.statusCode, 200);

    const ktCloseCtx = mockReqRes({ businessId: '1', locationId: 2, params: { id: '701' } });
    await kitchenTicketController.closeTicket(ktCloseCtx.req, ktCloseCtx.res);
    assert.equal(ktCloseCtx.res.statusCode, 200);

    await waitTicks();

    for (const arr of evL2) {
      const names = arr.map((e) => e.event);
      for (const expected of ['order.created', 'cash_float:opened', 'table.updated', 'terminal.updated', 'kitchen_ticket_ready', 'kitchen_ticket_closed']) {
        assert(names.includes(expected), `Location 2 missing ${expected}`);
      }
      for (const e of arr) assert.equal(Number(e.payload.location_id), 2);
    }
    for (const arr of evL1) assert.equal(arr.length, 0, `Location 1 leaked Location 2 events: ${JSON.stringify(arr)}`);
    assert.equal(evL3.length, 0, 'Location 3 leaked Location 2 events');
    assert.equal(evBiz2.length, 0, 'Business 2 leaked Business 1 events');
    assert(evCust102.some((e) => e.event === 'table.updated'));
    assert(evCust102.some((e) => e.event === 'kitchen_ticket_ready'));
    assert(evCust102.some((e) => e.event === 'kitchen_ticket_closed'));
    assert.equal(evCust101.length, 0, 'Smart Ordering Table 101 received Table 102 events');
    console.log('✓ Location 2 order, ticket, table, terminal, cash float & Smart Ordering strictly isolated');

    // 4. Bulk Excel Import (> 25 items) for Location 2 ONLY -> ONLY Location 2 receives products.bulk_imported
    clearAll();
    const bulkRowsL2 = Array.from({ length: 28 }, (_, idx) => ({
      product_name: `Airport Item ${idx + 1}`,
      price: '10.00',
      category: 'Mains',
      sku: `AIR-${idx + 1}`,
      locations: 'LOC2',
      status: 'active',
      availability: 'instock',
    }));
    await importValidatedExcelRows({
      businessId: '1',
      rawRows: bulkRowsL2,
      userId: 1001,
      defaultLocationIds: [2],
    });
    await waitTicks();

    assert(evL2[0].some((e) => e.event === 'products.bulk_imported' && JSON.stringify(e.payload.location_ids) === '[2]' && e.payload.imported_count === 28));
    for (const arr of evL1) assert.equal(arr.length, 0, 'Location 1 received Location 2 bulk import');
    assert.equal(evL3.length, 0, 'Location 3 received Location 2 bulk import');
    assert.equal(evBiz2.length, 0);
    console.log('✓ Excel bulk import (Location 2 only) delivered exclusively to Location 2');

    // 5. Excel Import (<= 25 items) for Location 2 & Multi-location Bulk Import for [1, 2]
    clearAll();
    const smallRowsL2 = [
      {
        product_name: 'Small Single L2 Dish',
        price: '15.00',
        category: 'Mains',
        sku: 'SM-L2-1',
        locations: 'LOC2',
        status: 'active',
        availability: 'instock',
      },
    ];
    await importValidatedExcelRows({
      businessId: '1',
      rawRows: smallRowsL2,
      userId: 1001,
      defaultLocationIds: [2],
    });
    await waitTicks();

    assert(evL2[0].some((e) => e.event === 'product.created' && e.payload.location_id === 2 && JSON.stringify(e.payload.location_ids) === '[2]'));
    for (const arr of evL1) assert.equal(arr.length, 0);
    assert.equal(evL3.length, 0);

    // Multi-location bulk import (> 25 spanning Locations 1 and 2) -> Loc 1 & Loc 2 ONLY (not Loc 3)
    clearAll();
    const mixedBulkRows = Array.from({ length: 26 }, (_, idx) => ({
      product_name: `Shared Bulk ${idx + 1}`,
      price: '12.00',
      category: 'Mains',
      sku: `SHB-${idx + 1}`,
      locations: idx % 2 === 0 ? 'LOC1' : 'LOC2',
      status: 'active',
      availability: 'instock',
    }));
    await importValidatedExcelRows({
      businessId: '1',
      rawRows: mixedBulkRows,
      userId: 1001,
      defaultLocationIds: [1, 2],
    });
    await waitTicks();

    assert(evL1[0].some((e) => e.event === 'products.bulk_imported' && e.payload.location_ids.includes(1) && e.payload.location_ids.includes(2)));
    assert(evL2[0].some((e) => e.event === 'products.bulk_imported' && e.payload.location_ids.includes(1) && e.payload.location_ids.includes(2)));
    assert.equal(evL3.length, 0, 'Location 3 must NOT receive bulk import for Locations 1 & 2');
    console.log('✓ Excel small & multi-location bulk imports routed strictly to affected locations');

    // 6. Shared products / modifiers across Locations 1 and 2 -> BOTH L1 & L2 receive, L3 & Biz2 receive 0
    clearAll();
    assert.equal(socketLayer.emitToBusiness('1', 'product.updated', {
      business_id: '1',
      location_id: 1,
      location_ids: [1, 2],
      id: 500,
      name: 'Shared Latte',
      price: 5.5,
    }), true);
    assert.equal(socketLayer.emitToBusiness('1', 'modifier.updated', {
      business_id: '1',
      location_id: 1,
      location_ids: [1, 2],
      modifier_id: 77,
    }), true);
    assert.equal(socketLayer.emitToBusiness('1', 'modifier_set.updated', {
      business_id: '1',
      location_id: 1,
      location_ids: [1, 2],
      modifier_set_id: 88,
    }), true);
    await waitTicks();

    for (const ev of ['product.updated', 'modifier.updated', 'modifier_set.updated']) {
      assert(evL1[0].some((e) => e.event === ev), `Location 1 missing shared ${ev}`);
      assert(evL2[0].some((e) => e.event === ev), `Location 2 missing shared ${ev}`);
    }
    assert.equal(evL3.length, 0, 'Location 3 received [1, 2] shared catalog event');
    assert.equal(evBiz2.length, 0);
    console.log('✓ Shared product/modifier/modifier_set events delivered only to assigned locations [1, 2]');

    // 7. Missing / Invalid Location Info MUST fail closed and NEVER broadcast globally
    clearAll();
    assert.equal(socketLayer.emitToBusiness('1', 'order.created', { business_id: '1', order_id: 999 }), false);
    assert.equal(socketLayer.emitToBusiness('1', 'product.updated', { business_id: '1', location_id: null, id: 1 }), false);
    assert.equal(socketLayer.emitToBusiness('1', 'product.updated', { business_id: '1', location_id: 'abc', id: 1 }), false);
    assert.equal(socketLayer.emitToBusiness('1', 'product.updated', { business_id: '1', location_id: 0, id: 1 }), false);
    assert.equal(socketLayer.emitToBusiness('1', 'product.updated', { business_id: '1', location_id: -3, id: 1 }), false);
    assert.equal(socketLayer.emitToBusiness('1', 'products.bulk_imported', { business_id: '1', imported_count: 50 }), false);
    assert.equal(socketLayer.emitToBusiness('1', 'products.bulk_imported', { business_id: '1', location_ids: [], imported_count: 50 }), false);
    assert.equal(socketLayer.emitToBusiness('1', 'modifier.updated', { business_id: '1', location_ids: ['bad', -1], modifier_id: 2 }), false);
    assert.equal(socketLayer.emitToLocation('1', null, 'terminal.updated', { id: 11 }), false);
    assert.equal(socketLayer.emitToLocation('1', 'xyz', 'terminal.updated', { id: 11 }), false);
    assert.equal(socketLayer.emitToLocation('1', 2, 'terminal.updated', { id: 11, location_id: 1 }), false);
    await waitTicks();

    for (const arr of evL1) assert.equal(arr.length, 0);
    for (const arr of evL2) assert.equal(arr.length, 0);
    assert.equal(evL3.length, 0);
    assert.equal(evBiz2.length, 0);
    console.log('✓ Missing/invalid location info fails closed with zero broadcasts across all rooms');

    // 8. Explicitly business-wide events reach all locations of Business 1 only
    clearAll();
    assert.equal(socketLayer.emitToBusinessWide('1', 'order.created', { order_id: 999 }), false, 'Location events must be refused by emitToBusinessWide');
    assert.equal(socketLayer.emitToBusinessWide('1', 'settings.updated', { setting_key: 'tax_percentage', setting_value: '8' }), true);
    assert.equal(socketLayer.emitToBusiness('1', 'business.updated', { company_name: 'Updated Biz 1' }), true);
    await waitTicks();

    for (const arr of [evL1[0], evL2[0], evL3]) {
      assert(arr.some((e) => e.event === 'settings.updated' && e.payload.event_scope === 'business'));
      assert(arr.some((e) => e.event === 'business.updated' && e.payload.event_scope === 'business'));
    }
    assert.equal(evBiz2.length, 0, 'Business 2 received Business 1 wide events');
    console.log('✓ Explicitly allowlisted business-wide events delivered across all Business 1 locations only');

    // 9. terminal.register location switch & reconnect isolation
    let registeredPayload = null;
    l1Primary.once('terminal.registered', (d) => { registeredPayload = d; });
    l1Primary.emit('terminal.register', { id: 21, name: 'B1-L2-Primary', type: 'Primary', business_id: '1', location_id: 2 });
    await waitTicks();
    assert.equal(registeredPayload.location_id, 2);

    clearAll();
    socketLayer.emitToBusiness('1', 'order.created', { business_id: '1', location_id: 1, order_id: 7001 });
    await waitTicks();
    assert.equal(evL1[0].length, 0, 'Switched terminal still received old Location 1 event');
    assert.equal(evL1[1].length, 1, 'Other Location 1 terminal still receives Location 1 events');

    clearAll();
    socketLayer.emitToBusiness('1', 'order.created', { business_id: '1', location_id: 2, order_id: 7002 });
    await waitTicks();
    assert.equal(evL1[0].length, 1, 'Switched terminal did not receive new Location 2 event');
    console.log('✓ Location switching via terminal.register leaves old room and joins new room');

    console.log('\n✅ ALL STRICT LOCATION-BASED SOCKET.IO ISOLATION TESTS PASSED!');
  } finally {
    for (const s of openSockets) {
      try { s.close(); } catch (_) {}
    }
    await new Promise((resolve) => httpServer.close(resolve));
  }
}

run().catch((err) => {
  console.error('❌ Location isolation test failed:', err);
  process.exit(1);
});
