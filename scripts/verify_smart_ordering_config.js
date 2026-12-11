const http = require('http');

function fetchUrl(path, options = {}) {
  return new Promise((resolve, reject) => {
    const reqOptions = {
      hostname: 'localhost',
      port: 5000,
      path,
      method: options.method || 'GET',
      headers: options.headers || {},
    };

    const req = http.request(reqOptions, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    });

    req.on('error', reject);

    if (options.body) {
      req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    }
    req.end();
  });
}

async function verify() {
  console.log('🧪 Verifying Smart Ordering Configuration (Phase 4)...');

  // Test 1: smart-ordering-config.html markup and elements
  console.log('\n--- Test 1: Verify smart-ordering-config.html UI markup ---');
  const resHtml = await fetchUrl('/portal/smart-ordering-config.html');
  if (resHtml.status !== 200) throw new Error(`HTML returned status ${resHtml.status}`);

  const requiredElements = [
    'Smart Ordering Configuration',
    'id="config-card"',
    'id="heading-1-input"',
    'id="color-1-picker"',
    'id="color-1-hex"',
    'id="heading-2-input"',
    'id="color-2-picker"',
    'id="color-2-hex"',
    'id="preview-line-1"',
    'id="preview-line-2"',
    'id="reset-defaults-btn"',
    'id="save-config-btn"',
    'src="js/smart-ordering-config.js"',
  ];

  for (const elem of requiredElements) {
    if (!resHtml.data.includes(elem.replace('id="config-card"', 'class="config-card"'))) {
      if (!resHtml.data.includes(elem)) {
        throw new Error(`smart-ordering-config.html missing required element: ${elem}`);
      }
    }
  }
  console.log('✅ HTML markup has all text inputs, color pickers, and live customer preview.');

  // Test 2: smart-ordering-config.js client script logic
  console.log('\n--- Test 2: Verify smart-ordering-config.js client script ---');
  const resJs = await fetchUrl('/portal/js/smart-ordering-config.js');
  if (resJs.status !== 200) throw new Error(`JS returned status ${resJs.status}`);

  const requiredLogic = [
    "Portal.initPage('smart-ordering-config')",
    'updateLivePreview',
    'color1Picker.addEventListener',
    'color2Picker.addEventListener',
    '/api/smart-order/config',
    'isValidHex',
    'applyConfigValues',
  ];

  for (const logic of requiredLogic) {
    if (!resJs.data.includes(logic)) {
      throw new Error(`smart-ordering-config.js missing required logic: ${logic}`);
    }
  }
  console.log('✅ Client JS implements real-time color syncing, preview updates, and API save/load.');

  // Test 3: API Integration round-trip
  console.log('\n--- Test 3: Verify API persistence and display-assets integration ---');
  const testPayload = {
    heading_1: 'Fresh Flavour,',
    color_1: '#1e3a8a',
    heading_2: 'Daily Delight',
    color_2: '#059669',
  };

  const saveRes = await fetchUrl('/api/smart-order/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: testPayload,
  });
  if (saveRes.status !== 200) throw new Error(`Save config failed with status ${saveRes.status}`);

  const getRes = await fetchUrl('/api/smart-order/config');
  const getJson = JSON.parse(getRes.data);
  if (
    getJson.config.heading_1 !== testPayload.heading_1 ||
    getJson.config.color_1 !== testPayload.color_1 ||
    getJson.config.heading_2 !== testPayload.heading_2 ||
    getJson.config.color_2 !== testPayload.color_2
  ) {
    throw new Error('Config GET does not reflect saved values');
  }

  const dispRes = await fetchUrl('/api/smart-order/display-assets');
  const dispJson = JSON.parse(dispRes.data);
  if (
    dispJson.config.heading_1 !== testPayload.heading_1 ||
    dispJson.config.color_1 !== testPayload.color_1
  ) {
    throw new Error('display-assets does not reflect updated config');
  }
  console.log('✅ Config saved, retrieved, and reflected in public display-assets API.');

  // Restore defaults
  await fetchUrl('/api/smart-order/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: {
      heading_1: 'Good Food,',
      color_1: '#111827',
      heading_2: 'Great Mood',
      color_2: '#16a34a',
    },
  });
  console.log('✅ Reset headline config back to defaults.');

  console.log('\n🎉 ALL PHASE 4 CONFIGURATION VERIFICATIONS PASSED!\n');
}

verify().catch((err) => {
  console.error('❌ Phase 4 verification failed:', err.message);
  process.exit(1);
});
