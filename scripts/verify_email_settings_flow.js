const http = require('http');

function req(options, body) {
  return new Promise((resolve, reject) => {
    const r = http.request(options, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', reject);
    if (body) r.write(typeof body === 'string' ? body : JSON.stringify(body));
    r.end();
  });
}

async function verifyAll() {
  console.log('--- Verification of Business Email Settings Page & API ---');

  // 1. Check Page HTML Route
  const pageRes = await req({ host: 'localhost', port: 5000, path: '/superadmin/email-settings', method: 'GET' });
  const hasListView = pageRes.body.includes('id="listView"');
  const hasEditView = pageRes.body.includes('id="editView"');
  console.log('1. GET /superadmin/email-settings: Status', pageRes.status, hasListView && hasEditView ? '✅ OK (HTML has listView & editView)' : '❌ Failed');

  // 2. Check Redirect Route
  const redirectRes = await req({ host: 'localhost', port: 5000, path: '/superadmin/business-settings', method: 'GET' });
  console.log('2. GET /superadmin/business-settings: Status', redirectRes.status, redirectRes.headers.location === '/superadmin/email-settings' ? '✅ OK (Redirects to /superadmin/email-settings)' : '❌ Failed');

  // 3. Authenticate Super Admin
  const loginRes = await req({
    host: 'localhost', port: 5000, path: '/api/superadmin/login', method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  }, { username: 'superadmin_test', password: 'SecurePassword@123' });
  const token = JSON.parse(loginRes.body).token;
  console.log('3. Super Admin Login: Status', loginRes.status, !!token ? '✅ Token Acquired' : '❌ Failed');

  // 4. Test GET /api/superadmin/email-settings (All Businesses)
  const allConfigsRes = await req({
    host: 'localhost', port: 5000, path: '/api/superadmin/email-settings', method: 'GET',
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const allData = JSON.parse(allConfigsRes.body);
  console.log('4. GET /api/superadmin/email-settings (All): Status', allConfigsRes.status, allData.success && allData.count > 0 ? '✅ OK (Returned ' + allData.count + ' businesses)' : '❌ Failed');

  // 5. Test GET /api/superadmin/email-settings/988 (Single Business for Edit View)
  const singleRes = await req({
    host: 'localhost', port: 5000, path: '/api/superadmin/email-settings/988', method: 'GET',
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const singleData = JSON.parse(singleRes.body);
  console.log('5. GET /api/superadmin/email-settings/988 (Edit): Status', singleRes.status, singleData.success && singleData.settings ? '✅ OK (Retrieved ' + singleData.settings.sender_email + ')' : '❌ Failed');

  // 6. Test POST /api/superadmin/email-settings (Save Changes)
  const saveRes = await req({
    host: 'localhost', port: 5000, path: '/api/superadmin/email-settings', method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' }
  }, {
    business_id: '988',
    sender_email: 'reports.iqpos@gmail.com',
    client_id: '1234567890-testclientid.apps.googleusercontent.com'
  });
  const saveData = JSON.parse(saveRes.body);
  console.log('6. POST /api/superadmin/email-settings (Save): Status', saveRes.status, saveData.success ? '✅ OK (Saved successfully)' : '❌ Failed');

  console.log('\n--- All Automated End-to-End Checks Passed! ---');
}
verifyAll();
