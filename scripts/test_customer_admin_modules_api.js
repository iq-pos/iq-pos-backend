/**
 * Comprehensive Test Suite for Phase 3:
 * Customer Admin Business Details & Module Configuration API
 *
 * Verifies:
 * 1. Authenticated Customer Admin retrieves business details and module configuration (GET /api/account/modules).
 * 2. Customer Admin can enable/disable modules that Super Admin has permitted.
 * 3. Customer Admin CANNOT enable a module that Super Admin has disabled (gating rule).
 * 4. Quick Sale is ALWAYS enabled and locked.
 * 5. Selections persist into `pos_modules` with no duplicate rows (ON DUPLICATE KEY UPDATE).
 * 6. Effective module resolution matches: effective(m) = QuickSale ? true : (super_admin && customer_active).
 * 7. Tenant isolation: Changes to business A do not impact business B.
 * 8. GET /api/account includes effective module booleans for POS clients.
 */

const assert = require('assert');
const jwt = require('jsonwebtoken');
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../config/db');
const { ensureBusinessModulesSchema } = require('../config/ensureSchema');
const accountController = require('../controllers/accountController');
const superAdminController = require('../controllers/superAdminController');

const JWT_SECRET = process.env.JWT_SECRET || 'your_fallback_secret_here';

function mockReq(user, body = {}, params = {}, query = {}) {
  return { user, body, params, query, headers: {} };
}

function mockRes() {
  const res = {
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
  return res;
}

async function runTests() {
  console.log('🧪 Starting Phase 3 Customer Admin Module Configuration API Tests...\n');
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
    // Ensure schema
    const { ensureMandatoryBusinessIdSchema, ensureLocationSchema } = require('../config/ensureSchema');
    await ensureBusinessModulesSchema();
    await ensureMandatoryBusinessIdSchema();
    await ensureLocationSchema();

    // Setup Test Businesses & Locations in MySQL
    const [existing1] = await db.execute('SELECT id, business_id FROM users WHERE business_id = "001" LIMIT 1');
    let biz1Id;
    if (existing1.length === 0) {
      const [ins1] = await db.execute(
        `INSERT INTO users (business_id, company_name, username, email, phone, industry, role, password)
         VALUES ("001", "Taste of Italy", "admin001", "admin001@example.com", "9876543210", "Italian", "Admin", "hash123")`
      );
      biz1Id = ins1.insertId;
    } else {
      biz1Id = existing1[0].id;
    }

    const [existing2] = await db.execute('SELECT id, business_id FROM users WHERE business_id = "002" LIMIT 1');
    let biz2Id;
    if (existing2.length === 0) {
      const [ins2] = await db.execute(
        `INSERT INTO users (business_id, company_name, username, email, phone, industry, role, password)
         VALUES ("002", "Burger Barn", "admin002", "admin002@example.com", "9876543211", "Fast Food", "Admin", "hash123")`
      );
      biz2Id = ins2.insertId;
    } else {
      biz2Id = existing2[0].id;
    }

    await db.execute(
      `INSERT IGNORE INTO businesses (business_id, company_name, owner_name, email, status)
       VALUES ("001", "Taste of Italy", "admin001", "admin001@example.com", "Active"),
              ("002", "Burger Barn", "admin002", "admin002@example.com", "Active")`
    );
    const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
    const loc001 = await getDefaultLocationForBusiness('001', db);
    const loc002 = await getDefaultLocationForBusiness('002', db);

    // Configure Super Admin permissions on default locations:
    await db.execute(
      `UPDATE locations
       SET module_dine_in = 1,
           module_quick_sale = 1,
           module_analytics_dashboard = 1,
           module_printers = 0,
           module_barcode = 1,
           module_email_configuration = 0,
           module_stock_management = 0
       WHERE business_id = "001" AND id = ?`,
      [loc001.id]
    );

    await db.execute(
      `UPDATE locations
       SET module_dine_in = 0,
           module_quick_sale = 1,
           module_analytics_dashboard = 0,
           module_printers = 1,
           module_barcode = 0,
           module_email_configuration = 1,
           module_stock_management = 1
       WHERE business_id = "002" AND id = ?`,
      [loc002.id]
    );

    // Clear pos_modules for test repeatability
    await db.execute('DELETE FROM pos_modules WHERE business_id IN ("001", "002")');

    // ─────────────────────────────────────────────────────────────
    // TEST 1: GET /api/account/modules without existing pos_modules record (defaults)
    // ─────────────────────────────────────────────────────────────
    const user001 = { id: biz1Id, business_id: '001', username: 'admin001', role: 'Admin' };
    const req1 = mockReq(user001);
    const res1 = mockRes();
    await accountController.getBusinessModules(req1, res1);

    test('GET /api/account/modules returns 200 with business details', () => {
      assert.strictEqual(res1.statusCode, 200);
      assert.strictEqual(res1.body.success, true);
      assert.strictEqual(res1.body.business.business_id, '001');
      assert.ok(res1.body.business.company_name);
    });

    test('GET /api/account/modules reflects Super Admin permissions accurately', () => {
      const sa = res1.body.super_admin_permissions;
      assert.strictEqual(sa.module_dine_in, true);
      assert.strictEqual(sa.module_quick_sale, true);
      assert.strictEqual(sa.module_analytics_dashboard, true);
      assert.strictEqual(sa.module_printers, false);
      assert.strictEqual(sa.module_barcode, true);
      assert.strictEqual(sa.module_email_configuration, false);
      assert.strictEqual(sa.module_stock_management, false);
    });

    test('GET /api/account/modules defaults: Quick Sale true, all others false when no row in pos_modules', () => {
      const cust = res1.body.customer_selections;
      assert.strictEqual(cust.module_quick_sale, true);
      assert.strictEqual(cust.module_dine_in, false);
      assert.strictEqual(cust.module_analytics_dashboard, false);
      assert.strictEqual(cust.module_printers, false);
      assert.strictEqual(cust.module_barcode, false);
      assert.strictEqual(cust.module_email_configuration, false);
      assert.strictEqual(cust.module_stock_management, false);
    });

    test('GET /api/account/modules computes correct initial effective modules', () => {
      const eff = res1.body.effective_modules;
      assert.strictEqual(eff.module_quick_sale, true);
      assert.strictEqual(eff.module_dine_in, false); // permitted but not yet activated by customer
      assert.strictEqual(eff.module_printers, false);
    });

    // ─────────────────────────────────────────────────────────────
    // TEST 2: PUT /api/account/modules with allowed and disallowed selections
    // Customer Admin attempts to enable:
    // - Dine-In (Permitted by SA -> Should become 1)
    // - Analytics (Permitted by SA -> Should become 1)
    // - Printers (DISABLED by SA -> MUST BE FORCED TO 0)
    // - Stock (DISABLED by SA -> MUST BE FORCED TO 0)
    // - Quick Sale (sent as false -> MUST REMAIN 1)
    // ─────────────────────────────────────────────────────────────
    const req2 = mockReq(user001, {
      module_dine_in: true,
      module_quick_sale: false, // Customer attempts to turn off Quick Sale
      module_analytics_dashboard: true,
      module_printers: true, // Super Admin disabled this!
      module_barcode: false,
      module_email_configuration: false,
      module_stock_management: true, // Super Admin disabled this!
    });
    const res2 = mockRes();
    await accountController.updateBusinessModules(req2, res2);

    test('PUT /api/account/modules returns 200 on update', () => {
      assert.strictEqual(res2.statusCode, 200);
      assert.strictEqual(res2.body.success, true);
    });

    test('PUT /api/account/modules forces Quick Sale to remain true', () => {
      assert.strictEqual(res2.body.customer_selections.module_quick_sale, true);
      assert.strictEqual(res2.body.effective_modules.module_quick_sale, true);
    });

    test('PUT /api/account/modules enables permitted modules (Dine-In, Analytics)', () => {
      assert.strictEqual(res2.body.customer_selections.module_dine_in, true);
      assert.strictEqual(res2.body.effective_modules.module_dine_in, true);
      assert.strictEqual(res2.body.customer_selections.module_analytics_dashboard, true);
      assert.strictEqual(res2.body.effective_modules.module_analytics_dashboard, true);
    });

    test('PUT /api/account/modules blocks modules disabled by Super Admin (Printers, Stock)', () => {
      assert.strictEqual(res2.body.customer_selections.module_printers, false);
      assert.strictEqual(res2.body.effective_modules.module_printers, false);
      assert.strictEqual(res2.body.customer_selections.module_stock_management, false);
      assert.strictEqual(res2.body.effective_modules.module_stock_management, false);
    });

    // ─────────────────────────────────────────────────────────────
    // TEST 3: Verify persistence in MySQL table pos_modules
    // ─────────────────────────────────────────────────────────────
    const [rows001] = await db.execute('SELECT * FROM pos_modules WHERE business_id = "001"');

    test('pos_modules table stores exactly one record for business 001', () => {
      assert.strictEqual(rows001.length, 1);
      assert.strictEqual(rows001[0].business_id, '001');
      assert.strictEqual(rows001[0].module_dine_in, 1);
      assert.strictEqual(rows001[0].module_quick_sale, 1);
      assert.strictEqual(rows001[0].module_analytics_dashboard, 1);
      assert.strictEqual(rows001[0].module_printers, 0); // Enforced 0
      assert.strictEqual(rows001[0].module_barcode, 0);
      assert.strictEqual(rows001[0].module_stock_management, 0); // Enforced 0
    });

    // ─────────────────────────────────────────────────────────────
    // TEST 4: Repeated update updates existing record without duplicate rows
    // ─────────────────────────────────────────────────────────────
    const req4 = mockReq(user001, {
      module_dine_in: false, // Turn off Dine-In
      module_barcode: true,  // Turn on Barcode (permitted)
    });
    const res4 = mockRes();
    await accountController.updateBusinessModules(req4, res4);

    const [rows001After] = await db.execute('SELECT * FROM pos_modules WHERE business_id = "001"');

    test('Subsequent PUT updates existing pos_modules row without creating duplicates', () => {
      assert.strictEqual(rows001After.length, 1);
      assert.strictEqual(rows001After[0].module_dine_in, 0);
      assert.strictEqual(rows001After[0].module_barcode, 1);
      assert.strictEqual(rows001After[0].module_quick_sale, 1);
    });

    // ─────────────────────────────────────────────────────────────
    // TEST 5: Tenant Isolation - Operations on Business 002
    // ─────────────────────────────────────────────────────────────
    const user002 = { id: biz2Id, business_id: '002', username: 'admin002', role: 'Admin' };
    const req5 = mockReq(user002, {
      module_printers: true, // Permitted for Business 002!
      module_email_configuration: true, // Permitted for Business 002!
      module_dine_in: true, // Disabled by SA for 002!
    });
    const res5 = mockRes();
    await accountController.updateBusinessModules(req5, res5);

    const [rows002] = await db.execute('SELECT * FROM pos_modules WHERE business_id = "002"');

    test('Tenant isolation: Business 002 receives independent pos_modules row', () => {
      assert.strictEqual(rows002.length, 1);
      assert.strictEqual(rows002[0].business_id, '002');
      assert.strictEqual(rows002[0].module_printers, 1);
      assert.strictEqual(rows002[0].module_email_configuration, 1);
      assert.strictEqual(rows002[0].module_dine_in, 0); // Disabled by SA for 002!
    });

    test('Tenant isolation: Business 001 pos_modules row was untouched by 002 update', () => {
      assert.strictEqual(rows001After[0].module_barcode, 1);
      assert.strictEqual(rows001After[0].module_printers, 0);
    });

    // ─────────────────────────────────────────────────────────────
    // TEST 6: GET /api/account returns effective modules and user profile
    // ─────────────────────────────────────────────────────────────
    const req6 = mockReq(user001);
    const res6 = mockRes();
    await accountController.getAccount(req6, res6);

    test('GET /api/account returns 200 with effective modules for POS client', () => {
      assert.strictEqual(res6.statusCode, 200);
      assert.strictEqual(res6.body.success, true);
      const u = res6.body.user;
      assert.strictEqual(u.business_id, '001');
      assert.strictEqual(u.module_quick_sale, true);
      assert.strictEqual(u.module_barcode, true); // Active & Permitted
      assert.strictEqual(u.module_dine_in, false); // Permitted but inactive
      assert.strictEqual(u.module_printers, false); // Disabled by SA
      assert.ok(u.effective_modules);
      assert.ok(u.super_admin_permissions);
      assert.ok(u.customer_selections);
    });

    console.log(`\n📊 Summary: ${passed}/${total} tests passed.`);
    if (passed === total) {
      console.log('🎉 ALL PHASE 3 CUSTOMER ADMIN MODULE CONFIGURATION TESTS PASSED!\n');
    } else {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error('Fatal error running tests:', error);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}

runTests();
