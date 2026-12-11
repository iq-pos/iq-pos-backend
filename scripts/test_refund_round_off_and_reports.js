/**
 * Verification script for Post-Refund Round-Off, Today's Report Round-Off Aggregation,
 * and Individual Tax Name Display in Today's Report / Z-Report Revenue.
 *
 * Uses isolated business_id = 'R97' and cleans up every seeded record on exit.
 */
const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const {
  ensureCouponSchema,
  ensureRefundSchema,
  ensureMultiTaxSchema,
  ensureCashFloatSchema,
  ensureProductSyncTrackingSchema,
  ensureRoundOffSchema,
  ensureSplitPaymentsSchema,
} = require('../config/ensureSchema');
const taxController = require('../controllers/taxController');
const couponController = require('../controllers/couponController');
const reportController = require('../controllers/reportController');
const { computeZReportRevenueFromOrders, getShiftSummary } = require('../controllers/cashFloatController');
const { computeOrderRefundSnapshot } = require('../utils/refundCalculator');
const { computeRoundOff } = require('../utils/roundOffCalculator');
const {
  createOrder,
  getRefundableOrder,
  processRefund,
} = require('../controllers/orderController');

const BIZ = 'R97';

function mockReqRes(options = {}) {
  const req = {
    user: {
      id: 997001,
      business_id: BIZ,
      username: 'roundoff_tester',
      role: 'Admin',
      ...options.user,
    },
    businessId: options.businessId || options.user?.business_id || BIZ,
    _paymentChannel: options._paymentChannel || 'pos',
    query: options.query || {},
    params: options.params || {},
    body: options.body || {},
    headers: options.headers || {},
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

function approxEq(actual, expected, msg) {
  assert(
    Math.abs(Number(actual) - Number(expected)) <= 0.015,
    `${msg || 'Expected equality'}: got ${actual}, expected ${expected}`
  );
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function formatDateLocal(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function cleanup() {
  const [orderRows] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [BIZ]).catch(() => [[]]);
  const orderIds = orderRows.map((r) => r.id);
  if (orderIds.length > 0) {
    const ph = orderIds.map(() => '?').join(',');
    await db.execute(`DELETE FROM sales_coupon_details WHERE sale_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_refunds WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM kitchen_print_batches WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_kitchen_items WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM kitchen_tickets WHERE order_id IN (${ph})`, orderIds).catch(() => {});
    await db.execute(`DELETE FROM order_items WHERE order_id IN (${ph})`, orderIds).catch(() => {});
  }
  await db.execute('DELETE FROM sales_coupon_details WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM order_refunds WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM orders WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM product_sync_tracking WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM products WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM categories WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute(
    'DELETE tgt FROM tax_group_taxes tgt INNER JOIN tax_groups tg ON tg.id = tgt.tax_group_id WHERE tg.business_id = ?',
    [BIZ]
  ).catch(() => {});
  await db.execute('DELETE FROM tax_groups WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM taxes WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM coupons WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM cash_float_transactions WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM terminals WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM settings WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM businesses WHERE business_id = ?', [BIZ]).catch(() => {});
}

function testPurePostRefundRoundOff() {
  console.log('1️⃣  Testing pure post-refund round-off calculator (exact user example)...');

  // Exact scenario from user enhancement request:
  // Original: Subtotal 186.56, Discount 15.97, Before-GST Coupon 25.00 => Taxable 145.59
  // Taxes: Service Charge 10% (14.56) + Indian Tax 10% (14.56) + Other Tax 10% (14.56) = 43.68
  // Total = 189.27, Round Up (0.05) => Round-off +0.03 => Payable 189.30
  const baseOrder = {
    subtotal: 186.56,
    discount_amount: 15.97,
    coupon_discount_amount: 25.0,
    coupon_deduction_mode: 'before_gst',
    tax_percentage: 30.0,
    tax_breakdown: [
      { tax_id: 1, name: 'Service Charge', percentage: 10, taxable_amount: 145.59, tax_amount: 14.56 },
      { tax_id: 2, name: 'Indian Tax', percentage: 10, taxable_amount: 145.59, tax_amount: 14.56 },
      { tax_id: 3, name: 'Other Tax', percentage: 10, taxable_amount: 145.59, tax_amount: 14.56 },
    ],
    tax_amount: 43.68,
    original_amount: 189.27,
    round_off_amount: 0.03,
    payable_amount: 189.3,
    grand_total: 189.3,
    round_off_enabled: 1,
    round_off_type: 'Round Up',
    round_off_value: 0.05,
    refunded_subtotal: 0,
    refunded_discount_amount: 0,
    refunded_coupon_amount: 0,
    refunded_tax_amount: 0,
    total_refunded_amount: 0,
  };

  // Partial refund leaving Rs 97.27 subtotal (refunded = 89.29)
  const snap1 = computeOrderRefundSnapshot(baseOrder, {
    currentRefundSubtotal: 89.29,
  });

  assert.strictEqual(snap1.original.original_amount, 189.27);
  assert.strictEqual(snap1.original.round_off_amount, 0.03);
  assert.strictEqual(snap1.original.payable_amount, 189.3);

  assert.strictEqual(snap1.new_remaining.subtotal, 97.27);
  assert.strictEqual(snap1.new_remaining.discount_amount, 8.33);
  assert.strictEqual(snap1.new_remaining.coupon_amount, 13.03);
  assert.strictEqual(snap1.new_remaining.taxable_subtotal, 75.91);
  assert.strictEqual(snap1.new_remaining.tax_amount, 22.77);
  assert.strictEqual(snap1.new_remaining.original_amount, 98.68);
  assert.strictEqual(snap1.new_remaining.round_off_amount, 0.02);
  assert.strictEqual(snap1.new_remaining.payable_amount, 98.7);
  assert.strictEqual(snap1.new_remaining.final_total, 98.7);

  // Payable refund delta = 189.30 - 98.70 = 90.60; round-off delta = 0.03 - 0.02 = 0.01
  assert.strictEqual(snap1.current_reduction.payable_amount, 90.6);
  assert.strictEqual(snap1.current_reduction.round_off_amount, 0.01);

  // Sequential full refund of remaining Rs 97.27 -> 0 payable, cumulative 189.30
  const afterPartialOrder = {
    ...baseOrder,
    refund_status: 'Partially Refunded',
    refunded_subtotal: 89.29,
    refunded_discount_amount: snap1.current_reduction.discount_amount,
    refunded_coupon_amount: snap1.current_reduction.coupon_amount,
    refunded_tax_amount: snap1.current_reduction.tax_amount,
    refunded_round_off_amount: snap1.current_reduction.round_off_amount,
    total_refunded_amount: snap1.current_reduction.payable_amount,
    refunded_tax_breakdown: snap1.current_reduction_tax_breakdown.map((t) => ({
      tax_id: t.tax_id,
      name: t.name,
      percentage: t.percentage,
      taxable_amount: t.taxable_amount,
      tax_amount: t.tax_amount,
    })),
  };

  const snap2 = computeOrderRefundSnapshot(afterPartialOrder, {
    currentRefundSubtotal: 97.27,
    isAllRefunded: true,
  });
  assert.strictEqual(snap2.new_remaining.round_off_amount, 0);
  assert.strictEqual(snap2.new_remaining.payable_amount, 0);
  assert.strictEqual(snap2.current_reduction.payable_amount, 98.7);
  assert.strictEqual(
    round2(snap1.current_reduction.payable_amount + snap2.current_reduction.payable_amount),
    189.3
  );

  // Legacy order row without explicit round_off_enabled/type/value falls back cleanly using business settings
  const legacyOrder = { ...baseOrder };
  delete legacyOrder.round_off_enabled;
  delete legacyOrder.round_off_type;
  delete legacyOrder.round_off_value;
  const legacySnap = computeOrderRefundSnapshot(legacyOrder, {
    currentRefundSubtotal: 89.29,
    roundOffSettings: { round_off_enabled: true, round_off_type: 'Round Up', round_off_value: 0.05 },
  });
  assert.strictEqual(legacySnap.new_remaining.round_off_amount, 0.02);
  assert.strictEqual(legacySnap.new_remaining.payable_amount, 98.7);

  console.log('   ✅ Pure post-refund round-off assertions passed.');
}

function testPureZReportRoundOffAndIndividualTaxes() {
  console.log('2️⃣  Testing pure computeZReportRevenueFromOrders (10 orders: 6 normal + 4 partially refunded + individual tax names)...');

  const commonTaxes = [
    { tax_id: 1, name: 'Service Charge', percentage: 10 },
    { tax_id: 2, name: 'Indian Tax', percentage: 10 },
    { tax_id: 3, name: 'Other Tax', percentage: 10 },
  ];

  // Build 4 partially refunded orders (matching user's remaining 98.68 -> 98.70 (+0.02) pattern)
  // vs original (+0.03), so using original round-off would falsely give 0.03*4 + 6*nonRefunded instead of 0.02*4 + ...
  const partialOrders = Array.from({ length: 4 }, (_, idx) => ({
    id: idx + 1,
    subtotal: 186.56,
    discount_amount: 15.97,
    coupon_discount_amount: 25.0,
    coupon_deduction_mode: 'before_gst',
    tax_percentage: 30,
    tax_amount: 43.68,
    tax_breakdown: commonTaxes.map((t) => ({ ...t, taxable_amount: 145.59, tax_amount: 14.56 })),
    refunded_tax_breakdown: commonTaxes.map((t) => ({ ...t, taxable_amount: 69.68, tax_amount: 6.97 })),
    original_amount: 189.27,
    round_off_amount: 0.03,
    payable_amount: 189.3,
    grand_total: 189.3,
    round_off_enabled: 1,
    round_off_type: 'Round Up',
    round_off_value: 0.05,
    refund_status: 'Partially Refunded',
    refunded_subtotal: 89.29,
    refunded_discount_amount: 7.64,
    refunded_coupon_amount: 11.97,
    refunded_tax_amount: 20.91,
    total_refunded_amount: 90.6,
  }));

  // 6 non-refunded orders with known round-off (+0.04 each): 100.01 + 30.00 = 130.01 -> Round Up 0.05 = 130.05
  const nonRefundedOrders = Array.from({ length: 6 }, (_, idx) => ({
    id: 10 + idx,
    subtotal: 100.01,
    discount_amount: 0.0,
    coupon_discount_amount: 0.0,
    coupon_deduction_mode: 'before_gst',
    tax_percentage: 30,
    tax_amount: 30.0,
    tax_breakdown: commonTaxes.map((t) => ({ ...t, taxable_amount: 100.01, tax_amount: 10.0 })),
    original_amount: 130.01,
    round_off_amount: 0.04,
    payable_amount: 130.05,
    grand_total: 130.05,
    round_off_enabled: 1,
    round_off_type: 'Round Up',
    round_off_value: 0.05,
    refund_status: 'No Refund',
    refunded_subtotal: 0,
    refunded_discount_amount: 0,
    refunded_coupon_amount: 0,
    refunded_tax_amount: 0,
    total_refunded_amount: 0,
  }));

  const z = computeZReportRevenueFromOrders([...partialOrders, ...nonRefundedOrders], {
    roundOffSettings: { round_off_enabled: true, round_off_type: 'Round Up', round_off_value: 0.05 },
  });

  // 4 * 0.02 + 6 * 0.04 = 0.08 + 0.24 = 0.32 (NOT 4*0.03 + 6*0.04 = 0.36!)
  approxEq(z.round_off, 0.32, 'Sum of 4 post-refund (0.02) + 6 original (0.04) round-offs');
  approxEq(z.round_up, 0.32, 'Round-Up sum');
  approxEq(z.round_down, 0.0, 'Round-Down sum');
  // 4 * 98.70 + 6 * 130.05 = 394.80 + 780.30 = 1175.10
  approxEq(z.total_collection, 1175.1, 'Total Collection equals sum of post-refund payable amounts');

  // Verify individual tax names are preserved separately (never collapsed into generic "Tax")
  assert.strictEqual(z.tax_breakdown.length, 3, 'Should contain 3 separate taxes');
  const names = z.tax_breakdown.map((t) => t.name);
  assert(names.includes('Service Charge'), 'Missing Service Charge');
  assert(names.includes('Indian Tax'), 'Missing Indian Tax');
  assert(names.includes('Other Tax'), 'Missing Other Tax');
  assert(!names.includes('Tax'), 'Should NOT fall back to generic Tax label');

  for (const t of z.tax_breakdown) {
    // 4 * (14.56 - 6.97 = 7.59) + 6 * 10.00 = 30.36 + 60.00 = 90.36 each
    approxEq(t.tax_amount ?? t.amount, 90.36, `Remaining amount for ${t.name}`);
  }

  console.log('   ✅ Pure Z-Report post-refund round-off & individual tax names passed.');
}

async function runEndToEndDbAndControllers() {
  console.log('3️⃣  Testing DB + Controller E2E (10 orders: 6 normal + 4 partially refunded + Today\'s Report & Shift Summary)...');

  await db.execute(
    `INSERT INTO businesses (business_id, company_name, status, module_quick_sale, module_smart_ordering)
     VALUES (?, 'RoundOff Report Test Biz', 'Active', 1, 1)
     ON DUPLICATE KEY UPDATE company_name = VALUES(company_name), status = 'Active'`,
    [BIZ]
  );

  // Configure Round Up 0.05 + Before-GST coupon mode
  for (const [k, v] of [
    ['round_off_enabled', 'true'],
    ['round_off_type', 'Round Up'],
    ['round_off_value', '0.05'],
    ['coupon_deduction_mode', 'before_gst'],
    ['tax_percentage', '10'],
  ]) {
    await db.execute(
      `INSERT INTO settings (business_id, setting_key, setting_value)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [BIZ, k, v]
    );
  }

  // Create 3 individual taxes -> Group -> Active business tax group
  const t1 = await runCall(taxController.createTax, { body: { name: 'Service Charge', percentage: 10 } });
  const t2 = await runCall(taxController.createTax, { body: { name: 'Indian Tax', percentage: 10 } });
  const t3 = await runCall(taxController.createTax, { body: { name: 'Other Tax', percentage: 10 } });
  assert.strictEqual(t1.statusCode, 201);
  assert.strictEqual(t2.statusCode, 201);
  assert.strictEqual(t3.statusCode, 201);

  const grpRes = await runCall(taxController.createTaxGroup, {
    body: {
      name: '3-Tax Group (30%)',
      status: 'Active',
      tax_ids: [t1.data.tax.id, t2.data.tax.id, t3.data.tax.id],
    },
  });
  assert.strictEqual(grpRes.statusCode, 201);
  const taxGroupId = grpRes.data.tax_group.id;

  const setActiveRes = await runCall(taxController.setActiveTaxGroup, {
    body: { tax_group_id: taxGroupId },
  });
  assert.strictEqual(setActiveRes.statusCode, 200);

  // Terminal & open cash shift
  const [termRes] = await db.execute(
    `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
     VALUES (?, 'R97 Counter', 'R97-01', 'Primary', 'Active', 0)`,
    [BIZ]
  );
  const terminalId = termRes.insertId;

  const [shiftRes] = await db.execute(
    `INSERT INTO cash_shifts (
       shift_number, business_id, terminal_id, terminal_name, terminal_type,
       opened_by_user_id, opened_by_username, opening_float, status
     ) VALUES ('SHIFT-R97-001', ?, ?, 'R97 Counter', 'Primary', 997001, 'roundoff_tester', 0.00, 'Open')`,
    [BIZ, terminalId]
  );
  const shiftId = shiftRes.insertId;

  // Categories & products: Prod A (89.29) + Prod B (97.27) = 186.56
  const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
  const defLoc = await getDefaultLocationForBusiness(BIZ, db);
  const [catRes] = await db.execute(
    `INSERT INTO categories (business_id, name) VALUES (?, '__R97_CAT')`,
    [BIZ]
  );
  await db.execute(
    `INSERT INTO category_locations (business_id, category_id, location_id, status, display_order) VALUES (?, ?, ?, 'Active', 0)`,
    [BIZ, catRes.insertId, defLoc.id]
  );
  const [prodA] = await db.execute(
    `INSERT INTO products (business_id, name, category_id)
     VALUES (?, '__R97_ItemA', ?)`,
    [BIZ, catRes.insertId]
  );
  const [prodB] = await db.execute(
    `INSERT INTO products (business_id, name, category_id)
     VALUES (?, '__R97_ItemB', ?)`,
    [BIZ, catRes.insertId]
  );
  const [prodC] = await db.execute(
    `INSERT INTO products (business_id, name, category_id)
     VALUES (?, '__R97_ItemC', ?)`,
    [BIZ, catRes.insertId]
  );
  await db.execute(
    `INSERT INTO product_locations (business_id, product_id, location_id, price, stock, status, stock_status)
     VALUES (?, ?, ?, 89.29, 500, 'Active', 'in_stock'),
            (?, ?, ?, 97.27, 500, 'Active', 'in_stock'),
            (?, ?, ?, 41.13, 500, 'Active', 'in_stock')`,
    [BIZ, prodA.insertId, defLoc.id, BIZ, prodB.insertId, defLoc.id, BIZ, prodC.insertId, defLoc.id]
  );

  // Coupon: Discount Rs 25.00 fixed
  const coupRes = await runCall(couponController.createCoupon, {
    body: {
      coupon_name: 'Promo R97 25',
      coupon_code: 'R97SAVE25',
      coupon_type: 'Discount',
      discount_type: 'fixed',
      discount_value: 25,
      min_purchase_amount: 10,
      min_quantity: 1,
      total_quantity: 100,
      start_date: '2025-01-01',
      end_date: '2029-12-31',
      start_time: '00:00:00',
      end_time: '23:59:59',
      status: 'Active',
    },
  });
  assert.strictEqual(coupRes.statusCode, 201);
  const couponId = coupRes.data.coupon.id;

  const taxOrderTracker = []; // { expectedRoundOff, expectedRoundUp, expectedRoundDown, expectedPayable, expectedTaxes: {name: amount} }

  // Helper to place an order
  async function placeOrder(body) {
    const res = await runCall(createOrder, {
      body: {
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        terminal_id: terminalId,
        tax_group_id: taxGroupId,
        ...body,
      },
    });
    assert.strictEqual(res.statusCode, 201, `createOrder failed: ${JSON.stringify(res.data)}`);
    return res.data;
  }

  // Order #1: Exact user table example (89.29 + 97.27 = 186.56, disc 15.97, coup 25.00) -> partial refund of ItemA (89.29)
  {
    const created = await placeOrder({
      items: [
        { product_id: prodA.insertId, product_name: '__R97_ItemA', quantity: 1, price: 89.29 },
        { product_id: prodB.insertId, product_name: '__R97_ItemB', quantity: 1, price: 97.27 },
      ],
      discount_type: 'fixed',
      discount_value: 15.97,
      coupon_id: couponId,
      coupon_code: 'R97SAVE25',
    });
    approxEq(created.order.original_amount, 189.27, 'Order #1 pre-round total');
    approxEq(created.order.round_off_amount, 0.03, 'Order #1 original round-off');
    approxEq(created.order.payable_amount, 189.3, 'Order #1 original payable');

    const refable = await runCall(getRefundableOrder, { params: { id: String(created.order_id) } });
    assert.strictEqual(refable.statusCode, 200);
    const itemA = refable.data.order.items.find((i) => i.product_name === '__R97_ItemA');

    const refRes = await runCall(processRefund, {
      params: { id: String(created.order_id) },
      body: {
        refund_type: 'Partial',
        items: [{ order_item_id: itemA.id, refund_quantity: 1 }],
        refund_reason: 'Customer Request',
        refund_payment_method: 'Cash',
        terminal_id: terminalId,
      },
    });
    assert.strictEqual(refRes.statusCode, 201, `processRefund #1 failed: ${JSON.stringify(refRes.data)}`);
    approxEq(refRes.data.refund.refund_total_amount, 90.6, 'Order #1 refund payable delta (189.30 - 98.70)');
    approxEq(refRes.data.refund.refund_round_off_amount, 0.01, 'Order #1 refund round-off delta (0.03 - 0.02)');
    approxEq(refRes.data.refund.remaining_summary.original_amount, 98.68, 'Order #1 post-refund total');
    approxEq(refRes.data.refund.remaining_summary.round_off_amount, 0.02, 'Order #1 post-refund round-off');
    approxEq(refRes.data.refund.remaining_summary.payable_amount, 98.7, 'Order #1 post-refund payable');

    const reopen = await runCall(getRefundableOrder, { params: { id: String(created.order_id) } });
    approxEq(reopen.data.order.remaining_summary.round_off_amount, 0.02, 'Reopened Order #1 remaining round-off');
    approxEq(reopen.data.order.remaining_summary.payable_amount, 98.7, 'Reopened Order #1 remaining payable');

    const expectedTaxes = {};
    for (const tb of reopen.data.order.remaining_summary_taxes || reopen.data.order.tax_breakdown || []) {
      // Wait: tax_breakdown has original amounts, tax_breakdown_snapshot has remaining; track via remaining taxable
    }
    taxOrderTracker.push({
      roundOff: refRes.data.refund.remaining_summary.round_off_amount,
      payable: refRes.data.refund.remaining_summary.payable_amount,
      perTax: 7.59,
    });
  }

  // Orders #2-#4: 3 more partially refunded orders (each uses different prices & discounts so round-off changes)
  for (const disc of [5.12, 7.31, 9.14]) {
    const created = await placeOrder({
      items: [
        { product_id: prodB.insertId, product_name: '__R97_ItemB', quantity: 1, price: 97.27 },
        { product_id: prodC.insertId, product_name: '__R97_ItemC', quantity: 1, price: 41.13 },
      ],
      discount_type: 'fixed',
      discount_value: disc,
    });
    const refable = await runCall(getRefundableOrder, { params: { id: String(created.order_id) } });
    const itemC = refable.data.order.items.find((i) => i.product_name === '__R97_ItemC');

    const refRes = await runCall(processRefund, {
      params: { id: String(created.order_id) },
      body: {
        refund_type: 'Partial',
        items: [{ order_item_id: itemC.id, refund_quantity: 1 }],
        refund_reason: 'Partial return',
        refund_payment_method: 'Cash',
        terminal_id: terminalId,
      },
    });
    assert.strictEqual(refRes.statusCode, 201);
    const rem = refRes.data.refund.remaining_summary;
    const expectedR = computeRoundOff(rem.original_amount, {
      enabled: true,
      type: 'Round Up',
      value: 0.05,
    });
    approxEq(rem.round_off_amount, expectedR.round_off_amount, `Post-refund round-off (disc ${disc})`);
    approxEq(rem.payable_amount, expectedR.payable_amount, `Post-refund payable (disc ${disc})`);
    taxOrderTracker.push({
      roundOff: rem.round_off_amount,
      payable: rem.payable_amount,
      perTax: round2(rem.tax_amount / 3),
    });
  }

  // Orders #5-#10: 6 unrefunded orders retaining their original round-offs
  for (const disc of [0, 1.11, 2.22, 3.33, 4.44, 5.55]) {
    const created = await placeOrder({
      items: [{ product_id: prodC.insertId, product_name: '__R97_ItemC', quantity: 2, price: 41.13 }],
      discount_type: 'fixed',
      discount_value: disc,
    });
    const ord = created.order;
    const origR = Number(ord.round_off_amount || 0);
    const origPay = Number(ord.payable_amount ?? ord.grand_total);
    taxOrderTracker.push({
      roundOff: origR,
      payable: origPay,
      perTax: round2(Number(ord.tax_amount) / 3),
    });
  }

  // Order #11: Fully refunded order -> should contribute 0 to Today's Report round-off and taxes
  {
    const created = await placeOrder({
      items: [{ product_id: prodC.insertId, product_name: '__R97_ItemC', quantity: 1, price: 41.13 }],
      discount_type: 'fixed',
      discount_value: 1.0,
    });
    const refRes = await runCall(processRefund, {
      params: { id: String(created.order_id) },
      body: {
        refund_type: 'Full',
        refund_reason: 'Full cancellation',
        refund_payment_method: 'Cash',
        terminal_id: terminalId,
      },
    });
    assert.strictEqual(refRes.statusCode, 201);
    assert.strictEqual(refRes.data.refund.remaining_summary.round_off_amount, 0);
    assert.strictEqual(refRes.data.refund.remaining_summary.payable_amount, 0);
  }

  const expectedTotalRoundOff = round2(taxOrderTracker.reduce((s, o) => s + o.roundOff, 0));
  const expectedTotalCollection = round2(taxOrderTracker.reduce((s, o) => s + o.payable, 0));
  const expectedPerTaxTotal = round2(taxOrderTracker.reduce((s, o) => s + o.perTax, 0));

  const todayStr = formatDateLocal(new Date());

  // Check getTodaysReport (Report Controller)
  const rptRes = await runCall(reportController.getTodaysReport, {
    query: { date: todayStr },
  });
  assert.strictEqual(rptRes.statusCode, 200, `getTodaysReport failed: ${JSON.stringify(rptRes.data)}`);
  const summary = rptRes.data.summary;
  const zRev = summary.z_report_revenue;
  assert(zRev, 'Today report must include z_report_revenue');

  approxEq(zRev.round_off, expectedTotalRoundOff, 'Today Report z_report_revenue.round_off (6 orig + 4 post-refund)');
  approxEq(summary.round_off, expectedTotalRoundOff, 'Today Report summary.round_off');
  approxEq(zRev.round_up, expectedTotalRoundOff, 'Today Report round_up');
  approxEq(zRev.total_collection, expectedTotalCollection, 'Today Report total_collection');
  approxEq(summary.total_collection, expectedTotalCollection, 'Today Report summary.total_collection');

  // Assert net_sales + gst + round_off === total_collection
  approxEq(zRev.net_sales + zRev.gst + zRev.round_off, zRev.total_collection, 'Today Report mathematical identity');

  // Assert Individual Tax Names in Today's Report
  assert(Array.isArray(zRev.tax_breakdown) && zRev.tax_breakdown.length === 3, 'zRev.tax_breakdown must have 3 individual taxes');
  assert(Array.isArray(summary.tax_breakdown) && summary.tax_breakdown.length === 3, 'summary.tax_breakdown must have 3 individual taxes');
  const rptNames = zRev.tax_breakdown.map((t) => t.name);
  assert(rptNames.includes('Service Charge'), 'Today Report missing Service Charge');
  assert(rptNames.includes('Indian Tax'), 'Today Report missing Indian Tax');
  assert(rptNames.includes('Other Tax'), 'Today Report missing Other Tax');
  assert(!rptNames.includes('Tax'), 'Today Report must NOT fall back to common "Tax"');
  for (const t of zRev.tax_breakdown) {
    approxEq(t.tax_amount ?? t.amount, expectedPerTaxTotal, `Today Report tax total for ${t.name}`);
  }

  // Check getShiftSummary matches Today's Report round-off and individual tax names
  const shiftSumRes = await runCall(getShiftSummary, {
    params: { id: shiftId },
    query: {},
  });
  assert.strictEqual(shiftSumRes.statusCode, 200);
  const shiftZ = shiftSumRes.data.summary.z_report_revenue;
  approxEq(shiftZ.round_off, expectedTotalRoundOff, 'Shift Summary round_off');
  approxEq(shiftZ.total_collection, expectedTotalCollection, 'Shift Summary total_collection');
  assert.deepStrictEqual(
    shiftZ.tax_breakdown.map((t) => t.name).sort(),
    ['Indian Tax', 'Other Tax', 'Service Charge'],
    'Shift Summary preserves individual tax names'
  );

  console.log('   ✅ DB + Controller E2E assertions passed.');
}

async function main() {
  try {
    await ensureCouponSchema();
    await ensureRefundSchema();
    await ensureMultiTaxSchema();
    await ensureCashFloatSchema();
    await ensureProductSyncTrackingSchema();
    await ensureRoundOffSchema();
    await ensureSplitPaymentsSchema();
    await cleanup();

    testPurePostRefundRoundOff();
    testPureZReportRoundOffAndIndividualTaxes();
    await runEndToEndDbAndControllers();

    console.log('\n🎉 ALL POST-REFUND ROUND-OFF & TODAY\'S REPORT BACKEND TESTS PASSED!');
  } finally {
    await cleanup();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
