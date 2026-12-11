/**
 * End-to-end verification for Terminal-Based Product Synchronization
 * (`product_sync_tracking` table + tracker utility + schema migration).
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const assert = require('assert');
const db = require('../config/db');
const { ensureProductSyncTrackingSchema } = require('../config/ensureSchema');
const {
  markProductUpdatedForAllTerminals,
  getPendingSyncForTerminal,
  getPendingDeltaForTerminal,
  acknowledgeTerminalSync,
  cleanupDeletedTerminal,
} = require('../utils/productSyncTracker');

async function run() {
  const testBiz = '998';
  const testProductA = 990101;
  const testProductB = 990102;
  const createdTerminalIds = [];

  try {
    await ensureProductSyncTrackingSchema();

    // Seed 3 active terminals: Primary, Sub-1, Sub-2
    const specs = [
      ['Sync Primary', 'SYNC-P1', 'Primary'],
      ['Sync Sub 1', 'SYNC-S1', 'Sub'],
      ['Sync Sub 2', 'SYNC-S2', 'Sub'],
    ];
    for (const [name, code, type] of specs) {
      const [ins] = await db.execute(
        `INSERT INTO terminals (business_id, terminal_name, terminal_code, terminal_type, status)
         VALUES (?, ?, ?, ?, 'Active')`,
        [testBiz, name, code, type]
      );
      createdTerminalIds.push(ins.insertId);
    }

    const [tPrimary, tSub1, tSub2] = createdTerminalIds;

    // 1. Product A updated → all 3 terminals marked pending
    const mark1 = await markProductUpdatedForAllTerminals(testProductA, testBiz);
    assert.deepStrictEqual(mark1.terminalIds.sort((a, b) => a - b), [...createdTerminalIds].sort((a, b) => a - b));

    // 2. Multiple updates to Product A + update Product B → no duplicates, all terminals pending
    await markProductUpdatedForAllTerminals(testProductA, testBiz);
    await markProductUpdatedForAllTerminals(testProductB, testBiz);

    const pStatusBefore = await getPendingSyncForTerminal(tPrimary, testBiz);
    assert.strictEqual(pStatusBefore.sync_required, true);
    assert.strictEqual(pStatusBefore.pending_count, 2);

    // 3. Primary Terminal synchronizes → ONLY Primary removed; Sub-1 & Sub-2 remain pending
    const ackPrimary = await acknowledgeTerminalSync(tPrimary, testBiz);
    assert.strictEqual(ackPrimary.success, true);
    assert.strictEqual(ackPrimary.cleared_count, 2);

    const pStatusAfter = await getPendingSyncForTerminal(tPrimary, testBiz);
    assert.strictEqual(pStatusAfter.sync_required, false);
    assert.strictEqual(pStatusAfter.pending_count, 0);

    const s1Status = await getPendingSyncForTerminal(tSub1, testBiz);
    const s2Status = await getPendingSyncForTerminal(tSub2, testBiz);
    assert.strictEqual(s1Status.sync_required, true);
    assert.strictEqual(s1Status.pending_count, 2);
    assert.strictEqual(s2Status.sync_required, true);
    assert.strictEqual(s2Status.pending_count, 2);

    // 4. Sub-1 synchronizes → ONLY Sub-1 removed; Sub-2 remains pending
    await acknowledgeTerminalSync(tSub1, testBiz);
    assert.strictEqual((await getPendingSyncForTerminal(tSub1, testBiz)).sync_required, false);
    assert.strictEqual((await getPendingSyncForTerminal(tSub2, testBiz)).sync_required, true);

    // 5. Sub-2 synchronizes → tracking rows completely cleaned up
    await acknowledgeTerminalSync(tSub2, testBiz);
    const [remaining] = await db.execute(
      'SELECT COUNT(*) AS cnt FROM product_sync_tracking WHERE business_id = ?',
      [testBiz]
    );
    assert.strictEqual(Number(remaining[0].cnt), 0);

    // 6. Primary POS change excludes Primary POS terminal ID from product_sync_tracking,
    //    while marking all other active terminals (Sub-1 & Sub-2) as pending.
    //    Also verify that omitting businessId (e.g. unauthenticated Primary POS call on
    //    a non-'100' business) STILL resolves the terminal's business_id from `terminals`
    //    and records all other terminals in `product_sync_tracking`.
    const testProductFromPrimary = 990104;
    const primaryOriginMark = await markProductUpdatedForAllTerminals(
      testProductFromPrimary,
      null,
      'updated',
      { excludeTerminalId: tPrimary }
    );
    assert.strictEqual(primaryOriginMark.businessId, testBiz);
    assert.strictEqual(primaryOriginMark.terminalIds.includes(tPrimary), false);
    assert.strictEqual(primaryOriginMark.terminalIds.includes(tSub1), true);
    assert.strictEqual(primaryOriginMark.terminalIds.includes(tSub2), true);
    assert.strictEqual((await getPendingSyncForTerminal(tPrimary, testBiz)).sync_required, false);
    assert.strictEqual((await getPendingSyncForTerminal(tSub1, testBiz)).pending_count, 1);
    assert.strictEqual((await getPendingSyncForTerminal(tSub2, testBiz)).pending_count, 1);
    await acknowledgeTerminalSync(tSub1, testBiz);
    await acknowledgeTerminalSync(tSub2, testBiz);

    // 7. Incremental delta tracking from Admin Panel: created, updated, deleted split cleanly
    const testProductC = 990103;
    await markProductUpdatedForAllTerminals(testProductA, testBiz, 'created');
    await markProductUpdatedForAllTerminals(testProductB, testBiz, 'updated');
    await markProductUpdatedForAllTerminals(testProductC, testBiz, 'deleted');

    const deltaPrimary = await getPendingDeltaForTerminal(tPrimary, testBiz);
    assert.deepStrictEqual(deltaPrimary.upsert_product_ids.sort((a, b) => a - b), [testProductA, testProductB]);
    assert.deepStrictEqual(deltaPrimary.deleted_product_ids, [testProductC]);
    assert.ok(deltaPrimary.server_time);

    // Acknowledge ONLY testProductA + testProductC for Primary; testProductB stays pending for Primary
    await acknowledgeTerminalSync(tPrimary, testBiz, {
      productIds: [testProductA, testProductC],
      syncedBefore: deltaPrimary.server_time,
    });
    const afterPartial = await getPendingDeltaForTerminal(tPrimary, testBiz);
    assert.deepStrictEqual(afterPartial.upsert_product_ids, [testProductB]);
    assert.deepStrictEqual(afterPartial.deleted_product_ids, []);

    // Sub-1 and Sub-2 still have all 3 pending
    assert.strictEqual((await getPendingSyncForTerminal(tSub1, testBiz)).pending_count, 3);
    assert.strictEqual((await getPendingSyncForTerminal(tSub2, testBiz)).pending_count, 3);

    // 7. Deleting a terminal removes ONLY that terminal's rows from product_sync_tracking
    //    (verified via ON DELETE CASCADE).
    await db.execute('DELETE FROM terminals WHERE id = ? AND business_id = ?', [tSub1, testBiz]);
    const [sub1Rows] = await db.execute(
      'SELECT COUNT(*) AS cnt FROM product_sync_tracking WHERE terminal_id = ?',
      [tSub1]
    );
    assert.strictEqual(Number(sub1Rows[0].cnt), 0);

    // Sub-2 and Primary must still have their pending rows intact
    assert.strictEqual((await getPendingSyncForTerminal(tPrimary, testBiz)).pending_count, 1);
    assert.strictEqual((await getPendingSyncForTerminal(tSub2, testBiz)).pending_count, 3);

    console.log('✅ Terminal-Based Incremental Product Sync + Terminal Delete Cascade E2E verified successfully!');
  } finally {
    // Cleanup test fixtures
    for (const tid of createdTerminalIds) {
      await cleanupDeletedTerminal(tid, testBiz);
    }
    await db.execute('DELETE FROM product_sync_tracking WHERE business_id = ?', [testBiz]);
    await db.execute('DELETE FROM terminals WHERE business_id = ?', [testBiz]);
    await db.end();
  }
}

run().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
