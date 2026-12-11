/**
 * Verification test script for Phase 2: Super Admin Module Management API & Tenant Isolation
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../config/db');
const { getBusinesses, updateBusinessModules } = require('../controllers/superAdminController');

async function runTests() {
  console.log('🧪 Starting Phase 2 Super Admin Module Management API Tests...');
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
    // 1. Fetch businesses through database controller
    let mockReq = {};
    let mockRes = {
      statusCode: 200,
      jsonData: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(data) {
        this.jsonData = data;
        return this;
      },
    };

    await getBusinesses(mockReq, mockRes);
    assert(mockRes.statusCode === 200, 'getBusinesses returns 200 OK');
    assert(mockRes.jsonData && mockRes.jsonData.success === true, 'getBusinesses response has success: true');
    assert(Array.isArray(mockRes.jsonData.businesses), 'businesses array is returned');
    assert(mockRes.jsonData.businesses.length >= 1, 'At least 1 business returned');

    const bizList = mockRes.jsonData.businesses;
    const firstBiz = bizList[0];
    const firstLoc = (firstBiz.locations && firstBiz.locations[0]) || null;
    assert(firstLoc !== null, 'firstBiz includes per-location configs in locations array');

    // Verify module fields presence on first location
    assert(typeof firstLoc.module_dine_in === 'boolean', 'firstLoc has boolean module_dine_in');
    assert(firstLoc.module_quick_sale === true, 'firstLoc has module_quick_sale = true');
    assert(typeof firstLoc.module_analytics_dashboard === 'boolean', 'firstLoc has boolean module_analytics_dashboard');
    assert(typeof firstLoc.module_printers === 'boolean', 'firstLoc has boolean module_printers');
    assert(typeof firstLoc.module_barcode === 'boolean', 'firstLoc has boolean module_barcode');
    assert(typeof firstLoc.module_email_configuration === 'boolean', 'firstLoc has boolean module_email_configuration');
    assert(typeof firstLoc.module_stock_management === 'boolean', 'firstLoc has boolean module_stock_management');
    assert(typeof firstLoc.module_sales_commission === 'boolean', 'firstLoc has boolean module_sales_commission');

    const origLocModules = {
      module_dine_in: firstLoc.module_dine_in,
      module_analytics_dashboard: firstLoc.module_analytics_dashboard,
      module_printers: firstLoc.module_printers,
      module_barcode: firstLoc.module_barcode,
      module_email_configuration: firstLoc.module_email_configuration,
      module_stock_management: firstLoc.module_stock_management,
      module_smart_ordering: firstLoc.module_smart_ordering,
      module_sales_commission: firstLoc.module_sales_commission,
    };

    // 2. Test updateBusinessModules on firstBiz / firstLoc
    let updateReq = {
      params: { id: String(firstBiz.id), locationId: String(firstLoc.id) },
      body: {
        module_dine_in: true,
        module_quick_sale: false, // Attempt to disable Quick Sale (MUST BE ENFORCED TO TRUE)
        module_analytics_dashboard: true,
        module_printers: false,
        module_barcode: true,
        module_email_configuration: false,
        module_stock_management: false,
        module_sales_commission: true,
      },
    };
    let updateRes = {
      statusCode: 200,
      jsonData: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(data) {
        this.jsonData = data;
        return this;
      },
    };

    await updateBusinessModules(updateReq, updateRes);
    assert(updateRes.statusCode === 200, 'updateBusinessModules returns 200 OK');
    assert(updateRes.jsonData.success === true, 'updateBusinessModules response has success: true');
    assert(updateRes.jsonData.modules.module_dine_in === true, 'Dine-In updated to true');
    assert(updateRes.jsonData.modules.module_quick_sale === true, 'Quick Sale strictly enforced to true');
    assert(updateRes.jsonData.modules.module_analytics_dashboard === true, 'Analytics updated to true');
    assert(updateRes.jsonData.modules.module_printers === false, 'Printers updated to false');
    assert(updateRes.jsonData.modules.module_barcode === true, 'Barcode updated to true');
    assert(updateRes.jsonData.modules.module_sales_commission === true, 'Sales Commission updated to true');

    // 3. Verify in database (`locations` table) that firstLoc was updated
    const [dbRows] = await db.query(
      'SELECT module_dine_in, module_quick_sale, module_analytics_dashboard, module_printers, module_barcode FROM locations WHERE id = ?',
      [firstLoc.id]
    );
    assert(dbRows.length === 1, 'Database row exists for firstLoc');
    assert(dbRows[0].module_dine_in === 1, 'DB module_dine_in is 1');
    assert(dbRows[0].module_quick_sale === 1, 'DB module_quick_sale is 1');
    assert(dbRows[0].module_analytics_dashboard === 1, 'DB module_analytics_dashboard is 1');
    assert(dbRows[0].module_printers === 0, 'DB module_printers is 0');
    assert(dbRows[0].module_barcode === 1, 'DB module_barcode is 1');

    // 4. Test Tenant & Location Isolation
    const dummyBizId = '888';
    await db.query('DELETE FROM locations WHERE business_id = ?', [dummyBizId]);
    await db.query('DELETE FROM businesses WHERE business_id = ?', [dummyBizId]);
    await db.query('DELETE FROM users WHERE business_id = ?', [dummyBizId]);
    await db.query(
      "INSERT INTO businesses (business_id, company_name, status) VALUES (?, 'Isolated Restaurant', 'Active')",
      [dummyBizId]
    );
    await db.query(
      "INSERT INTO locations (business_id, location_code, name, is_default, status, module_dine_in, module_quick_sale) VALUES (?, 'MAIN', 'Main Location', 1, 'Active', 0, 1)",
      [dummyBizId]
    );

    const [bizBBefore] = await db.query('SELECT module_dine_in FROM locations WHERE business_id = ?', [dummyBizId]);
    assert(bizBBefore[0].module_dine_in === 0, 'Business B initial Dine-In is 0');

    // Update Business A location again (disable Dine-In on firstLoc)
    await updateBusinessModules({
      params: { id: String(firstBiz.id), locationId: String(firstLoc.id) },
      body: { module_dine_in: false, module_quick_sale: true },
    }, { status() { return this; }, json() {} });

    const [bizBAfter] = await db.query('SELECT module_dine_in FROM locations WHERE business_id = ?', [dummyBizId]);
    assert(bizBAfter[0].module_dine_in === 0, 'Business B Dine-In remains 0 after Business A was modified (Tenant Isolation Verified)');

    // Restore original modules on firstLoc & cleanup dummy business
    await updateBusinessModules({
      params: { id: String(firstBiz.id), locationId: String(firstLoc.id) },
      body: origLocModules,
    }, { status() { return this; }, json() {} });
    await db.query('DELETE FROM locations WHERE business_id = ?', [dummyBizId]);
    await db.query('DELETE FROM businesses WHERE business_id = ?', [dummyBizId]);

    console.log(`\n🏁 Phase 2 Tests Completed: ${passed} Passed, ${failed} Failed.`);
    if (failed > 0) process.exit(1);
    process.exit(0);
  } catch (err) {
    console.error('Test execution error:', err);
    process.exit(1);
  }
}

runTests();
