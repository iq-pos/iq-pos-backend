const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const db = require('../config/db');
const { ensureCouponSchema } = require('../config/ensureSchema');
const {
  createOrder,
  getOrders,
  getOrderById,
  getActiveOrderByTable,
  appendItemsToTableOrder,
  updateOrderStatus,
  getRefundableOrder,
  processRefund,
} = require('../controllers/orderController');
const {
  createCoupon,
  updateCoupon,
  deleteCoupon,
} = require('../controllers/couponController');
const { getSummary } = require('../controllers/dashboardController');
const { getAnalyticsData } = require('../controllers/analyticsController');
const { fetchReportData } = require('../services/reportWorker');

const TEST_BIZ = 'T97';

function mockReqRes(options = {}) {
  const req = {
    user: options.user === null
      ? undefined
      : {
          id: 997001,
          business_id: TEST_BIZ,
          username: 'coupon_tester',
          role: 'Admin',
          ...options.user,
        },
    _paymentChannel: options._paymentChannel,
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
  await db.execute("DELETE FROM tables WHERE table_name LIKE 'T97-%'").catch(() => {});
  await db.execute("DELETE FROM floors WHERE name = 'T97 Floor'").catch(() => {});
  await db.execute('DELETE FROM cash_float_transactions WHERE business_id = ?', [TEST_BIZ]);
  await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [TEST_BIZ]);
  await db.execute('DELETE FROM terminals WHERE business_id = ?', [TEST_BIZ]);
  await db.execute('DELETE FROM payment_method_locations WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM payment_methods WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM settings WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM locations WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM businesses WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
}

async function runTests() {
  console.log(`Running Phase 3 coupon order lifecycle & concurrency tests on isolated tenant ${TEST_BIZ}...`);
  await ensureCouponSchema();
  await cleanupTestTenant();

  try {
    await db.execute(
      `INSERT INTO businesses (business_id, company_name, owner_name, email, status)
       VALUES (?, 'T97 Coupon Cafe', 'Owner', 't97@example.com', 'Active')`,
      [TEST_BIZ]
    );
    // ── Setup: Terminal, Open Cash Shift, Floor/Tables, Payment Methods ──
    const [primRes] = await db.execute(
      `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status)
       VALUES (?, 'T97 Primary', 'T97P1', 'Primary', 'Active')`,
      [TEST_BIZ]
    );
    const primaryId = primRes.insertId;

    await db.execute(
      `INSERT INTO cash_shifts (
         shift_number, business_id, terminal_id, terminal_name, terminal_type,
         opened_by_user_id, opened_by_username, opening_float, status
       ) VALUES ('SHIFT-T97-001', ?, ?, 'T97 Primary', 'Primary', 997001, 'coupon_tester', 1000.00, 'Open')`,
      [TEST_BIZ, primaryId]
    );

    const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
    const defLoc = await getDefaultLocationForBusiness(TEST_BIZ, db);

    const [floorRes] = await db.execute(
      `INSERT INTO floors (business_id, location_id, name) VALUES (?, ?, 'T97 Floor')`,
      [TEST_BIZ, defLoc.id]
    );
    const floorId = floorRes.insertId;
    const [t1Res] = await db.execute(
      `INSERT INTO tables (business_id, location_id, floor_id, table_name, status) VALUES (?, ?, ?, 'T97-T1', 'Available')`,
      [TEST_BIZ, defLoc.id, floorId]
    );
    const table1Id = t1Res.insertId;
    const [t2Res] = await db.execute(
      `INSERT INTO tables (business_id, location_id, floor_id, table_name, status) VALUES (?, ?, ?, 'T97-T2', 'Available')`,
      [TEST_BIZ, defLoc.id, floorId]
    );
    const table2Id = t2Res.insertId;

    const [pmRows] = await db.execute(
      `SELECT pm.name, COALESCE(pml.available_in, 'Both') AS available_in
         FROM payment_methods pm
         LEFT JOIN payment_method_locations pml ON pml.payment_method_id = pm.id AND pml.location_id = ?
        WHERE COALESCE(pml.is_enabled, 1) = 1
        ORDER BY COALESCE(pml.display_order, 0) ASC, pm.id ASC`,
      [defLoc.id]
    );
    const posMethod = pmRows.find((r) => r.available_in === 'POS' || r.available_in === 'Both')?.name || 'Cash';
    const smartMethod = pmRows.find((r) => r.available_in === 'Smart Ordering' || r.available_in === 'Both')?.name || 'Cash';

    const today = new Date();
    const startDate = formatDateLocal(new Date(today.getTime() - 24 * 60 * 60 * 1000));
    const endDate = formatDateLocal(new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000));
    const todayStr = formatDateLocal(today);

    async function seedCoupon(payload) {
      const { req, res } = mockReqRes({
        body: {
          min_purchase_amount: 0,
          min_quantity: 1,
          total_quantity: 20,
          start_date: startDate,
          end_date: endDate,
          start_time: '00:00:00',
          end_time: '23:59:59',
          status: 'Active',
          ...payload,
        },
      });
      await createCoupon(req, res);
      assert.strictEqual(res.statusCode, 201, `Seed coupon ${payload.coupon_code} failed: ${JSON.stringify(res.data)}`);
      return res.data.coupon;
    }

    const cDiscFixed = await seedCoupon({
      coupon_name: 'Diwali 100 Off',
      coupon_code: 'T97DISC100',
      coupon_type: 'Discount',
      discount_type: 'fixed',
      discount_value: 100,
    });
    const cDiscPct = await seedCoupon({
      coupon_name: '10% Before GST',
      coupon_code: 'T97DISC10P',
      coupon_type: 'Discount',
      discount_type: 'percentage',
      discount_value: 10,
    });
    const cVoucher = await seedCoupon({
      coupon_name: 'Voucher 100',
      coupon_code: 'T97VOUCH100',
      coupon_type: 'Voucher',
      discount_type: 'fixed',
      discount_value: 100,
    });
    const cPromo15 = await seedCoupon({
      coupon_name: 'Promo 15',
      coupon_code: 'T97PROMO15',
      coupon_type: 'Promo Code',
      discount_type: 'fixed',
      discount_value: 15,
    });
    const cVoucher20 = await seedCoupon({
      coupon_name: 'Small Voucher 20',
      coupon_code: 'T97VOUCH20',
      coupon_type: 'Voucher',
      discount_type: 'fixed',
      discount_value: 20,
    });
    const cRace1 = await seedCoupon({
      coupon_name: 'Race One',
      coupon_code: 'T97RACE1',
      coupon_type: 'Discount',
      discount_type: 'fixed',
      discount_value: 50,
      total_quantity: 1,
    });
    const cRace2 = await seedCoupon({
      coupon_name: 'Race Two',
      coupon_code: 'T97RACE2',
      coupon_type: 'Voucher',
      discount_type: 'fixed',
      discount_value: 50,
      total_quantity: 1,
    });

    // Capture reporting baseline BEFORE creating Completed orders in T97
    const baselineDashReq = mockReqRes({ query: { date: todayStr } });
    await getSummary(baselineDashReq.req, baselineDashReq.res);
    assert.strictEqual(baselineDashReq.res.statusCode, 200);
    const dashBefore = baselineDashReq.res.data.summary;

    const baselineAnaReq = mockReqRes({ query: { start_date: todayStr, end_date: todayStr } });
    await getAnalyticsData(baselineAnaReq.req, baselineAnaReq.res);
    assert.strictEqual(baselineAnaReq.res.statusCode, 200);
    const anaBefore = baselineAnaReq.res.data.stats;

    const reportBefore = (await fetchReportData(todayStr, todayStr, TEST_BIZ)).summary;

    // ── CASE 1: Tamper-proof server math (Discount Before GST vs Voucher After GST) ──
    let beforeGstOrderId;
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: primaryId,
          items: [{ product_id: null, product_name: 'Thali', quantity: 10, price: 100 }],
          // Deliberately tampered client math:
          subtotal: 99999,
          discount_type: 'none',
          discount_value: 9999,
          tax_percentage: 5,
          tax_amount: 0,
          grand_total: 1,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: posMethod,
          coupon_code: cDiscFixed.coupon_code,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.data.subtotal, 1000);
      assert.strictEqual(res.data.discount_amount, 0);
      assert.strictEqual(res.data.coupon_discount_amount, 100);
      assert.strictEqual(res.data.coupon_deduction_mode, 'before_gst');
      assert.strictEqual(res.data.tax_amount, 45);
      assert.strictEqual(res.data.grand_total, 945);
      assert.strictEqual(res.data.coupon_details.is_staged, false);
      assert.strictEqual(res.data.coupon_details.coupon_code, 'T97DISC100');
      beforeGstOrderId = res.data.order_id;
    }

    let afterGstOrderId;
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: primaryId,
          items: [{ product_id: null, product_name: 'Combo', quantity: 10, price: 100 }],
          discount_type: 'none',
          discount_value: 0,
          tax_percentage: 5,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: posMethod,
          coupon_code: cVoucher.coupon_code,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.data.subtotal, 1000);
      assert.strictEqual(res.data.coupon_discount_amount, 100);
      assert.strictEqual(res.data.coupon_deduction_mode, 'after_gst');
      assert.strictEqual(res.data.tax_amount, 50);
      assert.strictEqual(res.data.grand_total, 950);
      afterGstOrderId = res.data.order_id;
    }

    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: primaryId,
          items: [{ product_id: null, product_name: 'Platter', quantity: 2, price: 500 }],
          tax_percentage: 5,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: posMethod,
          coupon_id: cDiscPct.id,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.data.coupon_discount_amount, 100);
      assert.strictEqual(res.data.tax_amount, 45);
      assert.strictEqual(res.data.grand_total, 945);
    }
    console.log('✓ Case 1 passed: Server overrides tampered totals & computes Before/After GST math accurately.');

    // Verify Reporting metrics delta from those exact 3 completed orders BEFORE refunds
    // Order A: sub=1000, disc=0, coup=100, tax=45, grand=945
    // Order B: sub=1000, disc=0, coup=100, tax=50, grand=950
    // Order C: sub=1000, disc=0, coup=100, tax=45, grand=945
    // Expected deltas: total_sales +3000, total_discount +300, total_tax +140, net_sales +2700, total_revenue(grand) +2840
    {
      const dashReq = mockReqRes({ query: { date: todayStr } });
      await getSummary(dashReq.req, dashReq.res);
      const dashAfter = dashReq.res.data.summary;
      assert.strictEqual(Math.round((dashAfter.total_sales - dashBefore.total_sales) * 100), 300000);
      assert.strictEqual(Math.round((dashAfter.total_discount - dashBefore.total_discount) * 100), 30000);
      assert.strictEqual(Math.round((dashAfter.total_tax - dashBefore.total_tax) * 100), 14000);
      assert.strictEqual(Math.round((dashAfter.net_sales - dashBefore.net_sales) * 100), 270000);
      assert.strictEqual(Math.round((dashAfter.total_revenue - dashBefore.total_revenue) * 100), 284000);

      const anaReq = mockReqRes({ query: { start_date: todayStr, end_date: todayStr } });
      await getAnalyticsData(anaReq.req, anaReq.res);
      const anaAfter = anaReq.res.data.stats;
      assert.strictEqual(Math.round((anaAfter.total_sales - anaBefore.total_sales) * 100), 300000);
      assert.strictEqual(Math.round((anaAfter.total_discount - anaBefore.total_discount) * 100), 30000);
      assert.strictEqual(Math.round((anaAfter.total_tax - anaBefore.total_tax) * 100), 14000);
      assert.strictEqual(Math.round((anaAfter.net_sales - anaBefore.net_sales) * 100), 270000);

      const reportAfter = (await fetchReportData(todayStr, todayStr, TEST_BIZ)).summary;
      assert.strictEqual(Math.round((reportAfter.grossSales - reportBefore.grossSales) * 100), 300000);
      assert.strictEqual(Math.round((reportAfter.totalDiscount - reportBefore.totalDiscount) * 100), 30000);
      assert.strictEqual(Math.round((reportAfter.totalTax - reportBefore.totalTax) * 100), 14000);
      assert.strictEqual(Math.round((reportAfter.netSales - reportBefore.netSales) * 100), 270000);
      assert.strictEqual(Math.round((reportAfter.totalRevenue - reportBefore.totalRevenue) * 100), 284000);
    }
    console.log('✓ Case 2 passed: Dashboard summary, Analytics stats, and PDF Report Worker include coupon discounts & GST accurately.');

    // ── CASE 3: Combined Normal Discount Validation (₹30 - ₹20 norm vs ₹20 coupon; ₹30 - ₹10 norm vs ₹15 promo) ──
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: primaryId,
          items: [{ product_id: null, product_name: 'Tea', quantity: 3, price: 10 }],
          discount_type: 'fixed',
          discount_value: 20,
          tax_percentage: 5,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: posMethod,
          coupon_code: cVoucher20.coupon_code,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 400);
      assert.strictEqual(res.data.error_code, 'EXCEEDS_REMAINING_AFTER_DISCOUNT');
      assert.strictEqual(res.data.title, 'Unable to Apply Coupon');
      assert.strictEqual(res.data.remaining_eligible_amount, 10);
    }

    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: primaryId,
          items: [{ product_id: null, product_name: 'Tea', quantity: 3, price: 10 }],
          discount_type: 'fixed',
          discount_value: 10,
          tax_percentage: 5,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: posMethod,
          coupon_code: cPromo15.coupon_code,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.data.subtotal, 30);
      assert.strictEqual(res.data.discount_amount, 10);
      assert.strictEqual(res.data.coupon_discount_amount, 15);
      assert.strictEqual(res.data.coupon_deduction_mode, 'after_gst');
      assert.strictEqual(res.data.tax_amount, 1); // (30 - 10) * 5% = 1
      assert.strictEqual(res.data.grand_total, 6); // 20 + 1 - 15 = 6
    }
    console.log('✓ Case 3 passed: Combined normal discount cap enforced cleanly on createOrder.');

    // ── CASE 4: Staged orders (Pending/KitchenIn) vs Cancel vs Complete vs Idempotency vs Coupon Edit/Delete ──
    const [[cDiscBeforeRow]] = await db.execute(
      'SELECT redeemed_quantity FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1',
      [cDiscFixed.id, defLoc.id]
    );
    const discRedeemedBefore = cDiscBeforeRow.redeemed_quantity; // should be 1 from Case 1

    // Pending order #1 (to be Cancelled)
    let pendingCancelId;
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: primaryId,
          items: [{ product_id: null, product_name: 'Coffee', quantity: 2, price: 500 }],
          tax_percentage: 5,
          order_type: 'QuickSale',
          order_status: 'Pending',
          payment_method: posMethod,
          coupon_code: cDiscFixed.coupon_code,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.data.coupon_details.is_staged, true);
      pendingCancelId = res.data.order_id;
    }

    // Pending order #2 (to be Completed + idempotent repeat)
    let pendingCompleteId;
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: primaryId,
          items: [{ product_id: null, product_name: 'Coffee', quantity: 2, price: 500 }],
          tax_percentage: 5,
          order_type: 'QuickSale',
          order_status: 'Pending',
          payment_method: posMethod,
          coupon_code: cDiscFixed.coupon_code,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      pendingCompleteId = res.data.order_id;
    }

    // Neither Pending order consumed stock or wrote snapshot yet
    {
      const [[cRow]] = await db.execute(
        'SELECT redeemed_quantity FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1',
        [cDiscFixed.id, defLoc.id]
      );
      assert.strictEqual(cRow.redeemed_quantity, discRedeemedBefore);
      const [snaps] = await db.execute(
        'SELECT id FROM sales_coupon_details WHERE sale_id IN (?, ?)',
        [pendingCancelId, pendingCompleteId]
      );
      assert.strictEqual(snaps.length, 0);

      const getOne = mockReqRes({ params: { id: String(pendingCompleteId) } });
      await getOrderById(getOne.req, getOne.res);
      assert.strictEqual(getOne.res.statusCode, 200);
      assert.strictEqual(getOne.res.data.order.coupon_details.is_staged, true);
      assert.strictEqual(getOne.res.data.order.coupon_details.coupon_code, 'T97DISC100');
    }

    // Cancel Pending #1 -> stock stays untouched
    {
      const { req, res } = mockReqRes({
        params: { id: String(pendingCancelId) },
        body: { terminal_id: primaryId, order_status: 'Cancelled' },
      });
      await updateOrderStatus(req, res);
      assert.strictEqual(res.statusCode, 200);
      const [[cRow]] = await db.execute(
        'SELECT redeemed_quantity FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1',
        [cDiscFixed.id, defLoc.id]
      );
      assert.strictEqual(cRow.redeemed_quantity, discRedeemedBefore);
      const [snaps] = await db.execute('SELECT id FROM sales_coupon_details WHERE sale_id = ?', [pendingCancelId]);
      assert.strictEqual(snaps.length, 0);
    }

    // Complete Pending #2 -> stock increments by 1 & writes immutable snapshot
    {
      const { req, res } = mockReqRes({
        params: { id: String(pendingCompleteId) },
        body: { terminal_id: primaryId, order_status: 'Completed', payment_method: posMethod },
      });
      await updateOrderStatus(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.coupon_details.is_staged, false);
      assert.strictEqual(res.data.coupon_details.actual_discount_amount, 100);

      const [[cRow]] = await db.execute(
        'SELECT redeemed_quantity FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1',
        [cDiscFixed.id, defLoc.id]
      );
      assert.strictEqual(cRow.redeemed_quantity, discRedeemedBefore + 1);

      // Idempotent duplicate Completed transition must NOT double-redeem
      const dup = mockReqRes({
        params: { id: String(pendingCompleteId) },
        body: { terminal_id: primaryId, order_status: 'Completed', payment_method: posMethod },
      });
      await updateOrderStatus(dup.req, dup.res);
      assert.strictEqual(dup.res.statusCode, 200);
      const [[cRowAfterDup]] = await db.execute(
        'SELECT redeemed_quantity FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1',
        [cDiscFixed.id, defLoc.id]
      );
      assert.strictEqual(cRowAfterDup.redeemed_quantity, discRedeemedBefore + 1);
      const [snaps] = await db.execute('SELECT id FROM sales_coupon_details WHERE sale_id = ?', [pendingCompleteId]);
      assert.strictEqual(snaps.length, 1);
    }

    // Edit and then Delete cDiscPct -> verify historical sale snapshot remains intact!
    {
      const [pctOrders] = await db.execute(
        'SELECT id FROM orders WHERE business_id = ? AND applied_coupon_id = ?',
        [TEST_BIZ, cDiscPct.id]
      );
      const pctOrderId = pctOrders[0].id;

      const updReq = mockReqRes({
        params: { id: String(cDiscPct.id) },
        body: {
          coupon_name: 'Renamed Coupon',
          coupon_code: 'T97RENAMED',
          coupon_type: 'Voucher',
          discount_type: 'fixed',
          discount_value: 999,
          min_purchase_amount: 0,
          min_quantity: 1,
          total_quantity: 20,
          start_date: startDate,
          end_date: endDate,
          start_time: '00:00:00',
          end_time: '23:59:59',
          status: 'Active',
        },
      });
      await updateCoupon(updReq.req, updReq.res);
      assert.strictEqual(updReq.res.statusCode, 200);

      const delReq = mockReqRes({ params: { id: String(cDiscPct.id) } });
      await deleteCoupon(delReq.req, delReq.res);
      assert.strictEqual(delReq.res.statusCode, 200);

      const histReq = mockReqRes({ params: { id: String(pctOrderId) } });
      await getOrderById(histReq.req, histReq.res);
      assert.strictEqual(histReq.res.statusCode, 200);
      assert.strictEqual(histReq.res.data.order.coupon_details.coupon_name, '10% Before GST');
      assert.strictEqual(histReq.res.data.order.coupon_details.coupon_code, 'T97DISC10P');
      assert.strictEqual(histReq.res.data.order.coupon_details.coupon_type, 'Discount');
      assert.strictEqual(histReq.res.data.order.coupon_details.discount_type, 'percentage');
      assert.strictEqual(histReq.res.data.order.coupon_details.coupon_value, 10);
      assert.strictEqual(histReq.res.data.order.coupon_details.actual_discount_amount, 100);
      assert.strictEqual(histReq.res.data.order.coupon_details.coupon_id, null);

      const listReq = mockReqRes({ query: { limit: '20' } });
      await getOrders(listReq.req, listReq.res);
      const listed = listReq.res.data.orders.find((o) => o.id === pctOrderId);
      assert.ok(listed && listed.coupon_details);
      assert.strictEqual(listed.coupon_details.coupon_code, 'T97DISC10P');
    }
    console.log('✓ Case 4 passed: Staging, Cancel no-op, Complete snapshot + idempotency, and edit/delete immutability verified.');

    // ── CASE 5: updateOrderStatus applying/removing coupon & modifying discount on KitchenIn DineIn ──
    let dineInOrderId;
    {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: primaryId,
          items: [{ product_id: null, product_name: 'Biriyani', quantity: 5, price: 200 }],
          tax_percentage: 5,
          order_type: 'DineIn',
          order_status: 'KitchenIn',
          floor_id: floorId,
          floor_name: 'T97 Floor',
          table_id: table1Id,
          table_name: 'T97-T1',
          payment_method: posMethod,
        },
      });
      await createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      dineInOrderId = res.data.order_id;

      // Apply voucher on KitchenIn via updateOrderStatus
      const applyReq = mockReqRes({
        params: { id: String(dineInOrderId) },
        body: { terminal_id: primaryId, order_status: 'KitchenIn', coupon_code: cVoucher.coupon_code },
      });
      await updateOrderStatus(applyReq.req, applyReq.res);
      assert.strictEqual(applyReq.res.statusCode, 200);
      assert.strictEqual(applyReq.res.data.coupon_discount_amount, 100);
      assert.strictEqual(applyReq.res.data.grand_total, 950);
      assert.strictEqual(applyReq.res.data.coupon_details.is_staged, true);

      // Verify getActiveOrderByTable includes staged coupon_details
      const activeTblReq = mockReqRes({ params: { tableId: String(table1Id) } });
      await getActiveOrderByTable(activeTblReq.req, activeTblReq.res);
      assert.strictEqual(activeTblReq.res.statusCode, 200);
      assert.strictEqual(activeTblReq.res.data.order.coupon_details.coupon_code, 'T97VOUCH100');
      assert.strictEqual(activeTblReq.res.data.order.coupon_details.is_staged, true);

      // Remove coupon via updateOrderStatus
      const remReq = mockReqRes({
        params: { id: String(dineInOrderId) },
        body: { terminal_id: primaryId, order_status: 'KitchenIn', remove_coupon: true },
      });
      await updateOrderStatus(remReq.req, remReq.res);
      assert.strictEqual(remReq.res.statusCode, 200);
      assert.strictEqual(remReq.res.data.applied_coupon_id, null);
      assert.strictEqual(remReq.res.data.coupon_discount_amount, 0);
      assert.strictEqual(remReq.res.data.grand_total, 1050);

      // Over-discount rejection must rollback cleanly and keep KitchenIn status
      const badReq = mockReqRes({
        params: { id: String(dineInOrderId) },
        body: {
          terminal_id: primaryId,
          order_status: 'Completed',
          discount_type: 'fixed',
          discount_value: 950,
          coupon_code: cDiscFixed.coupon_code,
          payment_method: posMethod,
        },
      });
      await updateOrderStatus(badReq.req, badReq.res);
      assert.strictEqual(badReq.res.statusCode, 400);
      assert.strictEqual(badReq.res.data.error_code, 'EXCEEDS_REMAINING_AFTER_DISCOUNT');
      const [[stillOpenRow]] = await db.execute('SELECT order_status FROM transactions WHERE id = ?', [dineInOrderId]);
      assert.strictEqual(stillOpenRow.order_status, 'KitchenIn');

      // Complete DineIn with fixed discount ₹200 + cDiscFixed ₹100 -> taxable 700, 5% = 35, total = 735
      const compReq = mockReqRes({
        params: { id: String(dineInOrderId) },
        body: {
          terminal_id: primaryId,
          order_status: 'Completed',
          discount_type: 'fixed',
          discount_value: 200,
          coupon_code: cDiscFixed.coupon_code,
          payment_method: posMethod,
        },
      });
      await updateOrderStatus(compReq.req, compReq.res);
      assert.strictEqual(compReq.res.statusCode, 200);
      assert.strictEqual(compReq.res.data.subtotal, 1000);
      assert.strictEqual(compReq.res.data.discount_amount, 200);
      assert.strictEqual(compReq.res.data.coupon_discount_amount, 100);
      assert.strictEqual(compReq.res.data.tax_amount, 35);
      assert.strictEqual(compReq.res.data.grand_total, 735);
      assert.strictEqual(compReq.res.data.coupon_details.is_staged, false);
    }
    console.log('✓ Case 5 passed: DineIn updateOrderStatus coupon stage/remove/discount override & rollback verified.');

    // ── CASE 6: Concurrent Redemption Race Tests (total_quantity = 1, redeemed = 0) ──
    // 6a: Concurrent createOrder (Completed)
    {
      const mkCall = () => {
        const { req, res } = mockReqRes({
          body: {
            business_id: TEST_BIZ,
            terminal_id: primaryId,
            items: [{ product_id: null, product_name: 'Race Item', quantity: 2, price: 100 }],
            tax_percentage: 5,
            order_type: 'QuickSale',
            order_status: 'Completed',
            payment_method: posMethod,
            coupon_code: cRace1.coupon_code,
          },
        });
        return createOrder(req, res).then(() => res);
      };
      const results = await Promise.all([mkCall(), mkCall()]);
      const codes = results.map((r) => r.statusCode).sort((a, b) => a - b);
      assert.deepStrictEqual(codes, [201, 409], `Expected [201, 409], got ${JSON.stringify(codes)}`);
      const loser = results.find((r) => r.statusCode === 409);
      assert.strictEqual(loser.data.error_code, 'COUPON_OUT_OF_STOCK');

      const [[cRaceRow]] = await db.execute(
        'SELECT redeemed_quantity FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1',
        [cRace1.id, defLoc.id]
      );
      assert.strictEqual(cRaceRow.redeemed_quantity, 1);
      const [snaps] = await db.execute('SELECT id FROM sales_coupon_details WHERE coupon_id = ?', [cRace1.id]);
      assert.strictEqual(snaps.length, 1);
    }

    // 6b: Concurrent updateOrderStatus (Completed) from two Pending orders staging cRace2
    {
      const createPending = async () => {
        const { req, res } = mockReqRes({
          body: {
            business_id: TEST_BIZ,
            terminal_id: primaryId,
            items: [{ product_id: null, product_name: 'Race Item 2', quantity: 2, price: 100 }],
            tax_percentage: 5,
            order_type: 'QuickSale',
            order_status: 'Pending',
            payment_method: posMethod,
            coupon_code: cRace2.coupon_code,
          },
        });
        await createOrder(req, res);
        assert.strictEqual(res.statusCode, 201);
        return res.data.order_id;
      };
      const [idA, idB] = await Promise.all([createPending(), createPending()]);

      const completeCall = (ordId) => {
        const { req, res } = mockReqRes({
          params: { id: String(ordId) },
          body: { terminal_id: primaryId, order_status: 'Completed', payment_method: posMethod },
        });
        return updateOrderStatus(req, res).then(() => ({ ordId, res }));
      };
      const results = await Promise.all([completeCall(idA), completeCall(idB)]);
      const codes = results.map((r) => r.res.statusCode).sort((a, b) => a - b);
      assert.deepStrictEqual(codes, [200, 409], `Expected [200, 409], got ${JSON.stringify(codes)}`);
      const loser = results.find((r) => r.res.statusCode === 409);
      assert.strictEqual(loser.res.data.error_code, 'COUPON_OUT_OF_STOCK');

      const [[loserRow]] = await db.execute('SELECT order_status FROM transactions WHERE id = ?', [loser.ordId]);
      assert.strictEqual(loserRow.order_status, 'Pending');

      const [[cRace2Row]] = await db.execute(
        'SELECT redeemed_quantity FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1',
        [cRace2.id, defLoc.id]
      );
      assert.strictEqual(cRace2Row.redeemed_quantity, 1);
      const [snaps] = await db.execute('SELECT id FROM sales_coupon_details WHERE coupon_id = ?', [cRace2.id]);
      assert.strictEqual(snaps.length, 1);
    }
    console.log('✓ Case 6 passed: Concurrent createOrder and concurrent updateOrderStatus race tests (remaining = 1) passed cleanly.');

    // ── CASE 7: appendItemsToTableOrder keeps valid coupon, then cleanly drops invalidated coupon ──
    {
      const initReq = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: primaryId,
          items: [{ product_id: null, product_name: 'Noodles', quantity: 1, price: 100 }],
          discount_type: 'fixed',
          discount_value: 50,
          tax_percentage: 5,
          order_type: 'DineIn',
          order_status: 'KitchenIn',
          floor_id: floorId,
          floor_name: 'T97 Floor',
          table_id: table2Id,
          table_name: 'T97-T2',
          payment_method: smartMethod,
          coupon_code: cPromo15.coupon_code,
        },
      });
      await createOrder(initReq.req, initReq.res);
      assert.strictEqual(initReq.res.statusCode, 201);
      const tbl2OrderId = initReq.res.data.order_id;

      // Append ₹100 item -> subtotal=200, normal=50, taxable=150, tax=7.50, promo=15 -> grand=142.50
      const app1 = mockReqRes({
        params: { tableId: String(table2Id) },
        body: {
          business_id: TEST_BIZ,
          items: [{ product_id: null, product_name: 'Soup', quantity: 1, price: 100 }],
          payment_method: smartMethod,
        },
      });
      await appendItemsToTableOrder(app1.req, app1.res);
      assert.strictEqual(app1.res.statusCode, 200);
      assert.strictEqual(parseFloat(app1.res.data.order.subtotal), 200);
      assert.strictEqual(parseFloat(app1.res.data.order.discount_amount), 50);
      assert.strictEqual(parseFloat(app1.res.data.order.coupon_discount_amount), 15);
      assert.strictEqual(parseFloat(app1.res.data.order.tax_amount), 7.5);
      assert.strictEqual(parseFloat(app1.res.data.order.grand_total), 142.5);
      assert.strictEqual(app1.res.data.order.coupon_details.coupon_code, 'T97PROMO15');

      // Invalidate cPromo15 (Inactive) and append another ₹100 item -> staged coupon clears gracefully
      await db.execute("UPDATE coupon_locations SET status = 'Inactive' WHERE coupon_id = ?", [cPromo15.id]);
      const app2 = mockReqRes({
        params: { tableId: String(table2Id) },
        body: {
          business_id: TEST_BIZ,
          items: [{ product_id: null, product_name: 'Salad', quantity: 1, price: 100 }],
          payment_method: smartMethod,
        },
      });
      await appendItemsToTableOrder(app2.req, app2.res);
      assert.strictEqual(app2.res.statusCode, 200);
      assert.strictEqual(app2.res.data.order.applied_coupon_id, null);
      assert.strictEqual(parseFloat(app2.res.data.order.coupon_discount_amount), 0);
      assert.strictEqual(app2.res.data.order.coupon_details, null);
      assert.strictEqual(parseFloat(app2.res.data.order.subtotal), 300);
      assert.strictEqual(parseFloat(app2.res.data.order.tax_amount), 12.5); // (300 - 50) * 5%
      assert.strictEqual(parseFloat(app2.res.data.order.grand_total), 262.5);
      assert.strictEqual(app2.res.data.order.id, tbl2OrderId);
    }
    console.log('✓ Case 7 passed: appendItemsToTableOrder revalidates valid coupon and drops invalidated coupon cleanly.');

    // ── CASE 8: Partial + Full Refunds on before_gst and after_gst orders (exact paisa + no stock restore) ──
    // 8a: before_gst order (subtotal=1000, coupon=100, tax=45, grand_total=945)
    {
      const [[redeemBeforeRefund]] = await db.execute(
        'SELECT redeemed_quantity FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1',
        [cDiscFixed.id, defLoc.id]
      );

      const getRef = mockReqRes({ params: { id: String(beforeGstOrderId) } });
      await getRefundableOrder(getRef.req, getRef.res);
      assert.strictEqual(getRef.res.statusCode, 200);
      assert.strictEqual(getRef.res.data.order.coupon_details.coupon_code, 'T97DISC100');
      const itemId = getRef.res.data.order.items[0].id;

      // Partial refund of 4 units (out of 10): 4 * (90 + 4.5) = 378
      const partReq = mockReqRes({
        params: { id: String(beforeGstOrderId) },
        body: {
          terminal_id: primaryId,
          refund_type: 'Partial',
          refund_reason: 'Test partial before_gst',
          refund_payment_method: posMethod,
          items: [{ order_item_id: itemId, refund_quantity: 4 }],
        },
      });
      await processRefund(partReq.req, partReq.res);
      assert.strictEqual(partReq.res.statusCode, 201);
      assert.strictEqual(partReq.res.data.refund.refund_total_amount, 378);

      // Full refund of remaining 6 units: 945 - 378 = 567
      const fullReq = mockReqRes({
        params: { id: String(beforeGstOrderId) },
        body: {
          terminal_id: primaryId,
          refund_type: 'Full',
          refund_reason: 'Test remaining full before_gst',
          refund_payment_method: posMethod,
        },
      });
      await processRefund(fullReq.req, fullReq.res);
      assert.strictEqual(fullReq.res.statusCode, 201);
      assert.strictEqual(fullReq.res.data.refund.refund_total_amount, 567);
      assert.strictEqual(fullReq.res.data.refund.refund_status, 'Fully Refunded');
      assert.strictEqual(fullReq.res.data.refund.remaining_balance, 0);

      const [[ordCheck]] = await db.execute(
        'SELECT total_refunded_amount, refund_status FROM orders WHERE id = ?',
        [beforeGstOrderId]
      );
      assert.strictEqual(parseFloat(ordCheck.total_refunded_amount), 945);
      assert.strictEqual(ordCheck.refund_status, 'Fully Refunded');

      const [[redeemAfterRefund]] = await db.execute(
        'SELECT redeemed_quantity FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1',
        [cDiscFixed.id, defLoc.id]
      );
      assert.strictEqual(redeemAfterRefund.redeemed_quantity, redeemBeforeRefund.redeemed_quantity);
    }

    // 8b: after_gst order (subtotal=1000, coupon=100, tax=50, grand_total=950)
    {
      const getRef = mockReqRes({ params: { id: String(afterGstOrderId) } });
      await getRefundableOrder(getRef.req, getRef.res);
      assert.strictEqual(getRef.res.statusCode, 200);
      assert.strictEqual(getRef.res.data.order.coupon_details.coupon_code, 'T97VOUCH100');
      const itemId = getRef.res.data.order.items[0].id;
      assert.strictEqual(getRef.res.data.order.items[0].unit_net_refund, 95);

      const partReq = mockReqRes({
        params: { id: String(afterGstOrderId) },
        body: {
          terminal_id: primaryId,
          refund_type: 'Partial',
          refund_reason: 'Test partial after_gst',
          refund_payment_method: posMethod,
          items: [{ order_item_id: itemId, refund_quantity: 3 }],
        },
      });
      await processRefund(partReq.req, partReq.res);
      assert.strictEqual(partReq.res.statusCode, 201);
      assert.strictEqual(partReq.res.data.refund.refund_total_amount, 285);

      const fullReq = mockReqRes({
        params: { id: String(afterGstOrderId) },
        body: {
          terminal_id: primaryId,
          refund_type: 'Full',
          refund_reason: 'Test remaining full after_gst',
          refund_payment_method: posMethod,
        },
      });
      await processRefund(fullReq.req, fullReq.res);
      assert.strictEqual(fullReq.res.statusCode, 201);
      assert.strictEqual(fullReq.res.data.refund.refund_total_amount, 665);
      assert.strictEqual(fullReq.res.data.refund.refund_status, 'Fully Refunded');

      const [[ordCheck]] = await db.execute(
        'SELECT total_refunded_amount, refund_status FROM orders WHERE id = ?',
        [afterGstOrderId]
      );
      assert.strictEqual(parseFloat(ordCheck.total_refunded_amount), 950);
    }
    console.log('✓ Case 8 passed: Partial + Full refunds on Before/After GST orders match exact grand_total & preserve redeemed_quantity.');

    console.log('\nALL PHASE 3 COUPON ORDER LIFECYCLE & CONCURRENCY TESTS PASSED!');
  } finally {
    await cleanupTestTenant();
    await db.end();
  }
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});

