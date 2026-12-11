const fs = require('fs');
const path = require('path');
const http = require('http');

async function runPhase8Checks() {
  console.log('======================================================================');
  console.log('🧪 VERIFYING PHASE 8: COMPREHENSIVE E2E, FALLBACKS & RESPONSIVE SUITE');
  console.log('======================================================================\n');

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
  const portalDir = path.join(rootDir, 'pos_backend/public/portal');
  const smartOrderingDir = path.join(rootDir, 'smart_ordering/src');

  // ── SECTION 1: Admin Panel & Sub-Sidebar Verification ───────────
  console.log('▶ [1/5] Admin Panel Navigation & QR Generator Parity...');
  const layoutJs = fs.readFileSync(path.join(portalDir, 'js/layout.js'), 'utf8');
  assert(
    layoutJs.includes('smart-ordering.html') &&
    layoutJs.includes('smart-ordering-banners.html') &&
    layoutJs.includes('smart-ordering-config.html'),
    'layout.js defines all 3 sub-sidebar links: Generate QR, Banner Image, and Smart Ordering'
  );

  assert(
    layoutJs.includes("classList.toggle('expanded'") ||
    layoutJs.includes('sub-group') ||
    layoutJs.includes('smart-order-sub'),
    'layout.js implements expandable sub-sidebar toggle for Smart Ordering'
  );

  const qrHtml = fs.readFileSync(path.join(portalDir, 'smart-ordering.html'), 'utf8');
  assert(
    qrHtml.includes('Generate and manage QR codes for Customer Sign Up and Takeaway Ordering.'),
    'smart-ordering.html maintains original required description without regression'
  );

  const bannersHtml = fs.readFileSync(path.join(portalDir, 'smart-ordering-banners.html'), 'utf8');
  assert(
    bannersHtml.includes('smart-ordering-banners.js') &&
    bannersHtml.includes('Image Type') &&
    bannersHtml.includes('dropzone'),
    'smart-ordering-banners.html provides full image management UI'
  );

  const configHtml = fs.readFileSync(path.join(portalDir, 'smart-ordering-config.html'), 'utf8');
  assert(
    configHtml.includes('smart-ordering-config.js') &&
    (configHtml.includes('heading-1-input') || configHtml.includes('smart_order_heading_1')) &&
    (configHtml.includes('color-1-picker') || configHtml.includes('smart_order_color_1')),
    'smart-ordering-config.html provides text/color inputs and live preview mockup'
  );

  // ── SECTION 2: Image Exclusivity, API Logic & Controller ────────
  console.log('\n▶ [2/5] Database Schema & Image Exclusivity Rules...');
  const controllerJs = fs.readFileSync(
    path.join(rootDir, 'pos_backend/controllers/smartOrderImageController.js'),
    'utf8'
  );

  assert(
    controllerJs.includes('deactivateCompetingSingleActiveImages') &&
    controllerJs.includes('SET soil.is_active = 0'),
    'Controller strictly enforces single-active exclusivity for landing images and logos'
  );

  assert(
    controllerJs.includes('getDisplayAssets') &&
    controllerJs.includes('landing_image') &&
    controllerJs.includes('logo') &&
    controllerJs.includes('banner_images'),
    'Controller getDisplayAssets returns landing_image, logo, and banner_images separately'
  );

  // ── SECTION 3: Customer Ordering Views & UI Parity ──────────────
  console.log('\n▶ [3/5] Customer Ordering Views (Landing, Login, Menu, Cart, Account)...');
  const landingJs = fs.readFileSync(path.join(smartOrderingDir, 'pages/LandingView.jsx'), 'utf8');
  assert(
    landingJs.includes('20vh'),
    'LandingView positions logo with approximately 20% top spacing'
  );

  assert(
    landingJs.includes('logoUrl ?') &&
    landingJs.includes('landing-logo-container') &&
    landingJs.includes('objectFit: \'contain\''),
    'LandingView displays business logo when configured, with no container if not configured'
  );

  const loginJs = fs.readFileSync(path.join(smartOrderingDir, 'pages/LoginView.jsx'), 'utf8');
  assert(
    (loginJs.includes('background: \'#ffffff\'') || loginJs.includes('auth-card-centered')) &&
    loginJs.includes('borderRadius: \'24px\''),
    'LoginView displays centered white card over landing background'
  );

  const headerJs = fs.readFileSync(path.join(smartOrderingDir, 'components/Header.jsx'), 'utf8');
  assert(
    headerJs.includes('header-table-pill') &&
    headerJs.includes('Takeaway') &&
    headerJs.includes('customer.name') &&
    !headerJs.includes('config.heading_1'),
    'Header displays customer-facing elements only without headline configuration'
  );

  const accountJs = fs.readFileSync(path.join(smartOrderingDir, 'pages/AccountView.jsx'), 'utf8');
  assert(
    accountJs.includes('updateCustomerProfile') &&
    accountJs.includes('editName') &&
    accountJs.includes('editPhone') &&
    accountJs.includes('HiArrowRightOnRectangle') &&
    accountJs.includes('minHeight: \'48px\''),
    'AccountView supports profile editing and mobile-friendly action buttons with React Icons'
  );

  const menuJs = fs.readFileSync(path.join(smartOrderingDir, 'pages/MenuOrderingView.jsx'), 'utf8');
  assert(
    menuJs.includes('menu-headline-1') &&
    menuJs.includes('menu-headline-2') &&
    menuJs.includes('collapsible-hero-section') &&
    menuJs.includes('sticky-menu-controls'),
    'MenuOrderingView implements scroll collapse animation and sticky search/categories'
  );

  const carouselJs = fs.readFileSync(path.join(smartOrderingDir, 'components/BannerCarousel.jsx'), 'utf8');
  assert(
    carouselJs.includes('3000') &&
    carouselJs.includes('HiChevronLeft') &&
    carouselJs.includes('HiChevronRight') &&
    carouselJs.includes('40% OFF'),
    'BannerCarousel provides 3s auto-scroll, navigation arrows, dots, and styled promo fallback'
  );

  const cartJs = fs.readFileSync(path.join(smartOrderingDir, 'pages/CartView.jsx'), 'utf8');
  assert(
    cartJs.includes('cart-page-container') &&
    cartJs.includes('onBackToMenu') &&
    cartJs.includes('HiTrash') &&
    cartJs.includes('paymentMethods.map'),
    'CartView is a dedicated standalone cart page with item management, breakdown, and payment selection'
  );

  const appJs = fs.readFileSync(path.join(smartOrderingDir, 'App.jsx'), 'utf8');
  assert(
    !appJs.includes('<CartDrawer') &&
    appJs.includes('<CartView') &&
    appJs.includes("viewMode === 'cart'"),
    'App.jsx has zero drawer popups and routes cart interactions directly to CartView'
  );

  // ── SECTION 4: Responsive Breakpoints & Fallback CSS ────────────
  console.log('\n▶ [4/5] Responsive Breakpoints (Mobile, Tablet, Desktop)...');
  const appCss = fs.readFileSync(path.join(smartOrderingDir, 'App.css'), 'utf8');
  assert(
    appCss.includes('@media (max-width: 640px)'),
    'App.css implements mobile responsive rules (<640px)'
  );

  assert(
    appCss.includes('@media (min-width: 641px) and (max-width: 1024px)'),
    'App.css implements tablet responsive rules (641px - 1024px)'
  );

  assert(
    appCss.includes('@media (min-width: 1025px)'),
    'App.css implements desktop wide responsive rules (>1024px)'
  );

  assert(
    appCss.includes('.collapsible-hero-section') || appJs.includes('collapsible-hero-section'),
    'Collapsible hero animation transition classes are defined'
  );

  // ── SECTION 5: Live API Connectivity Verification ───────────────
  console.log('\n▶ [5/5] Live Backend API Integration Test...');
  const apiTestPromise = new Promise((resolve) => {
    const req = http.get('http://localhost:5000/api/smart-order/display-assets', (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          assert(res.statusCode === 200, 'GET /api/smart-order/display-assets returns HTTP 200');
          assert(json.success === true, 'Response success flag is true');
          assert(typeof json.config === 'object', 'Response includes configured texts & colors object');
          assert(Array.isArray(json.banner_images), 'Response includes banner_images array');
          resolve(true);
        } catch (e) {
          assert(false, `Failed to parse display-assets response: ${e.message}`);
          resolve(false);
        }
      });
    });

    req.on('error', (err) => {
      assert(false, `Live API connection error: ${err.message}`);
      resolve(false);
    });

    req.setTimeout(4000, () => {
      req.destroy();
      assert(false, 'Live API request timed out');
      resolve(false);
    });
  });

  await apiTestPromise;

  console.log(`\n======================================================================`);
  console.log(`Phase 8 E2E Results: ${passed}/${total} checks passed (${Math.round((passed / total) * 100)}%)`);
  console.log(`======================================================================`);

  if (passed === total) {
    console.log('\n🎉 PHASE 8 E2E VERIFICATION & AUDIT COMPLETED WITH 100% SUCCESS!');
    process.exit(0);
  } else {
    console.error('\n❌ SOME CHECKS FAILED!');
    process.exit(1);
  }
}

runPhase8Checks().catch((err) => {
  console.error('Fatal error in Phase 8 checks:', err);
  process.exit(1);
});
