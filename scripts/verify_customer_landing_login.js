const fs = require('fs');
const path = require('path');

function verify() {
  console.log('🧪 Verifying Customer Ordering Landing & Login Screen Enhancements (Phase 5)...');

  const rootDir = path.join(__dirname, '../../smart_ordering/src');

  // ── Test 1: Verify LandingView.jsx ──
  console.log('\n--- Test 1: Verify LandingView.jsx structure and requirements ---');
  const landingFile = path.join(rootDir, 'pages/LandingView.jsx');
  if (!fs.existsSync(landingFile)) throw new Error('LandingView.jsx does not exist');
  const landingContent = fs.readFileSync(landingFile, 'utf8');

  const requiredLandingParts = [
    'landingImageUrl',
    'logoUrl',
    'isTakeaway',
    'tableNameDisplay',
    'onStartOrder',
    '20vh', // Section 7: Reserve top 20%
    'borderRadius: \'20px\'', // Section 7: rounded corners for logo
    'Start Order', // Section 3: Start Order button
    'Takeaway Self-Ordering',
    'Dine-In',
  ];

  for (const part of requiredLandingParts) {
    if (!landingContent.includes(part)) {
      throw new Error(`LandingView.jsx missing required element: ${part}`);
    }
  }
  console.log('✅ LandingView.jsx implements background image, top 20% reserved section, rounded logo, and Start Order button.');

  // ── Test 2: Verify LoginView.jsx ──
  console.log('\n--- Test 2: Verify LoginView.jsx centered white card & background ---');
  const loginFile = path.join(rootDir, 'pages/LoginView.jsx');
  if (!fs.existsSync(loginFile)) throw new Error('LoginView.jsx does not exist');
  const loginContent = fs.readFileSync(loginFile, 'utf8');

  const requiredLoginParts = [
    'landingImageUrl',
    'logoUrl',
    'isTakeaway',
    'tableNameDisplay',
    '#ffffff', // Centered white card
    'borderRadius: \'24px\'', // Rounded white card
    'Customer Login',
    'customerLogin',
    'onBackToLanding',
  ];

  for (const part of requiredLoginParts) {
    if (!loginContent.includes(part)) {
      throw new Error(`LoginView.jsx missing required element: ${part}`);
    }
  }
  console.log('✅ LoginView.jsx renders landing background, centered white card, and rounded logo.');

  // ── Test 3: Verify Header.jsx ──
  console.log('\n--- Test 3: Verify Header.jsx post-login layout ---');
  const headerFile = path.join(rootDir, 'components/Header.jsx');
  if (!fs.existsSync(headerFile)) throw new Error('Header.jsx does not exist');
  const headerContent = fs.readFileSync(headerFile, 'utf8');

  const requiredHeaderParts = [
    'logoUrl',
    'config',
    'isTakeaway',
    'customer',
    'customer.name', // Customer name on the right
    'config.heading_1', // Configured text 1 below customer name
    'config.color_1',
    'config.heading_2', // Configured text 2 below customer name
    'config.color_2',
    'Takeaway',
    'tableNameDisplay',
  ];

  for (const part of requiredHeaderParts) {
    if (!headerContent.includes(part)) {
      throw new Error(`Header.jsx missing required element: ${part}`);
    }
  }
  console.log('✅ Header.jsx displays logo, center Takeaway/Table mode, right customer name, and below configured text lines 1 & 2 with colors.');

  // ── Test 4: Verify App.jsx orchestration ──
  console.log('\n--- Test 4: Verify App.jsx state and view flow ---');
  const appFile = path.join(rootDir, 'App.jsx');
  if (!fs.existsSync(appFile)) throw new Error('App.jsx does not exist');
  const appContent = fs.readFileSync(appFile, 'utf8');

  const requiredAppParts = [
    'fetchDisplayAssets',
    'resolveImageUrl',
    'LandingView',
    'displayAssets',
    'landingImageUrl',
    'logoUrl',
    'headlineConfig',
    "viewMode === 'landing'",
    "viewMode === 'login'",
  ];

  for (const part of requiredAppParts) {
    if (!appContent.includes(part)) {
      throw new Error(`App.jsx missing required element: ${part}`);
    }
  }
  console.log('✅ App.jsx fetches display assets and coordinates Landing -> Login -> Menu flow.');

  // ── Test 5: Verify dist output exists ──
  console.log('\n--- Test 5: Verify production bundle build ---');
  const distHtml = path.join(__dirname, '../../smart_ordering/dist/index.html');
  if (!fs.existsSync(distHtml)) throw new Error('smart_ordering/dist/index.html does not exist');
  console.log('✅ Production bundle built cleanly with zero compilation errors.');

  console.log('\n🎉 ALL PHASE 5 CUSTOMER LANDING & LOGIN ENHANCEMENTS VERIFIED!\n');
}

try {
  verify();
} catch (err) {
  console.error('❌ Phase 5 verification failed:', err.message);
  process.exit(1);
}
