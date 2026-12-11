/**
 * Comprehensive verification script for Multi-Tax Configuration, Tax Groups, POS Sync,
 * Mixed-Tax Cart Calculation + Discounts/Coupons, Immutable Refund Tax Snapshots, and Reports.
 *
 * Uses isolated test businesses 'T91' and 'T92' and cleans up every seeded record on exit.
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
const settingsController = require('../controllers/settingsController');
const productController = require('../controllers/productController');
const couponController = require('../controllers/couponController');
const smartOrderController = require('../controllers/smartOrderController');
const reportController = require('../controllers/reportController');
const { computeZReportRevenueFromOrders, mergeZReportRevenues } = require('../controllers/cashFloatController');
const { computeOrderTotals } = require('../utils/couponValidator');
const { computeOrderRefundSnapshot } = require('../utils/refundCalculator');
const {
  createOrder,
  getOrderById,
  getRefundableOrder,
  processRefund,
  getOrderRefunds,
} = require('../controllers/orderController');

const BIZ_A = 'T91';
const BIZ_B = 'T92';

function mockReqRes(options = {}) {
  const req = {
    user: {
      id: 991001,
      business_id: BIZ_A,
      username: 'multitax_tester',
      role: 'Admin',
      ...options.user,
    },
    businessId: options.businessId || options.user?.business_id || BIZ_A,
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

async function setupBusinesses() {
  for (const [bizId, name] of [
    [BIZ_A, 'MultiTax Biz A'],
    [BIZ_B, 'MultiTax Biz B'],
  ]) {
    await db.execute(
      `INSERT INTO businesses (business_id, company_name, status, module_quick_sale, module_smart_ordering)
       VALUES (?, ?, 'Active', 1, 1)
       ON DUPLICATE KEY UPDATE company_name = VALUES(company_name), status = 'Active'`,
      [bizId, name]
    );
  }
  await db.execute(
    `INSERT INTO settings (business_id, setting_key, setting_value)
     VALUES (?, 'tax_percentage', '6')
     ON DUPLICATE KEY UPDATE setting_value = '6'`,
    [BIZ_A]
  );
  await db.execute(
    `INSERT INTO settings (business_id, setting_key, setting_value)
     VALUES (?, 'tax_percentage', '5')
     ON DUPLICATE KEY UPDATE setting_value = '5'`,
    [BIZ_B]
  );
}

async function cleanupTestTenants() {
  for (const biz of [BIZ_A, BIZ_B]) {
    const [orderRows] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [biz]).catch(() => [[]]);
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
    await db.execute('DELETE FROM sales_coupon_details WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM order_refunds WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM orders WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM product_sync_tracking WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM products WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM categories WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute(
      'DELETE tgt FROM tax_group_taxes tgt INNER JOIN tax_groups tg ON tg.id = tgt.tax_group_id WHERE tg.business_id = ?',
      [biz]
    ).catch(() => {});
    await db.execute('DELETE FROM tax_groups WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM taxes WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM coupons WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM cash_float_transactions WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM terminals WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM settings WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM businesses WHERE business_id = ?', [biz]).catch(() => {});
  }
}

async function testPureMultiTaxMath() {
  console.log('1️⃣  Testing pure computeOrderTotals multi-tax + discounts + coupons...');

  // Cart-level 4-tax Tax Group:
  // CGST 2.5% + SGST 2.5% + Service 10% + Luxury 8% = 23% total
  // Item A: Rs 200, Item B: Rs 100 -> Subtotal Rs 300
  // Normal discount Rs 30 + before_gst Discount coupon Rs 30 = total pre-tax discount Rs 60 -> taxable Rs 240
  const cartTaxGroup = {
    id: 10,
    name: 'Full Dining 4-Tax',
    status: 'Active',
    total_percentage: 23,
    taxes: [
      { id: 1, name: 'CGST', percentage: 2.5, status: 'Active' },
      { id: 2, name: 'SGST', percentage: 2.5, status: 'Active' },
      { id: 3, name: 'Service Tax', percentage: 10, status: 'Active' },
      { id: 4, name: 'Luxury Tax', percentage: 8, status: 'Active' },
    ],
  };

  const items = [
    { product_id: 1, line_subtotal: 200 },
    { product_id: 2, line_subtotal: 100 },
  ];

  const beforeRes = computeOrderTotals({
    subtotal: 300,
    normalDiscountType: 'fixed',
    normalDiscountValue: 30,
    normalDiscountAmountOverride: 30,
    taxPercentage: 5,
    taxGroup: cartTaxGroup,
    coupon: { coupon_type: 'Discount', discount_type: 'fixed', discount_value: 30 },
    items,
  });

  approxEq(beforeRes.taxable_subtotal, 240, 'before_gst taxable_subtotal');
  approxEq(beforeRes.tax_amount, 55.2, 'before_gst cart multi-tax total (23% of 240)');
  approxEq(beforeRes.grand_total, 295.2, 'before_gst grand_total');
  assert.strictEqual(beforeRes.tax_breakdown.length, 4, '4 distinct tax components');
  const byName = Object.fromEntries(beforeRes.tax_breakdown.map((t) => [t.name, t.tax_amount]));
  approxEq(byName.CGST, 6.0, 'CGST before_gst');
  approxEq(byName.SGST, 6.0, 'SGST before_gst');
  approxEq(byName['Service Tax'], 24.0, 'Service Tax before_gst');
  approxEq(byName['Luxury Tax'], 19.2, 'Luxury Tax before_gst');

  // After-GST Voucher coupon Rs 30 MUST NOT reduce taxable amount:
  // Taxable = 270 -> CGST 6.75 + SGST 6.75 + Service 27.00 + Luxury 21.60 = 62.10 -> Incl GST 332.10 -> minus Rs 30 = 302.10
  const afterRes = computeOrderTotals({
    subtotal: 300,
    normalDiscountType: 'fixed',
    normalDiscountValue: 30,
    normalDiscountAmountOverride: 30,
    taxPercentage: 5,
    taxGroup: cartTaxGroup,
    coupon: { coupon_type: 'Voucher', discount_type: 'fixed', discount_value: 30 },
    items,
  });
  approxEq(afterRes.taxable_subtotal, 270, 'after_gst taxable_subtotal');
  approxEq(afterRes.tax_amount, 62.1, 'after_gst tax_amount');
  approxEq(afterRes.grand_total, 302.1, 'after_gst grand_total');

  // Fallback without active Tax Group uses business taxPercentage
  const fallbackRes = computeOrderTotals({
    subtotal: 200,
    taxPercentage: 6,
    taxGroup: null,
    items: [{ product_id: 1, line_subtotal: 200 }],
  });
  approxEq(fallbackRes.tax_amount, 12.0, 'fallback tax_amount');
  approxEq(fallbackRes.tax_percentage, 6.0, 'fallback tax_percentage');

  console.log('   ✅ Pure computeOrderTotals business/cart multi-tax assertions passed.');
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

    // Verify product-level tax_group_id was completely removed from schema
    const [prodCols] = await db.execute(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'tax_group_id'`
    );
    assert.strictEqual(prodCols.length, 0, 'products.tax_group_id must not exist');
    const [oiCols] = await db.execute(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items' AND COLUMN_NAME IN ('tax_group_id','tax_group_name')`
    );
    assert.strictEqual(oiCols.length, 0, 'order_items.tax_group_id/name must not exist');

    await testPureMultiTaxMath();

    await cleanupTestTenants();
    await setupBusinesses();

    console.log('2️⃣  Testing Tax & Tax Group CRUD + Multi-Tenant Isolation...');
    // Create 4 individual taxes in Biz A
    const cgstRes = await runCall(taxController.createTax, { body: { name: 'CGST', percentage: 2.5 } });
    const sgstRes = await runCall(taxController.createTax, { body: { name: 'SGST', percentage: 2.5 } });
    const svcRes = await runCall(taxController.createTax, { body: { name: 'Service Tax', percentage: 5 } });
    const luxRes = await runCall(taxController.createTax, { body: { name: 'Luxury Tax', percentage: 8 } });
    assert.strictEqual(cgstRes.statusCode, 201);
    assert.strictEqual(sgstRes.statusCode, 201);
    assert.strictEqual(svcRes.statusCode, 201);
    assert.strictEqual(luxRes.statusCode, 201);

    const cgstId = cgstRes.data.tax.id;
    const sgstId = sgstRes.data.tax.id;
    const svcId = svcRes.data.tax.id;
    const luxId = luxRes.data.tax.id;

    // Duplicate tax name rejected
    const dupTaxRes = await runCall(taxController.createTax, { body: { name: 'cgst', percentage: 5 } });
    assert.strictEqual(dupTaxRes.statusCode, 409, 'Duplicate tax name must return 409');

    // Create 2 tax groups in Biz A: 3-tax cart group (10%) & 2-tax group (13%)
    const gstGrpRes = await runCall(taxController.createTaxGroup, {
      body: { name: 'Special 3-Tax GST', tax_ids: [cgstId, sgstId, svcId] },
    });
    const luxGrpRes = await runCall(taxController.createTaxGroup, {
      body: { name: 'Luxury Dining', tax_ids: [svcId, luxId] },
    });
    assert.strictEqual(gstGrpRes.statusCode, 201);
    assert.strictEqual(luxGrpRes.statusCode, 201);
    const gstGroupId = gstGrpRes.data.tax_group.id;
    approxEq(gstGrpRes.data.tax_group.total_percentage, 10.0);
    approxEq(luxGrpRes.data.tax_group.total_percentage, 13.0);

    // Cross-tenant isolation: Biz B cannot see Biz A taxes or groups, nor create group using Biz A tax IDs
    const bizBList = await runCall(taxController.getTaxesAndGroups, {
      user: { business_id: BIZ_B },
      businessId: BIZ_B,
    });
    assert.strictEqual(bizBList.data.taxes.length, 0);
    assert.strictEqual(bizBList.data.tax_groups.length, 0);
    const crossGroupAttempt = await runCall(taxController.createTaxGroup, {
      user: { business_id: BIZ_B },
      businessId: BIZ_B,
      body: { name: 'Hijack', tax_ids: [cgstId] },
    });
    assert.strictEqual(crossGroupAttempt.statusCode, 400, 'Cross-business tax_id injection must fail');

    console.log('   ✅ Tax CRUD & business_id isolation passed.');

    console.log('3️⃣  Testing Business Active Tax Group Selection, Sync Settings & Smart Ordering...');
    const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
    const defLocA = await getDefaultLocationForBusiness(BIZ_A, db);
    const [catRes] = await db.execute(
      `INSERT INTO categories (business_id, name) VALUES (?, 'Mains')`,
      [BIZ_A]
    );
    const categoryId = catRes.insertId;
    await db.execute(
      `INSERT INTO category_locations (business_id, category_id, location_id, status, display_order) VALUES (?, ?, ?, 'Active', 0)`,
      [BIZ_A, categoryId, defLocA.id]
    );

    const pizzaAdd = await runCall(productController.addProduct, {
      body: { name: 'Margherita Pizza', category_id: categoryId, price: 200, status: 'Active' },
    });
    const steakAdd = await runCall(productController.addProduct, {
      body: { name: 'Wagyu Steak', category_id: categoryId, price: 100, status: 'Active' },
    });
    const waterAdd = await runCall(productController.addProduct, {
      body: { name: 'Spring Water', category_id: categoryId, price: 50, status: 'Active' },
    });
    assert.strictEqual(pizzaAdd.statusCode, 201);
    assert.strictEqual(steakAdd.statusCode, 201);
    assert.strictEqual(waterAdd.statusCode, 201);
    const pizzaId = pizzaAdd.data.product.id;
    const steakId = steakAdd.data.product.id;
    const waterId = waterAdd.data.product.id;

    // Activate Special 3-Tax GST at the Business / Cart level
    const actRes = await runCall(taxController.setActiveTaxGroup, {
      body: { tax_group_id: gstGroupId },
    });
    assert.strictEqual(actRes.statusCode, 200);
    assert.strictEqual(actRes.data.active_tax_group_id, gstGroupId);
    assert.strictEqual(actRes.data.active_tax_group.taxes.length, 3);

    // Settings Sync & Smart Ordering return taxes, tax_groups, active_tax_group_id & active_tax_group
    const syncRes = await runCall(settingsController.syncSettings, {});
    assert.strictEqual(syncRes.statusCode, 200);
    assert.strictEqual(syncRes.data.taxes.length, 4);
    assert.strictEqual(syncRes.data.tax_groups.length, 2);
    assert.strictEqual(syncRes.data.active_tax_group_id, gstGroupId);
    assert.strictEqual(syncRes.data.active_tax_group.name, 'Special 3-Tax GST');

    // Products no longer carry product-level tax_group_id
    const prodListRes = await runCall(productController.getProducts, {});
    const syncedPizza = prodListRes.data.products.find((p) => p.id === pizzaId);
    assert.strictEqual(syncedPizza.tax_group_id, undefined);
    const smartProdRes = await runCall(smartOrderController.getSmartOrderProducts, { query: { business_id: BIZ_A } });
    const smartSteak = smartProdRes.data.products.find((p) => p.id === steakId);
    assert.strictEqual(smartSteak.tax_group_id, undefined);

    const smartCfgRes = await runCall(smartOrderController.getSmartOrderCartConfig, { query: { business_id: BIZ_A } });
    assert.strictEqual(smartCfgRes.statusCode, 200);
    assert.strictEqual(smartCfgRes.data.active_tax_group_id, gstGroupId);
    assert.strictEqual(smartCfgRes.data.active_tax_group.taxes.length, 3);

    console.log('   ✅ Business Active Tax Group Sync & Smart Ordering config passed.');

    console.log('4️⃣  Testing Cart-Level Multi-Tax Order, Pre-Tax Discount/Coupon & IMMUTABLE Refund Snapshots...');
    const [termRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
       VALUES (?, 'T91 Main', 'T91-01', 'Primary', 'Active', 0)`,
      [BIZ_A]
    );
    const terminalId = termRes.insertId;
    await db.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, opening_float, status
       ) VALUES ('SHIFT-T91-001', ?, ?, 'T91 Main', 'Primary', 991001, 'multitax_tester', 1000.00, 'Open')`,
      [BIZ_A, terminalId]
    );

    const discCoupRes = await runCall(couponController.createCoupon, {
      body: {
        coupon_name: 'MultiTax Deal',
        coupon_code: 'MTDEAL30',
        coupon_type: 'Discount',
        discount_type: 'fixed',
        discount_value: 30,
        min_purchase_amount: 10,
        min_quantity: 1,
        total_quantity: 20,
        start_date: '2025-01-01',
        end_date: '2028-12-31',
        start_time: '00:00:00',
        end_time: '23:59:59',
        status: 'Active',
      },
    });
    assert.strictEqual(discCoupRes.statusCode, 201);
    const discCouponId = discCoupRes.data.coupon.id;

    // Order with 2x Pizza (400) + 1x Steak (100) + 2x Water (100) => Subtotal = 600
    // All products in cart use Biz A's active 3-tax group (CGST 2.5% + SGST 2.5% + Service Tax 5% = 10%)
    // Normal Disc = 30, Discount Coupon = 30 => Pre-tax disc = 60 => Taxable Subtotal = 540 (10% discount across each line!)
    // Total Tax = 54.00 (CGST 13.50 + SGST 13.50 + Service Tax 27.00), Grand Total = 540 + 54 = 594.00
    // Per item:
    //   2x Pizza (taxable 360 -> 180 each): CGST 9.00, SGST 9.00, Service 18.00 => 36.00 (18.00 per pizza!)
    //   1x Steak (taxable 90): CGST 2.25, SGST 2.25, Service 4.50 => 9.00
    //   2x Water (taxable 90): CGST 2.25, SGST 2.25, Service 4.50 => 9.00
    const orderRes = await runCall(createOrder, {
      body: {
        order_type: 'QuickSale',
        order_status: 'Completed',
        payment_method: 'Cash',
        terminal_id: terminalId,
        items: [
          { product_id: pizzaId, product_name: 'Margherita Pizza', quantity: 2, price: 200 },
          { product_id: steakId, product_name: 'Wagyu Steak', quantity: 1, price: 100 },
          { product_id: waterId, product_name: 'Spring Water', quantity: 2, price: 50 },
        ],
        discount_type: 'fixed',
        discount_value: 30,
        tax_percentage: 6,
        tax_group_id: gstGroupId,
        coupon_id: discCouponId,
        coupon_code: 'MTDEAL30',
      },
    });
    assert.strictEqual(orderRes.statusCode, 201, `Order create failed: ${JSON.stringify(orderRes.data)}`);
    const orderId = orderRes.data.order_id;
    approxEq(orderRes.data.order.subtotal, 600);
    approxEq(orderRes.data.order.discount_amount, 30);
    approxEq(orderRes.data.order.coupon_discount_amount, 30);
    approxEq(orderRes.data.order.tax_amount, 54.0);
    approxEq(orderRes.data.order.grand_total, 594.0);
    assert.strictEqual(orderRes.data.order.tax_group_id, gstGroupId);
    assert.strictEqual(orderRes.data.order.tax_group_name, 'Special 3-Tax GST');

    const fetchedOrderRes = await runCall(getOrderById, { params: { id: orderId } });
    const fetchedOrder = fetchedOrderRes.data.order;
    assert.strictEqual(fetchedOrder.tax_breakdown.length, 3, '3 distinct tax lines stored on order');
    const pizzaItemRow = fetchedOrder.items.find((i) => i.product_id === pizzaId);
    const steakItemRow = fetchedOrder.items.find((i) => i.product_id === steakId);
    assert(pizzaItemRow.tax_breakdown && pizzaItemRow.tax_breakdown.taxes.length === 3, 'Pizza item snapshot stored');

    // CRITICAL TEST: Mutate ALL business tax rates, delete Service Tax, and clear Active Tax Group AFTER order placement!
    await runCall(taxController.updateTax, { params: { id: cgstId }, body: { percentage: 12.0 } });
    await runCall(taxController.deleteTax, { params: { id: svcId } });
    await runCall(taxController.setActiveTaxGroup, { body: { tax_group_id: null } });
    await db.execute(
      `UPDATE settings SET setting_value = '18' WHERE business_id = ? AND setting_key = 'tax_percentage'`,
      [BIZ_A]
    );

    // Refund Step 1: Refund 1 of 2 Pizzas -> MUST use original 2.5% CGST (4.50) + 2.5% SGST (4.50) + deleted 5% Service (9.00) = 18.00!
    const ref1Res = await runCall(processRefund, {
      params: { id: orderId },
      body: {
        refund_type: 'Partial',
        refund_reason: 'Customer Request',
        refund_payment_method: 'Cash',
        terminal_id: terminalId,
        items: [{ order_item_id: pizzaItemRow.id, refund_quantity: 1 }],
      },
    });
    assert.strictEqual(ref1Res.statusCode, 201, `Refund 1 failed: ${JSON.stringify(ref1Res.data)}`);
    approxEq(ref1Res.data.refund.refund_tax_amount, 18.0, 'Refund 1 must use stored 3-tax snapshot');
    approxEq(ref1Res.data.refund.refund_total_amount, 198.0, 'Refund 1 total (200 - 20 + 18)');
    const ref1Map = Object.fromEntries(
      ref1Res.data.refund.refund_tax_breakdown.map((t) => [t.name, t.tax_amount])
    );
    approxEq(ref1Map.CGST, 4.5, 'Refund 1 CGST strictly 2.5% -> 4.50');
    approxEq(ref1Map.SGST, 4.5, 'Refund 1 SGST strictly 2.5% -> 4.50');
    approxEq(ref1Map['Service Tax'], 9.0, 'Refund 1 deleted Service Tax strictly 5% -> 9.00');

    // Refund Step 2: Refund remaining 1 Pizza + 1 Steak (leaving only 2x Water worth Rs 100, taxable Rs 90, tax Rs 9.00)
    const ref2Res = await runCall(processRefund, {
      params: { id: orderId },
      body: {
        refund_type: 'Partial',
        refund_reason: 'Damaged',
        refund_payment_method: 'Cash',
        terminal_id: terminalId,
        items: [
          { order_item_id: pizzaItemRow.id, refund_quantity: 1 },
          { order_item_id: steakItemRow.id, refund_quantity: 1 },
        ],
      },
    });
    assert.strictEqual(ref2Res.statusCode, 201, `Refund 2 failed: ${JSON.stringify(ref2Res.data)}`);
    approxEq(ref2Res.data.refund.refund_tax_amount, 27.0, 'Refund 2 tax = 18.00 + 9.00');

    const afterRef2Ord = await runCall(getRefundableOrder, { params: { id: orderId } });
    approxEq(afterRef2Ord.data.order.remaining_summary.tax_amount, 9.0, 'Only Water 10% tax (9.00) remains');
    const remByName = Object.fromEntries(
      afterRef2Ord.data.order.remaining_tax_breakdown.map((t) => [t.name, t.tax_amount])
    );
    approxEq(remByName.CGST, 2.25);
    approxEq(remByName.SGST, 2.25);
    approxEq(remByName['Service Tax'], 4.5);

    console.log('   ✅ Immutable refund snapshot isolation passed even after tax edit, delete & active group clear.');

    console.log('5️⃣  Testing Reports & Z-Report Revenue Multi-Tax Aggregation...');
    const [ordRows] = await db.execute(
      `SELECT o.*, scd.coupon_name AS scd_coupon_name, scd.coupon_code AS scd_coupon_code, scd.coupon_type AS scd_coupon_type
       FROM orders o LEFT JOIN sales_coupon_details scd ON scd.sale_id = o.id
       WHERE o.business_id = ?`,
      [BIZ_A]
    );
    const zRev = computeZReportRevenueFromOrders(ordRows);
    approxEq(zRev.gross_sales, 100.0, 'Z-report remaining gross_sales (only 2x Water)');
    approxEq(zRev.discount, 5.0, 'Z-report remaining discount (Water share of 30)');
    approxEq(zRev.coupons, 5.0, 'Z-report remaining coupon (Water share of 30)');
    approxEq(zRev.gst, 9.0, 'Z-report remaining GST matches Water tax');
    approxEq(zRev.net_sales, 90.0);
    approxEq(zRev.total_collection, 99.0);
    assert.strictEqual(zRev.tax_breakdown.length, 3);
    const zByName = Object.fromEntries(zRev.tax_breakdown.map((t) => [t.name, t.tax_amount]));
    approxEq(zByName.CGST, 2.25);
    approxEq(zByName.SGST, 2.25);
    approxEq(zByName['Service Tax'], 4.5);

    // Test mergeZReportRevenues across two shifts with multi-tax breakdowns
    const merged = mergeZReportRevenues([
      {
        gross_sales: 200,
        discount: 0,
        coupons: 0,
        gst: 10,
        tax_breakdown: [
          { tax_id: 1, name: 'CGST', percentage: 2.5, tax_amount: 5 },
          { tax_id: 2, name: 'SGST', percentage: 2.5, tax_amount: 5 },
        ],
      },
      {
        gross_sales: 100,
        discount: 0,
        coupons: 0,
        gst: 18,
        tax_breakdown: [
          { tax_id: 1, name: 'CGST', percentage: 2.5, tax_amount: 2.5 },
          { tax_id: 3, name: 'Service Tax', percentage: 15.5, tax_amount: 15.5 },
        ],
      },
    ]);
    approxEq(merged.gst, 28);
    const mergedMap = Object.fromEntries(merged.tax_breakdown.map((t) => [t.name, t.tax_amount]));
    approxEq(mergedMap.CGST, 7.5);
    approxEq(mergedMap.SGST, 5.0);
    approxEq(mergedMap['Service Tax'], 15.5);

    console.log('   ✅ Z-Report & mergeZReportRevenues multi-tax assertions passed.');
    console.log('\n🎉 ALL MULTI-TAX BACKEND INTEGRATION TESTS PASSED!');
  } finally {
    await cleanupTestTenants();
    await db.end();
  }
}

main().catch((err) => {
  console.error('❌ Multi-tax test failed:', err);
  process.exit(1);
});
