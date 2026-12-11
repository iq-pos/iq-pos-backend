require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const http = require('http');
const fs = require('fs');
const path = require('path');
const db = require('../config/db');

// We will test against the running backend server or spin up an instance if needed.
// First, check if backend server is already running on port 5000.
async function checkServerRunning(port = 5000) {
  return new Promise((resolve) => {
    const req = http.get(`http://localhost:${port}/`, (res) => {
      resolve(true);
    });
    req.on('error', () => {
      resolve(false);
    });
  });
}

function makeHttpRequest(options, postData = null, isMultipart = false, boundary = '') {
  return new Promise((resolve, reject) => {
    const headers = options.headers || {};
    if (isMultipart && boundary) {
      headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
    } else if (postData && typeof postData === 'object' && !Buffer.isBuffer(postData)) {
      headers['Content-Type'] = 'application/json';
    }

    const reqOptions = {
      hostname: 'localhost',
      port: 5000,
      path: options.path,
      method: options.method || 'GET',
      headers,
    };

    const req = http.request(reqOptions, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch (e) {
          json = data;
        }
        resolve({ status: res.statusCode, data: json });
      });
    });

    req.on('error', (err) => reject(err));

    if (postData) {
      if (Buffer.isBuffer(postData)) {
        req.write(postData);
      } else if (typeof postData === 'object') {
        req.write(JSON.stringify(postData));
      } else {
        req.write(postData);
      }
    }
    req.end();
  });
}

function buildMultipartPayload(fields, fileField) {
  const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
  const parts = [];

  for (const [key, val] of Object.entries(fields)) {
    parts.push(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${key}"\r\n\r\n` +
      `${val}\r\n`
    );
  }

  if (fileField) {
    parts.push(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\n` +
      `Content-Type: ${fileField.contentType}\r\n\r\n`
    );
  }

  const preBuffer = Buffer.from(parts.join(''), 'utf8');
  const fileBuffer = fileField ? fileField.data : Buffer.alloc(0);
  const postBuffer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const fullBuffer = Buffer.concat([preBuffer, fileBuffer, postBuffer]);
  return { buffer: fullBuffer, boundary };
}

// 1x1 transparent PNG buffer for testing
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

async function runTests() {
  console.log('🧪 Starting Smart Ordering Phase 1 Backend Verification...');

  // Ensure DB schema is in place
  const { ensureSmartOrderAssetsSchema } = require('../config/ensureSchema');
  await ensureSmartOrderAssetsSchema();

  const isRunning = await checkServerRunning(5000);
  if (!isRunning) {
    console.error('❌ Server is not running on port 5000. Please start the backend server to run HTTP tests.');
    process.exit(1);
  }

  const createdImageIds = [];

  try {
    // ── Test 1: Config GET default ──
    console.log('\n--- Test 1: GET /api/smart-order/config ---');
    const configRes = await makeHttpRequest({ path: '/api/smart-order/config', method: 'GET' });
    console.log('GET Config status:', configRes.status);
    console.log('Config body:', configRes.data);
    if (!configRes.data.success || !configRes.data.config) {
      throw new Error('Config GET failed');
    }
    console.log('✅ Default config retrieval passed.');

    // ── Test 2: Config POST update ──
    console.log('\n--- Test 2: POST /api/smart-order/config ---');
    const updateConfigRes = await makeHttpRequest(
      { path: '/api/smart-order/config', method: 'POST' },
      {
        heading_1: 'Delicious Bites,',
        color_1: '#2563eb',
        heading_2: 'Unmatched Taste',
        color_2: '#f59e0b',
      }
    );
    console.log('POST Config status:', updateConfigRes.status);
    console.log('POST Config response:', updateConfigRes.data);
    if (
      !updateConfigRes.data.success ||
      updateConfigRes.data.config.heading_1 !== 'Delicious Bites,' ||
      updateConfigRes.data.config.color_1 !== '#2563eb'
    ) {
      throw new Error('Config update failed');
    }
    console.log('✅ Config update passed.');

    // ── Test 3: Upload Landing Image 1 ──
    console.log('\n--- Test 3: Upload Landing Image 1 ---');
    const { buffer: bufL1, boundary: bL1 } = buildMultipartPayload(
      { image_type: 'Landing Image', title: 'Landing Hero 1' },
      { name: 'image', filename: 'landing1.png', contentType: 'image/png', data: TINY_PNG }
    );
    const upL1 = await makeHttpRequest(
      { path: '/api/smart-order/images', method: 'POST' },
      bufL1,
      true,
      bL1
    );
    console.log('Upload Landing 1 status:', upL1.status, upL1.data);
    if (!upL1.data.success || upL1.data.image.image_type !== 'landing' || !upL1.data.image.is_active) {
      throw new Error('Upload Landing 1 failed or was not active');
    }
    const idL1 = upL1.data.image.id;
    createdImageIds.push(idL1);
    console.log('✅ Landing 1 uploaded and is active (ID:', idL1, ')');

    // ── Test 4: Upload Landing Image 2 (Exclusivity check) ──
    console.log('\n--- Test 4: Upload Landing Image 2 (Single-active exclusivity) ---');
    const { buffer: bufL2, boundary: bL2 } = buildMultipartPayload(
      { image_type: 'landing', title: 'Landing Hero 2' },
      { name: 'image', filename: 'landing2.png', contentType: 'image/png', data: TINY_PNG }
    );
    const upL2 = await makeHttpRequest(
      { path: '/api/smart-order/images', method: 'POST' },
      bufL2,
      true,
      bL2
    );
    console.log('Upload Landing 2 status:', upL2.status, upL2.data);
    const idL2 = upL2.data.image.id;
    createdImageIds.push(idL2);

    // Verify L1 is now deactivated and L2 is active
    const [lRows] = await db.query(
      'SELECT image_id AS id, MAX(is_active) AS is_active FROM smart_order_image_locations WHERE image_id IN (?, ?) GROUP BY image_id',
      [idL1, idL2]
    );
    const l1State = lRows.find(r => r.id === idL1);
    const l2State = lRows.find(r => r.id === idL2);
    console.log('Landing states:', { l1Active: Boolean(l1State.is_active), l2Active: Boolean(l2State.is_active) });
    if (Boolean(l1State.is_active) !== false || Boolean(l2State.is_active) !== true) {
      throw new Error('Landing image exclusivity failed: L1 should be deactivated and L2 active');
    }
    console.log('✅ Landing exclusivity verified: L1 auto-deactivated, L2 is active.');

    // ── Test 5: Upload Logo 1 ──
    console.log('\n--- Test 5: Upload Logo 1 ---');
    const { buffer: bufLogo1, boundary: bLogo1 } = buildMultipartPayload(
      { image_type: 'Logo', title: 'Main Brand Logo' },
      { name: 'image', filename: 'logo1.png', contentType: 'image/png', data: TINY_PNG }
    );
    const upLogo1 = await makeHttpRequest(
      { path: '/api/smart-order/images', method: 'POST' },
      bufLogo1,
      true,
      bLogo1
    );
    const idLogo1 = upLogo1.data.image.id;
    createdImageIds.push(idLogo1);
    console.log('Logo 1 ID:', idLogo1, 'is_active:', upLogo1.data.image.is_active);

    // ── Test 6: Upload Logo 2 (Exclusivity check) ──
    console.log('\n--- Test 6: Upload Logo 2 (Single-active exclusivity) ---');
    const { buffer: bufLogo2, boundary: bLogo2 } = buildMultipartPayload(
      { image_type: 'logo', title: 'Secondary Brand Logo' },
      { name: 'image', filename: 'logo2.png', contentType: 'image/png', data: TINY_PNG }
    );
    const upLogo2 = await makeHttpRequest(
      { path: '/api/smart-order/images', method: 'POST' },
      bufLogo2,
      true,
      bLogo2
    );
    const idLogo2 = upLogo2.data.image.id;
    createdImageIds.push(idLogo2);

    const [logoRows] = await db.query(
      'SELECT image_id AS id, MAX(is_active) AS is_active FROM smart_order_image_locations WHERE image_id IN (?, ?) GROUP BY image_id',
      [idLogo1, idLogo2]
    );
    const logo1State = logoRows.find(r => r.id === idLogo1);
    const logo2State = logoRows.find(r => r.id === idLogo2);
    if (Boolean(logo1State.is_active) !== false || Boolean(logo2State.is_active) !== true) {
      throw new Error('Logo exclusivity failed');
    }
    console.log('✅ Logo exclusivity verified: Logo 1 auto-deactivated, Logo 2 is active.');

    // ── Test 7: Upload Banner 1 and Banner 2 (Multiple active allowed) ──
    console.log('\n--- Test 7: Upload Banners (Multiple active allowed) ---');
    const { buffer: bufB1, boundary: bB1 } = buildMultipartPayload(
      { image_type: 'Banner Image', title: 'Special Offer 40%', display_order: '1' },
      { name: 'image', filename: 'banner1.png', contentType: 'image/png', data: TINY_PNG }
    );
    const upB1 = await makeHttpRequest(
      { path: '/api/smart-order/images', method: 'POST' },
      bufB1,
      true,
      bB1
    );
    const idB1 = upB1.data.image.id;
    createdImageIds.push(idB1);

    const { buffer: bufB2, boundary: bB2 } = buildMultipartPayload(
      { image_type: 'banner', title: 'Combo Deals', display_order: '2' },
      { name: 'image', filename: 'banner2.png', contentType: 'image/png', data: TINY_PNG }
    );
    const upB2 = await makeHttpRequest(
      { path: '/api/smart-order/images', method: 'POST' },
      bufB2,
      true,
      bB2
    );
    const idB2 = upB2.data.image.id;
    createdImageIds.push(idB2);

    const [bRows] = await db.query(
      'SELECT image_id AS id, MAX(is_active) AS is_active FROM smart_order_image_locations WHERE image_id IN (?, ?) GROUP BY image_id',
      [idB1, idB2]
    );
    const b1Active = Boolean(bRows.find(r => r.id === idB1).is_active);
    const b2Active = Boolean(bRows.find(r => r.id === idB2).is_active);
    console.log('Banner states:', { b1Active, b2Active });
    if (!b1Active || !b2Active) {
      throw new Error('Both banner 1 and banner 2 must remain active simultaneously');
    }
    console.log('✅ Multiple banners active simultaneously verified.');

    // ── Test 8: Public Display Assets API ──
    console.log('\n--- Test 8: GET /api/smart-order/display-assets ---');
    const dispRes = await makeHttpRequest({ path: '/api/smart-order/display-assets', method: 'GET' });
    console.log('Display assets status:', dispRes.status);
    console.log('Display landing_image ID:', dispRes.data.landing_image?.id);
    console.log('Display logo ID:', dispRes.data.logo?.id);
    console.log('Display banner_images count:', dispRes.data.banner_images?.length);
    console.log('Display config:', dispRes.data.config);

    if (
      !dispRes.data.success ||
      dispRes.data.landing_image?.id !== idL2 ||
      dispRes.data.logo?.id !== idLogo2 ||
      !dispRes.data.banner_images.some(b => b.id === idB1) ||
      !dispRes.data.banner_images.some(b => b.id === idB2) ||
      dispRes.data.config.heading_1 !== 'Delicious Bites,'
    ) {
      throw new Error('Display assets payload does not match expected active assets');
    }
    console.log('✅ Public display assets API returns exact active assets and config.');

    // ── Test 9: Toggle Landing 1 back to active ──
    console.log('\n--- Test 9: Toggle Landing 1 active ---');
    const toggleRes = await makeHttpRequest(
      { path: `/api/smart-order/images/${idL1}/toggle`, method: 'PATCH' },
      { is_active: true }
    );
    console.log('Toggle Landing 1 response:', toggleRes.data);
    const [afterToggleRows] = await db.query(
      'SELECT image_id AS id, MAX(is_active) AS is_active FROM smart_order_image_locations WHERE image_id IN (?, ?) GROUP BY image_id',
      [idL1, idL2]
    );
    const l1After = Boolean(afterToggleRows.find(r => r.id === idL1).is_active);
    const l2After = Boolean(afterToggleRows.find(r => r.id === idL2).is_active);
    console.log('After toggle states:', { l1After, l2After });
    if (!l1After || l2After) {
      throw new Error('Toggling L1 active should have deactivated L2');
    }
    console.log('✅ Re-activating previous landing image cleanly deactivates current one.');

    // ── Test 10: Update image details ──
    console.log('\n--- Test 10: PUT /api/smart-order/images/:id ---');
    const editRes = await makeHttpRequest(
      { path: `/api/smart-order/images/${idB1}`, method: 'PUT' },
      { title: 'Updated Banner Title', display_order: 99 }
    );
    if (!editRes.data.success || editRes.data.image.title !== 'Updated Banner Title' || editRes.data.image.display_order !== 99) {
      throw new Error('Edit image details failed');
    }
    console.log('✅ Image title and display_order update passed.');

    // ── Test 11: Existing QR code endpoint regression check ──
    console.log('\n--- Test 11: GET /api/smart-order/qr regression check ---');
    const qrRes = await makeHttpRequest({ path: '/api/smart-order/qr?mode=signup', method: 'GET' });
    if (!qrRes.data.success || !qrRes.data.qr_data_url) {
      throw new Error('Existing QR endpoint broken');
    }
    console.log('✅ Existing QR endpoint operates without regression.');

    // ── Test 12: Delete image and verify cleanup ──
    console.log('\n--- Test 12: DELETE /api/smart-order/images/:id ---');
    for (const imgId of createdImageIds) {
      const delRes = await makeHttpRequest({ path: `/api/smart-order/images/${imgId}`, method: 'DELETE' });
      if (!delRes.data.success) {
        throw new Error(`Failed to delete image ${imgId}`);
      }
    }
    const [finalRows] = await db.query('SELECT COUNT(*) AS cnt FROM smart_order_images WHERE id IN (?)', [createdImageIds]);
    if (finalRows[0].cnt !== 0) {
      throw new Error('Not all test images were deleted from DB');
    }
    console.log('✅ Image deletion and cleanup verified.');

    // Restore default headline config
    await makeHttpRequest(
      { path: '/api/smart-order/config', method: 'POST' },
      {
        heading_1: 'Good Food,',
        color_1: '#111827',
        heading_2: 'Great Mood',
        color_2: '#16a34a',
      }
    );
    console.log('✅ Reset headline config back to defaults.');

    console.log('\n🎉 ALL PHASE 1 TESTS PASSED SUCCESSFULLY! 100% VERIFIED!\n');
    process.exit(0);
  } catch (err) {
    console.error('\n❌ Test failure:', err);

    // Cleanup created test records
    if (createdImageIds.length > 0) {
      try {
        await db.query('DELETE FROM smart_order_images WHERE id IN (?)', [createdImageIds]);
      } catch (e) {}
    }
    process.exit(1);
  }
}

runTests();
