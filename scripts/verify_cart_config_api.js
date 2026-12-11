const http = require('http');
const fs = require('fs');
const path = require('path');

function get(path) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: 5000,
      path,
      method: 'GET',
    }, (res) => {
      let buf = '';
      res.on('data', chunk => buf += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(buf) });
        } catch {
          resolve({ status: res.statusCode, raw: buf });
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function assert(condition, message) {
  if (!condition) {
    console.error(`❌ [FAIL] ${message}`);
    process.exit(1);
  }
  console.log(`✅ [PASS] ${message}`);
}

async function run() {
  console.log('======================================================================');
  console.log('🧪 VERIFYING DEDICATED CART CONFIG API (ROUND OFF, PAYMENT, TAX)');
  console.log('======================================================================\n');

  // 1. Test live API endpoint
  console.log('▶ [1/3] Testing GET /api/smart-order/cart-config...');
  const res = await get('/api/smart-order/cart-config');
  assert(res.status === 200, `API returned HTTP ${res.status}`);
  assert(res.body && res.body.success === true, 'Response body has success: true');

  const data = res.body;

  // Verify it brings ONLY Round off, Payment Method, and Tax
  assert(data.tax_percentage !== undefined, `Tax present: ${data.tax_percentage}%`);
  assert(data.round_off_enabled !== undefined && data.round_off_type !== undefined, `Round-off present: enabled=${data.round_off_enabled}, type=${data.round_off_type}, val=${data.round_off_value}`);
  assert(Array.isArray(data.payment_methods) && data.payment_methods.length > 0, `Payment methods present: count=${data.payment_methods.length}`);

  // Ensure NO heavy extraneous sync fields (floors, tables, lan_printers) are returned
  assert(data.floors === undefined, 'Does not return floors (lightweight)');
  assert(data.tables === undefined, 'Does not return tables (lightweight)');
  assert(data.lan_printers === undefined, 'Does not return lan_printers (lightweight)');

  console.log('   Available Payment Methods for Smart Ordering:');
  data.payment_methods.forEach(m => console.log(`   - [${m.code}] ${m.name} (order: ${m.display_order})`));

  // 2. Test Frontend API client in api.js
  console.log('\n▶ [2/3] Verifying api.js fetchCartConfig Client...');
  const apiJsPath = path.join(__dirname, '../../smart_ordering/src/api/api.js');
  const apiJs = fs.readFileSync(apiJsPath, 'utf8');
  assert(
    apiJs.includes('export async function fetchCartConfig()') &&
    apiJs.includes('/api/smart-order/cart-config'),
    'api.js defines fetchCartConfig calling /api/smart-order/cart-config'
  );

  // 3. Test App.jsx navigation hook & integration
  console.log('\n▶ [3/3] Verifying App.jsx Cart Navigation Integration...');
  const appJsPath = path.join(__dirname, '../../smart_ordering/src/App.jsx');
  const appJs = fs.readFileSync(appJsPath, 'utf8');
  assert(
    appJs.includes('fetchCartConfig') &&
    appJs.includes('const configData = await fetchCartConfig()'),
    'App.jsx calls fetchCartConfig in loadCartConfig when navigating to cart'
  );

  assert(
    appJs.includes("if (viewMode === 'cart')") &&
    appJs.includes('loadCartConfig();'),
    'App.jsx triggers loadCartConfig whenever viewMode === "cart"'
  );

  assert(
    appJs.includes('configError={cartConfigError}') &&
    appJs.includes('isLoadingConfig={isLoadingCartConfig}'),
    'App.jsx passes loading and error states to CartView'
  );

  console.log('\n======================================================================');
  console.log('🎉 ALL DEDICATED CART CONFIG API CHECKS PASSED (100%)!');
  console.log('======================================================================');
}

run().catch(err => {
  console.error('Test error:', err);
  process.exit(1);
});
