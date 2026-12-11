/**
 * End-to-end verification for Customer Points across database schema,
 * Settings/Sync APIs, Dine-In & Quick Sale earning rules, full & split Points
 * redemption, concurrency safety, receipts data, and reports/shifts.
 */
const assert = require('assert');
const express = require('express');
const http = require('http');
const db = require('../config/db');
const { ensurePaymentMethodsSchema, ensureCustomerPointsSchema } = require('../config/ensureSchema');
const { requireBusinessId } = require('../middleware/requireBusinessId');
const settingsRoutes = require('../routes/settingsRoutes');
const customerRoutes = require('../routes/customerRoutes');
const orderRoutes = require('../routes/orderRoutes');
const reportRoutes = require('../routes/reportRoutes');
const cashFloatRoutes = require('../routes/cashFloatRoutes');

const TEST_BIZ = '999';
const TEST_PHONE = '9999888777';

async function cleanupTestBusiness() {
  const conn = await db.getConnection();
  try {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    await conn.query(
      'DELETE oi FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.business_id = ?',
      [TEST_BIZ]
    );
    await conn.query('DELETE FROM order_payments WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM kitchen_tickets WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM orders WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM cash_float_transactions WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM cash_shifts WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM tables WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM floors WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM terminals WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM products WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM customers WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM payment_methods WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM settings WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM locations WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('DELETE FROM businesses WHERE business_id = ?', [TEST_BIZ]);
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  } finally {
    conn.release();
  }
}

async function seedFixtures() {
  await cleanupTestBusiness();

  await db.execute(
    `INSERT INTO businesses (business_id, company_name, owner_name, status)
     VALUES (?, 'Points Test Bistro', 'QA Owner', 'Active')`,
    [TEST_BIZ]
  );

  const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
  const defLoc = await getDefaultLocationForBusiness(TEST_BIZ, db);

  // Explicit deterministic tax=0 and round_off_enabled=false so order totals match test amounts exactly
  const initialSettings = [
    ['tax_percentage', '0.00', 100, '10.00', '1.00'],
    ['round_off_enabled', 'false', 100, '10.00', '1.00'],
    ['points_value', '100', 100, '10.00', '1.00'],
    ['points_min_order_amount', '10.00', 100, '10.00', '1.00'],
    ['points_redeem_amount', '1.00', 100, '10.00', '1.00'],
  ];
  for (const [k, v, pv, minO, redA] of initialSettings) {
    await db.execute(
      `INSERT INTO settings (setting_key, setting_value, business_id, location_id, points_value, points_min_order_amount, points_redeem_amount)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         setting_value = VALUES(setting_value),
         points_value = VALUES(points_value),
         points_min_order_amount = VALUES(points_min_order_amount),
         points_redeem_amount = VALUES(points_redeem_amount)`,
      [k, v, TEST_BIZ, defLoc.id, pv, minO, redA]
    );
  }

  const [termRes] = await db.execute(
    `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status)
     VALUES (?, 'Main POS', 'PTS-T1', 'Primary', 'Active')`,
    [TEST_BIZ]
  );
  const terminalId = termRes.insertId;

  const [shiftRes] = await db.execute(
    `INSERT INTO cash_shifts (shift_number, business_id, terminal_id, terminal_name, terminal_type, opened_by_user_id, opened_by_username, status, opened_at, opening_float)
     VALUES ('PTS-SH-1', ?, ?, 'Main POS', 'Primary', 1, 'qa_tester', 'Open', NOW(), 500.00)`,
    [TEST_BIZ, terminalId]
  );
  const shiftId = shiftRes.insertId;

  const [floorRes] = await db.execute(
    `INSERT INTO floors (business_id, name) VALUES (?, 'Main Floor')`,
    [TEST_BIZ]
  );
  const floorId = floorRes.insertId;

  const [tableRes] = await db.execute(
    `INSERT INTO tables (business_id, floor_id, table_name, status)
     VALUES (?, ?, 'T-PTS-1', 'Available')`,
    [TEST_BIZ, floorId]
  );
  const tableId = tableRes.insertId;

  const prodIds = {};
  for (const [label, price] of [
    ['p2', 2],
    ['p5', 5],
    ['p9', 9],
    ['p10', 10],
    ['p20', 20],
    ['p100', 100],
  ]) {
    const [pr] = await db.execute(
      `INSERT INTO products (business_id, name)
       VALUES (?, ?)`,
      [TEST_BIZ, `Item ${label}`]
    );
    await db.execute(
      `INSERT INTO product_locations (business_id, product_id, location_id, price, status, track_stock, stock, stock_status)
       VALUES (?, ?, ?, ?, 'Active', 0, 100, 'InStock')`,
      [TEST_BIZ, pr.insertId, defLoc.id, price]
    );
    prodIds[label] = { id: pr.insertId, name: `Item ${label}`, price };
  }

  const [custRes] = await db.execute(
    `INSERT INTO customers (business_id, name, phone, credits, points, status)
     VALUES (?, 'Points QA Customer', ?, 200.00, 0, 'Active')`,
    [TEST_BIZ, TEST_PHONE]
  );

  return {
    terminalId,
    shiftId,
    floorId,
    tableId,
    customerId: custRes.insertId,
    prodIds,
  };
}

function createTestServer() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.businessId = req.headers['x-business-id'] || req.query.business_id || TEST_BIZ;
    req.user = {
      id: 1,
      username: 'qa_tester',
      role: 'admin',
      business_id: TEST_BIZ,
    };
    next();
  });
  app.use('/api/settings', requireBusinessId, settingsRoutes);
  app.use('/api/customer', requireBusinessId, customerRoutes);
  app.use('/api/orders', requireBusinessId, orderRoutes);
  app.use('/api/reports', requireBusinessId, reportRoutes);
  app.use('/api/cash-float', requireBusinessId, cashFloatRoutes);
  return http.createServer(app);
}

async function api(baseUrl, method, path, body = null) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Business-Id': TEST_BIZ,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  return { status: res.status, body: json };
}

async function getCustomerBalances(customerId) {
  const [rows] = await db.execute(
    'SELECT credits, points FROM customers WHERE id = ?',
    [customerId]
  );
  return {
    credits: parseFloat(rows[0].credits),
    points: parseInt(rows[0].points, 10),
  };
}

async function run() {
  console.log('--- Verifying Customer Points E2E Integration ---');
  await ensurePaymentMethodsSchema();
  await ensureCustomerPointsSchema();

  // 1. Verify exact schema columns on settings & customers
  const [sCols] = await db.query("SHOW COLUMNS FROM settings WHERE Field LIKE 'points_%'");
  const sFieldNames = sCols.map((c) => c.Field).sort();
  assert.deepStrictEqual(
    sFieldNames,
    ['points_min_order_amount', 'points_redeem_amount', 'points_value'],
    `Expected exact 3 points columns on settings, got: ${JSON.stringify(sFieldNames)}`
  );
  const [cCols] = await db.query("SHOW COLUMNS FROM customers WHERE Field LIKE '%point%'");
  assert.deepStrictEqual(
    cCols.map((c) => c.Field),
    ['points'],
    `Expected exact 1 points column on customers, got: ${JSON.stringify(cCols)}`
  );
  console.log('✓ 1. Schema verified: 3 Settings columns + 1 Customer column');

  const fix = await seedFixtures();
  const server = createTestServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 2. Settings API validation + column persistence + Sync Settings
    const getSet1 = await api(baseUrl, 'GET', '/api/settings');
    assert.strictEqual(getSet1.status, 200);
    assert.strictEqual(getSet1.body.points_value, 100);
    assert.strictEqual(getSet1.body.points_min_order_amount, 10);
    assert.strictEqual(getSet1.body.points_redeem_amount, 1);

    const badRedeem = await api(baseUrl, 'POST', '/api/settings', {
      settings: { points_value: 100, points_min_order_amount: 10, points_redeem_amount: 0 },
    });
    assert.strictEqual(badRedeem.status, 400);

    const badPts = await api(baseUrl, 'POST', '/api/settings', {
      settings: { points_value: -5, points_min_order_amount: 10, points_redeem_amount: 1 },
    });
    assert.strictEqual(badPts.status, 400);

    const badMin = await api(baseUrl, 'POST', '/api/settings', {
      settings: { points_value: 100, points_min_order_amount: -1, points_redeem_amount: 1 },
    });
    assert.strictEqual(badMin.status, 400);

    const updSet = await api(baseUrl, 'POST', '/api/settings', {
      settings: { points_value: 150, points_min_order_amount: 15, points_redeem_amount: 1.25 },
    });
    assert.strictEqual(updSet.status, 200);

    const [colRows] = await db.execute(
      'SELECT DISTINCT points_value, points_min_order_amount, points_redeem_amount FROM settings WHERE business_id = ?',
      [TEST_BIZ]
    );
    assert.strictEqual(colRows.length, 1);
    assert.strictEqual(Number(colRows[0].points_value), 150);
    assert.strictEqual(parseFloat(colRows[0].points_min_order_amount), 15);
    assert.strictEqual(parseFloat(colRows[0].points_redeem_amount), 1.25);

    const syncRes = await api(baseUrl, 'GET', '/api/settings/sync');
    assert.strictEqual(syncRes.status, 200);
    assert.strictEqual(syncRes.body.points_value, 150);
    assert.strictEqual(syncRes.body.points_min_order_amount, 15);
    assert.strictEqual(syncRes.body.points_redeem_amount, 1.25);
    assert.strictEqual(syncRes.body.settings.points_value, '150');

    // Restore defaults 100 / ₹10 / ₹1 for scenarios
    await api(baseUrl, 'POST', '/api/settings', {
      settings: { points_value: 100, points_min_order_amount: 10, points_redeem_amount: 1 },
    });
    console.log('✓ 2. Settings validation, column sync, and /api/settings/sync verified');

    const placeOrder = (prod, extra = {}) =>
      api(baseUrl, 'POST', '/api/orders', {
        business_id: TEST_BIZ,
        terminal_id: fix.terminalId,
        cash_shift_id: fix.shiftId,
        order_type: 'QuickSale',
        order_status: 'Completed',
        customer_id: fix.customerId,
        items: [
          {
            product_id: prod.id,
            product_name: prod.name,
            price: prod.price,
            quantity: 1,
            total: prod.price,
          },
        ],
        subtotal: prod.price,
        grand_total: prod.price,
        ...extra,
      });

    // 3. Earning Matrix
    const oBelow = await placeOrder(fix.prodIds.p9, { payment_method: 'Cash' });
    assert.strictEqual(oBelow.status, 201);
    assert.strictEqual(oBelow.body.points_earned, 0);
    assert.strictEqual((await getCustomerBalances(fix.customerId)).points, 0);

    const oMin = await placeOrder(fix.prodIds.p10, { payment_method: 'Cash' });
    assert.strictEqual(oMin.status, 201);
    assert.strictEqual(oMin.body.points_earned, 100);
    assert.strictEqual(oMin.body.customer_points, 100);

    const oCard = await placeOrder(fix.prodIds.p100, { payment_method: 'Card' });
    assert.strictEqual(oCard.status, 201);
    assert.strictEqual(oCard.body.points_earned, 100);
    assert.strictEqual(oCard.body.customer_points, 200);

    const oCredits = await placeOrder(fix.prodIds.p100, { payment_method: 'Credits' });
    assert.strictEqual(oCredits.status, 201);
    assert.strictEqual(oCredits.body.points_earned, 100);
    assert.strictEqual(oCredits.body.customer_points, 300);
    assert.strictEqual(oCredits.body.customer_credits, 100);

    const oCashCard = await placeOrder(fix.prodIds.p100, {
      payment_method: 'Split',
      split_payments: [
        { payment_method: 'Cash', amount: 50 },
        { payment_method: 'Card', amount: 50 },
      ],
    });
    assert.strictEqual(oCashCard.status, 201);
    assert.strictEqual(oCashCard.body.points_earned, 100);
    assert.strictEqual(oCashCard.body.customer_points, 400);

    const oCashCred = await placeOrder(fix.prodIds.p100, {
      payment_method: 'Split',
      split_payments: [
        { payment_method: 'Cash', amount: 50 },
        { payment_method: 'Credits', amount: 50 },
      ],
    });
    assert.strictEqual(oCashCred.status, 201);
    assert.strictEqual(oCashCred.body.points_earned, 100);
    assert.strictEqual(oCashCred.body.customer_points, 500);
    assert.strictEqual(oCashCred.body.customer_credits, 50);

    // Incomplete order earns 0
    const oPending = await placeOrder(fix.prodIds.p100, {
      order_status: 'Pending',
      payment_method: 'Cash',
    });
    assert.strictEqual(oPending.status, 201);
    assert.strictEqual(oPending.body.points_earned, 0);
    assert.strictEqual((await getCustomerBalances(fix.customerId)).points, 500);

    // Dine-In KitchenIn -> Completed + retry idempotency
    const oDineIn = await placeOrder(fix.prodIds.p100, {
      order_type: 'DineIn',
      order_status: 'KitchenIn',
      floor_id: fix.floorId,
      table_id: fix.tableId,
      table_name: 'T-PTS-1',
    });
    assert.strictEqual(oDineIn.status, 201);
    assert.strictEqual(oDineIn.body.points_earned, 0);

    const comp1 = await api(baseUrl, 'PUT', `/api/orders/${oDineIn.body.order_id}/status`, {
      order_status: 'Completed',
      payment_method: 'Cash',
    });
    assert.strictEqual(comp1.status, 200);
    assert.strictEqual(comp1.body.points_earned, 100);
    assert.strictEqual(comp1.body.customer_points, 600);

    const compRetry = await api(baseUrl, 'PUT', `/api/orders/${oDineIn.body.order_id}/status`, {
      order_status: 'Completed',
      payment_method: 'Cash',
    });
    assert.strictEqual(compRetry.status, 200);
    assert.strictEqual((await getCustomerBalances(fix.customerId)).points, 600);
    console.log('✓ 3. Earning eligibility, Dine-In completion, and idempotency verified');

    // 4. Redemption Scenarios A, B, C, D, Points+Credits + Zero Earning Rule
    // Scenario A: 200 pts -> pay ₹2 full Points -> 0 pts left, 0 earned
    await db.execute('UPDATE customers SET points = 200, credits = 100.00 WHERE id = ?', [fix.customerId]);
    const scA = await placeOrder(fix.prodIds.p2, { payment_method: 'Points' });
    assert.strictEqual(scA.status, 201);
    assert.strictEqual(scA.body.points_redeemed, 200);
    assert.strictEqual(scA.body.points_earned, 0);
    assert.strictEqual(scA.body.customer_points, 0);

    // Scenario B: Split Points (₹2, 200 pts) + Cash (₹8) on ₹10 order -> 0 pts left, 0 earned
    await db.execute('UPDATE customers SET points = 200 WHERE id = ?', [fix.customerId]);
    const scB = await placeOrder(fix.prodIds.p10, {
      payment_method: 'Split',
      split_payments: [
        { payment_method: 'Points', amount: 2 },
        { payment_method: 'Cash', amount: 8 },
      ],
    });
    assert.strictEqual(scB.status, 201);
    assert.strictEqual(scB.body.points_redeemed, 200);
    assert.strictEqual(scB.body.points_earned, 0);
    assert.strictEqual(scB.body.customer_points, 0);

    // Scenario C: Split Points (₹2, 200 pts) + Card (₹18) on ₹20 order -> 0 pts left, 0 earned
    await db.execute('UPDATE customers SET points = 200 WHERE id = ?', [fix.customerId]);
    const scC = await placeOrder(fix.prodIds.p20, {
      payment_method: 'Split',
      split_payments: [
        { payment_method: 'Points', amount: 2 },
        { payment_method: 'Card', amount: 18 },
      ],
    });
    assert.strictEqual(scC.status, 201);
    assert.strictEqual(scC.body.points_redeemed, 200);
    assert.strictEqual(scC.body.points_earned, 0);
    assert.strictEqual(scC.body.customer_points, 0);

    // Scenario D: Partial Points Redemption (2000 pts avail, 500 pts = ₹5 + ₹15 Cash on ₹20 order -> 1500 pts left, 0 earned)
    await db.execute('UPDATE customers SET points = 2000 WHERE id = ?', [fix.customerId]);
    const scD = await placeOrder(fix.prodIds.p20, {
      payment_method: 'Split',
      split_payments: [
        { payment_method: 'Points', amount: 5, points_used: 500 },
        { payment_method: 'Cash', amount: 15 },
      ],
    });
    assert.strictEqual(scD.status, 201);
    assert.strictEqual(scD.body.points_redeemed, 500);
    assert.strictEqual(scD.body.points_earned, 0);
    assert.strictEqual(scD.body.customer_points, 1500);

    // Split Points + Credits on ₹100 (5000 pts = ₹50 + Credits ₹50 -> 0 earned!)
    await db.execute('UPDATE customers SET points = 5000, credits = 100.00 WHERE id = ?', [fix.customerId]);
    const scPtsCred = await placeOrder(fix.prodIds.p100, {
      payment_method: 'Split',
      split_payments: [
        { payment_method: 'Points', amount: 50, points_used: 5000 },
        { payment_method: 'Credits', amount: 50 },
      ],
    });
    assert.strictEqual(scPtsCred.status, 201);
    assert.strictEqual(scPtsCred.body.points_redeemed, 5000);
    assert.strictEqual(scPtsCred.body.points_earned, 0);
    assert.strictEqual(scPtsCred.body.customer_points, 0);
    assert.strictEqual(scPtsCred.body.customer_credits, 50);

    // Dine-In Points redemption + retry safety (never deducts twice)
    await db.execute('UPDATE customers SET points = 2000 WHERE id = ?', [fix.customerId]);
    const dinePtsInit = await placeOrder(fix.prodIds.p20, {
      order_type: 'DineIn',
      order_status: 'KitchenIn',
      floor_id: fix.floorId,
      table_id: fix.tableId,
      table_name: 'T-PTS-1',
    });
    const dinePtsComp = await api(baseUrl, 'PUT', `/api/orders/${dinePtsInit.body.order_id}/status`, {
      order_status: 'Completed',
      payment_method: 'Split',
      split_payments: [
        { payment_method: 'Points', amount: 5, points_used: 500 },
        { payment_method: 'Cash', amount: 15 },
      ],
    });
    assert.strictEqual(dinePtsComp.status, 200);
    assert.strictEqual(dinePtsComp.body.points_redeemed, 500);
    assert.strictEqual(dinePtsComp.body.points_earned, 0);
    assert.strictEqual(dinePtsComp.body.customer_points, 1500);

    const dinePtsRetry = await api(baseUrl, 'PUT', `/api/orders/${dinePtsInit.body.order_id}/status`, {
      order_status: 'Completed',
    });
    assert.strictEqual(dinePtsRetry.status, 200);
    assert.strictEqual((await getCustomerBalances(fix.customerId)).points, 1500);
    console.log('✓ 4. Full, Split & Partial Points redemption + zero earning rule verified');

    // 5. Insufficient Points, Atomic Rollback & Concurrency Double-Spend Check
    await db.execute('UPDATE customers SET points = 100, credits = 10.00 WHERE id = ?', [fix.customerId]);
    const insFail = await placeOrder(fix.prodIds.p2, { payment_method: 'Points' });
    assert.strictEqual(insFail.status, 400);
    assert.deepStrictEqual(await getCustomerBalances(fix.customerId), { credits: 10, points: 100 });

    // Split fails Credits check -> Points MUST NOT deduct either
    const atomicFail = await placeOrder(fix.prodIds.p100, {
      payment_method: 'Split',
      split_payments: [
        { payment_method: 'Points', amount: 1, points_used: 100 },
        { payment_method: 'Credits', amount: 99 },
      ],
    });
    assert.strictEqual(atomicFail.status, 400);
    assert.deepStrictEqual(await getCustomerBalances(fix.customerId), { credits: 10, points: 100 });

    // Concurrent double-spend test: 200 pts for ₹2 order -> 1 wins, 1 loses, never negative
    await db.execute('UPDATE customers SET points = 200 WHERE id = ?', [fix.customerId]);
    const [r1, r2] = await Promise.all([
      placeOrder(fix.prodIds.p2, { payment_method: 'Points' }),
      placeOrder(fix.prodIds.p2, { payment_method: 'Points' }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepStrictEqual(statuses, [201, 400], `Expected one 201 and one 400 on race, got ${JSON.stringify(statuses)}`);
    assert.strictEqual((await getCustomerBalances(fix.customerId)).points, 0);
    console.log('✓ 5. Insufficient validation, atomic rollback, and concurrent race lock verified');

    // 6. Configurable redemption rate check (100 Points = ₹1.25 -> 100 pts pays ₹1.25 / or 160 pts = ₹2.00)
    await api(baseUrl, 'POST', '/api/settings', {
      settings: { points_value: 100, points_min_order_amount: 10, points_redeem_amount: 1.25 },
    });
    await db.execute('UPDATE customers SET points = 160 WHERE id = ?', [fix.customerId]);
    const customRateOrder = await placeOrder(fix.prodIds.p2, { payment_method: 'Points' });
    assert.strictEqual(customRateOrder.status, 201);
    assert.strictEqual(customRateOrder.body.points_redeemed, 160);
    assert.strictEqual((await getCustomerBalances(fix.customerId)).points, 0);

    // 7. Customer lookup, Order Receipts, Reports & Shift metrics
    const lookupRes = await api(baseUrl, 'GET', `/api/customer/lookup?phone=${TEST_PHONE}`);
    assert.strictEqual(lookupRes.status, 200);
    assert.strictEqual(lookupRes.body.customer.points, 0);

    const scDOrderRes = await api(baseUrl, 'GET', `/api/orders/${scD.body.order_id}`);
    assert.strictEqual(scDOrderRes.status, 200);
    assert.strictEqual(scDOrderRes.body.order.points_redeemed, 500);
    assert.strictEqual(scDOrderRes.body.order.points_earned, 0);

    const todayStr = new Date().toISOString().slice(0, 10);
    const todayRep = await api(baseUrl, 'GET', `/api/reports/today?date=${todayStr}`);
    assert.strictEqual(todayRep.status, 200);
    assert(todayRep.body.summary.points > 0, 'Today report must include Points sales');
    assert(todayRep.body.summary.credits > 0, 'Today report must include Credits sales');
    const pbMethods = todayRep.body.summary.payment_breakdown.map((p) => p.payment_method);
    assert(pbMethods.includes('Points'), 'Payment breakdown must include Points');
    assert(pbMethods.includes('Credits'), 'Payment breakdown must include Credits');

    const hourlyRep = await api(baseUrl, 'GET', `/api/reports/hourly?date=${todayStr}`);
    assert.strictEqual(hourlyRep.status, 200);
    assert(hourlyRep.body.summary.points > 0, 'Hourly report summary must include points');
    assert(hourlyRep.body.summary.credits > 0, 'Hourly report summary must include credits');

    const shiftSum = await api(baseUrl, 'GET', `/api/cash-float/summary/${fix.shiftId}`);
    assert.strictEqual(shiftSum.status, 200);
    assert(shiftSum.body.summary.points > 0, 'Shift summary must include points');
    assert(shiftSum.body.summary.credits > 0, 'Shift summary must include credits');
    console.log('✓ 6. Customer lookup, historical order points, Today/Hourly/Shift reports verified');

    console.log('\n✅ ALL CUSTOMER POINTS E2E CHECKS PASSED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await cleanupTestBusiness();
    await db.end();
  }
}

run().catch((err) => {
  console.error('\n❌ E2E Verification Failed:', err);
  process.exit(1);
});
