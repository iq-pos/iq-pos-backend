/**
 * Deterministic unit test suite for Business Location, Customer Location,
 * Food Delivery Dual-Pin Coordinates, and Delivery Partner Portal APIs.
 * Runs completely offline without requiring a live MySQL server.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'iq_pos_smart_ordering_jwt_secret_key_2026';
process.env.ENCRYPTION_SECRET = process.env.ENCRYPTION_SECRET || '12345678901234567890123456789012';

const db = require('../config/db');
const geoValidator = require('../utils/geoValidator');
const locationController = require('../controllers/locationController');
const customerController = require('../controllers/customerController');
const deliveryController = require('../controllers/deliveryController');
const mapSearch = require('../utils/mapSearch');

const ROOT = path.join(__dirname, '..', '..');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(p) {
      this.body = p;
      return this;
    },
  };
}

async function runHandler(fn, opts = {}) {
  const req = {
    body: opts.body || {},
    query: opts.query || {},
    params: opts.params || {},
    headers: { ...(opts.headers || {}) },
    user: opts.user,
    customer: opts.customer,
    businessId: opts.businessId,
    locationId: opts.locationId,
    locationScope: opts.locationScope || (opts.locationId ? 'single' : undefined),
    protocol: 'http',
    get(h) {
      return String(h).toLowerCase() === 'host' ? 'localhost:5000' : '';
    },
  };
  const res = makeRes();
  await fn(req, res);
  return { status: res.statusCode, body: res.body };
}

function testGeoValidator() {
  console.log('1. Testing geoValidator...');
  assert.equal(geoValidator.validateCoordinatePairInput(0, 0).valid, false, '0,0 must be rejected');
  assert.equal(geoValidator.validateCoordinatePairInput(95, 77).valid, false, 'lat > 90 must be rejected');
  assert.equal(geoValidator.validateCoordinatePairInput(12.9, 185).valid, false, 'lng > 180 must be rejected');
  assert.equal(geoValidator.validateCoordinatePairInput(null, 77.5).valid, false, 'missing lat must be rejected');
  assert.equal(geoValidator.validateCoordinatePairInput('abc', '77.5').valid, false, 'NaN must be rejected');

  const ok = geoValidator.validateCoordinatePairInput('12.97159876', 77.59456271);
  assert.equal(ok.valid, true);
  assert.equal(ok.latitude, 12.9715988);
  assert.equal(ok.longitude, 77.5945627);

  assert.deepEqual(geoValidator.extractValidLatLngPair(null, null), { latitude: null, longitude: null });
  assert.deepEqual(geoValidator.extractValidLatLngPair(0, 0), { latitude: null, longitude: null });
  assert.deepEqual(geoValidator.extractValidLatLngPair('13.0827', '80.2707'), { latitude: 13.0827, longitude: 80.2707 });

  assert.equal(geoValidator.phonesMatch('+91 98765-43210', '9876543210'), true);
  assert.equal(geoValidator.phonesMatch('9876543210', '9999999999'), false);
}

function testNoSocketConstraint() {
  console.log('2. Checking zero Socket.IO usage across location/delivery modules...');
  const files = [
    path.join(ROOT, 'iq-pos-backend', 'controllers', 'deliveryController.js'),
    path.join(ROOT, 'iq-pos-backend', 'routes', 'deliveryRoutes.js'),
    path.join(ROOT, 'iq-pos-backend', 'controllers', 'locationController.js'),
    path.join(ROOT, 'iq-pos-backend', 'controllers', 'customerController.js'),
  ];
  for (const f of files) {
    const content = fs.readFileSync(f, 'utf8');
    assert(
      !/require\(['"].*socket|from ['"].*socket|socket\.io-client|emitToBusiness\(|getSocket\(/i.test(content),
      `Forbidden socket reference in ${path.basename(f)}`
    );
  }
}

async function testBusinessAndCustomerCoordinates() {
  console.log('3. Testing business location & customer location coordinate endpoints...');
  const origExecute = db.execute;

  const locRow = {
    id: 11,
    business_id: 'BIZ1',
    location_code: 'MAIN',
    name: 'Main Branch',
    email: null,
    phone: null,
    address: 'MG Road',
    addr_line1: null,
    addr_line2: null,
    city: 'Bengaluru',
    state: 'KA',
    postal_code: '560001',
    country: 'India',
    latitude: null,
    longitude: null,
    timezone: 'UTC',
    is_default: 1,
    status: 'Active',
    expiration_date: null,
    renewal_date: null,
    renewal_status: 'None',
    module_dine_in: 1,
    module_quick_sale: 1,
    module_analytics_dashboard: 0,
    module_printers: 0,
    module_barcode: 0,
    module_email_configuration: 0,
    module_stock_management: 0,
    module_smart_ordering: 1,
    module_sales_commission: 0,
    module_product_tax: 0,
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  };

  const customerRow = {
    id: 501,
    business_id: 'BIZ1',
    name: 'Asha',
    phone: '9876543210',
    dob: null,
    email: 'asha@example.com',
    address: 'Indiranagar',
    latitude: null,
    longitude: null,
    credits: 0,
    points: 0,
    status: 'Active',
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  };

  db.execute = async (sql, params = []) => {
    const s = String(sql).trim();
    if (s.includes('FROM locations WHERE id = ? AND business_id = ?')) {
      const [id, biz] = params;
      if (Number(id) === 11 && biz === 'BIZ1') return [[{ ...locRow }]];
      return [[]];
    }
    if (s.startsWith('UPDATE locations SET latitude = ?, longitude = ?')) {
      locRow.latitude = params[0];
      locRow.longitude = params[1];
      return [{ affectedRows: 1 }];
    }
    if (s.includes('FROM terminals') || s.includes('FROM tables') || s.includes('FROM user_locations')) {
      return [[]];
    }
    if (s.includes('FROM businesses WHERE business_id = ?')) {
      return params[0] === 'BIZ1' ? [[{ business_id: 'BIZ1', company_name: 'Cafe', status: 'Active' }]] : [[]];
    }
    if (s.includes('FROM customers WHERE id = ? LIMIT 1')) {
      return Number(params[0]) === 501 ? [[{ ...customerRow }]] : [[]];
    }
    if (s.startsWith('UPDATE customers SET latitude = ?, longitude = ?')) {
      customerRow.latitude = params[0];
      customerRow.longitude = params[1];
      return [{ affectedRows: 1 }];
    }
    return [[]];
  };

  try {
    // Reject invalid (0,0) on business location
    const badLoc = await runHandler(locationController.updateLocationCoordinates, {
      businessId: 'BIZ1',
      params: { id: '11' },
      user: { id: 1, role: 'Admin', business_id: 'BIZ1' },
      body: { latitude: 0, longitude: 0 },
    });
    assert.equal(badLoc.status, 400);

    // Reject cross-business admin
    const crossLoc = await runHandler(locationController.updateLocationCoordinates, {
      businessId: 'BIZ1',
      params: { id: '11' },
      user: { id: 2, role: 'Admin', business_id: 'BIZ2' },
      body: { latitude: 12.97, longitude: 77.59 },
    });
    assert.equal(crossLoc.status, 403);

    // Save valid business location coordinates
    const saveLoc = await runHandler(locationController.updateLocationCoordinates, {
      businessId: 'BIZ1',
      params: { id: '11' },
      user: { id: 1, role: 'Admin', business_id: 'BIZ1' },
      body: { latitude: 12.9715987, longitude: 77.5945627 },
    });
    assert.equal(saveLoc.status, 200);
    assert.equal(saveLoc.body.latitude, 12.9715987);
    assert.equal(saveLoc.body.longitude, 77.5945627);

    // Customer location requires customer JWT
    const unauthCust = await runHandler(customerController.updateCustomerLocation, {
      businessId: 'BIZ1',
      body: { latitude: 12.978, longitude: 77.64 },
    });
    assert.equal(unauthCust.status, 401);

    const custToken = jwt.sign(
      { id: 501, name: 'Asha', phone: '9876543210', business_id: 'BIZ1', type: 'customer' },
      process.env.JWT_SECRET
    );

    // Reject mismatched customer_id ownership
    const wrongCust = await runHandler(customerController.updateCustomerLocation, {
      businessId: 'BIZ1',
      headers: { authorization: `Bearer ${custToken}` },
      body: { customer_id: 999, latitude: 12.978, longitude: 77.64 },
    });
    assert.equal(wrongCust.status, 403);

    // Save valid customer coordinates
    const saveCust = await runHandler(customerController.updateCustomerLocation, {
      businessId: 'BIZ1',
      headers: { authorization: `Bearer ${custToken}` },
      body: { latitude: 12.9783692, longitude: 77.6408356 },
    });
    assert.equal(saveCust.status, 200);
    assert.equal(saveCust.body.latitude, 12.9783692);
    assert.equal(saveCust.body.longitude, 77.6408356);
    assert.equal(saveCust.body.customer.address, 'Indiranagar');
  } finally {
    db.execute = origExecute;
  }
}

async function testDeliveryPartnerPortalAndDualOrderCoords() {
  console.log('4. Testing delivery partner URL auth, isolation, ordering & conditional coordinates...');
  const origExecute = db.execute;

  const partners = [
    { id: 7, business_id: 'BIZ1', location_id: 11, name: 'Rahul Verma', phone: '+91 9876543210', status: 'Active' },
    { id: 8, business_id: 'BIZ1', location_id: 12, name: 'Suresh', phone: '9123456780', status: 'Active' },
    { id: 9, business_id: 'BIZ1', location_id: 11, name: 'Inactive Rider', phone: '9000011111', status: 'Inactive' },
  ];

  const orders = [
    {
      id: 102,
      order_number: 'DEL-100002',
      business_id: 'BIZ1',
      location_id: 11,
      customer_id: 501,
      customer_name: 'Asha',
      customer_phone: '9876543210',
      customer_email: 'asha@example.com',
      customer_latitude: 12.9783692,
      customer_longitude: 77.6408356,
      restaurant_name: 'Main Branch',
      restaurant_address: 'MG Road',
      restaurant_latitude: 12.9715987,
      restaurant_longitude: 77.5945627,
      delivery_partner_id: 7,
      partner_name: 'Rahul Verma',
      partner_phone: '+91 9876543210',
      order_items: JSON.stringify([{ product_name: 'Dosa', quantity: 2, price: 100, total: 200 }]),
      subtotal: 200,
      delivery_fee: 20,
      tax_percentage: 5,
      tax_amount: 10,
      tax_breakdown: '[]',
      discount_amount: 0,
      round_off_amount: 0,
      grand_total: 230,
      delivery_address: 'Indiranagar 100ft Rd',
      notes: null,
      payment_method: 'Cash',
      payment_status: 'Pending',
      delivery_status: 'Accepted',
      is_scheduled: 0,
      assigned_at: '2026-12-16 10:00:00',
      created_at: '2026-12-16 09:50:00',
      updated_at: '2026-12-16 10:00:00',
    },
    {
      id: 103,
      order_number: 'DEL-100003',
      business_id: 'BIZ1',
      location_id: 11,
      customer_id: 502,
      customer_name: 'Vikram',
      customer_phone: '9988776655',
      customer_email: null,
      customer_latitude: null,
      customer_longitude: null,
      restaurant_name: 'Main Branch',
      restaurant_address: 'MG Road',
      restaurant_latitude: 12.9715987,
      restaurant_longitude: 77.5945627,
      delivery_partner_id: 7,
      partner_name: 'Rahul Verma',
      partner_phone: '+91 9876543210',
      order_items: JSON.stringify([{ product_name: 'Idli', quantity: 1, price: 60, total: 60 }]),
      subtotal: 60,
      delivery_fee: 20,
      tax_percentage: 5,
      tax_amount: 3,
      tax_breakdown: '[]',
      discount_amount: 0,
      round_off_amount: 0,
      grand_total: 83,
      delivery_address: 'Koramangala',
      notes: null,
      payment_method: 'Cash',
      payment_status: 'Pending',
      delivery_status: 'OutForDelivery',
      is_scheduled: 0,
      assigned_at: '2026-12-16 10:30:00',
      created_at: '2026-12-16 10:25:00',
      updated_at: '2026-12-16 10:30:00',
    },
  ];

  let lastPartnerOrdersSql = '';

  db.execute = async (sql, params = []) => {
    const s = String(sql).trim();
    if (s.includes('FROM businesses WHERE business_id = ?')) {
      return params[0] === 'BIZ1' ? [[{ business_id: 'BIZ1', company_name: 'Spice Garden', status: 'Active' }]] : [[]];
    }
    if (s.includes('SELECT id, business_id, name, status FROM locations WHERE id = ? AND business_id = ?')) {
      const [locId, biz] = params;
      if (biz === 'BIZ1' && (Number(locId) === 11 || Number(locId) === 12)) {
        return [[{ id: Number(locId), business_id: 'BIZ1', name: locId === 11 ? 'Main' : 'Branch 2', status: 'Active' }]];
      }
      return [[]];
    }
    if (s.includes('SELECT id FROM locations WHERE id = ? LIMIT 1')) {
      return Number(params[0]) === 99 ? [[{ id: 99 }]] : [[]];
    }
    if (s.includes('FROM delivery_partners WHERE business_id = ? AND location_id = ?')) {
      return [partners.filter((p) => p.business_id === params[0] && p.location_id === Number(params[1]))];
    }
    if (s.includes('FROM delivery_partners WHERE LOWER(TRIM(name)) = LOWER(?)')) {
      return [partners.filter((p) => p.name.toLowerCase() === String(params[0]).trim().toLowerCase())];
    }
    if (s.includes('FROM delivery_partners WHERE id = ? AND business_id = ? AND location_id = ?')) {
      const hit = partners.find(
        (p) => p.id === Number(params[0]) && p.business_id === params[1] && p.location_id === Number(params[2])
      );
      return [hit ? [hit] : []];
    }
    if (s.includes('WHERE d.delivery_partner_id = ?')) {
      lastPartnerOrdersSql = s;
      const [pid, biz, loc] = params;
      return [
        orders.filter(
          (o) => o.delivery_partner_id === Number(pid) && o.business_id === biz && o.location_id === Number(loc)
        ),
      ];
    }
    if (s.includes('WHERE d.id = ?') && s.includes('AND d.delivery_partner_id = ?')) {
      const [oid, pid, biz, loc] = params;
      const hit = orders.find(
        (o) => o.id === Number(oid) && o.delivery_partner_id === Number(pid) && o.business_id === biz && o.location_id === Number(loc)
      );
      return [hit ? [hit] : []];
    }
    if (s.includes('WHERE d.id = ? AND d.business_id = ?')) {
      const [oid, biz] = params;
      const hit = orders.find((o) => o.id === Number(oid) && o.business_id === biz);
      return [hit ? [hit] : []];
    }
    return [[]];
  };

  try {
    // Context validation rejects foreign/missing location
    const badCtx = await runHandler(deliveryController.getDeliveryPartnerContext, {
      businessId: 'BIZ1',
      query: { business_id: 'BIZ1', location_id: '99' },
    });
    assert.equal(badCtx.status, 403);

    const okCtx = await runHandler(deliveryController.getDeliveryPartnerContext, {
      businessId: 'BIZ1',
      query: { business_id: 'BIZ1', location_id: '11' },
    });
    assert.equal(okCtx.status, 200);
    assert.equal(okCtx.body.business_name, 'Spice Garden');
    assert.equal(okCtx.body.location_name, 'Main');

    // Cross-location partner login blocked with 403
    const crossLogin = await runHandler(deliveryController.loginDeliveryPartner, {
      businessId: 'BIZ1',
      body: { business_id: 'BIZ1', location_id: 11, name: 'Suresh', phone: '9123456780' },
    });
    assert.equal(crossLogin.status, 403);

    // Inactive partner blocked with 403
    const inactiveLogin = await runHandler(deliveryController.loginDeliveryPartner, {
      businessId: 'BIZ1',
      body: { business_id: 'BIZ1', location_id: 11, name: 'Inactive Rider', phone: '9000011111' },
    });
    assert.equal(inactiveLogin.status, 403);

    // Valid login works with normalized phone matching & returns minimal partner fields
    const okLogin = await runHandler(deliveryController.loginDeliveryPartner, {
      businessId: 'BIZ1',
      body: { business_id: 'BIZ1', location_id: 11, name: 'rahul verma', phone: '9876543210' },
    });
    assert.equal(okLogin.status, 200);
    assert(okLogin.body.token);
    assert.deepEqual(okLogin.body.partner, {
      id: 7,
      name: 'Rahul Verma',
      phone: '+91 9876543210',
      business_id: 'BIZ1',
      location_id: 11,
    });

    const partnerToken = okLogin.body.token;

    // URL tampering rejected by backend (token for loc 11 cannot access loc 12)
    const tamperedOrders = await runHandler(deliveryController.getDeliveryPartnerOrders, {
      businessId: 'BIZ1',
      query: { business_id: 'BIZ1', location_id: '12' },
      headers: { authorization: `Bearer ${partnerToken}` },
    });
    assert.equal(tamperedOrders.status, 403);

    // Valid partner orders request returns oldest->latest SQL order & conditional customer location flag
    const partnerOrders = await runHandler(deliveryController.getDeliveryPartnerOrders, {
      businessId: 'BIZ1',
      query: { business_id: 'BIZ1', location_id: '11' },
      headers: { authorization: `Bearer ${partnerToken}` },
    });
    assert.equal(partnerOrders.status, 200);
    assert(lastPartnerOrdersSql.includes('ORDER BY COALESCE(d.assigned_at, d.created_at) ASC, d.id ASC'));
    assert.equal(partnerOrders.body.orders.length, 2);
    assert.equal(partnerOrders.body.orders[0].has_customer_location, true);
    assert.equal(partnerOrders.body.orders[1].has_customer_location, false);
    assert.equal(partnerOrders.body.orders[1].customer_latitude, null);

    // POS order details returns both restaurant & customer coords (or null when unavailable)
    const posOrd102 = await runHandler(deliveryController.getDeliveryOrderById, {
      businessId: 'BIZ1',
      locationId: 11,
      params: { id: '102' },
      user: { id: 1, role: 'Admin', business_id: 'BIZ1' },
    });
    assert.equal(posOrd102.status, 200);
    assert.equal(posOrd102.body.order.restaurant_latitude, 12.9715987);
    assert.equal(posOrd102.body.order.customer_latitude, 12.9783692);

    const posOrd103 = await runHandler(deliveryController.getDeliveryOrderById, {
      businessId: 'BIZ1',
      locationId: 11,
      params: { id: '103' },
      user: { id: 1, role: 'Admin', business_id: 'BIZ1' },
    });
    assert.equal(posOrd103.status, 200);
    assert.equal(posOrd103.body.order.restaurant_latitude, 12.9715987);
    assert.equal(posOrd103.body.order.customer_latitude, null);
  } finally {
    db.execute = origExecute;
  }
}

async function testMapSearch() {
  console.log('5. Testing key-free map address search (Nominatim + Photon fallback)...');
  const nomResults = await mapSearch.searchMapAddresses('MG Road Bengaluru', {
    fetchImpl: async (url) => {
      assert(url.includes('nominatim.openstreetmap.org'));
      return {
        ok: true,
        async json() {
          return [
            { display_name: 'MG Road, Bengaluru, India', lat: '12.9756', lon: '77.6066' },
            { display_name: 'Invalid Zero', lat: '0', lon: '0' },
          ];
        },
      };
    },
  });
  assert.equal(nomResults.length, 1);
  assert.equal(nomResults[0].label, 'MG Road, Bengaluru, India');
  assert.equal(nomResults[0].latitude, 12.9756);

  // Fallback to Photon when Nominatim fails
  const phResults = await mapSearch.searchMapAddresses('Indiranagar', {
    fetchImpl: async (url) => {
      if (url.includes('nominatim.openstreetmap.org')) {
        return { ok: false };
      }
      assert(url.includes('photon.komoot.io'));
      return {
        ok: true,
        async json() {
          return {
            features: [
              {
                geometry: { coordinates: [77.6408, 12.9784] },
                properties: { name: 'Indiranagar', city: 'Bengaluru', country: 'India' },
              },
            ],
          };
        },
      };
    },
  });
  assert.equal(phResults.length, 1);
  assert.equal(phResults[0].latitude, 12.9784);
  assert.equal(phResults[0].longitude, 77.6408);
}

async function testCustomerRegisterAndLocationCrudRegressions() {
  console.log('6. Testing registerCustomer & location CRUD regressions (no ReferenceError)...');
  const origExecute = db.execute;
  const origGetConnection = db.getConnection;

  const locRecord = {
    id: 22,
    business_id: 'BIZ1',
    name: 'Branch Two',
    location_code: 'BR02',
    address: '2nd Cross, Indiranagar',
    city: 'Bengaluru',
    state: 'Karnataka',
    postal_code: '560038',
    country: 'India',
    latitude: null,
    longitude: null,
    timezone: 'Asia/Kolkata',
    is_default: 0,
    status: 'Active',
  };

  let insertedCustomer = null;

  const handleSql = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s.includes('FROM businesses WHERE business_id = ?')) {
      return [[{ business_id: 'BIZ1', company_name: 'Cafe', status: 'Active' }]];
    }
    if (s.includes('FROM customers WHERE phone = ?')) {
      return [[]];
    }
    if (s.startsWith('INSERT INTO customers ')) {
      insertedCustomer = {
        id: 777,
        name: params[0],
        phone: params[1],
        dob: params[3],
        email: params[4],
        address: params[5],
        status: params[6],
        business_id: params[7],
      };
      return [{ insertId: 777 }];
    }
    if (s.includes('FROM locations WHERE id = ? AND business_id = ?')) {
      return Number(params[0]) === 22 && params[1] === 'BIZ1' ? [[{ ...locRecord }]] : [[]];
    }
    if (s.includes('FROM locations WHERE id = ? LIMIT 1')) {
      return Number(params[0]) === 22 ? [[{ ...locRecord }]] : [[]];
    }
    if (s.includes('FROM locations WHERE business_id = ? AND')) {
      return [[]];
    }
    if (s.startsWith('SELECT COUNT(*) AS cnt FROM locations WHERE business_id = ?')) {
      return [[{ cnt: 2 }]];
    }
    if (s.includes('SELECT COUNT(*) AS cnt FROM')) {
      return [[{ cnt: 0 }]];
    }
    if (s.startsWith('UPDATE locations SET name = ?')) {
      locRecord.name = params[0];
      return [{ affectedRows: 1 }];
    }
    if (s.startsWith('UPDATE locations SET is_default = 0')) {
      return [{ affectedRows: 1 }];
    }
    if (s.startsWith('UPDATE locations SET is_default = 1')) {
      locRecord.is_default = 1;
      return [{ affectedRows: 1 }];
    }
    if (s.startsWith('UPDATE businesses SET default_location_id = ?')) {
      return [{ affectedRows: 1 }];
    }
    if (s.startsWith('DELETE FROM locations')) {
      return [{ affectedRows: 1 }];
    }
    return [[]];
  };

  db.execute = handleSql;
  db.getConnection = async () => ({
    execute: handleSql,
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  });

  try {
    // Regression 1: registerCustomer must work without latitude/longitude fields
    const reg = await runHandler(customerController.registerCustomer, {
      businessId: 'BIZ1',
      body: {
        name: 'Priya',
        phone: '9876500011',
        password: 'Password1!',
        address: 'Indiranagar, Bengaluru',
        business_id: 'BIZ1',
      },
    });
    assert.equal(reg.status, 201, `Expected 201 from registerCustomer, got ${reg.status}: ${JSON.stringify(reg.body)}`);
    assert.equal(reg.body.success, true);
    assert.equal(reg.body.customer.latitude, null);
    assert.equal(reg.body.customer.longitude, null);
    assert(insertedCustomer && insertedCustomer.id === 777);

    // Regression 2: locationController CRUD handlers must not throw ReferenceError: body is not defined
    const updLoc = await runHandler(locationController.updateLocation, {
      businessId: 'BIZ1',
      params: { id: '22' },
      user: { id: 1, role: 'Admin', business_id: 'BIZ1' },
      body: { name: 'Branch Two Updated' },
    });
    assert.equal(updLoc.status, 200, `Expected 200 from updateLocation, got ${updLoc.status}: ${JSON.stringify(updLoc.body)}`);

    const defLoc = await runHandler(locationController.setDefaultLocation, {
      businessId: 'BIZ1',
      params: { id: '22' },
      user: { id: 1, role: 'Admin', business_id: 'BIZ1' },
    });
    assert.equal(defLoc.status, 200, `Expected 200 from setDefaultLocation, got ${defLoc.status}: ${JSON.stringify(defLoc.body)}`);

    locRecord.is_default = 0;
    const delLoc = await runHandler(locationController.deleteLocation, {
      businessId: 'BIZ1',
      params: { id: '22' },
      user: { id: 1, role: 'Admin', business_id: 'BIZ1' },
    });
    assert.equal(delLoc.status, 200, `Expected 200 from deleteLocation, got ${delLoc.status}: ${JSON.stringify(delLoc.body)}`);
  } finally {
    db.execute = origExecute;
    db.getConnection = origGetConnection;
  }
}

(async () => {
  testGeoValidator();
  testNoSocketConstraint();
  await testBusinessAndCustomerCoordinates();
  await testDeliveryPartnerPortalAndDualOrderCoords();
  await testMapSearch();
  await testCustomerRegisterAndLocationCrudRegressions();
  console.log('ALL_LOCATION_MAPS_BACKEND_TESTS_PASSED');
})();
