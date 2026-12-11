const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const { ensureCouponSchema, ensureRefundSchema } = require('../config/ensureSchema');
const { computeOrderRefundSnapshot } = require('../utils/refundCalculator');
const {
  createOrder,
  getOrderById,
  getRefundableOrder,
  processRefund,
  getOrderRefunds,
} = require('../controllers/orderController');
const { createCoupon } = require('../controllers/couponController');
const { getSummary } = require('../controllers/dashboardController');
const { getAnalyticsData } = require('../controllers/analyticsController');
const { fetchReportData } = require('../services/reportWorker');

const TEST_BIZ = 'T95';

function mockReqRes(options = {}) {
  const req = {
    user: {
      id: 995001,
      business_id: TEST_BIZ,
      username: 'proportional_tester',
      role: 'Admin',
      ...options.user,
    },
    _paymentChannel: options._paymentChannel || 'pos',
    query: options.query || {},
    params: options.params || {},
    body: options.body || {},
    headers: options.headers || {},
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

function formatDateLocal(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function cleanupTestTenant() {
  const [orderRows] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [TEST_BIZ]);
  const orderIds = orderRows.map((r) => r.id);
  if (orderIds.length > 0) {
    const placeholders = orderIds.map(() => '?').join(',');
    await db.execute(`DELETE FROM sales_coupon_details WHERE sale_id IN (${placeholders})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_refunds WHERE order_id IN (${placeholders})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM kitchen_print_batches WHERE order_id IN (${placeholders})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_kitchen_items WHERE order_id IN (${placeholders})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM kitchen_tickets WHERE order_id IN (${placeholders})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_items WHERE order_id IN (${placeholders})`, orderIds);
  }
  await db.execute('DELETE FROM sales_coupon_details WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM order_refunds WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM orders WHERE business_id = ?', [TEST_BIZ]);
  await db.execute('DELETE FROM coupons WHERE business_id = ?', [TEST_BIZ]);
  await db.execute('DELETE FROM cash_float_transactions WHERE business_id = ?', [TEST_BIZ]);
  await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [TEST_BIZ]);
  await db.execute('DELETE FROM terminals WHERE business_id = ?', [TEST_BIZ]);
  await db.execute('DELETE FROM payment_method_locations WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM payment_methods WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM settings WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM locations WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM businesses WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
}

function makeBase755514Order(overrides = {}) {
  return {
    subtotal: 160.0,
    discount_amount: 130.0,
    coupon_discount_amount: 25.0,
    coupon_deduction_mode: 'after_gst',
    tax_percentage: 10.0,
    tax_amount: 3.0,
    grand_total: 8.0,
    refunded_subtotal: 0.0,
    refunded_discount_amount: 0.0,
    refunded_coupon_amount: 0.0,
    refunded_tax_amount: 0.0,
    total_refunded_amount: 0.0,
    refund_status: 'No Refund',
    ...overrides,
  };
}

function runPureCalculatorTests() {
  console.log('1️⃣  Running pure refundCalculator unit tests (755514 & TC01–TC09 + Before-GST)...');

  // Exact 755514 / TC01: Refund 1 Chicken Biriyani (Rs 20.00) out of Rs 160.00
  {
    const order = makeBase755514Order();
    const snap = computeOrderRefundSnapshot(order, { currentRefundSubtotal: 20.0 });
    assert.deepStrictEqual(snap.original, {
      subtotal: 160.0,
      discount_amount: 130.0,
      coupon_amount: 25.0,
      taxable_subtotal: 30.0,
      tax_amount: 3.0,
      total_incl_gst: 33.0,
      final_total: 8.0,
    });
    assert.deepStrictEqual(snap.current_reduction, {
      subtotal: 20.0,
      discount_amount: 16.25,
      coupon_amount: 3.13,
      taxable_subtotal: 3.75,
      tax_amount: 0.37,
      total_incl_gst: 4.12,
      final_total: 0.99,
    });
    assert.deepStrictEqual(snap.new_remaining, {
      subtotal: 140.0,
      discount_amount: 113.75,
      coupon_amount: 21.87,
      taxable_subtotal: 26.25,
      tax_amount: 2.63,
      total_incl_gst: 28.88,
      final_total: 7.01,
    });
  }

  // TC02: Refund multiple quantities of the same product (2 Chicken Biriyani = Rs 40.00)
  {
    const order = makeBase755514Order();
    const snap = computeOrderRefundSnapshot(order, { currentRefundSubtotal: 40.0 });
    // 40/160 = 0.25 -> disc red 32.50, rem 97.50; coupon red 6.25, rem 18.75; taxable rem 22.50; tax rem 2.25; incl 24.75; final rem 6.00
    assert.deepStrictEqual(snap.current_reduction, {
      subtotal: 40.0,
      discount_amount: 32.5,
      coupon_amount: 6.25,
      taxable_subtotal: 7.5,
      tax_amount: 0.75,
      total_incl_gst: 8.25,
      final_total: 2.0,
    });
    assert.deepStrictEqual(snap.new_remaining, {
      subtotal: 120.0,
      discount_amount: 97.5,
      coupon_amount: 18.75,
      taxable_subtotal: 22.5,
      tax_amount: 2.25,
      total_incl_gst: 24.75,
      final_total: 6.0,
    });
  }

  // TC03: Refund multiple different products (1 Biriyani 20 + 1 Mutton 30 = 50)
  {
    const order = makeBase755514Order();
    const snap = computeOrderRefundSnapshot(order, { currentRefundSubtotal: 50.0 });
    // ratio = 50/160 = 0.3125
    // disc_red = 0.3125*130 = 40.625 -> 40.63 -> rem 89.37
    // coup_red = 0.3125*25 = 7.8125 -> 7.81 -> rem 17.19
    // rem_sub = 110.00 -> rem_taxable = 20.63 -> rem_tax = 2.06 -> rem_incl = 22.69 -> rem_final = 5.50
    assert.strictEqual(snap.new_remaining.subtotal, 110.0);
    assert.strictEqual(snap.new_remaining.discount_amount, 89.37);
    assert.strictEqual(snap.new_remaining.coupon_amount, 17.19);
    assert.strictEqual(snap.new_remaining.taxable_subtotal, 20.63);
    assert.strictEqual(snap.new_remaining.tax_amount, 2.06);
    assert.strictEqual(snap.new_remaining.total_incl_gst, 22.69);
    assert.strictEqual(snap.new_remaining.final_total, 5.5);
  }

  // TC06: Perform two separate 1-qty refunds (20 + 20) vs one 2-qty refund (40): zero drift or duplicate deduction
  {
    const afterFirst = makeBase755514Order({
      refunded_subtotal: 20.0,
      refunded_discount_amount: 16.25,
      refunded_coupon_amount: 3.13,
      refunded_tax_amount: 0.37,
      total_refunded_amount: 0.99,
      refund_status: 'Partially Refunded',
    });
    const secondSnap = computeOrderRefundSnapshot(afterFirst, { currentRefundSubtotal: 20.0 });
    // Remaining after 20 + 20 MUST equal remaining after single 40 refund!
    assert.deepStrictEqual(secondSnap.new_remaining, {
      subtotal: 120.0,
      discount_amount: 97.5,
      coupon_amount: 18.75,
      taxable_subtotal: 22.5,
      tax_amount: 2.25,
      total_incl_gst: 24.75,
      final_total: 6.0,
    });
    // Sum of Refund 1 + Refund 2 == 0.99 + 1.01 = 2.00
    assert.strictEqual(secondSnap.current_reduction.final_total, 1.01);
    assert.strictEqual(secondSnap.cumulative_refunded.final_total, 2.0);
    assert.strictEqual(secondSnap.cumulative_refunded.discount_amount, 32.5);
    assert.strictEqual(secondSnap.cumulative_refunded.coupon_amount, 6.25);
  }

  // TC05: Full refund of remaining items -> everything zeroes cleanly
  {
    const afterPartial = makeBase755514Order({
      refunded_subtotal: 20.0,
      refunded_discount_amount: 16.25,
      refunded_coupon_amount: 3.13,
      refunded_tax_amount: 0.37,
      total_refunded_amount: 0.99,
      refund_status: 'Partially Refunded',
    });
    const fullSnap = computeOrderRefundSnapshot(afterPartial, {
      currentRefundSubtotal: 140.0,
      isAllRefunded: true,
    });
    assert.deepStrictEqual(fullSnap.new_remaining, {
      subtotal: 0,
      discount_amount: 0,
      coupon_amount: 0,
      taxable_subtotal: 0,
      tax_amount: 0,
      total_incl_gst: 0,
      final_total: 0,
    });
    assert.deepStrictEqual(fullSnap.current_reduction, {
      subtotal: 140.0,
      discount_amount: 113.75,
      coupon_amount: 21.87,
      taxable_subtotal: 26.25,
      tax_amount: 2.63,
      total_incl_gst: 28.88,
      final_total: 7.01,
    });
  }

  // TC08: Order without coupon (discount only: 160 subtotal, 130 discount, 10% tax -> 3.00 tax, 33.00 total)
  {
    const noCoupon = makeBase755514Order({
      coupon_discount_amount: 0.0,
      coupon_deduction_mode: null,
      grand_total: 33.0,
    });
    const snap = computeOrderRefundSnapshot(noCoupon, { currentRefundSubtotal: 20.0 });
    assert.strictEqual(snap.current_reduction.coupon_amount, 0);
    assert.strictEqual(snap.current_reduction.discount_amount, 16.25);
    assert.strictEqual(snap.current_reduction.tax_amount, 0.37);
    assert.strictEqual(snap.current_reduction.final_total, 4.12);
    assert.strictEqual(snap.new_remaining.final_total, 28.88);
  }

  // TC09: Order without normal discount (coupon only: 160 subtotal, 0 discount, 25 coupon, 10% tax -> 16 tax -> 176 incl -> 151 final)
  {
    const noDiscount = makeBase755514Order({
      discount_amount: 0.0,
      tax_amount: 16.0,
      grand_total: 151.0,
    });
    const snap = computeOrderRefundSnapshot(noDiscount, { currentRefundSubtotal: 20.0 });
    assert.strictEqual(snap.current_reduction.discount_amount, 0);
    assert.strictEqual(snap.current_reduction.coupon_amount, 3.13);
    assert.strictEqual(snap.new_remaining.taxable_subtotal, 140.0);
    assert.strictEqual(snap.new_remaining.tax_amount, 14.0);
    assert.strictEqual(snap.new_remaining.total_incl_gst, 154.0);
    assert.strictEqual(snap.new_remaining.coupon_amount, 21.87);
    assert.strictEqual(snap.new_remaining.final_total, 132.13);
    assert.strictEqual(snap.current_reduction.final_total, 18.87);
  }

  // Before-GST coupon + Normal Discount
  {
    const beforeGst = makeBase755514Order({
      subtotal: 160.0,
      discount_amount: 80.0,
      coupon_discount_amount: 20.0,
      coupon_deduction_mode: 'before_gst',
      tax_percentage: 10.0,
      tax_amount: 6.0, // (160 - 80 - 20) * 10% = 6
      grand_total: 66.0,
    });
    const snap = computeOrderRefundSnapshot(beforeGst, { currentRefundSubtotal: 20.0 });
    // ratio = 20/160 = 0.125 -> disc_red = 10.00 (rem 70.00), coup_red = 2.50 (rem 17.50)
    // rem_sub = 140 -> rem_taxable = 140 - 70 - 17.50 = 52.50 -> rem_tax = 5.25 -> rem_final = 57.75
    assert.strictEqual(snap.new_remaining.discount_amount, 70.0);
    assert.strictEqual(snap.new_remaining.coupon_amount, 17.5);
    assert.strictEqual(snap.new_remaining.taxable_subtotal, 52.5);
    assert.strictEqual(snap.new_remaining.tax_amount, 5.25);
    assert.strictEqual(snap.new_remaining.final_total, 57.75);
    assert.strictEqual(snap.current_reduction.final_total, 8.25);
  }

  console.log('   ✅ Pure calculator assertions passed.');
}

async function setupSeedInfra() {
  await db.execute(
    `INSERT INTO businesses (business_id, company_name, owner_name, email, status)
     VALUES (?, 'T95 Refund Cafe', 'Owner', 't95@example.com', 'Active')`,
    [TEST_BIZ]
  );

  const [termRes] = await db.execute(
    `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
     VALUES (?, 'T95 Counter', 'T95-01', 'Primary', 'Active', 0)`,
    [TEST_BIZ]
  );
  const terminalId = termRes.insertId;

  await db.execute(
    `INSERT INTO cash_shifts (
       shift_number, business_id, terminal_id, terminal_name, terminal_type,
       opened_by_user_id, opened_by_username, opening_float, status
     ) VALUES ('SHIFT-T95-001', ?, ?, 'T95 Counter', 'Primary', 995001, 'proportional_tester', 1000.00, 'Open')`,
    [TEST_BIZ, terminalId]
  );

  const voucherRes = await runCall(createCoupon, {
    body: {
      coupon_name: 'Order 755514 Voucher',
      coupon_code: 'T95VOUCH25',
      coupon_type: 'Voucher',
      discount_type: 'fixed',
      discount_value: 25,
      min_purchase_amount: 10,
      min_quantity: 1,
      total_quantity: 50,
      start_date: '2025-01-01',
      end_date: '2028-12-31',
      start_time: '00:00:00',
      end_time: '23:59:59',
      status: 'Active',
    },
  });
  assert.strictEqual(voucherRes.statusCode, 201, `Create voucher failed: ${JSON.stringify(voucherRes.data)}`);

  return { terminalId, voucherCouponId: voucherRes.data.coupon.id };
}

async function create755514Order(terminalId, couponId) {
  const res = await runCall(createOrder, {
    body: {
      order_type: 'QuickSale',
      order_status: 'Completed',
      payment_method: 'Cash',
      terminal_id: terminalId,
      items: [
        { product_id: 1, product_name: 'Chicken Biriyani', quantity: 3, price: 20 },
        { product_id: 2, product_name: 'Mutton Biriyani', quantity: 2, price: 30 },
        { product_id: 3, product_name: 'Parota', quantity: 2, price: 20 },
      ],
      discount_type: 'fixed',
      discount_value: 130,
      tax_percentage: 10,
      coupon_id: couponId,
      coupon_code: 'T95VOUCH25',
    },
  });
  assert.strictEqual(res.statusCode, 201, `Create order failed: ${JSON.stringify(res.data)}`);
  assert.strictEqual(Number(res.data.order.subtotal), 160);
  assert.strictEqual(Number(res.data.order.discount_amount), 130);
  assert.strictEqual(Number(res.data.order.tax_amount), 3);
  assert.strictEqual(Number(res.data.order.coupon_discount_amount), 25);
  assert.strictEqual(Number(res.data.order.grand_total), 8);
  return res.data.order_id;
}

async function main() {
  try {
    await ensureCouponSchema();
    await ensureRefundSchema();
    await cleanupTestTenant();

    runPureCalculatorTests();

    const { terminalId, voucherCouponId } = await setupSeedInfra();

    console.log('2️⃣  Testing DB Lifecycle — Reference 755514 Multi-Step Partial -> Partial -> Full Refunds (TC01, TC04, TC06, TC07, TC05)...');
    const orderIdA = await create755514Order(terminalId, voucherCouponId);

    // Fetch refundable state & items
    const refInit = await runCall(getRefundableOrder, { params: { id: String(orderIdA) } });
    assert.strictEqual(refInit.statusCode, 200);
    const biriyaniItem = refInit.data.order.items.find((i) => i.product_name === 'Chicken Biriyani');
    const muttonItem = refInit.data.order.items.find((i) => i.product_name === 'Mutton Biriyani');
    const parotaItem = refInit.data.order.items.find((i) => i.product_name === 'Parota');
    assert.ok(biriyaniItem && muttonItem && parotaItem);

    // Refund #1: 1 Chicken Biriyani (Rs 20.00) — exact 755514 table
    const ref1 = await runCall(processRefund, {
      params: { id: String(orderIdA) },
      body: {
        refund_type: 'Partial',
        items: [{ order_item_id: biriyaniItem.id, refund_quantity: 1 }],
        refund_reason: 'Customer Dissatisfaction / Food Quality Issue',
        refund_payment_method: 'Cash',
        terminal_id: terminalId,
      },
    });
    assert.strictEqual(ref1.statusCode, 201, `Refund #1 failed: ${JSON.stringify(ref1.data)}`);
    assert.strictEqual(ref1.data.refund.refund_subtotal, 20);
    assert.strictEqual(ref1.data.refund.refund_discount_amount, 16.25);
    assert.strictEqual(ref1.data.refund.refund_coupon_amount, 3.13);
    assert.strictEqual(ref1.data.refund.refund_taxable_subtotal, 3.75);
    assert.strictEqual(ref1.data.refund.refund_tax_amount, 0.37);
    assert.strictEqual(ref1.data.refund.refund_total_incl_gst, 4.12);
    assert.strictEqual(ref1.data.refund.refund_total_amount, 0.99);
    assert.strictEqual(ref1.data.refund.remaining_balance, 7.01);
    assert.deepStrictEqual(ref1.data.refund.remaining_summary, {
      subtotal: 140,
      discount_amount: 113.75,
      coupon_amount: 21.87,
      taxable_subtotal: 26.25,
      tax_amount: 2.63,
      total_incl_gst: 28.88,
      final_total: 7.01,
    });

    // TC07: Reopen refunded order via getRefundableOrder & getOrderById — verify retained remaining state & immutable originals
    const reopenRef = await runCall(getRefundableOrder, { params: { id: String(orderIdA) } });
    assert.strictEqual(reopenRef.statusCode, 200);
    assert.strictEqual(Number(reopenRef.data.order.subtotal), 160);
    assert.strictEqual(Number(reopenRef.data.order.discount_amount), 130);
    assert.strictEqual(Number(reopenRef.data.order.coupon_discount_amount), 25);
    assert.strictEqual(Number(reopenRef.data.order.refunded_coupon_amount), 3.13);
    assert.strictEqual(reopenRef.data.order.remaining_refundable_amount, 7.01);
    assert.strictEqual(reopenRef.data.order.remaining_summary.discount_amount, 113.75);
    assert.strictEqual(reopenRef.data.order.remaining_summary.coupon_amount, 21.87);

    const reopenOrd = await runCall(getOrderById, { params: { id: String(orderIdA) } });
    assert.strictEqual(reopenOrd.statusCode, 200);
    assert.strictEqual(reopenOrd.data.order.remaining_summary.final_total, 7.01);

    // TC06: Refund #2: 1 more Chicken Biriyani separately (cum subtotal = 40.00 -> must NOT double-deduct)
    const ref2 = await runCall(processRefund, {
      params: { id: String(orderIdA) },
      body: {
        refund_type: 'Partial',
        items: [{ order_item_id: biriyaniItem.id, refund_quantity: 1 }],
        refund_reason: 'Wrong Item Served',
        refund_payment_method: 'Cash',
        terminal_id: terminalId,
      },
    });
    assert.strictEqual(ref2.statusCode, 201, `Refund #2 failed: ${JSON.stringify(ref2.data)}`);
    assert.deepStrictEqual(ref2.data.refund.remaining_summary, {
      subtotal: 120,
      discount_amount: 97.5,
      coupon_amount: 18.75,
      taxable_subtotal: 22.5,
      tax_amount: 2.25,
      total_incl_gst: 24.75,
      final_total: 6.0,
    });
    assert.strictEqual(ref2.data.refund.refund_total_amount, 1.01); // 0.99 + 1.01 = 2.00

    // TC05: Full refund of all remaining items -> remaining summary = all 0, sum of refunds = 8.00
    const ref3 = await runCall(processRefund, {
      params: { id: String(orderIdA) },
      body: {
        refund_type: 'Full',
        refund_reason: 'Order Cancelled Post-Payment',
        refund_payment_method: 'Cash',
        terminal_id: terminalId,
      },
    });
    assert.strictEqual(ref3.statusCode, 201, `Refund #3 failed: ${JSON.stringify(ref3.data)}`);
    assert.strictEqual(ref3.data.refund.refund_status, 'Fully Refunded');
    assert.strictEqual(ref3.data.refund.refund_total_amount, 6.0);
    assert.deepStrictEqual(ref3.data.refund.remaining_summary, {
      subtotal: 0,
      discount_amount: 0,
      coupon_amount: 0,
      taxable_subtotal: 0,
      tax_amount: 0,
      total_incl_gst: 0,
      final_total: 0,
    });

    const refundsList = await runCall(getOrderRefunds, { params: { id: String(orderIdA) } });
    assert.strictEqual(refundsList.statusCode, 200);
    assert.strictEqual(refundsList.data.refunds.length, 3);
    const totalRefundSum = refundsList.data.refunds.reduce(
      (sum, r) => sum + Number(r.refund_total_amount),
      0
    );
    assert.strictEqual(Math.round(totalRefundSum * 100) / 100, 8.0);

    console.log('3️⃣  Testing DB Lifecycle — TC03 Multi-Product Partial Refund + Reporting Consistency...');
    // Remove orderA so reporting checks isolate orderB cleanly
    await db.execute('DELETE FROM order_refunds WHERE order_id = ?', [orderIdA]);
    await db.execute('DELETE FROM sales_coupon_details WHERE sale_id = ?', [orderIdA]);
    await db.execute('DELETE FROM order_items WHERE order_id = ?', [orderIdA]);
    await db.execute('DELETE FROM orders WHERE id = ?', [orderIdA]);

    const orderIdB = await create755514Order(terminalId, voucherCouponId);
    const refInitB = await runCall(getRefundableOrder, { params: { id: String(orderIdB) } });
    const biriyaniB = refInitB.data.order.items.find((i) => i.product_name === 'Chicken Biriyani');

    // Refund 1 Chicken Biriyani -> Order B remains: subtotal 140, disc 113.75, coupon 21.87, tax 2.63, grand remaining 7.01
    const refB1 = await runCall(processRefund, {
      params: { id: String(orderIdB) },
      body: {
        refund_type: 'Partial',
        items: [{ order_item_id: biriyaniB.id, refund_quantity: 1 }],
        refund_reason: 'Damaged / Spoiled Item',
        refund_payment_method: 'Cash',
        terminal_id: terminalId,
      },
    });
    assert.strictEqual(refB1.statusCode, 201);

    // Note: Dashboard / Analytics sum all orders in date range across tenants; create date isolated?
    // Verify via direct calculation & fetchReportData/getAnalyticsData if only our today test order exists OR check `delta` vs snapshot.
    // To verify post-refund report columns safely even alongside production rows in the DB:
    const [orderBRows] = await db.execute(
      `SELECT
        GREATEST(0, subtotal - COALESCE(refunded_subtotal, 0)) AS rem_sales,
        GREATEST(0, COALESCE(discount_amount, 0) + COALESCE(coupon_discount_amount, 0) - COALESCE(refunded_discount_amount, 0) - COALESCE(refunded_coupon_amount, 0)) AS rem_discount,
        GREATEST(0, tax_amount - COALESCE(refunded_tax_amount, 0)) AS rem_tax,
        GREATEST(0, grand_total - COALESCE(total_refunded_amount, 0)) AS rem_revenue
       FROM orders WHERE id = ?`,
      [orderIdB]
    );
    assert.strictEqual(Number(orderBRows[0].rem_sales), 140);
    assert.strictEqual(Number(orderBRows[0].rem_discount), 135.62); // 113.75 + 21.87
    assert.strictEqual(Number(orderBRows[0].rem_tax), 2.63);
    assert.strictEqual(Number(orderBRows[0].rem_revenue), 7.01);

    // Also invoke dashboard summary, analytics overview, and reportWorker on far-past/today just to ensure SQL executes without error!
    const todayStr = formatDateLocal(new Date());
    const dashRes = await runCall(getSummary, { query: { date: todayStr } });
    assert.strictEqual(dashRes.statusCode, 200, `Dashboard getSummary failed: ${JSON.stringify(dashRes.data)}`);

    const anaRes = await runCall(getAnalyticsData, {
      query: { start_date: todayStr, end_date: todayStr },
    });
    assert.strictEqual(anaRes.statusCode, 200, `Analytics getAnalyticsData failed: ${JSON.stringify(anaRes.data)}`);

    const workerData = await fetchReportData(todayStr, todayStr);
    assert.ok(workerData && workerData.summary && typeof workerData.summary.netSales === 'number');

    console.log('🎉 ALL PROPORTIONAL REFUND BACKEND TESTS PASSED!');
  } finally {
    await cleanupTestTenant().catch((err) => console.error('Cleanup error:', err));
    await db.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
