const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const {
  getDefaultBusinessId,
  resolveBusinessIdFromReq,
  validateBusinessId,
} = require('../utils/businessValidator');
const {
  REGISTER_WITH_PASSWORD_KEY,
  getSettingValue,
  getBusinessCustomerSettings,
} = require('../utils/customerSettingsHelper');
const { attachOrderItemModifiersAndCombos } = require('../utils/modifierHelper');
const {
  resolveWriteLocationIds,
  getDefaultLocationForBusiness,
  buildLocationFilterSql,
  extractRawLocationId,
  isAllLocationsToken,
} = require('../utils/locationValidator');
const {
  extractValidLatLngPair,
  validateCoordinatePairInput,
} = require('../utils/geoValidator');

async function resolvePublicCustomerLocationId(req, businessId) {
  if (req?.locationScope === 'single' && req.locationId) return Number(req.locationId);
  const rawTableId = req?.body?.table_id || req?.query?.table_id || req?.query?.tableId || null;
  if (rawTableId && businessId && !isNaN(parseInt(rawTableId, 10))) {
    const [tRows] = await db.execute(
      'SELECT location_id FROM tables WHERE id = ? AND business_id = ? LIMIT 1',
      [parseInt(rawTableId, 10), businessId]
    );
    if (tRows.length > 0 && tRows[0].location_id) return Number(tRows[0].location_id);
  }
  if (businessId) {
    const def = await getDefaultLocationForBusiness(businessId, db);
    if (def) return Number(def.id);
  }
  return null;
}

const JWT_SECRET = process.env.JWT_SECRET || 'iq_pos_smart_ordering_jwt_secret_key_2026';

function normalizeOptionalEmail(raw) {
  if (raw === undefined) return { provided: false, value: undefined };
  if (raw === null || String(raw).trim() === '') return { provided: true, value: null };
  const trimmed = String(raw).trim().substring(0, 255);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return { provided: true, error: 'Please enter a valid email address.' };
  }
  return { provided: true, value: trimmed };
}

function normalizeOptionalDob(raw) {
  if (raw === undefined) return { provided: false, value: undefined };
  if (raw === null || String(raw).trim() === '') return { provided: true, value: null };
  const str = String(raw).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(str);
  if (!match) {
    return { provided: true, error: 'Date of birth must be in YYYY-MM-DD format.' };
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d ||
    y < 1900 ||
    dt > new Date()
  ) {
    return { provided: true, error: 'Please enter a valid date of birth.' };
  }
  return { provided: true, value: `${match[1]}-${match[2]}-${match[3]}` };
}

function normalizeOptionalAddress(raw) {
  if (raw === undefined) return { provided: false, value: undefined };
  if (raw === null || String(raw).trim() === '') return { provided: true, value: null };
  return { provided: true, value: String(raw).trim().substring(0, 1000) };
}

function formatCustomerProfile(row, fallbackBusinessId = null) {
  const coords = extractValidLatLngPair(row.latitude, row.longitude);
  const out = {
    ...row,
    dob: row.dob ? String(row.dob).slice(0, 10) : null,
    email: row.email || null,
    address: row.address || null,
    latitude: coords.latitude,
    longitude: coords.longitude,
    credits: parseFloat(row.credits || 0),
    points: parseInt(row.points || 0, 10),
  };
  if (fallbackBusinessId !== null && !out.business_id) {
    out.business_id = fallbackBusinessId;
  }
  return out;
}

/**
 * GET /api/customer/settings
 * Public endpoint returning customer authentication & customer feature configuration.
 */
async function getCustomerSettings(req, res) {
  try {
    const rawBiz = resolveBusinessIdFromReq(req);
    const pubLocId = rawBiz ? await resolvePublicCustomerLocationId(req, rawBiz) : null;
    const cfg = await getBusinessCustomerSettings(db, rawBiz || null, pubLocId);

    return res.status(200).json({
      success: true,
      business_id: rawBiz || null,
      location_id: pubLocId,
      register_with_password: cfg.register_with_password,
      phone_only: cfg.phone_only,
      smart_ordering_base_url: cfg.smart_ordering_base_url,
      enable_delivery_module: cfg.enable_delivery_module,
      customer_credits_enabled: cfg.customer_credits_enabled,
      customer_points_enabled: cfg.customer_points_enabled,
      guest_login_enabled: cfg.guest_login_enabled,
    });
  } catch (error) {
    console.error('getCustomerSettings error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch customer settings.',
    });
  }
}

/**
 * POST /api/customer/register
 * Register a new smart ordering customer.
 */
async function registerCustomer(req, res) {
  try {
    const { name, phone, password, dob, email, address } = req.body;

    if (!name || String(name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Name is required.',
      });
    }

    if (!phone || String(phone).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Phone number is required.',
      });
    }

    const trimmedName = String(name).trim();
    const trimmedPhone = String(phone).trim();

    // Dynamically resolve & validate business_id
    const rawBiz = resolveBusinessIdFromReq(req);
    if (!rawBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }
    const businessId = String(rawBiz).trim();
    const bizValidation = await validateBusinessId(businessId);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        message: bizValidation.message,
      });
    }

    const pubLocId = await resolvePublicCustomerLocationId(req, businessId);

    // Check setting for password requirement (Food Delivery channel always requires password)
    const reqChannel = String(req.body?.channel || req.query?.channel || '').trim().toLowerCase();
    const isDeliveryChannel =
      reqChannel === 'delivery' ||
      req.body?.require_password === true ||
      req.body?.require_password === 'true';
    const registerWithPasswordVal = await getSettingValue(db, REGISTER_WITH_PASSWORD_KEY, 'false', businessId, pubLocId);
    const isPasswordRequired = isDeliveryChannel || registerWithPasswordVal === 'true' || registerWithPasswordVal === '1';

    let passwordHash = null;
    if (isPasswordRequired) {
      if (!password || String(password).trim().length < 4) {
        return res.status(400).json({
          success: false,
          message: 'Password must be at least 4 characters long.',
        });
      }
      passwordHash = await bcrypt.hash(String(password).trim(), 10);
    } else if (password && String(password).trim().length >= 4) {
      // Optional password if provided even when not strictly required
      passwordHash = await bcrypt.hash(String(password).trim(), 10);
    }

    // Check if phone number is already registered under this business
    const [existing] = await db.execute(
      'SELECT id, name, phone, business_id, password_hash, dob, email, address, latitude, longitude, credits, points, status FROM customers WHERE phone = ? AND (business_id = ? OR business_id IS NULL) LIMIT 1',
      [trimmedPhone, businessId]
    );
    if (existing.length > 0) {
      const existingRow = existing[0];
      // Allow a passwordless customer (e.g. created on POS or QR) to set a password via Delivery Sign Up
      if (isDeliveryChannel && !existingRow.password_hash && passwordHash) {
        if (existingRow.status === 'Inactive') {
          return res.status(403).json({
            success: false,
            message: 'Your account has been deactivated. Please contact restaurant staff.',
          });
        }
        const dobNormUp = normalizeOptionalDob(dob);
        if (dobNormUp.error) {
          return res.status(400).json({ success: false, message: dobNormUp.error });
        }
        const emailNormUp = normalizeOptionalEmail(email);
        if (emailNormUp.error) {
          return res.status(400).json({ success: false, message: emailNormUp.error });
        }
        const addrNormUp = normalizeOptionalAddress(address);
        const nextDob = dobNormUp.value ?? existingRow.dob ?? null;
        const nextEmail = emailNormUp.value ?? existingRow.email ?? null;
        const nextAddress = addrNormUp.value ?? existingRow.address ?? null;
        const nextName = trimmedName || existingRow.name;
        const effectiveBiz = existingRow.business_id || businessId;

        await db.execute(
          'UPDATE customers SET name = ?, password_hash = ?, dob = ?, email = ?, address = ?, business_id = ? WHERE id = ?',
          [nextName, passwordHash, nextDob, nextEmail, nextAddress, effectiveBiz, existingRow.id]
        );

        const token = jwt.sign(
          { id: existingRow.id, name: nextName, phone: trimmedPhone, business_id: effectiveBiz, type: 'customer' },
          JWT_SECRET,
          { expiresIn: '30d' }
        );
        return res.status(200).json({
          success: true,
          message: 'Password set and account activated for delivery.',
          customer: formatCustomerProfile(
            {
              id: existingRow.id,
              business_id: effectiveBiz,
              name: nextName,
              phone: trimmedPhone,
              dob: nextDob,
              email: nextEmail,
              address: nextAddress,
              latitude: existingRow.latitude ?? null,
              longitude: existingRow.longitude ?? null,
              credits: existingRow.credits,
              points: existingRow.points,
              status: existingRow.status,
            },
            effectiveBiz
          ),
          token,
        });
      }
      return res.status(409).json({
        success: false,
        message: 'Phone number is already registered. Please log in.',
      });
    }

    const dobNorm = normalizeOptionalDob(dob);
    if (dobNorm.error) {
      return res.status(400).json({ success: false, message: dobNorm.error });
    }
    const emailNorm = normalizeOptionalEmail(email);
    if (emailNorm.error) {
      return res.status(400).json({ success: false, message: emailNorm.error });
    }
    const addrNorm = normalizeOptionalAddress(address);

    let coordUpdate = null;
    if (latitude !== undefined || longitude !== undefined) {
      const coordCheck = validateCoordinatePairInput(latitude, longitude);
      if (!coordCheck.valid) {
        return res.status(400).json({ success: false, message: coordCheck.message });
      }
      coordUpdate = coordCheck;
    }

    const [result] = await db.execute(
      'INSERT INTO customers (name, phone, password_hash, dob, email, address, credits, status, business_id) VALUES (?, ?, ?, ?, ?, ?, 0.00, ?, ?)',
      [trimmedName, trimmedPhone, passwordHash, dobNorm.value ?? null, emailNorm.value ?? null, addrNorm.value ?? null, 'Active', businessId]
    );

    const customerId = result.insertId;

    const token = jwt.sign(
      { id: customerId, name: trimmedName, phone: trimmedPhone, business_id: businessId, type: 'customer' },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    return res.status(201).json({
      success: true,
      message: 'Registration successful.',
      customer: {
        id: customerId,
        business_id: businessId,
        name: trimmedName,
        phone: trimmedPhone,
        dob: dobNorm.value ?? null,
        email: emailNorm.value ?? null,
        address: addrNorm.value ?? null,
        latitude: null,
        longitude: null,
        credits: 0.0,
        points: 0,
        status: 'Active',
      },
      token,
    });
  } catch (error) {
    console.error('registerCustomer error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to register customer.',
    });
  }
}

/**
 * POST /api/customer/login
 * Log in an existing smart ordering customer.
 */
async function loginCustomer(req, res) {
  try {
    const { phone, password, name } = req.body;

    if (!phone || String(phone).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Phone number is required.',
      });
    }

    const trimmedPhone = String(phone).trim();
    const rawBiz = resolveBusinessIdFromReq(req);
    if (!rawBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }
    const businessId = String(rawBiz).trim();
    const bizValidation = await validateBusinessId(businessId);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        message: bizValidation.message,
      });
    }

    const reqChannel = String(req.body?.channel || req.query?.channel || '').trim().toLowerCase();
    const isDeliveryChannel =
      reqChannel === 'delivery' ||
      req.body?.require_password === true ||
      req.body?.require_password === 'true';
    const pubLocId = await resolvePublicCustomerLocationId(req, businessId);
    const registerWithPasswordVal = await getSettingValue(db, REGISTER_WITH_PASSWORD_KEY, 'false', businessId, pubLocId);
    const isPasswordRequired = isDeliveryChannel || registerWithPasswordVal === 'true' || registerWithPasswordVal === '1';

    let selectSql = "SELECT id, name, phone, password_hash, DATE_FORMAT(dob, '%Y-%m-%d') AS dob, email, address, latitude, longitude, credits, points, status, business_id FROM customers WHERE phone = ?";
    const selectParams = [trimmedPhone];
    if (businessId) {
      selectSql += ' AND (business_id = ? OR business_id IS NULL)';
      selectParams.push(businessId);
    }
    selectSql += ' LIMIT 1';

    const [rows] = await db.execute(selectSql, selectParams);

    if (rows.length === 0) {
      // If password is not required and name is provided, auto-register
      if (!isPasswordRequired && name && String(name).trim() !== '') {
        const trimmedName = String(name).trim();
        const effectiveBiz = businessId || (await getDefaultBusinessId());
        const [result] = await db.execute(
          'INSERT INTO customers (name, phone, password_hash, credits, points, status, business_id) VALUES (?, ?, ?, 0.00, 0, ?, ?)',
          [trimmedName, trimmedPhone, null, 'Active', effectiveBiz]
        );
        const customerId = result.insertId;
        const token = jwt.sign(
          { id: customerId, name: trimmedName, phone: trimmedPhone, business_id: effectiveBiz, type: 'customer' },
          JWT_SECRET,
          { expiresIn: '30d' }
        );
        return res.status(200).json({
          success: true,
          message: 'Welcome to Smart Ordering!',
          customer: {
            id: customerId,
            business_id: effectiveBiz,
            name: trimmedName,
            phone: trimmedPhone,
            dob: null,
            email: null,
            address: null,
            latitude: null,
            longitude: null,
            credits: 0.0,
            points: 0,
            status: 'Active',
          },
          token,
        });
      }

      return res.status(404).json({
        success: false,
        not_registered: true,
        message: 'No account found with this phone number. Please register.',
      });
    }

    const customer = rows[0];

    if (customer.status === 'Inactive') {
      return res.status(403).json({
        success: false,
        message: 'Your account has been deactivated. Please contact restaurant staff.',
      });
    }

    if (isPasswordRequired) {
      if (!password || String(password).trim() === '') {
        return res.status(400).json({
          success: false,
          message: 'Password is required.',
        });
      }

      if (!customer.password_hash) {
        return res.status(401).json({
          success: false,
          message: 'No password set for this account. Please register with a password.',
        });
      }

      const match = await bcrypt.compare(String(password).trim(), customer.password_hash);
      if (!match) {
        return res.status(401).json({
          success: false,
          message: 'Invalid phone number or password.',
        });
      }
    }

    const effectiveBiz = customer.business_id || businessId || (await getDefaultBusinessId());
    const token = jwt.sign(
      { id: customer.id, name: customer.name, phone: customer.phone, business_id: effectiveBiz, type: 'customer' },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    return res.status(200).json({
      success: true,
      message: 'Login successful.',
      customer: formatCustomerProfile(
        {
          id: customer.id,
          business_id: effectiveBiz,
          name: customer.name,
          phone: customer.phone,
          dob: customer.dob,
          email: customer.email,
          address: customer.address,
          latitude: customer.latitude,
          longitude: customer.longitude,
          credits: customer.credits,
          points: customer.points,
          status: customer.status,
        },
        effectiveBiz
      ),
      token,
    });
  } catch (error) {
    console.error('loginCustomer error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to sign in.',
    });
  }
}

/**
 * GET /api/customer/me
 * Retrieve current customer profile from token.
 */
async function getCustomerMe(req, res) {
  try {
    const authHeader = req.headers.authorization || '';
    const [scheme, token] = authHeader.split(' ');

    if (scheme !== 'Bearer' || !token) {
      return res.status(401).json({
        success: false,
        message: 'Authentication token required.',
      });
    }

    const payload = jwt.verify(token, JWT_SECRET);
    if (!payload || !payload.id) {
      return res.status(401).json({
        success: false,
        message: 'Invalid token.',
      });
    }

    const [rows] = await db.execute(
      "SELECT id, business_id, name, phone, DATE_FORMAT(dob, '%Y-%m-%d') AS dob, email, address, latitude, longitude, credits, points, status, created_at FROM customers WHERE id = ? LIMIT 1",
      [payload.id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Customer not found.',
      });
    }

    return res.status(200).json({
      success: true,
      customer: formatCustomerProfile(rows[0]),
    });
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'Session expired or invalid.',
    });
  }
}

/**
 * GET /api/customers
 * Admin endpoint: List customers with pagination, search, and ordering.
 */
async function getAllCustomers(req, res) {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;
    const search = String(req.query.search || '').trim();
    const reqBiz = req.businessId || resolveBusinessIdFromReq(req);

    if (!reqBiz) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    // Customers remain shared across all business locations (scoped by business_id only)
    const conditions = ['c.business_id = ?'];
    const params = [String(reqBiz).trim()];

    if (search) {
      conditions.push('(c.name LIKE ? OR c.phone LIKE ? OR c.email LIKE ?)');
      const wildcard = `%${search}%`;
      params.push(wildcard, wildcard, wildcard);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const [countRows] = await db.execute(
      `SELECT COUNT(*) AS total FROM customers c ${whereClause}`,
      params
    );
    const total = countRows[0] ? countRows[0].total : 0;

    const [customers] = await db.execute(
      `SELECT c.id, c.business_id, c.name, c.phone,
              DATE_FORMAT(c.dob, '%Y-%m-%d') AS dob, c.email, c.address,
              c.latitude, c.longitude,
              c.credits, c.points, c.status,
              (c.password_hash IS NOT NULL AND c.password_hash != '') AS has_password,
              c.created_at, c.updated_at 
       FROM customers c 
       ${whereClause} 
       ORDER BY c.id DESC 
       LIMIT ${limit} OFFSET ${offset}`,
      params
    );

    return res.status(200).json({
      success: true,
      customers: customers.map((c) => formatCustomerProfile(c)),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (error) {
    console.error('getAllCustomers error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch customers.',
    });
  }
}

/**
 * DELETE /api/customers/:id
 * Admin endpoint: Delete a customer record.
 */
async function deleteCustomer(req, res) {
  try {
    const customerId = parseInt(req.params.id, 10);
    if (isNaN(customerId)) {
      return res.status(400).json({ success: false, message: 'Invalid customer ID.' });
    }

    const reqBiz = req.businessId || resolveBusinessIdFromReq(req);
    if (!reqBiz) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const [existing] = await db.execute('SELECT id FROM customers WHERE id = ? AND business_id = ?', [customerId, reqBiz]);
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    await db.execute('DELETE FROM customers WHERE id = ? AND business_id = ?', [customerId, reqBiz]);

    return res.status(200).json({
      success: true,
      message: 'Customer deleted successfully.',
    });
  } catch (error) {
    console.error('deleteCustomer error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete customer.',
    });
  }
}

/**
 * GET /api/customer/lookup?phone=... or /api/customer/by-phone/:phone
 * Fast lookup of customer by phone number using index.
 */
async function lookupCustomerByPhone(req, res) {
  try {
    const rawPhone = req.query.phone || req.params.phone || '';
    const phone = String(rawPhone).trim();
    if (!phone) {
      return res.status(400).json({ success: false, message: 'Phone number is required.' });
    }

    const reqBiz = req.businessId || resolveBusinessIdFromReq(req);
    if (!reqBiz) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    // Customers remain shared across all business locations (lookup by phone + business_id)
    const [rows] = await db.execute(
      `SELECT c.id, c.business_id, c.name, c.phone,
              DATE_FORMAT(c.dob, '%Y-%m-%d') AS dob, c.email, c.address,
              c.credits, c.points, c.status
         FROM customers c
        WHERE c.phone = ? AND c.business_id = ?
        LIMIT 1`,
      [phone, reqBiz]
    );

    if (rows.length > 0) {
      return res.status(200).json({
        success: true,
        found: true,
        customer: formatCustomerProfile(rows[0]),
      });
    }

    return res.status(200).json({
      success: true,
      found: false,
      message: 'No matching customer found.',
    });
  } catch (error) {
    console.error('lookupCustomerByPhone error:', error);
    return res.status(500).json({ success: false, message: 'Failed to lookup customer.' });
  }
}

/**
 * POST /api/customer/add
 * Quick add customer from POS
 */
async function addCustomer(req, res) {
  try {
    const body = req.body || {};
    const rawPhone = body.phone || req.query?.phone;
    const rawName = body.name || req.query?.name;

    if (!rawPhone || String(rawPhone).trim() === '') {
      return res.status(400).json({ success: false, message: 'Phone number is required.' });
    }
    const cleanPhone = String(rawPhone).trim();
    const cleanName = (rawName && String(rawName).trim()) ? String(rawName).trim() : 'Customer';

    const reqBiz = req.businessId || resolveBusinessIdFromReq(req);
    if (!reqBiz) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const statusVal = body.status === 'Inactive' ? 'Inactive' : 'Active';
    const dobNorm = normalizeOptionalDob(body.dob);
    if (dobNorm.error) {
      return res.status(400).json({ success: false, message: dobNorm.error });
    }
    const emailNorm = normalizeOptionalEmail(body.email);
    if (emailNorm.error) {
      return res.status(400).json({ success: false, message: emailNorm.error });
    }
    const addrNorm = normalizeOptionalAddress(body.address);

    const [existing] = await db.execute(
      "SELECT id, business_id, name, phone, DATE_FORMAT(dob, '%Y-%m-%d') AS dob, email, address, credits, points, status FROM customers WHERE phone = ? AND business_id = ? LIMIT 1",
      [cleanPhone, reqBiz]
    );
    if (existing.length > 0) {
      if (cleanName && cleanName !== 'Customer' && existing[0].name !== cleanName) {
        await db.execute('UPDATE customers SET name = ? WHERE id = ? AND business_id = ?', [cleanName, existing[0].id, reqBiz]);
        existing[0].name = cleanName;
      }
      return res.status(200).json({
        success: true,
        message: 'Customer found.',
        customer: formatCustomerProfile(existing[0]),
      });
    }

    const [result] = await db.execute(
      'INSERT INTO customers (name, phone, dob, email, address, credits, points, status, business_id) VALUES (?, ?, ?, ?, ?, 0.00, 0, ?, ?)',
      [cleanName, cleanPhone, dobNorm.value ?? null, emailNorm.value ?? null, addrNorm.value ?? null, statusVal, reqBiz]
    );

    return res.status(201).json({
      success: true,
      message: 'Customer added successfully.',
      customer: {
        id: result.insertId,
        business_id: reqBiz,
        name: cleanName,
        phone: cleanPhone,
        dob: dobNorm.value ?? null,
        email: emailNorm.value ?? null,
        address: addrNorm.value ?? null,
        latitude: null,
        longitude: null,
        credits: 0.0,
        points: 0,
        status: statusVal,
      },
    });
  } catch (error) {
    console.error('addCustomer error:', error);
    return res.status(500).json({ success: false, message: 'Failed to add customer.' });
  }
}

/**
 * POST /api/customer/credits/topup
 * Top up customer credits and record in customer_credit_transactions table.
 */
async function topupCustomerCredits(req, res) {
  let conn;
  try {
    const { customer_id, customerId, amount, topup_amount, payment_method } = req.body || {};

    const targetCustomerId = parseInt(customer_id || customerId, 10);
    if (isNaN(targetCustomerId) || targetCustomerId <= 0) {
      return res.status(400).json({ success: false, message: 'Valid customer ID is required.' });
    }

    const topupAmount = parseFloat(amount !== undefined ? amount : topup_amount);
    if (isNaN(topupAmount) || topupAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Top-up amount must be greater than 0.' });
    }

    const paymentMethod = String(payment_method || 'Cash').trim();
    if (!paymentMethod) {
      return res.status(400).json({ success: false, message: 'Payment method is required.' });
    }

    const reqBiz = req.businessId || resolveBusinessIdFromReq(req);
    if (!reqBiz) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const locCheck = await resolveWriteLocationIds(req, { multi: false });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
    }
    const targetLocationId = locCheck.locationIds[0];

    conn = await db.getConnection();
    await conn.beginTransaction();

    // 1. Verify customer exists and belongs to this business
    const [custRows] = await conn.execute(
      'SELECT id, business_id, name, phone, credits, points, status FROM customers WHERE id = ? AND business_id = ? FOR UPDATE',
      [targetCustomerId, reqBiz]
    );

    if (custRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    const customer = custRows[0];
    if (customer.status === 'Inactive') {
      await conn.rollback();
      return res.status(403).json({ success: false, message: 'Cannot top up credits for inactive customer.' });
    }

    const currentBalance = parseFloat(customer.credits || 0);
    const newBalance = parseFloat((currentBalance + topupAmount).toFixed(2));

    // 2. Insert into customer_credit_transactions with business_id & location_id
    const [txResult] = await conn.execute(
      `INSERT INTO customer_credit_transactions 
       (customer_id, business_id, location_id, amount, payment_method) 
       VALUES (?, ?, ?, ?, ?)`,
      [targetCustomerId, reqBiz, targetLocationId, topupAmount, paymentMethod]
    );

    // 3. Update customer's available credit balance
    await conn.execute(
      'UPDATE customers SET credits = ? WHERE id = ? AND business_id = ?',
      [newBalance, targetCustomerId, reqBiz]
    );

    await conn.commit();

    return res.status(201).json({
      success: true,
      message: 'Credit top-up successful.',
      transaction: {
        id: txResult.insertId,
        transaction_id: txResult.insertId,
        customer_id: targetCustomerId,
        business_id: reqBiz,
        location_id: targetLocationId,
        amount: topupAmount,
        topup_amount: topupAmount,
        payment_method: paymentMethod,
        created_at: new Date().toISOString(),
      },
      customer: {
        id: targetCustomerId,
        business_id: reqBiz,
        name: customer.name,
        phone: customer.phone,
        credits: newBalance,
        points: parseInt(customer.points || 0, 10),
      },
    });
  } catch (error) {
    if (conn) {
      try { await conn.rollback(); } catch (_) { }
    }
    console.error('topupCustomerCredits error:', error);
    return res.status(500).json({ success: false, message: 'Failed to process credit top-up.' });
  } finally {
    if (conn) conn.release();
  }
}

/**
 * GET /api/customer/credits/transactions/:customerId
 * Get credit top-up transactions for a customer.
 */
async function getCustomerCreditTransactions(req, res) {
  try {
    const rawId = req.params.customerId || req.params.customer_id || req.query.customer_id;
    const customerId = parseInt(rawId, 10);
    if (isNaN(customerId) || customerId <= 0) {
      return res.status(400).json({ success: false, message: 'Valid customer ID is required.' });
    }

    const reqBiz = req.businessId || resolveBusinessIdFromReq(req);
    if (!reqBiz) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const [custRows] = await db.execute(
      'SELECT id, business_id, name, phone, credits, points, status FROM customers WHERE id = ? AND business_id = ? LIMIT 1',
      [customerId, reqBiz]
    );

    if (custRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    const locFilter = buildLocationFilterSql('location_id', req);
    const [transactions] = await db.execute(
      `SELECT id, id AS transaction_id, customer_id, business_id, location_id, amount, amount AS topup_amount, 
              payment_method, created_at 
       FROM customer_credit_transactions 
       WHERE customer_id = ? AND business_id = ? AND ${locFilter.clause}
       ORDER BY created_at DESC, id DESC`,
      [customerId, reqBiz, ...locFilter.params]
    );

    return res.status(200).json({
      success: true,
      customer: {
        id: custRows[0].id,
        business_id: custRows[0].business_id,
        name: custRows[0].name,
        phone: custRows[0].phone,
        credits: parseFloat(custRows[0].credits || 0),
        points: parseInt(custRows[0].points || 0, 10),
      },
      transactions: transactions.map((t) => ({
        id: t.id,
        transaction_id: t.transaction_id,
        customer_id: t.customer_id,
        business_id: t.business_id,
        location_id: t.location_id != null ? Number(t.location_id) : null,
        amount: parseFloat(t.amount || 0),
        topup_amount: parseFloat(t.topup_amount || 0),
        payment_method: t.payment_method,
        created_at: t.created_at,
      })),
    });
  } catch (error) {
    console.error('getCustomerCreditTransactions error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch credit transactions.' });
  }
}

/**
 * GET /api/customers/credits/transactions
 * GET /api/customer/credits/transactions
 * Admin endpoint: List customer credit top-up transactions with server-side pagination and search.
 */
async function getAllCreditTransactions(req, res) {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;
    const search = String(req.query.search || '').trim();
    const reqBiz = req.businessId || resolveBusinessIdFromReq(req);

    if (!reqBiz) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const locFilter = buildLocationFilterSql('t.location_id', req);
    let whereConditions = ['t.business_id = ?', locFilter.clause];
    const params = [String(reqBiz).trim(), ...locFilter.params];

    if (search) {
      whereConditions.push('(c.name LIKE ? OR c.phone LIKE ? OR t.payment_method LIKE ?)');
      const wildcard = `%${search}%`;
      params.push(wildcard, wildcard, wildcard);
    }

    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;

    const [countRows] = await db.execute(
      `SELECT COUNT(*) AS total, COALESCE(SUM(t.amount), 0) AS total_amount
       FROM customer_credit_transactions t
       INNER JOIN customers c ON c.id = t.customer_id
       ${whereClause}`,
      params
    );
    const total = countRows[0] ? parseInt(countRows[0].total, 10) : 0;
    const totalAmount = countRows[0] ? parseFloat(countRows[0].total_amount) : 0.0;

    const [transactions] = await db.execute(
      `SELECT t.id,
              t.id AS transaction_id,
              t.customer_id,
              t.business_id,
              t.location_id,
              t.amount AS credit_amount,
              t.amount,
              t.payment_method,
              t.created_at,
              c.name AS customer_name,
              c.phone AS customer_phone,
              c.credits AS customer_available_credits,
              c.points AS customer_points
       FROM customer_credit_transactions t
       INNER JOIN customers c ON c.id = t.customer_id
       ${whereClause}
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT ${limit} OFFSET ${offset}`,
      params
    );

    return res.status(200).json({
      success: true,
      transactions: transactions.map((t) => ({
        id: t.id,
        transaction_id: t.id,
        customer_id: t.customer_id,
        business_id: t.business_id,
        location_id: t.location_id != null ? Number(t.location_id) : null,
        customer_name: t.customer_name,
        customer_phone: t.customer_phone,
        credit_amount: parseFloat(t.amount || 0),
        amount: parseFloat(t.amount || 0),
        payment_method: t.payment_method,
        created_at: t.created_at,
        customer_available_credits: parseFloat(t.customer_available_credits || 0),
      })),
      summary: {
        total_transactions: total,
        total_credit_amount: totalAmount,
      },
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (error) {
    console.error('getAllCreditTransactions error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch credit top-up transactions.' });
  }
}

module.exports = {
  getCustomerSettings,
  registerCustomer,
  loginCustomer,
  getCustomerMe,
  getAllCustomers,
  deleteCustomer,
  lookupCustomerByPhone,
  addCustomer,
  topupCustomerCredits,
  getCustomerCreditTransactions,
  getAllCreditTransactions,
};

/**
 * PUT /api/customer/profile
 * Update customer profile details (name, phone)
 */
async function updateCustomerProfile(req, res) {
  try {
    let customerId = null;
    const isStaffUser = Boolean(req.user && req.user.id && req.user.role);

    // If an Admin/Staff user is acting via portal/POS, resolve the target customer ID from params/body first
    if (isStaffUser) {
      if (req.params.id) {
        customerId = req.params.id;
      } else if (req.body && req.body.customer_id) {
        customerId = req.body.customer_id;
      }
    }

    // Otherwise check Customer Bearer Token
    if (!customerId) {
      const authHeader = req.headers.authorization || '';
      const [scheme, token] = authHeader.split(' ');
      if (scheme === 'Bearer' && token) {
        try {
          const payload = jwt.verify(token, JWT_SECRET);
          if (payload && payload.id && !payload.role) {
            customerId = payload.id;
          }
        } catch (err) {
          // token invalid or expired
        }
      }
    }

    if (!customerId) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required to update profile.',
      });
    }

    const { name, phone, status, dob, email, address, latitude, longitude } = req.body || {};

    const rawBiz = (req.businessId || resolveBusinessIdFromReq(req));
    let businessId = null;
    if (rawBiz) {
      const bizValidation = await validateBusinessId(rawBiz);
      if (!bizValidation.valid) {
        return res.status(400).json({
          success: false,
          message: bizValidation.message,
        });
      }
      businessId = String(bizValidation.businessId).trim();
    }

    let currentSql = "SELECT id, name, phone, DATE_FORMAT(dob, '%Y-%m-%d') AS dob, email, address, latitude, longitude FROM customers WHERE id = ?";
    const currentParams = [customerId];
    if (businessId) {
      currentSql += ' AND (business_id = ? OR business_id IS NULL)';
      currentParams.push(businessId);
    }
    currentSql += ' LIMIT 1';
    const [currentRows] = await db.execute(currentSql, currentParams);
    if (currentRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Customer not found.',
      });
    }

    const trimmedName = name === undefined ? currentRows[0].name : String(name || '').trim();
    const trimmedPhone = phone === undefined ? currentRows[0].phone : String(phone || '').trim();

    if (!trimmedName) {
      return res.status(400).json({
        success: false,
        message: 'Name is required.',
      });
    }

    if (!trimmedPhone) {
      return res.status(400).json({
        success: false,
        message: 'Phone number is required.',
      });
    }

    const dobNorm = normalizeOptionalDob(dob);
    if (dobNorm.error) {
      return res.status(400).json({ success: false, message: dobNorm.error });
    }
    const emailNorm = normalizeOptionalEmail(email);
    if (emailNorm.error) {
      return res.status(400).json({ success: false, message: emailNorm.error });
    }
    const addrNorm = normalizeOptionalAddress(address);

    let coordUpdate = null;
    if (latitude !== undefined || longitude !== undefined) {
      const coordCheck = validateCoordinatePairInput(latitude, longitude);
      if (!coordCheck.valid) {
        return res.status(400).json({ success: false, message: coordCheck.message });
      }
      coordUpdate = coordCheck;
    }

    // Check if phone number is already registered to another customer within this business
    let dupQuery = 'SELECT id FROM customers WHERE phone = ? AND id != ?';
    const dupParams = [trimmedPhone, customerId];
    if (businessId) {
      dupQuery += ' AND (business_id = ? OR business_id IS NULL)';
      dupParams.push(businessId);
    }
    dupQuery += ' LIMIT 1';

    const [existing] = await db.execute(dupQuery, dupParams);

    if (existing.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'This phone number is already registered to another customer.',
      });
    }

    // Update customer in database
    const setClauses = ['name = ?', 'phone = ?', 'updated_at = NOW()'];
    const updateParams = [trimmedName, trimmedPhone];
    if (dobNorm.provided) {
      setClauses.push('dob = ?');
      updateParams.push(dobNorm.value);
    }
    if (emailNorm.provided) {
      setClauses.push('email = ?');
      updateParams.push(emailNorm.value);
    }
    if (addrNorm.provided) {
      setClauses.push('address = ?');
      updateParams.push(addrNorm.value);
    }
    if (coordUpdate) {
      setClauses.push('latitude = ?', 'longitude = ?');
      updateParams.push(coordUpdate.latitude, coordUpdate.longitude);
    }
    if (isStaffUser && status !== undefined && (status === 'Active' || status === 'Inactive')) {
      setClauses.push('status = ?');
      updateParams.push(status);
    }
    let updateQuery = `UPDATE customers SET ${setClauses.join(', ')} WHERE id = ?`;
    updateParams.push(customerId);
    if (businessId) {
      updateQuery += ' AND (business_id = ? OR business_id IS NULL)';
      updateParams.push(businessId);
    }

    await db.execute(updateQuery, updateParams);

    // Fetch updated record
    let fetchQuery = "SELECT id, name, phone, DATE_FORMAT(dob, '%Y-%m-%d') AS dob, email, address, latitude, longitude, credits, points, status, business_id, created_at, updated_at FROM customers WHERE id = ?";
    const fetchParams = [customerId];
    if (businessId) {
      fetchQuery += ' AND (business_id = ? OR business_id IS NULL)';
      fetchParams.push(businessId);
    }
    fetchQuery += ' LIMIT 1';

    const [rows] = await db.execute(fetchQuery, fetchParams);

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Customer not found.',
      });
    }

    const updatedCustomer = formatCustomerProfile(rows[0], businessId);

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully.',
      customer: updatedCustomer,
    });
  } catch (error) {
    console.error('updateCustomerProfile error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update profile.',
    });
  }
}

/**
 * GET /api/customer/orders
 * Retrieve customer's order history with cursor-based infinite scrolling,
 * search by order number / ID, and strict multi-tenant business_id isolation.
 */
async function getCustomerOrders(req, res) {
  try {
    // 1. Resolve & validate dynamic business_id first
    const reqBiz = resolveBusinessIdFromReq(req);
    if (!reqBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const bizValidation = await validateBusinessId(reqBiz);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        message: bizValidation.message,
      });
    }
    const effectiveBiz = String(bizValidation.businessId).trim();

    // 2. Authenticate customer
    let customerId = req.customer?.id ? parseInt(req.customer.id, 10) : null;
    if (!customerId && req.headers.authorization) {
      try {
        const [scheme, token] = req.headers.authorization.split(' ');
        if (scheme === 'Bearer' && token) {
          const payload = jwt.verify(token, JWT_SECRET);
          if (payload && payload.id) {
            customerId = parseInt(payload.id, 10);
          }
        }
      } catch (_) { }
    }

    if (!customerId && req.query.customer_id) {
      const qCustId = parseInt(req.query.customer_id, 10);
      if (!isNaN(qCustId) && qCustId > 0) {
        customerId = qCustId;
      }
    }

    if (!customerId) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required. Please sign in to view your orders.',
      });
    }

    // Verify customer exists and is active
    const [custRows] = await db.execute(
      'SELECT id, name, phone, status, business_id FROM customers WHERE id = ? LIMIT 1',
      [customerId]
    );
    if (custRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Customer account not found.' });
    }
    if (custRows[0].status === 'Inactive') {
      return res.status(403).json({ success: false, message: 'Your account is deactivated.' });
    }

    // 3. Pagination limits (default 10)
    const limitNum = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const cursor = parseInt(req.query.cursor || req.query.last_id || req.query.before_id, 10);

    // 4. Construct SQL conditions utilizing composite index idx_orders_customer_biz_id
    const conditions = ['o.customer_id = ?'];
    /** @type {any[]} */
    const params = [customerId];

    if (effectiveBiz) {
      conditions.push('o.business_id = ?');
      params.push(String(effectiveBiz).trim());
    }

    const rawLoc = extractRawLocationId(req);
    if (isAllLocationsToken(rawLoc)) {
      return res.status(400).json({ success: false, message: 'Please select a specific business location.' });
    }
    if (rawLoc !== null || (req.locationScope === 'single' && req.locationId)) {
      const targetLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : parseInt(rawLoc, 10);
      if (Number.isFinite(targetLocId) && targetLocId > 0) {
        conditions.push('o.location_id = ?');
        params.push(targetLocId);
      }
    }

    // Direct Order Number / Order ID search filter
    const searchRaw = req.query.search || req.query.order_number || req.query.q || '';
    const searchTerm = String(searchRaw).trim();
    if (searchTerm) {
      if (/^\d+$/.test(searchTerm)) {
        conditions.push('(o.order_number LIKE ? OR o.id = ?)');
        params.push(`%${searchTerm}%`, parseInt(searchTerm, 10));
      } else {
        conditions.push('o.order_number LIKE ?');
        params.push(`%${searchTerm}%`);
      }
    }

    // Cursor for infinite scroll (fetching older orders)
    if (!isNaN(cursor) && cursor > 0) {
      conditions.push('o.id < ?');
      params.push(cursor);
    }

    const whereSql = conditions.join(' AND ');
    const fetchLimit = limitNum + 1;

    const sql = `
      SELECT o.id, o.order_number, o.business_id, o.location_id, o.order_type, o.order_status,
             o.payment_status, o.payment_method, o.table_id, o.table_name,
             o.subtotal, o.discount_amount, o.tax_percentage, o.tax_amount,
             o.grand_total, o.payable_amount, o.created_at
      FROM orders o
      WHERE ${whereSql}
      ORDER BY o.id DESC
      LIMIT ${fetchLimit}
    `;

    const [rows] = await db.execute(sql, params);

    const hasMore = rows.length > limitNum;
    const orders = hasMore ? rows.slice(0, limitNum) : rows;
    const nextCursor = (orders.length > 0 && hasMore) ? orders[orders.length - 1].id : null;

    // 5. Attach order items for each retrieved order
    if (orders.length > 0) {
      const orderIds = orders.map((o) => o.id);
      const placeholders = orderIds.map(() => '?').join(',');
      const [itemRows] = await db.execute(
        `SELECT id, order_id, product_id, product_name, quantity, price, total,
                product_type, base_price, modifiers_total, combo_items_json
         FROM order_items
         WHERE order_id IN (${placeholders})
         ORDER BY id ASC`,
        orderIds
      );

      const itemsMap = {};
      for (const item of itemRows) {
        if (!itemsMap[item.order_id]) itemsMap[item.order_id] = [];
        itemsMap[item.order_id].push({
          id: item.id,
          product_id: item.product_id,
          product_name: item.product_name,
          product_type: item.product_type || 'normal',
          base_price: item.base_price != null ? parseFloat(item.base_price) : parseFloat(item.price || 0),
          modifiers_total: parseFloat(item.modifiers_total || 0),
          combo_items_json: item.combo_items_json || null,
          quantity: parseInt(item.quantity, 10) || 1,
          price: parseFloat(item.price || 0),
          total: parseFloat(item.total || 0),
        });
      }

      for (const ord of orders) {
        ord.items = itemsMap[ord.id] || [];
        ord.total_items_count = ord.items.reduce((sum, it) => sum + it.quantity, 0);
        ord.subtotal = parseFloat(ord.subtotal || 0);
        ord.tax_amount = parseFloat(ord.tax_amount || 0);
        ord.discount_amount = parseFloat(ord.discount_amount || 0);
        ord.grand_total = parseFloat(ord.grand_total || ord.payable_amount || 0);
        ord.payable_amount = parseFloat(ord.payable_amount || ord.grand_total || 0);
      }

      await attachOrderItemModifiersAndCombos(db, orders);
    }

    return res.status(200).json({
      success: true,
      orders,
      count: orders.length,
      has_more: hasMore,
      next_cursor: nextCursor,
      business_id: effectiveBiz,
    });
  } catch (error) {
    console.error('getCustomerOrders error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve order history.',
    });
  }
}

async function resolveAuthenticatedCustomerForLocation(req, res) {
  const rawBiz = req.businessId || resolveBusinessIdFromReq(req);
  if (!rawBiz) {
    res.status(400).json({ success: false, message: 'Business ID is required.' });
    return null;
  }
  const bizValidation = await validateBusinessId(rawBiz);
  if (!bizValidation.valid) {
    res.status(400).json({ success: false, message: bizValidation.message });
    return null;
  }
  const businessId = String(bizValidation.businessId).trim();

  const authHeader = req.headers.authorization || '';
  const [scheme, token] = authHeader.split(' ');
  if (scheme !== 'Bearer' || !token) {
    res.status(401).json({ success: false, message: 'Customer authentication required.' });
    return null;
  }

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch (_) {
    res.status(401).json({ success: false, message: 'Session expired or invalid.' });
    return null;
  }

  if (!payload || !payload.id || payload.role || (payload.type && payload.type !== 'customer')) {
    res.status(401).json({ success: false, message: 'Customer authentication required.' });
    return null;
  }

  const tokenCustomerId = parseInt(payload.id, 10);
  if (!tokenCustomerId || isNaN(tokenCustomerId)) {
    res.status(401).json({ success: false, message: 'Invalid customer session.' });
    return null;
  }

  if (req.body?.customer_id !== undefined && parseInt(req.body.customer_id, 10) !== tokenCustomerId) {
    res.status(403).json({ success: false, message: 'You can only update your own delivery location.' });
    return null;
  }

  const [rows] = await db.execute(
    "SELECT id, business_id, name, phone, DATE_FORMAT(dob, '%Y-%m-%d') AS dob, email, address, latitude, longitude, credits, points, status, created_at, updated_at FROM customers WHERE id = ? LIMIT 1",
    [tokenCustomerId]
  );
  if (rows.length === 0) {
    res.status(404).json({ success: false, message: 'Customer account not found.' });
    return null;
  }

  const customer = rows[0];
  if (customer.business_id && String(customer.business_id).trim() !== businessId) {
    res.status(403).json({ success: false, message: 'Customer does not belong to this business.' });
    return null;
  }
  if (customer.status === 'Inactive') {
    res.status(403).json({ success: false, message: 'Your customer account is inactive.' });
    return null;
  }

  return { customer, businessId };
}

/**
 * GET /api/customer/location
 * Retrieve authenticated customer's saved latitude & longitude.
 */
async function getCustomerLocation(req, res) {
  try {
    const auth = await resolveAuthenticatedCustomerForLocation(req, res);
    if (!auth) return;
    const { customer, businessId } = auth;
    const coords = extractValidLatLngPair(customer.latitude, customer.longitude);
    return res.status(200).json({
      success: true,
      customer_id: Number(customer.id),
      business_id: businessId,
      latitude: coords.latitude,
      longitude: coords.longitude,
      address: customer.address || null,
    });
  } catch (error) {
    console.error('getCustomerLocation error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve customer location.' });
  }
}

/**
 * PUT /api/customer/location
 * Save or update authenticated customer's latitude & longitude on the existing `customers` record.
 */
async function updateCustomerLocation(req, res) {
  try {
    const auth = await resolveAuthenticatedCustomerForLocation(req, res);
    if (!auth) return;
    const { customer, businessId } = auth;

    const coordCheck = validateCoordinatePairInput(req.body?.latitude, req.body?.longitude);
    if (!coordCheck.valid) {
      return res.status(400).json({ success: false, message: coordCheck.message });
    }

    await db.execute(
      'UPDATE customers SET latitude = ?, longitude = ?, updated_at = NOW() WHERE id = ? AND (business_id = ? OR business_id IS NULL)',
      [coordCheck.latitude, coordCheck.longitude, customer.id, businessId]
    );

    const [rows] = await db.execute(
      "SELECT id, business_id, name, phone, DATE_FORMAT(dob, '%Y-%m-%d') AS dob, email, address, latitude, longitude, credits, points, status, created_at, updated_at FROM customers WHERE id = ? LIMIT 1",
      [customer.id]
    );
    const updatedCustomer = formatCustomerProfile(rows[0], businessId);

    return res.status(200).json({
      success: true,
      message: 'Delivery location saved successfully.',
      latitude: updatedCustomer.latitude,
      longitude: updatedCustomer.longitude,
      customer: updatedCustomer,
    });
  } catch (error) {
    console.error('updateCustomerLocation error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save customer location.' });
  }
}

module.exports.updateCustomerProfile = updateCustomerProfile;
module.exports.getCustomerOrders = getCustomerOrders;
module.exports.getCustomerLocation = getCustomerLocation;
module.exports.updateCustomerLocation = updateCustomerLocation;
