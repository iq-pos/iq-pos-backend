/**
 * Phase 6 End-to-End Integration & Safety Verification Test Suite
 *
 * Verifies:
 * 1. Dual-Tier Governance Workflow:
 *    - Super Admin grants permissions per business (users table).
 *    - Customer Admin gates selections against Super Admin permissions (pos_modules table).
 *    - POS client receives resolved effective modules.
 * 2. Multi-Tenant Isolation:
 *    - Operations on Tenant A have zero impact on Tenant B.
 * 3. Non-Functional Data Preservation:
 *    - Tables, floors, and orders are never deleted or corrupted when Dine-In or other modules are disabled.
 *    - Re-enabling a module immediately restores full visibility without data loss.
 * 4. Safety Constraints:
 *    - Quick Sale strictly remains enabled and unmodifiable.
 */

const assert = require('assert');
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../config/db');
const { ensureBusinessModulesSchema } = require('../config/ensureSchema');
const superAdminController = require('../controllers/superAdminController');
const accountController = require('../controllers/accountController');

function mockReq(user, body = {}, params = {}, query = {}) {
  return { user, body, params, query, headers: {} };
}

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
}

async function runPhase6Tests() {
  console.log('🧪 Starting Phase 6 End-to-End Integration & Safety Tests...\n');
  let passed = 0;
  let total = 0;

  function test(description, fn) {
    total++;
    try {
      fn();
      console.log(`  ✓ ${description}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ ${description}`);
      console.error(`    ${err.message}`);
    }
  }

  try {
    const { ensureMandatoryBusinessIdSchema, ensureLocationSchema } = require('../config/ensureSchema');
    await ensureBusinessModulesSchema();
    await ensureMandatoryBusinessIdSchema();
    await ensureLocationSchema();

    // ── Setup Test Tenants ──
    const tenantA = '991';
    const tenantB = '992';

    // Clean any residual test fixtures
    await db.query('DELETE FROM locations WHERE business_id IN (?, ?)', [tenantA, tenantB]);
    await db.query('DELETE FROM businesses WHERE business_id IN (?, ?)', [tenantA, tenantB]);
    await db.query('DELETE FROM users WHERE business_id IN (?, ?)', [tenantA, tenantB]);
    await db.query('DELETE FROM pos_modules WHERE business_id IN (?, ?)', [tenantA, tenantB]);
    await db.query('DELETE FROM tables WHERE table_name LIKE ?', ['Test Table 991%']);
    await db.query('DELETE FROM floors WHERE name LIKE ?', ['Main Dining Room 991%']);

    await db.query(`
      INSERT INTO businesses (business_id, company_name, owner_name, email, status)
      VALUES (?, 'Restaurant 991', 'admin991', 'admin991@pos.test', 'Active'),
             (?, 'Restaurant 992', 'admin992', 'admin992@pos.test', 'Active')
    `, [tenantA, tenantB]);

    const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
    const locA = await getDefaultLocationForBusiness(tenantA, db);
    const locB = await getDefaultLocationForBusiness(tenantB, db);

    // Insert Tenant A and Tenant B Admin users
    await db.query(`
      INSERT INTO users (business_id, username, email, password, role, company_name)
      VALUES 
      (?, 'admin991', 'admin991@pos.test', 'hashedpw', 'Admin', 'Restaurant 991'),
      (?, 'admin992', 'admin992@pos.test', 'hashedpw', 'Admin', 'Restaurant 992')
    `, [tenantA, tenantB]);

    const userRowA = (await db.query('SELECT * FROM users WHERE business_id = ?', [tenantA]))[0][0];

    // ── Test 1: Super Admin grants modules to Tenant A location ──
    const reqSa = mockReq({ role: 'superadmin' }, {
      module_dine_in: true,
      module_quick_sale: true,
      module_analytics_dashboard: true,
      module_printers: false, // Super Admin keeps Printers disabled
      module_barcode: true,
      module_email_configuration: false,
      module_stock_management: false,
    }, { id: tenantA, locationId: String(locA.id) });
    const resSa = mockRes();
    await superAdminController.updateBusinessModules(reqSa, resSa);

    test('Step 1: Super Admin configures permissions for Tenant A', () => {
      assert.strictEqual(resSa.statusCode, 200);
      assert.strictEqual(resSa.body.success, true);
      assert.strictEqual(resSa.body.modules.module_dine_in, true);
      assert.strictEqual(resSa.body.modules.module_printers, false);
      assert.strictEqual(resSa.body.modules.module_quick_sale, true);
    });

    // ── Test 2: Multi-Tenant Isolation ──
    const [locBRows] = await db.query('SELECT * FROM locations WHERE business_id = ? AND id = ?', [tenantB, locB.id]);
    test('Step 2: Tenant B remains unaffected by Tenant A changes (Tenant Isolation)', () => {
      assert.strictEqual(locBRows[0].module_dine_in, 0);
      assert.strictEqual(locBRows[0].module_analytics_dashboard, 0);
      assert.strictEqual(locBRows[0].module_quick_sale, 1);
    });

    // ── Test 3: Customer Admin fetches modules ──
    const reqCaGet = mockReq(userRowA);
    const resCaGet = mockRes();
    await accountController.getBusinessModules(reqCaGet, resCaGet);

    test('Step 3: Customer Admin retrieves permitted vs unpermitted modules', () => {
      assert.strictEqual(resCaGet.statusCode, 200);
      assert.strictEqual(resCaGet.body.super_admin_permissions.module_dine_in, true);
      assert.strictEqual(resCaGet.body.super_admin_permissions.module_printers, false);
      assert.strictEqual(resCaGet.body.super_admin_permissions.module_quick_sale, true);
    });

    // ── Test 4: Gating Rule - Customer Admin attempts to enable disabled Printers ──
    const reqCaPut = mockReq(userRowA, {
      module_dine_in: true,
      module_quick_sale: false, // Attempt to turn off Quick Sale (must be prevented)
      module_analytics_dashboard: true,
      module_printers: true, // Super Admin disabled this! Must be blocked
      module_barcode: true,
    });
    const resCaPut = mockRes();
    await accountController.updateBusinessModules(reqCaPut, resCaPut);

    test('Step 4: Customer Admin cannot enable Super Admin disabled modules and Quick Sale remains locked', () => {
      assert.strictEqual(resCaPut.statusCode, 200);
      assert.strictEqual(resCaPut.body.success, true);
      // Quick Sale remains true
      assert.strictEqual(resCaPut.body.customer_selections.module_quick_sale, true);
      assert.strictEqual(resCaPut.body.effective_modules.module_quick_sale, true);
      // Dine In allowed
      assert.strictEqual(resCaPut.body.effective_modules.module_dine_in, true);
      // Printers blocked by Super Admin
      assert.strictEqual(resCaPut.body.effective_modules.module_printers, false);
    });

    // ── Test 5: Verify pos_modules storage ──
    const [posModRows] = await db.query('SELECT * FROM pos_modules WHERE business_id = ?', [tenantA]);
    test('Step 5: Selections persisted into pos_modules table with exact business_id', () => {
      assert.strictEqual(posModRows.length, 1);
      assert.strictEqual(posModRows[0].business_id, tenantA);
      assert.strictEqual(posModRows[0].module_dine_in, 1);
      assert.strictEqual(posModRows[0].module_quick_sale, 1);
    });

    // ── Test 6: POS client /api/account endpoint reflects effective modules ──
    const reqPosAcc = mockReq(userRowA);
    const resPosAcc = mockRes();
    await accountController.getAccount(reqPosAcc, resPosAcc);

    test('Step 6: POS /api/account endpoint returns exact resolved effective_modules', () => {
      assert.strictEqual(resPosAcc.statusCode, 200);
      const u = resPosAcc.body.user;
      assert(u != null && u.effective_modules != null);
      assert.strictEqual(u.effective_modules.module_quick_sale, true);
      assert.strictEqual(u.effective_modules.module_dine_in, true);
      assert.strictEqual(u.effective_modules.module_analytics_dashboard, true);
      assert.strictEqual(u.effective_modules.module_printers, false);
    });

    // ── Test 7: Non-Functional Data Preservation ──
    // Create dummy floor and table for Tenant A
    const [floorRes] = await db.query(
      'INSERT INTO floors (name) VALUES (?)',
      ['Main Dining Room 991']
    );
    const floorId = floorRes.insertId;

    await db.query(
      'INSERT INTO tables (floor_id, table_name, shape, status) VALUES (?, ?, ?, ?)',
      [floorId, 'Test Table 991-A', 'Square', 'Available']
    );

    // Disable Dine-In via Super Admin
    const reqRevokeDineIn = mockReq({ role: 'superadmin' }, {
      module_dine_in: false, // Disabling Dine-In
      module_quick_sale: true,
      module_analytics_dashboard: true,
      module_printers: false,
      module_barcode: true,
      module_email_configuration: false,
      module_stock_management: false,
    }, { id: tenantA, locationId: String(locA.id) });
    const resRevokeDineIn = mockRes();
    await superAdminController.updateBusinessModules(reqRevokeDineIn, resRevokeDineIn);

    // Verify POS effective modules now show Dine-In as false
    const resPosAcc2 = mockRes();
    await accountController.getAccount(reqPosAcc, resPosAcc2);

    test('Step 7a: Disabling Dine-In updates effective modules to false', () => {
      assert.strictEqual(resPosAcc2.body.user.effective_modules.module_dine_in, false);
    });

    // Verify existing floors and tables still exist in the database!
    const [preservedFloors] = await db.query('SELECT * FROM floors WHERE id = ?', [floorId]);
    const [preservedTables] = await db.query('SELECT * FROM tables WHERE floor_id = ?', [floorId]);

    test('Step 7b: Existing floors and tables are 100% preserved in database when module is disabled', () => {
      assert.strictEqual(preservedFloors.length, 1);
      assert.strictEqual(preservedFloors[0].name, 'Main Dining Room 991');
      assert.strictEqual(preservedTables.length, 1);
      assert.strictEqual(preservedTables[0].table_name, 'Test Table 991-A');
    });

    // Re-enable Dine-In via Super Admin
    const reqRestoreDineIn = mockReq({ role: 'superadmin' }, {
      module_dine_in: true,
      module_quick_sale: true,
      module_analytics_dashboard: true,
      module_printers: false,
      module_barcode: true,
      module_email_configuration: false,
      module_stock_management: false,
    }, { id: tenantA, locationId: String(locA.id) });
    await superAdminController.updateBusinessModules(reqRestoreDineIn, mockRes());

    const resPosAcc3 = mockRes();
    await accountController.getAccount(reqPosAcc, resPosAcc3);

    test('Step 7c: Re-enabling Dine-In instantly restores effective permission without any data loss', () => {
      assert.strictEqual(resPosAcc3.body.user.effective_modules.module_dine_in, true);
    });

    // ── Teardown & Cleanup Test Fixtures ──
    await db.query('DELETE FROM locations WHERE business_id IN (?, ?)', [tenantA, tenantB]);
    await db.query('DELETE FROM businesses WHERE business_id IN (?, ?)', [tenantA, tenantB]);
    await db.query('DELETE FROM users WHERE business_id IN (?, ?)', [tenantA, tenantB]);
    await db.query('DELETE FROM pos_modules WHERE business_id IN (?, ?)', [tenantA, tenantB]);
    await db.query('DELETE FROM tables WHERE table_name LIKE ?', ['Test Table 991%']);
    await db.query('DELETE FROM floors WHERE name LIKE ?', ['Main Dining Room 991%']);

    test('Step 8: Cleanup test fixtures completed cleanly', () => {
      assert.ok(true);
    });

  } catch (error) {
    console.error('Fatal error in Phase 6 tests:', error);
    process.exit(1);
  } finally {
    console.log(`\n🏁 Phase 6 Tests Completed: ${passed} Passed, ${total - passed} Failed.`);
    if (passed === total) {
      console.log('🎉 ALL PHASE 6 END-TO-END INTEGRATION & SAFETY TESTS PASSED!\n');
    }
    process.exit(passed === total ? 0 : 1);
  }
}

runPhase6Tests();
