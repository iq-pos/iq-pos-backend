const assert = require('assert');
const http = require('http');
const db = require('../config/db');

// Helper to make local HTTP requests to express app
function makeRequest(app, method, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, () => {
      const port = server.address().port;
      const options = {
        hostname: '127.0.0.1',
        port: port,
        path: path,
        method: method,
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
      };

      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          server.close();
          try {
            const parsed = JSON.parse(data);
            resolve({ status: res.statusCode, body: parsed });
          } catch (e) {
            resolve({ status: res.statusCode, raw: data });
          }
        });
      });

      req.on('error', (err) => {
        server.close();
        reject(err);
      });

      if (body) {
        req.write(typeof body === 'string' ? body : JSON.stringify(body));
      }
      req.end();
    });
  });
}

async function runTests() {
  console.log('--- STARTING VERIFICATION: Product Dynamic business_id Filtering ---');
  let testProductId = null;
  const testBizId = 'test_biz_dynamic_' + Date.now();

  try {
    // 1. Verify products table has business_id column
    const [cols] = await db.execute("SHOW COLUMNS FROM products LIKE 'business_id'");
    assert.strictEqual(cols.length, 1, 'Column business_id must exist in products table');
    console.log('✅ Requirement 1 Verified: business_id column exists in products table.');

    // 2. Verify index on business_id exists
    const [idx] = await db.execute("SHOW INDEX FROM products WHERE Key_name = 'idx_products_business_id'");
    assert(idx.length > 0, 'Index idx_products_business_id must exist on products table');
    console.log('✅ Requirement 2 Verified: Index idx_products_business_id exists on business_id.');

    // Initialize express app with productRoutes
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/products', require('../routes/productRoutes'));

    // 3. Verify Product Fetching API without business_id returns 400
    const missingRes = await makeRequest(app, 'GET', '/api/products');
    assert.strictEqual(missingRes.status, 400, 'Should reject product fetch without business_id with status 400');
    assert.strictEqual(missingRes.body.success, false);
    console.log('✅ Requirement 3a Verified: API requires business_id and rejects requests without it.');

    // 4. Verify fetching for business_id 988 returns products
    const res988 = await makeRequest(app, 'GET', '/api/products?business_id=988&limit=5');
    assert.strictEqual(res988.status, 200);
    assert.strictEqual(res988.body.success, true);
    assert.strictEqual(res988.body.business_id, '988');
    assert(Array.isArray(res988.body.products));
    assert(res988.body.products.length > 0, 'Should have products for business 988');
    for (const p of res988.body.products) {
      assert.strictEqual(p.business_id, '988', `Product ${p.id} must have business_id 988`);
    }
    console.log(`✅ Requirement 4 Verified: Fetched ${res988.body.products.length} products dynamically for business 988.`);

    // 5. Create a test product dynamically for a brand new test business
    const addRes = await makeRequest(app, 'POST', '/api/products', {}, {
      business_id: testBizId,
      name: 'Dynamic Test Burger ' + Date.now(),
      price: 19.99,
      sku: 'SKU_TEST_' + Date.now(),
      status: 'Active',
      stock: 50,
      track_stock: true,
    });
    assert.strictEqual(addRes.status, 201, `Product creation failed: ${JSON.stringify(addRes.body)}`);
    assert.strictEqual(addRes.body.product.business_id, testBizId);
    testProductId = addRes.body.product.id;
    console.log(`✅ Requirement 5 Verified: Created test product (id: ${testProductId}) for business "${testBizId}".`);

    // 6. Fetch products for testBizId -> should return ONLY this product
    const resTestBiz = await makeRequest(app, 'GET', `/api/products?business_id=${testBizId}`);
    assert.strictEqual(resTestBiz.status, 200);
    assert.strictEqual(resTestBiz.body.products.length, 1, 'Should return exactly 1 product for test business');
    assert.strictEqual(resTestBiz.body.products[0].id, testProductId);
    assert.strictEqual(resTestBiz.body.products[0].business_id, testBizId);
    console.log('✅ Requirement 6 Verified: Fetching for test business returns ONLY its own product.');

    // 7. Verify isolation: Business 988 does NOT see the test business product
    const res988Check = await makeRequest(app, 'GET', `/api/products?business_id=988&search=${encodeURIComponent(addRes.body.product.name)}`);
    assert.strictEqual(res988Check.body.products.length, 0, 'Business 988 must NOT see products belonging to test business');
    console.log('✅ Requirement 7 Verified: Tenant isolation verified. Products belonging to other businesses are not returned.');

    // 8. Verify X-Business-Id header works dynamically
    const resHeaderBiz = await makeRequest(app, 'GET', '/api/products', { 'X-Business-Id': testBizId });
    assert.strictEqual(resHeaderBiz.status, 200);
    assert.strictEqual(resHeaderBiz.body.products.length, 1);
    assert.strictEqual(resHeaderBiz.body.products[0].id, testProductId);
    console.log('✅ Header Support Verified: X-Business-Id header dynamically resolves business_id.');

    // 9. Verify getProductById scoped check
    const getByIdCorrect = await makeRequest(app, 'GET', `/api/products/${testProductId}?business_id=${testBizId}`);
    assert.strictEqual(getByIdCorrect.status, 200);
    assert.strictEqual(getByIdCorrect.body.product.id, testProductId);

    const getByIdWrongBiz = await makeRequest(app, 'GET', `/api/products/${testProductId}?business_id=988`);
    assert.strictEqual(getByIdWrongBiz.status, 404, 'Querying by ID with wrong business_id should return 404');
    console.log('✅ getProductById Scoping Verified: Cross-tenant lookup by ID returns 404.');

    // 10. Clean up test product
    await db.execute('DELETE FROM products WHERE id = ?', [testProductId]);
    console.log('✅ Cleanup: Deleted test product cleanly.');

    console.log('\n🎉 ALL 7 REQUIREMENTS VERIFIED SUCCESSFULLY!');
    process.exit(0);
  } catch (err) {
    console.error('❌ Verification failed:', err);
    if (testProductId) {
      await db.execute('DELETE FROM products WHERE id = ?', [testProductId]).catch(() => {});
    }
    process.exit(1);
  }
}

runTests();
