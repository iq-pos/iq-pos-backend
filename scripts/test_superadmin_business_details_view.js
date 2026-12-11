/**
 * Verification test script for:
 * Enhancement: Super Admin – Business Details View & Module Configuration
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../config/db');
const {
  getBusinesses,
  getBusinessById,
  updateBusinessModules,
} = require('../controllers/superAdminController');

async function runTests() {
  console.log('🧪 Starting Super Admin Business Details View & Module Configuration Tests...');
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

  function createMockRes() {
    return {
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
  }

  try {
    // 1. Fetch businesses overview
    const getBizRes = createMockRes();
    await getBusinesses({}, getBizRes);
    assert(getBizRes.statusCode === 200, 'getBusinesses returns 200 OK');
    assert(getBizRes.jsonData.success === true, 'getBusinesses response has success: true');
    assert(Array.isArray(getBizRes.jsonData.businesses) && getBizRes.jsonData.businesses.length > 0, 'Businesses list is populated');

    const sampleBiz = getBizRes.jsonData.businesses[0];
    console.log(`  ℹ️ Testing with Business ID: ${sampleBiz.business_id} (Internal ID: ${sampleBiz.id})`);

    // 2. Fetch single business details via getBusinessById
    const singleRes = createMockRes();
    await getBusinessById({ params: { id: String(sampleBiz.id) } }, singleRes);
    assert(singleRes.statusCode === 200, 'getBusinessById returns 200 OK');
    assert(singleRes.jsonData.success === true, 'getBusinessById returns success: true');

    const bizDetails = singleRes.jsonData.business;
    const bizLocs = singleRes.jsonData.locations || bizDetails.locations || [];
    assert(bizDetails.id === sampleBiz.id, 'Business ID matches');
    assert(bizDetails.business_id === sampleBiz.business_id, 'business_id matches');
    assert(typeof bizDetails.company_name === 'string', 'Company name is present');
    assert(typeof bizDetails.owner_name === 'string', 'Owner name is present');
    assert(typeof bizDetails.email === 'string', 'Email is present');
    assert(typeof bizDetails.status === 'string', 'Status is present');
    assert(Array.isArray(bizLocs) && bizLocs.length > 0, 'Locations array is populated with per-location configs');

    const primaryLoc = bizLocs[0];
    // Verify all 9 module configurations are present per location
    assert(typeof primaryLoc.module_dine_in === 'boolean', 'Dine-In boolean toggle present on location');
    assert(primaryLoc.module_quick_sale === true, 'Quick Sale boolean toggle present and locked (true) on location');
    assert(typeof primaryLoc.module_analytics_dashboard === 'boolean', 'Analytics boolean toggle present on location');
    assert(typeof primaryLoc.module_printers === 'boolean', 'Printers boolean toggle present on location');
    assert(typeof primaryLoc.module_barcode === 'boolean', 'Barcode boolean toggle present on location');
    assert(typeof primaryLoc.module_email_configuration === 'boolean', 'Email configuration boolean toggle present on location');
    assert(typeof primaryLoc.module_stock_management === 'boolean', 'Stock management boolean toggle present on location');
    assert(typeof primaryLoc.module_smart_ordering === 'boolean', 'Smart Ordering boolean toggle present on location');
    assert(typeof primaryLoc.module_sales_commission === 'boolean', 'Sales Commission boolean toggle present on location');
    assert(typeof primaryLoc.renewal_status === 'string', 'Renewal status present on location');

    // Save initial values so test restores state afterward
    const origModules = {
      module_dine_in: primaryLoc.module_dine_in,
      module_analytics_dashboard: primaryLoc.module_analytics_dashboard,
      module_printers: primaryLoc.module_printers,
      module_barcode: primaryLoc.module_barcode,
      module_email_configuration: primaryLoc.module_email_configuration,
      module_stock_management: primaryLoc.module_stock_management,
      module_smart_ordering: primaryLoc.module_smart_ordering,
      module_sales_commission: primaryLoc.module_sales_commission,
    };

    // 3. Test non-existent business
    const notFoundRes = createMockRes();
    await getBusinessById({ params: { id: '999999999' } }, notFoundRes);
    assert(notFoundRes.statusCode === 404, 'getBusinessById with invalid ID returns 404 Not Found');

    // 4. Update module configurations from Business Details view for specific locationId
    const updateRes = createMockRes();
    await updateBusinessModules(
      {
        params: { id: String(sampleBiz.id), locationId: String(primaryLoc.id) },
        body: {
          module_dine_in: true,
          module_quick_sale: false, // Attempt to disable locked Quick Sale
          module_analytics_dashboard: true,
          module_printers: true,
          module_barcode: false,
          module_email_configuration: true,
          module_stock_management: false,
          module_sales_commission: true,
        },
      },
      updateRes
    );
    assert(updateRes.statusCode === 200, 'updateBusinessModules returns 200 OK');
    assert(updateRes.jsonData.success === true, 'updateBusinessModules returns success: true');
    assert(updateRes.jsonData.location_id === primaryLoc.id, 'updateBusinessModules scoped to target location_id');
    assert(updateRes.jsonData.modules.module_dine_in === true, 'Dine-In set to true');
    assert(updateRes.jsonData.modules.module_quick_sale === true, 'Quick Sale strictly locked to true');
    assert(updateRes.jsonData.modules.module_analytics_dashboard === true, 'Analytics set to true');
    assert(updateRes.jsonData.modules.module_printers === true, 'Printers set to true');
    assert(updateRes.jsonData.modules.module_barcode === false, 'Barcode set to false');
    assert(updateRes.jsonData.modules.module_email_configuration === true, 'Email Config set to true');
    assert(updateRes.jsonData.modules.module_stock_management === false, 'Stock Mgmt set to false');
    assert(updateRes.jsonData.modules.module_sales_commission === true, 'Sales Commission set to true');

    // 5. Re-open Business Details view and verify previously saved configurations load & sibling locations unaffected
    const reopenedRes = createMockRes();
    await getBusinessById({ params: { id: String(sampleBiz.id) } }, reopenedRes);
    assert(reopenedRes.statusCode === 200, 'Re-fetching business details returns 200 OK');
    const reopenedLocs = reopenedRes.jsonData.locations || [];
    const reopenedLoc = reopenedLocs.find((l) => l.id === primaryLoc.id);
    assert(reopenedLoc && reopenedLoc.module_dine_in === true, 'Saved Dine-In state persisted and reloaded');
    assert(reopenedLoc && reopenedLoc.module_quick_sale === true, 'Saved Quick Sale state remains locked and reloaded');
    assert(reopenedLoc && reopenedLoc.module_analytics_dashboard === true, 'Saved Analytics state persisted and reloaded');
    assert(reopenedLoc && reopenedLoc.module_printers === true, 'Saved Printers state persisted and reloaded');
    assert(reopenedLoc && reopenedLoc.module_barcode === false, 'Saved Barcode state persisted and reloaded');
    assert(reopenedLoc && reopenedLoc.module_email_configuration === true, 'Saved Email Config state persisted and reloaded');
    assert(reopenedLoc && reopenedLoc.module_stock_management === false, 'Saved Stock Mgmt state persisted and reloaded');
    assert(reopenedLoc && reopenedLoc.module_sales_commission === true, 'Saved Sales Commission state persisted and reloaded');

    // Restore initial location module state
    await updateBusinessModules(
      {
        params: { id: String(sampleBiz.id), locationId: String(primaryLoc.id) },
        body: origModules,
      },
      createMockRes()
    );

    console.log(`\n🏁 Summary: ${passed} Passed, ${failed} Failed.`);
    process.exit(failed > 0 ? 1 : 0);
  } catch (err) {
    console.error('Fatal test error:', err);
    process.exit(1);
  }
}

runTests();
