const db = require('../config/db');

/**
 * Terminal-Based Product Synchronization Tracker.
 *
 * Uses the normalized `product_sync_tracking` table (one row per
 * `(business_id, product_id, terminal_id)`) as the source of truth for which
 * registered POS terminals have pending product changes (`created`, `updated`,
 * `deleted`) to synchronize incrementally into their local SQLite databases.
 *
 * Design guarantees:
 * - Multiple updates to the same product upsert cleanly without losing any
 *   pending terminal IDs (`ON DUPLICATE KEY UPDATE`).
 * - Incremental delta sync fetches ONLY the changed product IDs for the
 *   requesting terminal (`created`/`updated` → upsert; `deleted` → remove).
 * - Acknowledging sync for one terminal deletes ONLY that terminal's rows
 *   (and optionally only rows updated at/before the delta snapshot timestamp),
 *   never affecting any other terminal or concurrent newer updates.
 * - Once all terminals have acknowledged a product, zero rows remain for that
 *   product (automatic cleanup).
 */

const VALID_CHANGE_TYPES = ['created', 'updated', 'deleted'];

function parseTerminalId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function normalizeChangeType(value) {
  return VALID_CHANGE_TYPES.includes(value) ? value : 'updated';
}

/**
 * Resolve business_id from explicit value, authenticated user, or by looking
 * up the terminal record in `terminals`.
 */
async function resolveBusinessIdForTerminal(terminalId, explicitBusinessId, runner = db) {
  const tid = parseTerminalId(terminalId);
  if (explicitBusinessId && String(explicitBusinessId).trim() !== '') {
    return String(explicitBusinessId).trim();
  }
  if (tid) {
    try {
      const [rows] = await runner.execute(
        'SELECT business_id FROM terminals WHERE id = ? LIMIT 1',
        [tid]
      );
      if (rows.length > 0 && rows[0].business_id) {
        return String(rows[0].business_id).trim();
      }
    } catch (_) {}
  }
  try {
    const [bizRows] = await runner.execute(
      "SELECT business_id FROM terminals WHERE (status = 'Active' OR status IS NULL) AND business_id IS NOT NULL AND TRIM(business_id) <> '' LIMIT 1"
    );
    if (bizRows.length > 0 && bizRows[0].business_id) {
      return String(bizRows[0].business_id).trim();
    }
  } catch (_) {}
  return null;
}

async function resolveLocationForTerminal(terminalId, runner = db) {
  const tid = parseTerminalId(terminalId);
  if (!tid) return null;
  try {
    const [rows] = await runner.execute(
      'SELECT location_id FROM terminals WHERE id = ? LIMIT 1',
      [tid]
    );
    const lid = rows[0]?.location_id ? parseInt(rows[0].location_id, 10) : null;
    return Number.isFinite(lid) && lid > 0 ? lid : null;
  } catch (_) {
    return null;
  }
}

async function resolveLocationIdsForSyncEntity(entityType, entityId, runner = db) {
  const mapDef =
    entityType === 'modifier'
      ? { table: 'modifier_locations', col: 'modifier_id' }
      : entityType === 'modifier_set'
        ? { table: 'modifier_set_locations', col: 'modifier_set_id' }
        : { table: 'product_locations', col: 'product_id' };
  try {
    const [rows] = await runner.execute(
      `SELECT location_id FROM \`${mapDef.table}\` WHERE \`${mapDef.col}\` = ?`,
      [entityId]
    );
    return rows.map((r) => parseInt(r.location_id, 10)).filter((n) => Number.isFinite(n) && n > 0);
  } catch (_) {
    return [];
  }
}

/**
 * Mark a product as having pending changes for registered Active terminals
 * of a business. Called whenever a product is created, updated, stock-adjusted,
 * stock-status-toggled, or deleted from either the Admin Panel or Primary POS.
 *
 * When [excludeTerminalId] is provided (e.g., changes originating from the
 * Primary POS), that terminal's ID is NOT inserted into `product_sync_tracking`
 * while all other active terminals (Sub-Terminals) are marked pending.
 */
function normalizeEntityType(raw) {
  const s = String(raw || 'product').trim().toLowerCase();
  if (s === 'modifier') return 'modifier';
  if (s === 'modifier_set') return 'modifier_set';
  return 'product';
}

/**
 * Mark one or more catalog entities (products, modifiers, modifier_sets) as
 * pending sync across all Active terminals of `businessId` (excluding
 * `excludeTerminalId` if specified).
 */
async function markEntitiesUpdatedForAllTerminals(
  entities = [],
  businessId = null,
  { excludeTerminalId = null, locationIds = null } = {}
) {
  const cleanEntities = [];
  const seen = new Set();
  for (const item of Array.isArray(entities) ? entities : []) {
    const entityType = normalizeEntityType(item?.entityType ?? item?.entity_type);
    const entityId = parseInt(item?.entityId ?? item?.entity_id ?? item?.id, 10);
    if (!Number.isFinite(entityId) || entityId <= 0) continue;
    const changeType = normalizeChangeType(item?.changeType ?? item?.change_type);
    const itemLocIds = Array.isArray(item?.locationIds)
      ? item.locationIds.map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n > 0)
      : null;
    const key = `${entityType}:${entityId}:${changeType}`;
    if (!seen.has(key)) {
      seen.add(key);
      cleanEntities.push({ entityType, entityId, changeType, locationIds: itemLocIds });
    }
  }
  if (cleanEntities.length === 0) return { terminalIds: [], businessId: null };

  const explicitBizId =
    businessId !== undefined && businessId !== null && String(businessId).trim() !== ''
      ? String(businessId).trim()
      : null;
  const excludeTid = parseTerminalId(excludeTerminalId);
  const overrideLocIds = Array.isArray(locationIds)
    ? [...new Set(locationIds.map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n > 0))]
    : null;
  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    // Resolve authoritative business_id from explicit param -> entity table -> terminal
    let bId = explicitBizId;
    if (!bId) {
      const first = cleanEntities[0];
      const table =
        first.entityType === 'modifier'
          ? 'modifiers'
          : first.entityType === 'modifier_set'
            ? 'modifier_sets'
            : 'products';
      try {
        const [entRows] = await conn.execute(
          `SELECT business_id FROM \`${table}\` WHERE id = ? LIMIT 1`,
          [first.entityId]
        );
        if (entRows.length > 0 && entRows[0].business_id) {
          bId = String(entRows[0].business_id).trim();
        }
      } catch (_) {}
    }
    if (!bId) {
      bId = await resolveBusinessIdForTerminal(excludeTid, explicitBizId, conn);
    }

    const fetchActiveTerminals = async (targetBizId) => {
      if (!targetBizId) return [];
      const termSql = excludeTid
        ? `SELECT id, location_id
             FROM terminals
            WHERE business_id = ?
              AND (status = 'Active' OR status IS NULL)
              AND id <> ?`
        : `SELECT id, location_id
             FROM terminals
            WHERE business_id = ?
              AND (status = 'Active' OR status IS NULL)`;
      const termParams = excludeTid ? [targetBizId, excludeTid] : [targetBizId];
      const [rows] = await conn.execute(termSql, termParams);
      return rows;
    };

    let terminals = bId ? await fetchActiveTerminals(bId) : [];

    if (terminals.length === 0 && !explicitBizId && !excludeTid) {
      const [bizRows] = await conn.execute(
        `SELECT DISTINCT business_id
           FROM terminals
          WHERE (status = 'Active' OR status IS NULL)
            AND business_id IS NOT NULL
            AND TRIM(business_id) <> ''`
      );
      if (bizRows.length === 1 && bizRows[0].business_id) {
        bId = String(bizRows[0].business_id).trim();
        terminals = await fetchActiveTerminals(bId);
      }
    }

    const terminalIdsSet = new Set();

    if (terminals.length > 0 && bId) {
      const rowSql = [];
      const values = [];
      for (const ent of cleanEntities) {
        const explicitLocs = ent.locationIds ?? overrideLocIds;
        if (Array.isArray(explicitLocs) && explicitLocs.length === 0) {
          continue;
        }
        const targetLocs = explicitLocs
          ? explicitLocs
          : await resolveLocationIdsForSyncEntity(ent.entityType, ent.entityId, conn);
        const targetLocSet = targetLocs && targetLocs.length > 0 ? new Set(targetLocs) : null;

        for (const t of terminals) {
          const tid = parseInt(t.id, 10);
          const tLocId = t.location_id ? parseInt(t.location_id, 10) : null;
          if (!Number.isFinite(tid) || tid <= 0) continue;
          if (targetLocSet && tLocId && !targetLocSet.has(tLocId)) continue;

          terminalIdsSet.add(tid);
          rowSql.push('(?, ?, ?, ?, ?, ?, ?, ?)');
          values.push(
            bId,
            tLocId,
            ent.entityType,
            ent.entityId,
            ent.entityType === 'product' ? ent.entityId : null,
            tid,
            ent.changeType,
            'pending'
          );
        }
      }

      // Batch in chunks to avoid hitting max placeholders on large product lists
      const maxRowsPerBatch = 350;
      for (let i = 0; i < rowSql.length; i += maxRowsPerBatch) {
        const chunkSql = rowSql.slice(i, i + maxRowsPerBatch);
        const chunkVals = values.slice(i * 8, (i + maxRowsPerBatch) * 8);
        await conn.execute(
          `INSERT INTO product_sync_tracking
             (business_id, location_id, entity_type, entity_id, product_id, terminal_id, change_type, sync_status)
           VALUES ${chunkSql.join(', ')}
           ON DUPLICATE KEY UPDATE
             location_id = COALESCE(VALUES(location_id), location_id),
             product_id  = VALUES(product_id),
             change_type = VALUES(change_type),
             sync_status = 'pending',
             updated_at  = CURRENT_TIMESTAMP`,
          chunkVals
        );
      }
    }

    const terminalIds = Array.from(terminalIdsSet);

    await conn.commit();
    return {
      terminalIds,
      excludedTerminalId: excludeTid,
      businessId: bId,
      changeType: cleanEntities[0].changeType,
      entitiesCount: cleanEntities.length,
    };
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (_) {}
    }
    console.error('⚠️  markEntitiesUpdatedForAllTerminals failed:', error.message);
    return { terminalIds: [], businessId: explicitBizId || null, error: error.message };
  } finally {
    if (conn) conn.release();
  }
}

async function markProductUpdatedForAllTerminals(
  productId,
  businessId = null,
  changeType = 'updated',
  { excludeTerminalId = null, locationIds = null } = {}
) {
  return markEntitiesUpdatedForAllTerminals(
    [{ entityType: 'product', entityId: productId, changeType, locationIds }],
    businessId,
    { excludeTerminalId, locationIds }
  );
}

/**
 * Check whether a specific terminal or business has any pending updates across
 * products, modifiers, and modifier sets.
 */
async function getPendingSyncForTerminal(terminalId, businessId = null, runner = db, { locationId = null } = {}) {
  const tid = parseTerminalId(terminalId);
  const locId = locationId ? parseInt(locationId, 10) : null;
  const bId = await resolveBusinessIdForTerminal(tid, businessId, runner);
  if (!bId) {
    return {
      terminal_id: tid,
      business_id: null,
      sync_required: false,
      pending_count: 0,
      pending_product_ids: [],
      pending_modifier_ids: [],
      pending_modifier_set_ids: [],
    };
  }

  try {
    let rows;
    if (tid) {
      const [r] = await runner.execute(
        `SELECT COALESCE(entity_type, 'product') AS entity_type,
                COALESCE(NULLIF(entity_id, 0), product_id) AS entity_id,
                change_type
           FROM product_sync_tracking
          WHERE business_id = ?
            AND terminal_id = ?
            AND sync_status = 'pending'
          ORDER BY updated_at DESC, entity_id ASC`,
        [bId, tid]
      );
      rows = r;
    } else if (Number.isFinite(locId) && locId > 0) {
      const [r] = await runner.execute(
        `SELECT COALESCE(entity_type, 'product') AS entity_type,
                COALESCE(NULLIF(entity_id, 0), product_id) AS entity_id,
                change_type
           FROM product_sync_tracking
          WHERE business_id = ?
            AND location_id = ?
            AND sync_status = 'pending'
          ORDER BY updated_at DESC, entity_id ASC`,
        [bId, locId]
      );
      rows = r;
    } else {
      const [r] = await runner.execute(
        `SELECT COALESCE(entity_type, 'product') AS entity_type,
                COALESCE(NULLIF(entity_id, 0), product_id) AS entity_id,
                change_type
           FROM product_sync_tracking
          WHERE business_id = ?
            AND sync_status = 'pending'
          ORDER BY updated_at DESC, entity_id ASC`,
        [bId]
      );
      rows = r;
    }

    const productIdSet = new Set();
    const modifierIdSet = new Set();
    const modifierSetIdSet = new Set();

    for (const r of rows) {
      const id = parseInt(r.entity_id, 10);
      if (!Number.isFinite(id) || id <= 0) continue;
      const type = normalizeEntityType(r.entity_type);
      if (type === 'modifier') modifierIdSet.add(id);
      else if (type === 'modifier_set') modifierSetIdSet.add(id);
      else productIdSet.add(id);
    }

    const pendingProductIds = Array.from(productIdSet);
    const pendingModifierIds = Array.from(modifierIdSet);
    const pendingModifierSetIds = Array.from(modifierSetIdSet);
    const totalPending =
      pendingProductIds.length + pendingModifierIds.length + pendingModifierSetIds.length;

    return {
      terminal_id: tid,
      business_id: bId,
      sync_required: totalPending > 0,
      pending_count: totalPending,
      pending_product_ids: pendingProductIds,
      pending_modifier_ids: pendingModifierIds,
      pending_modifier_set_ids: pendingModifierSetIds,
    };
  } catch (error) {
    console.error('⚠️  getPendingSyncForTerminal failed:', error.message);
    return {
      terminal_id: tid,
      business_id: bId,
      sync_required: false,
      pending_count: 0,
      pending_product_ids: [],
      pending_modifier_ids: [],
      pending_modifier_set_ids: [],
    };
  }
}

/**
 * Return the pending incremental delta (upsert IDs vs deleted IDs + server
 * snapshot timestamp) across products, modifiers, and modifier sets.
 */
async function getPendingDeltaForTerminal(terminalId, businessId = null, runner = db) {
  const tid = parseTerminalId(terminalId);
  const bId = await resolveBusinessIdForTerminal(tid, businessId, runner);
  if (!bId) {
    return {
      terminal_id: tid,
      business_id: null,
      server_time: null,
      upsert_product_ids: [],
      deleted_product_ids: [],
      all_product_ids: [],
      upsert_modifier_ids: [],
      deleted_modifier_ids: [],
      all_modifier_ids: [],
      upsert_modifier_set_ids: [],
      deleted_modifier_set_ids: [],
      all_modifier_set_ids: [],
    };
  }

  const [timeRows] = await runner.execute(
    "SELECT DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s') AS server_time"
  );
  const serverTime = timeRows[0]?.server_time || null;

  let rows;
  if (tid) {
    const [r] = await runner.execute(
      `SELECT COALESCE(entity_type, 'product') AS entity_type,
              COALESCE(NULLIF(entity_id, 0), product_id) AS entity_id,
              change_type
         FROM product_sync_tracking
        WHERE business_id = ?
          AND terminal_id = ?
          AND sync_status = 'pending'
        ORDER BY updated_at ASC, entity_id ASC`,
      [bId, tid]
    );
    rows = r;
  } else {
    const [r] = await runner.execute(
      `SELECT COALESCE(entity_type, 'product') AS entity_type,
              COALESCE(NULLIF(entity_id, 0), product_id) AS entity_id,
              change_type
         FROM product_sync_tracking
        WHERE business_id = ?
          AND sync_status = 'pending'
        ORDER BY updated_at ASC, entity_id ASC`,
      [bId]
    );
    rows = r;
  }

  // Deduplicate keeping the latest change_type per (entity_type, entity_id)
  const latestByKey = new Map();
  for (const row of rows) {
    const entityId = parseInt(row.entity_id, 10);
    if (!Number.isFinite(entityId) || entityId <= 0) continue;
    const entityType = normalizeEntityType(row.entity_type);
    latestByKey.set(`${entityType}:${entityId}`, {
      entityType,
      entityId,
      changeType: row.change_type,
    });
  }

  const upsertProductIds = [];
  const deletedProductIds = [];
  const allProductIds = [];
  const upsertModifierIds = [];
  const deletedModifierIds = [];
  const allModifierIds = [];
  const upsertModifierSetIds = [];
  const deletedModifierSetIds = [];
  const allModifierSetIds = [];

  for (const entry of latestByKey.values()) {
    const isDel = entry.changeType === 'deleted';
    if (entry.entityType === 'modifier') {
      allModifierIds.push(entry.entityId);
      if (isDel) deletedModifierIds.push(entry.entityId);
      else upsertModifierIds.push(entry.entityId);
    } else if (entry.entityType === 'modifier_set') {
      allModifierSetIds.push(entry.entityId);
      if (isDel) deletedModifierSetIds.push(entry.entityId);
      else upsertModifierSetIds.push(entry.entityId);
    } else {
      allProductIds.push(entry.entityId);
      if (isDel) deletedProductIds.push(entry.entityId);
      else upsertProductIds.push(entry.entityId);
    }
  }

  return {
    terminal_id: tid,
    business_id: bId,
    server_time: serverTime,
    upsert_product_ids: upsertProductIds,
    deleted_product_ids: deletedProductIds,
    all_product_ids: allProductIds,
    upsert_modifier_ids: upsertModifierIds,
    deleted_modifier_ids: deletedModifierIds,
    all_modifier_ids: allModifierIds,
    upsert_modifier_set_ids: upsertModifierSetIds,
    deleted_modifier_set_ids: deletedModifierSetIds,
    all_modifier_set_ids: allModifierSetIds,
  };
}

/**
 * Remove pending rows from `product_sync_tracking` after
 * the client confirms both API fetch AND local SQLite update succeeded.
 */
async function acknowledgeTerminalSync(
  terminalId,
  businessId = null,
  { productIds = null, modifierIds = null, modifierSetIds = null, syncedBefore = null } = {}
) {
  const tid = parseTerminalId(terminalId);

  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    const bId = await resolveBusinessIdForTerminal(tid, businessId, conn);
    if (!bId) {
      await conn.rollback();
      return { success: false, message: 'Valid terminal_id or business_id is required.', cleared_count: 0 };
    }

    const clauses = ['business_id = ?'];
    const params = [bId];
    if (tid) {
      clauses.push('terminal_id = ?');
      params.push(tid);
    }

    const hasExplicitFilter =
      Array.isArray(productIds) || Array.isArray(modifierIds) || Array.isArray(modifierSetIds);

    if (hasExplicitFilter) {
      const entityClauses = [];
      const addEntityFilter = (type, arr) => {
        if (!Array.isArray(arr) || arr.length === 0) return;
        const cleanIds = arr
          .map((id) => parseInt(id, 10))
          .filter((id) => Number.isFinite(id) && id > 0);
        if (cleanIds.length === 0) return;
        entityClauses.push(
          `(entity_type = ? AND entity_id IN (${cleanIds.map(() => '?').join(', ')}))`
        );
        params.push(type, ...cleanIds);
      };

      addEntityFilter('product', productIds);
      addEntityFilter('modifier', modifierIds);
      addEntityFilter('modifier_set', modifierSetIds);

      if (entityClauses.length === 0) {
        await conn.commit();
        return { success: true, terminal_id: tid, business_id: bId, cleared_count: 0 };
      }

      clauses.push(`(${entityClauses.join(' OR ')})`);
    }

    if (syncedBefore && String(syncedBefore).trim() !== '') {
      clauses.push('updated_at <= ?');
      params.push(String(syncedBefore).trim());
    }

    const [result] = await conn.execute(
      `DELETE FROM product_sync_tracking WHERE ${clauses.join(' AND ')}`,
      params
    );

    await conn.commit();
    return {
      success: true,
      terminal_id: tid,
      business_id: bId,
      cleared_count: result?.affectedRows || 0,
    };
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (_) {}
    }
    console.error('⚠️  acknowledgeTerminalSync failed:', error.message);
    return { success: false, message: error.message, cleared_count: 0 };
  } finally {
    if (conn) conn.release();
  }
}

/**
 * Clean up tracking rows when a terminal is deleted from the Admin Panel.
 * Accepts an optional transaction connection [runner]. Since `terminals.id`
 * is globally unique, deletes all rows for that terminal_id.
 */
async function cleanupDeletedTerminal(terminalId, businessId = null, runner = db) {
  const tid = parseTerminalId(terminalId);
  if (!tid) return 0;
  try {
    const [result] = await runner.execute(
      'DELETE FROM product_sync_tracking WHERE terminal_id = ?',
      [tid]
    );
    return result?.affectedRows || 0;
  } catch (error) {
    console.error('⚠️  cleanupDeletedTerminal failed:', error.message);
    if (runner !== db) throw error;
    return 0;
  }
}

module.exports = {
  parseTerminalId,
  resolveBusinessIdForTerminal,
  resolveLocationForTerminal,
  markProductUpdatedForAllTerminals,
  markEntitiesUpdatedForAllTerminals,
  getPendingSyncForTerminal,
  getPendingDeltaForTerminal,
  acknowledgeTerminalSync,
  cleanupDeletedTerminal,
};
