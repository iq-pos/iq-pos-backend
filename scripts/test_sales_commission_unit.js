/**
 * Offline unit & regression test suite for Sales Commission v2:
 *   - Controller payload gate & zero-query bypass when OFF
 *   - Product -> Category fallback with Minimum Units + Minimum Amount
 *   - Remaining eligible item aggregation at Category level
 *   - User-based Commission % fallback on ungrouped items
 *   - User `user_commission_groups` assignment scoping
 *   - Independent always-on Business Sales Commission Configuration
 *   - User `commission_mode` ('none', 'user', 'business', 'both')
 *   - settingsController `sales_commission_enabled` sync payload
 *   - salesCommissionController config toggle & group min_units validation
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const backendRoot = path.resolve(__dirname, '..');
const db = require(path.join(backendRoot, 'config', 'db'));
const commissionService = require(path.join(backendRoot, 'services', 'commissionService'));
const salesCommissionController = require(path.join(backendRoot, 'controllers', 'salesCommissionController'));
const userController = require(path.join(backendRoot, 'controllers', 'userController'));

function createCommissionMockConn(fixture) {
  const executedSqls = [];
  const insertedLedger = [];
  const orderUpdates = [];

  const runner = {
    executedSqls,
    insertedLedger,
    orderUpdates,
    async execute(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      executedSqls.push(normalized);

      if (normalized.startsWith('SELECT 1 FROM INFORMATION_SCHEMA.TABLES')) {
        return [[{ 1: 1 }]];
      }
      if (normalized.includes('FROM orders WHERE id = ? AND business_id = ?')) {
        return [fixture.order ? [fixture.order] : []];
      }
      if (normalized.includes('SELECT id FROM order_commissions')) {
        return [fixture.existingLedger || []];
      }
      if (normalized.includes('FROM users') && normalized.includes('WHERE u.id = ?')) {
        return [fixture.user ? [fixture.user] : []];
      }
      if (normalized.includes('FROM sales_commission_configs')) {
        return [fixture.bizConfig ? [fixture.bizConfig] : []];
      }
      if (normalized.includes('FROM order_items oi')) {
        return [fixture.items || []];
      }
      if (normalized.includes('FROM user_commission_groups ucg')) {
        const userAllowed = fixture.userGroupIds || [];
        return [userAllowed.map((gid) => ({ commission_group_id: gid }))];
      }
      if (normalized.includes('FROM commission_group_products cgp')) {
        const rows = fixture.productGroups || [];
        // Respect IN (...) filter passed via params [biz, biz, ...allowedIds]
        const allowed = params.slice(2).map(Number);
        const filtered = allowed.length > 0 ? rows.filter((r) => allowed.includes(Number(r.group_id))) : rows;
        return [filtered];
      }
      if (normalized.includes('FROM commission_group_categories cgc')) {
        const rows = fixture.categoryGroups || [];
        const allowed = params.slice(2).map(Number);
        const filtered = allowed.length > 0 ? rows.filter((r) => allowed.includes(Number(r.group_id))) : rows;
        return [filtered];
      }
      if (normalized.startsWith('INSERT INTO order_commissions')) {
        insertedLedger.push({
          order_item_id: params[2],
          product_id: params[5],
          category_id: params[7],
          commission_group_id: params[9],
          rule_source: params[11],
          commission_type: params[12],
          minimum_order_amount: params[13],
          minimum_units: params[14],
          configured_value: params[15],
          eligible_units: params[16],
          eligible_amount: params[17],
          commission_amount: params[18],
        });
        return [{ insertId: insertedLedger.length }];
      }
      if (normalized.startsWith('UPDATE orders SET commission_type')) {
        orderUpdates.push({
          commission_type: params[0],
          commission_percentage: params[1],
          commission_amount: params[2],
        });
        return [{ affectedRows: 1 }];
      }
      return [[]];
    },
  };
  return runner;
}

function mockRes() {
  return {
    statusCode: 200,
    data: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(payload) {
      this.data = payload;
      return this;
    },
  };
}

async function runTests() {
  commissionService.resetTableExistsCache();

  // ── 1. Payload flag parser & orderController wiring verification ──
  assert.equal(commissionService.parseCommissionEnabledFlag(false), false);
  assert.equal(commissionService.parseCommissionEnabledFlag('false'), false);
  assert.equal(commissionService.parseCommissionEnabledFlag(0), false);
  assert.equal(commissionService.parseCommissionEnabledFlag('0'), false);
  assert.equal(commissionService.parseCommissionEnabledFlag(true), true);
  assert.equal(commissionService.parseCommissionEnabledFlag('true'), true);
  assert.equal(commissionService.parseCommissionEnabledFlag(1), true);
  assert.equal(commissionService.parseCommissionEnabledFlag(undefined), null);
  assert.equal(commissionService.parseCommissionEnabledFlag(null), null);

  const orderCtrlSrc = fs.readFileSync(path.join(backendRoot, 'controllers', 'orderController.js'), 'utf8');
  assert.ok(orderCtrlSrc.includes('shouldRunOrderCommission(conn, businessId, req.body, orderLocationId)'));
  assert.ok(orderCtrlSrc.includes('shouldRunOrderCommission(conn, orderBusinessId, req.body, orderLocationId)'));
  assert.ok(!orderCtrlSrc.includes('processRefund') || !orderCtrlSrc.slice(orderCtrlSrc.indexOf('async function processRefund')).includes('calculateAndPersistOrderCommission'));

  // ── 2. Master OFF & User 'none' / 'business' query short-circuit ──
  const offConn = createCommissionMockConn({
    order: { id: 1, business_id: '100', order_status: 'Completed', grand_total: 100, user_id: 5, commission_calculated_at: null },
    user: { id: 5, username: 'staff1', sales_commission_percentage: 10, commission_mode: 'both' },
    bizConfig: { is_commission_enabled: 0, commission_type: 'Fixed', minimum_order_amount: 0, fixed_commission_amount: 50, status: 'Active' },
  });
  const offRes = await commissionService.calculateAndPersistOrderCommission(offConn, {
    orderId: 1,
    businessId: '100',
  });
  assert.equal(offRes.commission_amount, 0);
  assert.equal(offConn.insertedLedger.length, 0);
  assert.ok(!offConn.executedSqls.some((s) => s.includes('FROM order_items')), 'Master OFF must skip order_items query');
  assert.ok(!offConn.executedSqls.some((s) => s.includes('user_commission_groups')), 'Master OFF must skip group queries');

  const bizOnlyConn = createCommissionMockConn({
    order: { id: 2, business_id: '100', order_status: 'Completed', grand_total: 120, user_id: 6, commission_calculated_at: null },
    user: { id: 6, username: 'biz_staff', sales_commission_percentage: 10, commission_mode: 'business' },
    bizConfig: { is_commission_enabled: 1, commission_type: 'Fixed', minimum_order_amount: 100, fixed_commission_amount: 25, status: 'Active' },
  });
  const bizOnlyRes = await commissionService.calculateAndPersistOrderCommission(bizOnlyConn, {
    orderId: 2,
    businessId: '100',
  });
  assert.equal(bizOnlyRes.commission_amount, 25);
  assert.equal(bizOnlyRes.commission_type, 'Fixed');
  assert.ok(!bizOnlyConn.executedSqls.some((s) => s.includes('FROM order_items')), 'Business-only mode must skip order_items');
  assert.ok(!bizOnlyConn.executedSqls.some((s) => s.includes('FROM commission_group')), 'Business-only mode must skip group queries');

  // ── 3. Example Scenario: Category A (4 products, 1 unit each) ──
  // Product Group (P1-P3): min_units 3, min_amount 20, 10% -> qualifies (3 units >= 3, $30 >= $20) = $3.00
  // Category Group (Cat A): min_units 1, min_amount 30, 12% -> P4 ($35, 1 unit) qualifies on remaining = $4.20
  // Total = $7.20 ('Mixed'); P1-P3 never get double Category commission.
  const catAScenario = createCommissionMockConn({
    order: { id: 3, business_id: '100', order_status: 'Completed', grand_total: 65, user_id: 7, commission_calculated_at: null },
    user: { id: 7, username: 'alice', sales_commission_percentage: 5, commission_mode: 'user' },
    bizConfig: { is_commission_enabled: 1, commission_type: 'Fixed', minimum_order_amount: 10, fixed_commission_amount: 50, status: 'Active' },
    userGroupIds: [11, 22],
    productGroups: [
      { product_id: 101, group_id: 11, group_name: 'Prod Group 1-3', commission_type: 'Percentage', minimum_units: 3, minimum_order_amount: 20, commission_value: 10 },
      { product_id: 102, group_id: 11, group_name: 'Prod Group 1-3', commission_type: 'Percentage', minimum_units: 3, minimum_order_amount: 20, commission_value: 10 },
      { product_id: 103, group_id: 11, group_name: 'Prod Group 1-3', commission_type: 'Percentage', minimum_units: 3, minimum_order_amount: 20, commission_value: 10 },
    ],
    categoryGroups: [
      { category_id: 10, group_id: 22, group_name: 'Cat A 12%', commission_type: 'Percentage', minimum_units: 1, minimum_order_amount: 30, commission_value: 12 },
    ],
    items: [
      { order_item_id: 1001, product_id: 101, product_name: 'Product 1', quantity: 1, price: 10, total: 10, category_id: 10, category_name: 'Category A' },
      { order_item_id: 1002, product_id: 102, product_name: 'Product 2', quantity: 1, price: 10, total: 10, category_id: 10, category_name: 'Category A' },
      { order_item_id: 1003, product_id: 103, product_name: 'Product 3', quantity: 1, price: 10, total: 10, category_id: 10, category_name: 'Category A' },
      { order_item_id: 1004, product_id: 104, product_name: 'Product 4', quantity: 1, price: 35, total: 35, category_id: 10, category_name: 'Category A' },
    ],
  });
  const catARes = await commissionService.calculateAndPersistOrderCommission(catAScenario, {
    orderId: 3,
    businessId: '100',
  });
  assert.equal(catARes.commission_amount, 7.2);
  assert.equal(catARes.commission_type, 'Mixed');
  assert.equal(catAScenario.insertedLedger.length, 4);
  assert.deepEqual(
    catAScenario.insertedLedger.map((r) => [r.product_id, r.rule_source, r.commission_amount]),
    [
      [101, 'product_group', 1],
      [102, 'product_group', 1],
      [103, 'product_group', 1],
      [104, 'category_group', 4.2],
    ]
  );

  // ── 4. Failed Product Group Fallback -> Category Group ──
  // Only P1 ($10, 1 unit) + P4 ($25, 1 unit) sold: Product Group fails (1 < 3 & $10 < $20),
  // so P1 falls back to Category A (remaining = 2 units >= 1, $35 >= $30) -> BOTH get 12%!
  const fallbackConn = createCommissionMockConn({
    order: { id: 4, business_id: '100', order_status: 'Completed', grand_total: 35, user_id: 7, commission_calculated_at: null },
    user: { id: 7, username: 'alice', sales_commission_percentage: 5, commission_mode: 'user' },
    bizConfig: { is_commission_enabled: 1, commission_type: 'None', minimum_order_amount: 0, fixed_commission_amount: 0, status: 'Active' },
    userGroupIds: [11, 22],
    productGroups: [
      { product_id: 101, group_id: 11, group_name: 'Prod Group 1-3', commission_type: 'Percentage', minimum_units: 3, minimum_order_amount: 20, commission_value: 10 },
    ],
    categoryGroups: [
      { category_id: 10, group_id: 22, group_name: 'Cat A 12%', commission_type: 'Percentage', minimum_units: 1, minimum_order_amount: 30, commission_value: 12 },
    ],
    items: [
      { order_item_id: 2001, product_id: 101, product_name: 'Product 1', quantity: 1, price: 10, total: 10, category_id: 10, category_name: 'Category A' },
      { order_item_id: 2002, product_id: 104, product_name: 'Product 4', quantity: 1, price: 25, total: 25, category_id: 10, category_name: 'Category A' },
    ],
  });
  const fallbackRes = await commissionService.calculateAndPersistOrderCommission(fallbackConn, {
    orderId: 4,
    businessId: '100',
  });
  assert.equal(fallbackRes.commission_amount, 4.2); // 1.2 + 3.0
  assert.equal(fallbackRes.commission_type, 'Percentage');
  assert.equal(fallbackRes.commission_percentage, 12);
  assert.ok(fallbackConn.insertedLedger.every((e) => e.rule_source === 'category_group'));

  // ── 5. User 'both' Mode + Always-On Business Commission + Remaining User % + Group Isolation ──
  // P1-P3 in Prod Group (user assigned Group 11 ONLY, NOT Cat Group 22!) + P4 ($20) ungrouped ->
  // Prod Group (10% of $30 = $3) + User % on P4 (5% of $20 = $1) + Business Config (Fixed $25 since $50 >= $10) = $29!
  const bothConn = createCommissionMockConn({
    order: { id: 5, business_id: '100', order_status: 'Completed', grand_total: 50, user_id: 8, commission_calculated_at: null },
    user: { id: 8, username: 'bob', sales_commission_percentage: 5, commission_mode: 'both' },
    bizConfig: { is_commission_enabled: 1, commission_type: 'Fixed', minimum_order_amount: 10, fixed_commission_amount: 25, status: 'Active' },
    userGroupIds: [11], // Cat group 22 intentionally NOT assigned to Bob
    productGroups: [
      { product_id: 101, group_id: 11, group_name: 'Prod Group 1-3', commission_type: 'Percentage', minimum_units: 3, minimum_order_amount: 20, commission_value: 10 },
      { product_id: 102, group_id: 11, group_name: 'Prod Group 1-3', commission_type: 'Percentage', minimum_units: 3, minimum_order_amount: 20, commission_value: 10 },
      { product_id: 103, group_id: 11, group_name: 'Prod Group 1-3', commission_type: 'Percentage', minimum_units: 3, minimum_order_amount: 20, commission_value: 10 },
    ],
    categoryGroups: [
      { category_id: 10, group_id: 22, group_name: 'Cat A 12%', commission_type: 'Percentage', minimum_units: 1, minimum_order_amount: 10, commission_value: 12 },
    ],
    items: [
      { order_item_id: 3001, product_id: 101, product_name: 'Product 1', quantity: 1, price: 10, total: 10, category_id: 10, category_name: 'Category A' },
      { order_item_id: 3002, product_id: 102, product_name: 'Product 2', quantity: 1, price: 10, total: 10, category_id: 10, category_name: 'Category A' },
      { order_item_id: 3003, product_id: 103, product_name: 'Product 3', quantity: 1, price: 10, total: 10, category_id: 10, category_name: 'Category A' },
      { order_item_id: 3004, product_id: 104, product_name: 'Product 4', quantity: 1, price: 20, total: 20, category_id: 10, category_name: 'Category A' },
    ],
  });
  const bothRes = await commissionService.calculateAndPersistOrderCommission(bothConn, {
    orderId: 5,
    businessId: '100',
  });
  assert.equal(bothRes.commission_amount, 29);
  assert.equal(bothRes.commission_type, 'Mixed');
  assert.deepEqual(
    bothConn.insertedLedger.map((r) => [r.rule_source, r.commission_amount]),
    [
      ['product_group', 1],
      ['product_group', 1],
      ['product_group', 1],
      ['staff_user', 1],
      ['business_config', 25],
    ]
  );

  // ── 6. Controller validation: upsertConfig OFF/ON, settingsController & userController ──
  const settingsController = require(path.join(backendRoot, 'controllers', 'settingsController'));
  const origDbExecute = db.execute;
  const dbWrites = [];
  let mockEnabledState = 0;
  db.execute = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM locations')) {
      return [[{ id: 1, business_id: '100', name: 'Main Location', status: 'Active', is_default: 1 }]];
    }
    if (s.includes('FROM sales_commission_configs')) {
      return [[{
        is_commission_enabled: mockEnabledState,
        commission_type: 'Fixed',
        minimum_order_amount: 100,
        fixed_commission_amount: 15,
        commission_percentage: 0,
        status: 'Active',
      }]];
    }
    if (s.startsWith('INSERT INTO sales_commission_configs')) {
      const enabledInSql = s.includes('VALUES (?, ?, 0,') ? 0 : params[2];
      mockEnabledState = enabledInSql;
      dbWrites.push({ sql: s, params, enabledInSql });
      return [{ affectedRows: 1 }];
    }
    return [[]];
  };

  try {
    const rOff = mockRes();
    await salesCommissionController.upsertConfig(
      { businessId: '100', body: { is_commission_enabled: false } },
      rOff
    );
    assert.equal(rOff.statusCode, 200);
    assert.equal(rOff.data.config.is_commission_enabled, false);
    assert.equal(dbWrites[0].enabledInSql, 0);

    const rOn = mockRes();
    await salesCommissionController.upsertConfig(
      {
        businessId: '100',
        body: {
          is_commission_enabled: true,
          commission_type: 'Percentage',
          minimum_order_amount: 50,
          commission_percentage: 8,
          status: 'Active',
        },
      },
      rOn
    );
    assert.equal(rOn.statusCode, 200);
    assert.equal(dbWrites[1].enabledInSql, 1);

    const rSync = mockRes();
    await settingsController.syncSettings({ businessId: '100' }, rSync);
    assert.equal(rSync.statusCode, 200);
    assert.equal(rSync.data.sales_commission_enabled, true);

    const rSettings = mockRes();
    await settingsController.getSettings({ businessId: '100' }, rSettings);
    assert.equal(rSettings.statusCode, 200);
    assert.equal(rSettings.data.sales_commission_enabled, true);

    // Verify invalid commission_mode rejected cleanly
    const rBadMode = mockRes();
    await userController.addUser(
      {
        user: { business_id: '100', id: 1 },
        body: {
          username: 'badmode',
          email: 'badmode@test.com',
          password: 'Password123',
          commission_mode: 'invalid_mode',
        },
      },
      rBadMode
    );
    assert.equal(rBadMode.statusCode, 400);

    // Verify module gating blocks enabling Business Sales Commission and reports false
    let deactivatedCalled = false;
    db.execute = async (sql) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM locations')) {
        return [[{ id: 1, business_id: '100', name: 'Main Location', status: 'Active', is_default: 1, module_sales_commission: 0 }]];
      }
      if (s.includes('FROM businesses')) return [[{ module_sales_commission: 0 }]];
      if (s.includes('FROM sales_commission_configs')) {
        return [[{ is_commission_enabled: 1, commission_type: 'Fixed', minimum_order_amount: 0, fixed_commission_amount: 10, commission_percentage: 0, status: 'Active' }]];
      }
      if (s.startsWith('UPDATE sales_commission_configs SET is_commission_enabled = 0')) {
        deactivatedCalled = true;
        return [{ affectedRows: 1 }];
      }
      return [[]];
    };
    const blockedEnabled = await commissionService.isCommissionEnabledInDb(db, '100');
    assert.equal(blockedEnabled, false);

    const rBlockedUpsert = mockRes();
    await salesCommissionController.upsertConfig(
      { businessId: '100', body: { is_commission_enabled: true, commission_type: 'Fixed', fixed_commission_amount: 10 } },
      rBlockedUpsert
    );
    assert.equal(rBlockedUpsert.statusCode, 403);
    assert.equal(deactivatedCalled, true);

    deactivatedCalled = false;
    const rSyncDisabled = mockRes();
    await salesCommissionController.getConfig({ businessId: '100' }, rSyncDisabled);
    assert.equal(rSyncDisabled.statusCode, 200);
    assert.equal(rSyncDisabled.data.config.module_enabled, false);
    assert.equal(rSyncDisabled.data.config.is_commission_enabled, false);
    assert.equal(deactivatedCalled, true);
  } finally {
    db.execute = origDbExecute;
  }

  console.log('✅ All Sales Commission v2 unit tests passed!');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Sales Commission v2 unit tests failed:', err);
    process.exit(1);
  });
