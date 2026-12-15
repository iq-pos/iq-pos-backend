const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const db = require('../config/db');
const helper = require('../utils/customerSettingsHelper');
const socketModule = require('../socket');
const settingsController = require('../controllers/settingsController');
const customerController = require('../controllers/customerController');

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

async function testHelper() {
  assert.strictEqual(helper.parseBooleanSetting(true, false), true);
  assert.strictEqual(helper.parseBooleanSetting('1', false), true);
  assert.strictEqual(helper.parseBooleanSetting('true', false), true);
  assert.strictEqual(helper.parseBooleanSetting('yes', false), true);
  assert.strictEqual(helper.parseBooleanSetting('on', false), true);
  assert.strictEqual(helper.parseBooleanSetting(false, true), false);
  assert.strictEqual(helper.parseBooleanSetting('0', true), false);
  assert.strictEqual(helper.parseBooleanSetting('false', true), false);
  assert.strictEqual(helper.parseBooleanSetting('no', true), false);
  assert.strictEqual(helper.parseBooleanSetting('off', true), false);
  assert.strictEqual(helper.parseBooleanSetting(undefined, true), true);
  assert.strictEqual(helper.parseBooleanSetting('unexpected', false), false);

  assert.strictEqual(helper.formatBooleanSetting('1'), 'true');
  assert.strictEqual(helper.formatBooleanSetting(0), 'false');
  assert.strictEqual(helper.isCustomerBooleanSettingKey('customer_credits_enabled'), true);
  assert.strictEqual(helper.isCustomerBooleanSettingKey('customer_points_enabled'), true);
  assert.strictEqual(helper.isCustomerBooleanSettingKey('smart_order_guest_login_enabled'), true);
  assert.strictEqual(helper.isCustomerBooleanSettingKey('tax_percentage'), false);

  const defaults = helper.normalizeCustomerSettings({});
  assert.deepStrictEqual(defaults, {
    phone_only: true,
    register_with_password: false,
    enable_delivery_module: false,
    customer_credits_enabled: true,
    customer_points_enabled: true,
    guest_login_enabled: true,
    smart_ordering_base_url: 'https://iq-smart-ordering.vercel.app',
  });

  const withPassword = helper.normalizeCustomerSettings({
    register_with_password: 'true',
  });
  assert.strictEqual(withPassword.register_with_password, true);
  assert.strictEqual(withPassword.phone_only, false);

  const phoneOnlyOff = helper.normalizeCustomerSettings({
    phone_only: '0',
    customer_credits_enabled: 'false',
    customer_points_enabled: '0',
    enable_delivery_module: '1',
    smart_order_guest_login_enabled: 'false',
  });
  assert.deepStrictEqual(phoneOnlyOff, {
    phone_only: false,
    register_with_password: true,
    enable_delivery_module: true,
    customer_credits_enabled: false,
    customer_points_enabled: false,
    guest_login_enabled: false,
    smart_ordering_base_url: 'https://iq-smart-ordering.vercel.app',
  });

  const rawForDefaults = { tax_percentage: '5' };
  const normalizedDefaults = helper.applyCustomerSettingsDefaults(rawForDefaults);
  assert.strictEqual(rawForDefaults.tax_percentage, '5');
  assert.strictEqual(rawForDefaults.phone_only, 'true');
  assert.strictEqual(rawForDefaults.register_with_password, 'false');
  assert.strictEqual(rawForDefaults.enable_delivery_module, 'false');
  assert.strictEqual(rawForDefaults.customer_credits_enabled, 'true');
  assert.strictEqual(rawForDefaults.customer_points_enabled, 'true');
  assert.strictEqual(rawForDefaults.smart_order_guest_login_enabled, 'true');
  assert.strictEqual(normalizedDefaults.customer_credits_enabled, true);
  assert.strictEqual(normalizedDefaults.customer_points_enabled, true);
  assert.strictEqual(normalizedDefaults.guest_login_enabled, true);
  console.log('✓ customerSettingsHelper unit checks passed');
}

async function testControllersWithMockDb() {
  const originalExecute = db.execute;
  const originalQuery = db.query;

  // In-memory store keyed by `${business_id}:${setting_key}`
  const store = new Map([
    ['biz1:tax_percentage', '8.5'],
    ['biz1:customer_credits_enabled', 'false'],
    ['biz1:customer_points_enabled', 'true'],
    ['biz1:enable_delivery_module', 'false'],
    ['global:smart_ordering_base_url', 'https://order.example.com'],
  ]);
  const executedSql = [];

  db.execute = async (sql, params = []) => {
    executedSql.push({ sql, params });
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (norm.includes('FROM settings WHERE business_id = ? AND setting_key = ?')) {
      const [bizId, key] = params;
      if (norm.startsWith('SELECT id')) {
        return [store.has(`${String(bizId)}:${String(key)}`) ? [{ id: 1 }] : []];
      }
      const val = store.get(`${String(bizId)}:${String(key)}`);
      return [val !== undefined ? [{ setting_value: val }] : []];
    }

    if (norm.includes('FROM settings WHERE business_id = ?')) {
      const bizId = String(params[0]);
      const prefix = `${bizId}:`;
      const rows = [];
      for (const [k, v] of store.entries()) {
        if (k.startsWith(prefix)) {
          rows.push({
            setting_key: k.slice(prefix.length),
            setting_value: v,
            order_type: null,
          });
        }
      }
      return [rows];
    }

    if (norm.includes('FROM settings WHERE business_id IS NULL')) {
      const rows = [];
      for (const [k, v] of store.entries()) {
        if (k.startsWith('global:')) {
          rows.push({ setting_key: k.slice('global:'.length), setting_value: v, order_type: null });
        }
      }
      return [rows];
    }

    if (norm.startsWith('UPDATE settings SET setting_value = ? WHERE business_id = ? AND setting_key = ?')) {
      const [val, bizId, key] = params;
      store.set(`${String(bizId)}:${String(key)}`, String(val));
      return [{ affectedRows: 1 }];
    }

    if (norm.startsWith('INSERT INTO settings')) {
      const [key, val, bizId] = params;
      store.set(`${String(bizId || 'global')}:${String(key)}`, String(val));
      return [{ insertId: 1 }];
    }

    if (norm.includes('FROM settings WHERE setting_key = ?')) {
      const [key] = params;
      const val = store.get(`global:${String(key)}`);
      return [val !== undefined ? [{ setting_value: val }] : []];
    }

    if (norm.startsWith('SELECT id, name, table_count, business_id FROM floors')) return [[]];
    if (norm.startsWith('SELECT t.id, t.floor_id')) return [[]];
    if (norm.startsWith('SELECT id, name, status')) return [[]];
    if (norm.startsWith('SELECT * FROM lan_printers')) return [[]];
    if (norm.startsWith('SELECT * FROM customer_points_config')) return [[]];

    return [[]];
  };
  db.query = db.execute;

  try {
    // 1. getSettings returns business-scoped settings & normalized customer flags
    const getRes = createMockRes();
    await settingsController.getSettings(
      { businessId: 'biz1', user: { business_id: 'biz1' }, query: {} },
      getRes
    );
    assert.strictEqual(getRes.statusCode, 200);
    assert.strictEqual(getRes.body.success, true);
    assert.strictEqual(getRes.body.customer_credits_enabled, false);
    assert.strictEqual(getRes.body.customer_points_enabled, true);
    assert.strictEqual(getRes.body.enable_delivery_module, false);
    assert.strictEqual(getRes.body.phone_only, true);
    assert.strictEqual(getRes.body.register_with_password, false);
    assert.strictEqual(getRes.body.settings.customer_credits_enabled, 'false');
    assert.strictEqual(getRes.body.settings.customer_points_enabled, 'true');

    // 2. Enabling register_with_password automatically disables phone_only
    const upd1 = createMockRes();
    await settingsController.updateSetting(
      {
        businessId: 'biz1',
        user: { business_id: 'biz1' },
        body: { setting_key: 'register_with_password', setting_value: true },
      },
      upd1
    );
    assert.strictEqual(upd1.statusCode, 200);
    assert.strictEqual(store.get('biz1:register_with_password'), 'true');
    assert.strictEqual(store.get('biz1:phone_only'), 'false');

    // 3. Enabling phone_only automatically disables register_with_password
    const upd2 = createMockRes();
    await settingsController.updateSetting(
      {
        businessId: 'biz1',
        user: { business_id: 'biz1' },
        body: { setting_key: 'phone_only', setting_value: 'true' },
      },
      upd2
    );
    assert.strictEqual(upd2.statusCode, 200);
    assert.strictEqual(store.get('biz1:phone_only'), 'true');
    assert.strictEqual(store.get('biz1:register_with_password'), 'false');

    // 4. Toggling customer_credits_enabled / customer_points_enabled / enable_delivery_module
    const upd3 = createMockRes();
    await settingsController.updateSetting(
      {
        businessId: 'biz1',
        user: { business_id: 'biz1' },
        body: { setting_key: 'customer_points_enabled', setting_value: false },
      },
      upd3
    );
    assert.strictEqual(upd3.statusCode, 200);
    assert.strictEqual(store.get('biz1:customer_points_enabled'), 'false');

    // 5. syncSettings returns synced toggles for POS
    const syncRes = createMockRes();
    await settingsController.syncSettings(
      { businessId: 'biz1', user: { business_id: 'biz1' }, query: {} },
      syncRes
    );
    assert.strictEqual(syncRes.statusCode, 200);
    assert.strictEqual(syncRes.body.success, true);
    assert.strictEqual(syncRes.body.customer_credits_enabled, false);
    assert.strictEqual(syncRes.body.customer_points_enabled, false);
    assert.strictEqual(syncRes.body.settings.customer_credits_enabled, 'false');
    assert.strictEqual(syncRes.body.settings.customer_points_enabled, 'false');

    // 6. getCustomerSettings scopes flags by business_id
    const custRes = createMockRes();
    await customerController.getCustomerSettings(
      { query: { business_id: 'biz1' } },
      custRes
    );
    assert.strictEqual(custRes.statusCode, 200);
    assert.strictEqual(custRes.body.success, true);
    assert.strictEqual(custRes.body.phone_only, true);
    assert.strictEqual(custRes.body.register_with_password, false);
    assert.strictEqual(custRes.body.enable_delivery_module, false);
    assert.strictEqual(custRes.body.customer_credits_enabled, false);
    assert.strictEqual(custRes.body.customer_points_enabled, false);
    assert.strictEqual(custRes.body.guest_login_enabled, true);
    assert.strictEqual(custRes.body.smart_ordering_base_url, 'https://order.example.com');

    console.log('✓ settingsController & customerController mock-DB tests passed');
  } finally {
    db.execute = originalExecute;
    db.query = originalQuery;
  }
}

async function testDisconnectTableSockets() {
  const server = http.createServer();
  const io = socketModule.init(server);
  let tableDisconnected = 0;
  let otherBizTableDisconnected = 0;
  let posDisconnected = 0;

  // Inject synthetic sockets into Socket.IO's active sockets map without binding a network port
  io.sockets.sockets.set('sock_table_biz1', {
    data: { clientType: 'table', businessId: 'biz1' },
    emit() {},
    disconnect() {
      tableDisconnected++;
    },
  });
  io.sockets.sockets.set('sock_table_biz2', {
    data: { clientType: 'table', businessId: 'biz2' },
    emit() {},
    disconnect() {
      otherBizTableDisconnected++;
    },
  });
  io.sockets.sockets.set('sock_pos_biz1', {
    data: { clientType: 'pos', businessId: 'biz1' },
    emit() {},
    disconnect() {
      posDisconnected++;
    },
  });

  try {
    const count = socketModule.disconnectTableSockets('biz1');
    assert.strictEqual(count, 1);
    assert.strictEqual(tableDisconnected, 1, 'biz1 customer table socket must be disconnected');
    assert.strictEqual(otherBizTableDisconnected, 0, 'other business table socket must stay connected');
    assert.strictEqual(posDisconnected, 0, 'POS/staff socket must stay connected');
    console.log('✓ disconnectTableSockets isolation test passed');
  } finally {
    io.sockets.sockets.clear();
    await io.close();
  }
}

function testAdminUiWiring() {
  const root = path.resolve(__dirname, '..', '..');
  const portalHtml = fs.readFileSync(
    path.join(root, 'pos_backend/public/portal/customer-settings.html'),
    'utf8'
  );
  const portalJs = fs.readFileSync(
    path.join(root, 'pos_backend/public/portal/js/customer-settings.js'),
    'utf8'
  );
  const portalLayout = fs.readFileSync(
    path.join(root, 'pos_backend/public/portal/js/layout.js'),
    'utf8'
  );
  assert(portalHtml.includes('Phone Only'));
  assert(portalHtml.includes('Register with Password'));
  assert(portalHtml.includes('Smart Ordering'));
  assert(portalHtml.includes('Customer Credits'));
  assert(portalHtml.includes('Customer Points'));
  assert(portalHtml.includes('js/customer-settings.js'));
  assert(portalJs.includes('phone_only'));
  assert(portalJs.includes('register_with_password'));
  assert(portalJs.includes('enable_delivery_module'));
  assert(portalJs.includes('customer_credits_enabled'));
  assert(portalJs.includes('customer_points_enabled'));
  assert(portalLayout.includes("href: 'customer-settings.html'") && portalLayout.includes('isSubItem: true'));

  const reactRoutes = fs.readFileSync(
    path.join(root, 'smart_ordering/src/admin/adminRoutes.js'),
    'utf8'
  );
  const reactSidebar = fs.readFileSync(
    path.join(root, 'smart_ordering/src/admin/AdminSidebar.jsx'),
    'utf8'
  );
  const reactPage = fs.readFileSync(
    path.join(root, 'smart_ordering/src/admin/pages/CustomerSettingsPage.jsx'),
    'utf8'
  );
  assert(reactRoutes.includes('customer-settings'));
  assert(reactSidebar.includes("key: 'customer-settings'"));
  assert(reactPage.includes('customer_credits_enabled'));
  assert(reactPage.includes('customer_points_enabled'));
  assert(reactPage.includes('enable_delivery_module'));
  assert(reactPage.includes('register_with_password'));
  assert(reactPage.includes('phone_only'));
  console.log('✓ Admin Portal & React Admin Customer Settings wiring checks passed');
}

async function main() {
  try {
    await testHelper();
    await testControllersWithMockDb();
    await testDisconnectTableSockets();
    testAdminUiWiring();
    console.log('\nALL CUSTOMER SETTINGS UNIT TESTS PASSED!');
  } finally {
    if (typeof db.end === 'function') {
      await db.end().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
