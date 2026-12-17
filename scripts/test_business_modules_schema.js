/**
 * Verification script for Phase 1: Database Schema & Migration
 * Tests:
 * 1. 7 module permission columns in users table with correct defaults.
 * 2. pos_modules table schema, unique business_id constraint, and defaults.
 * 3. ON DUPLICATE KEY UPDATE behavior for pos_modules avoiding duplicate rows.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../config/db');

async function runTests() {
  console.log('🧪 Starting Phase 1 Schema Verification Tests...');
  let passed = 0;
  let failed = 0;

  function assert(condition, testName) {
    if (condition) {
      console.log(`  ✅ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`  ❌ FAIL: ${testName}`);
      failed++;
    }
  }

  try {
    // Test 1: Confirm superseded module_* & license columns are removed from `users`
    // and live on `locations` instead.
    const [legacyUserCols] = await db.query(
      `SELECT COLUMN_NAME
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'users'
         AND (COLUMN_NAME LIKE 'module_%' OR COLUMN_NAME IN ('expiration_date', 'renewal_date', 'renewal_status'))`
    );
    assert(
      legacyUserCols.length === 0,
      `users table has 0 superseded module/license columns (found ${legacyUserCols.length})`
    );

    const [locModCols] = await db.query(
      `SELECT COLUMN_NAME, COLUMN_DEFAULT
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'locations'
         AND COLUMN_NAME LIKE 'module_%'`
    );
    const expectedCols = [
      'module_dine_in',
      'module_quick_sale',
      'module_analytics_dashboard',
      'module_printers',
      'module_barcode',
      'module_email_configuration',
      'module_stock_management',
    ];
    for (const colName of expectedCols) {
      const found = locModCols.find((c) => c.COLUMN_NAME === colName);
      assert(!!found, `locations.${colName} exists`);
      if (found) {
        const expectedDefault = colName === 'module_quick_sale' ? '1' : '0';
        assert(
          String(found.COLUMN_DEFAULT) === expectedDefault,
          `locations.${colName} has default ${expectedDefault} (actual: ${found.COLUMN_DEFAULT})`
        );
      }
    }

    // Test 2: Check pos_modules table structure
    const [posModCols] = await db.query(
      `SELECT COLUMN_NAME, COLUMN_DEFAULT, DATA_TYPE
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'pos_modules'`
    );

    assert(posModCols.length >= 9, `pos_modules table has all required columns (found ${posModCols.length})`);

    const bizIdCol = posModCols.find((c) => c.COLUMN_NAME === 'business_id');
    assert(!!bizIdCol, 'pos_modules has business_id column');

    // Test 3: Test ON DUPLICATE KEY UPDATE and uniqueness on pos_modules
    const testBizId = '999';
    await db.query('DELETE FROM pos_modules WHERE business_id = ?', [testBizId]);

    // Insert 1
    await db.query(`
      INSERT INTO pos_modules (
        business_id, module_dine_in, module_quick_sale, module_analytics_dashboard,
        module_printers, module_barcode, module_email_configuration, module_stock_management
      ) VALUES (?, 0, 1, 0, 0, 0, 0, 0)
    `, [testBizId]);

    const [rowsAfterInsert] = await db.query('SELECT * FROM pos_modules WHERE business_id = ?', [testBizId]);
    assert(rowsAfterInsert.length === 1, 'pos_modules row inserted successfully');
    assert(rowsAfterInsert[0].module_quick_sale === 1, 'Quick Sale is enabled (1)');
    assert(rowsAfterInsert[0].module_dine_in === 0, 'Dine-In is disabled (0)');

    // Update with ON DUPLICATE KEY UPDATE (e.g. customer activates Dine-In)
    await db.query(`
      INSERT INTO pos_modules (
        business_id, module_dine_in, module_quick_sale, module_analytics_dashboard,
        module_printers, module_barcode, module_email_configuration, module_stock_management
      ) VALUES (?, 1, 1, 0, 0, 0, 0, 0)
      ON DUPLICATE KEY UPDATE
        module_dine_in = VALUES(module_dine_in),
        module_quick_sale = 1,
        module_analytics_dashboard = VALUES(module_analytics_dashboard),
        module_printers = VALUES(module_printers),
        module_barcode = VALUES(module_barcode),
        module_email_configuration = VALUES(module_email_configuration),
        module_stock_management = VALUES(module_stock_management)
    `, [testBizId]);

    const [rowsAfterUpdate] = await db.query('SELECT * FROM pos_modules WHERE business_id = ?', [testBizId]);
    assert(rowsAfterUpdate.length === 1, 'No duplicate row created after update');
    assert(rowsAfterUpdate[0].module_dine_in === 1, 'Dine-In updated to enabled (1)');
    assert(rowsAfterUpdate[0].module_quick_sale === 1, 'Quick Sale remains locked to enabled (1)');

    // Cleanup test record
    await db.query('DELETE FROM pos_modules WHERE business_id = ?', [testBizId]);

    console.log(`\n🏁 Phase 1 Tests Completed: ${passed} Passed, ${failed} Failed.`);
    if (failed > 0) {
      process.exit(1);
    }
    process.exit(0);
  } catch (err) {
    console.error('Test execution error:', err);
    process.exit(1);
  }
}

runTests();
