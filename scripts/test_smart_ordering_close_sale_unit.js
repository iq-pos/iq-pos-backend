const assert = require('assert');
const {
  queryUncompletedOrdersSummary,
} = require('../controllers/cashFloatController');

async function runUnitTests() {
  console.log('Testing queryUncompletedOrdersSummary with mock runner...');

  // Mock runner with simulated rows from `orders` table
  const mockRows = [
    // Dine-In POS orders
    { order_type: 'DineIn', order_status: 'KitchenIn', order_source: 'POS', terminal_name: 'Counter 1', terminal_type: 'Primary', cnt: 2 },
    { order_type: 'DineIn', order_status: 'Pending', order_source: 'POS', terminal_name: 'Counter 1', terminal_type: 'Primary', cnt: 1 },
    // QuickSale POS orders
    { order_type: 'QuickSale', order_status: 'KitchenIn', order_source: 'POS', terminal_name: 'Counter 1', terminal_type: 'Primary', cnt: 3 },
    { order_type: 'QuickSale', order_status: 'Pending', order_source: 'POS', terminal_name: 'Counter 1', terminal_type: 'Primary', cnt: 2 },
    // Smart Ordering Ongoing Orders
    { order_type: 'DineIn', order_status: 'KitchenIn', order_source: 'Smart Ordering', terminal_name: 'Smart Ordering', terminal_type: 'SmartOrdering', cnt: 4 },
    { order_type: 'DineIn', order_status: 'Pending', order_source: 'Smart Ordering', terminal_name: 'Smart Ordering', terminal_type: 'SmartOrdering', cnt: 1 },
    // Other order
    { order_type: 'Custom', order_status: 'KitchenIn', order_source: 'ThirdParty', terminal_name: 'Aggregator', terminal_type: 'Secondary', cnt: 1 },
  ];

  const mockRunner = {
    async execute(sql, params) {
      assert.strictEqual(params[0], '100');
      return [mockRows];
    },
  };

  const summary = await queryUncompletedOrdersSummary(mockRunner, '100');

  console.log('Returned summary:', summary);

  assert.strictEqual(summary.dine_in_total, 3, 'Dine-In total should be 3 (2 kitchen + 1 pending)');
  assert.strictEqual(summary.dine_in_kitchen_in, 2);
  assert.strictEqual(summary.dine_in_pending, 1);

  assert.strictEqual(summary.takeaway_total, 5, 'Takeaway total should be 5 (3 kitchen + 2 pending)');
  assert.strictEqual(summary.takeaway_kitchen_in, 3);
  assert.strictEqual(summary.takeaway_pending, 2);

  assert.strictEqual(summary.smart_ordering_total, 5, 'Smart Ordering total should be 5 (4 kitchen + 1 pending)');
  assert.strictEqual(summary.smart_ordering_kitchen_in, 4);
  assert.strictEqual(summary.smart_ordering_pending, 1);

  assert.strictEqual(summary.other_total, 1);
  assert.strictEqual(summary.total, 14, 'Total uncompleted orders should be 14 (3 + 5 + 5 + 1)');

  console.log('✓ Case 1 passed: queryUncompletedOrdersSummary correctly groups Smart Ordering ongoing orders separately from Dine-In and Takeaway!');

  // Test case 2: Only Smart Ordering ongoing orders exist
  const smartOnlyRows = [
    { order_type: 'DineIn', order_status: 'KitchenIn', order_source: 'Smart Ordering', terminal_name: 'Smart Ordering', terminal_type: 'SmartOrdering', cnt: 2 },
  ];
  const smartOnlyRunner = {
    async execute() {
      return [smartOnlyRows];
    },
  };
  const smartSummary = await queryUncompletedOrdersSummary(smartOnlyRunner, '100');
  assert.strictEqual(smartSummary.dine_in_total, 0);
  assert.strictEqual(smartSummary.takeaway_total, 0);
  assert.strictEqual(smartSummary.smart_ordering_total, 2);
  assert.strictEqual(smartSummary.total, 2);
  assert.strictEqual(smartSummary.total > 0, true, 'Smart ordering orders alone must block shift close');

  console.log('✓ Case 2 passed: Smart Ordering ongoing orders alone block shift close!');

  console.log('\nAll unit tests passed!');
}

runUnitTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
