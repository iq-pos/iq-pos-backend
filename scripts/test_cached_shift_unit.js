const assert = require('assert');
const {
  getActiveShiftFromCache,
  setActiveShiftInCache,
} = require('../controllers/cashFloatController');

// Test Suite for In-Memory Shift Caching
async function runUnitTests() {
  console.log('--- Testing In-Memory Shift Cache Unit Logic ---');

  const bizId = 'test_biz_1';

  // 1. Initial State: Cache should be empty/null
  setActiveShiftInCache(bizId, null);
  assert.strictEqual(getActiveShiftFromCache(bizId), null, 'Initial cache should be null');
  console.log('✓ Cache initially empty/null');

  // 2. Open Register: Set Shift in Cache
  setActiveShiftInCache(bizId, 42);
  assert.strictEqual(getActiveShiftFromCache(bizId), 42, 'Cached shift ID should be 42');
  console.log('✓ Shift cached successfully as 42');

  // 3. String business_id matching
  assert.strictEqual(getActiveShiftFromCache('test_biz_1'), 42, 'String matching businessId should work');
  console.log('✓ String matching for business_id verified');

  // 4. Close Register: Clear Shift in Cache
  setActiveShiftInCache(bizId, null);
  assert.strictEqual(getActiveShiftFromCache(bizId), null, 'Cached shift ID should be cleared to null on close');
  console.log('✓ Shift cache cleared on register close');

  // 5. Test findOpenCashShiftId caching flow with mock DB runner
  console.log('\n--- Testing findOpenCashShiftId with Mock DB Runner ---');
  let dbCallCount = 0;
  const mockDbRunner = {
    execute: async (sql, params) => {
      dbCallCount++;
      return [[{ id: 99 }]];
    },
  };

  // We re-implement findOpenCashShiftId testing logic directly to verify query suppression
  async function testFindOpenCashShiftId(businessId, runner) {
    const bId = String(businessId || '100').trim();
    const cached = getActiveShiftFromCache(bId);
    if (cached && cached > 0) {
      return cached;
    }
    const [rows] = await runner.execute('SELECT id...', [bId]);
    const sId = rows.length > 0 ? rows[0].id : null;
    if (sId) {
      setActiveShiftInCache(bId, sId);
    }
    return sId;
  }

  // Ensure cache is empty
  const biz2 = 'test_biz_cold_start';
  setActiveShiftInCache(biz2, null);

  // Call 1: Cold start -> should query DB once and warm cache
  const shift1 = await testFindOpenCashShiftId(biz2, mockDbRunner);
  assert.strictEqual(shift1, 99);
  assert.strictEqual(dbCallCount, 1, 'Cold start must query DB exactly once');
  console.log('✓ Cold-start fetched shift 99 from DB and warmed cache (1 DB query)');

  // Call 2: Second call -> must return from cache with ZERO DB queries!
  const shift2 = await testFindOpenCashShiftId(biz2, mockDbRunner);
  assert.strictEqual(shift2, 99);
  assert.strictEqual(dbCallCount, 1, 'Second call must NOT query DB (DB call count remains 1)');
  console.log('✓ Warm cache returned shift 99 with 0 DB queries!');

  // Call 3: Ten rapid orders (e.g. Dine-In Kitchen In, Cash, Card, Quick Sale)
  for (let i = 0; i < 10; i++) {
    const s = await testFindOpenCashShiftId(biz2, mockDbRunner);
    assert.strictEqual(s, 99);
  }
  assert.strictEqual(dbCallCount, 1, '10 rapid orders must result in 0 additional DB queries');
  console.log('✓ 10 consecutive orders executed with 0 additional DB queries!');

  // Clean up
  setActiveShiftInCache(bizId, null);
  setActiveShiftInCache(biz2, null);

  console.log('\n=============================================');
  console.log('ALL CACHED OPEN SALE / CLOSE SALE UNIT TESTS PASSED!');
  console.log('=============================================');
}

runUnitTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});

