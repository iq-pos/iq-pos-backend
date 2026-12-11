/**
 * Verification script for Reports Page backend endpoints:
 *   GET /api/reports/today
 *   GET /api/reports/products
 *   GET /api/reports/hourly
 *
 * Uses isolated business_id = '997' inside a dedicated test block and cleans up all test rows.
 */
require('dotenv').config();
const assert = require('assert');
const db = require('../config/db');
const {
  getTodaysReport,
  getProductReport,
  getHourlyReport,
} = require('../controllers/reportController');

function mockRes() {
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

function fmtDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function main() {
  const BIZ = '997';
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86400000);
  const todayStr = fmtDate(today);
  const yesterdayStr = fmtDate(yesterday);

  // Check cleanup helper
  async function cleanup() {
    await db.execute('DELETE FROM order_refunds WHERE business_id = ?', [BIZ]);
    await db.execute(
      'DELETE oi FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.business_id = ?',
      [BIZ]
    );
    await db.execute('DELETE FROM orders WHERE business_id = ?', [BIZ]);
    await db.execute('DELETE FROM cash_float_transactions WHERE business_id = ?', [BIZ]);
    await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [BIZ]);
    await db.execute('DELETE FROM terminals WHERE business_id = ?', [BIZ]);
    await db.execute("DELETE FROM products WHERE business_id = ? OR name LIKE '__RPT_TEST_%'", [BIZ]);
    await db.execute("DELETE FROM categories WHERE business_id = ? OR name LIKE '__RPT_CAT_%'", [BIZ]);
  }

  await cleanup();

  try {
    // 1. Seed categories and products
    const [existingLocs] = await db.execute(
      'SELECT id FROM locations WHERE business_id = ? ORDER BY is_default DESC, id ASC LIMIT 1',
      [BIZ]
    );
    let locId;
    if (existingLocs.length > 0) {
      locId = existingLocs[0].id;
    } else {
      const [locIns] = await db.execute(
        "INSERT INTO locations (business_id, name, status, is_default) VALUES (?, 'Main Branch', 'Active', 1)",
        [BIZ]
      );
      locId = locIns.insertId;
    }
    const [catPizza] = await db.execute(
      "INSERT INTO categories (business_id, name) VALUES (?, '__RPT_CAT_Pizza')",
      [BIZ]
    );
    const [catBev] = await db.execute(
      "INSERT INTO categories (business_id, name) VALUES (?, '__RPT_CAT_Beverages')",
      [BIZ]
    );
    await db.execute(
      "INSERT INTO category_locations (business_id, category_id, location_id, status, display_order) VALUES (?, ?, ?, 'Active', 0), (?, ?, ?, 'Active', 0)",
      [BIZ, catPizza.insertId, locId, BIZ, catBev.insertId, locId]
    );
    const [prodA] = await db.execute(
      "INSERT INTO products (business_id, name, category_id) VALUES (?, '__RPT_TEST_ProdA', ?)",
      [BIZ, catPizza.insertId]
    );
    const [prodB] = await db.execute(
      "INSERT INTO products (business_id, name, category_id) VALUES (?, '__RPT_TEST_ProdB', ?)",
      [BIZ, catPizza.insertId]
    );
    const [prodC] = await db.execute(
      "INSERT INTO products (business_id, name, category_id) VALUES (?, '__RPT_TEST_ProdC', ?)",
      [BIZ, catBev.insertId]
    );
    await db.execute(
      "INSERT INTO product_locations (business_id, product_id, location_id, price, stock, status, stock_status) VALUES (?, ?, ?, 100.00, 100, 'Active', 'in_stock'), (?, ?, ?, 100.00, 100, 'Active', 'in_stock'), (?, ?, ?, 80.00, 100, 'Active', 'in_stock')",
      [BIZ, prodA.insertId, locId, BIZ, prodB.insertId, locId, BIZ, prodC.insertId, locId]
    );

    // 2. Seed Primary & Sub terminals
    const [termPrimary] = await db.execute(
      "INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt) VALUES (?, 'Main Till', 'TERM-P1', 'Primary', 'Active', 1)",
      [BIZ]
    );
    const [termSub] = await db.execute(
      "INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt) VALUES (?, 'Tablet 1', 'TERM-S1', 'Sub', 'Active', 0)",
      [BIZ]
    );

    // 3. Seed an OVERNIGHT shift opened yesterday (so shift-based filtering would break!) + a second closed shift opened today
    const [shiftOvernight] = await db.execute(
      `INSERT INTO cash_shifts
         (shift_number, business_id, terminal_id, terminal_name, terminal_type,
          opened_by_user_id, opened_by_username, status, opened_at, opening_float, expected_cash)
       VALUES (?, ?, ?, 'Main Till', 'Primary', 1, 'Alice', 'Closed', ?, 500.00, 500.00)`,
      [`SHIFT-YEST-${Date.now()}`, BIZ, termPrimary.insertId, `${yesterdayStr} 22:00:00`]
    );
    await db.execute(
      `INSERT INTO cash_shifts
         (shift_number, business_id, terminal_id, terminal_name, terminal_type,
          opened_by_user_id, opened_by_username, closed_by_user_id, closed_by_username,
          status, opened_at, closed_at, opening_float, expected_cash, actual_cash, discrepancy)
       VALUES (?, ?, ?, 'Main Till', 'Primary', 1, 'Alice', 1, 'Alice', 'Closed', ?, ?, 1000.00, 2000.00, 2005.00, 5.00)`,
      [
        `SHIFT-TOD-${Date.now()}`,
        BIZ,
        termPrimary.insertId,
        `${todayStr} 08:00:00`,
        `${todayStr} 20:00:00`,
      ]
    );

    // Cash float movements: one yesterday (must be excluded), several today (must be included)
    await db.execute(
      `INSERT INTO cash_float_transactions
         (shift_id, business_id, terminal_id, transaction_type, amount, reason, created_at)
       VALUES (?, ?, ?, 'Opening Float', 500.00, 'Yesterday float', ?)`,
      [shiftOvernight.insertId, BIZ, termPrimary.insertId, `${yesterdayStr} 22:00:00`]
    );
    await db.execute(
      `INSERT INTO cash_float_transactions
         (shift_id, business_id, terminal_id, transaction_type, amount, reason, created_at)
       VALUES
         (?, ?, ?, 'Opening Float', 1000.00, 'Morning float', ?),
         (?, ?, ?, 'Cash In', 200.00, 'Change added', ?),
         (?, ?, ?, 'Cash Out', 50.00, 'Milk purchase', ?),
         (?, ?, ?, 'Closing Count', 2000.00, 'End count', ?)`,
      [
        shiftOvernight.insertId, BIZ, termPrimary.insertId, `${todayStr} 08:00:00`,
        shiftOvernight.insertId, BIZ, termPrimary.insertId, `${todayStr} 10:00:00`,
        shiftOvernight.insertId, BIZ, termPrimary.insertId, `${todayStr} 12:00:00`,
        shiftOvernight.insertId, BIZ, termPrimary.insertId, `${todayStr} 20:00:00`,
      ]
    );

    // 4. Orders:
    // Order 0: Yesterday Completed (must NOT appear in any today report)
    await db.execute(
      `INSERT INTO orders
         (order_number, business_id, subtotal, discount_amount, coupon_discount_amount, tax_percentage, tax_amount,
          grand_total, payment_method, payment_status, order_status, order_type, terminal_id, cash_shift_id, created_at)
       VALUES (?, ?, 999.00, 0, 0, 0, 0, 999.00, 'Cash', 'Paid', 'Completed', 'QuickSale', ?, ?, ?)`,
      [`ORD-YEST-${Date.now()}`, BIZ, termPrimary.insertId, shiftOvernight.insertId, `${yesterdayStr} 23:00:00`]
    );

    // Order 1 (Hour 09:00, Primary Terminal, Cash, Overnight Shift):
    // 10x ProdA @ 100 = 1000 subtotal, 0 disc, 0 coupon, 0 tax, grand_total = 1000, later 2 refunded => remaining 800
    const [ord1] = await db.execute(
      `INSERT INTO orders
         (order_number, business_id, subtotal, discount_amount, coupon_discount_amount, tax_percentage, tax_amount,
          grand_total, payment_method, payment_status, order_status, order_type, terminal_id, cash_shift_id,
          refund_status, total_refunded_amount, refunded_subtotal, refunded_discount_amount, refunded_coupon_amount, refunded_tax_amount,
          created_at)
       VALUES (?, ?, 1000.00, 0, 0, 0, 0, 1000.00, 'Cash', 'Paid', 'Completed', 'QuickSale', ?, ?,
               'Partially Refunded', 200.00, 200.00, 0, 0, 0, ?)`,
      [`ORD-H9-${Date.now()}`, BIZ, termPrimary.insertId, shiftOvernight.insertId, `${todayStr} 09:15:00`]
    );
    await db.execute(
      `INSERT INTO order_items (order_id, product_id, product_name, quantity, refunded_quantity, price, total)
       VALUES (?, ?, '__RPT_TEST_ProdA', 10, 2, 100.00, 1000.00)`,
      [ord1.insertId, prodA.insertId]
    );
    await db.execute(
      `INSERT INTO order_refunds
         (refund_number, order_id, business_id, refund_type, refund_subtotal, refund_total_amount, refund_reason,
          refund_payment_method, refund_status, terminal_id, cash_shift_id, created_at)
       VALUES (?, ?, ?, 'Partial', 200.00, 200.00, 'Customer changed mind', 'Cash', 'Completed', ?, ?, ?)`,
      [`RF-H9-${Date.now()}`, ord1.insertId, BIZ, termPrimary.insertId, shiftOvernight.insertId, `${todayStr} 09:30:00`]
    );

    // Order 2 (Hour 14:00, Subterminal, Card, NULL shift):
    // 5x ProdB @ 100 = 500, discount = 50, coupon = 30 (before_gst), tax 10% on 420 = 42, grand_total = 462
    // Refund 1x ProdB (100 out of 500 = 20%): remSub=400, remDisc=40, remCoup=24, remTax=33.60, remTotal=369.60, refunded=92.40
    const [ord2] = await db.execute(
      `INSERT INTO orders
         (order_number, business_id, subtotal, discount_type, discount_value, discount_amount,
          applied_coupon_code, coupon_discount_amount, coupon_deduction_mode, tax_percentage, tax_amount,
          grand_total, payment_method, payment_status, order_status, order_type, terminal_id, cash_shift_id,
          refund_status, total_refunded_amount, refunded_subtotal, refunded_discount_amount, refunded_coupon_amount, refunded_tax_amount,
          created_at)
       VALUES (?, ?, 500.00, 'fixed', 50, 50.00,
               'SAVE30', 30.00, 'before_gst', 10.0, 42.00,
               462.00, 'Credit Card', 'Paid', 'Completed', 'DineIn', ?, NULL,
               'Partially Refunded', 92.40, 100.00, 10.00, 6.00, 8.40, ?)`,
      [`ORD-H14A-${Date.now()}`, BIZ, termSub.insertId, `${todayStr} 14:10:00`]
    );
    await db.execute(
      `INSERT INTO order_items (order_id, product_id, product_name, quantity, refunded_quantity, price, total)
       VALUES (?, ?, '__RPT_TEST_ProdB', 5, 1, 100.00, 500.00)`,
      [ord2.insertId, prodB.insertId]
    );
    await db.execute(
      `INSERT INTO order_refunds
         (refund_number, order_id, business_id, refund_type, refund_subtotal, refund_total_amount, refund_reason,
          refund_payment_method, refund_status, terminal_id, cash_shift_id, created_at)
       VALUES (?, ?, ?, 'Partial', 100.00, 92.40, 'Cold dish', 'Credit Card', 'Completed', ?, NULL, ?)`,
      [`RF-H14-${Date.now()}`, ord2.insertId, BIZ, termSub.insertId, `${todayStr} 14:40:00`]
    );

    // Order 3 (Hour 14:00, Subterminal, UPI): 8x ProdC @ 80 = 640, no discount/coupon/tax, grand_total = 640
    const [ord3] = await db.execute(
      `INSERT INTO orders
         (order_number, business_id, subtotal, discount_amount, coupon_discount_amount, tax_percentage, tax_amount,
          grand_total, payment_method, payment_status, order_status, order_type, terminal_id, created_at)
       VALUES (?, ?, 640.00, 0, 0, 0, 0, 640.00, 'UPI', 'Paid', 'Completed', 'QuickSale', ?, ?)`,
      [`ORD-H14B-${Date.now()}`, BIZ, termSub.insertId, `${todayStr} 14:50:00`]
    );
    await db.execute(
      `INSERT INTO order_items (order_id, product_id, product_name, quantity, refunded_quantity, price, total)
       VALUES (?, ?, '__RPT_TEST_ProdC', 8, 0, 80.00, 640.00)`,
      [ord3.insertId, prodC.insertId]
    );

    // Order 4 (Hour 14:00, Cancelled — MUST BE EXCLUDED!)
    const [ord4] = await db.execute(
      `INSERT INTO orders
         (order_number, business_id, subtotal, grand_total, payment_method, order_status, order_type, terminal_id, created_at)
       VALUES (?, ?, 500.00, 500.00, 'Cash', 'Cancelled', 'QuickSale', ?, ?)`,
      [`ORD-CANC-${Date.now()}`, BIZ, termPrimary.insertId, `${todayStr} 14:55:00`]
    );
    await db.execute(
      `INSERT INTO order_items (order_id, product_id, product_name, quantity, refunded_quantity, price, total)
       VALUES (?, ?, '__RPT_TEST_ProdC', 5, 0, 100.00, 500.00)`,
      [ord4.insertId, prodC.insertId]
    );

    // Test 1: Today's Report
    const todayRes = mockRes();
    await getTodaysReport(
      { user: { business_id: BIZ }, query: { date: todayStr } },
      todayRes
    );
    assert.strictEqual(todayRes.body.success, true);
    const s = todayRes.body.summary;
    assert.strictEqual(s.product_modifier_breakdown, undefined, 'Today report must omit product_modifier_breakdown');
    assert.strictEqual(s.opening_float, 1000);
    assert.strictEqual(s.cash_in, 200);
    assert.strictEqual(s.cash_out, 50);
    assert.strictEqual(s.cash_sales, 1000);
    assert.strictEqual(s.cash_order_count, 1);
    assert.strictEqual(s.cash_refunds, 200);
    assert.strictEqual(s.cash_refund_count, 1);
    assert.strictEqual(s.non_cash_refunds, 92.4);
    assert.strictEqual(s.total_refunds, 292.4);
    assert.strictEqual(s.card_sales, 462);
    assert.strictEqual(s.upi_sales, 640);
    assert.strictEqual(s.expected_cash, 1950); // 1000 + 200 - 50 + 1000 - 200
    assert.strictEqual(s.gross_sales, 2102); // 1000 + 462 + 640
    assert.strictEqual(s.net_sales, 1809.6); // 2102 - 292.4
    assert.strictEqual(s.actual_cash, 2000);
    assert.strictEqual(s.discrepancy, 50);
    assert(s.z_report_revenue, 'Today report summary includes z_report_revenue');
    assert.strictEqual(s.total_shift_revenue, undefined, 'Today report omits total_shift_revenue');
    assert.strictEqual(s.z_report_revenue.total_shift_revenue, undefined, 'z_report_revenue omits total_shift_revenue');
    assert.strictEqual(s.z_report_revenue.gross_sales, 1840);
    assert.strictEqual(s.z_report_revenue.discount, 40);
    assert.strictEqual(s.z_report_revenue.coupons, 24);
    assert.strictEqual(s.z_report_revenue.gst, 33.6);
    assert.strictEqual(s.z_report_revenue.net_sales, 1776);
    assert.strictEqual(s.z_report_revenue.total_collection, 1809.6);
    assert.strictEqual(s.total_collection, 1809.6);
    assert.strictEqual(s.z_report_revenue.coupon_breakdown.total_coupon_discount, 24);
    assert.strictEqual(s.z_report_revenue.coupon_breakdown.total_coupons, 24);

    // Test 2: Product Report
    const prodRes = mockRes();
    await getProductReport(
      { user: { business_id: BIZ }, query: { date: todayStr } },
      prodRes
    );
    assert.strictEqual(prodRes.body.success, true);
    assert.strictEqual(prodRes.body.categories.length, 2);
    // Beverages first alphabetically (__RPT_CAT_Beverages < __RPT_CAT_Pizza)
    const bev = prodRes.body.categories[0];
    const piz = prodRes.body.categories[1];
    assert.strictEqual(bev.category_name, '__RPT_CAT_Beverages');
    assert.strictEqual(bev.products[0].qty_sold, 8);
    assert.strictEqual(bev.products[0].refund_qty, 0);
    assert.strictEqual(bev.products[0].net_qty, 8);
    assert.strictEqual(bev.products[0].net_amount, 640);
    assert.strictEqual(piz.category_name, '__RPT_CAT_Pizza');
    assert.strictEqual(piz.products.length, 2);
    assert.strictEqual(piz.products[0].product_name, '__RPT_TEST_ProdA');
    assert.strictEqual(piz.products[0].qty_sold, 10);
    assert.strictEqual(piz.products[0].refund_qty, 2);
    assert.strictEqual(piz.products[0].net_qty, 8);
    assert.strictEqual(piz.products[0].net_amount, 800);
    assert.strictEqual(piz.products[1].product_name, '__RPT_TEST_ProdB');
    assert.strictEqual(piz.products[1].qty_sold, 5);
    assert.strictEqual(piz.products[1].refund_qty, 1);
    assert.strictEqual(piz.products[1].net_qty, 4);
    assert.strictEqual(piz.products[1].net_amount, 400);
    assert.strictEqual(prodRes.body.summary.total_product_sales, 1840);

    // Test 3: Hourly Report
    const hrRes = mockRes();
    await getHourlyReport(
      { user: { business_id: BIZ }, query: { date: todayStr } },
      hrRes
    );
    assert.strictEqual(hrRes.body.success, true);
    assert.strictEqual(hrRes.body.hours.length, 2); // Only hours 9 and 14
    const h9 = hrRes.body.hours[0];
    assert.strictEqual(h9.hour, 9);
    assert.strictEqual(h9.gross_sales, 800);
    assert.strictEqual(h9.gst, 0);
    assert.strictEqual(h9.discount, 0);
    assert.strictEqual(h9.coupon, 0);
    assert.strictEqual(h9.net_sales, 800);

    const h14 = hrRes.body.hours[1];
    assert.strictEqual(h14.hour, 14);
    assert.strictEqual(h14.order_count, 2); // Cancelled excluded
    assert.strictEqual(h14.gross_sales, 1040); // 400 + 640
    assert.strictEqual(h14.gst, 33.6); // 42 - 8.40
    assert.strictEqual(h14.discount, 40); // 50 - 10
    assert.strictEqual(h14.coupon, 24); // 30 - 6
    assert.strictEqual(h14.net_sales, 1009.6); // (462 - 92.40) + 640 = 369.60 + 640 = 1009.60

    // Test 4: User example + after_gst coupon + round-off on an isolated date (yesterday)
    const testDate = fmtDate(new Date(today.getTime() - 2 * 86400000));
    await db.execute(
      `INSERT INTO orders
         (order_number, business_id, subtotal, discount_type, discount_value, discount_amount,
          tax_percentage, tax_amount, grand_total, original_amount, round_off_amount, payable_amount,
          payment_method, payment_status, order_status, order_type, terminal_id, created_at)
       VALUES (?, ?, 100.00, 'fixed', 30, 30.00,
               20.0, 14.00, 84.00, 84.00, 0.00, 84.00,
               'Cash', 'Paid', 'Completed', 'QuickSale', ?, ?)`,
      [`ORD-EX1-${Date.now()}`, BIZ, termPrimary.insertId, `${testDate} 12:00:00`]
    );

    const exRes = mockRes();
    await getTodaysReport(
      { user: { business_id: BIZ }, query: { date: testDate } },
      exRes
    );
    assert.strictEqual(exRes.body.success, true);
    assert.strictEqual(exRes.body.summary.total_shift_revenue, undefined);
    assert.strictEqual(exRes.body.summary.z_report_revenue.gross_sales, 100);
    assert.strictEqual(exRes.body.summary.z_report_revenue.discount, 30);
    assert.strictEqual(exRes.body.summary.z_report_revenue.gst, 14);
    assert.strictEqual(exRes.body.summary.z_report_revenue.net_sales, 70);
    assert.strictEqual(exRes.body.summary.z_report_revenue.total_collection, 84);
    assert.strictEqual(exRes.body.summary.total_collection, 84);

    // Add second order on same date with after_gst coupon (Voucher Rs 20 on Rs 100 + 20% GST = Rs 100) + round-off (+0.05 -> 100.05)
    await db.execute(
      `INSERT INTO orders
         (order_number, business_id, subtotal, discount_amount,
          applied_coupon_code, coupon_discount_amount, coupon_deduction_mode,
          tax_percentage, tax_amount, grand_total, original_amount, round_off_amount, payable_amount,
          payment_method, payment_status, order_status, order_type, terminal_id, created_at)
       VALUES (?, ?, 100.00, 0.00,
               'VOUCH20', 20.00, 'after_gst',
               20.0, 20.00, 100.05, 100.00, 0.05, 100.05,
               'UPI', 'Paid', 'Completed', 'QuickSale', ?, ?)`,
      [`ORD-EX2-${Date.now()}`, BIZ, termPrimary.insertId, `${testDate} 13:00:00`]
    );

    const exCombinedRes = mockRes();
    await getTodaysReport(
      { user: { business_id: BIZ }, query: { date: testDate } },
      exCombinedRes
    );
    assert.strictEqual(exCombinedRes.body.success, true);
    const cz = exCombinedRes.body.summary.z_report_revenue;
    // Gross = 200, Discount = 30, Coupons = 20, GST = 34, Net Sales = 150 (excl. GST), Round Off = 0.05 -> Total Collection = 184.05
    assert.strictEqual(cz.gross_sales, 200);
    assert.strictEqual(cz.discount, 30);
    assert.strictEqual(cz.coupons, 20);
    assert.strictEqual(cz.gst, 34);
    assert.strictEqual(cz.net_sales, 150);
    assert.strictEqual(cz.round_off, 0.05);
    assert.strictEqual(cz.total_collection, 184.05);
    assert.strictEqual(exCombinedRes.body.summary.total_collection, 184.05);

    console.log('✅ All backend Reports Page endpoint checks passed!');
  } finally {
    await cleanup();
    await db.end();
  }
}

main().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
