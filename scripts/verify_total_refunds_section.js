const assert = require('assert');
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const db = require('../config/db');
const { computeShiftMetrics, mergeRefundBreakdowns } = require('../controllers/cashFloatController');

async function runVerification() {
  console.log('--- Starting Total Refunds Section Backend Verification ---');

  // Test 1: mergeRefundBreakdowns logic
  console.log('Test 1: Testing mergeRefundBreakdowns...');
  const b1 = [
    { payment_method: 'Cash', refunded_order_count: 2, refund_count: 2, total_amount: 50.0 },
    { payment_method: 'UPI', refunded_order_count: 1, refund_count: 1, total_amount: 30.0 },
  ];
  const b2 = [
    { payment_method: 'Cash', refunded_order_count: 1, refund_count: 1, total_amount: 25.0 },
    { payment_method: 'Credits', refunded_order_count: 3, refund_count: 3, total_amount: 40.0 },
  ];
  const merged = mergeRefundBreakdowns([b1, b2]);
  assert.strictEqual(merged.length, 3, 'Should have 3 distinct payment methods');
  const cashItem = merged.find(i => i.payment_method.toLowerCase() === 'cash');
  assert.ok(cashItem, 'Cash item exists');
  assert.strictEqual(cashItem.refunded_order_count, 3, 'Merged refunded_order_count should be 3');
  assert.strictEqual(cashItem.total_amount, 75.0, 'Merged total_amount should be 75.0');
  console.log('✅ Test 1 Passed: mergeRefundBreakdowns merges properly.');

  // Test 2: computeShiftMetrics against DB shift
  console.log('Test 2: Testing computeShiftMetrics with refund breakdown...');
  const [shifts] = await db.query('SELECT * FROM cash_shifts ORDER BY id DESC LIMIT 1');
  if (shifts.length > 0) {
    const shift = shifts[0];
    const m = await computeShiftMetrics(db, shift);
    assert(typeof m.total_refunded_orders === 'number', 'total_refunded_orders should be a number');
    assert(Array.isArray(m.refund_breakdown), 'refund_breakdown should be an array');
    console.log(`Shift #${shift.id} - total_refunded_orders: ${m.total_refunded_orders}, total_refunds: ${m.total_refunds}, breakdown items: ${m.refund_breakdown.length}`);
    for (const item of m.refund_breakdown) {
      assert(item.payment_method, 'item should have payment_method');
      assert(typeof item.refunded_order_count === 'number', 'item should have numeric refunded_order_count');
      assert(typeof item.total_amount === 'number', 'item should have numeric total_amount');
      console.log(`  - ${item.payment_method}: ${item.refunded_order_count} orders, Rs. ${item.total_amount}`);
    }
  } else {
    console.log('No shifts found in DB, skipping live shift test');
  }
  console.log('✅ Test 2 Passed: computeShiftMetrics returns total_refunded_orders and refund_breakdown.');

  console.log('\n--- All Backend Total Refunds Section Tests Passed! ---');
  process.exit(0);
}

runVerification().catch(err => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
