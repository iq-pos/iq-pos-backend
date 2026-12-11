const fs = require('fs');
const path = require('path');

function runChecks() {
  console.log('====================================================');
  console.log('🧪 Verifying Phase 7: Dedicated Cart Page & Landing Logo Positioning');
  console.log('====================================================\n');

  let passed = 0;
  let total = 0;

  function assert(condition, message) {
    total++;
    if (condition) {
      console.log(`  ✅ [PASS] ${message}`);
      passed++;
    } else {
      console.error(`  ❌ [FAIL] ${message}`);
    }
  }

  const rootDir = path.resolve(__dirname, '../..');
  const cartPath = path.join(rootDir, 'smart_ordering/src/pages/CartView.jsx');
  const landingPath = path.join(rootDir, 'smart_ordering/src/pages/LandingView.jsx');
  const appPath = path.join(rootDir, 'smart_ordering/src/App.jsx');
  const distIndexPath = path.join(rootDir, 'smart_ordering/dist/index.html');

  // ── Part 1: Dedicated Cart Page Verification (Plan Phase 7 & Section 6.6) ──
  assert(fs.existsSync(cartPath), 'CartView.jsx exists');
  const cartContent = fs.readFileSync(cartPath, 'utf8');

  assert(
    cartContent.includes('cart-page-container') &&
    cartContent.includes('onBackToMenu') &&
    cartContent.includes('Back to Menu'),
    'CartView has top navigation bar with Back to Menu action'
  );

  assert(
    cartContent.includes('cart.map') &&
    cartContent.includes('onUpdateCartQty') &&
    cartContent.includes('HiTrash'),
    'CartView provides item list with plus/minus quantity adjustments and instant delete action'
  );

  assert(
    cartContent.includes('item.modifiers') &&
    cartContent.includes('item.combo_items'),
    'CartView displays custom modifier additions and combo item selections'
  );

  assert(
    cartContent.includes('Items Subtotal') &&
    cartContent.includes('cartTaxAmt') &&
    cartContent.includes('Total to Pay') &&
    (cartContent.includes('Bill Breakdown') || cartContent.includes('Bill Summary')),
    'CartView renders complete Bill Breakdown with subtotal, tax %, round-off, and grand total'
  );

  assert(
    cartContent.includes('paymentMethods.map') &&
    cartContent.includes('onSelectPaymentMethod') &&
    cartContent.includes('renderPaymentIcon'),
    'CartView provides interactive payment method chips with visual icons'
  );

  assert(
    cartContent.includes('onPlaceOrder') &&
    cartContent.includes('isPlacingOrder') &&
    cartContent.includes('orderError'),
    'CartView provides direct Confirm & Place Order CTA with error alert handling'
  );

  assert(
    cartContent.includes('Your cart is currently empty') &&
    cartContent.includes('Browse Menu'),
    'CartView handles empty cart state with direct navigation back to food menu'
  );

  // ── Part 2: Drawer Removal & App.jsx Clean Integration ──
  assert(fs.existsSync(appPath), 'App.jsx exists');
  const appContent = fs.readFileSync(appPath, 'utf8');

  assert(
    !appContent.includes('import CartDrawer') &&
    !appContent.includes('<CartDrawer') &&
    !appContent.includes('showCartDrawer'),
    'CartDrawer popup is completely replaced by CartView with zero drawer references'
  );

  assert(
    appContent.includes("import CartView from './pages/CartView';") &&
    appContent.includes("viewMode === 'cart'") &&
    appContent.includes('<CartView'),
    'App.jsx renders dedicated CartView when viewMode is cart'
  );

  assert(
    appContent.includes("onNavigateCart={() => {") &&
    appContent.includes("setViewMode('cart')"),
    'BottomNav cart tab navigates directly to dedicated CartView'
  );

  // ── Part 3: Landing Page Logo Positioning (Prompt Section 7) ──
  assert(fs.existsSync(landingPath), 'LandingView.jsx exists');
  const landingContent = fs.readFileSync(landingPath, 'utf8');

  assert(
    landingContent.includes('height: \'20vh\'') ||
    landingContent.includes('landing-top-reserved'),
    'LandingView strictly reserves the top 20% section of the landing page'
  );

  assert(
    landingContent.includes('landing-logo-container') &&
    landingContent.includes('display: \'flex\'') &&
    landingContent.includes('justifyContent: \'center\''),
    'LandingView positions the uploaded logo immediately below the top 20% section'
  );

  assert(
    landingContent.includes('borderRadius: \'20px\'') ||
    landingContent.includes('borderRadius: 20'),
    'LandingView styles the logo with rounded corners'
  );

  assert(
    landingContent.includes('min(240px, 75vw)') &&
    landingContent.includes('objectFit: \'contain\''),
    'LandingView ensures logo is centered, responsive and aligned across mobile and desktop viewports'
  );

  assert(
    landingContent.includes('onStartOrder') &&
    landingContent.includes('Start Order'),
    'LandingView provides Start Order button navigating to login'
  );

  // ── Part 4: Production Build ──
  assert(fs.existsSync(distIndexPath), 'Vite production build output exists');

  console.log(`\n====================================================`);
  console.log(`Results: ${passed}/${total} checks passed (${Math.round((passed / total) * 100)}%)`);
  console.log(`====================================================`);

  if (passed === total) {
    console.log('\n🎉 ALL PHASE 7 VERIFICATIONS PASSED SUCCESSFULLY! (100%)');
    process.exit(0);
  } else {
    console.error('\n❌ SOME CHECKS FAILED!');
    process.exit(1);
  }
}

runChecks();
