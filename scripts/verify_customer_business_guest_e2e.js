/**
 * Real-MySQL E2E verification for:
 *   1. Business-scoped `customers` table (no `location_id`, no `customer_locations`, shared credits/points across locations)
 *   2. Optional nullable `dob`, `email`, `address` on `customers` + optional Smart Ordering Account edits
 *   3. Business-specific Guest Login setting (`smart_order_guest_login_enabled` stored at `location_id = 0`)
 *   4. Guest order placement without creating any row in `customers` + Customer phone login & order location tracking
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const {
  ensureCustomerSchema,
  ensureLocationSchema,
  seedDefaultSettingsForLocation,
} = require('../config/ensureSchema');
const customerController = require('../controllers/customerController');
const locationController = require('../controllers/locationController');
const smartOrderImageController = require('../controllers/smartOrderImageController');
const { createTakeawayOrder } = require('../controllers/orderController');

const BIZ_A = 'CG1';
const BIZ_B = 'CG2';

async function runCall(handler, options = {}) {
  const biz = options.businessId !== undefined ? options.businessId : BIZ_A;
  const req = {
    body: options.body || {},
    query: options.query || {},
    params: options.params || {},
    headers: { 'x-business-id': biz, ...(options.headers || {}) },
    user: options.user !== undefined ? options.user : { id: 1, role: 'Admin', business_id: biz },
    customer: options.customer || null,
    businessId: biz,
    locationId: options.locationId ?? null,
    locationIds: options.locationIds || undefined,
    locationScope: options.locationScope || (options.locationId ? 'single' : 'all'),
    protocol: 'http',
    get(h) {
      if (String(h).toLowerCase() === 'host') return 'localhost:5000';
      return '';
    },
  };
  let statusCode = 200;
  let body = null;
  const res = {
    status(c) {
      statusCode = c;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };
  await handler(req, res);
  return { status: statusCode, body };
}

async function cleanupTenants() {
  const tables = [
    'order_payments',
    'order_items',
    'customer_credit_transactions',
    'product_sync_tracking',
    'product_locations',
    'products',
    'payment_method_locations',
    'payment_methods',
    'cash_shifts',
    'terminals',
    'orders',
    'transactions',
    'customers',
    'pos_modules',
    'settings',
    'locations',
    'users',
    'businesses',
  ];
  await db.execute(
    'DELETE oi FROM order_items oi INNER JOIN orders o ON o.id = oi.order_id WHERE o.business_id IN (?, ?)',
    [BIZ_A, BIZ_B]
  ).catch(() => {});
  await db.execute(
    'DELETE oi FROM order_items oi INNER JOIN transactions t ON t.id = oi.order_id WHERE t.business_id IN (?, ?)',
    [BIZ_A, BIZ_B]
  ).catch(() => {});
  await db.execute(
    'DELETE op FROM order_payments op INNER JOIN orders o ON o.id = op.order_id WHERE o.business_id IN (?, ?)',
    [BIZ_A, BIZ_B]
  ).catch(() => {});
  await db.execute(
    'DELETE op FROM order_payments op INNER JOIN transactions t ON t.id = op.order_id WHERE t.business_id IN (?, ?)',
    [BIZ_A, BIZ_B]
  ).catch(() => {});
  for (const t of tables) {
    await db.execute(`DELETE FROM \`${t}\` WHERE business_id IN (?, ?)`, [BIZ_A, BIZ_B]).catch(() => {});
  }
}

async function main() {
  console.log('=== Verifying Business-Level Customers, Optional Fields & Guest Login E2E ===');
  try {
    await cleanupTenants();

    // Create a temporary dummy `customer_locations` to prove schema migration drops obsolete table
    await db.query(`
      CREATE TABLE IF NOT EXISTS customer_locations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        business_id VARCHAR(50) NOT NULL,
        customer_id INT NOT NULL,
        location_id INT NOT NULL
      )
    `);

    await ensureCustomerSchema();
    await ensureLocationSchema();

    // ── 1. Database Structure Checks ────────────────────────────────────────────
    console.log('1. Checking database schema (customers, no customer_locations, nullable dob/email/address)...');
    const [clTable] = await db.query(
      "SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_locations'"
    );
    assert.strictEqual(Number(clTable[0].cnt), 0, 'customer_locations table must be dropped');

    const [custCols] = await db.query(
      "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customers'"
    );
    const colMap = new Map(custCols.map((c) => [c.COLUMN_NAME, c]));
    assert(!colMap.has('location_id'), 'customers table must NOT have location_id');
    assert.strictEqual(colMap.get('dob')?.IS_NULLABLE, 'YES', 'customers.dob must be nullable');
    assert.strictEqual(colMap.get('email')?.IS_NULLABLE, 'YES', 'customers.email must be nullable');
    assert.strictEqual(colMap.get('address')?.IS_NULLABLE, 'YES', 'customers.address must be nullable');

    const [idxRows] = await db.query(
      "SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customers' AND INDEX_NAME = 'uq_customers_biz_phone'"
    );
    assert.strictEqual(idxRows[0].cols, 'business_id,phone', 'uq_customers_biz_phone must enforce (business_id, phone)');

    for (const tbl of ['orders', 'customer_credit_transactions']) {
      const [locCol] = await db.query(
        'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = "location_id"',
        [tbl]
      );
      assert.strictEqual(Number(locCol[0].cnt), 1, `${tbl} must retain location_id column`);
    }
    console.log('   OK Schema verified.');

    // ── Seed Two Test Businesses & Locations ────────────────────────────────────
    await db.execute(
      "INSERT INTO businesses (business_id, company_name, status) VALUES (?, 'Cust Guest Biz A', 'Active'), (?, 'Cust Guest Biz B', 'Active')",
      [BIZ_A, BIZ_B]
    );
    const [la1] = await db.execute(
      "INSERT INTO locations (business_id, name, location_code, is_default, status, module_quick_sale, module_smart_ordering) VALUES (?, 'Branch A1', 'CG1-A1', 1, 'Active', 1, 1)",
      [BIZ_A]
    );
    const [la2] = await db.execute(
      "INSERT INTO locations (business_id, name, location_code, is_default, status, module_quick_sale, module_smart_ordering) VALUES (?, 'Branch A2', 'CG1-A2', 0, 'Active', 1, 1)",
      [BIZ_A]
    );
    const [la3] = await db.execute(
      "INSERT INTO locations (business_id, name, location_code, is_default, status, module_quick_sale, module_smart_ordering) VALUES (?, 'Branch A3 Unused', 'CG1-A3', 0, 'Active', 1, 1)",
      [BIZ_A]
    );
    const [lb1] = await db.execute(
      "INSERT INTO locations (business_id, name, location_code, is_default, status, module_quick_sale, module_smart_ordering) VALUES (?, 'Branch B1', 'CG2-B1', 1, 'Active', 1, 1)",
      [BIZ_B]
    );
    const locA1 = la1.insertId;
    const locA2 = la2.insertId;
    const locA3 = la3.insertId;
    const locB1 = lb1.insertId;

    await db.execute('UPDATE businesses SET default_location_id = ? WHERE business_id = ?', [locA1, BIZ_A]);
    await db.execute('UPDATE businesses SET default_location_id = ? WHERE business_id = ?', [locB1, BIZ_B]);

    await seedDefaultSettingsForLocation(BIZ_A, locA1);
    await seedDefaultSettingsForLocation(BIZ_A, locA2);
    await seedDefaultSettingsForLocation(BIZ_B, locB1);

    // Seed terminals & open shifts so QuickSale / Smart Ordering orders pass shift checks
    const [t1] = await db.execute(
      "INSERT INTO terminals (business_id, location_id, terminal_name, terminal_code, terminal_type, status) VALUES (?, ?, 'CG1 T1', 'CG1-T1', 'Primary', 'Active')",
      [BIZ_A, locA1]
    );
    const [t2] = await db.execute(
      "INSERT INTO terminals (business_id, location_id, terminal_name, terminal_code, terminal_type, status) VALUES (?, ?, 'CG1 T2', 'CG1-T2', 'Primary', 'Active')",
      [BIZ_A, locA2]
    );
    const runTag = `${Date.now()}`.slice(-5);
    await db.execute(
      `INSERT INTO cash_shifts (shift_number, business_id, location_id, terminal_id, terminal_name, terminal_type, opened_by_user_id, opened_by_username, opening_float, status)
       VALUES (?, ?, ?, ?, 'CG1 T1', 'Primary', 998001, 'cg_tester', 1000, 'Open'),
              (?, ?, ?, ?, 'CG1 T2', 'Primary', 998001, 'cg_tester', 1000, 'Open')`,
      [`SHIFT-CG1-A-${runTag}`, BIZ_A, locA1, t1.insertId, `SHIFT-CG1-B-${runTag}`, BIZ_A, locA2, t2.insertId]
    );

    // Seed an active product & Card payment method for checkout verification
    const [prodRes] = await db.execute(
      "INSERT INTO products (business_id, name, sku, product_type) VALUES (?, 'Signature Burger', 'CG-BURGER-01', 'simple')",
      [BIZ_A]
    );
    const prodId = prodRes.insertId;
    await db.execute(
      "INSERT INTO product_locations (business_id, product_id, location_id, price, status) VALUES (?, ?, ?, 200.00, 'Active'), (?, ?, ?, 200.00, 'Active')",
      [BIZ_A, prodId, locA1, BIZ_A, prodId, locA2]
    );
    let [existingPm] = await db.execute(
      "SELECT id FROM payment_methods WHERE business_id = ? AND name = 'Card' LIMIT 1",
      [BIZ_A]
    );
    let pmId;
    if (existingPm.length > 0) {
      pmId = existingPm[0].id;
    } else {
      const [pmRes] = await db.execute(
        "INSERT INTO payment_methods (business_id, name, code, is_permanent) VALUES (?, 'Card', 'CARD', 1)",
        [BIZ_A]
      );
      pmId = pmRes.insertId;
    }
    await db.execute(
      "INSERT IGNORE INTO payment_method_locations (business_id, payment_method_id, location_id, is_enabled, display_order, available_in) VALUES (?, ?, ?, 1, 0, 'Both'), (?, ?, ?, 1, 0, 'Both')",
      [BIZ_A, pmId, locA1, BIZ_A, pmId, locA2]
    );

    // ── 2. Customer Registration (Mandatory Name+Phone only), Sharing & Uniqueness ──
    console.log('2. Testing business-scoped registration, optional profile details, and cross-location sharing...');
    const sharedPhone = '9888777666';
    const regA = await runCall(customerController.registerCustomer, {
      businessId: BIZ_A,
      locationId: locA1,
      user: null,
      body: { name: 'Alice Branch1', phone: sharedPhone },
    });
    assert.strictEqual(regA.status, 201, `Expected 201 on register, got ${regA.status}: ${JSON.stringify(regA.body)}`);
    assert.strictEqual(regA.body.customer.dob, null);
    assert.strictEqual(regA.body.customer.email, null);
    assert.strictEqual(regA.body.customer.address, null);
    const aliceId = regA.body.customer.id;
    const aliceToken = regA.body.token;

    // Duplicate phone in same business (even from different location!) must fail 409
    const dupSameBiz = await runCall(customerController.registerCustomer, {
      businessId: BIZ_A,
      locationId: locA2,
      user: null,
      body: { name: 'Alice Duplicate', phone: sharedPhone },
    });
    assert.strictEqual(dupSameBiz.status, 409);

    // Same phone in BIZ_B must succeed
    const regB = await runCall(customerController.registerCustomer, {
      businessId: BIZ_B,
      locationId: locB1,
      user: null,
      body: { name: 'Bob BizB', phone: sharedPhone },
    });
    assert.strictEqual(regB.status, 201);

    // Top-up credits at Location A1 and confirm visible at Location A2 + location_id recorded on credit tx
    const topupRes = await runCall(customerController.topupCustomerCredits, {
      businessId: BIZ_A,
      locationId: locA1,
      body: { customer_id: aliceId, amount: 250, payment_method: 'Cash' },
    });
    assert.strictEqual(topupRes.status, 201);
    const [txRows] = await db.execute(
      'SELECT location_id, amount FROM customer_credit_transactions WHERE customer_id = ?',
      [aliceId]
    );
    assert.strictEqual(Number(txRows[0].location_id), locA1);
    assert.strictEqual(parseFloat(txRows[0].amount), 250);

    const lookupLoc2 = await runCall(customerController.lookupCustomerByPhone, {
      businessId: BIZ_A,
      locationId: locA2,
      query: { phone: sharedPhone },
    });
    assert.strictEqual(lookupLoc2.status, 200);
    assert.strictEqual(lookupLoc2.body.found, true);
    assert.strictEqual(lookupLoc2.body.customer.id, aliceId);
    assert.strictEqual(parseFloat(lookupLoc2.body.customer.credits), 250);

    // Delete unused Location A3 without referencing customer_locations
    const delLocRes = await runCall(locationController.deleteLocation, {
      businessId: BIZ_A,
      params: { id: String(locA3) },
    });
    assert.strictEqual(delLocRes.status, 200);
    console.log('   OK Customers shared across locations with business-phone uniqueness & shared credits.');

    // ── 3. Customer Optional Account Fields (dob, email, address) & Phone Login ───
    console.log('3. Testing Account updates (dob, email, address) and auth protection...');
    // Spoof check: requireBusinessId style req.user without id/role must NOT authorize customer_id in body
    const spoofRes = await runCall(customerController.updateCustomerProfile, {
      businessId: BIZ_A,
      user: { business_id: BIZ_A },
      body: { customer_id: aliceId, name: 'Hacked', phone: sharedPhone },
    });
    assert.strictEqual(spoofRes.status, 401);

    // Invalid email/dob validation
    const badEmail = await runCall(customerController.updateCustomerProfile, {
      businessId: BIZ_A,
      user: { business_id: BIZ_A },
      headers: { authorization: `Bearer ${aliceToken}` },
      body: { name: 'Alice Updated', phone: sharedPhone, email: 'invalid-email' },
    });
    assert.strictEqual(badEmail.status, 400);

    const badDob = await runCall(customerController.updateCustomerProfile, {
      businessId: BIZ_A,
      user: { business_id: BIZ_A },
      headers: { authorization: `Bearer ${aliceToken}` },
      body: { name: 'Alice Updated', phone: sharedPhone, dob: '31-02-2000' },
    });
    assert.strictEqual(badDob.status, 400);

    // Valid Account update including dob, email, address
    const updRes = await runCall(customerController.updateCustomerProfile, {
      businessId: BIZ_A,
      user: { business_id: BIZ_A },
      headers: { authorization: `Bearer ${aliceToken}` },
      body: {
        name: 'Alice Updated',
        phone: sharedPhone,
        dob: '1996-05-14',
        email: 'alice@example.com',
        address: '42 Garden Road, Bengaluru',
      },
    });
    assert.strictEqual(updRes.status, 200, `Update failed: ${JSON.stringify(updRes.body)}`);
    assert.strictEqual(updRes.body.customer.dob, '1996-05-14');
    assert.strictEqual(updRes.body.customer.email, 'alice@example.com');
    assert.strictEqual(updRes.body.customer.address, '42 Garden Road, Bengaluru');

    // Phone login returns dob, email, address
    const loginRes = await runCall(customerController.loginCustomer, {
      businessId: BIZ_A,
      locationId: locA2,
      user: null,
      body: { phone: sharedPhone },
    });
    assert.strictEqual(loginRes.status, 200);
    assert.strictEqual(loginRes.body.customer.dob, '1996-05-14');
    assert.strictEqual(loginRes.body.customer.email, 'alice@example.com');
    assert.strictEqual(loginRes.body.customer.address, '42 Garden Road, Bengaluru');

    // Clearing optional fields back to null must succeed
    const clearRes = await runCall(customerController.updateCustomerProfile, {
      businessId: BIZ_A,
      user: { business_id: BIZ_A },
      headers: { authorization: `Bearer ${aliceToken}` },
      body: { name: 'Alice Updated', phone: sharedPhone, dob: '', email: '', address: '' },
    });
    assert.strictEqual(clearRes.status, 200);
    assert.strictEqual(clearRes.body.customer.dob, null);
    assert.strictEqual(clearRes.body.customer.email, null);
    assert.strictEqual(clearRes.body.customer.address, null);
    console.log('   OK Customer profile dob/email/address & phone-only login verified.');

    // ── 4. Business-Specific Guest Login Config ─────────────────────────────────
    console.log('4. Testing business-specific Guest Login configuration...');
    const initCfgA1 = await runCall(smartOrderImageController.getConfig, { businessId: BIZ_A, locationId: locA1 });
    assert.strictEqual(initCfgA1.body.config.guest_login_enabled, true);

    // Save disabled Guest Login in All-Locations scope for BIZ_A
    const saveOffA = await runCall(smartOrderImageController.saveConfig, {
      businessId: BIZ_A,
      locationScope: 'all',
      locationIds: [locA1, locA2],
      body: { business_id: BIZ_A, guest_login_enabled: false },
    });
    assert.strictEqual(saveOffA.status, 200);
    assert.strictEqual(saveOffA.body.config.guest_login_enabled, false);

    // Must persist at location_id = 0 only
    const [glRowsA] = await db.execute(
      "SELECT location_id, setting_value FROM settings WHERE business_id = ? AND setting_key = 'smart_order_guest_login_enabled'",
      [BIZ_A]
    );
    assert.strictEqual(glRowsA.length, 1);
    assert.strictEqual(Number(glRowsA[0].location_id), 0);
    assert.strictEqual(glRowsA[0].setting_value, 'false');

    // Read from Branch A1, Branch A2, getCustomerSettings, and getDisplayAssets -> ALL false for BIZ_A
    const cfgA2 = await runCall(smartOrderImageController.getConfig, { businessId: BIZ_A, locationId: locA2 });
    assert.strictEqual(cfgA2.body.config.guest_login_enabled, false);
    const custSetA = await runCall(customerController.getCustomerSettings, { businessId: BIZ_A, locationId: locA2, query: { business_id: BIZ_A } });
    assert.strictEqual(custSetA.body.guest_login_enabled, false);
    const assetsA = await runCall(smartOrderImageController.getDisplayAssets, { businessId: BIZ_A, locationId: locA2, query: { business_id: BIZ_A } });
    assert.strictEqual(assetsA.body.config.guest_login_enabled, false);

    // BIZ_B must remain unaffected (true)
    const custSetB = await runCall(customerController.getCustomerSettings, { businessId: BIZ_B, locationId: locB1, query: { business_id: BIZ_B } });
    assert.strictEqual(custSetB.body.guest_login_enabled, true);

    // Adding a new branch for BIZ_A must not copy/overwrite guest_login_enabled into branch row
    const [la4] = await db.execute(
      "INSERT INTO locations (business_id, name, location_code, is_default, status, module_quick_sale, module_smart_ordering) VALUES (?, 'Branch A4 New', 'CG1-A4', 0, 'Active', 1, 1)",
      [BIZ_A]
    );
    await seedDefaultSettingsForLocation(BIZ_A, la4.insertId);
    const custSetA4 = await runCall(customerController.getCustomerSettings, { businessId: BIZ_A, locationId: la4.insertId, query: { business_id: BIZ_A } });
    assert.strictEqual(custSetA4.body.guest_login_enabled, false);

    // Turn back on
    const saveOnA = await runCall(smartOrderImageController.saveConfig, {
      businessId: BIZ_A,
      locationScope: 'all',
      locationIds: [locA1, locA2],
      body: { business_id: BIZ_A, guest_login_enabled: true },
    });
    assert.strictEqual(saveOnA.status, 200);
    assert.strictEqual(saveOnA.body.config.guest_login_enabled, true);
    console.log('   OK Guest Login config strictly business-specific across branches.');

    // ── 5. Guest Order Placement Does NOT Insert Into `customers` ───────────────
    console.log('5. Testing Guest checkout without creating any customer record...');
    const [beforeCustCnt] = await db.execute('SELECT COUNT(*) AS cnt FROM customers WHERE business_id = ?', [BIZ_A]);
    const guestOrderRes = await runCall(createTakeawayOrder, {
      businessId: BIZ_A,
      locationId: locA1,
      user: null,
      body: {
        business_id: BIZ_A,
        location_id: locA1,
        is_guest: true,
        customer_id: null,
        customer_name: null,
        customer_phone: null,
        payment_method: 'Card',
        items: [{ product_id: prodId, product_name: 'Signature Burger', quantity: 1, price: 200, total: 200 }],
        subtotal: 200,
        tax_percentage: 0,
        tax_amount: 0,
        grand_total: 200,
      },
    });
    assert.strictEqual(guestOrderRes.status, 201, `Guest takeaway order failed: ${JSON.stringify(guestOrderRes.body)}`);
    assert.strictEqual(guestOrderRes.body.order.customer_id, null);
    assert.strictEqual(Number(guestOrderRes.body.order.location_id), locA1);

    // Defensive test: even if 'Guest' string is passed in customer_name without phone/id, never create a customer row
    const guestLabelRes = await runCall(createTakeawayOrder, {
      businessId: BIZ_A,
      locationId: locA2,
      user: null,
      body: {
        business_id: BIZ_A,
        location_id: locA2,
        is_guest: true,
        customer_id: null,
        customer_name: 'Guest',
        customer_phone: null,
        payment_method: 'Card',
        items: [{ product_id: prodId, product_name: 'Signature Burger', quantity: 1, price: 200, total: 200 }],
        subtotal: 200,
        tax_percentage: 0,
        tax_amount: 0,
        grand_total: 200,
      },
    });
    assert.strictEqual(guestLabelRes.status, 201);
    assert.strictEqual(guestLabelRes.body.order.customer_id, null);

    const [afterCustCnt] = await db.execute('SELECT COUNT(*) AS cnt FROM customers WHERE business_id = ?', [BIZ_A]);
    assert.strictEqual(Number(afterCustCnt[0].cnt), Number(beforeCustCnt[0].cnt), 'Guest checkout must NOT insert any row in customers');

    // Registered customer order stores customer_id + location_id cleanly
    const custOrderRes = await runCall(createTakeawayOrder, {
      businessId: BIZ_A,
      locationId: locA2,
      user: null,
      customer: { id: aliceId, name: 'Alice Updated', phone: sharedPhone },
      body: {
        business_id: BIZ_A,
        location_id: locA2,
        is_guest: false,
        customer_id: aliceId,
        payment_method: 'Card',
        items: [{ product_id: prodId, product_name: 'Signature Burger', quantity: 1, price: 200, total: 200 }],
        subtotal: 200,
        tax_percentage: 0,
        tax_amount: 0,
        grand_total: 200,
      },
    });
    assert.strictEqual(custOrderRes.status, 201);
    assert.strictEqual(Number(custOrderRes.body.order.customer_id), aliceId);
    assert.strictEqual(Number(custOrderRes.body.order.location_id), locA2);

    // Delete customer works cleanly without customer_locations
    const delCustRes = await runCall(customerController.deleteCustomer, {
      businessId: BIZ_A,
      params: { id: String(aliceId) },
    });
    assert.strictEqual(delCustRes.status, 200);
    console.log('   OK Guest orders never create customer rows; Customer orders & deletion verified.');

    // ── 6. Frontend Admin & Smart Ordering Storefront Wiring Checks ─────────────
    console.log('6. Checking Smart Ordering Storefront & Admin Panel wiring...');
    const root = path.resolve(__dirname, '..', '..');
    const loginViewSrc = fs.readFileSync(path.join(root, 'smart_ordering/src/pages/LoginView.jsx'), 'utf8');
    const authModalSrc = fs.readFileSync(path.join(root, 'smart_ordering/src/components/AuthModal.jsx'), 'utf8');
    const accountViewSrc = fs.readFileSync(path.join(root, 'smart_ordering/src/pages/AccountView.jsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(root, 'smart_ordering/src/App.jsx'), 'utf8');
    const adminConfigSrc = fs.readFileSync(path.join(root, 'smart_ordering/src/admin/pages/SmartOrderingConfigPage.jsx'), 'utf8');
    const portalConfigJs = fs.readFileSync(path.join(root, 'pos_backend/public/portal/js/smart-ordering-config.js'), 'utf8');

    assert(loginViewSrc.includes('guestLoginEnabled') && loginViewSrc.includes('Continue as Guest'));
    assert(authModalSrc.includes('guestLoginEnabled') && authModalSrc.includes('Continue as Guest'));
    assert(accountViewSrc.includes('editEmail') && accountViewSrc.includes('editDob') && accountViewSrc.includes('editAddress'));
    assert(appSrc.includes('handleGuestLogin') && appSrc.includes('guestLoginEnabled'));
    assert(adminConfigSrc.includes('guest_login_enabled') && portalConfigJs.includes('guest_login_enabled'));
    console.log('   OK All UI & wiring assertions passed.');

    console.log('\nALL BUSINESS-LEVEL CUSTOMER, OPTIONAL PROFILE & GUEST LOGIN E2E TESTS PASSED!');
  } finally {
    await cleanupTenants().catch(() => {});
    if (typeof db.end === 'function') {
      await db.end().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
