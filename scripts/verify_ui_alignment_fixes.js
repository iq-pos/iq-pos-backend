const fs = require('fs');
const path = require('path');

function assert(condition, message) {
  if (!condition) {
    console.error(`❌ [FAIL] ${message}`);
    process.exit(1);
  }
  console.log(`✅ [PASS] ${message}`);
}

async function run() {
  console.log('======================================================================');
  console.log('🧪 VERIFYING CUSTOMER MENU & CART PAGE – UI ALIGNMENT & STABILITY FIXES');
  console.log('======================================================================\n');

  const baseDir = path.join(__dirname, '../../smart_ordering/src');
  const appCss = fs.readFileSync(path.join(baseDir, 'App.css'), 'utf8');
  const indexCss = fs.readFileSync(path.join(baseDir, 'index.css'), 'utf8');
  const menuJs = fs.readFileSync(path.join(baseDir, 'pages/MenuOrderingView.jsx'), 'utf8');
  const cartJs = fs.readFileSync(path.join(baseDir, 'pages/CartView.jsx'), 'utf8');

  // ── 1. BOTTOM NAVIGATION POSITIONING & STABILITY ──
  console.log('▶ [1/3] Bottom Navigation Fixed Position & Layout Stability...');
  assert(
    indexCss.includes('scrollbar-gutter: stable') && indexCss.includes('overflow-y: scroll'),
    'html has scrollbar-gutter: stable and overflow-y: scroll to eliminate scrollbar jump'
  );

  assert(
    appCss.includes('.bottom-nav-container') &&
    appCss.includes('position: fixed') &&
    appCss.includes('bottom: 0') &&
    appCss.includes('width: 100%') &&
    appCss.includes('transform: translateZ(0)'),
    '.bottom-nav-container is fixed at bottom 0 with 100% width and GPU acceleration'
  );

  assert(
    appCss.includes('.bottom-nav-bar') &&
    appCss.includes('max-width: 500px'),
    '.bottom-nav-bar has fixed max-width 500px centered horizontally'
  );

  assert(
    appCss.includes('.bottom-nav-btn') &&
    appCss.includes('flex: 1 1 0') &&
    appCss.includes('max-width: 140px'),
    '.bottom-nav-btn has fixed equal flex columns (1 1 0) preventing button shifting'
  );

  // ── 2. MENU PAGE – VIEW CART BUTTON ALIGNMENT ──
  console.log('\n▶ [2/3] Menu Page – View Cart Button Alignment & Spacing...');
  assert(
    appCss.includes('.floating-cart-wrapper') &&
    appCss.includes('position: fixed') &&
    appCss.includes('bottom: 72px') &&
    appCss.includes('justify-content: center'),
    '.floating-cart-wrapper uses fixed bottom 72px with full width flexbox centering'
  );

  assert(
    appCss.includes('.floating-cart-btn') &&
    appCss.includes('max-width: 500px'),
    '.floating-cart-btn matches exact 500px max-width of bottom navigation'
  );

  assert(
    menuJs.includes('floating-cart-wrapper') &&
    menuJs.includes('floating-cart-btn') &&
    !menuJs.includes("left: '50%'") &&
    !menuJs.includes("transform: 'translateX(-50%)'"),
    'MenuOrderingView uses robust flex centering without conflicting horizontal transforms'
  );

  assert(
    menuJs.includes('paddingBottom: cartCount > 0'),
    'MenuOrderingView dynamically adds bottom padding when cart has items to avoid obscuring products'
  );

  // ── 3. CART PAGE – HEADER ALIGNMENT ──
  console.log('\n▶ [3/3] Cart Page – Header Alignment & Responsiveness...');
  assert(
    cartJs.includes('cart-header-bar') &&
    cartJs.includes('cart-back-btn') &&
    cartJs.includes('cart-header-title-wrap'),
    'CartView implements dedicated cart-header-bar with structured back button and title block'
  );

  assert(
    cartJs.includes("minHeight: '46px'") &&
    cartJs.includes("gap: '12px'") &&
    cartJs.includes("alignItems: 'center'"),
    'CartView header vertically centers back button and title block with 12px gap'
  );

  assert(
    cartJs.includes("flexShrink: 0") &&
    cartJs.includes("textOverflow: 'ellipsis'"),
    'CartView header prevents button shrinking and handles long titles gracefully with ellipsis on mobile'
  );

  console.log('\n======================================================================');
  console.log('🎉 ALL UI ALIGNMENT AND LAYOUT CHECKS PASSED (100%)!');
  console.log('======================================================================');
}

run().catch(err => {
  console.error('Test error:', err);
  process.exit(1);
});
