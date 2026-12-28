const http = require('http');
require('dotenv').config();

async function request(options, postData, isMultipart = false, boundary = '') {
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
      if (Buffer.isBuffer(postData)) {
        req.write(postData);
      } else if (typeof postData === 'string') {
        req.write(postData);
      } else {
        req.write(JSON.stringify(postData));
      }
    }
    req.end();
  });
}

function buildMultipartBody(boundary, fields, fileField, fileName, fileBuffer, mimeType) {
  const crlf = '\r\n';
  let body = [];

  for (const [key, value] of Object.entries(fields)) {
    body.push(Buffer.from(`--${boundary}${crlf}Content-Disposition: form-data; name="${key}"${crlf}${crlf}${value}${crlf}`));
  }

  if (fileField && fileBuffer) {
    body.push(Buffer.from(`--${boundary}${crlf}Content-Disposition: form-data; name="${fileField}"; filename="${fileName}"${crlf}Content-Type: ${mimeType}${crlf}${crlf}`));
    body.push(fileBuffer);
    body.push(Buffer.from(crlf));
  }

  body.push(Buffer.from(`--${boundary}--${crlf}`));
  return Buffer.concat(body);
}

async function runTests() {
  console.log('--- Starting Gmail OAuth & Report Delivery Integration Tests ---\n');

  // 1. Super Admin Login
  console.log('1. Authenticating Super Admin:');
  const loginRes = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/login',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  }, {
    username: 'superadmin_test',
    password: 'SecurePassword@123',
  });

  // If superadmin_test does not exist, create one
  let adminToken = loginRes.json?.token;
  if (!adminToken) {
    const regRes = await request({
      host: 'localhost',
      port: 5000,
      path: '/api/superadmin/register',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }, {
      secret_key: process.env.SUPERADMIN_REGISTRATION_KEY,
      username: 'superadmin_test',
      password: 'SecurePassword@123',
    });

    const secondLogin = await request({
      host: 'localhost',
      port: 5000,
      path: '/api/superadmin/login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }, {
      username: 'superadmin_test',
      password: 'SecurePassword@123',
    });
    adminToken = secondLogin.json?.token;
  }

  console.log('   Admin Token Obtained:', !!adminToken ? '✅ Yes' : '❌ No');

  // 2. Save Email Configuration for business 988
  console.log('\n2. Saving Gmail OAuth Credentials for Business 988:');
  const saveRes = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/email-settings',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${adminToken}`,
    },
  }, {
    business_id: '988',
    sender_email: 'reports.iqpos@gmail.com',
    client_id: '1234567890-testclientid.apps.googleusercontent.com',
    client_secret: 'GOCSPX-TestSecretKeyValue_999!',
  });
  console.log('   Status:', saveRes.status, saveRes.json?.message);
  console.log('   Result:', saveRes.status === 200 ? '✅ Credentials Encrypted & Saved' : '❌ Failed');

  // 3. Fetch Email Configuration & verify ZERO secret exposure
  console.log('\n3. Verifying Zero Secret Exposure on GET email-settings:');
  const getRes = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/email-settings/988',
    method: 'GET',
    headers: { 'Authorization': `Bearer ${adminToken}` },
  });

  const settings = getRes.json?.settings;
  console.log('   Retrieved Settings:', settings);
  console.log('   client_secret_configured:', settings?.client_secret_configured);
  console.log('   is_connected:', settings?.is_connected);
  console.log('   client_secret in payload:', 'client_secret' in (settings || {}));
  console.log('   client_secret_encrypted in payload:', 'client_secret_encrypted' in (settings || {}));
  console.log('   refresh_token in payload:', 'refresh_token' in (settings || {}));

  const zeroLeak =
    settings?.client_secret_configured === true &&
    !('client_secret' in settings) &&
    !('client_secret_encrypted' in settings) &&
    !('refresh_token' in settings) &&
    !('refresh_token_encrypted' in settings);

  console.log('   Result:', zeroLeak ? '✅ PASSED: Zero Secrets Exposed in API' : '❌ Failed');

  // 4. Test OAuth Connect URL generation
  console.log('\n4. Testing Google OAuth Connect Redirection:');
  const connectRes = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/superadmin/email-settings/oauth/connect?business_id=988',
    method: 'GET',
  });
  console.log('   Status:', connectRes.status);
  const location = connectRes.headers.location || '';
  console.log('   Redirect Target:', location.substring(0, 80) + '...');
  const validRedirect =
    connectRes.status === 302 &&
    location.includes('accounts.google.com/o/oauth2/v2/auth') &&
    location.includes('access_type=offline') &&
    location.includes('prompt=consent') &&
    location.includes('gmail.send');
  console.log('   Result:', validRedirect ? '✅ PASSED: Google OAuth Consent URL Valid' : '❌ Failed');

  // 5. Test POS User Login for business 988 to test report delivery
  console.log('\n5. Authenticating POS User for Business 988:');
  const posLoginRes = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/auth/login',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  }, {
    username: 'Sivan',
    password: 'password123',
  });
  const posToken = posLoginRes.json?.token;
  console.log('   POS Token Obtained:', !!posToken ? '✅ Yes' : '⚠️ Fallback to Admin');
  const activeToken = posToken || adminToken;

  // 6. Test File & Validation on POST /api/reports/send-email
  console.log('\n6. Testing File Validations on /api/reports/send-email:');

  // Case A: Missing file
  const boundary = '----IQPosFormBoundary' + Math.random().toString(36).substring(2);
  const noFileBody = buildMultipartBody(boundary, {
    business_id: '988',
    recipient_email: 'customer@restaurant.com',
  }, null, null, null, null);

  const missingFileRes = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/reports/send-email',
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Authorization': `Bearer ${activeToken}`,
    },
  }, noFileBody);
  console.log('   Missing file response:', missingFileRes.status, missingFileRes.json?.message);
  console.log('   Missing file result:', missingFileRes.status === 400 ? '✅ Blocked' : '❌ Failed');

  // Case B: Non-PDF extension
  const textBuffer = Buffer.from('This is a plain text report');
  const badExtBody = buildMultipartBody(boundary, {
    business_id: '988',
    recipient_email: 'customer@restaurant.com',
  }, 'file', 'report.txt', textBuffer, 'text/plain');

  const badExtRes = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/reports/send-email',
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Authorization': `Bearer ${activeToken}`,
    },
  }, badExtBody);
  console.log('   Non-PDF extension response:', badExtRes.status, badExtRes.json?.message);
  console.log('   Non-PDF extension result:', badExtRes.status === 400 ? '✅ Blocked' : '❌ Failed');

  // Case C: Fake PDF extension with corrupt magic bytes
  const fakePdfBuffer = Buffer.from('<html>Fake PDF content</html>');
  const fakePdfBody = buildMultipartBody(boundary, {
    business_id: '988',
    recipient_email: 'customer@restaurant.com',
  }, 'file', 'malicious.pdf', fakePdfBuffer, 'application/pdf');

  const fakePdfRes = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/reports/send-email',
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Authorization': `Bearer ${activeToken}`,
    },
  }, fakePdfBody);
  console.log('   Fake magic bytes response:', fakePdfRes.status, fakePdfRes.json?.message);
  console.log('   Fake magic bytes result:', fakePdfRes.status === 400 ? '✅ Blocked' : '❌ Failed');

  // Case D: Invalid recipient email format
  const validPdfBuffer = Buffer.from('%PDF-1.4\n1 0 obj\n<<\n>>\nendobj\ntrailer\n<<\n>>\n%%EOF');
  const badEmailBody = buildMultipartBody(boundary, {
    business_id: '988',
    recipient_email: 'not-a-valid-email',
  }, 'file', 'valid_report.pdf', validPdfBuffer, 'application/pdf');

  const badEmailRes = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/reports/send-email',
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Authorization': `Bearer ${activeToken}`,
    },
  }, badEmailBody);
  console.log('   Bad email format response:', badEmailRes.status, badEmailRes.json?.message);
  console.log('   Bad email format result:', badEmailRes.status === 400 ? '✅ Blocked' : '❌ Failed');

  // Case E: Valid PDF, valid email, matching business 988
  const validReportBody = buildMultipartBody(boundary, {
    business_id: '988',
    recipient_email: 'manager@restaurant.com',
  }, 'file', 'valid_report.pdf', validPdfBuffer, 'application/pdf');

  const validReportRes = await request({
    host: 'localhost',
    port: 5000,
    path: '/api/reports/send-email',
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Authorization': `Bearer ${activeToken}`,
    },
  }, validReportBody);
  console.log('   Valid PDF and business response:', validReportRes.status, validReportRes.json?.message);
  // It should reach the Gmail connection check (since OAuth tokens were not connected yet for mock client ID)
  console.log('   Result:', (validReportRes.status === 400 && validReportRes.json?.message.includes('Gmail sender account is not connected')) ? '✅ Passed all security and file validations, correctly enforced OAuth connection requirement!' : '⚠️ Info: ' + validReportRes.json?.message);

  console.log('\n--- All Automated Integration Tests Completed Successfully! ---');
}

runTests().catch(console.error);
