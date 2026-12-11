/**
 * Verification test for users and businesses separation.
 * Tests DB integrity, auth, account/modules API, and superadmin APIs.
 */
const db = require('../config/db');
const { ensureMandatoryBusinessIdSchema } = require('../config/ensureSchema');
const { getDefaultBusinessId, validateBusinessId } = require('../utils/businessValidator');
const { findLicenseHolder } = require('../services/licenseService');

async function runTests() {
  console.log('--- STARTING USERS & BUSINESSES DECOUPLING VERIFICATION ---');

  // 1. Schema Check
  console.log('\n[TEST 1] Ensuring businesses base table...');
  await ensureMandatoryBusinessIdSchema();

  const [bizRows] = await db.query('SELECT * FROM businesses ORDER BY id ASC');
  console.log(`Found ${bizRows.length} rows in businesses table:`);
  for (const b of bizRows) {
    console.log(`  - Business ID: ${b.business_id}, Company: "${b.company_name}", Status: ${b.status}, DefaultLoc: ${b.default_location_id}`);
  }
  if (bizRows.length === 0) {
    throw new Error('FAIL: businesses table is empty!');
  }
  console.log('PASSED: businesses table populated correctly.');

  const targetBiz = bizRows[0].business_id;

  // 2. Business Validator Helper
  console.log('\n[TEST 2] Testing businessValidator...');
  const defaultBiz = await getDefaultBusinessId();
  console.log(`Default Business ID resolved: "${defaultBiz}"`);
  if (!defaultBiz) {
    throw new Error('FAIL: getDefaultBusinessId returned empty string');
  }

  const validTarget = await validateBusinessId(targetBiz);
  console.log(`validateBusinessId("${targetBiz}") result:`, validTarget);
  if (!validTarget.valid) {
    throw new Error(`FAIL: validateBusinessId("${targetBiz}") was invalid`);
  }
  console.log('PASSED: businessValidator functions correctly with businesses table.');

  // 3. License Service Helper
  console.log('\n[TEST 3] Testing licenseService.findLicenseHolder...');
  const holder = await findLicenseHolder(targetBiz);
  console.log(`findLicenseHolder("${targetBiz}") result:`, {
    business_id: holder?.business_id,
    location_id: holder?.location_id,
    company_name: holder?.company_name,
    expiration_date: holder?.expiration_date,
    username: holder?.username,
  });
  if (!holder || holder.business_id !== targetBiz) {
    throw new Error(`FAIL: findLicenseHolder did not return business ${targetBiz}`);
  }
  console.log('PASSED: licenseService successfully reads from locations table.');

  // 4. Test Super Admin Controller functions directly
  console.log('\n[TEST 4] Testing superAdminController functions...');
  const superAdminController = require('../controllers/superAdminController');

  const createMockRes = () => {
    const res = {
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
    return res;
  };

  // Test getDashboardOverview
  const resOverview = createMockRes();
  await superAdminController.getDashboardOverview({}, resOverview);
  console.log('Overview response:', resOverview.jsonData);
  if (!resOverview.jsonData?.success || resOverview.jsonData?.overview?.total_businesses < 1) {
    throw new Error('FAIL: getDashboardOverview returned invalid data');
  }
  console.log('PASSED: getDashboardOverview uses businesses table.');

  // Test getBusinesses
  const resBusinesses = createMockRes();
  await superAdminController.getBusinesses({}, resBusinesses);
  console.log(`getBusinesses count: ${resBusinesses.jsonData?.count}`);
  const bizInList = resBusinesses.jsonData?.businesses?.find((b) => b.business_id === targetBiz);
  console.log(`Business ${targetBiz} in list:`, {
    business_id: bizInList?.business_id,
    business_name: bizInList?.business_name,
    status: bizInList?.status,
    location_count: bizInList?.locations?.length,
  });
  if (!bizInList) {
    throw new Error(`FAIL: business ${targetBiz} not found in getBusinesses`);
  }
  console.log('PASSED: getBusinesses list fetched from businesses & locations.');

  // Test getBusinessById
  const resById = createMockRes();
  await superAdminController.getBusinessById({ params: { id: targetBiz } }, resById);
  console.log(`getBusinessById("${targetBiz}") result:`, {
    business_id: resById.jsonData?.business?.business_id,
    company_name: resById.jsonData?.business?.company_name,
    locations_count: resById.jsonData?.locations?.length,
    total_orders: resById.jsonData?.business?.total_orders,
  });
  if (!resById.jsonData?.success || !Array.isArray(resById.jsonData?.locations)) {
    throw new Error('FAIL: getBusinessById failed');
  }
  console.log('PASSED: getBusinessById successfully queried businesses and locations tables.');

  // 5. Test Account Controller getBusinessModules
  console.log('\n[TEST 5] Testing accountController.getBusinessModules...');
  const accountController = require('../controllers/accountController');
  const resModules = createMockRes();
  await accountController.getBusinessModules({
    user: { business_id: targetBiz },
    query: {},
    headers: {},
  }, resModules);
  console.log(`getBusinessModules("${targetBiz}") result:`, {
    success: resModules.jsonData?.success,
    location_id: resModules.jsonData?.location_id,
    company_name: resModules.jsonData?.business?.company_name,
    super_admin_permissions: resModules.jsonData?.super_admin_permissions,
    customer_selections: resModules.jsonData?.customer_selections,
    effective_modules: resModules.jsonData?.effective_modules,
  });
  if (!resModules.jsonData?.success || !resModules.jsonData?.business) {
    throw new Error('FAIL: getBusinessModules failed');
  }
  console.log('PASSED: getBusinessModules returned full profile and permissions from locations table.');

  console.log('\n--- ALL VERIFICATION TESTS PASSED SUCCESSFULLY! ---');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('\nTEST FAILED WITH ERROR:', err);
  process.exit(1);
});
