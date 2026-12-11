const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const ensureSchema = require('../config/ensureSchema');
const socketLayer = require('../socket');

// Capture emitted socket events without modifying production socket code
const emittedEvents = [];
const origEmitToBusiness = socketLayer.emitToBusiness;
socketLayer.emitToBusiness = (businessId, event, payload) => {
  emittedEvents.push({ businessId, event, payload });
  return origEmitToBusiness(businessId, event, payload);
};

const orderController = require('../controllers/orderController');
const analyticsController = require('../controllers/analyticsController');
const dashboardController = require('../controllers/dashboardController');
const kitchenTicketController = require('../controllers/kitchenTicketController');
const tableController = require('../controllers/tableController');
const settingsController = require('../controllers/settingsController');
const cashFloatController = require('../controllers/cashFloatController');
const reportController = require('../controllers/reportController');
const dynamicQrService = require('../services/dynamicQrService');
const { resetOrderTransactionsHelperCache } = require('../utils/orderTransactionsHelper');

const TEST_BIZ = 'T88';

function mockReqRes({ user = {}, query = {}, params = {}, body = {}, headers = {} } = {}) {
  const req = {
    businessId: TEST_BIZ,
    user: {
      id: 8801,
      business_id: TEST_BIZ,
      username: 'tx_tester',
      role: 'Admin',
      ...user,
    },
    query,
    params,
    body,
    headers,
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

function todayYmd() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function cleanupTenant() {
  await db.execute('DELETE FROM dynamic_qr_tokens WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM kitchen_tickets WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM order_payments WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM order_refunds WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM stock_movements WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE oi FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE oi FROM order_items oi JOIN transactions t ON t.id = oi.order_id WHERE t.business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE oki FROM order_kitchen_items oki JOIN transactions t ON t.id = oki.order_id WHERE t.business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE kpb FROM kitchen_print_batches kpb JOIN transactions t ON t.id = kpb.order_id WHERE t.business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE oki FROM order_kitchen_items oki JOIN orders o ON o.id = oki.order_id WHERE o.business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE kpb FROM kitchen_print_batches kpb JOIN orders o ON o.id = kpb.order_id WHERE o.business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM transactions WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM orders WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM cash_float_transactions WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM cash_shifts WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM tables WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM floors WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM terminals WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM settings WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
  await db.execute('DELETE FROM businesses WHERE business_id = ?', [TEST_BIZ]).catch(() => {});
}

async function setupFixtureData() {
  await db.execute(
    `INSERT INTO businesses (business_id, company_name, owner_name, email, status)
     VALUES (?, 'Test Transactions Cafe', 'Owner', 'tx_test@example.com', 'Active')`,
    [TEST_BIZ]
  );

  for (const [key, val] of [
    ['tax_percentage', '5.0'],
    ['round_off_enabled', 'false'],
    ['qr_order_type', '0'],
  ]) {
    await db.execute(
      `INSERT INTO settings (business_id, setting_key, setting_value)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [TEST_BIZ, key, val]
    );
  }

  const [termRes] = await db.execute(
    `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status, print_receipt)
     VALUES (?, 'Main Till', 'T8801', 'Primary', 'Active', 1)`,
    [TEST_BIZ]
  );
  const terminalId = termRes.insertId;

  const [shiftRes] = await db.execute(
    `INSERT INTO cash_shifts (
       shift_number, business_id, terminal_id, terminal_name, terminal_type,
       opened_by_user_id, opened_by_username, opening_float, status
     ) VALUES ('SHIFT-T88-001', ?, ?, 'Main Till', 'Primary', 8801, 'tx_tester', 500.00, 'Open')`,
    [TEST_BIZ, terminalId]
  );
  const shiftId = shiftRes.insertId;

  const [floorRes] = await db.execute(
    `INSERT INTO floors (business_id, name) VALUES (?, 'T88 Floor')`,
    [TEST_BIZ]
  );
  const floorId = floorRes.insertId;

  const [tableRes] = await db.execute(
    `INSERT INTO tables (business_id, floor_id, table_name, status) VALUES (?, ?, 'Table A1', 'Available')`,
    [TEST_BIZ, floorId]
  );
  const tableId = tableRes.insertId;

  const [table2Res] = await db.execute(
    `INSERT INTO tables (business_id, floor_id, table_name, status) VALUES (?, ?, 'Table A2', 'Available')`,
    [TEST_BIZ, floorId]
  );
  const table2Id = table2Res.insertId;

  return { terminalId, shiftId, floorId, tableId, table2Id };
}

async function runTests() {
  console.log('=== Order & Transaction Management E2E Test Suite ===');

  // Ensure full schema including `transactions`
  await ensureSchema.ensureTransactionsSchema();
  resetOrderTransactionsHelperCache();

  // 1. Verify `transactions` schema matches `orders` identically
  const [ordCols] = await db.execute(
    `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'
      ORDER BY ORDINAL_POSITION`
  );
  const [txCols] = await db.execute(
    `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transactions'
      ORDER BY ORDINAL_POSITION`
  );
  assert.deepStrictEqual(txCols, ordCols, 'transactions columns/types/nullability/defaults must match orders exactly');
  console.log(`✓ Schema check passed: transactions mirrors all ${txCols.length} columns of orders identically.`);

  await cleanupTenant();
  const { terminalId, shiftId, floorId, tableId, table2Id } = await setupFixtureData();

  try {
    // Seed 2 Completed QuickSale orders directly (stored in `orders`)
    const createCompleted = async (price) => {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: terminalId,
          shift_id: shiftId,
          order_type: 'QuickSale',
          order_status: 'Completed',
          payment_method: 'Cash',
          items: [{ product_name: 'Espresso', price, quantity: 1 }],
        },
      });
      await orderController.createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      return res.data.order_id;
    };

    const comp1Id = await createCompleted(100);
    const comp2Id = await createCompleted(200);
    assert.notStrictEqual(comp1Id, comp2Id);

    const [ordCheck2] = await db.execute('SELECT id, order_status FROM orders WHERE business_id = ?', [TEST_BIZ]);
    assert.strictEqual(ordCheck2.length, 2);

    // 2. Create 2 Pending QuickSale orders + 1 DineIn KitchenIn order -> stored in `transactions`, NOT `orders`
    const createPendingQuickSale = async (price) => {
      const { req, res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: terminalId,
          shift_id: shiftId,
          order_type: 'QuickSale',
          order_status: 'Pending',
          payment_method: 'Cash',
          items: [{ product_name: 'Sandwich', price, quantity: 1 }],
        },
      });
      await orderController.createOrder(req, res);
      assert.strictEqual(res.statusCode, 201);
      return res.data;
    };

    const pend1 = await createPendingQuickSale(50);
    const pend2 = await createPendingQuickSale(60);

    const { req: kReq, res: kRes } = mockReqRes({
      body: {
        business_id: TEST_BIZ,
        terminal_id: terminalId,
        shift_id: shiftId,
        order_type: 'DineIn',
        order_status: 'KitchenIn',
        floor_id: floorId,
        floor_name: 'T88 Floor',
        table_id: tableId,
        table_name: 'Table A1',
        pax: 3,
        payment_method: 'Cash',
        items: [{ product_name: 'Pasta', price: 150, quantity: 2 }],
      },
    });
    await orderController.createOrder(kReq, kRes);
    assert.strictEqual(kRes.statusCode, 201);
    const dineInId = kRes.data.order_id;

    // Verify all 3 active orders are ONLY in `transactions` and NOT in `orders`
    const [txRows3] = await db.execute(
      'SELECT id, order_status, business_id FROM transactions WHERE business_id = ? ORDER BY id ASC',
      [TEST_BIZ]
    );
    assert.strictEqual(txRows3.length, 3);
    assert.deepStrictEqual(
      txRows3.map((r) => [r.id, r.order_status, r.business_id]),
      [
        [pend1.order_id, 'Pending', TEST_BIZ],
        [pend2.order_id, 'Pending', TEST_BIZ],
        [dineInId, 'KitchenIn', TEST_BIZ],
      ]
    );
    const [ordStill2] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [TEST_BIZ]);
    assert.strictEqual(ordStill2.length, 2, 'Pending & KitchenIn orders must NOT be in orders yet');
    console.log('✓ Pending & KitchenIn orders stored strictly in transactions.');

    // Verify KDS tickets, Table active status, Settings active status, Cash Float uncompleted check, Active table API, QR & Batch
    {
      const { req, res } = mockReqRes({ query: {} });
      await kitchenTicketController.getKitchenTickets(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.ok(res.data.tickets.some((t) => t.order_id === dineInId && t.pos_order_status === 'KitchenIn'));

      const tblRes = mockReqRes({ query: { business_id: TEST_BIZ } });
      await tableController.getTables(tblRes.req, tblRes.res);
      assert.strictEqual(tblRes.res.statusCode, 200);
      const t1 = tblRes.res.data.tables.find((t) => t.id === tableId);
      assert.strictEqual(t1.has_active_order, true);
      assert.strictEqual(t1.active_order_id, dineInId);

      const syncRes = mockReqRes({ query: { business_id: TEST_BIZ } });
      await settingsController.syncSettings(syncRes.req, syncRes.res);
      assert.strictEqual(syncRes.res.statusCode, 200);
      const syncT1 = syncRes.res.data.tables.find((t) => t.id === tableId);
      assert.strictEqual(syncT1.has_active_order, true);

      const actRes = mockReqRes({ params: { tableId: String(tableId) }, query: { business_id: TEST_BIZ } });
      await orderController.getActiveOrderByTable(actRes.req, actRes.res);
      assert.strictEqual(actRes.res.statusCode, 200);
      assert.strictEqual(actRes.res.data.has_active_order, true);
      assert.strictEqual(actRes.res.data.order.id, dineInId);

      // Append items to active table order (updates `transactions`)
      const appRes = mockReqRes({
        params: { tableId: String(tableId) },
        body: {
          business_id: TEST_BIZ,
          items: [{ product_name: 'Garlic Bread', price: 80, quantity: 1 }],
        },
      });
      await orderController.appendItemsToTableOrder(appRes.req, appRes.res);
      assert.strictEqual(appRes.res.statusCode, 200);
      assert.strictEqual(appRes.res.data.order.id, dineInId);
      assert.strictEqual(appRes.res.data.order.items.length, 2);

      // Claim & settle incremental kitchen batch against `transactions` order
      const batchClaim = mockReqRes({ params: { id: String(dineInId) }, body: { terminal_id: terminalId } });
      await orderController.claimKitchenBatch(batchClaim.req, batchClaim.res);
      assert.strictEqual(batchClaim.res.statusCode, 200);
      assert.strictEqual(batchClaim.res.data.claimed, true);
      const batchSettle = mockReqRes({
        params: { id: String(dineInId), batchId: String(batchClaim.res.data.batch_id) },
        body: { printed: true },
      });
      await orderController.settleKitchenBatch(batchSettle.req, batchSettle.res);
      assert.strictEqual(batchSettle.res.statusCode, 200);
      assert.strictEqual(batchSettle.res.data.committed, true);

      // Dynamic QR token binds to transactions row
      const qrToken = await dynamicQrService.createDynamicQrToken({ businessId: TEST_BIZ, tableId });
      assert.strictEqual(qrToken.order_id, dineInId);

      // Uncompleted orders count in Cash Float blocks shift closing using `transactions`
      const uncRes = mockReqRes();
      await cashFloatController.getUncompletedOrders(uncRes.req, uncRes.res);
      assert.strictEqual(uncRes.res.statusCode, 200);
      assert.strictEqual(uncRes.res.data.uncompleted_orders.total, 3);

      const closeBlockedRes = mockReqRes({
        body: { shift_id: shiftId, terminal_id: terminalId, actual_cash: 800 },
      });
      await cashFloatController.closeShift(closeBlockedRes.req, closeBlockedRes.res);
      assert.strictEqual(closeBlockedRes.res.statusCode, 400);
      assert.strictEqual(closeBlockedRes.res.data.has_uncompleted_orders, true);
      console.log('✓ KDS, tables, settings sync, append-table, kitchen batch, QR, and shift checks work with transactions.');
    }

    // 3. Analytics Overview BEFORE completion: Total=5, Completed=2, Pending=3
    const today = todayYmd();
    {
      const { req, res } = mockReqRes({ query: { start_date: today, end_date: today, business_id: TEST_BIZ } });
      await analyticsController.getAnalyticsData(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.stats.total_orders, 5);
      assert.strictEqual(res.data.stats.completed_orders, 2);
      assert.strictEqual(res.data.stats.pending_orders, 3);

      const dashRes = mockReqRes({ query: { date: today, business_id: TEST_BIZ } });
      await dashboardController.getSummary(dashRes.req, dashRes.res);
      assert.strictEqual(dashRes.res.statusCode, 200);
      assert.strictEqual(dashRes.res.data.summary.total_orders, 5);
      assert.strictEqual(dashRes.res.data.summary.completed_orders, 2);
      console.log('✓ Analytics Overview before completion verified: Total=5, Completed=2, Pending=3.');
    }

    // 4. Complete Pending Order #1 -> transfers to `orders` preserving exact `id` and `business_id`, removes from `transactions`
    {
      const { req, res } = mockReqRes({
        params: { id: String(pend1.order_id) },
        body: {
          order_status: 'Completed',
          payment_method: 'Card',
          terminal_id: terminalId,
          shift_id: shiftId,
        },
      });
      await orderController.updateOrderStatus(req, res);
      assert.strictEqual(res.statusCode, 200);

      const [txLeft] = await db.execute('SELECT id FROM transactions WHERE id = ?', [pend1.order_id]);
      assert.strictEqual(txLeft.length, 0, 'Completed order must be removed from transactions');

      const [movedOrd] = await db.execute(
        'SELECT id, order_number, business_id, order_status, payment_method, cash_shift_id FROM orders WHERE id = ?',
        [pend1.order_id]
      );
      assert.strictEqual(movedOrd.length, 1, 'Completed order must exist in orders');
      assert.strictEqual(movedOrd[0].id, pend1.order_id);
      assert.strictEqual(movedOrd[0].order_number, pend1.order_number);
      assert.strictEqual(movedOrd[0].business_id, TEST_BIZ);
      assert.strictEqual(movedOrd[0].order_status, 'Completed');
      assert.strictEqual(movedOrd[0].cash_shift_id, shiftId);
      assert.ok(String(movedOrd[0].payment_method || '').toLowerCase().includes('card'));

      // Verify refund endpoint works normally against the transferred order in `orders`
      const refGet = mockReqRes({ params: { id: String(pend1.order_id) }, query: { business_id: TEST_BIZ } });
      await orderController.getRefundableOrder(refGet.req, refGet.res);
      assert.strictEqual(refGet.res.statusCode, 200);
      assert.strictEqual(refGet.res.data.order.id, pend1.order_id);

      const [payRows] = await db.execute('SELECT * FROM order_payments WHERE order_id = ?', [pend1.order_id]);
      assert.strictEqual(payRows.length, 1);
      console.log(`✓ Completed order #${pend1.order_id} atomically transferred from transactions to orders.`);
    }

    // 5. Analytics Overview AFTER completion: Total=5 (unchanged!), Completed=3 (+1), Pending=2 (-1)
    {
      const { req, res } = mockReqRes({ query: { start_date: today, end_date: today, business_id: TEST_BIZ } });
      await analyticsController.getAnalyticsData(req, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.data.stats.total_orders, 5);
      assert.strictEqual(res.data.stats.completed_orders, 3);
      assert.strictEqual(res.data.stats.pending_orders, 2);

      // Also verify Today's Report retrieves ONLY the 3 Completed orders from `orders`
      const rpt = mockReqRes({ query: { date: today, business_id: TEST_BIZ } });
      await reportController.getTodaysReport(rpt.req, rpt.res);
      assert.strictEqual(rpt.res.statusCode, 200);
      assert.strictEqual(rpt.res.data.summary.total_order_count, 3);
      assert.strictEqual(rpt.res.data.summary.cash_order_count, 2);
      assert.strictEqual(rpt.res.data.summary.card_order_count, 1);
      console.log('✓ Analytics Overview after completion: Total=5, Completed=3, Pending=2; Today\'s Report=3 completed.');
    }

    // 6. Test DineIn KitchenIn completion & table release + Void Pending deleteOrderById + Orders list/stats
    {
      // Read authoritative payable amount before split completion
      const curDine = mockReqRes({ params: { id: String(dineInId) }, query: { business_id: TEST_BIZ } });
      await orderController.getOrderById(curDine.req, curDine.res);
      assert.strictEqual(curDine.res.statusCode, 200);
      const dinePayable = parseFloat(curDine.res.data.order.payable_amount || curDine.res.data.order.grand_total);
      const half1 = Math.round((dinePayable / 2) * 100) / 100;
      const half2 = Math.round((dinePayable - half1) * 100) / 100;

      // Complete DineIn order (split payment)
      const { req, res } = mockReqRes({
        params: { id: String(dineInId) },
        body: {
          order_status: 'Completed',
          payment_method: 'Split',
          split_payments: [
            { method: 'Cash', amount: half1 },
            { method: 'Card', amount: half2 },
          ],
          terminal_id: terminalId,
          shift_id: shiftId,
        },
      });
      await orderController.updateOrderStatus(req, res);
      assert.strictEqual(res.statusCode, 200);

      const [tStatus] = await db.execute('SELECT status FROM tables WHERE id = ?', [tableId]);
      assert.strictEqual(tStatus[0].status, 'Available');

      // Void/Delete remaining Pending order #2 from `transactions`
      const delRes = mockReqRes({
        params: { id: String(pend2.order_id) },
        query: { business_id: TEST_BIZ },
      });
      await orderController.deleteOrderById(delRes.req, delRes.res);
      assert.strictEqual(delRes.res.statusCode, 200);

      // Verify getOrders combined vs filtered + getOrderStats
      const listAll = mockReqRes({ query: { business_id: TEST_BIZ } });
      await orderController.getOrders(listAll.req, listAll.res);
      assert.strictEqual(listAll.res.statusCode, 200);
      assert.strictEqual(listAll.res.data.orders.length, 4);

      const statsRes = mockReqRes({ query: { business_id: TEST_BIZ } });
      await orderController.getOrderStats(statsRes.req, statsRes.res);
      assert.strictEqual(statsRes.res.statusCode, 200);
      assert.deepStrictEqual(statsRes.res.data.stats, {
        all: 4,
        completed: 4,
        pending: 0,
        cancelled: 0,
        kitchen_in: 0,
      });

      // Verify zero uncompleted orders now
      const { req: p2Req, res: p2Res } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: terminalId,
          shift_id: shiftId,
          order_type: 'DineIn',
          order_status: 'Pending',
          floor_id: floorId,
          floor_name: 'T88 Floor',
          table_id: table2Id,
          table_name: 'Table A2',
          items: [{ product_name: 'Tea', price: 20, quantity: 1 }],
        },
      });
      await orderController.createOrder(p2Req, p2Res);
      assert.strictEqual(p2Res.statusCode, 201);
      const cancelTxId = p2Res.res ? p2Res.res.data.order_id : p2Res.data.order_id;

      // Cancel via updateOrderStatus -> transfers to orders as Cancelled & frees table
      const cancRes = mockReqRes({
        params: { id: String(cancelTxId) },
        body: { order_status: 'Cancelled', terminal_id: terminalId },
      });
      await orderController.updateOrderStatus(cancRes.req, cancRes.res);
      assert.strictEqual(cancRes.res.statusCode, 200);
      const [cancOrd] = await db.execute('SELECT order_status FROM orders WHERE id = ?', [cancelTxId]);
      assert.strictEqual(cancOrd[0].order_status, 'Cancelled');
      const [txRem] = await db.execute('SELECT id FROM transactions WHERE business_id = ?', [TEST_BIZ]);
      assert.strictEqual(txRem.length, 0);
      console.log('✓ Split payment DineIn completion, Pending Void delete, table release, Cancel transfer, and stats verified.');
    }

    // 7. Verify Socket events preserved (order.created, kitchen_ticket_created, table.updated, order.updated, order.completed, order:deleted)
    {
      const bizEvents = emittedEvents.filter((e) => String(e.businessId).trim() === TEST_BIZ).map((e) => e.event);
      for (const expectedEvt of [
        'order.created',
        'kitchen_ticket_created',
        'table.updated',
        'order.updated',
        'order.completed',
        'order:deleted',
      ]) {
        assert.ok(bizEvents.includes(expectedEvt), `Expected socket event ${expectedEvt} to be emitted`);
      }
      console.log('✓ Socket events verified unchanged:', [...new Set(bizEvents)].join(', '));
    }

    // 8. Verify atomic rollback safety if transfer fails at coupon exhaustion step during completion
    {
      const todayStr = todayYmd();
      const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
      const defLoc = await getDefaultLocationForBusiness(TEST_BIZ, db);
      const [coupIns] = await db.execute(
        `INSERT INTO coupons (business_id, coupon_name, coupon_code, coupon_type)
         VALUES (?, 'Limited Promo', 'T88ONCE', 'Promo Code')`,
        [TEST_BIZ]
      );
      const couponId = coupIns.insertId;
      await db.execute(
        `INSERT INTO coupon_locations (business_id, coupon_id, location_id, discount_type, discount_value, total_quantity, redeemed_quantity, start_date, end_date, start_time, end_time, status)
         VALUES (?, ?, ?, 'fixed', 10.00, 1, 0, ?, ?, '00:00:00', '23:59:59', 'Active')`,
        [TEST_BIZ, couponId, defLoc.id, todayStr, todayStr]
      );

      const p3 = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: terminalId,
          shift_id: shiftId,
          order_type: 'QuickSale',
          order_status: 'Pending',
          payment_method: 'Cash',
          coupon_code: 'T88ONCE',
          items: [{ product_name: 'Bowl', price: 100, quantity: 1 }],
        },
      });
      await orderController.createOrder(p3.req, p3.res);
      assert.strictEqual(p3.res.statusCode, 201);
      const rollbackTxId = p3.res.data.order_id;

      // Consume the coupon externally before completion triggers transfer
      await db.execute('UPDATE coupon_locations SET redeemed_quantity = 1 WHERE coupon_id = ?', [couponId]);

      const compFail = mockReqRes({
        params: { id: String(rollbackTxId) },
        body: {
          order_status: 'Completed',
          payment_method: 'Cash',
          terminal_id: terminalId,
          shift_id: shiftId,
        },
      });
      await orderController.updateOrderStatus(compFail.req, compFail.res);
      assert.strictEqual(compFail.res.statusCode, 409);

      const [stillInTx] = await db.execute('SELECT id, order_status FROM transactions WHERE id = ?', [rollbackTxId]);
      const [notInOrd] = await db.execute('SELECT id FROM orders WHERE id = ?', [rollbackTxId]);
      assert.strictEqual(stillInTx.length, 1, 'Failed completion must leave order safely in transactions');
      assert.strictEqual(notInOrd.length, 0, 'Failed completion must NOT leave partial row in orders');
      await db.execute('DELETE FROM order_items WHERE order_id = ?', [rollbackTxId]);
      await db.execute('DELETE FROM transactions WHERE id = ?', [rollbackTxId]);
      await db.execute('DELETE FROM coupons WHERE id = ?', [couponId]);
      console.log('✓ Atomic rollback guarantee verified on failed completion.');
    }

    // 9. Verify idempotent legacy migration (Pending/KitchenIn left in orders -> moved to transactions preserving items & ID)
    {
      const { insertUnifiedOrderRow } = require('../utils/orderTransactionsHelper');
      const { insertId: legacyId } = await insertUnifiedOrderRow(db, 'orders', {
        order_number: 'ORD-LEG-999',
        business_id: TEST_BIZ,
        subtotal: 120.00,
        grand_total: 120.00,
        payable_amount: 120.00,
        order_status: 'KitchenIn',
        order_type: 'QuickSale',
        payment_method: 'Cash',
      });
      await db.execute(
        `INSERT INTO order_items (order_id, product_name, quantity, price, total)
         VALUES (?, 'Legacy Soup', 1, 120.00, 120.00)`,
        [legacyId]
      );

      await ensureSchema.ensureTransactionsSchema();

      const [inTx] = await db.execute('SELECT id, order_status, business_id FROM transactions WHERE id = ?', [legacyId]);
      const [inOrd] = await db.execute('SELECT id FROM orders WHERE id = ?', [legacyId]);
      const [itemsIntact] = await db.execute('SELECT id, order_id FROM order_items WHERE order_id = ?', [legacyId]);
      assert.strictEqual(inTx.length, 1);
      assert.strictEqual(inTx[0].order_status, 'KitchenIn');
      assert.strictEqual(inOrd.length, 0);
      assert.strictEqual(itemsIntact.length, 1);
      await db.execute('DELETE FROM order_items WHERE order_id = ?', [legacyId]);
      await db.execute('DELETE FROM transactions WHERE id = ?', [legacyId]);
      console.log('✓ Legacy open-order migration to transactions verified (FK items preserved, ID preserved).');
    }

    // 10. Verify Analytics Overview zero-duplicate counting guard even if same ID temporarily appeared in both tables
    {
      const todayStr = todayYmd();
      const { req: cReq, res: cRes } = mockReqRes({
        body: {
          business_id: TEST_BIZ,
          terminal_id: terminalId,
          shift_id: shiftId,
          order_type: 'QuickSale',
          order_status: 'Pending',
          payment_method: 'Cash',
          items: [{ product_name: 'Juice', price: 50, quantity: 1 }],
        },
      });
      await orderController.createOrder(cReq, cRes);
      const dupId = cRes.data.order_id;
      const [beforeStats] = await Promise.all([
        (async () => {
          const r = mockReqRes({ query: { start_date: todayStr, end_date: todayStr, business_id: TEST_BIZ } });
          await analyticsController.getAnalyticsData(r.req, r.res);
          return r.res.data.stats;
        })(),
      ]);
      // Simulate hypothetical duplicate row with same ID across both tables
      await db.execute(
        `INSERT INTO orders (id, order_number, business_id, subtotal, grand_total, payable_amount, order_status, order_type, payment_method)
         VALUES (?, ?, ?, 50.00, 50.00, 50.00, 'Completed', 'QuickSale', 'Cash')`,
        [dupId, `${cRes.data.order_number}-DUP`, TEST_BIZ]
      );
      const rAfter = mockReqRes({ query: { start_date: todayStr, end_date: todayStr, business_id: TEST_BIZ } });
      await analyticsController.getAnalyticsData(rAfter.req, rAfter.res);
      assert.strictEqual(
        rAfter.res.data.stats.total_orders,
        beforeStats.total_orders,
        'Duplicate ID across orders & transactions must NEVER double count Total Orders'
      );
      await db.execute('DELETE FROM orders WHERE id = ?', [dupId]);
      await db.execute('DELETE FROM transactions WHERE id = ?', [dupId]);
      console.log('✓ Duplicate-counting guard in Analytics Overview verified.');
    }

    console.log('\n🎉 ALL ORDER & TRANSACTION MANAGEMENT TESTS PASSED 100%!');
  } finally {
    await cleanupTenant();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ E2E TEST FAILED:', err);
    process.exit(1);
  });
