const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const registry = require('../services/customerRegistry');
const licenseService = require('../services/licenseService');
const { FirestoreError } = require('../services/firestoreService');
const { toDateString, daysRemaining } = require('../utils/license');
const { getAuthorizedLocationsForUser, getDefaultLocationForBusiness } = require('../utils/locationValidator');
require('dotenv').config();

/**
 * Authentication, and with it the licensing lifecycle.
 *
 * The rule the whole file is built around: **MySQL is asked first, and if it has
 * an answer Firestore is never consulted** — not even to explain a wrong
 * password. Firestore is reached in exactly three places, all of them
 * one-per-customer events: registering, collecting an approval on the very first
 * sign-in, and asking for a renewal (plus reading back the answer to that ask).
 */

// ─────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────

/** Unique 3-digit business_id (100–999) — the tenant key the rest of the POS uses. */
async function generateUniqueBusinessId() {
  while (true) {
    const candidate = String(Math.floor(100 + Math.random() * 900));

    const [rows] = await db.execute(
      'SELECT id FROM users WHERE business_id = ? LIMIT 1',
      [candidate]
    );

    if (rows.length === 0) return candidate;
  }
}

/** Resolve user's default location & authorized location list for auth responses. */
async function resolveUserLocationContext(user) {
  try {
    const allowed = await getAuthorizedLocationsForUser(user.business_id, user, db, {
      includeInactive: user.role !== 'Staff',
    });
    const activeAllowed = allowed.filter((l) => l.status === 'Active');
    const def = activeAllowed.find((l) => l.is_default) || activeAllowed[0] || (await getDefaultLocationForBusiness(user.business_id, db));
    const defaultId = def ? Number(def.id) : null;
    let effectiveStatus = 'Active';
    let salesCommissionPct = null;
    try {
      const [ulRows] = await db.execute(
        'SELECT location_id, status, sales_commission_percentage FROM user_locations WHERE user_id = ?',
        [user.id]
      );
      if (ulRows.length > 0) {
        if (user.role === 'Staff' && ulRows.every((r) => String(r.status || 'Active') === 'Inactive')) {
          effectiveStatus = 'Inactive';
        }
        const match = (defaultId && ulRows.find((r) => Number(r.location_id) === defaultId)) || ulRows[0];
        if (match && match.sales_commission_percentage !== null && match.sales_commission_percentage !== undefined) {
          salesCommissionPct = Number(match.sales_commission_percentage);
        }
      }
    } catch (_) {}
    return {
      location_id: defaultId,
      effective_status: effectiveStatus,
      sales_commission_percentage: salesCommissionPct,
      allowed_locations: allowed.map((l) => ({
        id: Number(l.id),
        name: l.name,
        location_code: l.location_code,
        is_default: Boolean(l.is_default),
        status: l.status,
        expiration_date: toDateString(l.expiration_date),
        renewal_date: toDateString(l.renewal_date),
        renewal_status: l.renewal_status || 'None',
      })),
    };
  } catch (_) {
    return {
      location_id: null,
      effective_status: 'Active',
      sales_commission_percentage: null,
      allowed_locations: [],
    };
  }
}

/** The shape of `user` every successful auth response returns. */
function publicUser(user, expirationDate, companyNameOverride, locationContext = {}) {
  return {
    id: user.id,
    business_id: user.business_id,
    location_id: locationContext.location_id ?? null,
    allowed_locations: Array.isArray(locationContext.allowed_locations) ? locationContext.allowed_locations : [],
    customer_id: user.customer_id || null,
    company_name: companyNameOverride || user.company_name,
    owner_name: user.owner_name || null,
    username: user.username,
    email: user.email,
    phone: user.phone,
    industry: user.industry,
    role: user.role,
    status: locationContext.effective_status || user.status || 'Active',
    sales_commission_percentage:
      locationContext.sales_commission_percentage !== undefined && locationContext.sales_commission_percentage !== null
        ? Number(locationContext.sales_commission_percentage)
        : null,
    created_at: user.created_at,
    expiration_date: toDateString(expirationDate),
    license_days_remaining: daysRemaining(expirationDate),
  };
}

function passwordFingerprint(passwordHash) {
  return crypto
    .createHmac('sha256', process.env.JWT_SECRET || 'secret')
    .update(String(passwordHash || ''))
    .digest('hex')
    .slice(0, 24);
}

function signSession(user, locationId = null) {
  return jwt.sign(
    {
      id: user.id,
      business_id: user.business_id,
      location_id: locationId ?? null,
      username: user.username,
      role: user.role,
      pwd_fp: passwordFingerprint(user.password),
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN }
  );
}

/**
 * A short-lived token that authorises exactly one thing: filing a renewal
 * request for this business.
 *
 * The customer cannot be given a session — their license has expired — but the
 * renewal endpoint still must not accept a bare customer id from anyone who can
 * guess one, so the expired login hands back this instead.
 */
function signRenewalToken(user, locationId = null) {
  return jwt.sign(
    {
      id: user.id,
      business_id: user.business_id,
      location_id: locationId ?? null,
      customer_id: user.customer_id,
      purpose: 'license_renewal',
    },
    process.env.JWT_SECRET,
    { expiresIn: '30m' }
  );
}

/** Turns a Firestore outage into a message a cashier can act on. */
function firestoreFailure(res, error, action) {
  console.error(`Firestore error during ${action}:`, error.message);
  return res.status(503).json({
    success: false,
    code: 'REGISTRY_UNAVAILABLE',
    message:
      'The licensing service is unreachable right now. Please check your ' +
      'internet connection and try again.',
  });
}

// ─────────────────────────────────────────
// Phase 1 — POST /api/auth/register
// ─────────────────────────────────────────
/**
 * Registration writes to Firestore only.
 *
 * Nothing is inserted into MySQL here: the account does not exist until an
 * admin approves it, and a half-real user row would let someone sign in to an
 * unapproved business.
 */
async function register(req, res) {
  try {
    const {
      company_name,
      owner_name,
      username,
      email,
      phone,
      password,
      confirm_password,
      industry,
    } = req.body;

    if (password !== confirm_password) {
      return res.status(400).json({
        success: false,
        message: 'Passwords do not match.',
      });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const normalizedUsername = username.trim();
    const normalizedPhone = phone.trim();

    // 1. Uniqueness against live accounts.
    const [taken] = await db.execute(
      `SELECT email, username, phone
         FROM users
        WHERE email = ? OR username = ? OR phone = ?`,
      [normalizedEmail, normalizedUsername, normalizedPhone]
    );

    for (const row of taken) {
      if (row.email === normalizedEmail) {
        return res.status(409).json({
          success: false,
          message: 'Email address is already registered.',
        });
      }
      if (row.username === normalizedUsername) {
        return res.status(409).json({
          success: false,
          message: 'Username is already taken.',
        });
      }
      if (row.phone === normalizedPhone) {
        return res.status(409).json({
          success: false,
          message: 'Phone number is already registered.',
        });
      }
    }

    // 2. Uniqueness against registrations still waiting on an admin. These have
    //    no MySQL row yet, so the check above cannot see them.
    let conflict;
    try {
      conflict = await registry.findConflict({
        email: normalizedEmail,
        username: normalizedUsername,
        phone: normalizedPhone,
      });
    } catch (error) {
      return firestoreFailure(res, error, 'registration');
    }

    if (conflict) {
      const label = {
        email: 'Email address',
        username: 'Username',
        phone: 'Phone number',
      }[conflict.field];

      const waiting = conflict.record.status === registry.STATUS.pending;
      return res.status(409).json({
        success: false,
        code: waiting ? 'REGISTRATION_PENDING' : 'ALREADY_REGISTERED',
        customer_id: waiting ? conflict.record.customerId : undefined,
        message: waiting
          ? `${label} already has a registration awaiting admin approval ` +
          `(Customer ID: ${conflict.record.customerId}).`
          : `${label} is already registered.`,
      });
    }

    // 3. Mint the id that will follow this customer for the life of the account.
    const hashedPassword = await bcrypt.hash(password, 10);

    let customerId;
    let record;
    try {
      customerId = await registry.generateCustomerId();
      record = await registry.createRegistration({
        customerId,
        businessName: company_name.trim(),
        ownerName: (owner_name || '').trim(),
        username: normalizedUsername,
        email: normalizedEmail,
        phone: normalizedPhone,
        industry: (industry || '').trim(),
        passwordHash: hashedPassword,
      });
    } catch (error) {
      return firestoreFailure(res, error, 'registration');
    }

    return res.status(201).json({
      success: true,
      code: 'REGISTRATION_PENDING',
      message:
        'Registration submitted. Your account is waiting for admin approval.',
      customer_id: record.customerId,
      registration: {
        customer_id: record.customerId,
        business_name: record.businessName,
        owner_name: record.ownerName,
        username: record.username,
        email: record.email,
        phone: record.phone,
        status: record.status,
      },
    });
  } catch (error) {
    console.error('Register error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error. Please try again.',
    });
  }
}

// ─────────────────────────────────────────
// Phase 3 — first login off an approved registration
// ─────────────────────────────────────────
/**
 * Creates the MySQL account an approved registration earned.
 *
 * This is the only moment the customer crosses from Firestore into MySQL. The
 * password hash comes from the registration document, so the customer signs in
 * with the password they chose weeks earlier rather than one invented here.
 */
async function provisionFromRegistration(record) {
  const businessId = await generateUniqueBusinessId();
  const expiration = toDateString(record.expirationDate);

  const [result] = await db.execute(
    `INSERT INTO users
       (business_id, customer_id, company_name, owner_name, username, email,
        phone, password, industry, role)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Admin')`,
    [
      businessId,
      record.customerId,
      record.businessName || '',
      record.ownerName || null,
      record.username,
      (record.email || '').toLowerCase(),
      record.phone || null,
      record.passwordHash,
      record.industry || null,
    ]
  );

  // Provision into dedicated businesses table & default location (which holds license & module permissions)
  try {
    await db.execute(
      `INSERT INTO businesses
         (business_id, customer_id, company_name, owner_name, email, phone, industry, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Active')
       ON DUPLICATE KEY UPDATE
         company_name = VALUES(company_name),
         owner_name = VALUES(owner_name),
         status = VALUES(status)`,
      [
        businessId,
        record.customerId,
        record.businessName || '',
        record.ownerName || null,
        (record.email || '').toLowerCase(),
        record.phone || null,
        record.industry || null,
      ]
    );

    let defaultLocId = 0;
    try {
      const [existingLoc] = await db.execute(
        'SELECT id, expiration_date FROM locations WHERE business_id = ? ORDER BY is_default DESC, id ASC LIMIT 1',
        [businessId]
      );
      if (existingLoc.length > 0) {
        defaultLocId = existingLoc[0].id;
        if (!existingLoc[0].expiration_date && expiration) {
          await db.execute(
            "UPDATE locations SET expiration_date = ?, renewal_status = 'None' WHERE id = ?",
            [expiration, defaultLocId]
          );
        }
      } else {
        const [locRes] = await db.execute(
          `INSERT INTO locations
             (business_id, location_code, name, email, phone, is_default, status,
              expiration_date, renewal_date, renewal_status,
              module_dine_in, module_quick_sale, module_analytics_dashboard,
              module_printers, module_barcode, module_email_configuration,
              module_stock_management, module_smart_ordering, module_sales_commission, module_product_tax, module_location_map, module_online_mode, module_food_delivery)
           VALUES (?, 'MAIN', 'Main Location', ?, ?, 1, 'Active', ?, NULL, 'None', 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1)`,
          [businessId, (record.email || '').toLowerCase() || null, record.phone || null, expiration]
        );
        defaultLocId = locRes.insertId;
      }
      if (defaultLocId > 0) {
        await db.execute('UPDATE businesses SET default_location_id = ? WHERE business_id = ?', [
          defaultLocId,
          businessId,
        ]);
        await db.execute(
          'INSERT IGNORE INTO user_locations (business_id, user_id, location_id) VALUES (?, ?, ?)',
          [businessId, result.insertId, defaultLocId]
        );
      }
    } catch (locErr) {
      console.warn('Provision default location warning:', locErr.message);
    }

    await db.execute(
      `INSERT IGNORE INTO pos_modules (business_id, location_id, module_quick_sale) VALUES (?, ?, 1)`,
      [businessId, defaultLocId]
    );

    // Default QR Order Type to Dynamic QR (0) for the new business default location
    await db.execute(
      `INSERT IGNORE INTO settings (business_id, location_id, setting_key, setting_value, order_type)
       VALUES (?, ?, 'qr_order_type', '0', 0)`,
      [businessId, defaultLocId]
    );
    if (defaultLocId > 0) {
      const { seedDefaultSettingsForLocation } = require('../config/ensureSchema');
      await seedDefaultSettingsForLocation(businessId, defaultLocId, db);
    }
  } catch (bizErr) {
    console.warn('Provision into businesses table warning:', bizErr.message);
  }

  // Bookkeeping for the admin console; a failure must not undo a real account.
  try {
    await registry.markProvisioned(record.customerId, businessId);
  } catch (error) {
    console.error('Could not flag registration as provisioned:', error.message);
  }

  const [rows] = await db.execute('SELECT * FROM users WHERE id = ?', [
    result.insertId,
  ]);

  return rows[0];
}

/** The 403 an expired license produces, shaped for the POS's popup. */
function expiredResponse(res, user, license) {
  // Only the Admin may ask for a renewal, so only the Admin is handed the token
  // that lets them. Staff see the same wall with no button.
  const isAdmin = user.role === 'Admin';
  const locId = license.locationId || license.holder?.location_id || null;

  return res.status(403).json({
    success: false,
    code: 'LICENSE_EXPIRED',
    message:
      'License Expired. Please send a renewal request to continue using the POS Admin Panel.',
    can_renew: isAdmin,
    renewal_status: license.renewalStatus,
    customer_id: license.customerId || user.customer_id || null,
    location_id: locId,
    location_name: license.holder?.location_name || null,
    expiration_date: license.expirationDate,
    business_name: (license.holder && license.holder.company_name) || null,
    role: user.role,
    renewal_token: isAdmin
      ? signRenewalToken({ ...user, customer_id: license.customerId }, locId)
      : undefined,
  });
}

/**
 * Finishes a login for an account that already exists in MySQL.
 */
async function loginExistingUser(res, user, password, requestedLocationId = null) {
  const passwordMatch = await bcrypt.compare(password, user.password);
  if (!passwordMatch) {
    return res.status(401).json({
      success: false,
      message: 'Invalid email/username or password.',
    });
  }

  // Deactivated staff accounts keep their credentials but lose access when all assigned locations are inactive.
  const locCtx = await resolveUserLocationContext(user);
  if (locCtx.effective_status === 'Inactive') {
    return res.status(403).json({
      success: false,
      message: 'This account is deactivated. Please contact your administrator.',
    });
  }

  const parsedRequestedLoc = requestedLocationId ? parseInt(requestedLocationId, 10) : null;
  if (
    parsedRequestedLoc &&
    Number.isFinite(parsedRequestedLoc) &&
    locCtx.allowed_locations.some((l) => Number(l.id) === parsedRequestedLoc)
  ) {
    locCtx.location_id = parsedRequestedLoc;
  }

  // Evaluate license for the active / default location of this login.
  const license = await licenseService.evaluate(user.business_id, locCtx.location_id);
  if (!license.valid) return expiredResponse(res, user, license);

  // Check tenant status from businesses table
  let businessCompanyName = user.company_name;
  try {
    const [bizRows] = await db.execute(
      'SELECT status, company_name FROM businesses WHERE business_id = ? LIMIT 1',
      [user.business_id]
    );
    if (bizRows && bizRows.length > 0) {
      if (bizRows[0].status === 'Inactive') {
        return res.status(403).json({
          success: false,
          message: 'This business account is inactive. Please contact support.',
        });
      }
      if (bizRows[0].company_name) {
        businessCompanyName = bizRows[0].company_name;
      }
    }
  } catch (_) {}

  if (user.role === 'Staff' && locCtx.allowed_locations.length === 0) {
    const [ulCount] = await db.execute(
      'SELECT COUNT(*) AS cnt FROM user_locations WHERE user_id = ?',
      [user.id]
    );
    if (ulCount[0] && Number(ulCount[0].cnt) > 0) {
      return res.status(403).json({
        success: false,
        message: 'This account is inactive or unassigned at active locations. Please contact your administrator.',
      });
    }
  }

  return res.status(200).json({
    success: true,
    message: 'Login successful.',
    token: signSession(user, locCtx.location_id),
    user: publicUser(user, license.expirationDate, businessCompanyName, locCtx),
  });
}

// ─────────────────────────────────────────
// POST /api/auth/login
// ─────────────────────────────────────────
async function login(req, res) {
  try {
    const { email_or_username, password } = req.body;
    const requestedLocationId =
      req.body?.location_id ?? req.body?.locationId ?? req.headers?.['x-location-id'] ?? null;
    const identifier = email_or_username.trim();

    // ── Rule 1: MySQL first, always ──
    const [rows] = await db.execute(
      'SELECT * FROM users WHERE email = ? OR username = ? OR customer_id = ?',
      [identifier.toLowerCase(), identifier, identifier.toUpperCase()]
    );

    // ── Case A: the user exists. Firestore is not touched, whatever happens. ──
    if (rows.length > 0) {
      return loginExistingUser(res, rows[0], password, requestedLocationId);
    }

    // ── Case B: no such user. Only now does Firestore get a look. ──
    let record;
    try {
      record = await registry.findByIdentifier(identifier);
    } catch (error) {
      return firestoreFailure(res, error, 'login');
    }

    if (!record) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email/username or password.',
      });
    }

    if (record.status === registry.STATUS.pending) {
      return res.status(403).json({
        success: false,
        code: 'REGISTRATION_PENDING',
        customer_id: record.customerId,
        message: 'Your registration is waiting for admin approval.',
      });
    }

    if (record.status === registry.STATUS.rejected) {
      return res.status(403).json({
        success: false,
        code: 'REGISTRATION_REJECTED',
        customer_id: record.customerId,
        message: 'Your registration has been rejected.',
      });
    }

    // An approval is only ever collected once. Reaching here does *not* prove
    // the account is missing: the lookup above searches by email, username and
    // customer id, and those can drift out of step with the registration
    // document — an admin renaming the customer in the console leaves MySQL
    // untouched, and the customer then signs in under a name only Firestore
    // knows. The customer id never changes, so it is what decides, and a match
    // means this is an ordinary login that simply arrived under a stale
    // identifier rather than a new account to create.
    const [provisioned] = await db.execute(
      'SELECT * FROM users WHERE customer_id = ? LIMIT 1',
      [record.customerId]
    );

    if (provisioned.length > 0) {
      return loginExistingUser(res, provisioned[0], password, requestedLocationId);
    }

    // Accepted. The password still has to be right before an account is made —
    // an approval is permission to exist, not permission to sign in.
    const passwordMatch = record.passwordHash
      ? await bcrypt.compare(password, record.passwordHash)
      : false;

    if (!passwordMatch) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email/username or password.',
      });
    }

    let user;
    try {
      user = await provisionFromRegistration(record);
    } catch (error) {
      // The customer id was free but email, username or phone was not, so this
      // registration belongs to details another account already owns. Nothing
      // the customer can do about it, and a 500 would tell them nothing.
      if (error.code === 'ER_DUP_ENTRY') {
        console.error(
          `Cannot provision ${record.customerId}: ${error.sqlMessage}`
        );
        return res.status(409).json({
          success: false,
          code: 'ACCOUNT_CONFLICT',
          message:
            'An account already exists with these details. Please contact ' +
            'support to have your registration linked.',
        });
      }
      throw error;
    }

    const locCtx = await resolveUserLocationContext(user);
    const license = await licenseService.evaluate(user.business_id, locCtx.location_id);
    if (!license.valid) return expiredResponse(res, user, license);
  if (user.role === 'Staff' && locCtx.allowed_locations.length === 0) {
    const [ulCount] = await db.execute(
      'SELECT COUNT(*) AS cnt FROM user_locations WHERE user_id = ?',
      [user.id]
    );
    if (ulCount[0] && Number(ulCount[0].cnt) > 0) {
      return res.status(403).json({
        success: false,
        message: 'This account is inactive or unassigned at active locations. Please contact your administrator.',
      });
    }
  }

    return res.status(200).json({
      success: true,
      message: 'Login successful.',
      token: signSession(user, locCtx.location_id),
      user: publicUser(user, license.expirationDate, null, locCtx),
    });
  } catch (error) {
    if (error instanceof FirestoreError) {
      return firestoreFailure(res, error, 'login');
    }
    console.error('Login error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error. Please try again.',
    });
  }
}

// ─────────────────────────────────────────
// Phase 6 — POST /api/auth/renew-license
// ─────────────────────────────────────────
/**
 * Files a renewal request against the customer's immutable `customer_id`.
 *
 * Authorised by the renewal token the expired login handed out, which is only
 * ever issued to an Admin — so this endpoint cannot be used to renew a business
 * you are not the owner of, and staff cannot reach it at all.
 */
async function renewLicense(req, res) {
  try {
    const token =
      req.body.renewal_token ||
      (req.headers.authorization || '').replace(/^Bearer\s+/i, '');

    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'A renewal token is required.',
      });
    }

    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({
        success: false,
        message: 'Your renewal session has expired. Please sign in again.',
      });
    }

    if (payload.purpose !== 'license_renewal') {
      return res.status(403).json({
        success: false,
        message: 'This token cannot be used to request a renewal.',
      });
    }

    const targetLocationId = payload.location_id || req.body?.location_id || null;
    const holder = await licenseService.findLicenseHolder(payload.business_id, targetLocationId);
    const matchesAdminUser =
      holder &&
      ((holder.admin_user_id != null && Number(holder.admin_user_id) === Number(payload.id)) ||
        Number(holder.id) === Number(payload.id));
    if (!matchesAdminUser) {
      const [uCheck] = await db.execute(
        "SELECT id FROM users WHERE id = ? AND business_id = ? AND role = 'Admin' LIMIT 1",
        [payload.id, payload.business_id]
      );
      if (!holder || uCheck.length === 0) {
        return res.status(403).json({
          success: false,
          message: 'Only the Admin account can request a license renewal.',
        });
      }
    }

    if (!holder.customer_id) {
      return res.status(409).json({
        success: false,
        message:
          'This account has no Customer ID on file, so a renewal cannot be ' +
          'requested automatically. Please contact support.',
      });
    }

    if (holder.renewal_status === 'Pending') {
      return res.status(200).json({
        success: true,
        already_requested: true,
        customer_id: holder.customer_id,
        location_id: holder.location_id || null,
        message:
          'A renewal request has already been sent. Please wait for admin approval.',
      });
    }

    try {
      await registry.requestRenewal({
        customerId: holder.customer_id,
        businessName: holder.company_name,
        ownerName: holder.owner_name,
        email: holder.email,
        phone: holder.phone,
        currentExpiration: holder.expiration_date,
      });
    } catch (error) {
      return firestoreFailure(res, error, 'renewal request');
    }

    if (holder.location_id) {
      await db.execute(
        "UPDATE locations SET renewal_status = 'Pending' WHERE id = ? AND business_id = ?",
        [holder.location_id, holder.business_id]
      );
    } else {
      await db.execute(
        "UPDATE locations SET renewal_status = 'Pending' WHERE business_id = ? AND is_default = 1",
        [holder.business_id]
      );
    }

    return res.status(200).json({
      success: true,
      customer_id: holder.customer_id,
      location_id: holder.location_id || null,
      message:
        'Renewal request sent successfully. Please wait for admin approval.',
    });
  } catch (error) {
    console.error('Renew license error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error. Please try again.',
    });
  }
}

// ─────────────────────────────────────────
// GET /api/auth/registration/:customerId
// ─────────────────────────────────────────
/**
 * Where a submitted registration has got to.
 *
 * Lets the "waiting for approval" screen answer "am I in yet?" without the
 * customer having to guess and retry the login form. Returns only the status
 * fields — never the stored password hash.
 */
async function registrationStatus(req, res) {
  try {
    const customerId = String(req.params.customerId || '').toUpperCase();

    let record;
    try {
      record = await registry.getByCustomerId(customerId);
    } catch (error) {
      return firestoreFailure(res, error, 'status check');
    }

    if (!record) {
      return res.status(404).json({
        success: false,
        message: 'No registration found for that Customer ID.',
      });
    }

    return res.status(200).json({
      success: true,
      registration: {
        customer_id: record.customerId,
        business_name: record.businessName,
        owner_name: record.ownerName,
        username: record.username,
        email: record.email,
        status: record.status,
        expiration_date: toDateString(record.expirationDate),
        renewal_status: record.renewalStatus || 'None',
      },
    });
  } catch (error) {
    console.error('Registration status error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error. Please try again.',
    });
  }
}

/**
 * POST / GET /api/auth/validate-session
 *
 * Validates a stored user's signed session token against live MySQL state:
 * verifies JWT integrity, confirms the user row still exists and is Active,
 * checks that the stored password hash still matches the token's fingerprint
 * (detecting Admin Panel / self-service password resets), validates business
 * status and license, and returns a refreshed token + user payload.
 */
async function validateSession(req, res) {
  const passwordChangedMsg =
    'Your password has been changed in the Admin Panel. Please sign in again.';
  try {
    const authHeader = req.headers.authorization || '';
    const [scheme, headerToken] = authHeader.split(' ');
    const token =
      (scheme === 'Bearer' && headerToken ? headerToken : null) ||
      req.body?.token ||
      req.query?.token;

    if (!token || typeof token !== 'string' || !token.trim()) {
      return res.status(401).json({
        success: false,
        code: 'TOKEN_MISSING',
        message: passwordChangedMsg,
      });
    }

    let payload;
    try {
      payload = jwt.verify(token.trim(), process.env.JWT_SECRET || 'secret', {
        ignoreExpiration: true,
      });
    } catch (_) {
      return res.status(401).json({
        success: false,
        code: 'TOKEN_INVALID',
        message: passwordChangedMsg,
      });
    }

    // Reject tokens issued for non-session purposes or older than 90 days.
    if (!payload || !payload.id || payload.purpose === 'license_renewal') {
      return res.status(401).json({
        success: false,
        code: 'TOKEN_INVALID',
        message: passwordChangedMsg,
      });
    }
    if (typeof payload.iat === 'number') {
      const ageSeconds = Math.floor(Date.now() / 1000) - payload.iat;
      if (ageSeconds > 90 * 24 * 60 * 60) {
        return res.status(401).json({
          success: false,
          code: 'SESSION_EXPIRED',
          message: passwordChangedMsg,
        });
      }
    }

    const [rows] = await db.execute('SELECT * FROM users WHERE id = ? LIMIT 1', [
      payload.id,
    ]);
    if (!rows || rows.length === 0) {
      return res.status(401).json({
        success: false,
        code: 'USER_NOT_FOUND',
        message: passwordChangedMsg,
      });
    }

    const user = rows[0];

    if (
      payload.business_id != null &&
      String(payload.business_id) !== String(user.business_id)
    ) {
      return res.status(401).json({
        success: false,
        code: 'TOKEN_INVALID',
        message: passwordChangedMsg,
      });
    }

    if (payload.pwd_fp && payload.pwd_fp !== passwordFingerprint(user.password)) {
      return res.status(401).json({
        success: false,
        code: 'PASSWORD_CHANGED',
        message: passwordChangedMsg,
      });
    }

    const locCtx = await resolveUserLocationContext(user);
    if (locCtx.effective_status === 'Inactive') {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_INACTIVE',
        message: passwordChangedMsg,
      });
    }

    const rawRequestedLoc =
      req.body?.location_id ??
      req.body?.locationId ??
      req.query?.location_id ??
      req.headers?.['x-location-id'] ??
      payload.location_id ??
      null;
    const requestedLocId = rawRequestedLoc ? parseInt(rawRequestedLoc, 10) : null;
    if (
      requestedLocId &&
      Number.isFinite(requestedLocId) &&
      locCtx.allowed_locations.some((l) => Number(l.id) === requestedLocId)
    ) {
      locCtx.location_id = requestedLocId;
    }

    const license = await licenseService.evaluate(user.business_id, locCtx.location_id);
    if (!license.valid) return expiredResponse(res, user, license);

    let businessCompanyName = user.company_name;
    try {
      const [bizRows] = await db.execute(
        'SELECT status, company_name FROM businesses WHERE business_id = ? LIMIT 1',
        [user.business_id]
      );
      if (bizRows && bizRows.length > 0) {
        if (bizRows[0].status === 'Inactive') {
          return res.status(403).json({
            success: false,
            code: 'BUSINESS_INACTIVE',
            message: 'This business account is inactive. Please contact support.',
          });
        }
        if (bizRows[0].company_name) {
          businessCompanyName = bizRows[0].company_name;
        }
      }
    } catch (_) {}

    if (user.role === 'Staff' && locCtx.allowed_locations.length === 0) {
    const [ulCount] = await db.execute(
      'SELECT COUNT(*) AS cnt FROM user_locations WHERE user_id = ?',
      [user.id]
    );
    if (ulCount[0] && Number(ulCount[0].cnt) > 0) {
      return res.status(403).json({
        success: false,
        message: 'This account is inactive or unassigned at active locations. Please contact your administrator.',
      });
    }
  }

    return res.status(200).json({
      success: true,
      message: 'Session validated.',
      token: signSession(user, locCtx.location_id),
      user: publicUser(user, license.expirationDate, businessCompanyName, locCtx),
    });
  } catch (error) {
    console.error('validateSession error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error. Please try again.',
    });
  }
}

module.exports = {
  register,
  login,
  validateSession,
  renewLicense,
  registrationStatus,
  passwordFingerprint,
};
