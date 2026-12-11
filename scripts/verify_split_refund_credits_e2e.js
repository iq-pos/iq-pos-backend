const assert = require('assert');
const http = require('http');
const path = require('path');
const jwt = require('jsonwebtoken');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const { ensureRefundSchema, ensureCustomerPointsSchema } = require('../config/ensureSchema');
const { getTodaysReport } = require('../controllers/reportController');
const { getShiftSummary } = require('../controllers/cashFloatController');
const { createOrder, getRefundableOrder, processRefund, getOrderById } = require('../controllers/orderController');
const { getBusinessPointsConfig, saveBusinessPointsConfig } = require('../utils/pointsHelper');

const TEST_BIZ = 'R98';
const express = require('express');
const bodyParser = require('express').json;

function makeAuthHeader() {
  const secret = process.env.JWT_SECRET || 'iq_pos_secret_key';
  const token = jwt.sign(
    { id: 9801, username: 'refund_e2e', role: 'Admin', business_id: TEST_BIZ },
    secret,
    { expiresIn: '1h' }
  );
  return {
    Authorization: `Bearer ${token}`,
    'x-business-id': TEST_BIZ,
  };
}

function callHandler(handler, { params = {}, query = {}, body = {}, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = {
      user: { id: 9801, username: 'refund_e2e', role: 'Admin', business_id: TEST_BIZ },
      businessId: TEST_BIZ,
      headers: { 'x-business-id': TEST_BIZ, ...headers },
      params,
      query,
      body,
    };
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        resolve({ status: this.statusCode, body: payload });
        return this;
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

async function cleanupTestBusiness() {
  try {
    const [ords] = await db.query('SELECT id FROM orders WHERE business_id = ?', [TEST_BIZ]);
    const ids = ords.map((o) => o.id);
    if (ids.length > 0) {
      const ph = ids.map(() => '?').join(',');
      await db.query(`DELETE FROM order_refund_payments WHERE order_id IN (${ph})`, ids).catch(() => {});
      await db.query(`DELETE FROM order_refunds WHERE order_id IN (${ph})`, ids).catch(() => {});
      await db.query(`DELETE FROM order_payments WHERE order_id IN (${ph})`, ids).catch(() => {});
      await db.query(`DELETE FROM order_items WHERE order_id IN (${ph})`, ids).catch(() => {});
      await db.query(`DELETE FROM stock_movements WHERE order_id IN (${ph})`, ids).catch(() => {});
      await db.query(`DELETE FROM kitchen_tickets WHERE order_id IN (${ph})`, ids).catch(() => {});
      await db.query(`DELETE FROM orders WHERE id IN (${ph})`, ids).catch(() => {});
    }
    await db.query('DELETE FROM order_refund_payments WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
    await db.query('DELETE FROM cash_float_transactions WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
    await db.query('DELETE FROM cash_shifts WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
    await db.query('DELETE FROM customers WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
    await db.query('DELETE FROM terminals WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
    await db.query('DELETE FROM payment_methods WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
    await db.query('DELETE FROM settings WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
    await db.query('DELETE FROM businesses WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  } catch (e) {
    console.warn('Cleanup warning:', e.message);
  }
}

async function main() {
  console.log('--- Verifying Split & Loyalty Refund E2E ---');
  await cleanupTestBusiness();

  await db.query(
    `INSERT INTO businesses (business_id, company_name, status) VALUES (?, 'Refund E2E Bistro', 'Active')`,
    [TEST_BIZ]
  );
  await db.query(
    `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status)
     VALUES (?, 'Main Counter', 'R98-M', 'Primary', 'Active')`,
    [TEST_BIZ]
  );
  const [[term]] = await db.query('SELECT id FROM terminals WHERE business_id = ? LIMIT 1', [TEST_BIZ]);
  await db.query(
    `INSERT INTO settings (business_id, setting_key, setting_value) VALUES (?, 'round_off_enabled', 'false')`,
    [TEST_BIZ]
  );
  await ensureCustomerPointsSchema();
  await ensureRefundSchema();
  await saveBusinessPointsConfig(db, TEST_BIZ, {
    points_value: 0,
    points_min_order_amount: 10,
    points_redeem_amount: 10, // 100 pts = Rs 10 (10 pts = Rs 1)
  });

  // Open Cash Shift
  const shiftNum = `SHIFT-R98-${Date.now()}`;
  const [shiftRes] = await db.query(
    `INSERT INTO cash_shifts
      (shift_number, business_id, terminal_id, terminal_name, terminal_type,
       opened_by_user_id, opened_by_username, status, opening_float)
     VALUES (?, ?, ?, 'Main Counter', 'Primary', 9801, 'refund_e2e', 'Open', 500.00)`,
    [shiftNum, TEST_BIZ, term.id]
  );
  const shiftId = shiftRes.insertId;
  await db.query(
    `INSERT INTO cash_float_transactions
      (shift_id, business_id, terminal_id, transaction_type, amount, reason, user_id, username)
     VALUES (?, ?, ?, 'Opening Float', 500.00, 'E2E opening float', 9801, 'refund_e2e')`,
    [shiftId, TEST_BIZ, term.id]
  );

  // Seed Customer
  const [custRes] = await db.query(
    `INSERT INTO customers (name, phone, credits, points, status, business_id)
     VALUES ('Ananya Refund', '9898989801', 500.00, 1000, 'Active', ?)`,
    [TEST_BIZ]
  );
  const custId = custRes.insertId;

  async function getCust() {
    const [[c]] = await db.query('SELECT credits, points FROM customers WHERE id = ?', [custId]);
    return { credits: parseFloat(c.credits), points: parseInt(c.points, 10) };
  }

  try {
    // 1. Verify Indexes on order_refund_payments
    const [orpIdx] = await db.query('SHOW INDEX FROM order_refund_payments');
    const idxNames = orpIdx.map((i) => i.Key_name);
    assert(idxNames.includes('idx_orp_biz_id'), 'Must have business_id+id composite index');
    assert(idxNames.includes('idx_orp_biz_status_created'), 'Must have covering date-range index');
    assert(idxNames.includes('idx_orp_biz_shift_status'), 'Must have shift index');
    console.log('✓ 1. Schema & composite indexes verified');

    // Helper to create completed order
    async function placeOrder({ price, qty = 1, paymentMethod, splitPayments = null, pointsUsed = null }) {
      const res = await callHandler(createOrder, {
        body: {
          business_id: TEST_BIZ,
          terminal_id: term.id,
          order_type: 'QuickSale',
          order_status: 'Completed',
          customer_id: custId,
          tax_percentage: 0,
          payment_method: paymentMethod,
          split_payments: splitPayments,
          points_used: pointsUsed,
          items: [{ product_name: 'Refund Test Dish', price, quantity: qty }],
        },
      });
      assert.strictEqual(res.status, 201, `Order creation failed: ${JSON.stringify(res.body)}`);
      return res.body;
    }

    // 2. Scenario A: Credits Only Order (Rs 100), reject Cash refund, restore Credits only
    const ordCredits = await placeOrder({ price: 50, qty: 2, paymentMethod: 'Credits' });
    let c = await getCust();
    assert.strictEqual(c.credits, 400);
    assert.strictEqual(c.points, 1000);

    const refableCred = await callHandler(getRefundableOrder, { params: { id: ordCredits.order_id } });
    assert.strictEqual(refableCred.body.order.refund_mode, 'credits_only');

    // Reject explicit Cash override on Credits-only order
    const badCredRef = await callHandler(processRefund, {
      params: { id: ordCredits.order_id },
      body: {
        refund_type: 'Partial',
        refund_reason: 'Wrong Item Served',
        refund_payment_method: 'Cash',
        terminal_id: term.id,
        items: [{ order_item_id: refableCred.body.order.items[0].id, refund_quantity: 1 }],
      },
    });
    assert.strictEqual(badCredRef.status, 400, 'Must reject Cash refund on Credits-only order');

    // Valid Partial Credits refund (Rs 50)
    const okCredRef = await callHandler(processRefund, {
      params: { id: ordCredits.order_id },
      body: {
        refund_type: 'Partial',
        refund_reason: 'Wrong Item Served',
        refund_payment_method: 'Credits',
        terminal_id: term.id,
        items: [{ order_item_id: refableCred.body.order.items[0].id, refund_quantity: 1 }],
      },
    });
    assert.strictEqual(okCredRef.status, 201);
    assert.strictEqual(okCredRef.body.refund.refund_payment_method, 'Credits');
    assert.strictEqual(okCredRef.body.refund.credits_restored, 50);
    c = await getCust();
    assert.strictEqual(c.credits, 450, 'Credits balance must increase by 50');
    assert.strictEqual(c.points, 1000, 'Points must stay untouched');
    console.log('✓ 2. Credits-only refund restriction & restoration verified');

    // 3. Scenario B: Split Payment Credits Rs 20 + Cash Rs 40 = Rs 60
    // Refund 3 units of Rs 10 = Rs 30 -> Credits Refund Rs 10 + Cash Refund Rs 20
    // Then 3 separate partial refunds of Rs 10 each -> exact total 20 Credits + 40 Cash
    const ordSplitCash = await placeOrder({
      price: 10,
      qty: 6,
      paymentMethod: 'Split',
      splitPayments: [
        { payment_method: 'Credits', amount: 20 },
        { payment_method: 'Cash', amount: 40 },
      ],
    });
    c = await getCust();
    assert.strictEqual(c.credits, 430); // 450 - 20

    const refableSC = await callHandler(getRefundableOrder, { params: { id: ordSplitCash.order_id } });
    assert.strictEqual(refableSC.body.order.refund_mode, 'forced_split');
    const scItemId = refableSC.body.order.items[0].id;

    // First refund: Rs 30 (3 qty) -> Credits 10 + Cash 20
    const scRef1 = await callHandler(processRefund, {
      params: { id: ordSplitCash.order_id },
      body: {
        refund_type: 'Partial',
        refund_reason: 'Customer Dissatisfaction / Food Quality Issue',
        refund_payment_method: 'Split',
        terminal_id: term.id,
        items: [{ order_item_id: scItemId, refund_quantity: 3 }],
      },
    });
    assert.strictEqual(scRef1.status, 201);
    assert.strictEqual(scRef1.body.refund.refund_payment_method, 'Split');
    assert.strictEqual(scRef1.body.refund.credits_restored, 10);
    const sc1Cash = scRef1.body.refund.refund_destinations.find((d) => d.refund_method === 'Cash');
    assert.strictEqual(sc1Cash.amount, 20);
    c = await getCust();
    assert.strictEqual(c.credits, 440); // 430 + 10

    // Multiple subsequent partial refunds: Rs 10 + Rs 10 + Rs 10 -> exact 20 Credits + 40 Cash cumulatively
    for (const q of [1, 1, 1]) {
      const r = await callHandler(processRefund, {
        params: { id: ordSplitCash.order_id },
        body: {
          refund_type: 'Partial',
          refund_reason: 'Damaged / Spoiled Item',
          refund_payment_method: 'Split',
          terminal_id: term.id,
          items: [{ order_item_id: scItemId, refund_quantity: q }],
        },
      });
      assert.strictEqual(r.status, 201);
    }
    c = await getCust();
    assert.strictEqual(c.credits, 450, 'Full cumulative refunds must restore exact original Rs 20 Credits');

    const [scOrpRows] = await db.query(
      `SELECT refund_method, SUM(amount) AS total_amt
         FROM order_refund_payments
        WHERE order_id = ?
        GROUP BY refund_method`,
      [ordSplitCash.order_id]
    );
    const scSumMap = Object.fromEntries(scOrpRows.map((r) => [r.refund_method, parseFloat(r.total_amt)]));
    assert.strictEqual(scSumMap.Credits, 20, 'Total Credits refunded must equal 20.00');
    assert.strictEqual(scSumMap.Cash, 40, 'Total Cash refunded must equal 40.00');
    console.log('✓ 3. Credits+Cash proportional & multi-partial cumulative refund verified');

    // 4. Scenario C: Credits + PhonePe (Rs 9 Credits + Rs 10 PhonePe = Rs 19 full refund)
    const [existingPP] = await db.query("SELECT id FROM payment_methods WHERE LOWER(TRIM(name)) = 'phonepe' LIMIT 1");
    let tempPhonePeId = null;
    if (existingPP.length === 0) {
      const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
      const defLoc = await getDefaultLocationForBusiness(TEST_BIZ, db);
      const [insPP] = await db.query(
        "INSERT INTO payment_methods (name, code, is_permanent, business_id) VALUES ('PhonePe', 'phonepe', 0, ?)",
        [TEST_BIZ]
      );
      tempPhonePeId = insPP.insertId;
      await db.query(
        "INSERT INTO payment_method_locations (business_id, payment_method_id, location_id, is_enabled, display_order, available_in) VALUES (?, ?, ?, 1, 9, 'POS')",
        [TEST_BIZ, tempPhonePeId, defLoc.id]
      );
    }
    try {
      const ordPhonePe = await placeOrder({
        price: 19,
        qty: 1,
        paymentMethod: 'Split',
        splitPayments: [
          { payment_method: 'Credits', amount: 9 },
          { payment_method: 'PhonePe', amount: 10 },
        ],
      });
      const refablePP = await callHandler(getRefundableOrder, { params: { id: ordPhonePe.order_id } });
      const ppRef = await callHandler(processRefund, {
        params: { id: ordPhonePe.order_id },
        body: {
          refund_type: 'Full',
          refund_reason: 'Order Cancelled Post-Payment',
          refund_payment_method: 'Split',
          terminal_id: term.id,
          items: [{ order_item_id: refablePP.body.order.items[0].id, refund_quantity: 1 }],
        },
      });
      assert.strictEqual(ppRef.status, 201);
      assert.strictEqual(ppRef.body.refund.credits_restored, 9);
      const ordDetailPP = await callHandler(getOrderById, { params: { id: ordPhonePe.order_id } });
      assert.deepStrictEqual(ordDetailPP.body.order.refund_destination_totals, [
        { refund_method: 'Credits', amount: 9 },
        { refund_method: 'PhonePe', amount: 10 },
      ]);
      c = await getCust();
      assert.strictEqual(c.credits, 450); // 450 - 9 + 9
      console.log('✓ 4. Credits+PhonePe split refund & receipt destinations verified');
    } finally {
      if (tempPhonePeId) {
        await db.query('DELETE FROM payment_methods WHERE id = ?', [tempPhonePeId]).catch(() => {});
      }
    }

    // 5. Scenario D: Points + Credits (200 pts = Rs 20 + Credits Rs 30 = Rs 50)
    // Partial refund Rs 25 -> 100% (Rs 25) to Credits, 0 Points restored!
    const ordPtsCred = await placeOrder({
      price: 25,
      qty: 2,
      paymentMethod: 'Split',
      splitPayments: [
        { payment_method: 'Points', amount: 20, points_used: 200 },
        { payment_method: 'Credits', amount: 30 },
      ],
    });
    c = await getCust();
    assert.strictEqual(c.credits, 420); // 450 - 30
    assert.strictEqual(c.points, 800);  // 1000 - 200

    const refablePC = await callHandler(getRefundableOrder, { params: { id: ordPtsCred.order_id } });
    assert.strictEqual(refablePC.body.order.refund_mode, 'credits_only');
    const pcRef = await callHandler(processRefund, {
      params: { id: ordPtsCred.order_id },
      body: {
        refund_type: 'Partial',
        refund_reason: 'Wrong Item Served',
        refund_payment_method: 'Credits',
        terminal_id: term.id,
        items: [{ order_item_id: refablePC.body.order.items[0].id, refund_quantity: 1 }],
      },
    });
    assert.strictEqual(pcRef.status, 201);
    assert.strictEqual(pcRef.body.refund.refund_payment_method, 'Credits');
    assert.strictEqual(pcRef.body.refund.credits_restored, 25);
    c = await getCust();
    assert.strictEqual(c.credits, 445, 'Full Rs 25 of Points+Credits refund must go to Credits');
    assert.strictEqual(c.points, 800, 'Points balance must NOT increase on refund');
    console.log('✓ 5. Points+Credits full refund to Credits only & zero Points restoration verified');

    // 6. Scenario E: Points + Cash (200 pts = Rs 20 + Cash Rs 40 = Rs 60)
    // Partial refund Rs 30 -> Credits Refund Rs 10 (from Points share), Cash Refund Rs 20
    const ordPtsCash = await placeOrder({
      price: 30,
      qty: 2,
      paymentMethod: 'Split',
      splitPayments: [
        { payment_method: 'Points', amount: 20, points_used: 200 },
        { payment_method: 'Cash', amount: 40 },
      ],
    });
    c = await getCust();
    assert.strictEqual(c.points, 600); // 800 - 200

    const refablePtsCash = await callHandler(getRefundableOrder, { params: { id: ordPtsCash.order_id } });
    assert.strictEqual(refablePtsCash.body.order.refund_mode, 'forced_split');
    const ptsCashRef = await callHandler(processRefund, {
      params: { id: ordPtsCash.order_id },
      body: {
        refund_type: 'Partial',
        refund_reason: 'Damaged / Spoiled Item',
        refund_payment_method: 'Split',
        terminal_id: term.id,
        items: [{ order_item_id: refablePtsCash.body.order.items[0].id, refund_quantity: 1 }],
      },
    });
    assert.strictEqual(ptsCashRef.status, 201);
    assert.strictEqual(ptsCashRef.body.refund.credits_restored, 10, 'Points share must restore to Credits');
    const pcCashDest = ptsCashRef.body.refund.refund_destinations.find((d) => d.refund_method === 'Cash');
    assert.strictEqual(pcCashDest.amount, 20, 'Cash share must refund via Cash');
    c = await getCust();
    assert.strictEqual(c.credits, 455); // 445 + 10
    assert.strictEqual(c.points, 600, 'Points must NEVER be restored');
    console.log('✓ 6. Points+Cash proportional refund (Points->Credits, Cash->Cash) verified');

    // 7. Scenario F: Shift Summary & Today's Report exact Cash vs Non-Cash segregation
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const todayRes = await callHandler(getTodaysReport, { query: { date: todayStr } });
    assert.strictEqual(todayRes.status, 200);
    // Cash refunds: 40 (from Credits+Cash) + 20 (from Points+Cash) = 60
    assert.strictEqual(todayRes.body.summary.cash_refunds, 60, 'Today report cash_refunds must be 60');
    // Non-cash refunds: 50 (Credits only) + 20 (Credits+Cash) + 9 (Credits) + 10 (PhonePe) + 25 (Pts+Cred) + 10 (Pts+Cash) = 124
    assert.strictEqual(todayRes.body.summary.non_cash_refunds, 124, 'Today report non_cash_refunds must be 124');
    // Cash sales: 40 + 40 = 80; opening_float = 500 -> expected_cash = 500 + 80 - 60 = 520
    assert.strictEqual(todayRes.body.summary.expected_cash, 520, 'Drawer expected_cash must only deduct Cash refund portion');

    const shiftRes2 = await callHandler(getShiftSummary, { params: { id: shiftId } });
    assert.strictEqual(shiftRes2.status, 200);
    assert.strictEqual(shiftRes2.body.summary.cash_refunds, 60);
    assert.strictEqual(shiftRes2.body.summary.expected_cash, 520);
    console.log('✓ 7. Shift summary & Today report Cash drawer expected_cash verified');

    console.log('\n✅ ALL SPLIT & LOYALTY REFUND E2E CHECKS PASSED');
  } finally {
    await cleanupTestBusiness();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ E2E Failed:', err);
    process.exit(1);
  });
