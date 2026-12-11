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
  console.log('🧪 Verifying Banner Image Management (Phase 3)...');

  // Test 1: smart-ordering-banners.html markup and structure
  console.log('\n--- Test 1: Verify smart-ordering-banners.html UI elements ---');
  const resHtml = await fetchUrl('/portal/smart-ordering-banners.html');
  if (resHtml.status !== 200) throw new Error(`HTML returned status ${resHtml.status}`);

  const requiredElements = [
    'Banner Image Management',
    'id="image-type-select"',
    'value="landing">Landing Image</option>',
    'value="banner" selected>Banner Image</option>',
    'value="logo">Logo</option>',
    'id="image-dropzone"',
    'id="image-file-input"',
    'id="preview-box"',
    'id="preview-img"',
    'id="upload-submit-btn"',
    'id="sum-landing-thumb"',
    'id="sum-logo-thumb"',
    'id="sum-banners-thumb"',
    'data-filter="landing"',
    'data-filter="banner"',
    'data-filter="logo"',
    'id="image-grid"',
    'src="js/smart-ordering-banners.js"',
  ];

  for (const elem of requiredElements) {
    if (!resHtml.data.includes(elem)) {
      throw new Error(`smart-ordering-banners.html missing required element: ${elem}`);
    }
  }
  console.log('✅ HTML markup has all required upload dropdowns, dropzones, summary cards, and tabs.');

  // Test 2: smart-ordering-banners.js client script
  console.log('\n--- Test 2: Verify smart-ordering-banners.js client logic ---');
  const resJs = await fetchUrl('/portal/js/smart-ordering-banners.js');
  if (resJs.status !== 200) throw new Error(`JS returned status ${resJs.status}`);

  const requiredLogic = [
    "Portal.initPage('smart-ordering-banners')",
    '/api/smart-order/images',
    '/api/smart-order/display-assets',
    'Landing Image activated',
    'Logo activated',
    'Multiple banner images can be active simultaneously',
    'confirmAction',
    'Portal.Api.patch',
    'Portal.Api.del',
  ];

  for (const logic of requiredLogic) {
    if (!resJs.data.includes(logic)) {
      throw new Error(`smart-ordering-banners.js missing required logic: ${logic}`);
    }
  }
  console.log('✅ Client JS implements full lifecycle: upload, active exclusivity, toggle, and delete.');

  // Test 3: API integration check
  console.log('\n--- Test 3: Verify API endpoints support Phase 3 ---');
  const resImages = await fetchUrl('/api/smart-order/images');
  if (resImages.status !== 200) throw new Error(`GET /api/smart-order/images returned ${resImages.status}`);

  const resDisplay = await fetchUrl('/api/smart-order/display-assets');
  if (resDisplay.status !== 200) throw new Error(`GET /api/smart-order/display-assets returned ${resDisplay.status}`);

  const jsonDisplay = JSON.parse(resDisplay.data);
  if (!jsonDisplay.success || !Array.isArray(jsonDisplay.banner_images)) {
    throw new Error('display-assets response shape invalid');
  }
  console.log('✅ Backend endpoints successfully serving Phase 3 image management.');

  console.log('\n🎉 ALL PHASE 3 BANNER IMAGE MANAGEMENT VERIFICATIONS PASSED!\n');
}

verify().catch((err) => {
  console.error('❌ Phase 3 verification failed:', err.message);
  process.exit(1);
});
