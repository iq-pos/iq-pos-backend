const http = require('http');
const fs = require('fs');
const path = require('path');

function get(path, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: 5000,
      path,
      method: 'GET',
      headers: {
        ...(token ? { 'Authorization': `Bearer ${token}` } : {})
      }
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

async function run() {
  console.log('=== VERIFYING CART PAGE – TAX, ROUNDING & PAYMENT METHODS LOADING ===\n');

  // 1. Verify Sync Settings API on localhost:5000
  console.log('1. Querying Sync Settings API (GET /api/settings/sync)...');
  const syncRes = await get('/api/settings/sync');

  if (syncRes.status !== 200 || !syncRes.body || !syncRes.body.success) {
    console.error('❌ Sync Settings API failed:', syncRes);
    process.exit(1);
  }

  const data = syncRes.body;
  console.log('   ✅ API returned HTTP 200 with success: true');

  // Check Tax Configuration
  const hasTax = data.tax_percentage !== undefined || (data.settings && data.settings.tax_percentage !== undefined);
  if (!hasTax) {
    console.error('❌ Tax configuration missing in Sync Settings response');
    process.exit(1);
  }
  console.log(`   ✅ Tax Configuration present: tax_percentage = ${data.tax_percentage}%`);

  // Check Rounding Configuration
  const hasRounding = data.round_off_enabled !== undefined && data.round_off_type !== undefined;
  if (!hasRounding) {
    console.error('❌ Rounding configuration missing in Sync Settings response');
    process.exit(1);
  }
  console.log(`   ✅ Rounding Configuration present: enabled = ${data.round_off_enabled}, type = ${data.round_off_type}, value = ${data.round_off_value}`);

  // Check Available Payment Methods
  if (!Array.isArray(data.payment_methods)) {
    console.error('❌ payment_methods missing or not an array in Sync Settings response');
    process.exit(1);
  }
  const smartOrderingMethods = data.payment_methods.filter(m => {
    const isEnabled = m.is_enabled === 1 || m.is_enabled === true || m.is_enabled === '1' || m.is_enabled === 'true';
    if (!isEnabled) return false;
    const avail = String(m.available_in || 'both').trim().toLowerCase();
    return avail === 'smart ordering' || avail === 'smart_ordering' || avail === 'both';
  });
  console.log(`   ✅ Payment Methods present: total = ${data.payment_methods.length}, enabled for Smart Ordering = ${smartOrderingMethods.length}`);
  smartOrderingMethods.forEach(m => console.log(`      - [${m.code || m.name}] ${m.name} (order: ${m.display_order})`));

  // 2. Verify Frontend Implementation in App.jsx
  console.log('\n2. Verifying App.jsx Cart Data Loading Implementation...');
  const appJsPath = path.join(__dirname, '../../smart_ordering/src/App.jsx');
  const appJs = fs.readFileSync(appJsPath, 'utf8');

  const appChecks = [
    { desc: 'Declares isLoadingCartConfig state', check: appJs.includes('isLoadingCartConfig') },
    { desc: 'Declares cartConfigError state', check: appJs.includes('cartConfigError') },
    { desc: 'Defines loadCartConfig calling fetchSyncSettings', check: appJs.includes('loadCartConfig') && appJs.includes('fetchSyncSettings()') },
    { desc: 'Extracts tax_percentage, round_off and payment_methods', check: appJs.includes('syncData.tax_percentage') && appJs.includes('syncData.round_off_enabled') && appJs.includes('syncData.payment_methods') },
    { desc: 'Triggers loadCartConfig on viewMode === cart', check: appJs.includes("if (viewMode === 'cart')") && appJs.includes('loadCartConfig();') },
    { desc: 'Passes isLoadingConfig and configError to CartView', check: appJs.includes('isLoadingConfig={isLoadingCartConfig}') && appJs.includes('configError={cartConfigError}') },
    { desc: 'Passes onRetryConfig and onBackToMenu to CartView', check: appJs.includes('onRetryConfig={loadCartConfig}') && appJs.includes('onBackToMenu=') },
  ];

  for (const c of appChecks) {
    if (!c.check) {
      console.error(`❌ Check failed in App.jsx: ${c.desc}`);
      process.exit(1);
    }
    console.log(`   ✅ [PASS] ${c.desc}`);
  }

  // 3. Verify Frontend Implementation in CartView.jsx
  console.log('\n3. Verifying CartView.jsx Loader & Error Handling Implementation...');
  const cartJsPath = path.join(__dirname, '../../smart_ordering/src/pages/CartView.jsx');
  const cartJs = fs.readFileSync(cartJsPath, 'utf8');

  const cartChecks = [
    { desc: 'Accepts isLoadingConfig, configError, onRetryConfig props', check: cartJs.includes('isLoadingConfig') && cartJs.includes('configError') && cartJs.includes('onRetryConfig') },
    { desc: 'Renders loading card with spinner when isLoadingConfig is true', check: cartJs.includes('cart-loading-card') && cartJs.includes('spinner') && cartJs.includes('Loading Checkout Details') },
    { desc: 'Renders error card when configError is present', check: cartJs.includes('cart-error-card') && cartJs.includes('Unable to Load Checkout Settings') },
    { desc: 'Displays actual failed API identifier in error card', check: cartJs.includes('Failed API:') && cartJs.includes('configError.api') },
    { desc: 'Displays actual error message in error card', check: cartJs.includes('Error Message:') && cartJs.includes('configError.message') },
    { desc: 'Provides Go Back to Menu button in error card', check: cartJs.includes('Go Back to Menu') && cartJs.includes('onClick={onBackToMenu}') },
    { desc: 'Provides Try Again / Retry button in error card', check: cartJs.includes('Try Again') && cartJs.includes('onClick={onRetryConfig}') },
    { desc: 'Blocks checkout proceeding when configError or loading is active', check: cartJs.includes('isLoadingConfig ? (') && cartJs.includes(': configError ? (') },
  ];

  for (const c of cartChecks) {
    if (!c.check) {
      console.error(`❌ Check failed in CartView.jsx: ${c.desc}`);
      process.exit(1);
    }
    console.log(`   ✅ [PASS] ${c.desc}`);
  }

  console.log('\n=== ALL CART SYNC SETTINGS & ERROR HANDLING CHECKS PASSED (100%) ===');
}

run().catch(err => {
  console.error('Test error:', err);
  process.exit(1);
});
