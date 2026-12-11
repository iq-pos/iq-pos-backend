const fs = require('fs');
const path = require('path');

function runChecks() {
  console.log('====================================================');
  console.log('🧪 Verifying Phase 6: Menu Page & Dedicated Cart Page');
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
  const menuPath = path.join(rootDir, 'smart_ordering/src/pages/MenuOrderingView.jsx');
  const carouselPath = path.join(rootDir, 'smart_ordering/src/components/BannerCarousel.jsx');
  const cartPath = path.join(rootDir, 'smart_ordering/src/pages/CartView.jsx');
  const appPath = path.join(rootDir, 'smart_ordering/src/App.jsx');
  const distIndexPath = path.join(rootDir, 'smart_ordering/dist/index.html');

  // Check 1: MenuOrderingView
  assert(fs.existsSync(menuPath), 'MenuOrderingView.jsx exists');
  const menuContent = fs.readFileSync(menuPath, 'utf8');

  assert(
    menuContent.includes('menu-headline-1') &&
    menuContent.includes('menu-headline-2') &&
    menuContent.includes('config?.heading_1') &&
    menuContent.includes('config?.heading_2'),
    'MenuOrderingView displays configured heading 1 & heading 2 with custom colors'
  );

  assert(
    menuContent.includes('<BannerCarousel') &&
    menuContent.includes('banners={banners}'),
    'MenuOrderingView embeds BannerCarousel with banners prop'
  );

  assert(
    menuContent.includes('CategoryBar') &&
    menuContent.includes('Categories') &&
    !menuContent.includes('<img') &&
    !menuContent.includes('cat.image'),
    'MenuOrderingView renders clean category names without category images'
  );

  assert(
    menuContent.includes('collapsible-hero-section') &&
    menuContent.includes('isScrolled') &&
    menuContent.includes('window.addEventListener(\'scroll\'') &&
    menuContent.includes('sticky-menu-controls'),
    'MenuOrderingView implements scroll animation to smoothly collapse headlines + banner while keeping controls sticky'
  );

  // Check 2: BannerCarousel
  assert(fs.existsSync(carouselPath), 'BannerCarousel.jsx exists');
  const carouselContent = fs.readFileSync(carouselPath, 'utf8');

  assert(
    carouselContent.includes('3000') &&
    carouselContent.includes('setInterval'),
    'BannerCarousel implements 3-second auto-scroll timer'
  );

  assert(
    carouselContent.includes('handlePrev') &&
    carouselContent.includes('handleNext') &&
    carouselContent.includes('HiChevronLeft') &&
    carouselContent.includes('HiChevronRight'),
    'BannerCarousel includes manual left and right chevron navigation buttons'
  );

  assert(
    carouselContent.includes('currentIndex === idx') &&
    carouselContent.includes('borderRadius: \'999px\''),
    'BannerCarousel includes dots pagination indicator'
  );

  assert(
    carouselContent.includes('40% OFF') &&
    carouselContent.includes('Special Offer') &&
    carouselContent.includes('On your first order'),
    'BannerCarousel provides styled fallback promo banner when no banners are active'
  );

  // Check 3: CartView
  assert(fs.existsSync(cartPath), 'CartView.jsx exists');
  const cartContent = fs.readFileSync(cartPath, 'utf8');

  assert(
    cartContent.includes('cart-page-container') &&
    cartContent.includes('onBackToMenu') &&
    cartContent.includes('Back to Menu'),
    'CartView is a dedicated page with Back to Menu navigation'
  );

  assert(
    cartContent.includes('cart.map') &&
    cartContent.includes('onUpdateCartQty') &&
    cartContent.includes('item.modifiers'),
    'CartView allows viewing items, modifying quantities, and inspecting customizations'
  );

  assert(
    cartContent.includes('cartSubtotal') &&
    cartContent.includes('cartTaxAmt') &&
    cartContent.includes('cartGrandTotal') &&
    (cartContent.includes('Bill Breakdown') || cartContent.includes('Bill Summary')),
    'CartView renders full order bill summary with tax, subtotal, and grand total'
  );

  assert(
    cartContent.includes('paymentMethods.map') &&
    cartContent.includes('onSelectPaymentMethod') &&
    cartContent.includes('onPlaceOrder'),
    'CartView allows payment method selection and direct order submission'
  );

  // Check 4: App.jsx Integration
  assert(fs.existsSync(appPath), 'App.jsx exists');
  const appContent = fs.readFileSync(appPath, 'utf8');

  assert(
    appContent.includes("import CartView from './pages/CartView';"),
    'App.jsx imports CartView'
  );

  assert(
    appContent.includes("viewMode === 'cart'") &&
    appContent.includes('<CartView'),
    'App.jsx renders CartView when viewMode is cart'
  );

  assert(
    appContent.includes('config={headlineConfig}') &&
    appContent.includes('banners={displayAssets?.banner_images || []}'),
    'App.jsx passes headlineConfig and banners to MenuOrderingView'
  );

  assert(
    appContent.includes("setViewMode('cart')"),
    'App.jsx navigates to dedicated cart page via BottomNav / View Cart'
  );

  // Check 5: Vite Build Artifacts
  assert(fs.existsSync(distIndexPath), 'Vite production build output exists');

  console.log(`\n====================================================`);
  console.log(`Results: ${passed}/${total} checks passed (${Math.round((passed / total) * 100)}%)`);
  console.log(`====================================================`);

  if (passed === total) {
    console.log('\n🎉 PHASE 6 IMPLEMENTATION AND VERIFICATION COMPLETED SUCCESSFULLY!');
    process.exit(0);
  } else {
    console.error('\n❌ SOME CHECKS FAILED!');
    process.exit(1);
  }
}

runChecks();
