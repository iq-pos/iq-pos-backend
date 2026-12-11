/**
 * Backend Integration & Unit Tests for Multi-Coupon Application:
 * - Multiple distinct coupons & same-coupon quantity stacking (Before-GST, After-GST, Mixed)
 * - QuickSale Completed & Dine-In KitchenIn -> getActiveOrderByTable -> Completed
 * - sales_coupon_details multi-row persistence (no uq_sale_coupon limit) + atomic redeemed_quantity
 * - Proportional refund with mixed Before-GST + After-GST coupons
 * - Shift Z-Report & Today's Report anti-double-counting under multi-row SQL join
 */

const assert = require('assert');
const db = require('../config/db');
const { ensureCouponSchema } = require('../config/ensureSchema');
const {
  computeOrderTotals,
  evaluateCouponEligibility,
} = require('../utils/couponValidator');
const {
  createCoupon,
  validateCoupon,
} = require('../controllers/couponController');
const {
  createOrder,
  getOrderById,
  updateOrderStatus,
  getActiveOrderByTable,
  getRefundableOrder,
  processRefund,
} = require('../controllers/orderController');
const { getTodaysReport } = require('../controllers/reportController');
const { computeShiftMetrics } = require('../controllers/cashFloatController');

const TEST_BIZ = 'MC9';

function approxEq(actual, expected, msg) {
  assert(
    Math.abs(Number(actual) - Number(expected)) <= 0.015,
    `${msg || 'Expected equality'}: got ${actual}, expected ${expected}`
  );
}

function mockReqRes({ body = {}, query = {}, params = {}, user = {}, headers = {} } = {}) {
  const req = {
    body,
    query,
    params,
    headers,
    businessId: TEST_BIZ,
    user: { id: 999001, username: 'mc9_tester', role: 'Admin', business_id: TEST_BIZ, ...user },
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

function formatYmd(dt) {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function cleanup() {
  const [ordRows] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [TEST_BIZ]).catch(() => [[]]);
  const ids = ordRows.map((r) => r.id);
  if (ids.length > 0) {
    const ph = ids.map(() => '?').join(',');
    await db.execute(`DELETE FROM sales_coupon_details WHERE sale_id IN (${ph})`, ids).catch(() => {});
    await db.execute(`DELETE FROM order_refunds WHERE order_id IN (${ph})`, ids).catch(() => {});
    await db.execute(`DELETE FROM order_payments WHERE order_id IN (${ph})`, ids).catch(() => {});
    await db.execute(`DELETE FROM kitchen_tickets WHERE order_id IN (${ph})`, ids).catch(() => {});
    await db.execute(`DELETE FROM order_items WHERE order_id IN (${ph})`, ids).catch(() => {});
  }
  await db.execute('DELETE FROM sales_coupon_details WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM orders WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM coupons WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM tables WHERE table_name = ?', ['MC9-T1']).catch(() => {});
  await db.execute('DELETE FROM floors WHERE name = ?', ['MC9 Floor']).catch(() => {});
  await db.execute('DELETE FROM terminals WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM settings WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM businesses WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
}

async function runTests() {
  await cleanup();
  await ensureCouponSchema();

  try {
    // Seed tenant MC9
    await db.execute(
      `INSERT INTO businesses (business_id, company_name, status, module_quick_sale, module_smart_ordering)
       VALUES (?, 'MultiCoupon Biz', 'Active', 1, 1)
       ON DUPLICATE KEY UPDATE company_name = VALUES(company_name), status = 'Active'`,
      [TEST_BIZ]
    );
    await db.execute(
      `INSERT INTO settings (business_id, setting_key, setting_value)
       VALUES (?, 'tax_percentage', '5'), (?, 'round_off_enabled', '0')
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [TEST_BIZ, TEST_BIZ]
    );
    const [termRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_type) VALUES (?, 'MC9 Primary', 'Primary')`,
      [TEST_BIZ]
    );
    const termId = termRes.insertId;
    const [shiftRes] = await db.execute(
      `INSERT INTO cash_shifts (shift_number, business_id, terminal_id, terminal_name, terminal_type, opened_by_user_id, opened_by_username, opening_float, status)
       VALUES ('SHIFT-MC9-1', ?, ?, 'MC9 Primary', 'Primary', 999001, 'mc9_tester', 500.00, 'Open')`,
      [TEST_BIZ, termId]
    );
    const shiftId = shiftRes.insertId;
    const [floorRes] = await db.execute(`INSERT INTO floors (business_id, name) VALUES (?, 'MC9 Floor')`, [TEST_BIZ]).catch(async () => {
      return db.execute(`INSERT INTO floors (name) VALUES ('MC9 Floor')`);
    });
    const floorId = floorRes.insertId;
    const [tableRes] = await db.execute(
      `INSERT INTO tables (business_id, floor_id, table_name, status) VALUES (?, ?, 'MC9-T1', 'Available')`,
      [TEST_BIZ, floorId]
    ).catch(async () => {
      return db.execute(`INSERT INTO tables (floor_id, table_name, status) VALUES (?, 'MC9-T1', 'Available')`, [floorId]);
    });
    const tableId = tableRes.insertId;

    const today = new Date();
    const startDate = formatYmd(new Date(today.getTime() - 86400000));
    const endDate = formatYmd(new Date(today.getTime() + 7 * 86400000));
    const todayStr = formatYmd(today);

    async function seed(payload) {
      const { req, res } = mockReqRes({
        body: {
          min_purchase_amount: 0,
          min_quantity: 1,
          total_quantity: 10,
          start_date: startDate,
          end_date: endDate,
          start_time: '00:00:00',
          end_time: '23:59:59',
          status: 'Active',
          ...payload,
        },
      });
      await createCoupon(req, res);
      assert.strictEqual(res.statusCode, 201, JSON.stringify(res.data));
      return res.data.coupon;
    }

    const cDisc100 = await seed({
      coupon_name: 'Diwali Offer',
      coupon_code: 'MC9DISC100',
      coupon_type: 'Discount',
      discount_type: 'fixed',
      discount_value: 100,
    });
    const cDisc25 = await seed({
      coupon_name: 'Mini Saver',
      coupon_code: 'MC9DISC25',
      coupon_type: 'Discount',
      discount_type: 'fixed',
      discount_value: 25,
      total_quantity: 3,
    });
    const cPromo50 = await seed({
      coupon_name: 'Super Promo',
      coupon_code: 'MC9PROMO50',
      coupon_type: 'Promo Code',
      discount_type: 'fixed',
      discount_value: 50,
    });

    // 1. Pure math: mixed Before-GST + quantity=2 After-GST
    {
      const totals = computeOrderTotals({
        subtotal: 1000,
        normalDiscountType: 'none',
        taxPercentage: 5,
        coupons: [
          { coupon: cDisc100, quantity: 1 },
          { coupon: cPromo50, quantity: 2 },
        ],
      });
      assert.strictEqual(totals.coupon_before_gst_amount, 100);
      assert.strictEqual(totals.coupon_after_gst_amount, 100);
      assert.strictEqual(totals.coupon_discount_amount, 200);
      assert.strictEqual(totals.deduction_mode, 'mixed');
      assert.strictEqual(totals.taxable_subtotal, 900);
      assert.strictEqual(totals.tax_amount, 45);
      assert.strictEqual(totals.total_including_gst, 945);
      assert.strictEqual(totals.grand_total, 845);

      const qtyOverflow = evaluateCouponEligibility({
        coupon: cDisc25,
        subtotal: 1000,
        totalQuantity: 1,
        quantity: 4,
      });
      assert.strictEqual(qtyOverflow.ok, false);
      assert.strictEqual(qtyOverflow.error_code, 'COUPON_QUANTITY_EXCEEDED');

      const capOverflow = evaluateCouponEligibility({
        coupon: cDisc100,
        subtotal: 150,
        totalQuantity: 1,
        normalDiscountAmount: 20,
        otherCouponsDiscountAmount: 50,
        quantity: 1,
      });
      assert.strictEqual(capOverflow.ok, false);
      assert.strictEqual(capOverflow.error_code, 'EXCEEDS_REMAINING_AFTER_DISCOUNT');
    }
    console.log('✓ Case 1 passed: Pure multi-coupon mixed math & quantity/cap validation.');

    // 2. Validate endpoint with existing_coupons + quantity
    {
      const { req, res } = mockReqRes({
        body: {
          coupon_id: cPromo50.id,
          coupon_code: cPromo50.coupon_code,
          quantity: 2,
          existing_coupons: [{ coupon_id: cDisc100.id, quantity: 1 }],
          subtotal: 1000,
          total_quantity: 2,
          tax_percentage: 5,
        },
      });
      await validateCoupon(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.pricing.deduction_mode, 'mixed');
      approxEq(res.data.pricing.grand_total, 845);

      const badQty = mockReqRes({
        body: {
          coupon_id: cDisc25.id,
          quantity: 4,
          subtotal: 500,
          total_quantity: 1,
        },
      });
      await validateCoupon(badQty.req, badQty.res);
      assert.strictEqual(badQty.res.statusCode, 409);
      assert.strictEqual(badQty.res.data.error_code, 'COUPON_QUANTITY_EXCEEDED');
    }
    console.log('✓ Case 2 passed: /api/coupons/validate multi-coupon & quantity bounds.');

    // 3. QuickSale Completed order with 3 total coupons (cDisc100 x1 + cPromo50 x2)
    let quickOrderId;
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: termId,
          shift_id: shiftId,
          items: [{ product_id: null, product_name: 'Combo Platter', quantity: 2, price: 500 }],
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: 'Cash',
          coupons: [
            { coupon_id: cDisc100.id, quantity: 1 },
            { coupon_id: cPromo50.id, quantity: 2 },
          ],
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201, JSON.stringify(res.data));
      quickOrderId = res.data.order_id;
      assert.strictEqual(res.data.coupon_before_gst_amount, 100);
      assert.strictEqual(res.data.coupon_after_gst_amount, 100);
      assert.strictEqual(res.data.coupon_discount_amount, 200);
      assert.strictEqual(res.data.coupon_deduction_mode, 'mixed');
      approxEq(res.data.grand_total, 845);
      assert.strictEqual(res.data.applied_coupons.length, 2);

      const [snaps] = await db.execute(
        'SELECT * FROM sales_coupon_details WHERE sale_id = ? ORDER BY id ASC',
        [quickOrderId]
      );
      assert.strictEqual(snaps.length, 2);
      assert.strictEqual(Number(snaps[0].quantity), 1);
      assert.strictEqual(Number(snaps[1].quantity), 2);
      approxEq(snaps[1].actual_discount_amount, 100);

      const [cRows] = await db.execute(
        'SELECT id, redeemed_quantity FROM coupons WHERE id IN (?, ?)',
        [cDisc100.id, cPromo50.id]
      );
      const redeemedMap = new Map(cRows.map((r) => [r.id, r.redeemed_quantity]));
      assert.strictEqual(redeemedMap.get(cDisc100.id), 1);
      assert.strictEqual(redeemedMap.get(cPromo50.id), 2);
    }
    console.log('✓ Case 3 passed: QuickSale Completed persists multiple sales_coupon_details & decrements stock by quantity.');

    // 4. Dine-In KitchenIn staging -> getActiveOrderByTable -> Complete with 3 distinct coupons
    let dineOrderId;
    {
      const ki = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: termId,
          shift_id: shiftId,
          floor_id: floorId,
          floor_name: 'MC9 Floor',
          table_id: tableId,
          table_name: 'MC9-T1',
          order_type: 'DineIn',
          order_status: 'KitchenIn',
          items: [{ product_id: null, product_name: 'Family Meal', quantity: 2, price: 500 }],
          coupons: [
            { coupon_id: cDisc100.id, quantity: 1 },
            { coupon_id: cDisc25.id, quantity: 2 },
            { coupon_id: cPromo50.id, quantity: 1 },
          ],
        },
      });
      await createOrder(ki.req, ki.res);
      assert.strictEqual(ki.res.statusCode, 201, JSON.stringify(ki.res.data));
      dineOrderId = ki.res.data.order_id;
      assert.strictEqual(ki.res.data.applied_coupons.length, 3);
      // Before-GST: 100 + 2*25 = 150 -> taxable 850 -> tax 42.5 -> incl 892.5 -> After-GST 50 -> 842.50
      approxEq(ki.res.data.grand_total, 842.50);

      // Reopen via getActiveOrderByTable
      const active = mockReqRes({ params: { tableId: String(tableId) } });
      await getActiveOrderByTable(active.req, active.res);
      assert.strictEqual(active.res.statusCode, 200);
      assert.strictEqual(active.res.data.order.applied_coupons.length, 3);

      // Complete via updateOrderStatus
      const comp = mockReqRes({
        params: { id: String(dineOrderId) },
        body: {
          order_status: 'Completed',
          payment_method: 'Cash',
          terminal_id: termId,
          shift_id: shiftId,
          coupons: [
            { coupon_id: cDisc100.id, quantity: 1 },
            { coupon_id: cDisc25.id, quantity: 2 },
            { coupon_id: cPromo50.id, quantity: 1 },
          ],
        },
      });
      await updateOrderStatus(comp.req, comp.res);
      assert.strictEqual(comp.res.statusCode, 200, JSON.stringify(comp.res.data));
      assert.strictEqual(comp.res.data.applied_coupons.length, 3);
      approxEq(comp.res.data.grand_total, 842.50);

      const [snaps] = await db.execute(
        'SELECT * FROM sales_coupon_details WHERE sale_id = ? ORDER BY id ASC',
        [dineOrderId]
      );
      assert.strictEqual(snaps.length, 3);
    }
    console.log('✓ Case 4 passed: Dine-In multi-coupon KitchenIn -> getActiveOrderByTable -> Completed lifecycle.');

    // 5. Proportional 50% refund on mixed multi-coupon QuickSale order
    {
      const getRef = mockReqRes({ params: { id: String(quickOrderId) } });
      await getRefundableOrder(getRef.req, getRef.res);
      assert.strictEqual(getRef.res.statusCode, 200);
      const itemId = getRef.res.data.order.items[0].id;

      const part = mockReqRes({
        params: { id: String(quickOrderId) },
        body: {
          terminal_id: termId,
          refund_type: 'Partial',
          refund_reason: 'Half refund test',
          refund_payment_method: 'Cash',
          items: [{ order_item_id: itemId, refund_quantity: 1 }],
        },
      });
      await processRefund(part.req, part.res);
      assert.strictEqual(part.res.statusCode, 201, JSON.stringify(part.res.data));
      approxEq(part.res.data.refund.refund_total_amount, 422.50);
      approxEq(part.res.data.refund.remaining_summary.subtotal, 500);
      approxEq(part.res.data.refund.remaining_summary.coupon_amount, 100);
      approxEq(part.res.data.refund.remaining_summary.taxable_subtotal, 450);
      approxEq(part.res.data.refund.remaining_summary.tax_amount, 22.50);
      approxEq(part.res.data.refund.remaining_summary.final_total, 422.50);
      assert.strictEqual(part.res.data.refund.applied_coupons.length, 2);
    }
    console.log('✓ Case 5 passed: Partial refund on mixed multi-coupon order preserves exact split math.');

    // 6. Report & Shift Z-Report anti-double-counting under multi-row SQL join
    {
      const metrics = await computeShiftMetrics(db, {
        id: shiftId,
        business_id: TEST_BIZ,
        opening_float: 500,
        opened_at: new Date(today.getTime() - 3600000),
      });
      const z = metrics.z_report_revenue;
      // Order 1 remaining: gross 500, coupon 100 (50 disc + 50 promo), tax 22.5, total 422.5
      // Order 2: gross 1000, coupon 200 (150 disc + 50 promo), tax 42.5, total 842.5
      // Expected total: gross 1500, coupon 300, tax 65.0, netSales 1200, totalCollection 1265.0
      approxEq(z.gross_sales, 1500, 'Z gross_sales must not double count');
      approxEq(z.coupons, 300, 'Z coupons total');
      approxEq(z.coupon_breakdown.total_coupon_discount, 200, 'Discount bucket total');
      approxEq(z.coupon_breakdown.total_coupon_promo_code, 100, 'Promo Code bucket total');
      approxEq(z.gst, 65.0, 'Z GST must not double count');
      approxEq(z.net_sales, 1200, 'Z net_sales');
      approxEq(z.total_collection, 1265.0, 'Z total_collection');

      const repReq = mockReqRes({ query: { date: todayStr, start_date: todayStr, end_date: todayStr } });
      await getTodaysReport(repReq.req, repReq.res);
      assert.strictEqual(repReq.res.statusCode, 200);
      const repSummary = repReq.res.data.summary;
      assert(repSummary && repSummary.z_report_revenue, 'Today report must include summary.z_report_revenue');
      approxEq(repSummary.z_report_revenue.gross_sales, 1500);
      approxEq(repSummary.z_report_revenue.gst, 65.0);
      approxEq(repSummary.z_report_revenue.total_collection, 1265.0);
      approxEq(repSummary.total_collection, 1265.0);
      approxEq(repSummary.z_report_revenue.coupons, 300);
      approxEq(repSummary.z_report_revenue.coupon_breakdown.total_coupon_discount, 200);
      approxEq(repSummary.z_report_revenue.coupon_breakdown.total_coupon_promo_code, 100);
    }
    console.log('✓ Case 6 passed: Shift Z-Report & Today Report prevent multi-coupon row duplication and attribute buckets accurately.');

    // Verify getOrderById returns applied_coupons
    {
      const g = mockReqRes({ params: { id: String(dineOrderId) } });
      await getOrderById(g.req, g.res);
      assert.strictEqual(g.res.statusCode, 200);
      assert.strictEqual(g.res.data.order.applied_coupons.length, 3);
    }

    console.log('\n🎉 ALL MULTI-COUPON BACKEND INTEGRATION TESTS PASSED!');
  } finally {
    await cleanup();
    await db.end();
  }
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
