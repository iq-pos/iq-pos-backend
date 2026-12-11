const assert = require('assert');
const { toDateString, isExpired, daysRemaining } = require('../utils/license');

async function runTests() {
  console.log('--- Running License Renewal & Expiration Unit Tests ---');

  // Test 1: toDateString formatting
  assert.strictEqual(toDateString('2026-11-21'), '2026-11-21', 'Should keep YYYY-MM-DD');
  assert.strictEqual(toDateString('21-11-2026'), '2026-11-21', 'Should convert DD-MM-YYYY to YYYY-MM-DD');
  assert.strictEqual(toDateString('21/11/2026'), '2026-11-21', 'Should convert DD/MM/YYYY to YYYY-MM-DD');
  assert.strictEqual(toDateString(null), null, 'Null should return null');
  console.log('✅ Test 1: toDateString formatting verified');

  // Test 2: isExpired logic
  // Today or past is expired; future is not expired
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 2); // 2 days in future to be safely not expired

  assert.strictEqual(isExpired(toDateString(yesterday)), true, 'Past date must be expired');
  assert.strictEqual(isExpired(toDateString(tomorrow)), false, 'Future date must NOT be expired');
  assert.strictEqual(isExpired(null), false, 'No expiry must NOT be expired');
  console.log('✅ Test 2: isExpired logic verified');

  // Test 3: daysRemaining logic
  assert.strictEqual(daysRemaining(null), null, 'Null expiry returns null daysRemaining');
  assert(daysRemaining(toDateString(tomorrow)) >= 1, 'Tomorrow must have >= 1 days remaining');
  assert(daysRemaining(toDateString(yesterday)) <= 0, 'Yesterday must have <= 0 days remaining');
  console.log('✅ Test 3: daysRemaining logic verified');

  console.log('All backend license unit tests passed successfully!');
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
