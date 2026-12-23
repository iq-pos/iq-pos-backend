const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const { JWT_SECRET } = require('../middleware/superAdminMiddleware');
const { toDateString, isExpired } = require('../utils/license');
const { deactivateSalesCommissionConfig } = require('../services/commissionService');
const { deactivateProductBasedTaxSetting } = require('../utils/taxHelper');

const SECRET_REGISTRATION_KEY = '9025420000';

/**
 * POST /api/superadmin/register
 * Registers a new Super Admin account after validating the secret master key.
 */
async function registerSuperAdmin(req, res) {
  try {
    const { secret_key, username, password } = req.body;

    // 1. Strict secret key validation
    if (!secret_key || String(secret_key).trim() !== SECRET_REGISTRATION_KEY) {
      return res.status(403).json({
        success: false,
        message: 'Invalid secret registration key. Access denied.',
      });
    }

    // 2. Username validation
    const cleanUsername = String(username || '').trim();
    if (!cleanUsername || cleanUsername.length < 3) {
      return res.status(400).json({
        success: false,
        message: 'Username must be at least 3 characters long.',
      });
    }

    // 3. Password validation
    const cleanPassword = String(password || '');
    if (!cleanPassword || cleanPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 6 characters long.',
      });
    }

    // 4. Duplicate username check
    const [existing] = await db.query(
      'SELECT id FROM admins WHERE LOWER(username) = LOWER(?) LIMIT 1',
      [cleanUsername]
    );

    if (existing.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Username is already taken. Please choose a different username.',
      });
    }

    // 5. Password hashing with bcrypt
    const saltRounds = 10;
    const password_hash = await bcrypt.hash(cleanPassword, saltRounds);

    // 6. Insert into admins table
    const [result] = await db.execute(
      `INSERT INTO admins (username, password_hash, role, status)
       VALUES (?, ?, 'superadmin', 'active')`,
      [cleanUsername, password_hash]
    );

    return res.status(201).json({
      success: true,
      message: 'Super Admin registered successfully! You can now log in.',
      admin_id: result.insertId,
    });
  } catch (error) {
    console.error('Super Admin registration error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error during Super Admin registration.',
    });
  }
}

/**
 * POST /api/superadmin/login
 * Validates Super Admin credentials and issues a signed JWT token.
 */
async function loginSuperAdmin(req, res) {
  try {
    const { username, password } = req.body;

    const cleanUsername = String(username || '').trim();
    const cleanPassword = String(password || '');

    if (!cleanUsername || !cleanPassword) {
      return res.status(400).json({
        success: false,
        message: 'Username and password are required.',
      });
    }

    // 1. Fetch admin by username
    const [rows] = await db.query(
      `SELECT id, username, password_hash, role, status
       FROM admins
       WHERE LOWER(username) = LOWER(?)
       LIMIT 1`,
      [cleanUsername]
    );

    if (rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'Invalid username or password.',
      });
    }

    const admin = rows[0];

    // 2. Status verification
    if (admin.status !== 'active') {
      return res.status(403).json({
        success: false,
        message: 'This Super Admin account is deactivated. Access denied.',
      });
    }

    // 3. Password verification
    const isMatch = await bcrypt.compare(cleanPassword, admin.password_hash);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: 'Invalid username or password.',
      });
    }

    // 4. Generate JWT
    const token = jwt.sign(
      {
        id: admin.id,
        username: admin.username,
        role: admin.role || 'superadmin',
      },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    return res.status(200).json({
      success: true,
      message: 'Login successful.',
      token,
      admin: {
        id: admin.id,
        username: admin.username,
        role: admin.role,
      },
    });
  } catch (error) {
    console.error('Super Admin login error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error during login.',
    });
  }
}

/**
 * GET /api/superadmin/overview
 * Returns KPI aggregates across all businesses in the platform.
 */
async function getDashboardOverview(req, res) {
  try {
    let summaryRows;
    try {
      [summaryRows] = await db.query(`
        SELECT
          COUNT(*) AS total_businesses,
          COUNT(CASE WHEN LOWER(status) = 'active' THEN 1 END) AS active_businesses,
          COUNT(CASE WHEN LOWER(status) != 'active' OR status IS NULL THEN 1 END) AS inactive_businesses,
          COUNT(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) THEN 1 END) AS recent_businesses
        FROM businesses
      `);
    } catch (_) {
      [summaryRows] = await db.query(`
        SELECT
          COUNT(*) AS total_businesses,
          COUNT(*) AS active_businesses,
          0 AS inactive_businesses,
          COUNT(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) THEN 1 END) AS recent_businesses
        FROM users
        WHERE role = 'Admin' OR company_name IS NOT NULL
      `);
    }

    const summary = summaryRows[0] || {};

    const [terminalCount] = await db.query('SELECT COUNT(*) AS total_terminals FROM terminals');
    const [orderCount] = await db.query('SELECT COUNT(*) AS total_orders, COALESCE(SUM(grand_total), 0) AS total_revenue FROM orders');

    return res.status(200).json({
      success: true,
      overview: {
        total_businesses: parseInt(summary.total_businesses, 10) || 0,
        active_businesses: parseInt(summary.active_businesses, 10) || 0,
        inactive_businesses: parseInt(summary.inactive_businesses, 10) || 0,
        recent_businesses: parseInt(summary.recent_businesses, 10) || 0,
        total_terminals: parseInt(terminalCount[0]?.total_terminals, 10) || 0,
        total_orders: parseInt(orderCount[0]?.total_orders, 10) || 0,
        total_revenue: parseFloat(orderCount[0]?.total_revenue) || 0,
      },
    });
  } catch (error) {
    console.error('Super Admin getDashboardOverview error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to load dashboard overview metrics.',
    });
  }
}

const VALID_RENEWAL_STATUSES = ['None', 'Pending', 'Approved', 'Rejected'];

/**
 * Formats a location row + per-location operational counts into the
 * Super Admin location card payload (Location Info + License Config + 9 Modules).
 */
function formatSuperAdminLocation(row, defaultLocationId = null, counts = {}) {
  const locId = Number(row.id);
  const c = counts[locId] || {};
  return {
    id: locId,
    business_id: row.business_id,
    location_code: row.location_code || '',
    name: row.name || `Location #${locId}`,
    email: row.email || null,
    phone: row.phone || null,
    address: row.address || null,
    addr_line1: row.addr_line1 || null,
    addr_line2: row.addr_line2 || null,
    city: row.city || null,
    state: row.state || null,
    postal_code: row.postal_code || null,
    country: row.country || null,
    timezone: row.timezone || 'UTC',
    is_default: Boolean(row.is_default || (defaultLocationId && locId === Number(defaultLocationId))),
    status: row.status || 'Active',
    terminal_count: Number(c.terminal_count || 0),
    total_terminals: Number(c.terminal_count || 0),
    staff_count: Number(c.staff_count || 0),
    order_count: Number(c.order_count || 0),
    total_orders: Number(c.order_count || 0),
    expiration_date: toDateString(row.expiration_date),
    renewal_date: toDateString(row.renewal_date),
    renewal_status: row.renewal_status || 'None',
    module_dine_in: Boolean(row.module_dine_in),
    module_quick_sale: true,
    module_analytics_dashboard: Boolean(row.module_analytics_dashboard),
    module_printers: Boolean(row.module_printers),
    module_barcode: Boolean(row.module_barcode),
    module_email_configuration: Boolean(row.module_email_configuration),
    module_stock_management: Boolean(row.module_stock_management),
    module_smart_ordering: Boolean(row.module_smart_ordering),
    module_sales_commission: Boolean(row.module_sales_commission),
    module_product_tax: Boolean(row.module_product_tax),
    module_location_map: Boolean(row.module_location_map),
    module_online_mode:
      row.module_online_mode === undefined || row.module_online_mode === null
        ? true
        : (row.module_online_mode === true ||
           row.module_online_mode === 1 ||
           row.module_online_mode === '1' ||
           row.module_online_mode === 'true'),
    module_food_delivery:
      row.module_food_delivery === undefined || row.module_food_delivery === null
        ? true
        : (row.module_food_delivery === true ||
           row.module_food_delivery === 1 ||
           row.module_food_delivery === '1' ||
           row.module_food_delivery === 'true'),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Loads per-location terminal/staff/order counts for a single business (or all businesses).
 */
async function fetchPerLocationCounts(businessId = null) {
  const counts = {};
  const bump = (locId, key, val) => {
    const id = Number(locId);
    if (!id) return;
    if (!counts[id]) counts[id] = { terminal_count: 0, staff_count: 0, order_count: 0 };
    counts[id][key] = Number(val || 0);
  };
  const whereClause = businessId ? 'WHERE business_id = ? AND location_id IS NOT NULL' : 'WHERE location_id IS NOT NULL';
  const params = businessId ? [businessId] : [];

  try {
    const [tRows] = await db.query(
      `SELECT location_id, COUNT(*) AS cnt FROM terminals ${whereClause} GROUP BY location_id`,
      params
    );
    for (const r of tRows) bump(r.location_id, 'terminal_count', r.cnt);
  } catch (_) { }

  try {
    const [oRows] = await db.query(
      `SELECT location_id, COUNT(*) AS cnt FROM orders ${whereClause} GROUP BY location_id`,
      params
    );
    for (const r of oRows) bump(r.location_id, 'order_count', r.cnt);
  } catch (_) { }

  try {
    const staffWhere = businessId ? 'WHERE ul.business_id = ? AND u.role != \'Admin\'' : 'WHERE u.role != \'Admin\'';
    const [sRows] = await db.query(
      `SELECT ul.location_id, COUNT(DISTINCT ul.user_id) AS cnt
         FROM user_locations ul
         INNER JOIN users u ON u.id = ul.user_id
        ${staffWhere}
        GROUP BY ul.location_id`,
      params
    );
    for (const r of sRows) bump(r.location_id, 'staff_count', r.cnt);
  } catch (_) { }

  return counts;
}

/**
 * Looks up a business record by `businesses.id` or `businesses.business_id`
 * (with fallback to `users` only for profile identity if needed).
 */
async function resolveBusinessRecord(idParam) {
  const [bRows] = await db.execute(
    'SELECT id, business_id, company_name, owner_name, email, phone, status, default_location_id FROM businesses WHERE id = ? OR business_id = ? LIMIT 1',
    [idParam, idParam]
  );
  if (bRows.length > 0) return bRows[0];

  const [uRows] = await db.execute(
    'SELECT id, business_id, company_name, owner_name, email, phone FROM users WHERE id = ? OR business_id = ? ORDER BY (role = \'Admin\') DESC, id ASC LIMIT 1',
    [idParam, idParam]
  );
  if (uRows.length > 0 && uRows[0].business_id) {
    const [bByBiz] = await db.execute(
      'SELECT id, business_id, company_name, owner_name, email, phone, status, default_location_id FROM businesses WHERE business_id = ? LIMIT 1',
      [uRows[0].business_id]
    );
    if (bByBiz.length > 0) return bByBiz[0];
    return { ...uRows[0], default_location_id: null };
  }
  return null;
}

/**
 * Resolves the target location within `business.business_id` using `locationId`
 * from params/body/query (validating strict business ownership), or falling back
 * to the business's default location when omitted.
 */
async function resolveTargetLocation(req, business) {
  const rawLoc =
    req.params?.locationId ??
    req.body?.location_id ??
    req.body?.locationId ??
    req.query?.location_id ??
    req.query?.locationId;

  const hasExplicitLoc = rawLoc !== undefined && rawLoc !== null && String(rawLoc).trim() !== '';

  if (hasExplicitLoc) {
    const locId = parseInt(rawLoc, 10);
    if (!Number.isFinite(locId) || locId <= 0 || String(locId) !== String(rawLoc).trim()) {
      return { errorStatus: 400, errorMessage: 'Invalid location_id.' };
    }
    const [locRows] = await db.execute(
      `SELECT id, business_id, location_code, name, is_default, status,
              expiration_date, renewal_date, COALESCE(renewal_status, 'None') AS renewal_status,
              module_dine_in, module_quick_sale, module_analytics_dashboard,
              module_printers, module_barcode, module_email_configuration,
              module_stock_management, module_smart_ordering, module_sales_commission,
              module_product_tax, module_location_map, module_online_mode, module_food_delivery
         FROM locations
        WHERE id = ? AND business_id = ?
        LIMIT 1`,
      [locId, business.business_id]
    );
    if (locRows.length === 0) {
      return {
        errorStatus: 404,
        errorMessage: `Location #${locId} not found for this business.`,
      };
    }
    return { location: locRows[0] };
  }

  const defId = business.default_location_id ? Number(business.default_location_id) : 0;
  const [locRows] = await db.execute(
    `SELECT id, business_id, location_code, name, is_default, status,
            expiration_date, renewal_date, COALESCE(renewal_status, 'None') AS renewal_status,
            module_dine_in, module_quick_sale, module_analytics_dashboard,
            module_printers, module_barcode, module_email_configuration,
            module_stock_management, module_smart_ordering, module_sales_commission,
            module_product_tax, module_location_map, module_online_mode, module_food_delivery
       FROM locations
      WHERE business_id = ?
      ORDER BY (id = ?) DESC, is_default DESC, CASE WHEN status = 'Active' THEN 0 ELSE 1 END, id ASC
      LIMIT 1`,
    [business.business_id, defId]
  );
  if (locRows.length === 0) {
    return {
      errorStatus: 404,
      errorMessage: 'No location found for this business.',
    };
  }
  return { location: locRows[0] };
}

/**
 * GET /api/superadmin/businesses
 * Returns full dynamic list of registered businesses with contact, industry,
 * status, counts, and nested per-location license & module configurations.
 */
async function getBusinesses(req, res) {
  try {
    const businessesQuery = `
      SELECT
        b.id,
        b.business_id,
        COALESCE(NULLIF(b.company_name, ''), b.owner_name, b.business_id) AS business_name,
        COALESCE(NULLIF(b.industry, ''), 'Hospitality') AS business_type,
        COALESCE(NULLIF(b.owner_name, ''), MAX(u.username), 'Owner') AS owner_name,
        COALESCE(MAX(u.username), b.owner_name, '') AS username,
        b.email,
        b.phone,
        COALESCE(b.status, 'Active') AS status,
        b.default_location_id,
        b.created_at,
        COUNT(DISTINCT l.id) AS location_count,
        COUNT(DISTINCT t.id) AS total_terminals,
        COUNT(DISTINCT s.id) AS total_staff,
        COUNT(DISTINCT o.id) AS total_orders
      FROM businesses b
      LEFT JOIN users u ON u.business_id = b.business_id AND u.role = 'Admin'
      LEFT JOIN locations l ON l.business_id = b.business_id
      LEFT JOIN terminals t ON t.business_id = b.business_id
      LEFT JOIN users s ON s.business_id = b.business_id AND s.role != 'Admin'
      LEFT JOIN orders o ON o.business_id = b.business_id
      GROUP BY b.id
      ORDER BY b.created_at DESC
    `;

    const [businesses] = await db.query(businessesQuery);

    const [allLocations] = await db.query(
      `SELECT l.id, l.business_id, l.location_code, l.name, l.email, l.phone,
              l.address, l.addr_line1, l.addr_line2, l.city, l.state,
              l.postal_code, l.country, l.timezone, l.is_default, l.status,
              l.expiration_date, l.renewal_date, COALESCE(l.renewal_status, 'None') AS renewal_status,
              l.module_dine_in, l.module_quick_sale, l.module_analytics_dashboard,
              l.module_printers, l.module_barcode, l.module_email_configuration,
              l.module_stock_management, l.module_smart_ordering, l.module_sales_commission,
              l.module_product_tax, l.module_location_map, l.module_online_mode, l.module_food_delivery,
              l.created_at, l.updated_at, b.default_location_id
         FROM locations l
         LEFT JOIN businesses b ON b.business_id = l.business_id
        ORDER BY (l.id = b.default_location_id) DESC, l.is_default DESC, CASE WHEN l.status = 'Active' THEN 0 ELSE 1 END, l.id ASC`
    );

    const locCounts = await fetchPerLocationCounts();
    const locsByBiz = new Map();
    for (const row of allLocations) {
      const key = String(row.business_id || '').trim();
      if (!locsByBiz.has(key)) locsByBiz.set(key, []);
      locsByBiz.get(key).push(formatSuperAdminLocation(row, row.default_location_id, locCounts));
    }

    return res.status(200).json({
      success: true,
      count: businesses.length,
      businesses: businesses.map((b) => {
        const bizLocs = locsByBiz.get(String(b.business_id || '').trim()) || [];
        return {
          id: b.id,
          business_id: b.business_id,
          business_name: b.business_name,
          company_name: b.business_name,
          business_type: b.business_type,
          industry: b.business_type,
          owner_name: b.owner_name,
          username: b.username,
          email: b.email,
          phone: b.phone,
          status: b.status,
          default_location_id: b.default_location_id ? Number(b.default_location_id) : (bizLocs[0]?.id || null),
          location_count: bizLocs.length || parseInt(b.location_count, 10) || 0,
          created_at: b.created_at,
          total_terminals: parseInt(b.total_terminals, 10) || 0,
          terminal_count: parseInt(b.total_terminals, 10) || 0,
          total_staff: parseInt(b.total_staff, 10) || 0,
          total_orders: parseInt(b.total_orders, 10) || 0,
          order_count: parseInt(b.total_orders, 10) || 0,
          locations: bizLocs,
        };
      }),
    });
  } catch (error) {
    console.error('Super Admin getBusinesses error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch registered businesses from database.',
    });
  }
}

/**
 * GET /api/superadmin/businesses/:id
 * Returns single business profile details, counts, and every location
 * with its independent license & 9 POS module configurations.
 */
async function getBusinessById(req, res) {
  try {
    const { id } = req.params;
    const businessQuery = `
      SELECT
        b.id,
        b.business_id,
        COALESCE(NULLIF(b.company_name, ''), b.owner_name, b.business_id) AS business_name,
        COALESCE(NULLIF(b.industry, ''), 'Hospitality') AS business_type,
        COALESCE(NULLIF(b.owner_name, ''), MAX(u.username), 'Owner') AS owner_name,
        COALESCE(MAX(u.username), b.owner_name, '') AS username,
        b.email,
        b.phone,
        COALESCE(b.status, 'Active') AS status,
        b.default_location_id,
        b.created_at,
        COUNT(DISTINCT t.id) AS total_terminals,
        COUNT(DISTINCT s.id) AS total_staff,
        COUNT(DISTINCT o.id) AS total_orders
      FROM businesses b
      LEFT JOIN users u ON u.business_id = b.business_id AND u.role = 'Admin'
      LEFT JOIN terminals t ON t.business_id = b.business_id
      LEFT JOIN users s ON s.business_id = b.business_id AND s.role != 'Admin'
      LEFT JOIN orders o ON o.business_id = b.business_id
      WHERE b.id = ? OR b.business_id = ?
      GROUP BY b.id
      LIMIT 1
    `;

    let [rows] = await db.query(businessQuery, [id, id]);
    if (rows.length === 0) {
      const [uLookup] = await db.execute(
        'SELECT business_id FROM users WHERE id = ? LIMIT 1',
        [id]
      );
      if (uLookup.length > 0 && uLookup[0].business_id) {
        [rows] = await db.query(businessQuery, [uLookup[0].business_id, uLookup[0].business_id]);
      }
    }

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Business not found.',
      });
    }

    const b = rows[0];
    const [locRows] = await db.query(
      `SELECT l.id, l.business_id, l.location_code, l.name, l.email, l.phone,
              l.address, l.addr_line1, l.addr_line2, l.city, l.state,
              l.postal_code, l.country, l.timezone, l.is_default, l.status,
              l.expiration_date, l.renewal_date, COALESCE(l.renewal_status, 'None') AS renewal_status,
              l.module_dine_in, l.module_quick_sale, l.module_analytics_dashboard,
              l.module_printers, l.module_barcode, l.module_email_configuration,
              l.module_stock_management, l.module_smart_ordering, l.module_sales_commission,
              l.module_product_tax, l.module_location_map, l.module_online_mode, l.module_food_delivery,
              l.created_at, l.updated_at
         FROM locations l
        WHERE l.business_id = ?
        ORDER BY (l.id = ?) DESC, l.is_default DESC, CASE WHEN l.status = 'Active' THEN 0 ELSE 1 END, l.id ASC`,
      [b.business_id, b.default_location_id ? Number(b.default_location_id) : 0]
    );
    const locCounts = await fetchPerLocationCounts(b.business_id);
    const locations = locRows.map((l) => formatSuperAdminLocation(l, b.default_location_id, locCounts));

    return res.status(200).json({
      success: true,
      locations,
      business: {
        id: b.id,
        business_id: b.business_id,
        business_name: b.business_name,
        company_name: b.business_name,
        business_type: b.business_type,
        industry: b.business_type,
        owner_name: b.owner_name,
        username: b.username,
        email: b.email,
        phone: b.phone,
        status: b.status,
        default_location_id: b.default_location_id ? Number(b.default_location_id) : (locations[0]?.id || null),
        location_count: locations.length,
        created_at: b.created_at,
        total_terminals: parseInt(b.total_terminals, 10) || 0,
        terminal_count: parseInt(b.total_terminals, 10) || 0,
        total_staff: parseInt(b.total_staff, 10) || 0,
        total_orders: parseInt(b.total_orders, 10) || 0,
        order_count: parseInt(b.total_orders, 10) || 0,
        locations,
      },
    });
  } catch (error) {
    console.error('Super Admin getBusinessById error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch business details from database.',
    });
  }
}

/**
 * PATCH /api/superadmin/businesses/:id/status
 * Updates the active/inactive status of a business.
 */
async function updateBusinessStatus(req, res) {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!status || !['Active', 'Inactive'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Status must be "Active" or "Inactive".',
      });
    }

    const business = await resolveBusinessRecord(id);
    if (!business) {
      return res.status(404).json({
        success: false,
        message: 'Business not found.',
      });
    }

    await db.execute(
      'UPDATE businesses SET status = ? WHERE business_id = ?',
      [status, business.business_id]
    );

    return res.status(200).json({
      success: true,
      message: `Business status updated to ${status}.`,
    });
  } catch (error) {
    console.error('Super Admin updateBusinessStatus error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update business status.',
    });
  }
}

/**
 * PATCH /api/superadmin/businesses/:id/locations/:locationId/modules
 * (and legacy PATCH /api/superadmin/businesses/:id/modules targeting location_id / default location)
 * Updates the 9 POS module permission flags independently for one location.
 */
async function updateBusinessModules(req, res) {
  try {
    const { id } = req.params;
    const {
      module_dine_in,
      module_analytics_dashboard,
      module_printers,
      module_barcode,
      module_email_configuration,
      module_stock_management,
      module_smart_ordering,
      module_sales_commission,
      module_product_tax,
      module_location_map,
      module_online_mode,
      module_food_delivery,
    } = req.body || {};

    const toFlag = (v) => (v === true || v === 1 || v === '1' ? 1 : 0);

    // Quick Sale must ALWAYS remain enabled (1)
    const dineIn = toFlag(module_dine_in);
    const quickSale = 1;
    const analytics = toFlag(module_analytics_dashboard);
    const printers = toFlag(module_printers);
    const barcode = toFlag(module_barcode);
    const emailConfig = toFlag(module_email_configuration);
    const stock = toFlag(module_stock_management);
    const smartOrdering = toFlag(module_smart_ordering);
    const salesCommission = toFlag(module_sales_commission);
    const productTax = toFlag(module_product_tax);
    const locationMap = toFlag(module_location_map);
    const onlineMode = module_online_mode === undefined ? 1 : toFlag(module_online_mode);
    const foodDelivery = module_food_delivery === undefined ? 1 : toFlag(module_food_delivery);

    const business = await resolveBusinessRecord(id);
    if (!business) {
      return res.status(404).json({
        success: false,
        message: 'Business not found.',
      });
    }

    const locResult = await resolveTargetLocation(req, business);
    if (locResult.errorStatus) {
      return res.status(locResult.errorStatus).json({
        success: false,
        message: locResult.errorMessage,
      });
    }
    const targetLoc = locResult.location;

    await db.execute(
      `UPDATE locations
          SET module_dine_in = ?,
              module_quick_sale = ?,
              module_analytics_dashboard = ?,
              module_printers = ?,
              module_barcode = ?,
              module_email_configuration = ?,
              module_stock_management = ?,
              module_smart_ordering = ?,
              module_sales_commission = ?,
              module_product_tax = ?,
              module_location_map = ?,
              module_online_mode = ?,
              module_food_delivery = ?
        WHERE id = ? AND business_id = ?`,
      [
        dineIn,
        quickSale,
        analytics,
        printers,
        barcode,
        emailConfig,
        stock,
        smartOrdering,
        salesCommission,
        productTax,
        locationMap,
        onlineMode,
        foodDelivery,
        targetLoc.id,
        business.business_id,
      ]
    );

    // When Super Admin turns OFF the Sales Commission Module on this location,
    // deactivate Customer Admin sales_commission_configs for THIS location only.
    if (salesCommission === 0 && business.business_id) {
      await deactivateSalesCommissionConfig(db, business.business_id, targetLoc.id);
    }
    if (productTax === 0 && business.business_id) {
      await deactivateProductBasedTaxSetting(db, business.business_id, targetLoc.id);
    }

    return res.status(200).json({
      success: true,
      message: `Module configuration for "${targetLoc.name}" updated successfully.`,
      business_id: business.business_id,
      location_id: Number(targetLoc.id),
      location_name: targetLoc.name,
      modules: {
        module_dine_in: Boolean(dineIn),
        module_quick_sale: true,
        module_analytics_dashboard: Boolean(analytics),
        module_printers: Boolean(printers),
        module_barcode: Boolean(barcode),
        module_email_configuration: Boolean(emailConfig),
        module_stock_management: Boolean(stock),
        module_smart_ordering: Boolean(smartOrdering),
        module_sales_commission: Boolean(salesCommission),
        module_product_tax: Boolean(productTax),
        module_location_map: Boolean(locationMap),
        module_online_mode: Boolean(onlineMode),
        module_food_delivery: Boolean(foodDelivery),
      },
    });
  } catch (error) {
    console.error('Super Admin updateBusinessModules error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update location module configuration.',
    });
  }
}

/**
 * PATCH/PUT /api/superadmin/businesses/:id/locations/:locationId/renewal
 * (and legacy /businesses/:id/renewal targeting location_id / default location)
 * Updates expiration_date, renewal_date, and/or renewal_status independently for one location.
 */
async function updateBusinessRenewal(req, res) {
  try {
    const { id } = req.params;
    const { renewal_date, expiration_date, renewal_status } = req.body || {};

    const hasExp = expiration_date !== undefined;
    const hasRenewal = renewal_date !== undefined;
    const hasStatus = renewal_status !== undefined;

    if (!hasExp && !hasRenewal && !hasStatus) {
      return res.status(400).json({
        success: false,
        message: 'Expiration date, renewal date, or renewal status is required.',
      });
    }

    let formattedExp;
    if (hasExp) {
      if (expiration_date === null || String(expiration_date).trim() === '') {
        formattedExp = null;
      } else {
        formattedExp = toDateString(expiration_date);
        if (!formattedExp) {
          return res.status(400).json({
            success: false,
            message: 'Invalid expiration_date format. Expected YYYY-MM-DD.',
          });
        }
      }
    }

    let formattedRenewal;
    if (hasRenewal) {
      if (renewal_date === null || String(renewal_date).trim() === '') {
        formattedRenewal = null;
      } else {
        formattedRenewal = toDateString(renewal_date);
        if (!formattedRenewal) {
          return res.status(400).json({
            success: false,
            message: 'Invalid renewal_date format. Expected YYYY-MM-DD.',
          });
        }
      }
    }

    if (hasStatus && !VALID_RENEWAL_STATUSES.includes(renewal_status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid renewal_status. Must be one of: ${VALID_RENEWAL_STATUSES.join(', ')}.`,
      });
    }

    const business = await resolveBusinessRecord(id);
    if (!business) {
      return res.status(404).json({
        success: false,
        message: 'Business not found.',
      });
    }

    const locResult = await resolveTargetLocation(req, business);
    if (locResult.errorStatus) {
      return res.status(locResult.errorStatus).json({
        success: false,
        message: locResult.errorMessage,
      });
    }
    const targetLoc = locResult.location;

    const nextExp = hasExp ? formattedExp : toDateString(targetLoc.expiration_date);
    const nextRenewal = hasRenewal ? formattedRenewal : toDateString(targetLoc.renewal_date);

    let nextStatus;
    if (hasStatus) {
      nextStatus = renewal_status;
    } else if (hasExp && nextExp) {
      nextStatus = isExpired(nextExp) ? 'None' : 'Approved';
    } else if (hasRenewal && nextRenewal) {
      nextStatus = isExpired(nextRenewal) ? 'None' : 'Approved';
    } else {
      nextStatus = targetLoc.renewal_status || 'None';
    }

    await db.execute(
      `UPDATE locations
          SET renewal_date = ?, expiration_date = ?, renewal_status = ?
        WHERE id = ? AND business_id = ?`,
      [nextRenewal, nextExp, nextStatus, targetLoc.id, business.business_id]
    );

    return res.status(200).json({
      success: true,
      message: `License configuration for "${targetLoc.name}" updated successfully.`,
      business_id: business.business_id,
      location_id: Number(targetLoc.id),
      location_name: targetLoc.name,
      renewal_date: nextRenewal,
      expiration_date: nextExp,
      renewal_status: nextStatus,
    });
  } catch (error) {
    console.error('Super Admin updateBusinessRenewal error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update location license configuration.',
    });
  }
}

module.exports = {
  registerSuperAdmin,
  loginSuperAdmin,
  getDashboardOverview,
  getBusinesses,
  getBusinessById,
  updateBusinessStatus,
  updateBusinessModules,
  updateBusinessRenewal,
};
