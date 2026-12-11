/**
 * License checks for login, session validation, and renewal syncing.
 *
 * Each location carries its own independent `expiration_date`, `renewal_date`,
 * and `renewal_status` in the `locations` table. Queries resolve either an
 * explicit `locationId` (validated against `businessId`) or fall back to the
 * business's default location (`businesses.default_location_id` / `is_default`).
 */
const db = require('../config/db');
const registry = require('./customerRegistry');
const { toDateString, isExpired, daysRemaining } = require('../utils/license');

/**
 * Resolves the license-holding `locations` record (joined with `businesses`
 * and the Admin `users` row) for `(businessId, locationId?)`.
 */
async function findLicenseHolder(businessId, locationId = null) {
  const cleanBiz = String(businessId || '').trim();
  if (!cleanBiz) return null;

  const parsedLoc =
    locationId !== null && locationId !== undefined && String(locationId).trim() !== ''
      ? parseInt(locationId, 10)
      : null;

  if (parsedLoc && Number.isFinite(parsedLoc) && parsedLoc > 0) {
    const [locRows] = await db.execute(
      `SELECT
          COALESCE(u.id, b.id) AS id,
          u.id AS admin_user_id,
          l.business_id,
          l.id AS location_id,
          l.name AS location_name,
          l.location_code,
          COALESCE(b.customer_id, u.customer_id) AS customer_id,
          COALESCE(b.company_name, u.company_name) AS company_name,
          COALESCE(b.owner_name, u.owner_name) AS owner_name,
          COALESCE(u.username, b.owner_name) AS username,
          COALESCE(b.email, l.email, u.email) AS email,
          COALESCE(b.phone, l.phone, u.phone) AS phone,
          l.expiration_date,
          l.renewal_date,
          COALESCE(l.renewal_status, 'None') AS renewal_status
         FROM locations l
         LEFT JOIN businesses b ON b.business_id = l.business_id
         LEFT JOIN users u ON u.business_id = l.business_id AND u.role = 'Admin'
        WHERE l.business_id = ? AND l.id = ?
        ORDER BY u.id ASC
        LIMIT 1`,
      [cleanBiz, parsedLoc]
    );
    if (locRows.length > 0) {
      return locRows[0];
    }
  }

  // Fallback to business default location (matching default_location_id or is_default = 1)
  const [defRows] = await db.execute(
    `SELECT
        COALESCE(u.id, b.id) AS id,
        u.id AS admin_user_id,
        l.business_id,
        l.id AS location_id,
        l.name AS location_name,
        l.location_code,
        COALESCE(b.customer_id, u.customer_id) AS customer_id,
        COALESCE(b.company_name, u.company_name) AS company_name,
        COALESCE(b.owner_name, u.owner_name) AS owner_name,
        COALESCE(u.username, b.owner_name) AS username,
        COALESCE(b.email, l.email, u.email) AS email,
        COALESCE(b.phone, l.phone, u.phone) AS phone,
        l.expiration_date,
        l.renewal_date,
        COALESCE(l.renewal_status, 'None') AS renewal_status
       FROM locations l
       LEFT JOIN businesses b ON b.business_id = l.business_id
       LEFT JOIN users u ON u.business_id = l.business_id AND u.role = 'Admin'
      WHERE l.business_id = ?
      ORDER BY (l.id = b.default_location_id) DESC, l.is_default DESC, CASE WHEN l.status = 'Active' THEN 0 ELSE 1 END, l.id ASC, u.id ASC
      LIMIT 1`,
    [cleanBiz]
  );

  if (defRows.length > 0) {
    return defRows[0];
  }

  // Edge fallback if a business has no location row yet (no license restriction configured)
  const [bizRows] = await db.execute(
    `SELECT
        COALESCE(u.id, b.id) AS id,
        u.id AS admin_user_id,
        b.business_id,
        NULL AS location_id,
        NULL AS location_name,
        NULL AS location_code,
        COALESCE(b.customer_id, u.customer_id) AS customer_id,
        b.company_name,
        b.owner_name,
        COALESCE(u.username, b.owner_name) AS username,
        b.email,
        b.phone,
        NULL AS expiration_date,
        NULL AS renewal_date,
        'None' AS renewal_status
       FROM businesses b
       LEFT JOIN users u ON u.business_id = b.business_id AND u.role = 'Admin'
      WHERE b.business_id = ?
      ORDER BY u.id ASC
      LIMIT 1`,
    [cleanBiz]
  );

  return bizRows[0] || null;
}

/**
 * Pulls an approved renewal down from Firestore into MySQL (`locations`).
 */
async function syncApprovedRenewal(holder) {
  if (!holder || !holder.customer_id) return null;

  let record;
  try {
    record = await registry.getByCustomerId(holder.customer_id);
  } catch (error) {
    console.error('License renewal sync failed:', error.message);
    return null;
  }

  if (!record) return null;

  const approved = record.renewalStatus === registry.RENEWAL.approved;
  const newExpiration = toDateString(record.expirationDate);

  // An approval with no new date, or one that is still in the past, is not
  // something to write — the customer stays expired and can ask again.
  if (!approved || !newExpiration || isExpired(newExpiration)) {
    if (record.renewalStatus === registry.RENEWAL.rejected && holder.location_id) {
      await db.execute(
        "UPDATE locations SET renewal_status = 'Rejected' WHERE id = ? AND business_id = ?",
        [holder.location_id, holder.business_id]
      );
    }
    return null;
  }

  if (holder.location_id) {
    await db.execute(
      `UPDATE locations
          SET expiration_date = ?, renewal_status = 'None'
        WHERE business_id = ? AND (id = ? OR renewal_status = 'Pending')`,
      [newExpiration, holder.business_id, holder.location_id]
    );
  } else {
    await db.execute(
      `UPDATE locations
          SET expiration_date = ?, renewal_status = 'None'
        WHERE business_id = ? AND (is_default = 1 OR renewal_status = 'Pending')`,
      [newExpiration, holder.business_id]
    );
  }

  // Best-effort: MySQL is now the source of truth for this date, so a failure
  // to tidy Firestore must not fail the login.
  try {
    await registry.clearRenewal(holder.customer_id);
  } catch (error) {
    console.error('Could not clear renewal flag:', error.message);
  }

  return newExpiration;
}

/**
 * Decides whether `businessId` (and optionally a specific `locationId`) may
 * sign in today, syncing an approved renewal first when one is waiting.
 */
async function evaluate(businessId, locationId = null) {
  const holder = await findLicenseHolder(businessId, locationId);

  if (!holder) {
    return { valid: true, locationId: null, expirationDate: null, renewalStatus: 'None' };
  }

  let expiration = toDateString(holder.expiration_date);

  if (isExpired(expiration) && holder.renewal_status === 'Pending') {
    const renewed = await syncApprovedRenewal(holder);
    if (renewed) {
      expiration = renewed;
      holder.renewal_status = 'None';
    }
  }

  return {
    valid: !isExpired(expiration),
    holder,
    locationId: holder.location_id ? Number(holder.location_id) : null,
    customerId: holder.customer_id,
    expirationDate: expiration,
    daysRemaining: daysRemaining(expiration),
    renewalStatus: holder.renewal_status || 'None',
  };
}

module.exports = { findLicenseHolder, syncApprovedRenewal, evaluate };
