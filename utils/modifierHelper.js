const db = require('../config/db');
const {
  buildDefaultOverrideJoinSql,
  hydrateLocationsMap,
  hydrateLocationOverridesMap,
  syncEntityLocations,
} = require('./locationValidator');

const MODIFIER_OVERRIDE_COLS = ['price', 'status'];
const MODIFIER_SET_OVERRIDE_COLS = ['min_selection', 'max_selection', 'status'];

function roundMoney(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round((n + (n >= 0 ? 1e-9 : -1e-9)) * 100) / 100;
  return r === 0 ? 0 : r;
}

/**
 * Distributes `targetUnitPrice` proportionally across `originalBasePrice` and
 * every modifier in `resolvedModifiers`, absorbing any 1-paisa rounding
 * remainder into the base price (or largest qty=1 modifier when base is 0)
 * so `basePrice + sum(unit_price * quantity) === targetUnitPrice`.
 */
function allocateProportionalItemPrice({
  originalBasePrice = 0,
  resolvedModifiers = [],
  targetUnitPrice = 0,
} = {}) {
  const base0 = Number.isFinite(Number(originalBasePrice)) && Number(originalBasePrice) > 0
    ? roundMoney(originalBasePrice)
    : 0;
  const target = Number.isFinite(Number(targetUnitPrice)) && Number(targetUnitPrice) > 0
    ? roundMoney(targetUnitPrice)
    : 0;
  const mods = Array.isArray(resolvedModifiers) ? resolvedModifiers : [];
  const safeQtys = mods.map((m) => Math.max(1, parseInt(m?.quantity, 10) || 1));
  const safeUnits0 = mods.map((m) => {
    const raw = Number(m?.unit_price);
    return Number.isFinite(raw) && raw > 0 ? roundMoney(raw) : 0;
  });

  if (target <= 0) {
    return {
      basePrice: 0,
      modifierUnitPrices: mods.map(() => 0),
      modifiersTotal: 0,
      unitTotal: 0,
      ratio: 0,
    };
  }

  let modsSum0 = 0;
  for (let i = 0; i < mods.length; i += 1) {
    modsSum0 = roundMoney(modsSum0 + roundMoney(safeUnits0[i] * safeQtys[i]));
  }
  const total0 = roundMoney(base0 + modsSum0);

  if (total0 <= 0) {
    return {
      basePrice: target,
      modifierUnitPrices: mods.map(() => 0),
      modifiersTotal: 0,
      unitTotal: target,
      ratio: 0,
    };
  }

  const ratio = target / total0;
  let base1 = roundMoney(base0 * ratio);
  const modUnits1 = safeUnits0.map((u) => roundMoney(u * ratio));

  const computeModsSum = (units) => {
    let sum = 0;
    for (let i = 0; i < units.length; i += 1) {
      sum = roundMoney(sum + roundMoney(units[i] * safeQtys[i]));
    }
    return sum;
  };

  let modsSum1 = computeModsSum(modUnits1);
  const diff = roundMoney(target - roundMoney(base1 + modsSum1));

  if (Math.abs(diff) >= 0.005) {
    if (base0 > 0 && roundMoney(base1 + diff) >= 0) {
      base1 = roundMoney(base1 + diff);
    } else {
      let bestIdx = -1;
      let bestAmount = -1;
      for (let i = 0; i < modUnits1.length; i += 1) {
        if (safeQtys[i] !== 1) continue;
        const candidate = roundMoney(modUnits1[i] + diff);
        if (candidate < 0) continue;
        if (modUnits1[i] > bestAmount) {
          bestAmount = modUnits1[i];
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        modUnits1[bestIdx] = roundMoney(modUnits1[bestIdx] + diff);
        modsSum1 = computeModsSum(modUnits1);
      } else if (roundMoney(base1 + diff) >= 0) {
        base1 = roundMoney(base1 + diff);
      }
    }
  }

  return {
    basePrice: base1,
    modifierUnitPrices: modUnits1,
    modifiersTotal: modsSum1,
    unitTotal: roundMoney(base1 + modsSum1),
    ratio,
  };
}

/**
 * Rewrites inline `(+₹5.00)` / `(+Rs 5.00)` modifier price tags inside a
 * multiline `product_name` string so legacy single-string views stay aligned
 * with proportionally adjusted `resolved_modifiers`.
 */
function rewriteOrderItemNameModifierPrices(productName, resolvedModifiers = []) {
  const text = String(productName || '');
  if (!text.includes('\n') || !Array.isArray(resolvedModifiers) || resolvedModifiers.length === 0) {
    return text;
  }
  const priceTagRe = /\s*\(\+\s*([^\d\s)]*)\s*\d+(?:,\d{3})*(?:\.\d+)?\s*\)\s*$/;
  const lines = text.split(/\r?\n/);
  const used = new Set();

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('>')) continue;
    const match = line.match(priceTagRe);
    if (!match) continue;
    const currencyPrefix = (match[1] || '₹').trim() || '₹';
    const stripped = trimmed.replace(priceTagRe, '').replace(/^[•*]\s*/, '').trim();
    const cleanedName = stripped
      .replace(/\s*\(x\d+\)\s*$/i, '')
      .replace(/\s+x\d+\s*$/i, '')
      .trim()
      .toLowerCase();

    const mIdx = resolvedModifiers.findIndex((m, idx) => {
      if (used.has(idx)) return false;
      return String(m?.modifier_name || '').trim().toLowerCase() === cleanedName;
    });
    if (mIdx < 0) continue;
    used.add(mIdx);

    const mod = resolvedModifiers[mIdx];
    const qty = Math.max(1, parseInt(mod.quantity, 10) || 1);
    const totalPerParent = roundMoney(roundMoney(mod.unit_price) * qty);
    const basePart = line.replace(priceTagRe, '');
    lines[i] = totalPerParent > 0
      ? `${basePart} (+${currencyPrefix}${totalPerParent.toFixed(2)})`
      : basePart;
  }
  return lines.join('\n');
}

function normalizeStatus(status) {
  if (typeof status === 'string' && status.trim().toLowerCase() === 'inactive') {
    return 'Inactive';
  }
  return 'Active';
}

function parsePositiveInt(raw) {
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parsePositiveIntArray(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of input) {
    const id = parseInt(raw, 10);
    if (Number.isFinite(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function formatModifierRow(row, locs = []) {
  return {
    id: Number(row.id),
    business_id: String(row.business_id),
    location_id: locs[0]?.id || null,
    location_ids: locs.map((l) => l.id),
    locations: locs,
    name: String(row.name || '').trim(),
    price: roundMoney(row.price),
    status: row.status === 'Inactive' ? 'Inactive' : 'Active',
    is_deleted: Number(row.is_deleted || 0),
    modifier_set_count: row.modifier_set_count !== undefined ? Number(row.modifier_set_count) : undefined,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  };
}

function validateModifierPayload({ name, price, status }) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName) {
    return { error: 'Modifier name is required.' };
  }
  if (cleanName.length > 150) {
    return { error: 'Modifier name cannot exceed 150 characters.' };
  }

  const parsedPrice = Number(price);
  if (price === undefined || price === null || price === '' || !Number.isFinite(parsedPrice) || parsedPrice < 0) {
    return { error: 'Modifier price must be a non-negative number.' };
  }

  return {
    value: {
      name: cleanName,
      price: roundMoney(parsedPrice),
      status: normalizeStatus(status),
    },
  };
}

function validateModifierSetPayload({
  name,
  min_selection,
  max_selection,
  product_ids,
  modifier_ids,
  status,
}) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName) {
    return { error: 'Modifier Set name is required.' };
  }
  if (cleanName.length > 150) {
    return { error: 'Modifier Set name cannot exceed 150 characters.' };
  }

  const minSel = min_selection === undefined || min_selection === null || min_selection === ''
    ? 0
    : Number(min_selection);
  const maxSel = max_selection === undefined || max_selection === null || max_selection === ''
    ? 1
    : Number(max_selection);

  if (!Number.isInteger(minSel) || minSel < 0) {
    return { error: 'Minimum selection must be a whole number >= 0.' };
  }
  if (!Number.isInteger(maxSel) || maxSel < 1) {
    return { error: 'Maximum selection must be a whole number >= 1.' };
  }
  if (minSel > maxSel) {
    return { error: 'Minimum selection cannot exceed Maximum selection.' };
  }

  const cleanProductIds = parsePositiveIntArray(product_ids);
  const cleanModifierIds = parsePositiveIntArray(modifier_ids);

  if (cleanModifierIds.length === 0) {
    return { error: 'Please select at least 1 modifier for this Modifier Set.' };
  }

  return {
    value: {
      name: cleanName,
      min_selection: minSel,
      max_selection: maxSel,
      product_ids: cleanProductIds,
      modifier_ids: cleanModifierIds,
      status: normalizeStatus(status),
    },
  };
}

async function fetchModifiersForBusiness(
  runner = db,
  businessId,
  {
    activeOnly = false,
    search = '',
    ids = null,
    includeDeleted = false,
    locationId = null,
    allowedLocationIds = null,
  } = {}
) {
  const singleLocId = locationId && Number.isFinite(Number(locationId)) ? Number(locationId) : null;
  const ovJoin = singleLocId
    ? {
        joinSql: 'INNER JOIN modifier_locations ml_ov ON ml_ov.modifier_id = m.id AND ml_ov.location_id = ?',
        params: [singleLocId],
      }
    : buildDefaultOverrideJoinSql('modifier_locations', 'modifier_id', 'm', 'ml_ov', { allowedLocationIds });
  const params = [...ovJoin.params, String(businessId), String(businessId)];
  const joinSql = ovJoin.joinSql;
  const effPrice = 'COALESCE(ml_ov.price, 0.00) AS price';
  const effStatus = "COALESCE(ml_ov.status, 'Active') AS status";
  const effUpdated = 'COALESCE(ml_ov.updated_at, m.updated_at) AS updated_at';

  let sql = `
    SELECT m.id,
           m.business_id,
           m.name,
           ${effPrice},
           ${effStatus},
           m.is_deleted,
           m.created_at,
           ${effUpdated},
           COALESCE(sc.set_count, 0) AS modifier_set_count
      FROM modifiers m
      ${joinSql}
      LEFT JOIN (
        SELECT msm.modifier_id,
               COUNT(DISTINCT ms.id) AS set_count
          FROM modifier_set_modifiers msm
         INNER JOIN modifier_sets ms
            ON ms.id = msm.modifier_set_id
           AND ms.is_deleted = 0
         WHERE msm.business_id = ?
         GROUP BY msm.modifier_id
      ) sc ON sc.modifier_id = m.id
     WHERE m.business_id = ?
  `;

  if (!singleLocId && Array.isArray(allowedLocationIds)) {
    const cleanAllowed = parsePositiveIntArray(allowedLocationIds);
    if (cleanAllowed.length === 0) return [];
    sql += ` AND EXISTS (SELECT 1 FROM modifier_locations ml WHERE ml.modifier_id = m.id AND ml.location_id IN (${cleanAllowed.map(() => '?').join(', ')}))`;
    params.push(...cleanAllowed);
  }

  if (!includeDeleted) {
    sql += ' AND m.is_deleted = 0';
  }
  if (activeOnly) {
    sql += " AND COALESCE(ml_ov.status, 'Active') = 'Active'";
  }
  if (Array.isArray(ids)) {
    const cleanIds = parsePositiveIntArray(ids);
    if (cleanIds.length === 0) return [];
    sql += ` AND m.id IN (${cleanIds.map(() => '?').join(', ')})`;
    params.push(...cleanIds);
  }
  if (search && String(search).trim()) {
    sql += ' AND m.name LIKE ?';
    params.push(`%${String(search).trim()}%`);
  }

  sql += ' ORDER BY m.name ASC, m.id ASC';

  const [rows] = await runner.execute(sql, params);
  const rowIds = rows.map((r) => r.id);
  const [locMap, ovMap] = await Promise.all([
    hydrateLocationsMap('modifier_locations', 'modifier_id', rowIds, runner),
    hydrateLocationOverridesMap('modifier_locations', 'modifier_id', rowIds, MODIFIER_OVERRIDE_COLS, runner),
  ]);
  return rows.map((r) => ({
    ...formatModifierRow(r, locMap.get(Number(r.id)) || []),
    location_overrides: ovMap.get(Number(r.id)) || [],
  }));
}

async function fetchModifierSetsForBusiness(
  runner = db,
  businessId,
  {
    activeOnly = false,
    search = '',
    ids = null,
    activeModifiersOnly = false,
    locationId = null,
    allowedLocationIds = null,
  } = {}
) {
  const biz = String(businessId);
  const singleLocId = locationId && Number.isFinite(Number(locationId)) ? Number(locationId) : null;
  const ovJoin = singleLocId
    ? {
        joinSql: 'INNER JOIN modifier_set_locations msl_ov ON msl_ov.modifier_set_id = ms.id AND msl_ov.location_id = ?',
        params: [singleLocId],
      }
    : buildDefaultOverrideJoinSql('modifier_set_locations', 'modifier_set_id', 'ms', 'msl_ov', { allowedLocationIds });
  const params = [...ovJoin.params, biz];
  const joinSql = ovJoin.joinSql;
  const effMin = 'COALESCE(msl_ov.min_selection, 0) AS min_selection';
  const effMax = 'COALESCE(msl_ov.max_selection, 1) AS max_selection';
  const effStatus = "COALESCE(msl_ov.status, 'Active') AS status";
  const effUpdated = 'COALESCE(msl_ov.updated_at, ms.updated_at) AS updated_at';

  let sql = `
    SELECT ms.id,
           ms.business_id,
           ms.name,
           ${effMin},
           ${effMax},
           ${effStatus},
           ms.is_deleted,
           ms.created_at,
           ${effUpdated}
      FROM modifier_sets ms
      ${joinSql}
     WHERE ms.business_id = ?
       AND ms.is_deleted = 0
  `;

  if (!singleLocId && Array.isArray(allowedLocationIds)) {
    const cleanAllowed = parsePositiveIntArray(allowedLocationIds);
    if (cleanAllowed.length === 0) return [];
    sql += ` AND EXISTS (SELECT 1 FROM modifier_set_locations msl WHERE msl.modifier_set_id = ms.id AND msl.location_id IN (${cleanAllowed.map(() => '?').join(', ')}))`;
    params.push(...cleanAllowed);
  }

  if (activeOnly) {
    sql += " AND COALESCE(msl_ov.status, 'Active') = 'Active'";
  }
  if (Array.isArray(ids)) {
    const cleanIds = parsePositiveIntArray(ids);
    if (cleanIds.length === 0) return [];
    sql += ` AND ms.id IN (${cleanIds.map(() => '?').join(', ')})`;
    params.push(...cleanIds);
  }
  if (search && String(search).trim()) {
    const like = `%${String(search).trim()}%`;
    sql += `
      AND (
        ms.name LIKE ?
        OR EXISTS (
          SELECT 1
            FROM modifier_set_products msp
           INNER JOIN products p ON p.id = msp.product_id
           WHERE msp.modifier_set_id = ms.id
             AND p.name LIKE ?
        )
        OR EXISTS (
          SELECT 1
            FROM modifier_set_modifiers msm
           INNER JOIN modifiers m ON m.id = msm.modifier_id
           WHERE msm.modifier_set_id = ms.id
             AND m.is_deleted = 0
             AND m.name LIKE ?
        )
      )
    `;
    params.push(like, like, like);
  }

  sql += ' ORDER BY ms.name ASC, ms.id ASC';

  const [setRows] = await runner.execute(sql, params);
  if (setRows.length === 0) return [];

  const setIds = setRows.map((r) => Number(r.id));
  const ph = setIds.map(() => '?').join(', ');

  const prodOvJoin = singleLocId
    ? {
        joinSql: 'LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
        params: [singleLocId],
      }
    : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', { allowedLocationIds });

  const [productMapRows] = await runner.execute(
    `SELECT msp.modifier_set_id,
            msp.product_id,
            msp.display_order,
            p.name,
            p.sku,
            COALESCE(pl_ov.price, 0.00) AS price,
            COALESCE(pl_ov.status, 'Active') AS status,
            p.product_type,
            p.category_id,
            p.image_url,
            c.name AS category_name
       FROM modifier_set_products msp
      INNER JOIN products p ON p.id = msp.product_id
      ${prodOvJoin.joinSql}
       LEFT JOIN categories c ON c.id = p.category_id
      WHERE msp.business_id = ?
        AND msp.modifier_set_id IN (${ph})
      ORDER BY msp.display_order ASC, msp.id ASC`,
    [...prodOvJoin.params, biz, ...setIds]
  );

  const modOvJoin = singleLocId
    ? {
        joinSql: 'LEFT JOIN modifier_locations ml_ov ON ml_ov.modifier_id = m.id AND ml_ov.location_id = ?',
        params: [singleLocId],
      }
    : buildDefaultOverrideJoinSql('modifier_locations', 'modifier_id', 'm', 'ml_ov', { allowedLocationIds });
  let modSql = `
    SELECT msm.modifier_set_id,
           msm.modifier_id,
           msm.display_order,
           m.name,
           COALESCE(ml_ov.price, 0.00) AS price,
           COALESCE(ml_ov.status, 'Active') AS status
      FROM modifier_set_modifiers msm
     INNER JOIN modifiers m ON m.id = msm.modifier_id
     ${modOvJoin.joinSql}
     WHERE msm.business_id = ?
       AND m.is_deleted = 0
       AND msm.modifier_set_id IN (${ph})
  `;
  if (activeModifiersOnly) {
    modSql += " AND COALESCE(ml_ov.status, 'Active') = 'Active'";
  }
  modSql += ' ORDER BY msm.display_order ASC, msm.id ASC';

  const modQueryParams = [...modOvJoin.params, biz, ...setIds];
  const [modMapRows] = await runner.execute(modSql, modQueryParams);

  const productsBySet = new Map();
  for (const row of productMapRows) {
    const sid = Number(row.modifier_set_id);
    if (!productsBySet.has(sid)) productsBySet.set(sid, []);
    productsBySet.get(sid).push({
      id: Number(row.product_id),
      name: row.name,
      sku: row.sku || null,
      price: roundMoney(row.price),
      status: row.status,
      product_type: row.product_type,
      category_id: row.category_id != null ? Number(row.category_id) : null,
      category_name: row.category_name || null,
      image_url: row.image_url || null,
      display_order: Number(row.display_order || 0),
    });
  }

  const modsBySet = new Map();
  for (const row of modMapRows) {
    const sid = Number(row.modifier_set_id);
    if (!modsBySet.has(sid)) modsBySet.set(sid, []);
    modsBySet.get(sid).push({
      id: Number(row.modifier_id),
      modifier_id: Number(row.modifier_id),
      name: row.name,
      price: roundMoney(row.price),
      status: row.status === 'Inactive' ? 'Inactive' : 'Active',
      display_order: Number(row.display_order || 0),
    });
  }

  const [setLocMap, setOvMap] = await Promise.all([
    hydrateLocationsMap('modifier_set_locations', 'modifier_set_id', setIds, runner),
    hydrateLocationOverridesMap('modifier_set_locations', 'modifier_set_id', setIds, MODIFIER_SET_OVERRIDE_COLS, runner),
  ]);

  return setRows.map((ms) => {
    const sid = Number(ms.id);
    const products = productsBySet.get(sid) || [];
    const modifiers = modsBySet.get(sid) || [];
    const locs = setLocMap.get(sid) || [];
    return {
      id: sid,
      business_id: String(ms.business_id),
      location_id: locs[0]?.id || null,
      location_ids: locs.map((l) => l.id),
      locations: locs,
      location_overrides: setOvMap.get(sid) || [],
      name: ms.name,
      min_selection: Number(ms.min_selection || 0),
      max_selection: Math.max(1, Number(ms.max_selection || 1)),
      status: ms.status === 'Inactive' ? 'Inactive' : 'Active',
      is_deleted: Number(ms.is_deleted || 0),
      product_ids: products.map((p) => p.id),
      products,
      modifier_ids: modifiers.map((m) => m.id),
      modifiers,
      created_at: ms.created_at || null,
      updated_at: ms.updated_at || null,
    };
  });
}

/**
 * Batch-load active Modifier Sets (with active non-deleted Modifiers) for a list of product IDs.
 * Returns { [productId]: [{ id, name, min_selection, max_selection, status, display_order, modifiers }] }
 */
async function getActiveModifierSetsForProductIds(runner = db, businessId, productIds, locationId = null) {
  const cleanIds = parsePositiveIntArray(productIds);
  if (cleanIds.length === 0) return {};

  const biz = String(businessId);
  const ph = cleanIds.map(() => '?').join(', ');
  const locIdNum = locationId && Number.isFinite(Number(locationId)) ? Number(locationId) : null;
  const setOvJoin = locIdNum
    ? {
        joinSql: 'INNER JOIN modifier_set_locations msl_ov ON msl_ov.modifier_set_id = ms.id AND msl_ov.location_id = ?',
        params: [locIdNum],
      }
    : buildDefaultOverrideJoinSql('modifier_set_locations', 'modifier_set_id', 'ms', 'msl_ov', {});
  const linkParams = [...setOvJoin.params, biz, ...cleanIds];

  const [setLinks] = await runner.execute(
    `SELECT msp.product_id,
            msp.display_order AS set_display_order,
            ms.id AS modifier_set_id,
            ms.name AS modifier_set_name,
            COALESCE(msl_ov.min_selection, 0) AS min_selection,
            COALESCE(msl_ov.max_selection, 1) AS max_selection,
            'Active' AS status
       FROM modifier_set_products msp
      INNER JOIN modifier_sets ms ON ms.id = msp.modifier_set_id
      ${setOvJoin.joinSql}
      WHERE msp.business_id = ?
        AND msp.product_id IN (${ph})
        AND ms.is_deleted = 0
        AND COALESCE(msl_ov.status, 'Active') = 'Active'
      ORDER BY msp.product_id ASC, msp.display_order ASC, ms.id ASC`,
    linkParams
  );

  if (setLinks.length === 0) {
    return Object.fromEntries(cleanIds.map((id) => [id, []]));
  }

  const uniqueSetIds = [...new Set(setLinks.map((r) => Number(r.modifier_set_id)))];
  const setPh = uniqueSetIds.map(() => '?').join(', ');
  const modOvJoin = locIdNum
    ? {
        joinSql: 'INNER JOIN modifier_locations ml_ov ON ml_ov.modifier_id = m.id AND ml_ov.location_id = ?',
        params: [locIdNum],
      }
    : buildDefaultOverrideJoinSql('modifier_locations', 'modifier_id', 'm', 'ml_ov', {});
  const modParams = [...modOvJoin.params, biz, ...uniqueSetIds];

  const [modRows] = await runner.execute(
    `SELECT msm.modifier_set_id,
            msm.modifier_id,
            msm.display_order,
            m.name,
            COALESCE(ml_ov.price, 0.00) AS price,
            'Active' AS status
       FROM modifier_set_modifiers msm
      INNER JOIN modifiers m ON m.id = msm.modifier_id
      ${modOvJoin.joinSql}
      WHERE msm.business_id = ?
        AND msm.modifier_set_id IN (${setPh})
        AND m.is_deleted = 0
        AND COALESCE(ml_ov.status, 'Active') = 'Active'
      ORDER BY msm.display_order ASC, msm.id ASC`,
    modParams
  );

  const modsBySetId = new Map();
  for (const row of modRows) {
    const sid = Number(row.modifier_set_id);
    if (!modsBySetId.has(sid)) modsBySetId.set(sid, []);
    modsBySetId.get(sid).push({
      id: Number(row.modifier_id),
      modifier_id: Number(row.modifier_id),
      name: row.name,
      price: roundMoney(row.price),
      status: 'Active',
      display_order: Number(row.display_order || 0),
    });
  }

  const result = {};
  for (const pid of cleanIds) result[pid] = [];

  for (const link of setLinks) {
    const pid = Number(link.product_id);
    const sid = Number(link.modifier_set_id);
    const mods = modsBySetId.get(sid) || [];
    if (mods.length === 0) continue; // Do not attach sets with zero active modifiers.

    result[pid].push({
      id: sid,
      name: link.modifier_set_name,
      min_selection: Number(link.min_selection || 0),
      max_selection: Math.max(1, Number(link.max_selection || 1)),
      status: 'Active',
      display_order: Number(link.set_display_order || 0),
      modifiers: mods.map((m) => ({ ...m })),
    });
  }

  return result;
}

/**
 * Derive a deduplicated flat modifier array (`{ id, modifier_id, name, price }`)
 * from a product's attached `modifier_sets`, keeping legacy consumers working
 * without reading the deprecated `product_modifiers` table.
 */
function flattenModifierSetsToLegacyModifiers(modifierSets = []) {
  if (!Array.isArray(modifierSets) || modifierSets.length === 0) return [];
  const seen = new Set();
  const flat = [];
  for (const setObj of modifierSets) {
    if (!setObj || !Array.isArray(setObj.modifiers)) continue;
    for (const mod of setObj.modifiers) {
      if (!mod) continue;
      const modId = Number(mod.modifier_id || mod.id);
      if (!Number.isFinite(modId) || modId <= 0 || seen.has(modId)) continue;
      seen.add(modId);
      flat.push({
        id: modId,
        modifier_id: modId,
        name: mod.name,
        price: roundMoney(mod.price),
      });
    }
  }
  return flat;
}

/**
 * Resolve or create a product's dedicated `<ProductName> Modifiers` set in the
 * centralized `modifiers` + `modifier_sets` tables. Empty `modifiersList`
 * detaches any matching dedicated set from this product without disturbing shared
 * Admin-managed modifier sets.
 */
async function syncLegacyModifiersToProductSet(
  runner = db,
  businessId,
  productId,
  productName,
  modifiersList = [],
  { previousProductName = null, locationIds = null } = {}
) {
  const biz = businessId ? String(businessId).trim() : '';
  const pid = parseInt(productId, 10);
  if (!biz || !Number.isFinite(pid) || pid <= 0) return null;
  const targetLocIds = parsePositiveIntArray(locationIds || []);

  const normalized = [];
  const seenKey = new Set();
  for (const mod of Array.isArray(modifiersList) ? modifiersList : []) {
    if (!mod || !mod.name || String(mod.name).trim() === '') continue;
    const modName = String(mod.name).trim().slice(0, 150);
    const modPrice = roundMoney(mod.price);
    const dedupeKey = `${modName.toLowerCase()}::${modPrice.toFixed(2)}`;
    if (seenKey.has(dedupeKey)) continue;
    seenKey.add(dedupeKey);
    normalized.push({ name: modName, price: modPrice });
  }

  const buildSetName = (rawName, disambiguator = '') => {
    const base = String(rawName || '').trim() || `Product #${pid}`;
    const suffix = `${disambiguator} Modifiers`;
    const maxBase = Math.max(1, 150 - suffix.length);
    return `${base.slice(0, maxBase)}${suffix}`;
  };

  const targetSetName = buildSetName(productName);
  const disambiguatedSetName = buildSetName(productName, ` (#${pid})`);
  const candidateNames = [targetSetName, disambiguatedSetName];
  if (previousProductName && String(previousProductName).trim() !== String(productName || '').trim()) {
    candidateNames.push(buildSetName(previousProductName));
    candidateNames.push(buildSetName(previousProductName, ` (#${pid})`));
  }

  const uniqueCandidateNames = [...new Set(candidateNames)];
  const namePh = uniqueCandidateNames.map(() => '?').join(', ');
  const [linkedSets] = await runner.execute(
    `SELECT ms.id, ms.name
       FROM modifier_set_products msp
       INNER JOIN modifier_sets ms ON ms.id = msp.modifier_set_id
      WHERE msp.business_id = ?
        AND msp.product_id = ?
        AND ms.is_deleted = 0
        AND ms.name IN (${namePh})
      ORDER BY ms.id ASC
      LIMIT 1`,
    [biz, pid, ...uniqueCandidateNames]
  );

  let setId = linkedSets.length > 0 ? Number(linkedSets[0].id) : null;

  if (normalized.length === 0) {
    if (setId) {
      await runner.execute(
        'DELETE FROM modifier_set_products WHERE business_id = ? AND modifier_set_id = ? AND product_id = ?',
        [biz, setId, pid]
      );
    }
    return null;
  }

  const resolvedModifierIds = [];
  for (const item of normalized) {
    const [existingMods] = await runner.execute(
      `SELECT m.id
         FROM modifiers m
         INNER JOIN modifier_locations ml ON ml.modifier_id = m.id
        WHERE m.business_id = ?
          AND m.is_deleted = 0
          AND LOWER(TRIM(m.name)) = LOWER(?)
          AND ROUND(ml.price, 2) = ?
        ORDER BY m.id ASC
        LIMIT 1`,
      [biz, item.name, item.price]
    );

    let modId;
    if (existingMods.length > 0) {
      modId = Number(existingMods[0].id);
    } else {
      const [insMod] = await runner.execute(
        `INSERT INTO modifiers (business_id, name, is_deleted)
         VALUES (?, ?, 0)`,
        [biz, item.name]
      );
      modId = Number(insMod.insertId);
    }
    for (const locId of targetLocIds) {
      await runner.execute(
        `INSERT INTO modifier_locations (business_id, modifier_id, location_id, price, status)
         VALUES (?, ?, ?, ?, 'Active')
         ON DUPLICATE KEY UPDATE status = 'Active'`,
        [biz, modId, locId, item.price]
      );
    }
    resolvedModifierIds.push(modId);
  }

  const maxSel = Math.max(1, resolvedModifierIds.length);
  if (setId) {
    // Preserve disambiguated name if another product already owns targetSetName
    const [clash] = await runner.execute(
      `SELECT ms.id
         FROM modifier_sets ms
         INNER JOIN modifier_set_products msp ON msp.modifier_set_id = ms.id
        WHERE ms.business_id = ?
          AND ms.is_deleted = 0
          AND ms.name = ?
          AND ms.id <> ?
          AND msp.product_id <> ?
        LIMIT 1`,
      [biz, targetSetName, setId, pid]
    );
    const nextName = clash.length > 0 ? disambiguatedSetName : targetSetName;
    await runner.execute(
      `UPDATE modifier_sets
          SET name = ?
        WHERE id = ?`,
      [nextName, setId]
    );
  } else {
    const [existingNamedSets] = await runner.execute(
      `SELECT ms.id,
              EXISTS(
                SELECT 1 FROM modifier_set_products msp
                 WHERE msp.modifier_set_id = ms.id AND msp.product_id <> ?
              ) AS linked_to_other
         FROM modifier_sets ms
        WHERE ms.business_id = ?
          AND ms.is_deleted = 0
          AND ms.name = ?
        ORDER BY ms.id ASC
        LIMIT 1`,
      [pid, biz, targetSetName]
    );

    if (existingNamedSets.length > 0 && !existingNamedSets[0].linked_to_other) {
      setId = Number(existingNamedSets[0].id);
    } else {
      const safeName = existingNamedSets.length > 0 ? disambiguatedSetName : targetSetName;
      const [insSet] = await runner.execute(
        `INSERT INTO modifier_sets (business_id, name, is_deleted)
         VALUES (?, ?, 0)`,
        [biz, safeName]
      );
      setId = Number(insSet.insertId);
    }
  }

  for (const locId of targetLocIds) {
    await runner.execute(
      `INSERT INTO modifier_set_locations
         (business_id, modifier_set_id, location_id, min_selection, max_selection, status)
       VALUES (?, ?, ?, 0, ?, 'Active')
       ON DUPLICATE KEY UPDATE
         max_selection = GREATEST(COALESCE(max_selection, 1), VALUES(max_selection)),
         status = 'Active'`,
      [biz, setId, locId, maxSel]
    );
  }

  await runner.execute(
    `INSERT INTO modifier_set_products (business_id, modifier_set_id, product_id, display_order)
     VALUES (?, ?, ?, 0)
     ON DUPLICATE KEY UPDATE display_order = VALUES(display_order)`,
    [biz, setId, pid]
  );

  for (let i = 0; i < resolvedModifierIds.length; i += 1) {
    await runner.execute(
      `INSERT INTO modifier_set_modifiers (business_id, modifier_set_id, modifier_id, display_order)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE display_order = VALUES(display_order)`,
      [biz, setId, resolvedModifierIds[i], i]
    );
  }

  const [otherProducts] = await runner.execute(
    'SELECT 1 FROM modifier_set_products WHERE modifier_set_id = ? AND product_id <> ? LIMIT 1',
    [setId, pid]
  );
  if (otherProducts.length === 0 && linkedSets.length > 0) {
    const keepPh = resolvedModifierIds.map(() => '?').join(', ');
    await runner.execute(
      `DELETE FROM modifier_set_modifiers WHERE modifier_set_id = ? AND modifier_id NOT IN (${keepPh})`,
      [setId, ...resolvedModifierIds]
    );
  }

  return setId;
}

/**
 * Batch-attach `modifier_sets` onto formatted product objects and their nested `combo_items`.
 */
async function attachModifierSetsToFormattedProducts(runner = db, defaultBusinessId = null, products = [], { locationId = null } = {}) {
  if (!Array.isArray(products) || products.length === 0) return products;

  const idsByBiz = new Map();
  const addId = (biz, id) => {
    const pid = parseInt(id, 10);
    if (!Number.isFinite(pid) || pid <= 0) return;
    const bKey = biz ? String(biz).trim() : (defaultBusinessId ? String(defaultBusinessId).trim() : '');
    if (!bKey) return;
    if (!idsByBiz.has(bKey)) idsByBiz.set(bKey, new Set());
    idsByBiz.get(bKey).add(pid);
  };

  for (const prod of products) {
    if (!prod) continue;
    const pBiz = prod.business_id || defaultBusinessId;
    addId(pBiz, prod.id);
    if (Array.isArray(prod.combo_items)) {
      for (const ci of prod.combo_items) {
        if (ci) addId(ci.business_id || pBiz, ci.item_product_id ?? ci.id);
      }
    }
  }

  const mapsByBiz = new Map();
  for (const [bKey, idSet] of idsByBiz.entries()) {
    const setsMap = await getActiveModifierSetsForProductIds(runner, bKey, Array.from(idSet), locationId);
    mapsByBiz.set(bKey, setsMap);
  }

  for (const prod of products) {
    if (!prod) continue;
    const bKey = String(prod.business_id || defaultBusinessId || '').trim();
    const setsMap = mapsByBiz.get(bKey) || {};
    prod.modifier_sets = setsMap[Number(prod.id)] || [];
    prod.modifiers =
      prod.product_type === 'modifier'
        ? flattenModifierSetsToLegacyModifiers(prod.modifier_sets)
        : [];
    if (Array.isArray(prod.combo_items)) {
      for (const ci of prod.combo_items) {
        if (!ci) continue;
        const ciKey = String(ci.business_id || bKey || '').trim();
        const ciMap = mapsByBiz.get(ciKey) || setsMap;
        const ciProdId = Number(ci.item_product_id ?? ci.id);
        ci.modifier_sets = ciMap[ciProdId] || [];
        ci.modifiers =
          ci.product_type === 'modifier'
            ? flattenModifierSetsToLegacyModifiers(ci.modifier_sets)
            : [];
      }
    }
  }

  return products;
}

/**
 * Find parent Combo Product IDs containing any of the supplied child product IDs.
 */
async function getParentComboProductIdsForChildIds(runner = db, businessId, childProductIds) {
  const cleanIds = parsePositiveIntArray(childProductIds);
  if (cleanIds.length === 0) return [];
  const ph = cleanIds.map(() => '?').join(', ');
  const [rows] = await runner.execute(
    `SELECT DISTINCT ci.combo_id
       FROM combo_items ci
      INNER JOIN products p ON p.id = ci.combo_id
      WHERE p.business_id = ?
        AND p.product_type = 'combo'
        AND ci.item_product_id IN (${ph})`,
    [String(businessId), ...cleanIds]
  );
  return rows.map((r) => Number(r.combo_id));
}

/**
 * Resolve & validate selected modifiers for a single product against its active Modifier Sets.
 * Allows selecting the same modifier multiple times (qty > 1) as long as the sum of modifier
 * quantities within each Modifier Set obeys: min_selection <= sum(qty) <= max_selection.
 *
 * Also supports legacy clients submitting modifier selections against centralized `modifiers`
 * when no active Modifier Sets are currently linked to the product.
 */
async function validateAndResolveProductModifierSelections(
  runner = db,
  businessId,
  product,
  requestedModifiers = [],
  { includedProduct = null, locationId = null } = {}
) {
  const targetProductId = Number(includedProduct ? includedProduct.id : product.id);
  const targetProductName = includedProduct ? includedProduct.name : product.name;
  const targetProductPrice = includedProduct
    ? roundMoney(includedProduct.price)
    : roundMoney(product.price);

  const reqList = Array.isArray(requestedModifiers) ? requestedModifiers : [];
  const setsMap = await getActiveModifierSetsForProductIds(runner, businessId, [targetProductId], locationId);
  const activeSets = setsMap[targetProductId] || [];

  if (activeSets.length === 0) {
    // Compatibility path: old clients / offline requests when product has no linked modifier sets.
    if (reqList.length === 0) {
      return { valid: true, resolved: [], modifiersTotal: 0 };
    }

    const locIdNum = locationId && Number.isFinite(Number(locationId)) ? Number(locationId) : null;
    const modOvJoin = locIdNum
      ? {
          joinSql: 'INNER JOIN modifier_locations ml_ov ON ml_ov.modifier_id = m.id AND ml_ov.location_id = ?',
          params: [locIdNum],
        }
      : buildDefaultOverrideJoinSql('modifier_locations', 'modifier_id', 'm', 'ml_ov', {});
    const modSql = `SELECT m.id, m.name, COALESCE(ml_ov.price, 0.00) AS price
         FROM modifiers m
         ${modOvJoin.joinSql}
        WHERE m.business_id = ?
          AND m.is_deleted = 0
          AND COALESCE(ml_ov.status, 'Active') = 'Active'`;
    const modParams = [...modOvJoin.params, String(businessId || '').trim()];
    const [bizModifierRows] = await runner.execute(modSql, modParams);
    const modById = new Map(bizModifierRows.map((r) => [Number(r.id), r]));
    const modByName = new Map(bizModifierRows.map((r) => [String(r.name).trim().toLowerCase(), r]));

    const resolved = [];
    let modifiersTotal = 0;

    for (const raw of reqList) {
      const qty = Math.max(1, parseInt(raw?.quantity, 10) || 1);
      const mid = raw?.modifier_id != null ? parseInt(raw.modifier_id, 10) : null;
      const rawName = String(raw?.modifier_name ?? raw?.name ?? '').trim();
      const matched = (mid && modById.get(mid)) || (rawName && modByName.get(rawName.toLowerCase()));

      const finalName = matched ? String(matched.name) : rawName;
      if (!finalName) continue;

      const unitPrice = matched
        ? roundMoney(matched.price)
        : roundMoney(raw?.unit_price ?? raw?.price ?? 0);

      modifiersTotal = roundMoney(modifiersTotal + unitPrice * qty);
      resolved.push({
        parent_product_id: Number(product.id),
        included_product_id: includedProduct ? targetProductId : null,
        included_product_name: includedProduct ? targetProductName : null,
        included_product_price: includedProduct ? targetProductPrice : null,
        modifier_set_id: null,
        modifier_set_name: raw?.modifier_set_name ? String(raw.modifier_set_name) : null,
        modifier_id: matched ? Number(matched.id) : null,
        modifier_name: finalName,
        unit_price: unitPrice,
        quantity: qty,
      });
    }

    return { valid: true, resolved, modifiersTotal };
  }

  // Build quick lookup structures from active Modifier Sets
  const setsById = new Map(activeSets.map((s) => [s.id, s]));
  const modsBySetAndId = new Map();
  for (const s of activeSets) {
    const mMap = new Map();
    for (const m of s.modifiers) {
      mMap.set(m.id, m);
    }
    modsBySetAndId.set(s.id, mMap);
  }

  // Group & accumulate quantities per (modifier_set_id, modifier_id) and total per modifier_set_id
  const qtyPerSet = new Map(); // setId -> total quantity selected in set
  const aggregatedEntries = new Map(); // `${setId}:${modId}` -> { set, mod, qty }

  for (const raw of reqList) {
    const qty = parseInt(raw?.quantity, 10);
    if (!Number.isInteger(qty) || qty <= 0) {
      return {
        valid: false,
        error: `Invalid modifier quantity for "${targetProductName}".`,
      };
    }

    const rawSetId = raw?.modifier_set_id != null ? parseInt(raw.modifier_set_id, 10) : null;
    const rawModId = raw?.modifier_id != null ? parseInt(raw.modifier_id, 10) : null;

    let resolvedSet = rawSetId ? setsById.get(rawSetId) : null;
    let resolvedMod = null;

    if (resolvedSet && rawModId) {
      resolvedMod = modsBySetAndId.get(resolvedSet.id)?.get(rawModId) || null;
    } else if (!resolvedSet && rawModId) {
      for (const s of activeSets) {
        const found = modsBySetAndId.get(s.id)?.get(rawModId);
        if (found) {
          resolvedSet = s;
          resolvedMod = found;
          break;
        }
      }
    }

    if (!resolvedSet || !resolvedMod) {
      const label = raw?.modifier_name || raw?.name || rawModId || 'Modifier';
      return {
        valid: false,
        error: `Modifier "${label}" is no longer available on "${targetProductName}". Please sync your catalog.`,
      };
    }

    qtyPerSet.set(resolvedSet.id, (qtyPerSet.get(resolvedSet.id) || 0) + qty);

    const key = `${resolvedSet.id}:${resolvedMod.id}`;
    if (aggregatedEntries.has(key)) {
      aggregatedEntries.get(key).qty += qty;
    } else {
      aggregatedEntries.set(key, {
        set: resolvedSet,
        mod: resolvedMod,
        qty,
      });
    }
  }

  // Validate min_selection and max_selection per active Modifier Set independently
  for (const s of activeSets) {
    const totalSelected = qtyPerSet.get(s.id) || 0;
    if (totalSelected < s.min_selection) {
      return {
        valid: false,
        error: `"${targetProductName}" requires at least ${s.min_selection} selection(s) in "${s.name}".`,
      };
    }
    if (totalSelected > s.max_selection) {
      return {
        valid: false,
        error: `"${targetProductName}" allows at most ${s.max_selection} selection(s) in "${s.name}".`,
      };
    }
  }

  const resolved = [];
  let modifiersTotal = 0;

  for (const entry of aggregatedEntries.values()) {
    const unitPrice = roundMoney(entry.mod.price);
    modifiersTotal = roundMoney(modifiersTotal + unitPrice * entry.qty);
    resolved.push({
      parent_product_id: Number(product.id),
      included_product_id: includedProduct ? targetProductId : null,
      included_product_name: includedProduct ? targetProductName : null,
      included_product_price: includedProduct ? targetProductPrice : null,
      modifier_set_id: entry.set.id,
      modifier_set_name: entry.set.name,
      modifier_id: entry.mod.id,
      modifier_name: entry.mod.name,
      unit_price: unitPrice,
      quantity: entry.qty,
    });
  }

  return { valid: true, resolved, modifiersTotal };
}

function safeParseJsonArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

/**
 * Resolve & validate modifier + combo selections for all items in a POS order.
 * Populates `product_type`, `base_price`, `modifiers_total`, `combo_items`,
 * `combo_items_json`, and `resolved_modifiers` on each entry in `normalizedItems`,
 * and recomputes authoritative `serverSubtotal`.
 */
async function resolveOrderItemsWithModifiers(
  runner = db,
  businessId,
  rawItems,
  normalizedItems,
  { existingOrderId = null, isSmartOrder = false, locationId = null } = {}
) {
  const biz = String(businessId);
  const locIdNum = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
    ? Number(locationId)
    : null;
  const prodIds = parsePositiveIntArray(normalizedItems.map((it) => it.product_id));
  const productById = new Map();
  const comboItemsByComboId = new Map();
  const locsByProduct = new Map();

  if (prodIds.length > 0) {
    const ph = prodIds.map(() => '?').join(', ');
    const prodOvJoin = locIdNum
      ? {
          joinSql: 'LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
          params: [locIdNum],
        }
      : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', {});
    const prodSql = `SELECT p.id, p.business_id, p.name, COALESCE(pl_ov.price, 0.00) AS price, p.product_type, COALESCE(p.has_variations, 0) AS has_variations, p.category_id
         FROM products p
         ${prodOvJoin.joinSql}
        WHERE p.business_id = ? AND p.id IN (${ph})`;
    const prodParams = [...prodOvJoin.params, biz, ...prodIds];
    const [prodRows] = await runner.execute(prodSql, prodParams);
    for (const p of prodRows) {
      productById.set(Number(p.id), p);
    }

    if (locIdNum) {
      const [plRows] = await runner.execute(
        `SELECT product_id, location_id
           FROM product_locations
          WHERE product_id IN (${ph})`,
        prodIds
      );
      for (const r of plRows) {
        const pid = Number(r.product_id);
        if (!locsByProduct.has(pid)) locsByProduct.set(pid, new Set());
        locsByProduct.get(pid).add(Number(r.location_id));
      }
    }

    const comboIds = prodRows
      .filter((p) => p.product_type === 'combo')
      .map((p) => Number(p.id));
    if (comboIds.length > 0) {
      const cph = comboIds.map(() => '?').join(', ');
      const comboSql = `SELECT ci.combo_id, p.id, p.name, COALESCE(pl_ov.price, 0.00) AS price, p.product_type, p.category_id
           FROM combo_items ci
          INNER JOIN products p ON p.id = ci.item_product_id
          ${prodOvJoin.joinSql}
          WHERE ci.combo_id IN (${cph})
          ORDER BY p.id ASC`;
      const comboParams = [...prodOvJoin.params, ...comboIds];
      const [ciRows] = await runner.execute(comboSql, comboParams);
      for (const r of ciRows) {
        const cid = Number(r.combo_id);
        if (!comboItemsByComboId.has(cid)) comboItemsByComboId.set(cid, []);
        comboItemsByComboId.get(cid).push(r);
      }
    }
  }

  // Load any previously saved snapshots for an open Dine-In table order so that
  // catalog edits made mid-meal never break existing lines already on the table.
  const existingSnapshotsBySig = new Map();
  if (existingOrderId) {
    const [oldOrderItems] = await runner.execute(
      `SELECT id, product_id, variation_id, variation_sku, variation_barcode, variation_label, variation_options_json,
              product_name, price, product_type, base_price, modifiers_total, combo_items_json
         FROM order_items
        WHERE order_id = ?`,
      [existingOrderId]
    );
    if (oldOrderItems.length > 0) {
      const oldIds = oldOrderItems.map((oi) => Number(oi.id));
      const oph = oldIds.map(() => '?').join(', ');
      const [oldMods] = await runner.execute(
        `SELECT * FROM order_item_modifiers WHERE order_item_id IN (${oph}) ORDER BY id ASC`,
        oldIds
      );
      const modsByOiId = new Map();
      for (const m of oldMods) {
        const oid = Number(m.order_item_id);
        if (!modsByOiId.has(oid)) modsByOiId.set(oid, []);
        modsByOiId.get(oid).push({
          parent_product_id: m.parent_product_id != null ? Number(m.parent_product_id) : null,
          included_product_id: m.included_product_id != null ? Number(m.included_product_id) : null,
          included_product_name: m.included_product_name || null,
          included_product_price:
            m.included_product_price != null ? roundMoney(m.included_product_price) : null,
          modifier_set_id: m.modifier_set_id != null ? Number(m.modifier_set_id) : null,
          modifier_set_name: m.modifier_set_name || null,
          modifier_id: m.modifier_id != null ? Number(m.modifier_id) : null,
          modifier_name: m.modifier_name,
          unit_price: roundMoney(m.unit_price),
          quantity: Math.max(1, parseInt(m.quantity, 10) || 1),
        });
      }
      for (const oi of oldOrderItems) {
        const key = `${oi.product_id ?? 0}|${String(oi.product_name || '').trim()}|${roundMoney(oi.price).toFixed(2)}`;
        if (!existingSnapshotsBySig.has(key)) {
          existingSnapshotsBySig.set(key, {
            product_type: oi.product_type || 'normal',
            variation_id: oi.variation_id != null ? Number(oi.variation_id) : null,
            variation_sku: oi.variation_sku || null,
            variation_barcode: oi.variation_barcode || null,
            variation_label: oi.variation_label || null,
            variation_options_json: oi.variation_options_json || null,
            base_price: oi.base_price != null ? roundMoney(oi.base_price) : roundMoney(oi.price),
            modifiers_total: roundMoney(oi.modifiers_total || 0),
            combo_items: safeParseJsonArray(oi.combo_items_json),
            combo_items_json: oi.combo_items_json || null,
            resolved_modifiers: modsByOiId.get(Number(oi.id)) || [],
          });
        }
      }
    }
  }

  let serverSubtotal = 0;

  for (let i = 0; i < normalizedItems.length; i += 1) {
    const raw = rawItems[i] || {};
    const norm = normalizedItems[i];
    const dbProduct = norm.product_id ? productById.get(Number(norm.product_id)) : null;
    const allowPriceOverride =
      !isSmartOrder &&
      (raw.is_price_overridden === true ||
        raw.is_price_overridden === 1 ||
        raw.is_price_overridden === 'true') &&
      raw.price !== undefined &&
      raw.price !== null &&
      Number.isFinite(Number(raw.price)) &&
      Number(raw.price) >= 0;

    // Preserve historical snapshots on existing Dine-In open lines
    if (existingOrderId && raw.preserve_snapshot !== false) {
      const sigKey = `${norm.product_id ?? 0}|${norm.product_name}|${roundMoney(norm.price).toFixed(2)}`;
      const existingSnap = existingSnapshotsBySig.get(sigKey);
      if (existingSnap && (raw.preserve_snapshot === true || !dbProduct || existingSnap.resolved_modifiers.length > 0)) {
        norm.product_type = existingSnap.product_type;
        norm.variation_id = existingSnap.variation_id ?? norm.variation_id ?? null;
        norm.variation_sku = existingSnap.variation_sku ?? norm.variation_sku ?? null;
        norm.variation_barcode = existingSnap.variation_barcode ?? norm.variation_barcode ?? null;
        norm.variation_label = existingSnap.variation_label ?? norm.variation_label ?? null;
        norm.variation_options_json = existingSnap.variation_options_json ?? norm.variation_options_json ?? null;
        norm.base_price = existingSnap.base_price;
        norm.modifiers_total = existingSnap.modifiers_total;
        norm.combo_items = existingSnap.combo_items;
        norm.combo_items_json = existingSnap.combo_items_json;
        norm.resolved_modifiers = existingSnap.resolved_modifiers;
        norm.total = roundMoney(norm.price * norm.quantity);
        serverSubtotal = roundMoney(serverSubtotal + norm.total);
        continue;
      }
    }

    const pType = dbProduct?.product_type || (raw.product_type === 'combo' ? 'combo' : 'normal');
    norm.product_type = pType;

    if (dbProduct && locIdNum && locsByProduct.has(Number(dbProduct.id))) {
      const allowedSet = locsByProduct.get(Number(dbProduct.id));
      if (!allowedSet.has(locIdNum)) {
        return {
          ok: false,
          message: `Product "${dbProduct.name}" is not available at the selected location.`,
        };
      }
    }

    // Legacy Smart Ordering callers that omit modifiers on a product with no
    // required sets pass cleanly through validation below and resolve modifiers
    // identically to POS orders.

    if (pType === 'combo' && dbProduct) {
      const includedDbItems = comboItemsByComboId.get(Number(dbProduct.id)) || [];
      const reqComboSelections = Array.isArray(raw.combo_selections) ? raw.combo_selections : [];
      const unusedSelIndices = new Set(reqComboSelections.map((_, idx) => idx));

      const comboItemsSnap = [];
      const allResolvedMods = [];
      let comboModifiersTotal = 0;

      // Validate modifiers for each included product in the combo independently
      for (const ci of includedDbItems) {
        let matchedSel = null;
        for (const sIdx of unusedSelIndices) {
          const cand = reqComboSelections[sIdx];
          if (parseInt(cand?.included_product_id ?? cand?.product_id, 10) === Number(ci.id)) {
            matchedSel = cand;
            unusedSelIndices.delete(sIdx);
            break;
          }
        }

        const reqModsForIncluded = Array.isArray(matchedSel?.modifiers) ? matchedSel.modifiers : [];
        const modRes = await validateAndResolveProductModifierSelections(
          runner,
          biz,
          dbProduct,
          reqModsForIncluded,
          { includedProduct: ci, locationId: locIdNum }
        );
        if (!modRes.valid) {
          return { ok: false, message: modRes.error };
        }

        comboModifiersTotal = roundMoney(comboModifiersTotal + modRes.modifiersTotal);
        allResolvedMods.push(...modRes.resolved);
        comboItemsSnap.push({
          product_id: Number(ci.id),
          name: ci.name,
          base_price: roundMoney(ci.price),
          category_id: ci.category_id != null ? Number(ci.category_id) : null,
        });
      }

      const rawBase =
        !isSmartOrder &&
        raw.base_price !== undefined &&
        raw.base_price !== null &&
        Number.isFinite(Number(raw.base_price))
          ? roundMoney(raw.base_price)
          : roundMoney(dbProduct.price);

      norm.modifiers_total = comboModifiersTotal;
      norm.combo_items = comboItemsSnap;
      norm.combo_items_json = comboItemsSnap.length > 0 ? JSON.stringify(comboItemsSnap) : null;
      norm.resolved_modifiers = allResolvedMods;

      if (allowPriceOverride) {
        // POS cashier explicitly overrode the cart line price (never allowed on Smart Ordering).
        // Distribute target price proportionally across combo base price + all included modifiers.
        const overriddenPrice = roundMoney(Math.max(0, Number(raw.price)));
        const origBase =
          raw.original_base_price !== undefined &&
          raw.original_base_price !== null &&
          Number.isFinite(Number(raw.original_base_price)) &&
          Number(raw.original_base_price) >= 0
            ? roundMoney(raw.original_base_price)
            : roundMoney(dbProduct.price);
        const origModsForAlloc = allResolvedMods.map((m) => {
          const matchingComboSel = reqComboSelections.find(
            (cs) =>
              m.included_product_id != null &&
              parseInt(cs?.included_product_id ?? cs?.product_id, 10) ===
                Number(m.included_product_id)
          );
          const candidateReqMods = matchingComboSel && Array.isArray(matchingComboSel.modifiers)
            ? matchingComboSel.modifiers
            : reqComboSelections.flatMap((cs) => (Array.isArray(cs?.modifiers) ? cs.modifiers : []));
          const reqMatch = candidateReqMods.find(
            (rm) =>
              (m.modifier_id &&
                parseInt(rm?.modifier_id, 10) === Number(m.modifier_id) &&
                (!m.modifier_set_id ||
                  !rm?.modifier_set_id ||
                  parseInt(rm.modifier_set_id, 10) === Number(m.modifier_set_id))) ||
              String(rm?.modifier_name ?? rm?.name ?? '').trim().toLowerCase() ===
                String(m.modifier_name || '').trim().toLowerCase()
          );
          const origUnit =
            reqMatch?.original_unit_price !== undefined &&
            reqMatch?.original_unit_price !== null &&
            Number.isFinite(Number(reqMatch.original_unit_price)) &&
            Number(reqMatch.original_unit_price) >= 0
              ? roundMoney(reqMatch.original_unit_price)
              : roundMoney(m.unit_price);
          return { ...m, unit_price: origUnit };
        });
        const alloc = allocateProportionalItemPrice({
          originalBasePrice: origBase,
          resolvedModifiers: origModsForAlloc,
          targetUnitPrice: overriddenPrice,
        });
        for (let mIdx = 0; mIdx < allResolvedMods.length; mIdx += 1) {
          allResolvedMods[mIdx].unit_price = alloc.modifierUnitPrices[mIdx];
        }
        norm.price = alloc.unitTotal;
        norm.base_price = alloc.basePrice;
        norm.modifiers_total = alloc.modifiersTotal;
        norm.total = roundMoney(norm.price * norm.quantity);
        norm.product_name = rewriteOrderItemNameModifierPrices(norm.product_name, allResolvedMods);
      } else {
        norm.base_price = rawBase;
        // Authoritative price = combo base price + sum of included modifiers
        if (comboModifiersTotal > 0 || raw.base_price !== undefined || Array.isArray(raw.combo_selections)) {
          norm.price = roundMoney(norm.base_price + comboModifiersTotal);
          norm.total = roundMoney(norm.price * norm.quantity);
        }
      }
      serverSubtotal = roundMoney(serverSubtotal + norm.total);
      continue;
    }

    // Normal / Variable / Legacy modifier product
    const reqMods = Array.isArray(raw.modifiers) ? raw.modifiers : [];
    if (dbProduct) {
      // Optional product variation combination resolution
      const reqVarId = parsePositiveInt(raw.variation_id ?? norm.variation_id);
      const reqVarCode = raw.variation_sku || raw.variation_barcode || norm.variation_sku || norm.variation_barcode || null;
      let resolvedVarRow = null;
      if (reqVarId || (reqVarCode && Number(dbProduct.has_variations || 0) === 1)) {
        const varOvJoin = locIdNum
          ? {
              joinSql: 'LEFT JOIN product_variation_locations pvl_ov ON pvl_ov.variation_id = pv.id AND pvl_ov.location_id = ?',
              params: [locIdNum],
            }
          : buildDefaultOverrideJoinSql('product_variation_locations', 'variation_id', 'pv', 'pvl_ov', {});
        let varSql = `
          SELECT pv.id, pv.product_id, pv.combination_label, pv.sku, pv.barcode,
                 COALESCE(pvl_ov.price, 0.00) AS price
          FROM product_variations pv
          ${varOvJoin.joinSql}
          WHERE pv.product_id = ? AND pv.business_id = ? AND pv.is_deleted = 0
        `;
        const varParams = [...varOvJoin.params, Number(dbProduct.id), biz];
        if (reqVarId) {
          varSql += ' AND pv.id = ?';
          varParams.push(reqVarId);
        } else {
          varSql += ' AND (LOWER(pv.sku) = LOWER(?) OR LOWER(pv.barcode) = LOWER(?))';
          varParams.push(String(reqVarCode).trim(), String(reqVarCode).trim());
        }
        varSql += ' LIMIT 1';
        const [vRows] = await runner.execute(varSql, varParams);
        if (vRows.length === 0) {
          return {
            ok: false,
            message: `Selected variation for "${dbProduct.name}" could not be found.`,
          };
        }
        resolvedVarRow = vRows[0];
        const [vOptRows] = await runner.execute(
          `SELECT pvo.attribute_id, pvo.option_id, va.name AS attribute_name, vo.name AS option_name, vo.color_hex
           FROM product_variation_options pvo
           JOIN variation_attributes va ON pvo.attribute_id = va.id
           JOIN variation_options vo ON pvo.option_id = vo.id
           WHERE pvo.variation_id = ?
           ORDER BY vo.display_order ASC, pvo.option_id ASC`,
          [resolvedVarRow.id]
        );
        norm.variation_id = Number(resolvedVarRow.id);
        norm.variation_sku = resolvedVarRow.sku || null;
        norm.variation_barcode = resolvedVarRow.barcode || null;
        norm.variation_label = resolvedVarRow.combination_label || null;
        norm.variation_options_json = JSON.stringify(
          vOptRows.map((o) => ({
            attribute_id: Number(o.attribute_id),
            attribute_name: o.attribute_name,
            option_id: Number(o.option_id),
            option_name: o.option_name,
            color_hex: o.color_hex || null,
          }))
        );
        const comboLbl = String(resolvedVarRow.combination_label || '').trim();
        if (comboLbl) {
          const lines = String(norm.product_name || dbProduct.name || '').split('\n');
          if (!lines[0].toLowerCase().includes(comboLbl.toLowerCase())) {
            lines[0] = `${dbProduct.name} (${comboLbl})`;
            norm.product_name = lines.join('\n');
          }
        }
      } else {
        norm.variation_id = null;
        norm.variation_sku = null;
        norm.variation_barcode = null;
        norm.variation_label = null;
        norm.variation_options_json = null;
      }

      const modRes = await validateAndResolveProductModifierSelections(
        runner,
        biz,
        dbProduct,
        reqMods,
        { locationId: locIdNum }
      );
      if (!modRes.valid) {
        return { ok: false, message: modRes.error };
      }

      const authoritativeBasePrice = resolvedVarRow
        ? roundMoney(resolvedVarRow.price)
        : roundMoney(dbProduct.price);

      const modifiersTotal = modRes.modifiersTotal;
      const basePrice =
        !isSmartOrder &&
        raw.base_price !== undefined &&
        raw.base_price !== null &&
        Number.isFinite(Number(raw.base_price))
          ? roundMoney(raw.base_price)
          : resolvedVarRow
            ? authoritativeBasePrice
            : modifiersTotal > 0 || reqMods.length > 0
              ? authoritativeBasePrice
              : roundMoney(norm.price);

      norm.modifiers_total = modifiersTotal;
      norm.combo_items = [];
      norm.combo_items_json = null;
      norm.resolved_modifiers = modRes.resolved;

      if (allowPriceOverride) {
        // POS cashier explicitly overrode the cart line price (never allowed on Smart Ordering).
        // Distribute target price proportionally across base product + all selected modifiers.
        const overriddenPrice = roundMoney(Math.max(0, Number(raw.price)));
        const origBase =
          raw.original_base_price !== undefined &&
          raw.original_base_price !== null &&
          Number.isFinite(Number(raw.original_base_price)) &&
          Number(raw.original_base_price) >= 0
            ? roundMoney(raw.original_base_price)
            : authoritativeBasePrice;
        const origModsForAlloc = modRes.resolved.map((m) => {
          const reqMatch = reqMods.find(
            (rm) =>
              (m.modifier_id &&
                parseInt(rm?.modifier_id, 10) === Number(m.modifier_id) &&
                (!m.modifier_set_id ||
                  !rm?.modifier_set_id ||
                  parseInt(rm.modifier_set_id, 10) === Number(m.modifier_set_id))) ||
              String(rm?.modifier_name ?? rm?.name ?? '').trim().toLowerCase() ===
                String(m.modifier_name || '').trim().toLowerCase()
          );
          const origUnit =
            reqMatch?.original_unit_price !== undefined &&
            reqMatch?.original_unit_price !== null &&
            Number.isFinite(Number(reqMatch.original_unit_price)) &&
            Number(reqMatch.original_unit_price) >= 0
              ? roundMoney(reqMatch.original_unit_price)
              : roundMoney(m.unit_price);
          return { ...m, unit_price: origUnit };
        });
        const alloc = allocateProportionalItemPrice({
          originalBasePrice: origBase,
          resolvedModifiers: origModsForAlloc,
          targetUnitPrice: overriddenPrice,
        });
        for (let mIdx = 0; mIdx < modRes.resolved.length; mIdx += 1) {
          modRes.resolved[mIdx].unit_price = alloc.modifierUnitPrices[mIdx];
        }
        norm.price = alloc.unitTotal;
        norm.base_price = alloc.basePrice;
        norm.modifiers_total = alloc.modifiersTotal;
        norm.total = roundMoney(norm.price * norm.quantity);
        norm.product_name = rewriteOrderItemNameModifierPrices(norm.product_name, modRes.resolved);
      } else {
        norm.base_price = basePrice;
        if (resolvedVarRow || modifiersTotal > 0 || reqMods.length > 0 || raw.base_price !== undefined) {
          norm.price = roundMoney(basePrice + modifiersTotal);
          norm.total = roundMoney(norm.price * norm.quantity);
        }
      }
    } else {
      // Custom/unlinked line item (no product_id in products table)
      norm.base_price = norm.price;
      norm.modifiers_total = 0;
      norm.combo_items = [];
      norm.combo_items_json = null;
      norm.resolved_modifiers = [];
    }

    serverSubtotal = roundMoney(serverSubtotal + norm.total);
  }

  return { ok: true, serverSubtotal };
}

/**
 * Bulk-insert immutable `order_item_modifiers` rows for one inserted `order_item`.
 */
async function persistOrderItemModifiers(
  conn,
  orderId,
  orderItemId,
  businessId,
  parentQuantity,
  resolvedModifiers = [],
  locationId = null
) {
  if (!Array.isArray(resolvedModifiers) || resolvedModifiers.length === 0) return;

  const qtyParent = Math.max(1, parseInt(parentQuantity, 10) || 1);
  const locIdVal = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
    ? Number(locationId)
    : null;
  const placeholders = [];
  const params = [];

  for (const mod of resolvedModifiers) {
    const qtyPerUnit = Math.max(1, parseInt(mod.quantity, 10) || 1);
    const totalQty = qtyPerUnit * qtyParent;
    const unitPrice = roundMoney(mod.unit_price);
    const totalPrice = roundMoney(unitPrice * totalQty);

    placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    params.push(
      orderId,
      orderItemId,
      String(businessId),
      locIdVal,
      mod.parent_product_id ?? null,
      mod.included_product_id ?? null,
      mod.included_product_name ?? null,
      mod.included_product_price != null ? roundMoney(mod.included_product_price) : null,
      mod.modifier_set_id ?? null,
      mod.modifier_set_name ?? null,
      mod.modifier_id ?? null,
      String(mod.modifier_name || '').slice(0, 150),
      unitPrice,
      qtyPerUnit,
      totalQty,
      totalPrice
    );
  }

  await conn.execute(
    `INSERT INTO order_item_modifiers
       (order_id, order_item_id, business_id, location_id, parent_product_id,
        included_product_id, included_product_name, included_product_price,
        modifier_set_id, modifier_set_name, modifier_id, modifier_name,
        unit_price, quantity, total_quantity, total_price)
     VALUES ${placeholders.join(', ')}`,
    params
  );
}

/**
 * Batch-attach structured `modifiers` and parsed `combo_items` onto orders or order items.
 * Accepts either an array of orders (`[{ items: [...] }]`) or a flat array of items.
 */
async function attachOrderItemModifiersAndCombos(runner = db, ordersOrItems = []) {
  if (!Array.isArray(ordersOrItems) || ordersOrItems.length === 0) return;

  const flatItems = [];
  for (const entry of ordersOrItems) {
    if (!entry) continue;
    if (Array.isArray(entry.items)) {
      for (const it of entry.items) {
        if (it) flatItems.push(it);
      }
    } else {
      flatItems.push(entry);
    }
  }
  if (flatItems.length === 0) return;

  const itemIds = parsePositiveIntArray(flatItems.map((it) => it.id));
  const modsByOrderItemId = new Map();

  if (itemIds.length > 0) {
    const ph = itemIds.map(() => '?').join(', ');
    const [modRows] = await runner.execute(
      `SELECT id, order_id, order_item_id, parent_product_id,
              included_product_id, included_product_name, included_product_price,
              modifier_set_id, modifier_set_name, modifier_id, modifier_name,
              unit_price, quantity, total_quantity, total_price
         FROM order_item_modifiers
        WHERE order_item_id IN (${ph})
        ORDER BY id ASC`,
      itemIds
    );
    for (const row of modRows) {
      const oiId = Number(row.order_item_id);
      if (!modsByOrderItemId.has(oiId)) modsByOrderItemId.set(oiId, []);
      modsByOrderItemId.get(oiId).push({
        id: Number(row.id),
        order_item_id: oiId,
        parent_product_id: row.parent_product_id != null ? Number(row.parent_product_id) : null,
        included_product_id: row.included_product_id != null ? Number(row.included_product_id) : null,
        included_product_name: row.included_product_name || null,
        included_product_price:
          row.included_product_price != null ? roundMoney(row.included_product_price) : null,
        modifier_set_id: row.modifier_set_id != null ? Number(row.modifier_set_id) : null,
        modifier_set_name: row.modifier_set_name || null,
        modifier_id: row.modifier_id != null ? Number(row.modifier_id) : null,
        modifier_name: row.modifier_name,
        unit_price: roundMoney(row.unit_price),
        quantity: Math.max(1, parseInt(row.quantity, 10) || 1),
        total_quantity: Math.max(1, parseInt(row.total_quantity, 10) || 1),
        total_price: roundMoney(row.total_price),
      });
    }
  }

  for (const item of flatItems) {
    const oiId = item.id != null ? Number(item.id) : null;
    if (!Array.isArray(item.modifiers) || item.modifiers.length === 0) {
      item.modifiers = (oiId && modsByOrderItemId.get(oiId)) || [];
    }
    if (!Array.isArray(item.combo_items) || item.combo_items.length === 0) {
      item.combo_items = safeParseJsonArray(item.combo_items_json);
    }
    if (Array.isArray(item.combo_items) && item.combo_items.length > 0) {
      const modsList = Array.isArray(item.modifiers) ? item.modifiers : [];
      item.combo_items = item.combo_items.map((ci) => {
        if (!ci || typeof ci !== 'object') return ci;
        const incId = ci.included_product_id != null
          ? Number(ci.included_product_id)
          : (ci.product_id != null ? Number(ci.product_id) : null);
        const existingMods = Array.isArray(ci.modifiers) ? ci.modifiers : null;
        const attachedMods = existingMods && existingMods.length > 0
          ? existingMods
          : (incId != null
              ? modsList.filter((m) => Number(m.included_product_id) === incId)
              : []);
        return {
          ...ci,
          included_product_id: incId,
          modifiers: attachedMods,
        };
      });
    }
    if (item.base_price === undefined || item.base_price === null) {
      item.base_price = roundMoney(item.price);
    } else {
      item.base_price = roundMoney(item.base_price);
    }
    item.modifiers_total = roundMoney(item.modifiers_total || 0);
    item.product_type = item.product_type || (item.combo_items.length > 0 ? 'combo' : 'normal');
  }
}

/**
 * Aggregate Today's Report Product & Modifier breakdown strictly from historical
 * order snapshots (`orders`, `order_items`, `order_item_modifiers`). Never joins
 * live `modifiers`, `modifier_sets`, or `modifier_set_products` tables.
 */
async function buildTodaysProductModifierBreakdown(
  runner = db,
  businessId,
  startDt,
  endDt,
  zReportRevenue = {}
) {
  const [itemRows] = await runner.execute(
    `SELECT oi.id AS order_item_id,
            oi.order_id,
            oi.product_id,
            oi.product_name,
            oi.quantity,
            COALESCE(oi.refunded_quantity, 0) AS refunded_quantity,
            oi.price,
            oi.total,
            oi.product_type,
            oi.base_price,
            oi.modifiers_total,
            oi.combo_items_json
       FROM order_items oi
      INNER JOIN orders o ON o.id = oi.order_id
      WHERE o.business_id = ?
        AND o.order_status = 'Completed'
        AND o.created_at >= ?
        AND o.created_at <= ?
        AND COALESCE(o.refund_status, 'None') <> 'Full'
      ORDER BY oi.id ASC`,
    [String(businessId), startDt, endDt]
  );

  const modsByOrderItemId = new Map();
  if (itemRows.length > 0) {
    const oiIds = itemRows.map((r) => Number(r.order_item_id));
    // Chunk IN queries if extremely large day
    for (let i = 0; i < oiIds.length; i += 800) {
      const chunk = oiIds.slice(i, i + 800);
      const ph = chunk.map(() => '?').join(', ');
      const [modRows] = await runner.execute(
        `SELECT order_item_id,
                included_product_id,
                included_product_name,
                included_product_price,
                modifier_set_id,
                modifier_set_name,
                modifier_id,
                modifier_name,
                unit_price,
                quantity
           FROM order_item_modifiers
          WHERE order_item_id IN (${ph})
          ORDER BY id ASC`,
        chunk
      );
      for (const m of modRows) {
        const oiId = Number(m.order_item_id);
        if (!modsByOrderItemId.has(oiId)) modsByOrderItemId.set(oiId, []);
        modsByOrderItemId.get(oiId).push(m);
      }
    }
  }

  const normalMap = new Map();
  const comboMap = new Map();
  let baseProductsTotal = 0;
  let modifiersTotal = 0;

  for (const row of itemRows) {
    const qtySold = Math.max(0, parseInt(row.quantity, 10) || 0);
    const refundQty = Math.min(qtySold, Math.max(0, parseInt(row.refunded_quantity, 10) || 0));
    const netQty = Math.max(0, qtySold - refundQty);
    if (netQty <= 0) continue;

    const baseName = String(row.product_name || 'Product').split(/\r?\n/)[0].trim() || 'Product';
    const mods = modsByOrderItemId.get(Number(row.order_item_id)) || [];
    const comboItems = safeParseJsonArray(row.combo_items_json);
    const isCombo =
      row.product_type === 'combo' ||
      comboItems.length > 0 ||
      mods.some((m) => m.included_product_id != null || (m.included_product_name && String(m.included_product_name).trim() !== ''));

    const perUnitModsSum = roundMoney(
      mods.reduce((sum, m) => sum + roundMoney(m.unit_price) * Math.max(1, parseInt(m.quantity, 10) || 1), 0)
    );
    const effectiveModsPerUnit = mods.length > 0 ? perUnitModsSum : roundMoney(row.modifiers_total || 0);
    const unitBasePrice =
      row.base_price != null
        ? roundMoney(row.base_price)
        : roundMoney(Math.max(0, roundMoney(row.price) - effectiveModsPerUnit));

    const lineBaseNet = roundMoney(unitBasePrice * netQty);
    const lineModsNet = roundMoney(effectiveModsPerUnit * netQty);

    baseProductsTotal = roundMoney(baseProductsTotal + lineBaseNet);
    modifiersTotal = roundMoney(modifiersTotal + lineModsNet);

    if (!isCombo) {
      const prodKey = `${row.product_id ?? 0}|${baseName}|${unitBasePrice.toFixed(2)}`;
      if (!normalMap.has(prodKey)) {
        normalMap.set(prodKey, {
          product_id: row.product_id != null ? Number(row.product_id) : null,
          product_name: baseName,
          unit_base_price: unitBasePrice,
          qty_sold: 0,
          refund_qty: 0,
          net_qty: 0,
          base_net_total: 0,
          modifiers_net_total: 0,
          line_net_total: 0,
          _modsMap: new Map(),
        });
      }
      const entry = normalMap.get(prodKey);
      entry.qty_sold += qtySold;
      entry.refund_qty += refundQty;
      entry.net_qty += netQty;
      entry.base_net_total = roundMoney(entry.base_net_total + lineBaseNet);
      entry.modifiers_net_total = roundMoney(entry.modifiers_net_total + lineModsNet);
      entry.line_net_total = roundMoney(entry.base_net_total + entry.modifiers_net_total);

      for (const m of mods) {
        const modUnit = roundMoney(m.unit_price);
        const modQtyTotal = Math.max(1, parseInt(m.quantity, 10) || 1) * netQty;
        const mKey = `${m.modifier_set_name || ''}|${m.modifier_name}|${modUnit.toFixed(2)}`;
        if (!entry._modsMap.has(mKey)) {
          entry._modsMap.set(mKey, {
            modifier_set_name: m.modifier_set_name || null,
            modifier_name: m.modifier_name,
            unit_price: modUnit,
            qty: 0,
            total: 0,
          });
        }
        const mEntry = entry._modsMap.get(mKey);
        mEntry.qty += modQtyTotal;
        mEntry.total = roundMoney(mEntry.unit_price * mEntry.qty);
      }
    } else {
      const comboKey = `${row.product_id ?? 0}|${baseName}|${unitBasePrice.toFixed(2)}`;
      if (!comboMap.has(comboKey)) {
        comboMap.set(comboKey, {
          product_id: row.product_id != null ? Number(row.product_id) : null,
          combo_name: baseName,
          unit_base_price: unitBasePrice,
          qty_sold: 0,
          refund_qty: 0,
          net_qty: 0,
          base_net_total: 0,
          modifiers_net_total: 0,
          line_net_total: 0,
          _incMap: new Map(),
        });
      }
      const cEntry = comboMap.get(comboKey);
      cEntry.qty_sold += qtySold;
      cEntry.refund_qty += refundQty;
      cEntry.net_qty += netQty;
      cEntry.base_net_total = roundMoney(cEntry.base_net_total + lineBaseNet);
      cEntry.modifiers_net_total = roundMoney(cEntry.modifiers_net_total + lineModsNet);
      cEntry.line_net_total = roundMoney(cEntry.base_net_total + cEntry.modifiers_net_total);

      for (const ci of comboItems) {
        const ciName = String(ci?.name || 'Item').trim();
        const incKey = `${ci?.product_id ?? 0}|${ciName}`;
        if (!cEntry._incMap.has(incKey)) {
          cEntry._incMap.set(incKey, {
            included_product_id: ci?.product_id != null ? Number(ci.product_id) : null,
            included_product_name: ciName,
            qty: 0,
            modifiers_net_total: 0,
            _modsMap: new Map(),
          });
        }
        cEntry._incMap.get(incKey).qty += netQty;
      }

      for (const m of mods) {
        const incName = String(m.included_product_name || 'Combo Item').trim();
        const incKey = `${m.included_product_id ?? 0}|${incName}`;
        if (!cEntry._incMap.has(incKey)) {
          cEntry._incMap.set(incKey, {
            included_product_id: m.included_product_id != null ? Number(m.included_product_id) : null,
            included_product_name: incName,
            qty: netQty,
            modifiers_net_total: 0,
            _modsMap: new Map(),
          });
        }
        const incEntry = cEntry._incMap.get(incKey);
        const modUnit = roundMoney(m.unit_price);
        const modQtyTotal = Math.max(1, parseInt(m.quantity, 10) || 1) * netQty;
        const modLineTotal = roundMoney(modUnit * modQtyTotal);
        incEntry.modifiers_net_total = roundMoney(incEntry.modifiers_net_total + modLineTotal);

        const mKey = `${m.modifier_set_name || ''}|${m.modifier_name}|${modUnit.toFixed(2)}`;
        if (!incEntry._modsMap.has(mKey)) {
          incEntry._modsMap.set(mKey, {
            modifier_set_name: m.modifier_set_name || null,
            modifier_name: m.modifier_name,
            unit_price: modUnit,
            qty: 0,
            total: 0,
          });
        }
        const mEntry = incEntry._modsMap.get(mKey);
        mEntry.qty += modQtyTotal;
        mEntry.total = roundMoney(mEntry.unit_price * mEntry.qty);
      }
    }
  }

  const normalProducts = Array.from(normalMap.values())
    .map((p) => {
      const mods = Array.from(p._modsMap.values()).sort((a, b) =>
        String(a.modifier_name || '').localeCompare(String(b.modifier_name || ''))
      );
      const out = { ...p, modifiers: mods };
      delete out._modsMap;
      return out;
    })
    .sort((a, b) => String(a.product_name || '').localeCompare(String(b.product_name || '')));

  const comboProducts = Array.from(comboMap.values())
    .map((c) => {
      const includedItems = Array.from(c._incMap.values()).map((inc) => {
        const mods = Array.from(inc._modsMap.values()).sort((a, b) =>
          String(a.modifier_name || '').localeCompare(String(b.modifier_name || ''))
        );
        const outInc = { ...inc, modifiers: mods };
        delete outInc._modsMap;
        return outInc;
      });
      const out = { ...c, included_items: includedItems };
      delete out._incMap;
      return out;
    })
    .sort((a, b) => String(a.combo_name || '').localeCompare(String(b.combo_name || '')));

  const grossItemsSubtotal = roundMoney(baseProductsTotal + modifiersTotal);
  const totalProductQty =
    normalProducts.reduce((s, p) => s + Number(p.net_qty || 0), 0) +
    comboProducts.reduce((s, c) => s + Number(c.net_qty || 0), 0);
  const totalModifierQty =
    normalProducts.reduce(
      (s, p) => s + (p.modifiers || []).reduce((ms, m) => ms + Number(m.qty || 0), 0),
      0
    ) +
    comboProducts.reduce(
      (s, c) =>
        s +
        (c.included_items || []).reduce(
          (is, inc) => is + (inc.modifiers || []).reduce((ms, m) => ms + Number(m.qty || 0), 0),
          0
        ),
      0
    );

  return {
    normal_products: normalProducts,
    combo_products: comboProducts,
    totals: {
      product_count: normalProducts.length + comboProducts.length,
      total_product_qty: totalProductQty,
      total_modifier_qty: totalModifierQty,
      base_products_total: baseProductsTotal,
      product_sales: baseProductsTotal,
      modifiers_total: modifiersTotal,
      modifier_sales: modifiersTotal,
      gross_items_subtotal: grossItemsSubtotal,
      grand_total: grossItemsSubtotal,
      discount: roundMoney(zReportRevenue.discount || 0),
      coupons: roundMoney(zReportRevenue.coupons || 0),
      net_sales_excl_tax: roundMoney(zReportRevenue.net_sales || 0),
      gst: roundMoney(zReportRevenue.gst || 0),
      product_based_tax: roundMoney(zReportRevenue.product_based_tax || 0),
      tax_breakdown: Array.isArray(zReportRevenue.tax_breakdown) ? zReportRevenue.tax_breakdown : [],
      round_off: roundMoney(zReportRevenue.round_off || 0),
      final_total_collection: roundMoney(zReportRevenue.total_collection || 0),
    },
  };
}

module.exports = {
  roundMoney,
  allocateProportionalItemPrice,
  rewriteOrderItemNameModifierPrices,
  normalizeStatus,
  parsePositiveIntArray,
  formatModifierRow,
  validateModifierPayload,
  validateModifierSetPayload,
  fetchModifiersForBusiness,
  fetchModifierSetsForBusiness,
  getActiveModifierSetsForProductIds,
  flattenModifierSetsToLegacyModifiers,
  syncLegacyModifiersToProductSet,
  attachModifierSetsToFormattedProducts,
  getParentComboProductIdsForChildIds,
  validateAndResolveProductModifierSelections,
  resolveOrderItemsWithModifiers,
  persistOrderItemModifiers,
  attachOrderItemModifiersAndCombos,
  buildTodaysProductModifierBreakdown,
};
