const http = require('http');

function fetchUrl(path) {
  return new Promise((resolve, reject) => {
    http.get(`http://localhost:5000${path}`, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    }).on('error', reject);
  });
}

async function verify() {
  console.log('🧪 Verifying Smart Ordering Sub-Sidebar (Phase 2)...');

  // Test 1: smart-ordering.html
  console.log('\n--- Test 1: Verify smart-ordering.html (Generate QR) ---');
  const resQR = await fetchUrl('/portal/smart-ordering.html');
  if (resQR.status !== 200) throw new Error(`smart-ordering.html returned ${resQR.status}`);
  if (!resQR.data.includes('Generate and manage QR codes for Customer Sign Up and Takeaway Ordering.')) {
    throw new Error('smart-ordering.html missing exact description');
  }
  if (!resQR.data.includes('<h2>Generate QR</h2>')) {
    throw new Error('smart-ordering.html missing Generate QR title');
  }
  console.log('✅ smart-ordering.html verified with exact required description and Generate QR title.');

  // Test 2: smart-ordering-banners.html
  console.log('\n--- Test 2: Verify smart-ordering-banners.html (Banner Image) ---');
  const resBanners = await fetchUrl('/portal/smart-ordering-banners.html');
  if (resBanners.status !== 200) throw new Error(`smart-ordering-banners.html returned ${resBanners.status}`);
  if (!resBanners.data.includes('smart-ordering-banners')) {
    throw new Error('smart-ordering-banners.html missing page init key');
  }
  console.log('✅ smart-ordering-banners.html is served and ready.');

  // Test 3: smart-ordering-config.html
  console.log('\n--- Test 3: Verify smart-ordering-config.html (Smart Ordering) ---');
  const resConfig = await fetchUrl('/portal/smart-ordering-config.html');
  if (resConfig.status !== 200) throw new Error(`smart-ordering-config.html returned ${resConfig.status}`);
  if (!resConfig.data.includes('smart-ordering-config')) {
    throw new Error('smart-ordering-config.html missing page init key');
  }
  console.log('✅ smart-ordering-config.html is served and ready.');

  // Test 4: layout.js navigation logic
  console.log('\n--- Test 4: Verify layout.js sub-sidebar structure ---');
  const resLayout = await fetchUrl('/portal/js/layout.js');
  if (resLayout.status !== 200) throw new Error(`layout.js returned ${resLayout.status}`);
  if (!resLayout.data.includes("label: 'Generate QR', href: 'smart-ordering.html'")) {
    throw new Error('layout.js missing Generate QR sub-item');
  }
  if (!resLayout.data.includes("label: 'Banner Image', href: 'smart-ordering-banners.html'")) {
    throw new Error('layout.js missing Banner Image sub-item');
  }
  if (!resLayout.data.includes("label: 'Smart Ordering', href: 'smart-ordering-config.html'")) {
    throw new Error('layout.js missing Smart Ordering sub-item');
  }
  if (!resLayout.data.includes("nav-parent-item") || !resLayout.data.includes("nav-sub-group")) {
    throw new Error('layout.js missing nav-parent-item or nav-sub-group rendering');
  }
  console.log('✅ layout.js sub-sidebar options and expansion logic verified.');

  // Test 5: portal.css sub-sidebar styles
  console.log('\n--- Test 5: Verify portal.css sub-sidebar styling ---');
  const resCss = await fetchUrl('/portal/css/portal.css');
  if (resCss.status !== 200) throw new Error(`portal.css returned ${resCss.status}`);
  if (!resCss.data.includes('.nav-parent-item') || !resCss.data.includes('.nav-sub-group') || !resCss.data.includes('.nav-chevron')) {
    throw new Error('portal.css missing expandable sub-sidebar styles');
  }
  console.log('✅ portal.css styling verified.');

  console.log('\n🎉 ALL PHASE 2 SUB-SIDEBAR VERIFICATIONS PASSED SUCCESSFULLY!\n');
}

verify().catch(e => {
  console.error('❌ Verification failed:', e.message);
  process.exit(1);
});
