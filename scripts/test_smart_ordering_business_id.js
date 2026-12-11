/**
 * Comprehensive verification script for:
 * Customer Admin Panel - Business ID Integration in QR Codes, URLs, and Order Placement.
 */
const http = require('http');
const db = require('../config/db');

const BASE_URL = 'http://localhost:5000';

function makeRequest(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: method,
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve({ status: res.statusCode, body: parsed });
        } catch (_) {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });

    req.on('error', (err) => reject(err));

    if (body) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function runTests() {
  console.log('================================================================');
  console.log('🧪 Starting Smart Ordering Business ID Integration Verification');
  console.log('================================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition, testName, details = '') {
    if (condition) {
      console.log(`✅ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`❌ FAIL: ${testName} - ${details}`);
      failed++;
    }
  }

  try {
    // ── Test 1: Table Management Filtered by Business ID ──
    const tablesRes = await makeRequest('GET', '/api/tables?business_id=988');
    assert(
      tablesRes.status === 200 && tablesRes.body.success && Array.isArray(tablesRes.body.tables),
      '1. GET /api/tables?business_id=988 returns 200 and table list'
    );

    const tables = tablesRes.body.tables || [];
    const allBelongTo988 = tables.every((t) => String(t.business_id) === '988');
    assert(
      allBelongTo988 && tables.length > 0,
      '2. All returned tables belong strictly to business 988',
      `Count: ${tables.length}`
    );

    // Verify QR URLs include tableId and business_id
    const sampleTable = tables[0];
    const expectedPattern = `/?tableId=${sampleTable.id}&business_id=988`;
    assert(
      sampleTable.qr_url && sampleTable.qr_url.includes(expectedPattern),
      '3. Table QR URL includes both tableId and &business_id=988',
      `Actual: ${sampleTable.qr_url}`
    );

    // ── Test 2: Single Table QR Endpoint ──
    const qrRes = await makeRequest('GET', `/api/tables/${sampleTable.id}/qr?business_id=988`);
    assert(
      qrRes.status === 200 && qrRes.body.success && qrRes.body.qr_url.includes(`&business_id=988`),
      '4. GET /api/tables/:id/qr returns dynamic QR containing &business_id=988',
      `Actual: ${qrRes.body?.qr_url}`
    );

    // ── Test 3: Cross-Tenant Table Access Rejection ──
    // Table 15 belongs to business 100 in database
    const crossTableRes = await makeRequest('GET', '/api/tables/15?business_id=988');
    assert(
      crossTableRes.status === 403,
      '5. Cross-tenant table access is rejected with 403 Forbidden',
      `Status: ${crossTableRes.status}`
    );

    // ── Test 4: Smart Ordering Generate QR - Sign Up Flow ──
    const qrSignupRes = await makeRequest('GET', '/api/smart-order/qr?mode=signup&business_id=988');
    assert(
      qrSignupRes.status === 200 &&
      qrSignupRes.body.success &&
      qrSignupRes.body.target_url.includes('/?signup&business_id=988') &&
      qrSignupRes.body.business_name === 'Karaikudi Hotel',
      '6. Smart Ordering Generate QR (Signup) includes dynamic business_id and company name',
      `URL: ${qrSignupRes.body?.target_url}, BizName: ${qrSignupRes.body?.business_name}`
    );

    // ── Test 5: Smart Ordering Generate QR - Takeaway Flow ──
    const qrTakeawayRes = await makeRequest('GET', '/api/smart-order/qr?mode=takeaway&business_id=988');
    assert(
      qrTakeawayRes.status === 200 &&
      qrTakeawayRes.body.success &&
      qrTakeawayRes.body.target_url.includes('/?takeaway&business_id=988') &&
      qrTakeawayRes.body.business_name === 'Karaikudi Hotel',
      '7. Smart Ordering Generate QR (Takeaway) includes dynamic business_id and company name',
      `URL: ${qrTakeawayRes.body?.target_url}`
    );

    // ── Test 6: Non-existent Business ID Validation on QR Generation ──
    const qrInvalidRes = await makeRequest('GET', '/api/smart-order/qr?mode=signup&business_id=nonexistent_biz_999');
    assert(
      qrInvalidRes.status === 400 && !qrInvalidRes.body.success,
      '8. QR generation rejects non-existent business ID with 400 Bad Request',
      `Status: ${qrInvalidRes.status}, Message: ${qrInvalidRes.body?.message}`
    );

    // ── Test 7: Customer Registration with dynamic business_id ──
    const testPhone = '987' + Math.floor(1000000 + Math.random() * 9000000);
    const regRes = await makeRequest('POST', '/api/customer/register', {
      name: 'Dynamic Test Customer',
      phone: testPhone,
      password: 'password123',
      business_id: '988',
    });
    assert(
      regRes.status === 201 &&
      regRes.body.success &&
      regRes.body.customer.business_id === '988',
      '9. Customer signup associates customer with business_id 988',
      `Response: ${JSON.stringify(regRes.body)}`
    );

    // Verify in database
    const [custDb] = await db.execute('SELECT id, name, phone, business_id FROM customers WHERE phone = ?', [testPhone]);
    assert(
      custDb.length > 0 && String(custDb[0].business_id) === '988',
      '10. Database record for customer has business_id = 988 stored correctly'
    );

    // ── Test 8: Customer Registration with invalid business_id ──
    const fakePhone = '999' + Math.floor(1000000 + Math.random() * 9000000);
    const regInvalidRes = await makeRequest('POST', '/api/customer/register', {
      name: 'Fake Biz Customer',
      phone: fakePhone,
      password: 'password123',
      business_id: 'invalid_fake_biz',
    });
    assert(
      regInvalidRes.status === 400 && !regInvalidRes.body.success,
      '11. Customer signup rejects invalid business_id with 400 Bad Request',
      `Status: ${regInvalidRes.status}`
    );

    // ── Test 9: Dine-In Table Order Placement with business_id ──
    // Get an active product for business 988
    const [prodRows] = await db.execute(
      `SELECT p.id, p.name, COALESCE(pl.price, 0) AS price
       FROM products p
       INNER JOIN product_locations pl ON pl.product_id = p.id
       WHERE p.business_id = '988' AND COALESCE(pl.status, 'Active') = 'Active'
       LIMIT 1`
    );
    const testProd = prodRows.length > 0 ? prodRows[0] : { id: 1, name: 'Sample Item', price: '10.00' };

    const dineInOrderRes = await makeRequest('POST', '/api/orders', {
      order_type: 'DineIn',
      order_status: 'KitchenIn',
      table_id: sampleTable.id,
      business_id: '988',
      channel: 'Smart Ordering',
      items: [
        {
          product_id: testProd.id,
          product_name: testProd.name,
          quantity: 1,
          price: parseFloat(testProd.price),
        },
      ],
      subtotal: parseFloat(testProd.price),
      grand_total: parseFloat(testProd.price),
    });

    assert(
      dineInOrderRes.status === 201 &&
      dineInOrderRes.body.success &&
      dineInOrderRes.body.order &&
      String(dineInOrderRes.body.order.business_id) === '988',
      '12. Dine-In Table Order correctly persists business_id 988',
      `Status: ${dineInOrderRes.status}, Order Biz: ${dineInOrderRes.body?.order?.business_id}`
    );

    // ── Test 10: Dine-In Cross-Tenant Table Protection ──
    // Attempt to order on Table 15 (which belongs to business 100) using business_id 988
    const crossOrderRes = await makeRequest('POST', '/api/orders', {
      order_type: 'DineIn',
      order_status: 'KitchenIn',
      table_id: 15, // belongs to 100
      business_id: '988',
      channel: 'Smart Ordering',
      items: [
        {
          product_id: testProd.id,
          product_name: testProd.name,
          quantity: 1,
          price: parseFloat(testProd.price),
        },
      ],
      subtotal: parseFloat(testProd.price),
      grand_total: parseFloat(testProd.price),
    });

    assert(
      crossOrderRes.status === 403,
      '13. Dine-In Order rejects cross-tenant table mismatch with 403 Forbidden',
      `Status: ${crossOrderRes.status}, Message: ${crossOrderRes.body?.message}`
    );

    // ── Test 11: Takeaway Order Placement with business_id ──
    const takeawayOrderRes = await makeRequest('POST', '/api/orders/takeaway', {
      business_id: '988',
      payment_method: 'Card',
      items: [
        {
          product_id: testProd.id,
          product_name: testProd.name,
          quantity: 1,
          price: parseFloat(testProd.price),
        },
      ],
      subtotal: parseFloat(testProd.price),
      grand_total: parseFloat(testProd.price),
      payable_amount: parseFloat(testProd.price),
    });

    assert(
      takeawayOrderRes.status === 201 &&
      takeawayOrderRes.body.success &&
      takeawayOrderRes.body.order &&
      String(takeawayOrderRes.body.order.business_id) === '988',
      '14. Takeaway Order correctly persists business_id 988',
      `Status: ${takeawayOrderRes.status}, Order Biz: ${takeawayOrderRes.body?.order?.business_id}`
    );

    // ── Test 12: Takeaway Order Placement with non-existent business_id ──
    const takeawayInvalidRes = await makeRequest('POST', '/api/orders/takeaway', {
      business_id: 'invalid_biz_99999',
      payment_method: 'Card',
      items: [
        {
          product_id: testProd.id,
          product_name: testProd.name,
          quantity: 1,
          price: parseFloat(testProd.price),
        },
      ],
    });

    assert(
      takeawayInvalidRes.status === 400 && !takeawayInvalidRes.body.success,
      '15. Takeaway Order rejects non-existent business_id with 400 Bad Request',
      `Status: ${takeawayInvalidRes.status}`
    );

    // ── Test 13: Customers List Scoped to business_id ──
    const custRes = await makeRequest('GET', '/api/customers/all?business_id=988');
    const custs = custRes.body?.customers || [];
    const allCusts988 = custs.every((c) => String(c.business_id) === '988');
    assert(
      custRes.status === 200 && allCusts988 && custs.length > 0,
      '16. Customer Admin Panel /api/customers/all returns only customers for business 988',
      `Total: ${custs.length}`
    );

    console.log('\n================================================================');
    console.log(`📊 Test Summary: ${passed} Passed, ${failed} Failed`);
    console.log('================================================================');
  } catch (err) {
    console.error('Fatal test error:', err);
  } finally {
    process.exit(failed > 0 ? 1 : 0);
  }
}

runTests();
