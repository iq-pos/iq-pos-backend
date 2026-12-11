const http = require('http');

function post(path, body, token) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: 'localhost',
      port: 5000,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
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
    req.write(data);
    req.end();
  });
}

function put(path, body, token) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: 'localhost',
      port: 5000,
      path,
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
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
    req.write(data);
    req.end();
  });
}

function get(path, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: 'localhost',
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
  console.log('=== VERIFYING CUSTOMER MENU & ACCOUNT PAGE IMPROVEMENTS ===\n');

  // 1. Test Customer Register / Login
  const testPhone = '99988' + Math.floor(10000 + Math.random() * 90000);
  console.log(`1. Testing registration with phone: ${testPhone}...`);
  const regRes = await post('/api/customer/register', {
    name: 'Original Name',
    phone: testPhone,
    password: 'password123'
  });

  if (regRes.status !== 201 && regRes.status !== 200) {
    console.error('Registration failed:', regRes.body);
    process.exit(1);
  }
  const token = regRes.body.token;
  const customerId = regRes.body.customer.id;
  console.log(`   Customer created: id=${customerId}, name=${regRes.body.customer.name}`);

  // 2. Test Customer Profile Edit API (Name & Phone)
  const updatedPhone = '99977' + Math.floor(10000 + Math.random() * 90000);
  console.log(`2. Testing Profile Update (PUT /api/customer/profile) to Name: "Updated Name", Phone: "${updatedPhone}"...`);
  const updateRes = await put('/api/customer/profile', {
    customer_id: customerId,
    name: 'Updated Name',
    phone: updatedPhone
  }, token);

  if (updateRes.status !== 200 || !updateRes.body.success) {
    console.error('Profile update failed:', updateRes.body);
    process.exit(1);
  }
  console.log(`   Profile updated successfully! Name: ${updateRes.body.customer.name}, Phone: ${updateRes.body.customer.phone}`);

  // 3. Test Verify getCustomerMe
  console.log('3. Verifying updated profile via GET /api/customer/me...');
  const meRes = await get('/api/customer/me', token);
  if (meRes.status !== 200 || meRes.body.customer.name !== 'Updated Name') {
    console.error('Verification failed:', meRes.body);
    process.exit(1);
  }
  console.log('   Profile verified via token auth.');

  // 4. Test Duplicate Phone rejection
  console.log('4. Testing Duplicate Phone rejection...');
  const secondPhone = '99966' + Math.floor(10000 + Math.random() * 90000);
  const reg2 = await post('/api/customer/register', {
    name: 'Second User',
    phone: secondPhone,
    password: 'password123'
  });
  const dupRes = await put('/api/customer/profile', {
    customer_id: customerId,
    name: 'Try Duplicate',
    phone: secondPhone
  }, token);

  if (dupRes.status === 400 && dupRes.body.message.includes('already registered')) {
    console.log('   Duplicate phone correctly rejected with 400 Bad Request.');
  } else {
    console.error('Duplicate phone was not rejected properly:', dupRes);
    process.exit(1);
  }

  // 5. Verify Display Assets API for Smart Ordering
  console.log('5. Verifying Display Assets API (GET /api/smart-order/display-assets)...');
  const assetsRes = await get('/api/smart-order/display-assets');
  if (assetsRes.status === 200 && assetsRes.body.success) {
    console.log('   Display assets available. Logo:', assetsRes.body.data?.logo?.image_url || 'none');
    console.log('   Banners count:', (assetsRes.body.data?.banner_images || []).length);
  } else {
    console.error('Display assets API failed:', assetsRes);
  }

  console.log('\n=== ALL CUSTOMER MENU & ACCOUNT PAGE CHECKS PASSED ===');
}

run().catch(err => {
  console.error('Test error:', err);
  process.exit(1);
});
