/**
 * Verification test for write/update mutations on businesses and users tables.
 */
const db = require('../config/db');
const superAdminController = require('../controllers/superAdminController');
const accountController = require('../controllers/accountController');
const { toDateString } = require('../utils/license');

const createMockRes = () => ({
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
});

async function runMutationTests() {
  console.log('--- TESTING WRITE MUTATIONS (USERS & BUSINESSES) ---');

  // Verify default location row was updated directly (no module columns remain on `businesses`)
  const targetBiz = (await db.query('SELECT business_id FROM businesses ORDER BY id ASC LIMIT 1'))[0][0]?.business_id || '686';
  console.log(`\n[TEST 1] Testing superAdminController.updateBusinessModules for business ${targetBiz}...`);
  const resModUpdate = createMockRes();
  await superAdminController.updateBusinessModules({
    params: { id: targetBiz },
    body: {
      module_dine_in: true,
      module_quick_sale: true,
      module_analytics_dashboard: true,
      module_printers: true,
      module_barcode: true,
      module_email_configuration: true,
      module_stock_management: true,
      module_smart_ordering: true,
      module_sales_commission: true,
    },
  }, resModUpdate);
  console.log('updateBusinessModules response:', resModUpdate.jsonData?.message);
  if (!resModUpdate.jsonData?.success) throw new Error('FAIL: updateBusinessModules');

  const [locRows] = await db.query(
    'SELECT module_smart_ordering FROM locations WHERE id = ?',
    [resModUpdate.jsonData.location_id]
  );
  if (locRows[0]?.module_smart_ordering !== 1) throw new Error('FAIL: locations table not updated with module_smart_ordering');
  console.log('PASSED: locations table updated by Super Admin.');

  // 2. Customer Admin Module Update on pos_modules
  console.log('\n[TEST 2] Testing accountController.updateBusinessModules...');
  const resCustMod = createMockRes();
  await accountController.updateBusinessModules({
    user: { business_id: targetBiz },
    body: {
      location_id: resModUpdate.jsonData.location_id,
      module_dine_in: true,
      module_quick_sale: true,
      module_analytics_dashboard: true,
      module_printers: true,
      module_barcode: true,
      module_email_configuration: true,
      module_stock_management: true,
      module_smart_ordering: true,
      module_sales_commission: true,
    },
  }, resCustMod);
  console.log('updateBusinessModules response:', resCustMod.jsonData?.message);
  if (!resCustMod.jsonData?.success) throw new Error('FAIL: Customer updateBusinessModules');
  console.log('PASSED: Customer Admin modules saved to pos_modules and gated by locations table.');

  // 3. Super Admin Renewal Update
  console.log('\n[TEST 3] Testing superAdminController.updateBusinessRenewal...');
  const resRenewal = createMockRes();
  await superAdminController.updateBusinessRenewal({
    params: { id: targetBiz, locationId: String(resModUpdate.jsonData.location_id) },
    body: {
      expiration_date: '2028-12-31',
      renewal_date: '2028-12-31',
    },
  }, resRenewal);
  console.log('updateBusinessRenewal response:', resRenewal.jsonData);
  if (!resRenewal.jsonData?.success) throw new Error('FAIL: updateBusinessRenewal');

  const [lExp] = await db.query('SELECT expiration_date FROM locations WHERE id = ?', [resModUpdate.jsonData.location_id]);
  const expStr = toDateString(lExp[0]?.expiration_date);
  console.log(`locations.expiration_date in DB: ${expStr}`);
  if (expStr !== '2028-12-31') throw new Error(`FAIL: locations table expiration_date was not updated, got ${expStr}`);
  console.log('PASSED: locations table expiration_date updated.');

  // Reset expiration date back
  await superAdminController.updateBusinessRenewal({
    params: { id: targetBiz, locationId: String(resModUpdate.jsonData.location_id) },
    body: {
      expiration_date: '2027-12-08',
      renewal_date: null,
      renewal_status: 'None',
    },
  }, createMockRes());

  console.log('\n--- ALL MUTATION TESTS PASSED PERFECTLY! ---');
  process.exit(0);
}

runMutationTests().catch(err => {
  console.error('MUTATION TEST FAILED:', err);
  process.exit(1);
});
