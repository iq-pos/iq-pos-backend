/**
 * Sales Commission Calculation Service.
 *
 * Implements multi-tenant, idempotent commission computation when a POS
 * order (Dine-In or Quick Sale) transitions to `Completed`:
 *
 * Gate 0 (Controller): When the POS payload explicitly carries
 * `sales_commission_enabled: false`, `orderController` skips calling this
 * service altogether (0 commission queries).
 *
 * When enabled:
 *   Layer 1A: Product-Based Commission Groups (filtered to user's assigned
 *             `user_commission_groups`; evaluated at group level against
 *             `minimum_units` AND `minimum_amount`).
 *   Layer 1B: Category-Based Commission Groups (evaluated ONLY on remaining
 *             items not claimed by Layer 1A; filtered to `user_commission_groups`;
 *             checked against remaining `minimum_units` AND `minimum_amount`).
 *   Layer 2 : User-Based Commission Percentage (`users.sales_commission_percentage`)
 *             for any remaining items not claimed by Layers 1A or 1B.
 *   Layer 3 : Business Sales Commission Configuration (`sales_commission_configs`)
 *             evaluated independently ("always") whenever config is Active and
 *             user `commission_mode` is `'business'` or `'both'`.
 *
 * Immutable ledger rows are written into `order_commissions` and summary fields
 * onto `orders`. Changing settings or processing refunds never alters past entries.
 */

const { buildDefaultOverrideJoinSql } = require('../utils/locationValidator');

const round2 = (n) =>
  Math.round(((parseFloat(n) || 0) + Number.EPSILON) * 100) / 100;

const VALID_USER_MODES = new Set(['none', 'user', 'business', 'both']);

// Cache positive table existence checks in memory to avoid repeating
// INFORMATION_SCHEMA lookups on every order completion.
const _verifiedTables = new Set();

function resetTableExistsCache() {
  _verifiedTables.clear();
}

async function tableExists(runner, tableName) {
  if (_verifiedTables.has(tableName)) return true;
  const [rows] = await runner.execute(
    `SELECT 1 FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
    [tableName]
  );
  if (rows.length > 0) {
    _verifiedTables.add(tableName);
    return true;
  }
  return false;
}

/**
 * Parses `sales_commission_enabled` / `is_commission_enabled` from a request body.
 * Returns `true`, `false`, or `null` when omitted.
 */
function parseCommissionEnabledFlag(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  const s = String(raw).trim().toLowerCase();
  if (s === '') return null;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  return null;
}

/**
 * Checks whether the Sales Commission module is permitted & active for a
 * business location (`locations.module_sales_commission` AND `pos_modules`
 * customer selection).
 * Gracefully falls back to `true` when tenant module tables/rows are absent
 * (e.g., offline mocked connection in unit tests).
 */
async function isSalesCommissionModuleEnabled(runner, businessId, locationId = null) {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  if (!runner || !cleanBiz) return false;
  try {
    const locNum = Number(locationId);
    const hasLoc = locationId !== null && locationId !== undefined && Number.isFinite(locNum) && locNum > 0;
    let superAdminAllowed = null;
    let resolvedLocId = hasLoc ? locNum : null;

    try {
      const [locRows] = hasLoc
        ? await runner.execute(
            'SELECT id, module_sales_commission FROM locations WHERE business_id = ? AND id = ? LIMIT 1',
            [cleanBiz, locNum]
          )
        : await runner.execute(
            `SELECT l.id, l.module_sales_commission
               FROM locations l
               LEFT JOIN businesses b ON b.business_id = l.business_id
              WHERE l.business_id = ?
              ORDER BY (l.id = b.default_location_id) DESC, l.is_default DESC, l.id ASC
              LIMIT 1`,
            [cleanBiz]
          );
      if (locRows.length > 0 && locRows[0].module_sales_commission !== undefined) {
        superAdminAllowed = Number(locRows[0].module_sales_commission) === 1;
        if (!resolvedLocId && locRows[0].id) resolvedLocId = Number(locRows[0].id);
      }
    } catch (err) {
      if (!err || (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR')) {
        throw err;
      }
    }

    if (superAdminAllowed === false) return false;

    try {
      if (resolvedLocId && resolvedLocId > 0) {
        const [locPmRows] = await runner.execute(
          'SELECT module_sales_commission FROM pos_modules WHERE business_id = ? AND location_id = ? LIMIT 1',
          [cleanBiz, resolvedLocId]
        );
        if (locPmRows.length > 0 && locPmRows[0].module_sales_commission !== undefined) {
          return Number(locPmRows[0].module_sales_commission) === 1;
        }
      }
      const [pmRows] = await runner.execute(
        'SELECT module_sales_commission FROM pos_modules WHERE business_id = ? ORDER BY id ASC LIMIT 1',
        [cleanBiz]
      );
      if (pmRows.length > 0 && pmRows[0].module_sales_commission !== undefined) {
        return Number(pmRows[0].module_sales_commission) === 1;
      }
    } catch (err) {
      if (!err || (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR')) {
        throw err;
      }
    }

    return superAdminAllowed !== null ? superAdminAllowed : true;
  } catch (err) {
    if (err && err.code === 'ER_NO_SUCH_TABLE') return true;
    throw err;
  }
}

/**
 * Turns OFF `is_commission_enabled` in `sales_commission_configs` for a business
 * (optionally scoped to `locationId`, used automatically whenever the Sales Commission module is turned off).
 */
async function deactivateSalesCommissionConfig(runner, businessId, locationId = null) {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  if (!runner || !cleanBiz) return;
  const locNum = Number(locationId);
  const hasLoc = locationId !== null && locationId !== undefined && Number.isFinite(locNum) && locNum > 0;
  try {
    if (hasLoc) {
      await runner.execute(
        'UPDATE sales_commission_configs SET is_commission_enabled = 0 WHERE business_id = ? AND location_id = ?',
        [cleanBiz, locNum]
      );
    } else {
      await runner.execute(
        'UPDATE sales_commission_configs SET is_commission_enabled = 0 WHERE business_id = ?',
        [cleanBiz]
      );
    }
  } catch (err) {
    if (!err || (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR')) {
      throw err;
    }
  }
}

/**
 * Single lightweight DB check used only when a caller omits
 * `sales_commission_enabled` from the order completion payload.
 */
async function isCommissionEnabledInDb(runner, businessId, locationId = null) {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  if (!runner || !cleanBiz) return false;
  const locNum = Number(locationId);
  const hasLoc = locationId !== null && locationId !== undefined && Number.isFinite(locNum) && locNum > 0;
  try {
    if (!(await isSalesCommissionModuleEnabled(runner, cleanBiz, hasLoc ? locNum : null))) {
      return false;
    }
    const [rows] = hasLoc
      ? await runner.execute(
          `SELECT is_commission_enabled
             FROM sales_commission_configs
            WHERE business_id = ? AND location_id = ? LIMIT 1`,
          [cleanBiz, locNum]
        )
      : await runner.execute(
          `SELECT is_commission_enabled
             FROM sales_commission_configs
            WHERE business_id = ? ORDER BY id ASC LIMIT 1`,
          [cleanBiz]
        );
    return rows.length > 0 && Number(rows[0].is_commission_enabled) === 1;
  } catch (err) {
    if (err && err.code === 'ER_NO_SUCH_TABLE') return false;
    throw err;
  }
}

async function loadUserAssignedGroupIds(runner, businessId, userId, locationId = null) {
  const ids = new Set();
  if (userId == null) return ids;

  const locNum = Number(locationId);
  const hasLoc = locationId !== null && locationId !== undefined && Number.isFinite(locNum) && locNum > 0;
  if (hasLoc && (await tableExists(runner, 'user_locations'))) {
    try {
      const [ulRows] = await runner.execute(
        `SELECT commission_group_ids_json
           FROM user_locations
          WHERE user_id = ? AND location_id = ?
          LIMIT 1`,
        [userId, locNum]
      );
      if (ulRows.length > 0 && ulRows[0].commission_group_ids_json !== null && ulRows[0].commission_group_ids_json !== undefined) {
        let parsed = [];
        try {
          parsed = typeof ulRows[0].commission_group_ids_json === 'string'
            ? JSON.parse(ulRows[0].commission_group_ids_json)
            : ulRows[0].commission_group_ids_json;
        } catch (_) {
          parsed = [];
        }
        const rawIds = Array.isArray(parsed)
          ? parsed.map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n > 0)
          : [];
        if (rawIds.length === 0 || !(await tableExists(runner, 'commission_groups'))) {
          return ids;
        }
        const ph = rawIds.map(() => '?').join(', ');
        const hasCgl = await tableExists(runner, 'commission_group_locations');
        const cglJoin = hasCgl
          ? {
              joinSql: `LEFT JOIN commission_group_locations cgl ON cgl.commission_group_id = cg.id AND cgl.location_id = ?`,
              params: [locNum],
            }
          : buildDefaultOverrideJoinSql('commission_group_locations', 'commission_group_id', 'cg', 'cgl', {});
        const [activeRows] = await runner.execute(
          `SELECT cg.id
             FROM commission_groups cg
             ${cglJoin.joinSql}
            WHERE cg.business_id = ?
              AND cg.id IN (${ph})
              AND COALESCE(cgl.status, 'Active') = 'Active'
              AND cg.is_deleted = 0`,
          [...cglJoin.params, businessId, ...rawIds]
        );
        for (const r of activeRows) ids.add(Number(r.id));
        return ids;
      }
    } catch (_) {
      // Fallback to user_commission_groups if location override column unavailable
    }
  }

  if (!(await tableExists(runner, 'user_commission_groups'))) {
    return ids;
  }
  const hasCgl = hasLoc && (await tableExists(runner, 'commission_group_locations'));
  const cglJoin = hasCgl
    ? {
        joinSql: 'LEFT JOIN commission_group_locations cgl ON cgl.commission_group_id = cg.id AND cgl.location_id = ?',
        params: [locNum],
      }
    : buildDefaultOverrideJoinSql('commission_group_locations', 'commission_group_id', 'cg', 'cgl', {});
  const [rows] = await runner.execute(
    `SELECT ucg.commission_group_id
       FROM user_commission_groups ucg
       INNER JOIN commission_groups cg ON cg.id = ucg.commission_group_id
       ${cglJoin.joinSql}
      WHERE ucg.business_id = ?
        AND ucg.user_id = ?
        AND cg.business_id = ?
        AND COALESCE(cgl.status, 'Active') = 'Active'
        AND cg.is_deleted = 0`,
    [...cglJoin.params, businessId, userId, businessId]
  );
  for (const r of rows) {
    const gid = Number(r.commission_group_id);
    if (Number.isFinite(gid) && gid > 0) ids.add(gid);
  }
  return ids;
}

async function loadBusinessCommissionConfig(runner, businessId, locationId = null) {
  if (!(await tableExists(runner, 'sales_commission_configs'))) {
    return { moduleEnabled: false, businessConfig: null };
  }
  const locNum = Number(locationId);
  const hasLoc = locationId !== null && locationId !== undefined && Number.isFinite(locNum) && locNum > 0;
  if (!(await isSalesCommissionModuleEnabled(runner, businessId, hasLoc ? locNum : null))) {
    return { moduleEnabled: false, businessConfig: null };
  }
  const [cfgRows] = hasLoc
    ? await runner.execute(
        `SELECT is_commission_enabled, commission_type, minimum_order_amount,
                fixed_commission_amount, commission_percentage, status
           FROM sales_commission_configs
          WHERE business_id = ? AND location_id = ? LIMIT 1`,
        [businessId, locNum]
      )
    : await runner.execute(
        `SELECT is_commission_enabled, commission_type, minimum_order_amount,
                fixed_commission_amount, commission_percentage, status
           FROM sales_commission_configs
          WHERE business_id = ? ORDER BY id ASC LIMIT 1`,
        [businessId]
      );
  if (cfgRows.length === 0) {
    return { moduleEnabled: false, businessConfig: null };
  }
  const row = cfgRows[0];
  const moduleEnabled = Number(row.is_commission_enabled) === 1;
  const businessConfig =
    moduleEnabled && row.status === 'Active' && row.commission_type !== 'None'
      ? {
          commission_type: row.commission_type,
          minimum_order_amount: round2(row.minimum_order_amount),
          fixed_commission_amount: round2(row.fixed_commission_amount),
          commission_percentage: round2(row.commission_percentage),
        }
      : null;
  return { moduleEnabled, businessConfig };
}

/**
 * Loads active Product & Category groups (optionally restricted to `allowedGroupIds`
 * and/or `locationId`) plus Business Sales Commission Configuration for a business.
 */
async function loadActiveRulesForBusiness(runner, businessId, allowedGroupIds = null, locationId = null) {
  const productGroupMap = new Map();
  const categoryGroupMap = new Map();

  const locNum = Number(locationId);
  const hasLoc = locationId !== null && locationId !== undefined && Number.isFinite(locNum) && locNum > 0;

  const shouldLoadGroups =
    allowedGroupIds === null || (allowedGroupIds instanceof Set && allowedGroupIds.size > 0);

  if (shouldLoadGroups && (await tableExists(runner, 'commission_groups'))) {
    let groupFilterSql = '';
    let groupFilterParams = [];
    if (allowedGroupIds instanceof Set) {
      const idList = Array.from(allowedGroupIds);
      const ph = idList.map(() => '?').join(', ');
      groupFilterSql = ` AND cg.id IN (${ph})`;
      groupFilterParams = idList;
    }

    const hasCgl = hasLoc && (await tableExists(runner, 'commission_group_locations'));
    const cglJoin = hasCgl
      ? {
          joinSql: ' INNER JOIN commission_group_locations cgl ON cgl.commission_group_id = cg.id AND cgl.location_id = ?',
          params: [locNum],
        }
      : buildDefaultOverrideJoinSql('commission_group_locations', 'commission_group_id', 'cg', 'cgl', {});
    const cglJoinSql = ` ${cglJoin.joinSql}`;
    const cglJoinParams = cglJoin.params;
    const statusCond = "COALESCE(cgl.status, 'Active') = 'Active'";
    const commTypeExpr = "COALESCE(cgl.commission_type, 'Fixed')";
    const minUnitsExpr = 'COALESCE(cgl.minimum_units, 0)';
    const minAmtExpr = 'COALESCE(cgl.minimum_order_amount, 0.00)';
    const commValExpr = 'COALESCE(cgl.commission_value, 0.00)';

    if (await tableExists(runner, 'commission_group_products')) {
      const [prodRows] = await runner.execute(
        `SELECT cgp.product_id,
                cg.id AS group_id,
                cg.name AS group_name,
                ${commTypeExpr} AS commission_type,
                ${minUnitsExpr} AS minimum_units,
                ${minAmtExpr} AS minimum_order_amount,
                ${commValExpr} AS commission_value
           FROM commission_group_products cgp
           INNER JOIN commission_groups cg ON cg.id = cgp.commission_group_id${cglJoinSql}
          WHERE cgp.business_id = ?
            AND cg.business_id = ?
            AND cg.target_type = 'Product'
            AND ${statusCond}
            AND cg.is_deleted = 0
            ${groupFilterSql}
          ORDER BY cg.id ASC`,
        [...cglJoinParams, businessId, businessId, ...groupFilterParams]
      );
      for (const r of prodRows) {
        const pid = Number(r.product_id);
        if (!productGroupMap.has(pid)) {
          productGroupMap.set(pid, {
            id: Number(r.group_id),
            name: r.group_name,
            commission_type: r.commission_type,
            minimum_units: Math.max(0, parseInt(r.minimum_units, 10) || 0),
            minimum_amount: round2(r.minimum_order_amount),
            minimum_order_amount: round2(r.minimum_order_amount),
            commission_value: round2(r.commission_value),
          });
        }
      }
    }

    if (await tableExists(runner, 'commission_group_categories')) {
      const [catRows] = await runner.execute(
        `SELECT cgc.category_id,
                cg.id AS group_id,
                cg.name AS group_name,
                ${commTypeExpr} AS commission_type,
                ${minUnitsExpr} AS minimum_units,
                ${minAmtExpr} AS minimum_order_amount,
                ${commValExpr} AS commission_value
           FROM commission_group_categories cgc
           INNER JOIN commission_groups cg ON cg.id = cgc.commission_group_id${cglJoinSql}
          WHERE cgc.business_id = ?
            AND cg.business_id = ?
            AND cg.target_type = 'Category'
            AND ${statusCond}
            AND cg.is_deleted = 0
            ${groupFilterSql}
          ORDER BY cg.id ASC`,
        [...cglJoinParams, businessId, businessId, ...groupFilterParams]
      );
      for (const r of catRows) {
        const cid = Number(r.category_id);
        if (!categoryGroupMap.has(cid)) {
          categoryGroupMap.set(cid, {
            id: Number(r.group_id),
            name: r.group_name,
            commission_type: r.commission_type,
            minimum_units: Math.max(0, parseInt(r.minimum_units, 10) || 0),
            minimum_amount: round2(r.minimum_order_amount),
            minimum_order_amount: round2(r.minimum_order_amount),
            commission_value: round2(r.commission_value),
          });
        }
      }
    }
  }

  const { moduleEnabled, businessConfig } = await loadBusinessCommissionConfig(runner, businessId, locationId);
  return { moduleEnabled, productGroupMap, categoryGroupMap, businessConfig };
}

function normalizeUserMode(rawMode, staffPct) {
  const s = rawMode != null ? String(rawMode).trim().toLowerCase() : '';
  if (VALID_USER_MODES.has(s)) return s;
  return staffPct !== null ? 'user' : 'none';
}

function computeGroupItemCommission(group, qty, lineAmount) {
  return group.commission_type === 'Fixed'
    ? round2(group.commission_value * qty)
    : round2(lineAmount * (group.commission_value / 100));
}

/**
 * Calculates and atomically persists order commission onto `orders` and
 * `order_commissions` inside the caller's SQL transaction `conn`.
 *
 * Idempotent: returns immediately if `commission_calculated_at` or existing
 * `order_commissions` entries are already recorded for this order.
 */
async function calculateAndPersistOrderCommission(
  conn,
  { orderId, businessId, locationId = null, userId = null, username = null, orderTotal = null }
) {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  const numericOrderId = parseInt(orderId, 10);
  if (!conn || !cleanBiz || !Number.isFinite(numericOrderId) || numericOrderId <= 0) {
    return { calculated: false, skipped: true, reason: 'invalid_args' };
  }

  if (!(await tableExists(conn, 'order_commissions'))) {
    return { calculated: false, skipped: true, reason: 'schema_missing' };
  }

  // Lock the completed order row in `orders`
  const [ordRows] = await conn.execute(
    `SELECT id, business_id, location_id, order_status, grand_total, subtotal, user_id, username, commission_calculated_at
       FROM orders
      WHERE id = ? AND business_id = ?
      LIMIT 1 FOR UPDATE`,
    [numericOrderId, cleanBiz]
  );

  if (ordRows.length === 0) {
    return { calculated: false, skipped: true, reason: 'order_not_in_orders' };
  }

  const orderRec = ordRows[0];
  const resolvedLocationId =
    orderRec.location_id != null && Number.isFinite(Number(orderRec.location_id))
      ? Number(orderRec.location_id)
      : (locationId != null && Number.isFinite(Number(locationId)) ? Number(locationId) : null);

  if (orderRec.order_status !== 'Completed') {
    return { calculated: false, skipped: true, reason: 'not_completed' };
  }

  if (orderRec.commission_calculated_at !== null && orderRec.commission_calculated_at !== undefined) {
    return { calculated: false, skipped: true, reason: 'already_calculated' };
  }

  const [existingLedger] = await conn.execute(
    `SELECT id FROM order_commissions WHERE business_id = ? AND order_id = ? LIMIT 1`,
    [cleanBiz, numericOrderId]
  );
  if (existingLedger.length > 0) {
    return { calculated: false, skipped: true, reason: 'ledger_already_exists' };
  }

  const resolvedUserId =
    orderRec.user_id != null ? Number(orderRec.user_id) : (userId != null ? Number(userId) : null);
  let resolvedUsername = orderRec.username || username || null;
  let staffCommissionPct = null;
  let commissionMode = 'none';

  if (resolvedUserId != null && Number.isFinite(resolvedUserId)) {
    const hasUlLoc = resolvedLocationId != null && Number.isFinite(Number(resolvedLocationId)) && (await tableExists(conn, 'user_locations'));
    const ulOvJoin = hasUlLoc
      ? {
          joinSql: 'LEFT JOIN user_locations ul ON ul.user_id = u.id AND ul.location_id = ?',
          params: [Number(resolvedLocationId)],
        }
      : buildDefaultOverrideJoinSql('user_locations', 'user_id', 'u', 'ul', {});
    const [uRows] = await conn.execute(
      `SELECT u.id, u.username,
              ul.sales_commission_percentage AS sales_commission_percentage,
              COALESCE(ul.commission_mode, 'none') AS commission_mode
         FROM users u
         ${ulOvJoin.joinSql}
        WHERE u.id = ? AND u.business_id = ? LIMIT 1`,
      [...ulOvJoin.params, resolvedUserId, cleanBiz]
    );
    if (uRows.length > 0) {
      resolvedUsername = uRows[0].username || resolvedUsername;
      if (uRows[0].sales_commission_percentage !== null && uRows[0].sales_commission_percentage !== undefined) {
        const parsedStaffPct = parseFloat(uRows[0].sales_commission_percentage);
        if (Number.isFinite(parsedStaffPct) && parsedStaffPct >= 0) {
          staffCommissionPct = round2(parsedStaffPct);
        }
      }
      commissionMode = normalizeUserMode(uRows[0].commission_mode, staffCommissionPct);
    }
  }

  // Authoritative check against DB business/location toggle
  const { moduleEnabled, businessConfig } = await loadBusinessCommissionConfig(
    conn,
    cleanBiz,
    resolvedLocationId
  );
  if (!moduleEnabled || commissionMode === 'none') {
    await conn.execute(
      `UPDATE orders
          SET commission_type = NULL,
              commission_percentage = NULL,
              commission_amount = 0.00,
              commission_calculated_at = NOW()
        WHERE id = ? AND business_id = ?`,
      [numericOrderId, cleanBiz]
    );
    return {
      calculated: true,
      order_id: numericOrderId,
      business_id: cleanBiz,
      location_id: resolvedLocationId,
      user_id: resolvedUserId,
      commission_type: null,
      commission_percentage: null,
      commission_amount: 0,
    };
  }

  const orderTotalBasis = round2(
    Math.max(0, Number(orderTotal != null ? orderTotal : (orderRec.grand_total ?? orderRec.subtotal ?? 0)))
  );

  const allowUserAndGroup = commissionMode === 'user' || commissionMode === 'both';
  const allowBusinessRule = commissionMode === 'business' || commissionMode === 'both';

  const ledgerEntries = [];

  if (allowUserAndGroup) {
    const [itemRows] = await conn.execute(
      `SELECT oi.id AS order_item_id,
              oi.product_id,
              oi.product_name,
              oi.quantity,
              oi.price,
              oi.total,
              p.category_id,
              c.name AS category_name
         FROM order_items oi
         LEFT JOIN products p ON p.id = oi.product_id AND p.business_id = ?
         LEFT JOIN categories c ON c.id = p.category_id AND c.business_id = ?
        WHERE oi.order_id = ?
        ORDER BY oi.id ASC`,
      [cleanBiz, cleanBiz, numericOrderId]
    );

    const allowedGroupIds = await loadUserAssignedGroupIds(conn, cleanBiz, resolvedUserId, resolvedLocationId);
    const { productGroupMap, categoryGroupMap } = await loadActiveRulesForBusiness(
      conn,
      cleanBiz,
      allowedGroupIds,
      resolvedLocationId
    );

    const normalizedItems = itemRows.map((item) => {
      const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
      const lineAmount = round2(
        Math.max(0, item.total != null ? Number(item.total) : Number(item.price || 0) * qty)
      );
      return {
        order_item_id: item.order_item_id,
        product_id: item.product_id != null ? Number(item.product_id) : null,
        product_name: item.product_name || null,
        category_id: item.category_id != null ? Number(item.category_id) : null,
        category_name: item.category_name || null,
        qty,
        lineAmount,
      };
    });

    const claimedItemIds = new Set();

    // ─────────────────────────────────────────────────────────────────────────
    // Layer 1A: Product-Based Commission Groups (aggregated per group)
    // Both Minimum Units and Minimum Amount must be met across matching items.
    // Items in a group that fails either check remain unclaimed for Layer 1B.
    // ─────────────────────────────────────────────────────────────────────────
    if (productGroupMap.size > 0 && normalizedItems.length > 0) {
      const prodBuckets = new Map();
      for (const item of normalizedItems) {
        const prodGroup = item.product_id != null ? productGroupMap.get(item.product_id) : null;
        if (!prodGroup) continue;
        let bucket = prodBuckets.get(prodGroup.id);
        if (!bucket) {
          bucket = { group: prodGroup, totalUnits: 0, totalAmount: 0, items: [] };
          prodBuckets.set(prodGroup.id, bucket);
        }
        bucket.totalUnits += item.qty;
        bucket.totalAmount = round2(bucket.totalAmount + item.lineAmount);
        bucket.items.push(item);
      }

      for (const bucket of prodBuckets.values()) {
        const g = bucket.group;
        if (bucket.totalUnits < g.minimum_units || bucket.totalAmount < g.minimum_amount) {
          continue;
        }
        for (const item of bucket.items) {
          claimedItemIds.add(item.order_item_id);
          const earned = computeGroupItemCommission(g, item.qty, item.lineAmount);
          ledgerEntries.push({
            order_item_id: item.order_item_id,
            product_id: item.product_id,
            product_name: item.product_name,
            category_id: item.category_id,
            category_name: item.category_name,
            commission_group_id: g.id,
            group_name: g.name,
            rule_source: 'product_group',
            commission_type: g.commission_type,
            minimum_order_amount: g.minimum_amount,
            minimum_units: g.minimum_units,
            configured_value: g.commission_value,
            eligible_units: item.qty,
            eligible_amount: item.lineAmount,
            commission_amount: earned,
          });
        }
      }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Layer 1B: Category-Based Commission Groups (ONLY remaining unclaimed items)
    // Both Minimum Units and Minimum Amount must be met by remaining items.
    // ─────────────────────────────────────────────────────────────────────────
    if (categoryGroupMap.size > 0 && normalizedItems.length > 0) {
      const catBuckets = new Map();
      for (const item of normalizedItems) {
        if (claimedItemIds.has(item.order_item_id)) continue;
        const catGroup = item.category_id != null ? categoryGroupMap.get(item.category_id) : null;
        if (!catGroup) continue;
        let bucket = catBuckets.get(catGroup.id);
        if (!bucket) {
          bucket = { group: catGroup, totalUnits: 0, totalAmount: 0, items: [] };
          catBuckets.set(catGroup.id, bucket);
        }
        bucket.totalUnits += item.qty;
        bucket.totalAmount = round2(bucket.totalAmount + item.lineAmount);
        bucket.items.push(item);
      }

      for (const bucket of catBuckets.values()) {
        const g = bucket.group;
        if (bucket.totalUnits < g.minimum_units || bucket.totalAmount < g.minimum_amount) {
          continue;
        }
        for (const item of bucket.items) {
          claimedItemIds.add(item.order_item_id);
          const earned = computeGroupItemCommission(g, item.qty, item.lineAmount);
          ledgerEntries.push({
            order_item_id: item.order_item_id,
            product_id: item.product_id,
            product_name: item.product_name,
            category_id: item.category_id,
            category_name: item.category_name,
            commission_group_id: g.id,
            group_name: g.name,
            rule_source: 'category_group',
            commission_type: g.commission_type,
            minimum_order_amount: g.minimum_amount,
            minimum_units: g.minimum_units,
            configured_value: g.commission_value,
            eligible_units: item.qty,
            eligible_amount: item.lineAmount,
            commission_amount: earned,
          });
        }
      }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Layer 2: User-Based Commission Percentage (unclaimed items fallback)
    // ─────────────────────────────────────────────────────────────────────────
    if (staffCommissionPct !== null) {
      const remainingItems = normalizedItems.filter((item) => !claimedItemIds.has(item.order_item_id));
      if (normalizedItems.length > 0) {
        for (const item of remainingItems) {
          const earned = round2(item.lineAmount * (staffCommissionPct / 100));
          ledgerEntries.push({
            order_item_id: item.order_item_id,
            product_id: item.product_id,
            product_name: item.product_name,
            category_id: item.category_id,
            category_name: item.category_name,
            commission_group_id: null,
            group_name: null,
            rule_source: 'staff_user',
            commission_type: 'Percentage',
            minimum_order_amount: 0.0,
            minimum_units: 0,
            configured_value: staffCommissionPct,
            eligible_units: item.qty,
            eligible_amount: item.lineAmount,
            commission_amount: earned,
          });
        }
      } else if (orderTotalBasis > 0) {
        const earned = round2(orderTotalBasis * (staffCommissionPct / 100));
        ledgerEntries.push({
          order_item_id: null,
          product_id: null,
          product_name: null,
          category_id: null,
          category_name: null,
          commission_group_id: null,
          group_name: null,
          rule_source: 'staff_user',
          commission_type: 'Percentage',
          minimum_order_amount: 0.0,
          minimum_units: 0,
          configured_value: staffCommissionPct,
          eligible_units: 0,
          eligible_amount: orderTotalBasis,
          commission_amount: earned,
        });
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Layer 3: Business Sales Commission Configuration (ALWAYS independent)
  // Applied whenever businessConfig is Active (type != 'None') and user's
  // commission_mode allows Business Commission ('business' or 'both').
  // ───────────────────────────────────────────────────────────────────────────
  let evaluatedBusinessType = null;
  let evaluatedBusinessPct = null;

  if (allowBusinessRule && businessConfig) {
    const meetsBizMin = orderTotalBasis >= businessConfig.minimum_order_amount;
    if (businessConfig.commission_type === 'Fixed') {
      evaluatedBusinessType = 'Fixed';
      const earned = meetsBizMin ? round2(businessConfig.fixed_commission_amount) : 0;
      if (earned > 0 || ledgerEntries.length === 0) {
        ledgerEntries.push({
          order_item_id: null,
          product_id: null,
          product_name: null,
          category_id: null,
          category_name: null,
          commission_group_id: null,
          group_name: null,
          rule_source: 'business_config',
          commission_type: 'Fixed',
          minimum_order_amount: businessConfig.minimum_order_amount,
          minimum_units: 0,
          configured_value: businessConfig.fixed_commission_amount,
          eligible_units: 0,
          eligible_amount: orderTotalBasis,
          commission_amount: earned,
        });
      }
    } else if (businessConfig.commission_type === 'Percentage') {
      evaluatedBusinessType = 'Percentage';
      evaluatedBusinessPct = businessConfig.commission_percentage;
      const earned = meetsBizMin
        ? round2(orderTotalBasis * (businessConfig.commission_percentage / 100))
        : 0;
      if (earned > 0 || ledgerEntries.length === 0) {
        ledgerEntries.push({
          order_item_id: null,
          product_id: null,
          product_name: null,
          category_id: null,
          category_name: null,
          commission_group_id: null,
          group_name: null,
          rule_source: 'business_config',
          commission_type: 'Percentage',
          minimum_order_amount: businessConfig.minimum_order_amount,
          minimum_units: 0,
          configured_value: businessConfig.commission_percentage,
          eligible_units: 0,
          eligible_amount: orderTotalBasis,
          commission_amount: earned,
        });
      }
    }
  }

  // Persist immutable ledger snapshots (skipping zero-amount non-business lines)
  for (const entry of ledgerEntries) {
    if (entry.commission_amount <= 0 && entry.rule_source !== 'business_config') {
      continue;
    }
    await conn.execute(
      `INSERT INTO order_commissions
         (business_id, order_id, order_item_id, user_id, username,
          product_id, product_name, category_id, category_name,
          commission_group_id, group_name, rule_source, commission_type,
          minimum_order_amount, minimum_units, configured_value,
          eligible_units, eligible_amount, commission_amount, location_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cleanBiz,
        numericOrderId,
        entry.order_item_id,
        resolvedUserId,
        resolvedUsername,
        entry.product_id,
        entry.product_name,
        entry.category_id,
        entry.category_name,
        entry.commission_group_id,
        entry.group_name,
        entry.rule_source,
        entry.commission_type,
        entry.minimum_order_amount,
        entry.minimum_units || 0,
        entry.configured_value,
        entry.eligible_units || 0,
        entry.eligible_amount,
        entry.commission_amount,
        resolvedLocationId,
      ]
    );
  }

  // Compute order-level summary columns
  const totalCommissionAmount = round2(
    ledgerEntries.reduce((sum, e) => sum + Number(e.commission_amount || 0), 0)
  );
  const activeEntries = ledgerEntries.filter((e) => e.commission_amount > 0);
  let summaryType = null;
  let summaryPercentage = null;

  if (activeEntries.length > 0) {
    const distinctTypes = new Set(activeEntries.map((e) => e.commission_type));
    if (distinctTypes.size === 1) {
      const onlyType = activeEntries[0].commission_type;
      if (onlyType === 'Fixed') {
        const distinctSources = new Set(activeEntries.map((e) => e.rule_source));
        summaryType = distinctSources.size > 1 ? 'Mixed' : 'Fixed';
        summaryPercentage = null;
      } else {
        const distinctRates = new Set(activeEntries.map((e) => round2(e.configured_value)));
        const distinctSources = new Set(activeEntries.map((e) => e.rule_source));
        if (distinctRates.size === 1 && distinctSources.size === 1) {
          summaryType = 'Percentage';
          summaryPercentage = round2(activeEntries[0].configured_value);
        } else {
          summaryType = 'Mixed';
          summaryPercentage = null;
        }
      }
    } else {
      summaryType = 'Mixed';
      summaryPercentage = null;
    }
  } else if (evaluatedBusinessType) {
    summaryType = evaluatedBusinessType;
    summaryPercentage = evaluatedBusinessType === 'Percentage' ? evaluatedBusinessPct : null;
  } else if (allowUserAndGroup && staffCommissionPct !== null) {
    summaryType = 'Percentage';
    summaryPercentage = staffCommissionPct;
  }

  await conn.execute(
    `UPDATE orders
        SET commission_type = ?,
            commission_percentage = ?,
            commission_amount = ?,
            commission_calculated_at = NOW()
      WHERE id = ? AND business_id = ?`,
    [summaryType, summaryPercentage, totalCommissionAmount, numericOrderId, cleanBiz]
  );

  return {
    calculated: true,
    order_id: numericOrderId,
    business_id: cleanBiz,
    location_id: resolvedLocationId,
    user_id: resolvedUserId,
    commission_mode: commissionMode,
    commission_type: summaryType,
    commission_percentage: summaryPercentage,
    commission_amount: totalCommissionAmount,
  };
}

module.exports = {
  parseCommissionEnabledFlag,
  isSalesCommissionModuleEnabled,
  deactivateSalesCommissionConfig,
  isCommissionEnabledInDb,
  calculateAndPersistOrderCommission,
  loadActiveRulesForBusiness,
  resetTableExistsCache,
};
