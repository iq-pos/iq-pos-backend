/**
 * Verification test for Phase 1: Split Payments Database Schema Migration
 * Tests:
 * 1. ensureSplitPaymentsSchema execution & idempotency
 * 2. orders.split_payments column existence & data storage
 * 3. order_payments table existence & column schema
 * 4. Index definitions on order_payments
 * 5. Foreign key cascade deletion with orders
 * 6. SQL aggregations by payment method (GPay 10, Card 20, Cash 30)
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const assert = require('assert');
const db = require('../config/db');
const { ensureSplitPaymentsSchema } = require('../config/ensureSchema');

async function run() {
  console.log('🧪 Starting Phase 1 Split Payments Schema Verification...');

  try {
    // 1. Run schema migration
    await ensureSplitPaymentsSchema();
    console.log('✅ ensureSplitPaymentsSchema completed successfully.');

    // 2. Check orders.split_payments column
    const [ordersColRows] = await db.execute(`
      SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE
        FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'orders'
         AND COLUMN_NAME = 'split_payments'
    `);
    assert.strictEqual(ordersColRows.length, 1, 'orders.split_payments column must exist');
    console.log(`✅ orders.split_payments exists (type: ${ordersColRows[0].DATA_TYPE}, nullable: ${ordersColRows[0].IS_NULLABLE})`);

    // 3. Check order_payments table existence
    const [tableRows] = await db.execute(`
      SELECT TABLE_NAME
        FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'order_payments'
    `);
    assert.strictEqual(tableRows.length, 1, 'order_payments table must exist');
    console.log('✅ order_payments table exists in database');

    // 4. Verify columns in order_payments
    const [colRows] = await db.execute(`
      SELECT COLUMN_NAME, DATA_TYPE
        FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'order_payments'
    `);
    const cols = Object.fromEntries(colRows.map((r) => [r.COLUMN_NAME, r.DATA_TYPE]));

    const requiredColumns = [
      'id',
      'order_id',
      'order_number',
      'business_id',
      'cash_shift_id',
      'terminal_id',
      'payment_method',
      'amount',
      'reference_number',
      'created_at',
    ];

    for (const col of requiredColumns) {
      assert.ok(cols[col], `order_payments must have column '${col}'`);
    }
    console.log(`✅ All required columns exist in order_payments: ${requiredColumns.join(', ')}`);

    // 5. Verify indexes on order_payments
    const [indexRows] = await db.execute(`
      SELECT DISTINCT INDEX_NAME
        FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'order_payments'
    `);
    const indexNames = indexRows.map((r) => r.INDEX_NAME);
    const expectedIndexes = [
      'idx_order_payments_order',
      'idx_order_payments_ord_num',
      'idx_order_payments_shift',
      'idx_order_payments_terminal',
      'idx_order_payments_method',
      'idx_order_payments_business_created',
    ];

    for (const idx of expectedIndexes) {
      assert.ok(indexNames.includes(idx), `order_payments must have index '${idx}'`);
    }
    console.log(`✅ All required indexes exist on order_payments: ${expectedIndexes.join(', ')}`);

    // 6. Test Data Insertion & Aggregation:
    // Create dummy order and split payment items: GPay 10, Card 20, Cash 30 (total: 60)
    const testOrderNum = `TEST-SPLIT-${Date.now()}`;
    const testBiz = '999';
    const splitJson = JSON.stringify([
      { payment_method: 'Google Pay', amount: 10.0 },
      { payment_method: 'Card', amount: 20.0 },
      { payment_method: 'Cash', amount: 30.0 },
    ]);

    const [orderIns] = await db.execute(
      `INSERT INTO orders (order_number, business_id, subtotal, grand_total, payable_amount, payment_method, order_status, split_payments)
       VALUES (?, ?, 60.00, 60.00, 60.00, 'Split', 'Completed', ?)`,
      [testOrderNum, testBiz, splitJson]
    );
    const orderId = orderIns.insertId;
    console.log(`✅ Inserted test order #${testOrderNum} (ID: ${orderId}) with split_payments JSON`);

    // Insert corresponding rows into order_payments
    await db.execute(
      `INSERT INTO order_payments (order_id, order_number, business_id, payment_method, amount)
       VALUES (?, ?, ?, 'Google Pay', 10.00),
              (?, ?, ?, 'Card', 20.00),
              (?, ?, ?, 'Cash', 30.00)`,
      [orderId, testOrderNum, testBiz, orderId, testOrderNum, testBiz, orderId, testOrderNum, testBiz]
    );
    console.log('✅ Inserted split payments: GPay: 10.00, Card: 20.00, Cash: 30.00');

    // Verify aggregation query
    const [aggRows] = await db.execute(
      `SELECT payment_method, SUM(amount) AS total_amount, COUNT(*) AS count
         FROM order_payments
        WHERE order_id = ?
        GROUP BY payment_method
        ORDER BY payment_method ASC`,
      [orderId]
    );

    assert.strictEqual(aggRows.length, 3, 'Must have 3 payment method groups');
    const aggMap = Object.fromEntries(aggRows.map((r) => [r.payment_method, parseFloat(r.total_amount)]));
    assert.strictEqual(aggMap['Google Pay'], 10.0);
    assert.strictEqual(aggMap['Card'], 20.0);
    assert.strictEqual(aggMap['Cash'], 30.0);
    console.log('✅ Aggregation verified: GPay = 10.00, Card = 20.00, Cash = 30.00 (Total = 60.00)');

    // 7. Verify cascade deletion
    await db.execute('DELETE FROM orders WHERE id = ?', [orderId]);
    const [remainingRows] = await db.execute(
      'SELECT COUNT(*) AS cnt FROM order_payments WHERE order_id = ?',
      [orderId]
    );
    assert.strictEqual(Number(remainingRows[0].cnt), 0, 'order_payments rows must cascade delete with order');
    console.log('✅ Cascade deletion verified: deleting order automatically deleted its order_payments rows');

    // 8. Verify idempotency: running ensureSplitPaymentsSchema again should be a no-op
    await ensureSplitPaymentsSchema();
    console.log('✅ Idempotency verified: re-running ensureSplitPaymentsSchema completed without error');

    console.log('\n🎉 ALL PHASE 1 SCHEMA TESTS PASSED SUCCESSFULLY!');
    process.exit(0);
  } catch (err) {
    console.error('❌ Phase 1 Schema Verification Failed:', err);
    process.exit(1);
  }
}

run();
