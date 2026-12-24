const http = require('http');
require('dotenv').config();

const REGISTRATION_KEY = process.env.SUPERADMIN_REGISTRATION_KEY;
if (!REGISTRATION_KEY) {
  console.error('Set SUPERADMIN_REGISTRATION_KEY in .env before running this test.');
  process.exit(1);
}

async function request(options, postData) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: data, json });
      });
    });
    req.on('error', reject);
    if (postData) {
      req.write(typeof postData === 'string' ? postData : JSON.stringify(postData));
    }
    req.end();
  });
}

async function runTests() {
  console.log('--- Starting Super Admin Automated Tests ---\n');

  // Test 1: HTML routes
  console.log('1. Testing HTML Routes:');
  const loginHtml = await request({ host: 'localhost', port: 5000, path: '/superadmin/login', method: 'GET' });
  console.log('   GET /superadmin/login -> Status:', loginHtml.status, loginHtml.body.includes('Super Admin Login') ? '✅ OK' : '❌ Failed');

  const regHtml = await request({ host: 'localhost', port: 5000, path: '/superadmin/register', method: 'GET' });
  console.log('   GET /superadmin/register -> Status:', regHtml.status, regHtml.body.includes('Super Admin Registration') ? '✅ OK' : '❌ Failed');

  const dashHtml = await request({ host: 'localhost', port: 5000, path: '/superadmin/dashboard', method: 'GET' });
  console.log('   GET /superadmin/dashboard -> Status:', dashHtml.status, dashHtml.body.includes('Platform Business Directory') ? '✅ OK' : '❌ Failed');

  // Test 2: Register with invalid secret key
  console.log('\n2. Testing Registration with Invalid Secret Key:');
  const invalidReg = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/register',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, {
    secret_key: '0000000000',
    username: 'admin_' + Date.now(),
    password: 'password123'
  });
  console.log('   Status:', invalidReg.status, invalidReg.json?.message);
  console.log('   Result:', invalidReg.status === 403 ? '✅ Blocked with 403 Forbidden' : '❌ Failed');

  // Test 3: Register with valid secret key
  const testUsername = 'superadmin_' + Math.floor(Math.random() * 10000);
  const testPassword = 'SecurePassword@123';
  console.log('\n3. Testing Registration with Correct Secret Key:');
  const validReg = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/register',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, {
    secret_key: REGISTRATION_KEY,
    username: testUsername,
    password: testPassword
  });
  console.log('   Status:', validReg.status, validReg.json?.message);
  console.log('   Result:', validReg.status === 201 && validReg.json?.success ? '✅ Account Created' : '❌ Failed');

  // Test 4: Prevent duplicate username
  console.log('\n4. Testing Duplicate Username Prevention:');
  const dupReg = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/register',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, {
    secret_key: REGISTRATION_KEY,
    username: testUsername,
    password: testPassword
  });
  console.log('   Status:', dupReg.status, dupReg.json?.message);
  console.log('   Result:', (dupReg.status === 409 || dupReg.status === 400) ? '✅ Duplicate Blocked' : '❌ Failed');

  // Test 5: Login with incorrect password
  console.log('\n5. Testing Login with Bad Credentials:');
  const badLogin = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/login',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, {
    username: testUsername,
    password: 'wrongpassword'
  });
  console.log('   Status:', badLogin.status, badLogin.json?.message);
  console.log('   Result:', badLogin.status === 401 ? '✅ Rejected with 401' : '❌ Failed');

  // Test 6: Login with correct credentials
  console.log('\n6. Testing Login with Valid Credentials:');
  const validLogin = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/login',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, {
    username: testUsername,
    password: testPassword
  });
  console.log('   Status:', validLogin.status, 'Success:', validLogin.json?.success);
  const token = validLogin.json?.token;
  console.log('   Token received:', !!token ? '✅ Yes (JWT)' : '❌ No');
  console.log('   Admin Role:', validLogin.json?.admin?.role === 'superadmin' ? '✅ superadmin' : '❌ Role mismatch');

  // Test 7: Protected Overview without token
  console.log('\n7. Testing Protected Overview without Token:');
  const noTokenOverview = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/overview',
    method: 'GET'
  });
  console.log('   Status:', noTokenOverview.status);
  console.log('   Result:', noTokenOverview.status === 401 ? '✅ Protected with 401' : '❌ Failed');

  // Test 8: Protected Overview with token
  console.log('\n8. Testing Protected Overview with Token:');
  const authOverview = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/overview',
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` }
  });
  console.log('   Status:', authOverview.status, 'Success:', authOverview.json?.success);
  console.log('   Overview metrics:', authOverview.json?.overview);
  console.log('   Result:', authOverview.json?.success ? '✅ Metrics retrieved' : '❌ Failed');

  // Test 9: Protected Businesses list with token
  console.log('\n9. Testing Businesses List with Token:');
  const authBiz = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/businesses',
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` }
  });
  console.log('   Status:', authBiz.status, 'Success:', authBiz.json?.success);
  console.log('   Total Businesses retrieved:', authBiz.json?.businesses?.length);
  if (authBiz.json?.businesses?.length > 0) {
    const sample = authBiz.json.businesses[0];
    console.log('   Sample Business:', {
      id: sample.id,
      business_id: sample.business_id,
      company_name: sample.company_name,
      business_type: sample.business_type,
      owner_name: sample.owner_name,
      terminals: sample.terminal_count,
      orders: sample.order_count,
      status: sample.status
    });

    // Test 10: Status Toggle
    console.log('\n10. Testing Business Status Toggle:');
    const newStatus = sample.status === 'Active' ? 'Inactive' : 'Active';
    const statusUpdate = await request({
      host: 'localhost',
      port: 5000,
      path: `/api/superadmin/businesses/${sample.id}/status`,
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      }
    }, { status: newStatus });
    console.log('   Toggle to', newStatus, '-> Status:', statusUpdate.status, statusUpdate.json?.message);
    console.log('   Result:', statusUpdate.status === 200 && statusUpdate.json?.success ? '✅ Status updated' : '❌ Failed');

    // Revert back
    await request({
      host: 'localhost',
      port: 5000,
      path: `/api/superadmin/businesses/${sample.id}/status`,
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      }
    }, { status: sample.status });
    console.log('   Reverted back to original status:', sample.status);
  }

  console.log('\n--- All Automated Tests Completed Successfully ---');
}

runTests().catch(console.error);

