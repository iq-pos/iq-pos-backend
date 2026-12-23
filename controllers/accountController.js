const bcrypt = require('bcryptjs');
const db = require('../config/db');
const {
  isValidEmail,
  isValidPhone,
  passwordPolicyError,
} = require('../utils/validators');
const { toDateString, isExpired, daysRemaining } = require('../utils/license');
const { passwordFingerprint } = require('./authController');
const { deactivateSalesCommissionConfig } = require('../services/commissionService');
const { deactivateProductBasedTaxSetting } = require('../utils/taxHelper');
const {
  resolveWriteLocationIds,
  getDefaultLocationForBusiness,
  extractRawLocationId,
  isAllLocationsToken,
} = require('../utils/locationValidator');

const MODULE_KEYS = [
  'module_dine_in',
  'module_quick_sale',
  'module_analytics_dashboard',
  'module_printers',
  'module_barcode',
  'module_email_configuration',
  'module_stock_management',
  'module_smart_ordering',
  'module_sales_commission',
  'module_product_tax',
  'module_location_map',
  'module_online_mode',
  'module_food_delivery',
];

function extractModuleFlags(row) {
  const parseDefaultTrue = (raw) =>
    raw === undefined || raw === null
      ? true
      : (raw === true || raw === 1 || raw === '1' || raw === 'true');
  return {
    module_dine_in: Boolean(row?.module_dine_in),
    module_quick_sale: true,
    module_analytics_dashboard: Boolean(row?.module_analytics_dashboard),
    module_printers: Boolean(row?.module_printers),
    module_barcode: Boolean(row?.module_barcode),
    module_email_configuration: Boolean(row?.module_email_configuration),
    module_stock_management: Boolean(row?.module_stock_management),
    module_smart_ordering: Boolean(row?.module_smart_ordering),
    module_sales_commission: Boolean(row?.module_sales_commission),
    module_product_tax: Boolean(row?.module_product_tax),
    module_location_map: Boolean(row?.module_location_map),
    module_online_mode: parseDefaultTrue(row?.module_online_mode),
    module_food_delivery: parseDefaultTrue(row?.module_food_delivery),
  };
}

function combineEffectiveModules(superAdmin, customerSelections) {
  const out = {};
  for (const key of MODULE_KEYS) {
    if (key === 'module_quick_sale') {
      out[key] = true;
    } else if (key === 'module_online_mode' || key === 'module_food_delivery') {
      out[key] = Boolean(superAdmin[key]);
    } else {
      out[key] = Boolean(superAdmin[key] && customerSelections[key]);
    }
  }
  return out;
}

/**
 * Resolves the target location row for an account/module request.
 * Uses middleware-resolved `req.location`, or validates an explicit
 * header/query/body `location_id` against `businessId`, or falls back
 * to the business's default location.
 */
async function resolveAccountLocation(req, businessId) {
  const cleanBiz = String(businessId || '').trim();
  if (!cleanBiz) return null;

  if (req?.locationScope === 'single' && req.location && Number(req.location.id) > 0) {
    return req.location;
  }

  const rawLoc = req ? extractRawLocationId(req) : null;
  if (rawLoc !== null && !isAllLocationsToken(rawLoc)) {
    const parsedId = parseInt(rawLoc, 10);
    if (Number.isFinite(parsedId) && parsedId > 0 && String(parsedId) === String(rawLoc).trim()) {
      const [rows] = await db.execute(
        `SELECT id, business_id, location_code, name, address, addr_line1, addr_line2, is_default, status,
                expiration_date, renewal_date, COALESCE(renewal_status, 'None') AS renewal_status,
                COALESCE(module_dine_in, 0) AS module_dine_in,
                COALESCE(module_quick_sale, 1) AS module_quick_sale,
                COALESCE(module_analytics_dashboard, 0) AS module_analytics_dashboard,
                COALESCE(module_printers, 0) AS module_printers,
                COALESCE(module_barcode, 0) AS module_barcode,
                COALESCE(module_email_configuration, 0) AS module_email_configuration,
                COALESCE(module_stock_management, 0) AS module_stock_management,
                COALESCE(module_smart_ordering, 0) AS module_smart_ordering,
                COALESCE(module_sales_commission, 0) AS module_sales_commission,
                COALESCE(module_product_tax, 0) AS module_product_tax,
                COALESCE(module_location_map, 0) AS module_location_map,
                COALESCE(module_online_mode, 1) AS module_online_mode,
                COALESCE(module_food_delivery, 1) AS module_food_delivery
           FROM locations
          WHERE id = ? AND business_id = ?
          LIMIT 1`,
        [parsedId, cleanBiz]
      );
      if (rows.length > 0) return rows[0];
    }
  }

  return getDefaultLocationForBusiness(cleanBiz, db);
}

// The only columns a user may change. Anything else in the request body —
// role, business_id, id, password — is ignored rather than rejected, so an
// unmodified round-trip of a GET response still saves cleanly.
const EDITABLE_FIELDS = [
  'company_name',
  'username',
  'email',
  'phone',
  'industry',
];

async function findAccountById(id, req = null) {
  const [rows] = await db.execute(
    `SELECT
       u.id, u.business_id, u.username, u.email, u.phone, u.role, u.created_at,
       COALESCE(b.status, (SELECT ul.status FROM user_locations ul WHERE ul.user_id = u.id ORDER BY ul.id ASC LIMIT 1), 'Active') AS status,
       COALESCE(b.company_name, u.company_name, '') AS company_name,
       COALESCE(b.industry, u.industry, 'Hospitality') AS industry
     FROM users u
     LEFT JOIN businesses b ON b.business_id = u.business_id
     WHERE u.id = ?`,
    [id]
  );
  const account = rows[0] || null;
  if (!account) return null;

  const loc = await resolveAccountLocation(req, account.business_id);
  const flags = extractModuleFlags(loc);
  account.address = loc ? (loc.address || '') : '';
  account.addr_line1 = loc ? (loc.addr_line1 || '') : '';
  account.addr_line2 = loc ? (loc.addr_line2 || '') : '';
  account.logo_path = '';
  account.location_id = loc ? Number(loc.id) : null;
  account.expiration_date = loc ? toDateString(loc.expiration_date) : null;
  account.renewal_date = loc ? toDateString(loc.renewal_date) : null;
  account.renewal_status = loc ? (loc.renewal_status || 'None') : 'None';
  Object.assign(account, flags);
  return account;
}

// ─────────────────────────────────────────
// GET /api/account
// ─────────────────────────────────────────
async function getAccount(req, res) {
  try {
    if (req.user && req.user.id) {
      const [authRows] = await db.execute(
        `SELECT u.password,
                COALESCE(b.status, (SELECT ul.status FROM user_locations ul WHERE ul.user_id = u.id ORDER BY ul.id ASC LIMIT 1), 'Active') AS status
           FROM users u
           LEFT JOIN businesses b ON b.business_id = u.business_id
          WHERE u.id = ? LIMIT 1`,
        [req.user.id]
      );
      if (!authRows || authRows.length === 0) {
        return res.status(401).json({
          success: false,
          code: 'USER_NOT_FOUND',
          message: 'Your password has been changed in the Admin Panel. Please sign in again.',
        });
      }
      if (authRows[0].status === 'Inactive') {
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_INACTIVE',
          message: 'Your password has been changed in the Admin Panel. Please sign in again.',
        });
      }
      if (
        req.user.pwd_fp &&
        req.user.pwd_fp !== passwordFingerprint(authRows[0].password)
      ) {
        return res.status(401).json({
          success: false,
          code: 'PASSWORD_CHANGED',
          message: 'Your password has been changed in the Admin Panel. Please sign in again.',
        });
      }
    }

    const account = await findAccountById(req.user.id, req);

    if (!account) {
      return res.status(404).json({
        success: false,
        message: 'Account not found.',
      });
    }

    const superAdmin = extractModuleFlags(account);
    const accountLocationId = account.location_id || null;
    const [posRows] = accountLocationId
      ? await db.execute(
          'SELECT * FROM pos_modules WHERE business_id = ? AND location_id = ? LIMIT 1',
          [account.business_id, accountLocationId]
        )
      : await db.execute(
          'SELECT * FROM pos_modules WHERE business_id = ? LIMIT 1',
          [account.business_id]
        );

    const customerSelections = extractModuleFlags(posRows[0] || {});
    if (!posRows.length) {
      for (const k of MODULE_KEYS) {
        if (k !== 'module_quick_sale' && k !== 'module_online_mode' && k !== 'module_food_delivery') {
          customerSelections[k] = false;
        }
      }
    }

    const effectiveModules = combineEffectiveModules(superAdmin, customerSelections);

    account.location_id = accountLocationId;
    account.super_admin_permissions = superAdmin;
    account.customer_selections = customerSelections;
    account.effective_modules = effectiveModules;
    Object.assign(account, effectiveModules);

    return res.status(200).json({ success: true, user: account });
  } catch (error) {
    console.error('Get account error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error. Please try again.',
    });
  }
}

// ─────────────────────────────────────────
// PUT /api/account
// ─────────────────────────────────────────
async function updateAccount(req, res) {
  try {
    const userId = req.user.id;

    const companyName = String(req.body.company_name).trim();
    const username = String(req.body.username).trim();
    const email = String(req.body.email).toLowerCase().trim();
    const phone = String(req.body.phone).trim();
    const industry = String(req.body.industry).trim();

    // 1. Format checks
    if (!isValidEmail(email)) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid email address.',
      });
    }
    if (!isValidPhone(phone)) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid phone number.',
      });
    }
    if (username.length < 3) {
      return res.status(400).json({
        success: false,
        message: 'Username must be at least 3 characters long.',
      });
    }

    // 2. Uniqueness, scoped to *other* users — re-saving your own unchanged
    // username or email must not collide with yourself.
    const [conflicts] = await db.execute(
      `SELECT username, email, phone FROM users
        WHERE id <> ? AND (username = ? OR email = ? OR phone = ?)`,
      [userId, username, email, phone]
    );

    if (conflicts.length > 0) {
      let message = 'Those details are already in use.';
      if (conflicts.some((c) => c.username === username)) {
        message = 'Username is already taken.';
      } else if (conflicts.some((c) => c.email === email)) {
        message = 'Email address is already registered.';
      } else if (conflicts.some((c) => c.phone === phone)) {
        message = 'Phone number is already registered.';
      }
      return res.status(409).json({ success: false, message });
    }

    // 3. Write — the column list is fixed here, not derived from the body.
    await db.execute(
      `UPDATE users
          SET company_name = ?, username = ?, email = ?, phone = ?, industry = ?
        WHERE id = ?`,
      [companyName, username, email, phone, industry, userId]
    );

    // Also update businesses table if user has a business_id
    if (req.user && req.user.business_id) {
      try {
        await db.execute(
          `UPDATE businesses
           SET company_name = ?, industry = ?, phone = ?, email = ?
           WHERE business_id = ?`,
          [companyName, industry, phone, email, req.user.business_id]
        );
      } catch (_) {}
    }

    const account = await findAccountById(userId, req);

    return res.status(200).json({
      success: true,
      message: 'Account details updated successfully.',
      user: account,
    });
  } catch (error) {
    console.error('Update account error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error. Please try again.',
    });
  }
}

// ─────────────────────────────────────────
// PUT /api/account/password
// ─────────────────────────────────────────
async function changePassword(req, res) {
  try {
    const userId = req.user.id;
    const { current_password, new_password, confirm_password } = req.body;

    // 1. Confirmation match
    if (new_password !== confirm_password) {
      return res.status(400).json({
        success: false,
        message: 'New password and confirmation do not match.',
      });
    }

    // 2. Password policy
    const policyError = passwordPolicyError(new_password);
    if (policyError) {
      return res.status(400).json({ success: false, message: policyError });
    }

    // 3. Verify the current password before allowing any change. This is the
    // only place the stored hash is read, and it never leaves the function.
    const [rows] = await db.execute(
      'SELECT password FROM users WHERE id = ?',
      [userId]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Account not found.',
      });
    }

    const currentMatches = await bcrypt.compare(
      String(current_password),
      rows[0].password
    );

    if (!currentMatches) {
      return res.status(401).json({
        success: false,
        message: 'Current password is incorrect.',
      });
    }

    if (String(current_password) === String(new_password)) {
      return res.status(400).json({
        success: false,
        message: 'New password must be different from your current password.',
      });
    }

    // 4. Store the new password hashed, never in plain text.
    const hashed = await bcrypt.hash(String(new_password), 10);
    await db.execute('UPDATE users SET password = ? WHERE id = ?', [
      hashed,
      userId,
    ]);

    return res.status(200).json({
      success: true,
      message: 'Password changed successfully.',
    });
  } catch (error) {
    console.error('Change password error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error. Please try again.',
    });
  }
}

// ─────────────────────────────────────────
// GET /api/account/modules
// Returns business information, Super Admin permitted modules,
// Customer Admin selected modules, and effective modules.
// ─────────────────────────────────────────
async function getBusinessModules(req, res) {
  try {
    const bizId = (req.user && req.user.business_id) || req.query.business_id || req.headers['x-business-id'];
    if (!bizId) {
      return res.status(400).json({
        success: false,
        message: 'No business associated with this account.',
      });
    }

    // 1. Fetch business profile (no license/module columns remain on `businesses`)
    let [bizRows] = await db.execute(
      `SELECT id, business_id, company_name, owner_name, email, phone, industry, status, created_at,
              default_location_id
         FROM businesses
        WHERE business_id = ?
        LIMIT 1`,
      [bizId]
    );

    if (!bizRows || bizRows.length === 0) {
      [bizRows] = await db.execute(
        `SELECT id, business_id, company_name, owner_name, username, email, phone, industry, role, 'Active' AS status, created_at
           FROM users
          WHERE business_id = ?
          ORDER BY CASE WHEN role = 'Admin' THEN 0 ELSE 1 END, id ASC
          LIMIT 1`,
        [bizId]
      );
    }

    if (bizRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Business not found.',
      });
    }

    const b = bizRows[0];

    // 2. Fetch Super Admin permissions & license dates strictly from target `locations` row
    const targetLoc = await resolveAccountLocation(req, bizId);
    const moduleLocationId = targetLoc ? Number(targetLoc.id) : null;
    const superAdminPermissions = extractModuleFlags(targetLoc);

    // 3. Fetch Customer Admin module selections from pos_modules for active location
    const [posRows] = moduleLocationId
      ? await db.execute(
          'SELECT * FROM pos_modules WHERE business_id = ? AND location_id = ? LIMIT 1',
          [bizId, moduleLocationId]
        )
      : await db.execute(
          'SELECT * FROM pos_modules WHERE business_id = ? LIMIT 1',
          [bizId]
        );

    const customerSelections = extractModuleFlags(posRows[0] || {});
    if (!posRows.length) {
      for (const k of MODULE_KEYS) {
        if (k !== 'module_quick_sale' && k !== 'module_online_mode' && k !== 'module_food_delivery') {
          customerSelections[k] = false;
        }
      }
    }

    // 4. Compute effective module configuration
    const effectiveModules = combineEffectiveModules(superAdminPermissions, customerSelections);

    const expDateStr = targetLoc ? toDateString(targetLoc.expiration_date) : null;
    const renewalDateStr = targetLoc ? toDateString(targetLoc.renewal_date) : null;
    const renewalStatusStr = targetLoc ? (targetLoc.renewal_status || 'None') : 'None';
    const daysRem = targetLoc ? daysRemaining(targetLoc.expiration_date) : null;
    const expired = targetLoc ? isExpired(targetLoc.expiration_date) : false;

    return res.status(200).json({
      success: true,
      location_id: moduleLocationId,
      location: targetLoc
        ? {
            id: Number(targetLoc.id),
            name: targetLoc.name,
            location_code: targetLoc.location_code,
            is_default: Boolean(targetLoc.is_default),
            status: targetLoc.status || 'Active',
            expiration_date: expDateStr,
            renewal_date: renewalDateStr,
            renewal_status: renewalStatusStr,
          }
        : null,
      expiration_date: expDateStr,
      business_expiration_date: expDateStr,
      renewal_date: renewalDateStr,
      renewal_status: renewalStatusStr,
      license_days_remaining: daysRem,
      is_license_expired: expired,
      business: {
        id: b.id,
        business_id: b.business_id,
        company_name: b.company_name || 'My Restaurant',
        username: b.username || b.owner_name || null,
        email: b.email,
        phone: b.phone,
        industry: b.industry || 'Restaurant',
        status: b.status || 'Active',
        address: targetLoc ? (targetLoc.address || '') : '',
        addr_line1: targetLoc ? (targetLoc.addr_line1 || '') : '',
        addr_line2: targetLoc ? (targetLoc.addr_line2 || '') : '',
        logo_path: '',
        created_at: b.created_at,
        location_id: moduleLocationId,
        expiration_date: expDateStr,
        business_expiration_date: expDateStr,
        renewal_date: renewalDateStr,
        renewal_status: renewalStatusStr,
        license_days_remaining: daysRem,
        is_license_expired: expired,
      },
      super_admin_permissions: superAdminPermissions,
      customer_selections: customerSelections,
      effective_modules: effectiveModules,
    });
  } catch (error) {
    console.error('getBusinessModules error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve business details and module configuration.',
    });
  }
}

// ─────────────────────────────────────────
// PUT /api/account/modules
// Updates customer active module selections in pos_modules.
// Gating Rule: If Super Admin has disabled a module, Customer Admin cannot enable it.
// Quick Sale is ALWAYS enabled and locked.
// ─────────────────────────────────────────
async function updateBusinessModules(req, res) {
  try {
    const bizId = req.user.business_id;
    if (!bizId) {
      return res.status(400).json({
        success: false,
        message: 'No business associated with this account.',
      });
    }

    const locCheck = await resolveWriteLocationIds(req, { multi: false, requireActive: false });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const targetLocationId = locCheck.locationIds[0];

    // 1. Fetch Super Admin permissions strictly from target `locations` row
    const [locRows] = await db.execute(
      `SELECT id, business_id,
              COALESCE(module_dine_in, 0) AS module_dine_in,
              COALESCE(module_quick_sale, 1) AS module_quick_sale,
              COALESCE(module_analytics_dashboard, 0) AS module_analytics_dashboard,
              COALESCE(module_printers, 0) AS module_printers,
              COALESCE(module_barcode, 0) AS module_barcode,
              COALESCE(module_email_configuration, 0) AS module_email_configuration,
              COALESCE(module_stock_management, 0) AS module_stock_management,
              COALESCE(module_smart_ordering, 0) AS module_smart_ordering,
              COALESCE(module_sales_commission, 0) AS module_sales_commission,
              COALESCE(module_product_tax, 0) AS module_product_tax,
              COALESCE(module_location_map, 0) AS module_location_map,
              COALESCE(module_online_mode, 1) AS module_online_mode,
              COALESCE(module_food_delivery, 1) AS module_food_delivery
         FROM locations
        WHERE id = ? AND business_id = ?
        LIMIT 1`,
      [targetLocationId, bizId]
    );

    if (locRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Location not found for this business.',
      });
    }

    const superAdmin = extractModuleFlags(locRows[0]);

    const toBool = (val) => val === true || val === 1 || val === '1' || val === 'true';

    // Enforcement: Only modules permitted by Super Admin for this location can be enabled by Customer Admin
    const dineIn = superAdmin.module_dine_in && toBool(req.body.module_dine_in) ? 1 : 0;
    const analytics = superAdmin.module_analytics_dashboard && toBool(req.body.module_analytics_dashboard) ? 1 : 0;
    const printers = superAdmin.module_printers && toBool(req.body.module_printers) ? 1 : 0;
    const barcode = superAdmin.module_barcode && toBool(req.body.module_barcode) ? 1 : 0;
    const emailConfig = superAdmin.module_email_configuration && toBool(req.body.module_email_configuration) ? 1 : 0;
    const stock = superAdmin.module_stock_management && toBool(req.body.module_stock_management) ? 1 : 0;
    const smartOrdering = superAdmin.module_smart_ordering && toBool(req.body.module_smart_ordering) ? 1 : 0;
    const salesCommission = superAdmin.module_sales_commission && toBool(req.body.module_sales_commission) ? 1 : 0;
    const productTax = superAdmin.module_product_tax && toBool(req.body.module_product_tax) ? 1 : 0;
    const locationMap = superAdmin.module_location_map && toBool(req.body.module_location_map) ? 1 : 0;

    // 2. Upsert into pos_modules (unique business_id + location_id)
    await db.execute(
      `INSERT INTO pos_modules (
        business_id,
        location_id,
        module_dine_in,
        module_quick_sale,
        module_analytics_dashboard,
        module_printers,
        module_barcode,
        module_email_configuration,
        module_stock_management,
        module_smart_ordering,
        module_sales_commission,
        module_product_tax,
        module_location_map
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        module_dine_in = VALUES(module_dine_in),
        module_quick_sale = 1,
        module_analytics_dashboard = VALUES(module_analytics_dashboard),
        module_printers = VALUES(module_printers),
        module_barcode = VALUES(module_barcode),
        module_email_configuration = VALUES(module_email_configuration),
        module_stock_management = VALUES(module_stock_management),
        module_smart_ordering = VALUES(module_smart_ordering),
        module_sales_commission = VALUES(module_sales_commission),
        module_product_tax = VALUES(module_product_tax),
        module_location_map = VALUES(module_location_map),
        updated_at = CURRENT_TIMESTAMP`,
      [bizId, targetLocationId, dineIn, analytics, printers, barcode, emailConfig, stock, smartOrdering, salesCommission, productTax, locationMap]
    );

    const customerSelections = {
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
      module_online_mode: Boolean(superAdmin.module_online_mode),
      module_food_delivery: Boolean(superAdmin.module_food_delivery),
    };

    const effectiveModules = combineEffectiveModules(superAdmin, customerSelections);

    // When Sales Commission module is turned off effectively, turn OFF Sales Commission config for that location too
    if (!effectiveModules.module_sales_commission) {
      await deactivateSalesCommissionConfig(db, bizId, targetLocationId);
    }
    if (!effectiveModules.module_product_tax) {
      await deactivateProductBasedTaxSetting(db, bizId, targetLocationId);
    }

    return res.status(200).json({
      success: true,
      message: 'Business module configuration saved successfully.',
      business_id: bizId,
      location_id: targetLocationId,
      super_admin_permissions: superAdmin,
      customer_selections: customerSelections,
      effective_modules: effectiveModules,
    });
  } catch (error) {
    console.error('updateBusinessModules error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to save module configuration.',
    });
  }
}

module.exports = {
  getAccount,
  updateAccount,
  changePassword,
  getBusinessModules,
  updateBusinessModules,
  EDITABLE_FIELDS,
};
