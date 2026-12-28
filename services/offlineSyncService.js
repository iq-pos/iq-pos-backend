const db = require('../config/db');
const {
  calculateAndPersistOrderCommission,
} = require('./commissionService');
const {
  computeOrderRefundSnapshot,
} = require('../utils/refundCalculator');
const {
  round2,
  computeNormalDiscount,
  computeOrderTotals,
  validateCouponsForCart,
  serializeAppliedCouponsJson,
} = require('../utils/couponValidator');
const {
  getBusinessTaxConfig,
  getProductTaxFeatureState,
  isProductTaxModuleAllowed,
  parseBoolSettingFlag,
  parseJsonField,
  roundPct,
  enrichItemsWithProductTax,
} = require('../utils/taxHelper');
const { computeRoundOff, getBusinessRoundOffSettings } = require('../utils/roundOffCalculator');
const {
  resolveOrderItemsWithModifiers,
  persistOrderItemModifiers,
} = require('../utils/modifierHelper');
const { validateBusinessId } = require('../utils/businessValidator');
const {
  isTransactionStatus,
  insertUnifiedOrderRow,
  isOrderNumberAvailable,
  findOrderAcrossTables,
  transferTransactionToOrders,
} = require('../utils/orderTransactionsHelper');
const { emitToBusiness, emitToLocation } = require('../socket');
const {
  upsertSyncedKitchenTicket,
  emitKitchenTicketsBatchSynced,
} = require('../controllers/kitchenTicketController');
const { getKdsAndTicketSettings } = require('../controllers/settingsController');
const {
  resolveCustomerRecord,
  resolveOrderLocation,
  resolvePaymentMethod,
  resolveTerminal,
  findOpenCashShiftId,
  validateOrderPayments,
  recordOrderPayments,
  applyOrderPointsOnCompletion,
  applyOrderLocationStockDelta,
  redeemAndSnapshotCoupons,
  shouldRunOrderCommission,
  generateOrderNumber,
} = require('../controllers/orderController');
const stockService = require('./stockService');

const VALID_STATUSES = ['Pending', 'KitchenIn', 'Completed', 'Cancelled', 'Canceled'];
const VALID_TYPES = ['QuickSale', 'DineIn'];

async function enrichOfflineItemsWithProductTax(
  conn,
  businessId,
  locationId,
  calcItems = [],
  rawOrder = {},
  rawSourceItems = [],
  existingDbItems = []
) {
  if (
    typeof getProductTaxFeatureState !== 'function' ||
    typeof enrichItemsWithProductTax !== 'function' ||
    typeof parseJsonField !== 'function'
  ) {
    return {
      productBasedTaxEnabled: false,
      items: Array.isArray(calcItems) ? calcItems : [],
    };
  }
  const state = await getProductTaxFeatureState(conn, businessId, locationId);
  const existingById = new Map();
  for (const row of existingDbItems || []) {
    if (row && row.id != null) existingById.set(Number(row.id), row.tax_breakdown);
  }
  const hasExplicitFlag = Object.prototype.hasOwnProperty.call(
    rawOrder || {},
    'product_based_tax_enabled'
  );
  const effectiveEnabled = hasExplicitFlag
    ? Boolean(
        state.product_based_tax_allowed &&
          parseBoolSettingFlag(rawOrder.product_based_tax_enabled, false)
      )
    : state.product_based_tax_enabled;

  const hydratedInputs = calcItems.map((item, idx) => {
    const rawIt = Array.isArray(rawSourceItems) ? rawSourceItems[idx] : null;
    const snap = parseJsonField(rawIt?.tax_breakdown, null);
    if (effectiveEnabled && snap && snap.source === 'product_wise' && snap.product_tax_enabled) {
      return { ...item, tax_breakdown: snap };
    }
    if (
      effectiveEnabled &&
      rawIt &&
      (rawIt.product_tax_enabled === true ||
        rawIt.product_tax_enabled === 1 ||
        rawIt.product_tax_enabled === 'true' ||
        rawIt.product_tax_enabled === '1') &&
      (rawIt.product_tax_percentage !== undefined ||
        Array.isArray(rawIt.product_tax_components))
    ) {
      const explicitPct = roundPct(Math.max(0, Number(rawIt.product_tax_percentage) || 0));
      const explicitName = String(
        rawIt.product_tax_name || (explicitPct === 0 ? 'Exempt (0%)' : 'Product Tax')
      ).trim();
      const explicitType = String(rawIt.product_tax_type || 'custom').trim();
      return {
        ...item,
        tax_breakdown: {
          source: 'product_wise',
          product_tax_enabled: true,
          product_tax_type: explicitType,
          product_tax_id: rawIt.product_tax_id ?? null,
          product_tax_group_id: rawIt.product_tax_group_id ?? null,
          product_tax_name: explicitName,
          product_tax_percentage: explicitPct,
          taxes: Array.isArray(rawIt.product_tax_components)
            ? rawIt.product_tax_components
            : [
                {
                  tax_id:
                    explicitType === 'tax' && rawIt.product_tax_id
                      ? parseInt(rawIt.product_tax_id, 10)
                      : null,
                  name: explicitName,
                  percentage: explicitPct,
                  tax_source: 'product_wise',
                  product_tax_type: explicitType,
                },
              ],
        },
      };
    }
    return {
      ...item,
      tax_breakdown: existingById.get(Number(item.id)) ?? item.tax_breakdown ?? null,
    };
  });

  const { items: enriched } = await enrichItemsWithProductTax(
    conn,
    businessId,
    locationId,
    hydratedInputs,
    {
      featureState: { ...state, product_based_tax_enabled: effectiveEnabled },
    }
  );

  return {
    productBasedTaxEnabled: effectiveEnabled || enriched.some((it) => it.product_tax_enabled),
    items: enriched,
  };
}

function toMysqlDateTime(raw, fallbackDate = new Date()) {
  if (!raw) return fallbackDate.toISOString().slice(0, 19).replace('T', ' ');
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) {
    return fallbackDate.toISOString().slice(0, 19).replace('T', ' ');
  }
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function normalizeModifierSig(rawMods) {
  if (!Array.isArray(rawMods) || rawMods.length === 0) return '';
  return rawMods
    .map((m) => {
      const mId = m.modifier_id ?? m.id ?? '';
      const mName = String(m.modifier_name || m.name || '').trim().toLowerCase();
      const qty = Math.max(1, parseInt(m.quantity, 10) || 1);
      return `${mId}:${mName}:${qty}`;
    })
    .sort()
    .join(',');
}

function buildCanonicalItemCounts(rawItems = []) {
  const map = new Map();
  if (!Array.isArray(rawItems)) return map;
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const pid = raw.product_id ? (parseInt(raw.product_id, 10) || 0) : 0;
    const vid = raw.variation_id ? (parseInt(raw.variation_id, 10) || 0) : 0;
    const pName = String(raw.product_name || '').trim().toLowerCase();
    const price = round2(Math.max(0, parseFloat(raw.price) || 0)).toFixed(2);
    const notes = String(raw.notes || '').trim();
    const modSig = normalizeModifierSig(raw.modifiers);
    const key = `${pid}|${vid}|${pName}|${price}|${notes}|${modSig}`;
    const qty = Math.max(1, parseInt(raw.quantity, 10) || 1);
    map.set(key, (map.get(key) || 0) + qty);
  }
  return map;
}

function areItemMapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a.entries()) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

async function findServerOrderForOfflineSync(conn, businessId, rawOrder, { typeVal, tId, offlineOrderNum }) {
  const srvId = parseInt(rawOrder.server_order_id ?? rawOrder.base_server_order_id ?? 0, 10);
  if (Number.isFinite(srvId) && srvId > 0) {
    const found = await findOrderAcrossTables(conn, srvId, { businessId, forUpdate: true });
    if (found) return found;
  }
  if (typeVal === 'DineIn' && tId && offlineOrderNum) {
    const [txMatch] = await conn.execute(
      `SELECT * FROM transactions
        WHERE business_id = ? AND table_id = ? AND order_number = ?
        LIMIT 1 FOR UPDATE`,
      [businessId, tId, offlineOrderNum]
    );
    if (txMatch.length > 0) return { table: 'transactions', row: txMatch[0] };
    const [ordMatch] = await conn.execute(
      `SELECT * FROM orders
        WHERE business_id = ? AND table_id = ? AND order_number = ?
        LIMIT 1 FOR UPDATE`,
      [businessId, tId, offlineOrderNum]
    );
    if (ordMatch.length > 0) return { table: 'orders', row: ordMatch[0] };
  }
  return null;
}

function normalizeSyncItemPrice(rawPrice, rawQty, rawTotal) {
  const p = parseFloat(rawPrice);
  if (Number.isFinite(p) && p >= 0) return round2(p);
  const q = Math.max(1, parseInt(rawQty ?? 1, 10) || 1);
  const t = parseFloat(rawTotal);
  if (Number.isFinite(t) && t > 0) return round2(t / q);
  return 0;
}

function canonicalSyncModifierSig(item = {}) {
  const rawMods = Array.isArray(item.modifiers)
    ? item.modifiers
    : (Array.isArray(item.resolved_modifiers) ? item.resolved_modifiers : []);
  if (rawMods.length > 0) {
    const parts = rawMods
      .filter((m) => m && typeof m === 'object')
      .map((m) => {
        const incPid = parseInt(m.included_product_id ?? m.includedProductId ?? 0, 10) || 0;
        const incName = String(m.included_product_name ?? m.includedProductName ?? '').trim().toLowerCase();
        const modId = parseInt(m.modifier_id ?? m.modifierId ?? 0, 10) || 0;
        const modName = String(m.modifier_name ?? m.modifierName ?? m.name ?? '').trim().toLowerCase();
        const perUnitQty = parseInt(m.per_unit_quantity ?? m.quantity ?? 1, 10) || 1;
        const unitPrice = round2(parseFloat(m.unit_price ?? m.unitPrice ?? m.price ?? 0) || 0).toFixed(2);
        return `${incPid}:${incName}:${modId}:${modName}:${perUnitQty}:${unitPrice}`;
      })
      .sort();
    if (parts.length > 0) return parts.join(',');
  }
  const nameLines = String(item.product_name || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .slice(1)
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean)
    .sort();
  return nameLines.join(',');
}

function canonicalSyncComboSig(item = {}) {
  const rawCombo = Array.isArray(item.combo_selections)
    ? item.combo_selections
    : (Array.isArray(item.combo_items)
      ? item.combo_items
      : parseJsonField(item.combo_items_json, []));
  if (!Array.isArray(rawCombo) || rawCombo.length === 0) return '';
  return rawCombo
    .map((c) => {
      if (!c || typeof c !== 'object') return '';
      const cid = parseInt(c.included_product_id ?? c.product_id ?? c.id ?? 0, 10) || 0;
      const cname = String(c.name ?? c.included_product_name ?? '').trim().toLowerCase();
      return cid > 0 ? String(cid) : cname;
    })
    .filter(Boolean)
    .sort()
    .join(',');
}

function canonicalSyncItemKey(item = {}) {
  const pid = parseInt(item.product_id ?? 0, 10) || 0;
  const vid = parseInt(item.variation_id ?? 0, 10) || 0;
  const priceStr = normalizeSyncItemPrice(item.price, item.quantity, item.total).toFixed(2);
  const modSig = canonicalSyncModifierSig(item);
  const comboSig = canonicalSyncComboSig(item);
  const notesSig = String(item.notes || '').trim().toLowerCase();
  if (pid > 0) {
    return `${pid}|v:${vid}|p:${priceStr}|m:${modSig}|c:${comboSig}|nt:${notesSig}`;
  }
  const baseName = String(item.product_name || '').split('\n')[0].trim().toLowerCase();
  return `n:${baseName}|v:${vid}|p:${priceStr}|m:${modSig}|c:${comboSig}|nt:${notesSig}`;
}

function normalizeItemCanonicalCountMap(items = []) {
  const counts = new Map();
  for (const it of items || []) {
    if (!it || typeof it !== 'object') continue;
    const qty = Math.max(0, parseInt(it.quantity ?? 1, 10) || 0);
    if (qty <= 0) continue;
    const key = canonicalSyncItemKey(it);
    counts.set(key, (counts.get(key) || 0) + qty);
  }
  return counts;
}

function mergeNonConflictingServerAndOfflineItems({
  serverItemRows = [],
  baseItems = null,
  rawItems = [],
  offlineAddedItems = [],
}) {
  const baseList = Array.isArray(baseItems) ? baseItems : null;
  const rawList = Array.isArray(rawItems) ? rawItems : [];
  const explicitAdded = Array.isArray(offlineAddedItems) ? offlineAddedItems : [];

  // Determine the true net-added offline delta without duplicating existing server items.
  const addedQueue = [];
  if (baseList && rawList.length > 0) {
    const baseCounts = normalizeItemCanonicalCountMap(baseList);
    const rawTotalQty = rawList.reduce((s, it) => s + Math.max(0, parseInt(it?.quantity ?? 1, 10) || 0), 0);
    const baseTotalQty = baseList.reduce((s, it) => s + Math.max(0, parseInt(it?.quantity ?? 1, 10) || 0), 0);
    const rawHasDelta = rawTotalQty > baseTotalQty || !areItemMapsEqual(normalizeItemCanonicalCountMap(rawList), baseCounts);
    if (rawHasDelta) {
      const consumedBase = new Map(baseCounts);
      for (const raw of rawList) {
        if (!raw || typeof raw !== 'object') continue;
        const qty = Math.max(0, parseInt(raw.quantity ?? 1, 10) || 0);
        if (qty <= 0) continue;
        const key = canonicalSyncItemKey(raw);
        const remBase = consumedBase.get(key) || 0;
        if (remBase >= qty) {
          consumedBase.set(key, remBase - qty);
        } else {
          const netQty = qty - remBase;
          consumedBase.set(key, 0);
          addedQueue.push({ ...raw, quantity: netQty });
        }
      }
    } else if (explicitAdded.length > 0) {
      for (const add of explicitAdded) {
        if (!add || typeof add !== 'object') continue;
        const qty = Math.max(0, parseInt(add.quantity ?? 1, 10) || 0);
        if (qty > 0) addedQueue.push({ ...add, quantity: qty });
      }
    }
  } else if (explicitAdded.length > 0) {
    for (const add of explicitAdded) {
      if (!add || typeof add !== 'object') continue;
      const qty = Math.max(0, parseInt(add.quantity ?? 1, 10) || 0);
      if (qty > 0) addedQueue.push({ ...add, quantity: qty });
    }
  }

  // Start with existing server items (preserving their database IDs and snapshots)
  const mergedEntries = serverItemRows.map((row) => ({
    ...row,
    existing_order_item_id: row.id,
    preserve_snapshot: true,
    original_quantity: Math.max(1, parseInt(row.quantity ?? 1, 10) || 1),
    quantity: Math.max(1, parseInt(row.quantity ?? 1, 10) || 1),
    price: normalizeSyncItemPrice(row.price, row.quantity, row.total),
    _qty_incremented: false,
  }));

  const indexByKey = new Map();
  for (let i = 0; i < mergedEntries.length; i++) {
    const key = canonicalSyncItemKey(mergedEntries[i]);
    if (!indexByKey.has(key)) indexByKey.set(key, i);
  }

  for (const add of addedQueue) {
    const qty = Math.max(0, parseInt(add.quantity ?? 1, 10) || 0);
    if (qty <= 0) continue;
    const key = canonicalSyncItemKey(add);
    if (indexByKey.has(key)) {
      const targetIdx = indexByKey.get(key);
      mergedEntries[targetIdx].quantity += qty;
      mergedEntries[targetIdx]._qty_incremented = true;
    } else {
      const newEntry = {
        ...add,
        existing_order_item_id: null,
        preserve_snapshot: false,
        original_quantity: 0,
        quantity: qty,
        _qty_incremented: false,
      };
      indexByKey.set(key, mergedEntries.length);
      mergedEntries.push(newEntry);
    }
  }

  return {
    effectiveMergedInput: mergedEntries,
    deltaItems: addedQueue,
  };
}

/**
 * Combines ALL Primary Terminal items + ALL Sub-Terminal (server) items for an
 * explicit conflict-resolution Merge Order choice (`6 Primary + 8 Sub = 14`).
 * Consolidates identical canonical items by summing quantities so there are no
 * duplicate `order_items` rows, while preserving existing server DB item IDs.
 */
function mergeAllPrimaryAndSubItems({
  serverItemRows = [],
  rawItems = [],
}) {
  const mergedEntries = serverItemRows.map((row) => ({
    ...row,
    existing_order_item_id: row.id,
    preserve_snapshot: true,
    original_quantity: Math.max(1, parseInt(row.quantity ?? 1, 10) || 1),
    quantity: Math.max(1, parseInt(row.quantity ?? 1, 10) || 1),
    price: normalizeSyncItemPrice(row.price, row.quantity, row.total),
    _qty_incremented: false,
  }));

  const indexByKey = new Map();
  for (let i = 0; i < mergedEntries.length; i++) {
    const key = canonicalSyncItemKey(mergedEntries[i]);
    if (!indexByKey.has(key)) indexByKey.set(key, i);
  }

  const addedQueue = [];
  for (const raw of rawItems || []) {
    if (!raw || typeof raw !== 'object') continue;
    const qty = Math.max(0, parseInt(raw.quantity ?? 1, 10) || 0);
    if (qty <= 0) continue;
    addedQueue.push({ ...raw, quantity: qty });
    const key = canonicalSyncItemKey(raw);
    if (indexByKey.has(key)) {
      const targetIdx = indexByKey.get(key);
      mergedEntries[targetIdx].quantity += qty;
      mergedEntries[targetIdx]._qty_incremented = true;
    } else {
      const newEntry = {
        ...raw,
        existing_order_item_id: null,
        preserve_snapshot: false,
        original_quantity: 0,
        quantity: qty,
        price: normalizeSyncItemPrice(raw.price, raw.quantity, raw.total),
        _qty_incremented: false,
      };
      indexByKey.set(key, mergedEntries.length);
      mergedEntries.push(newEntry);
    }
  }

  return {
    effectiveMergedInput: mergedEntries,
    deltaItems: addedQueue,
  };
}

async function loadServerOrderItemsWithModifiers(conn, orderId) {
  const [serverItemRows] = await conn.execute(
    'SELECT id, product_id, variation_id, variation_sku, variation_barcode, variation_label, variation_options_json, product_name, quantity, COALESCE(refunded_quantity, 0) AS refunded_quantity, COALESCE(restored_quantity, 0) AS restored_quantity, price, total, tax_breakdown, notes, product_type, base_price, modifiers_total, combo_items_json FROM order_items WHERE order_id = ? ORDER BY id ASC',
    [orderId]
  );
  if (serverItemRows.length > 0) {
    const srvItemIds = serverItemRows
      .map((r) => Number(r.id))
      .filter((id) => Number.isFinite(id) && id > 0);
    if (srvItemIds.length > 0) {
      const sph = srvItemIds.map(() => '?').join(', ');
      const [srvMods] = await conn.execute(
        `SELECT * FROM order_item_modifiers WHERE order_item_id IN (${sph}) ORDER BY id ASC`,
        srvItemIds
      );
      const modsBySrvItem = new Map();
      for (const m of srvMods) {
        const oid = Number(m.order_item_id);
        if (!modsBySrvItem.has(oid)) modsBySrvItem.set(oid, []);
        modsBySrvItem.get(oid).push({
          parent_product_id: m.parent_product_id != null ? Number(m.parent_product_id) : null,
          included_product_id: m.included_product_id != null ? Number(m.included_product_id) : null,
          included_product_name: m.included_product_name || null,
          included_product_price: m.included_product_price != null ? round2(m.included_product_price) : null,
          modifier_set_id: m.modifier_set_id != null ? Number(m.modifier_set_id) : null,
          modifier_set_name: m.modifier_set_name || null,
          modifier_id: m.modifier_id != null ? Number(m.modifier_id) : null,
          modifier_name: m.modifier_name,
          unit_price: round2(m.unit_price || 0),
          per_unit_quantity: Math.max(1, parseInt(m.quantity ?? m.per_unit_quantity ?? 1, 10) || 1),
          quantity: Math.max(1, parseInt(m.quantity ?? m.per_unit_quantity ?? 1, 10) || 1),
        });
      }
      for (const row of serverItemRows) {
        row.modifiers = modsBySrvItem.get(Number(row.id)) || [];
      }
    }
  }
  return serverItemRows;
}

function sumItemQuantities(items = []) {
  return (items || []).reduce(
    (s, it) => s + Math.max(0, parseInt(it?.quantity ?? 1, 10) || 0),
    0
  );
}

function diffItemsMinusBase(items = [], baseItems = []) {
  const baseMap = normalizeItemCanonicalCountMap(Array.isArray(baseItems) ? baseItems : []);
  const out = [];
  for (const it of items || []) {
    if (!it || typeof it !== 'object') continue;
    const qty = Math.max(0, parseInt(it.quantity ?? 1, 10) || 0);
    if (qty <= 0) continue;
    const key = canonicalSyncItemKey(it);
    const rem = baseMap.get(key) || 0;
    if (rem >= qty) {
      baseMap.set(key, rem - qty);
    } else {
      baseMap.set(key, 0);
      out.push({
        product_id: it.product_id ?? null,
        variation_id: it.variation_id ?? null,
        product_name: String(it.product_name || 'Item'),
        quantity: qty - rem,
        price: normalizeSyncItemPrice(it.price, it.quantity, it.total),
      });
    }
  }
  return out;
}

function buildConflictOrderPayload(serverRow, serverItems, { rawOrder, rawItems, offlineAddedItems }) {
  const baseList = Array.isArray(rawOrder.base_items) ? rawOrder.base_items : [];
  const mergePreview = mergeNonConflictingServerAndOfflineItems({
    serverItemRows: serverItems,
    baseItems: baseList.length > 0 ? baseList : null,
    rawItems,
    offlineAddedItems: baseList.length > 0 ? offlineAddedItems : rawItems,
  });
  const subAddedItems = diffItemsMinusBase(serverItems, baseList);
  const primaryAddedItems = mergePreview.deltaItems.map((it) => ({
    product_id: it.product_id ?? null,
    variation_id: it.variation_id ?? null,
    product_name: String(it.product_name || 'Item'),
    quantity: Math.max(1, parseInt(it.quantity ?? 1, 10) || 1),
    price: normalizeSyncItemPrice(it.price, it.quantity, it.total),
  }));

  const serverOrderSnapshot = {
    ...serverRow,
    items: serverItems.map((r) => ({
      ...r,
      price: normalizeSyncItemPrice(r.price, r.quantity, r.total),
      total: round2(r.total ?? normalizeSyncItemPrice(r.price, r.quantity, r.total) * (parseInt(r.quantity, 10) || 1)),
    })),
  };

  return {
    server_order: serverOrderSnapshot,
    primary_item_count: sumItemQuantities(rawItems),
    sub_item_count: sumItemQuantities(serverItems),
    merged_item_count: sumItemQuantities(mergePreview.effectiveMergedInput),
    primary_added_items: primaryAddedItems,
    sub_added_items: subAddedItems,
  };
}

function buildOmittedChangesSummary({
  rawOrder = {},
  serverOrder = {},
  serverItems = [],
  rawItems = [],
  offlineAddedItems = [],
  targetStatus = '',
}) {
  const addedList = Array.isArray(offlineAddedItems) && offlineAddedItems.length > 0
    ? offlineAddedItems
    : (Array.isArray(rawOrder.base_items)
      ? (() => {
          const baseMap = normalizeItemCanonicalCountMap(rawOrder.base_items);
          const out = [];
          for (const it of rawItems || []) {
            if (!it || typeof it !== 'object') continue;
            const qty = Math.max(0, parseInt(it.quantity ?? 1, 10) || 0);
            if (qty <= 0) continue;
            const key = canonicalSyncItemKey(it);
            const rem = baseMap.get(key) || 0;
            if (rem >= qty) {
              baseMap.set(key, rem - qty);
            } else {
              baseMap.set(key, 0);
              out.push({
                product_id: it.product_id ?? null,
                product_name: it.product_name || 'Item',
                quantity: qty - rem,
                price: normalizeSyncItemPrice(it.price, it.quantity, it.total),
              });
            }
          }
          return out;
        })()
      : []);

  return {
    added_items: addedList.map((it) => ({
      product_id: it.product_id ?? null,
      product_name: String(it.product_name || 'Item'),
      quantity: Math.max(1, parseInt(it.quantity ?? 1, 10) || 1),
      price: normalizeSyncItemPrice(it.price, it.quantity, it.total),
    })),
    target_order_status: targetStatus || String(rawOrder.order_status || ''),
    offline_discount_type: rawOrder.discount_type || 'none',
    offline_discount_value: round2(rawOrder.discount_value || 0),
    offline_discount_amount: round2(rawOrder.discount_amount || 0),
    offline_grand_total: round2(rawOrder.payable_amount ?? rawOrder.grand_total ?? 0),
    server_order_status: String(serverOrder.order_status || ''),
    server_grand_total: round2(serverOrder.payable_amount ?? serverOrder.grand_total ?? 0),
    server_items_count: Array.isArray(serverItems) ? serverItems.length : 0,
  };
}

function detectSubTerminalModification({ rawOrder, serverOrder, serverItems, incomingTermId }) {
  const serverStatus = String(serverOrder.order_status || '').trim();
  const incomingUuid = String(rawOrder.client_order_uuid || '').trim();
  const serverUuid = String(serverOrder.client_order_uuid || '').trim();
  const isSameOfflineUuid = Boolean(incomingUuid && serverUuid && incomingUuid === serverUuid);

  if (serverStatus === 'Completed' && !isSameOfflineUuid) {
    return {
      modified: true,
      closed: true,
      conflictType: 'order_closed',
      reason: `Order ${serverOrder.order_number} is already closed (${serverStatus}) online. Further offline changes were omitted.`,
    };
  }
  if ((serverStatus === 'Cancelled' || serverStatus === 'Canceled') && !isSameOfflineUuid) {
    return {
      modified: true,
      closed: true,
      conflictType: 'order_closed',
      reason: `Order ${serverOrder.order_number} was cancelled online and is already closed.`,
    };
  }

  const baseRev = parseInt(rawOrder.base_revision_number ?? rawOrder.revision_number ?? 0, 10);
  const serverRev = parseInt(serverOrder.revision_number ?? 1, 10) || 1;
  if (Number.isFinite(baseRev) && baseRev > 0 && serverRev !== baseRev) {
    return {
      modified: true,
      closed: false,
      conflictType: 'subterminal_modified',
      reason: `Order ${serverOrder.order_number} revision updated online (${baseRev} → ${serverRev}).`,
    };
  }

  if (Array.isArray(rawOrder.base_items) && Array.isArray(serverItems)) {
    const baseItemCounts = normalizeItemCanonicalCountMap(rawOrder.base_items);
    const serverItemCounts = normalizeItemCanonicalCountMap(serverItems);
    if (!areItemMapsEqual(baseItemCounts, serverItemCounts)) {
      return {
        modified: true,
        closed: false,
        conflictType: 'subterminal_modified',
        reason: `Order ${serverOrder.order_number} items were modified online while Primary POS was offline.`,
      };
    }
  }

  if (rawOrder.base_subtotal !== undefined && rawOrder.base_subtotal !== null) {
    const baseSub = round2(rawOrder.base_subtotal);
    const serverSub = round2(serverOrder.subtotal);
    if (Math.abs(baseSub - serverSub) > 0.05) {
      return {
        modified: true,
        closed: false,
        conflictType: 'subterminal_modified',
        reason: `Order ${serverOrder.order_number} totals were modified online while Primary POS was offline.`,
      };
    }
  }

  const serverLastTerm = serverOrder.last_terminal_id != null
    ? parseInt(serverOrder.last_terminal_id, 10)
    : null;
  if (incomingTermId && serverLastTerm && serverLastTerm !== incomingTermId) {
    return {
      modified: true,
      reason: `Order ${serverOrder.order_number} was modified online by ${serverOrder.last_terminal_name || `Terminal #${serverLastTerm}`}.`,
    };
  }
  if (String(serverOrder.last_terminal_name || '').trim() === 'Smart Ordering') {
    return { modified: true, reason: `Order ${serverOrder.order_number} was updated via Smart Ordering.` };
  }

  const baseItems = Array.isArray(rawOrder.base_items) ? rawOrder.base_items : null;
  const serverMap = buildCanonicalItemCounts(serverItems);
  if (baseItems !== null) {
    if (!areItemMapsEqual(buildCanonicalItemCounts(baseItems), serverMap)) {
      return { modified: true, reason: `Order ${serverOrder.order_number} items changed online on another terminal.` };
    }
  } else if (!areItemMapsEqual(buildCanonicalItemCounts(rawOrder.items || []), serverMap)) {
    return { modified: true, reason: `Order ${serverOrder.order_number} differs from server order without matching baseline.` };
  }

  return { modified: false, reason: '' };
}

function normalizeOfflineItemsFallback(rawItems) {
  let subtotal = 0;
  const items = [];
  for (const raw of rawItems) {
    const qty = Math.max(1, parseInt(raw.quantity, 10) || 1);
    const price = round2(Math.max(0, parseFloat(raw.price) || 0));
    const total = round2(price * qty);
    subtotal = round2(subtotal + total);
    items.push({
      product_id: raw.product_id ? (parseInt(raw.product_id, 10) || null) : null,
      variation_id: raw.variation_id ? (parseInt(raw.variation_id, 10) || null) : null,
      variation_sku: raw.variation_sku || null,
      variation_barcode: raw.variation_barcode || null,
      variation_label: raw.variation_label || null,
      variation_options_json: raw.variation_options_json || null,
      product_name: String(raw.product_name || 'Product').trim(),
      quantity: qty,
      price,
      total,
      product_type: raw.product_type || 'normal',
      base_price: raw.base_price != null ? round2(parseFloat(raw.base_price) || 0) : price,
      modifiers_total: raw.modifiers_total != null ? round2(parseFloat(raw.modifiers_total) || 0) : 0,
      combo_items_json: raw.combo_items ? JSON.stringify(raw.combo_items) : (raw.combo_items_json || null),
      notes: raw.notes != null && String(raw.notes).trim() !== '' ? String(raw.notes).trim() : null,
      resolved_modifiers: Array.isArray(raw.modifiers) ? raw.modifiers.map((m) => ({
        parent_product_id: raw.product_id ? (parseInt(raw.product_id, 10) || null) : null,
        included_product_id: m.included_product_id ? (parseInt(m.included_product_id, 10) || null) : null,
        included_product_name: m.included_product_name || null,
        included_product_price: m.included_product_price != null ? round2(parseFloat(m.included_product_price) || 0) : null,
        modifier_set_id: m.modifier_set_id ? (parseInt(m.modifier_set_id, 10) || null) : null,
        modifier_set_name: m.modifier_set_name || null,
        modifier_id: m.modifier_id ? (parseInt(m.modifier_id, 10) || null) : null,
        modifier_name: String(m.modifier_name || m.name || 'Modifier').trim(),
        quantity: Math.max(1, parseInt(m.quantity, 10) || 1),
        unit_price: round2(Math.max(0, parseFloat(m.unit_price ?? m.price) || 0)),
      })) : [],
    });
  }
  return { items, subtotal };
}

async function findExistingByClientUuid(runner, businessId, clientOrderUuid) {
  const sqlOrder = 'SELECT id, order_number, order_status, order_type, location_id, table_id, table_name, customer_id, notes FROM orders WHERE business_id = ? AND client_order_uuid = ? LIMIT 1';
  const [ordRows] = await runner.execute(sqlOrder, [businessId, clientOrderUuid]);
  if (ordRows.length > 0) return { table: 'orders', row: ordRows[0] };

  const sqlTx = 'SELECT id, order_number, order_status, order_type, location_id, table_id, table_name, customer_id, notes FROM transactions WHERE business_id = ? AND client_order_uuid = ? LIMIT 1';
  const [txRows] = await runner.execute(sqlTx, [businessId, clientOrderUuid]);
  if (txRows.length > 0) return { table: 'transactions', row: txRows[0] };

  return null;
}

/**
 * Processes one offline order inside an isolated DB transaction so individual
 * table conflicts or validation issues never roll back other orders in the chunk.
 */
async function processSingleSyncedOrder(rawOrder, { req, businessId, kdsCfgByLoc, referenceNowMs, shiftIdMap, validateStock = false }) {
  const clientOrderUuid = String(rawOrder?.client_order_uuid || '').trim();
  if (!clientOrderUuid) {
    return { client_order_uuid: null, status: 'failed', kds_persisted: false, error: 'client_order_uuid is required.' };
  }

  const rawItems = Array.isArray(rawOrder.items) ? rawOrder.items : [];
  if (rawItems.length === 0) {
    return { client_order_uuid: clientOrderUuid, status: 'failed', kds_persisted: false, error: 'Order items cannot be empty.' };
  }

  let statusVal = 'Completed';
  if (VALID_STATUSES.includes(rawOrder.order_status)) {
    statusVal = rawOrder.order_status === 'Canceled' ? 'Cancelled' : rawOrder.order_status;
  }
  const typeVal = VALID_TYPES.includes(rawOrder.order_type) ? rawOrder.order_type : 'QuickSale';
  const tId = typeVal === 'DineIn' && rawOrder.table_id != null ? parseInt(rawOrder.table_id, 10) : null;
  const fId = typeVal === 'DineIn' && rawOrder.floor_id != null ? parseInt(rawOrder.floor_id, 10) : null;
  const rawOrderNotes = rawOrder.notes != null && String(rawOrder.notes).trim() !== ''
    ? String(rawOrder.notes).trim()
    : null;
  const offlineOrderNum = rawOrder.offline_order_number
    ? String(rawOrder.offline_order_number).trim().slice(0, 50)
    : (rawOrder.order_number ? String(rawOrder.order_number).trim().slice(0, 50) : null);
  const offlineCreatedAtRaw = rawOrder.offline_created_at || rawOrder.created_at || new Date().toISOString();
  const offlineCreatedSql = toMysqlDateTime(offlineCreatedAtRaw);
  const nowSql = toMysqlDateTime(new Date());
  const requiresKitchenPrep = rawOrder.requires_kitchen_prep !== false && rawOrder.requires_kitchen_prep !== 0;
  const offlineKitchenStatus = rawOrder.offline_kitchen_status || (statusVal === 'Cancelled' ? 'Closed' : 'KitchenIn');
  const newlyVoidItems = Array.isArray(rawOrder.void_items) ? rawOrder.void_items : [];
  const clientTicketUuid = rawOrder.kitchen_ticket?.client_ticket_uuid || rawOrder.client_ticket_uuid || null;
  const offlineAddedItems = Array.isArray(rawOrder.offline_added_items) ? rawOrder.offline_added_items : [];

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    // 1. Idempotency lookup across both orders and transactions by client_order_uuid
    const existing = await findExistingByClientUuid(conn, businessId, clientOrderUuid);
    if (existing) {
      const exRow = existing.row;
      const exLocId = exRow.location_id || null;
      let kdsCfg = exLocId ? kdsCfgByLoc.get(Number(exLocId)) : null;
      if (!kdsCfg) {
        kdsCfg = await getKdsAndTicketSettings(conn, businessId, exLocId);
        if (exLocId) kdsCfgByLoc.set(Number(exLocId), kdsCfg);
      }
      const exIsDineIn = exRow.order_type === 'DineIn';
      const exDirectClose = exIsDineIn
        ? (rawOrder.direct_close_ticket !== undefined
            ? Boolean(rawOrder.direct_close_ticket)
            : Boolean(kdsCfg.direct_close_ticket))
        : false;
      const ticketRes = await upsertSyncedKitchenTicket(conn, {
        orderId: exRow.id,
        orderNumber: exRow.order_number,
        clientOrderUuid,
        clientTicketUuid,
        orderType: exRow.order_type,
        orderStatus: exRow.order_status,
        businessId,
        locationId: exLocId,
        tableId: exRow.table_id,
        tableName: exRow.table_name,
        customerName: exRow.customer_name || null,
        notes: exRow.notes || rawOrderNotes,
        items: [],
        newlyVoidItems,
        offlineCreatedAt: offlineCreatedAtRaw,
        offlineKitchenStatus,
        requiresKitchenPrep,
        directCloseTicket: exDirectClose,
        kdsSyncWindowMinutes: kdsCfg.kds_sync_window_minutes,
        referenceNowMs,
      });
      await conn.commit();
      return {
        client_order_uuid: clientOrderUuid,
        status: 'already_synced',
        server_order_id: exRow.id,
        order_number: exRow.order_number,
        ticket_id: ticketRes?.ticket_id || null,
        kitchen_ticket_status: ticketRes?.kitchen_ticket_status || null,
        kds_persisted: Boolean(ticketRes?.ticket_id),
        is_active_kds: Boolean(ticketRes?.is_active_kds),
      };
    }

    // 2. Compare against existing server order (e.g. Order #101 modified offline after caching)
    const rawTermId = rawOrder.terminal_id ?? req.headers?.['x-terminal-id'];
    const incomingTermId = rawTermId ? (parseInt(rawTermId, 10) || null) : null;
    const matchedServer = await findServerOrderForOfflineSync(conn, businessId, rawOrder, {
      typeVal,
      tId,
      offlineOrderNum,
    });

    if (matchedServer) {
      const serverRow = matchedServer.row;
      const sourceTable = matchedServer.table;
      const serverItemRows = await loadServerOrderItemsWithModifiers(conn, serverRow.id);
      const conflictCheck = detectSubTerminalModification({
        rawOrder,
        serverOrder: serverRow,
        serverItems: serverItemRows,
        incomingTermId,
      });

      if (conflictCheck.modified) {
        const omittedSummary = buildOmittedChangesSummary({
          rawOrder,
          serverOrder: serverRow,
          serverItems: serverItemRows,
          rawItems,
          offlineAddedItems,
          targetStatus: statusVal,
        });
        const conflictDetails = conflictCheck.closed
          ? {}
          : buildConflictOrderPayload(serverRow, serverItemRows, {
              rawOrder,
              rawItems,
              offlineAddedItems,
            });
        await conn.rollback();
        return {
          client_order_uuid: clientOrderUuid,
          status: conflictCheck.closed ? 'omitted_order_closed' : 'omitted_subterminal_modified',
          conflict_type: conflictCheck.conflictType || (conflictCheck.closed ? 'order_closed' : 'subterminal_modified'),
          order_closed: Boolean(conflictCheck.closed),
          server_order_id: serverRow.id,
          order_number: serverRow.order_number,
          table_id: serverRow.table_id ?? tId,
          table_name: serverRow.table_name ?? rawOrder.table_name ?? null,
          occupied_by_order: serverRow.order_number,
          kds_persisted: false,
          error: conflictCheck.reason,
          omitted_changes: omittedSummary,
          ...conflictDetails,
        };
      }

      const preMergePlan = mergeNonConflictingServerAndOfflineItems({
        serverItemRows,
        baseItems: rawOrder.base_items,
        rawItems,
        offlineAddedItems,
      });
      const itemsChanged =
        preMergePlan.deltaItems.length > 0 ||
        preMergePlan.effectiveMergedInput.some((e) => e._qty_incremented) ||
        !areItemMapsEqual(normalizeItemCanonicalCountMap(rawItems), normalizeItemCanonicalCountMap(serverItemRows));
      const statusChanged = statusVal !== serverRow.order_status;
      const incomingDiscType = typeof rawOrder.discount_type === 'string'
        ? rawOrder.discount_type.trim().toLowerCase()
        : (serverRow.discount_type || 'none');
      const incomingDiscVal = round2(Math.max(0, parseFloat(rawOrder.discount_value ?? serverRow.discount_value) || 0));
      const incomingDiscAmt = round2(Math.max(0, parseFloat(rawOrder.discount_amount ?? serverRow.discount_amount) || 0));
      const discountChanged =
        incomingDiscType !== String(serverRow.discount_type || 'none').trim().toLowerCase() ||
        Math.abs(incomingDiscVal - round2(serverRow.discount_value || 0)) > 0.01 ||
        Math.abs(incomingDiscAmt - round2(serverRow.discount_amount || 0)) > 0.01;
      const hasExplicitCouponInput =
        Boolean(rawOrder.remove_coupon) ||
        Object.prototype.hasOwnProperty.call(rawOrder, 'coupons') ||
        Object.prototype.hasOwnProperty.call(rawOrder, 'applied_coupons') ||
        Object.prototype.hasOwnProperty.call(rawOrder, 'applied_coupons_json') ||
        Object.prototype.hasOwnProperty.call(rawOrder, 'coupon_code');
      const incomingCouponAmt = round2(Math.max(0, parseFloat(rawOrder.coupon_discount_amount ?? serverRow.coupon_discount_amount) || 0));
      const couponChanged =
        hasExplicitCouponInput ||
        Math.abs(incomingCouponAmt - round2(serverRow.coupon_discount_amount || 0)) > 0.01;
      const taxChanged =
        (Object.prototype.hasOwnProperty.call(rawOrder, 'tax_group_id') &&
          (rawOrder.tax_group_id ?? null) != (serverRow.tax_group_id ?? null)) ||
        (rawOrder.tax_percentage !== undefined &&
          rawOrder.tax_percentage !== null &&
          Math.abs(parseFloat(rawOrder.tax_percentage) - parseFloat(serverRow.tax_percentage ?? 0)) > 0.01) ||
        (rawOrder.tax_amount !== undefined &&
          rawOrder.tax_amount !== null &&
          Math.abs(round2(rawOrder.tax_amount) - round2(serverRow.tax_amount || 0)) > 0.01);
      const paymentChanged =
        Boolean(rawOrder.payment_method && String(rawOrder.payment_method).trim() !== String(serverRow.payment_method || '').trim()) ||
        (Array.isArray(rawOrder.split_payments) && rawOrder.split_payments.length > 0);
      if (!itemsChanged && !statusChanged && !discountChanged && !couponChanged && !taxChanged && !paymentChanged) {
        await conn.commit();
        return {
          client_order_uuid: clientOrderUuid,
          status: 'already_synced',
          server_order_id: serverRow.id,
          order_number: serverRow.order_number,
          location_id: serverRow.location_id || null,
          kds_persisted: true,
          is_active_kds: isTransactionStatus(serverRow.order_status),
        };
      }

      // Unmodified online order + local offline additions -> merge additions into existing order!
      const orderLocationId = serverRow.location_id || parseInt(rawOrder.location_id, 10) || req.locationId || null;
      let kdsCfg = kdsCfgByLoc.get(Number(orderLocationId || 0));
      if (!kdsCfg) {
        kdsCfg = await getKdsAndTicketSettings(conn, businessId, orderLocationId);
        kdsCfgByLoc.set(Number(orderLocationId || 0), kdsCfg);
      }
      const terminal = await resolveTerminal(rawTermId, businessId, conn);
      const termId = terminal?.id ?? incomingTermId;
      const termName = terminal?.terminal_name ?? (rawOrder.terminal_name || null);
      const userId = rawOrder.user_id ?? req.user?.id ?? serverRow.user_id ?? null;
      const userName = rawOrder.username ?? req.user?.username ?? serverRow.username ?? null;

      const effectiveMergedInput = preMergePlan.effectiveMergedInput;

      const baseNormMerged = effectiveMergedInput.map((raw) => {
        const qty = Math.max(1, parseInt(raw.quantity, 10) || 1);
        const price = round2(Math.max(0, parseFloat(raw.price) || 0));
        return {
          product_id: raw.product_id ? (parseInt(raw.product_id, 10) || null) : null,
          variation_id: raw.variation_id ? (parseInt(raw.variation_id, 10) || null) : null,
          variation_sku: raw.variation_sku || null,
          variation_barcode: raw.variation_barcode || null,
          variation_label: raw.variation_label || null,
          variation_options_json: raw.variation_options_json || null,
          product_name: String(raw.product_name || 'Product').trim(),
          quantity: qty,
          price,
          total: round2(price * qty),
          notes: raw.notes != null && String(raw.notes).trim() !== '' ? String(raw.notes).trim() : null,
        };
      });
      let mergedItems = [...baseNormMerged];
      let mergedSubtotal = mergedItems.reduce((s, i) => round2(s + i.total), 0);
      try {
        const modRes = await resolveOrderItemsWithModifiers(
          conn,
          businessId,
          effectiveMergedInput,
          mergedItems,
          { existingOrderId: serverRow.id, locationId: orderLocationId }
        );
        if (modRes.ok) {
          mergedSubtotal = modRes.serverSubtotal;
          mergedItems = mergedItems.map((it, idx) => ({ ...it, notes: baseNormMerged[idx]?.notes || null }));
        } else {
          const fb = normalizeOfflineItemsFallback(effectiveMergedInput);
          mergedItems = fb.items;
          mergedSubtotal = fb.subtotal;
        }
      } catch (_) {
        const fb = normalizeOfflineItemsFallback(effectiveMergedInput);
        mergedItems = fb.items;
        mergedSubtotal = fb.subtotal;
      }

      const rawDiscountType = typeof rawOrder.discount_type === 'string' ? rawOrder.discount_type.trim().toLowerCase() : (serverRow.discount_type || 'none');
      const discountTypeVal = (rawDiscountType === 'fixed' || rawDiscountType === 'percentage') ? rawDiscountType : 'none';
      const discountVal = round2(Math.max(0, parseFloat(rawOrder.discount_value ?? serverRow.discount_value) || 0));
      const normalDiscountAmt = computeNormalDiscount(mergedSubtotal, discountTypeVal, discountVal);

      const hasExplicitMergedTaxGroup = Object.prototype.hasOwnProperty.call(rawOrder, 'tax_group_id');
      const resolvedMergedTaxGroupId = hasExplicitMergedTaxGroup
        ? rawOrder.tax_group_id
        : (serverRow.tax_group_id !== undefined ? serverRow.tax_group_id : undefined);
      const bizTaxCfg = await getBusinessTaxConfig(conn, businessId, {
        overrideTaxGroupId: resolvedMergedTaxGroupId,
        locationId: orderLocationId,
      });
      const reqTaxPct = parseFloat(rawOrder.tax_percentage ?? serverRow.tax_percentage);
      const effectiveTaxPct = Number.isFinite(reqTaxPct) && reqTaxPct >= 0 ? round2(reqTaxPct) : bizTaxCfg.fallbackTaxPercentage;

      const offlineMergedTax = await enrichOfflineItemsWithProductTax(
        conn,
        businessId,
        orderLocationId,
        mergedItems,
        rawOrder,
        effectiveMergedInput,
        serverItemRows
      );

      const rawAppliedCoupons = (() => {
        if (rawOrder.remove_coupon === true) return [];
        if (Array.isArray(rawOrder.coupons)) return rawOrder.coupons;
        if (Array.isArray(rawOrder.applied_coupons)) return rawOrder.applied_coupons;
        if (rawOrder.applied_coupons_json) {
          const parsed = parseJsonField(rawOrder.applied_coupons_json, null);
          if (Array.isArray(parsed)) return parsed;
        }
        if (rawOrder.coupon_code || rawOrder.applied_coupon_code || rawOrder.coupon_id || rawOrder.applied_coupon_id) {
          return [{
            coupon_id: rawOrder.coupon_id ?? rawOrder.applied_coupon_id ?? null,
            coupon_code: rawOrder.coupon_code ?? rawOrder.applied_coupon_code ?? null,
            quantity: rawOrder.coupon_quantity ?? 1,
          }];
        }
        if (!Object.prototype.hasOwnProperty.call(rawOrder, 'coupons') &&
            !Object.prototype.hasOwnProperty.call(rawOrder, 'applied_coupons') &&
            !Object.prototype.hasOwnProperty.call(rawOrder, 'applied_coupons_json') &&
            serverRow.applied_coupons_json) {
          const parsedSrv = parseJsonField(serverRow.applied_coupons_json, null);
          if (Array.isArray(parsedSrv)) return parsedSrv;
        }
        return [];
      })();
      const mergedTotalQty = offlineMergedTax.items.reduce(
        (s, it) => s + Math.max(1, parseInt(it?.quantity ?? 1, 10) || 1),
        0
      );
      const offlineNormalDiscountOverride =
        discountTypeVal === 'none' && parseFloat(rawOrder.discount_amount) > 0
          ? round2(parseFloat(rawOrder.discount_amount) || 0)
          : null;
      const effectiveNormDiscForCoupon =
        offlineNormalDiscountOverride !== null ? offlineNormalDiscountOverride : normalDiscountAmt;
      let mergedCouponEntries = [];
      if (rawAppliedCoupons.length > 0) {
        const cValMerged = await validateCouponsForCart({
          runner: conn,
          businessId,
          locationId: orderLocationId,
          couponsInput: rawAppliedCoupons,
          subtotal: mergedSubtotal,
          totalQuantity: mergedTotalQty,
          normalDiscountAmount: effectiveNormDiscForCoupon,
          lockForUpdate: serverRow.order_status !== 'Completed' && statusVal === 'Completed',
        });
        if (cValMerged.ok) {
          mergedCouponEntries = cValMerged.appliedCoupons || [];
        } else if (serverRow.applied_coupons_json &&
            !Object.prototype.hasOwnProperty.call(rawOrder, 'coupons') &&
            !Object.prototype.hasOwnProperty.call(rawOrder, 'applied_coupons')) {
          const srvParsedCoupons = parseJsonField(serverRow.applied_coupons_json, []);
          if (Array.isArray(srvParsedCoupons)) mergedCouponEntries = srvParsedCoupons;
        }
      }

      const totals = computeOrderTotals({
        subtotal: mergedSubtotal,
        normalDiscountType: discountTypeVal,
        normalDiscountValue: discountVal,
        normalDiscountAmountOverride: offlineNormalDiscountOverride,
        taxPercentage: effectiveTaxPct,
        taxGroup: bizTaxCfg.activeTaxGroup,
        coupons: mergedCouponEntries,
        items: offlineMergedTax.items,
        productBasedTaxEnabled: offlineMergedTax.productBasedTaxEnabled,
      });

      const serverRoundOffCfg = await getBusinessRoundOffSettings(conn, businessId, orderLocationId);
      const roundOffSettings =
        rawOrder.round_off_enabled !== undefined && rawOrder.round_off_enabled !== null
          ? {
              enabled: parseBoolSettingFlag(rawOrder.round_off_enabled, serverRoundOffCfg.enabled),
              type: rawOrder.round_off_type || serverRoundOffCfg.type || 'Round Up',
              value:
                Number(rawOrder.round_off_value) > 0
                  ? Number(rawOrder.round_off_value)
                  : (Number(serverRoundOffCfg.value) || 0.05),
            }
          : serverRoundOffCfg;
      const ro = (statusVal === 'Completed' || roundOffSettings.enabled)
        ? computeRoundOff(totals.grand_total, roundOffSettings)
        : { original_amount: totals.grand_total, round_off_amount: 0, payable_amount: totals.grand_total };
      const finalGrandTotalVal = roundOffSettings.enabled ? ro.payable_amount : totals.grand_total;

      const rawPayInput = rawOrder.payment_method || serverRow.payment_method || 'Cash';
      const resolvedPay = await resolvePaymentMethod(rawPayInput, { channel: 'POS', strict: false, runner: conn, businessId, locationId: orderLocationId });
      const finalPaymentMethod = resolvedPay.ok ? resolvedPay.name : (rawPayInput || 'Cash');

      const nextRev = (parseInt(serverRow.revision_number ?? 1, 10) || 1) + 1;
      const isCompletingNow = serverRow.order_status !== 'Completed' && statusVal === 'Completed';
      const shouldTransfer = sourceTable === 'transactions' && (statusVal === 'Completed' || statusVal === 'Cancelled');

      let cashShiftId = serverRow.cash_shift_id || null;
      if (rawOrder.client_shift_uuid && shiftIdMap[rawOrder.client_shift_uuid]) {
        cashShiftId = shiftIdMap[rawOrder.client_shift_uuid];
      } else if (!cashShiftId) {
        cashShiftId = await findOpenCashShiftId(businessId, conn, orderLocationId);
      }

      const mergedPrimaryCoupon = mergedCouponEntries[0]?.coupon || null;
      const mergedAppliedCouponsJson = serializeAppliedCouponsJson(totals.applied_coupons);
      const mergedPaxVal =
        rawOrder.pax !== undefined && rawOrder.pax !== null && Number.isFinite(parseInt(rawOrder.pax, 10))
          ? Math.max(1, parseInt(rawOrder.pax, 10))
          : (serverRow.pax ?? null);
      const mergedCustId =
        rawOrder.customer_id !== undefined && rawOrder.customer_id !== null
          ? parseInt(rawOrder.customer_id, 10) || serverRow.customer_id || null
          : (serverRow.customer_id ?? null);
      const mergedCustName =
        rawOrder.customer_name !== undefined && rawOrder.customer_name !== null && String(rawOrder.customer_name).trim() !== ''
          ? String(rawOrder.customer_name).trim().substring(0, 150)
          : (serverRow.customer_name ?? null);
      const mergedCustPhone =
        rawOrder.customer_phone !== undefined && rawOrder.customer_phone !== null && String(rawOrder.customer_phone).trim() !== ''
          ? String(rawOrder.customer_phone).trim().substring(0, 30)
          : (serverRow.customer_phone ?? null);

      const updateFields = {
        client_order_uuid: clientOrderUuid,
        offline_order_number: offlineOrderNum || serverRow.offline_order_number || null,
        offline_created_at: offlineCreatedSql || serverRow.offline_created_at || null,
        order_status: statusVal,
        payment_status: statusVal === 'Completed' ? 'Paid' : (statusVal === 'Cancelled' ? 'Cancelled' : serverRow.payment_status),
        payment_method: finalPaymentMethod,
        cash_shift_id: cashShiftId,
        pax: mergedPaxVal,
        customer_id: mergedCustId,
        customer_name: mergedCustName,
        customer_phone: mergedCustPhone,
        subtotal: totals.subtotal,
        discount_type: discountTypeVal,
        discount_value: discountVal,
        discount_amount: totals.normal_discount_amount,
        applied_coupon_id: mergedPrimaryCoupon ? mergedPrimaryCoupon.id : null,
        applied_coupon_code: mergedPrimaryCoupon ? mergedPrimaryCoupon.coupon_code : null,
        coupon_discount_amount: totals.coupon_discount_amount,
        coupon_before_gst_amount: totals.coupon_before_gst_amount || 0,
        coupon_after_gst_amount: totals.coupon_after_gst_amount || 0,
        coupon_deduction_mode: totals.deduction_mode,
        applied_coupons_json: mergedAppliedCouponsJson,
        tax_group_id: totals.tax_group_id ?? null,
        tax_group_name: totals.tax_group_name ?? null,
        tax_percentage: totals.tax_percentage,
        tax_amount: totals.tax_amount,
        tax_breakdown: Array.isArray(totals.tax_breakdown) && totals.tax_breakdown.length > 0 ? JSON.stringify(totals.tax_breakdown) : null,
        grand_total: finalGrandTotalVal,
        original_amount: ro.original_amount,
        round_off_amount: ro.round_off_amount,
        payable_amount: ro.payable_amount,
        round_off_enabled: roundOffSettings.enabled ? 1 : 0,
        round_off_type: roundOffSettings.enabled ? (roundOffSettings.type || 'Round Up') : null,
        round_off_value: roundOffSettings.enabled ? (parseFloat(roundOffSettings.value) || 0.05) : null,
        revision_number: nextRev,
        last_terminal_id: termId,
        last_terminal_name: termName,
        is_offline_synced: 1,
        synced_at: nowSql,
      };

      if (shouldTransfer) {
        await transferTransactionToOrders(conn, serverRow, updateFields);
      } else {
        await conn.execute(
          `UPDATE \`${sourceTable}\`
              SET client_order_uuid = ?, offline_order_number = COALESCE(?, offline_order_number), offline_created_at = COALESCE(?, offline_created_at),
                  order_status = ?, payment_status = ?, payment_method = ?, cash_shift_id = COALESCE(?, cash_shift_id),
                  pax = ?, customer_id = ?,
                  subtotal = ?, discount_type = ?, discount_value = ?, discount_amount = ?,
                  applied_coupon_id = ?, applied_coupon_code = ?, coupon_discount_amount = ?,
                  coupon_before_gst_amount = ?, coupon_after_gst_amount = ?, coupon_deduction_mode = ?, applied_coupons_json = ?,
                  tax_group_id = ?, tax_group_name = ?, tax_percentage = ?, tax_amount = ?, tax_breakdown = ?,
                  grand_total = ?, original_amount = ?, round_off_amount = ?, payable_amount = ?,
                  round_off_enabled = ?, round_off_type = ?, round_off_value = ?,
                  revision_number = ?, last_terminal_id = ?, last_terminal_name = ?,
                  is_offline_synced = 1, synced_at = ?
            WHERE id = ?`,
          [
            updateFields.client_order_uuid, updateFields.offline_order_number, updateFields.offline_created_at,
            updateFields.order_status, updateFields.payment_status, updateFields.payment_method, updateFields.cash_shift_id,
            updateFields.pax, updateFields.customer_id,
            updateFields.subtotal, updateFields.discount_type, updateFields.discount_value, updateFields.discount_amount,
            updateFields.applied_coupon_id, updateFields.applied_coupon_code, updateFields.coupon_discount_amount,
            updateFields.coupon_before_gst_amount, updateFields.coupon_after_gst_amount, updateFields.coupon_deduction_mode, updateFields.applied_coupons_json,
            updateFields.tax_group_id, updateFields.tax_group_name, updateFields.tax_percentage, updateFields.tax_amount, updateFields.tax_breakdown,
            updateFields.grand_total, updateFields.original_amount, updateFields.round_off_amount, updateFields.payable_amount,
            updateFields.round_off_enabled, updateFields.round_off_type, updateFields.round_off_value,
            nextRev, termId, termName, nowSql, serverRow.id,
          ]
        );
      }

      // Compute previous item quantities for stock delta BEFORE updating existing / inserting newly added items
      const prevQtyMap = new Map();
      const prevServerRowById = new Map();
      for (const prev of serverItemRows) {
        if (prev.id) prevServerRowById.set(Number(prev.id), prev);
        if (prev.product_id) {
          const sk = `${prev.product_id}:${prev.variation_id || 0}`;
          prevQtyMap.set(sk, (prevQtyMap.get(sk) || 0) + (parseInt(prev.quantity, 10) || 0));
        }
      }

      // Preserve unchanged existing order_items rows & their modifiers; only update
      // changed quantities/tax snapshots and INSERT genuinely newly added offline items.
      const itemTaxBreakdowns = Array.isArray(totals.item_tax_breakdowns) ? totals.item_tax_breakdowns : [];
      for (let idx = 0; idx < mergedItems.length; idx++) {
        const item = mergedItems[idx];
        const itemSnap = itemTaxBreakdowns[idx] || null;
        const inputMeta = idx < effectiveMergedInput.length ? effectiveMergedInput[idx] : null;
        const existingItemId =
          inputMeta && inputMeta.existing_order_item_id
            ? Number(inputMeta.existing_order_item_id)
            : null;
        const resolvedMods = Array.isArray(item.resolved_modifiers) ? item.resolved_modifiers : [];

        if (existingItemId && prevServerRowById.has(existingItemId)) {
          const prevRow = prevServerRowById.get(existingItemId);
          const prevQty = parseInt(prevRow.quantity, 10) || 1;
          const nextQty = parseInt(item.quantity, 10) || prevQty;
          const nextTotal = round2(item.total);
          const nextSnapStr = itemSnap ? JSON.stringify(itemSnap) : (prevRow.tax_breakdown ?? null);
          const prevSnapStr =
            prevRow.tax_breakdown != null && typeof prevRow.tax_breakdown !== 'string'
              ? JSON.stringify(prevRow.tax_breakdown)
              : (prevRow.tax_breakdown ?? null);

          if (nextQty !== prevQty) {
            await conn.execute(
              'UPDATE order_items SET quantity = ?, total = ?, tax_breakdown = ? WHERE id = ?',
              [nextQty, nextTotal, nextSnapStr, existingItemId]
            );
            await conn.execute(
              'UPDATE order_item_modifiers SET total_quantity = quantity * ?, total_price = ROUND(unit_price * quantity * ?, 2) WHERE order_item_id = ?',
              [nextQty, nextQty, existingItemId]
            );
          } else if (nextSnapStr && nextSnapStr !== prevSnapStr) {
            await conn.execute(
              'UPDATE order_items SET tax_breakdown = ? WHERE id = ?',
              [nextSnapStr, existingItemId]
            );
          }
          item.id = existingItemId;
          const existingMods = Array.isArray(prevRow.modifiers) && prevRow.modifiers.length > 0
            ? prevRow.modifiers
            : resolvedMods;
          item.modifiers = existingMods.map((m) => ({
            ...m,
            total_quantity: (m.per_unit_quantity || m.quantity || 1) * item.quantity,
            total_price: round2((m.unit_price || 0) * (m.per_unit_quantity || m.quantity || 1) * item.quantity),
          }));
          delete item.resolved_modifiers;
          delete item.combo_items_json;
          continue;
        }

        const [insItem] = await conn.execute(
          `INSERT INTO order_items
             (order_id, business_id, location_id, product_id, variation_id, variation_sku, variation_barcode, variation_label, variation_options_json,
              product_name, quantity, price, total, tax_breakdown, product_type, base_price, modifiers_total, combo_items_json, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            serverRow.id, businessId, orderLocationId, item.product_id,
            item.variation_id || null, item.variation_sku || null, item.variation_barcode || null, item.variation_label || null,
            typeof item.variation_options_json === 'string'
              ? item.variation_options_json
              : (item.variation_options_json ? JSON.stringify(item.variation_options_json) : null),
            item.product_name, item.quantity,
            item.price, item.total, itemSnap ? JSON.stringify(itemSnap) : null,
            item.product_type || 'normal', item.base_price ?? item.price, item.modifiers_total ?? 0,
            item.combo_items_json || null, item.notes || null,
          ]
        );
        await persistOrderItemModifiers(conn, serverRow.id, insItem.insertId, businessId, item.quantity, resolvedMods, orderLocationId);
        item.id = insItem.insertId;
        item.modifiers = resolvedMods.map((m) => ({
          ...m,
          total_quantity: (m.quantity || 1) * item.quantity,
          total_price: round2((m.unit_price || 0) * (m.quantity || 1) * item.quantity),
        }));
        delete item.resolved_modifiers;
        delete item.combo_items_json;
      }

      if (statusVal === 'Cancelled' && serverRow.order_status !== 'Cancelled') {
        const restorableFromServer = serverItemRows
          .map((it) => ({
            product_id: it.product_id,
            variation_id: it.variation_id || null,
            quantity: Math.max(
              0,
              (parseInt(it.quantity, 10) || 0) -
                (parseInt(it.refunded_quantity, 10) || 0) -
                (parseInt(it.restored_quantity, 10) || 0)
            ),
          }))
          .filter((it) => it.product_id && it.quantity > 0);
        if (restorableFromServer.length > 0) {
          await stockService.restoreOrderStock(conn, {
            businessId,
            locationId: orderLocationId,
            items: restorableFromServer,
            orderId: serverRow.id,
            terminalId: termId,
            userId,
            changeType: 'Cancellation',
            notes: `Offline Cancelled Order #${serverRow.order_number}`,
            enforceOrderItemCap: false,
          });
        }
      } else if (statusVal !== 'Cancelled') {
        const shouldCheckMergeStock = Boolean(validateStock || rawOrder?.validate_stock);
        const mergeRes = await stockService.applyTransactionalStockDelta(conn, {
          businessId,
          locationId: orderLocationId,
          items: mergedItems,
          previousQtyMap: prevQtyMap,
          orderId: serverRow.id,
          orderNumber: serverRow.order_number,
          terminalId: termId,
          userId,
          changeTypeSale: 'Sale',
          changeTypeRestore: 'Restock',
          notesPrefix: 'Offline Update',
          throwOnInsufficient: shouldCheckMergeStock,
        });
        if (mergeRes.stockShortages.length > 0) {
          console.warn(`[OfflineSync] Stock shortage recorded on merged Order #${serverRow.order_number}:`, mergeRes.stockShortages);
        }
      }

      if (isCompletingNow) {
        const payVal = await validateOrderPayments(conn, {
          businessId, locationId: orderLocationId, paymentMethod: finalPaymentMethod,
          rawSplitPayments: rawOrder.split_payments, payableAmount: ro.payable_amount,
          customerId: serverRow.customer_id, status: statusVal, shouldSettleBalances: true,
          rawPointsUsed: rawOrder.points_used ?? rawOrder.points_redeemed ?? 0, channel: 'POS',
        });
        await recordOrderPayments(conn, {
          orderId: serverRow.id, orderNumber: serverRow.order_number, businessId,
          locationId: orderLocationId, cashShiftId, terminalId: termId,
          paymentMethod: payVal.ok ? payVal.paymentMethod : finalPaymentMethod,
          splitLines: payVal.ok ? payVal.splitLines : [], payableAmount: ro.payable_amount,
          pointsRedeemed: payVal.pointsRedeemed || 0,
        });
        if (totals.applied_coupons.length > 0) {
          try {
            await redeemAndSnapshotCoupons(conn, {
              orderId: serverRow.id,
              businessId,
              locationId: orderLocationId,
              appliedEntries: totals.applied_coupons,
            });
          } catch (couponErr) {
            console.warn('[OfflineSync] merged coupon redemption warning:', couponErr.message);
          }
        }
        if (await shouldRunOrderCommission(conn, businessId, rawOrder, orderLocationId)) {
          await calculateAndPersistOrderCommission(conn, {
            orderId: serverRow.id, businessId, locationId: orderLocationId,
            userId, username: userName, orderTotal: finalGrandTotalVal,
          });
        }
      }

      if (serverRow.order_type === 'DineIn' && serverRow.table_id && !isTransactionStatus(statusVal)) {
        const [activeCheck] = await conn.execute(
          "SELECT COUNT(*) AS active_cnt FROM transactions WHERE table_id = ? AND order_type = 'DineIn' AND order_status IN ('Pending', 'KitchenIn') AND id <> ?",
          [serverRow.table_id, serverRow.id]
        );
        if ((activeCheck[0]?.active_cnt || 0) === 0) {
          await conn.execute("UPDATE tables SET status = 'Available' WHERE id = ?", [serverRow.table_id]);
        }
      }

      const mergedDirectClose = serverRow.order_type === 'DineIn'
        ? (rawOrder.direct_close_ticket !== undefined ? Boolean(rawOrder.direct_close_ticket) : Boolean(kdsCfg.direct_close_ticket))
        : false;
      const ticketRes = await upsertSyncedKitchenTicket(conn, {
        orderId: serverRow.id,
        orderNumber: serverRow.order_number,
        clientOrderUuid,
        clientTicketUuid,
        orderType: serverRow.order_type,
        orderStatus: statusVal,
        businessId,
        locationId: orderLocationId,
        tableId: serverRow.table_id,
        tableName: serverRow.table_name,
        customerName: mergedCustName,
        notes: rawOrderNotes || serverRow.notes,
        items: mergedItems,
        newlyVoidItems,
        offlineCreatedAt: offlineCreatedAtRaw,
        offlineKitchenStatus,
        requiresKitchenPrep,
        directCloseTicket: mergedDirectClose,
        kdsSyncWindowMinutes: kdsCfg.kds_sync_window_minutes,
        referenceNowMs,
      });

      await conn.commit();
      return {
        client_order_uuid: clientOrderUuid,
        status: 'synced',
        was_merged_existing: true,
        server_order_id: serverRow.id,
        order_number: serverRow.order_number,
        order_type: serverRow.order_type,
        order_status: statusVal,
        table_id: serverRow.table_id,
        table_name: serverRow.table_name,
        customer_name: mergedCustName || null,
        notes: rawOrderNotes || serverRow.notes || null,
        grand_total: finalGrandTotalVal,
        revision_number: nextRev,
        location_id: orderLocationId,
        ticket_id: ticketRes?.ticket_id || null,
        kitchen_ticket_status: ticketRes?.kitchen_ticket_status || null,
        kds_persisted: Boolean(ticketRes?.ticket_id),
        is_active_kds: Boolean(ticketRes?.is_active_kds),
        ticket_items: Array.isArray(ticketRes?.items) ? ticketRes.items : [],
        ticket_void_items: Array.isArray(ticketRes?.void_items) ? ticketRes.void_items : [],
        ticket_created_at: ticketRes?.created_at || null,
      };
    }

    // 3. Brand-new offline order: table validation & conflict guard for Dine-In
    let tableRecord = null;
    if (typeVal === 'DineIn' && tId) {
      const [tRows] = await conn.execute(
        'SELECT id, business_id, location_id, floor_id, table_name, status FROM tables WHERE id = ? AND business_id = ? LIMIT 1 FOR UPDATE',
        [tId, businessId]
      );
      if (tRows.length === 0) {
        await conn.rollback();
        return {
          client_order_uuid: clientOrderUuid,
          status: 'failed',
          kds_persisted: false,
          error: `Table #${tId} no longer exists.`,
        };
      }
      tableRecord = tRows[0];

      const [activeTxRows] = await conn.execute(
        `SELECT * FROM transactions
          WHERE table_id = ? AND order_type = 'DineIn' AND order_status IN ('Pending', 'KitchenIn')
          LIMIT 1 FOR UPDATE`,
        [tId]
      );

      // Active offline KitchenIn/Pending orders MUST only sync if table is currently Available
      if (isTransactionStatus(statusVal)) {
        const isAvailable = String(tableRecord.status || '').trim() === 'Available' && activeTxRows.length === 0;
        if (!isAvailable) {
          let conflictDetails = {};
          let occupiedServerId = null;
          if (activeTxRows.length > 0) {
            const occRow = activeTxRows[0];
            occupiedServerId = occRow.id;
            const occItems = await loadServerOrderItemsWithModifiers(conn, occRow.id);
            conflictDetails = buildConflictOrderPayload(occRow, occItems, {
              rawOrder: { ...rawOrder, base_items: [] },
              rawItems,
              offlineAddedItems: rawItems,
            });
          }
          await conn.rollback();
          return {
            client_order_uuid: clientOrderUuid,
            status: 'omitted_table_occupied',
            conflict_type: 'table_occupied',
            server_order_id: occupiedServerId,
            table_id: tId,
            table_name: tableRecord.table_name,
            server_table_status: tableRecord.status,
            occupied_by_order: activeTxRows[0]?.order_number || null,
            kds_persisted: false,
            error: `Table ${tableRecord.table_name} is currently occupied (${tableRecord.status}).`,
            ...conflictDetails,
          };
        }
      }
    }

    // 4. Resolve terminal, floor, location & user attribution
    const terminal = await resolveTerminal(rawTermId, businessId, conn);
    const termId = terminal?.id ?? (rawTermId ? parseInt(rawTermId, 10) || null : null);
    const termName = terminal?.terminal_name ?? (rawOrder.terminal_name || null);
    const termType = terminal?.terminal_type ?? (rawOrder.terminal_type || null);
    const userId = rawOrder.user_id ?? req.user?.id ?? null;
    const userName = rawOrder.username ?? req.user?.username ?? null;

    let floorRecord = null;
    if (typeVal === 'DineIn' && fId) {
      const [flrRows] = await conn.execute(
        'SELECT id, business_id, location_id, name FROM floors WHERE id = ? AND business_id = ? LIMIT 1',
        [fId, businessId]
      );
      floorRecord = flrRows[0] || null;
    }

    const orderLocCheck = await resolveOrderLocation(
      { ...req, body: { ...req.body, location_id: rawOrder.location_id ?? req.body?.location_id } },
      businessId,
      conn,
      { tableRow: tableRecord, floorRow: floorRecord, terminalRow: terminal, requireActive: false }
    );
    const orderLocationId = orderLocCheck.valid
      ? orderLocCheck.locationId
      : (parseInt(rawOrder.location_id, 10) || req.locationId || tableRecord?.location_id || null);

    let kdsCfg = kdsCfgByLoc.get(Number(orderLocationId || 0));
    if (!kdsCfg) {
      kdsCfg = await getKdsAndTicketSettings(conn, businessId, orderLocationId);
      kdsCfgByLoc.set(Number(orderLocationId || 0), kdsCfg);
    }

    // 4. Normalize items + modifiers (fallback cleanly to offline snapshot if product edited/archived offline)
    const baseNormalized = rawItems.map((raw) => {
      const qty = Math.max(1, parseInt(raw.quantity, 10) || 1);
      const price = round2(Math.max(0, parseFloat(raw.price) || 0));
      return {
        product_id: raw.product_id ? (parseInt(raw.product_id, 10) || null) : null,
        variation_id: raw.variation_id ? (parseInt(raw.variation_id, 10) || null) : null,
        variation_sku: raw.variation_sku || null,
        variation_barcode: raw.variation_barcode || null,
        variation_label: raw.variation_label || null,
        variation_options_json: raw.variation_options_json || null,
        product_name: String(raw.product_name || 'Product').trim(),
        quantity: qty,
        price,
        total: round2(price * qty),
        notes: raw.notes != null && String(raw.notes).trim() !== '' ? String(raw.notes).trim() : null,
      };
    });
    let normalizedItems = [...baseNormalized];
    let serverSubtotal = normalizedItems.reduce((s, i) => round2(s + i.total), 0);

    try {
      const modRes = await resolveOrderItemsWithModifiers(
        conn,
        businessId,
        rawItems,
        normalizedItems,
        { locationId: orderLocationId }
      );
      if (modRes.ok) {
        serverSubtotal = modRes.serverSubtotal;
        normalizedItems = normalizedItems.map((it, idx) => ({
          ...it,
          notes: baseNormalized[idx]?.notes || null,
        }));
      } else {
        const fb = normalizeOfflineItemsFallback(rawItems);
        normalizedItems = fb.items;
        serverSubtotal = fb.subtotal;
      }
    } catch (_) {
      const fb = normalizeOfflineItemsFallback(rawItems);
      normalizedItems = fb.items;
      serverSubtotal = fb.subtotal;
    }

    // 5. Discounts, coupons, taxes & round-off
    const rawDiscountType = typeof rawOrder.discount_type === 'string' ? rawOrder.discount_type.trim().toLowerCase() : 'none';
    const discountTypeVal = (rawDiscountType === 'fixed' || rawDiscountType === 'percentage') ? rawDiscountType : 'none';
    const discountVal = round2(Math.max(0, parseFloat(rawOrder.discount_value) || 0));
    const normalDiscountAmt = computeNormalDiscount(serverSubtotal, discountTypeVal, discountVal);
    const offlineNewDiscountOverride =
      discountTypeVal === 'none' && parseFloat(rawOrder.discount_amount) > 0
        ? round2(parseFloat(rawOrder.discount_amount) || 0)
        : null;
    const effectiveNormDiscForCoupon =
      offlineNewDiscountOverride !== null ? offlineNewDiscountOverride : normalDiscountAmt;
    const serverTotalQty = normalizedItems.reduce((acc, it) => acc + it.quantity, 0);

    const rawCouponsInput = Array.isArray(rawOrder.coupons)
      ? rawOrder.coupons
      : ((rawOrder.coupon_code || rawOrder.coupon_id)
        ? [{ coupon_id: rawOrder.coupon_id, coupon_code: rawOrder.coupon_code, quantity: parseInt(rawOrder.coupon_quantity, 10) || 1 }]
        : []);
    let appliedCouponEntries = [];
    if (rawCouponsInput.length > 0 && statusVal !== 'Cancelled') {
      try {
        const cVal = await validateCouponsForCart({
          runner: conn,
          businessId,
          locationId: orderLocationId,
          couponsInput: rawCouponsInput,
          subtotal: serverSubtotal,
          totalQuantity: serverTotalQty,
          normalDiscountAmount: effectiveNormDiscForCoupon,
          lockForUpdate: statusVal === 'Completed',
        });
        if (cVal.ok) appliedCouponEntries = cVal.appliedCoupons || [];
      } catch (_) {}
    }

    const hasExplicitTaxGroup = Object.prototype.hasOwnProperty.call(rawOrder, 'tax_group_id');
    const bizTaxCfg = await getBusinessTaxConfig(conn, businessId, {
      overrideTaxGroupId: hasExplicitTaxGroup ? rawOrder.tax_group_id : undefined,
      locationId: orderLocationId,
    });
    const reqTaxPct = parseFloat(rawOrder.tax_percentage);
    const effectiveTaxPct = Number.isFinite(reqTaxPct) && reqTaxPct >= 0
      ? round2(reqTaxPct)
      : bizTaxCfg.fallbackTaxPercentage;

    const offlineNewTax = await enrichOfflineItemsWithProductTax(
      conn,
      businessId,
      orderLocationId,
      normalizedItems,
      rawOrder,
      rawItems
    );

    const totals = computeOrderTotals({
      subtotal: serverSubtotal,
      normalDiscountType: discountTypeVal,
      normalDiscountValue: discountVal,
      normalDiscountAmountOverride: offlineNewDiscountOverride,
      taxPercentage: effectiveTaxPct,
      taxGroup: bizTaxCfg.activeTaxGroup,
      coupons: appliedCouponEntries,
      items: offlineNewTax.items,
      productBasedTaxEnabled: offlineNewTax.productBasedTaxEnabled,
    });

    const serverRoundOffCfg = await getBusinessRoundOffSettings(conn, businessId, orderLocationId);
    const roundOffSettings =
      rawOrder.round_off_enabled !== undefined && rawOrder.round_off_enabled !== null
        ? {
            enabled: parseBoolSettingFlag(rawOrder.round_off_enabled, serverRoundOffCfg.enabled),
            type: rawOrder.round_off_type || serverRoundOffCfg.type || 'Round Up',
            value:
              Number(rawOrder.round_off_value) > 0
                ? Number(rawOrder.round_off_value)
                : (Number(serverRoundOffCfg.value) || 0.05),
          }
        : serverRoundOffCfg;
    const ro = (statusVal === 'Completed' || roundOffSettings.enabled)
      ? computeRoundOff(totals.grand_total, roundOffSettings)
      : { original_amount: totals.grand_total, round_off_amount: 0, payable_amount: totals.grand_total };
    const finalGrandTotalVal = roundOffSettings.enabled ? ro.payable_amount : totals.grand_total;

    // 6. Payment method, customer & shift binding
    const hasSplit = (Array.isArray(rawOrder.split_payments) && rawOrder.split_payments.length > 0) ||
      (typeof rawOrder.split_payments === 'string' && rawOrder.split_payments.trim().startsWith('['));
    const rawPayInput = hasSplit ? 'Split' : (rawOrder.payment_method || 'Cash');
    const resolvedPay = await resolvePaymentMethod(rawPayInput, {
      channel: 'POS',
      strict: false,
      runner: conn,
      businessId,
      locationId: orderLocationId,
    });
    const paymentVal = resolvedPay.ok ? resolvedPay.name : (rawPayInput || 'Cash');

    const resolvedCustomer = await resolveCustomerRecord(conn, {
      customerId: rawOrder.customer_id,
      customerName: rawOrder.customer_name,
      customerPhone: rawOrder.customer_phone,
      businessId,
      locationId: orderLocationId,
    });

    const paymentValidation = await validateOrderPayments(conn, {
      businessId,
      locationId: orderLocationId,
      paymentMethod: paymentVal,
      rawSplitPayments: rawOrder.split_payments,
      payableAmount: ro.payable_amount,
      customerId: resolvedCustomer.customerId,
      status: statusVal,
      shouldSettleBalances: statusVal === 'Completed',
      rawPointsUsed: rawOrder.points_used ?? rawOrder.points_redeemed ?? 0,
      channel: 'POS',
    });
    const finalPaymentMethod = paymentValidation.ok ? paymentValidation.paymentMethod : paymentVal;
    const splitLines = paymentValidation.ok ? paymentValidation.splitLines : [];
    const splitJson = paymentValidation.ok ? paymentValidation.splitJson : null;

    let cashShiftId = null;
    if (rawOrder.client_shift_uuid && shiftIdMap[rawOrder.client_shift_uuid]) {
      cashShiftId = shiftIdMap[rawOrder.client_shift_uuid];
    } else if (rawOrder.client_shift_uuid) {
      const [sRows] = await conn.execute(
        'SELECT id FROM cash_shifts WHERE business_id = ? AND client_shift_uuid = ? LIMIT 1',
        [businessId, rawOrder.client_shift_uuid]
      );
      if (sRows.length > 0) cashShiftId = sRows[0].id;
    }
    if (!cashShiftId && rawOrder.cash_shift_id) {
      const parsedShift = parseInt(rawOrder.cash_shift_id, 10);
      if (parsedShift > 0) cashShiftId = parsedShift;
    }
    if (!cashShiftId) {
      cashShiftId = await findOpenCashShiftId(businessId, conn, orderLocationId);
    }

    // 7. Order Number (preserve offline number unless conflict)
    let finalOrderNum = offlineOrderNum;
    if (!finalOrderNum || !(await isOrderNumberAvailable(conn, finalOrderNum, businessId))) {
      if (finalOrderNum) {
        const candidate = `${finalOrderNum.slice(0, 40)}-${clientOrderUuid.slice(0, 4)}`.slice(0, 50);
        finalOrderNum = (await isOrderNumberAvailable(conn, candidate, businessId))
          ? candidate
          : await generateOrderNumber(conn, businessId);
      } else {
        finalOrderNum = await generateOrderNumber(conn, businessId);
      }
    }

    const appliedCouponsJson = serializeAppliedCouponsJson(totals.applied_coupons);
    const primaryCoupon = appliedCouponEntries[0]?.coupon || null;
    const targetTable = isTransactionStatus(statusVal) ? 'transactions' : 'orders';
    const { insertId: orderId } = await insertUnifiedOrderRow(conn, targetTable, {
      order_number: finalOrderNum,
      offline_order_number: offlineOrderNum || finalOrderNum,
      client_order_uuid: clientOrderUuid,
      offline_created_at: offlineCreatedSql,
      synced_at: nowSql,
      is_offline_synced: 1,
      created_at: offlineCreatedSql,
      business_id: businessId,
      location_id: orderLocationId,
      subtotal: totals.subtotal,
      discount_type: discountTypeVal,
      discount_value: discountVal,
      discount_amount: totals.normal_discount_amount,
      tax_group_id: totals.tax_group_id ?? null,
      tax_group_name: totals.tax_group_name ?? null,
      tax_percentage: totals.tax_percentage,
      tax_amount: totals.tax_amount,
      tax_breakdown: Array.isArray(totals.tax_breakdown) && totals.tax_breakdown.length > 0
        ? JSON.stringify(totals.tax_breakdown)
        : null,
      grand_total: finalGrandTotalVal,
      original_amount: ro.original_amount,
      round_off_amount: ro.round_off_amount,
      payable_amount: ro.payable_amount,
      round_off_enabled: roundOffSettings.enabled ? 1 : 0,
      round_off_type: roundOffSettings.enabled ? (roundOffSettings.type || 'Round Up') : null,
      round_off_value: roundOffSettings.enabled ? (parseFloat(roundOffSettings.value) || 0.05) : null,
      applied_coupon_id: primaryCoupon ? primaryCoupon.id : null,
      applied_coupon_code: primaryCoupon ? primaryCoupon.coupon_code : null,
      coupon_discount_amount: totals.coupon_discount_amount,
      coupon_before_gst_amount: totals.coupon_before_gst_amount || 0,
      coupon_after_gst_amount: totals.coupon_after_gst_amount || 0,
      coupon_deduction_mode: totals.deduction_mode,
      applied_coupons_json: appliedCouponsJson,
      payment_status: 'Paid',
      order_status: statusVal,
      floor_id: fId,
      floor_name: typeVal === 'DineIn' ? (rawOrder.floor_name || floorRecord?.name || null) : null,
      table_id: tId,
      table_name: typeVal === 'DineIn' ? (rawOrder.table_name || tableRecord?.table_name || null) : null,
      pax: typeVal === 'DineIn' ? (parseInt(rawOrder.pax, 10) || 1) : 0,
      order_type: typeVal,
      customer_id: resolvedCustomer.customerId,
      payment_method: finalPaymentMethod,
      split_payments: splitJson,
      terminal_id: termId,
      terminal_name: termName,
      terminal_type: termType,
      user_id: userId,
      username: userName,
      cash_shift_id: cashShiftId,
      order_source: rawOrder.order_source || 'POS',
      notes: rawOrderNotes,
      revision_number: 1,
      last_terminal_id: termId,
      last_terminal_name: termName,
    });

    // 8. Order items + modifiers + tax breakdown snapshots
    const itemTaxBreakdowns = Array.isArray(totals.item_tax_breakdowns) ? totals.item_tax_breakdowns : [];
    for (let idx = 0; idx < normalizedItems.length; idx++) {
      const item = normalizedItems[idx];
      const itemSnap = itemTaxBreakdowns[idx] || null;
      const itemTaxJson = itemSnap ? JSON.stringify(itemSnap) : null;
      const resolvedMods = Array.isArray(item.resolved_modifiers) ? item.resolved_modifiers : [];
      const [insItem] = await conn.execute(
        `INSERT INTO order_items
           (order_id, business_id, location_id, product_id, variation_id, variation_sku, variation_barcode, variation_label, variation_options_json,
            product_name, quantity, price, total, tax_breakdown, product_type, base_price, modifiers_total, combo_items_json, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          businessId,
          orderLocationId,
          item.product_id,
          item.variation_id || null,
          item.variation_sku || null,
          item.variation_barcode || null,
          item.variation_label || null,
          typeof item.variation_options_json === 'string'
            ? item.variation_options_json
            : (item.variation_options_json ? JSON.stringify(item.variation_options_json) : null),
          item.product_name,
          item.quantity,
          item.price,
          item.total,
          itemTaxJson,
          item.product_type || 'normal',
          item.base_price != null ? item.base_price : item.price,
          item.modifiers_total != null ? item.modifiers_total : 0,
          item.combo_items_json || null,
          item.notes || null,
        ]
      );
      await persistOrderItemModifiers(
        conn,
        orderId,
        insItem.insertId,
        businessId,
        item.quantity,
        resolvedMods,
        orderLocationId
      );
      item.id = insItem.insertId;
      item.modifiers = resolvedMods.map((m) => ({
        ...m,
        total_quantity: (m.quantity || 1) * item.quantity,
        total_price: round2((m.unit_price || 0) * (m.quantity || 1) * item.quantity),
      }));
      delete item.resolved_modifiers;
      delete item.combo_items_json;
    }

    // 9. Payments, non-blocking coupons, points, stock delta & commissions
    if (statusVal === 'Completed') {
      await recordOrderPayments(conn, {
        orderId,
        orderNumber: finalOrderNum,
        businessId,
        locationId: orderLocationId,
        cashShiftId,
        terminalId: termId,
        paymentMethod: finalPaymentMethod,
        splitLines,
        payableAmount: ro.payable_amount,
        pointsRedeemed: paymentValidation.pointsRedeemed || 0,
      });

      if (appliedCouponEntries.length > 0) {
        try {
          await redeemAndSnapshotCoupons(conn, {
            orderId,
            businessId,
            locationId: orderLocationId,
            appliedEntries: totals.applied_coupons,
          });
        } catch (couponErr) {
          console.warn(`[OfflineSync] Coupon redemption skipped for ${clientOrderUuid}:`, couponErr.message);
        }
      }

      if (resolvedCustomer.customerId) {
        await applyOrderPointsOnCompletion(conn, {
          businessId,
          locationId: orderLocationId,
          customerId: resolvedCustomer.customerId,
          orderStatus: statusVal,
          isCompletingNow: true,
          qualifyingAmount: ro.payable_amount,
          paymentMethod: finalPaymentMethod,
          splitLines,
          prelockedCustomerPoints: paymentValidation.customerPoints,
          pointsConfig: paymentValidation.pointsConfig,
        });
      }
    }

    if (statusVal !== 'Cancelled') {
      const shouldCheckNewStock = Boolean(validateStock || rawOrder?.validate_stock);
      const offlineNewStockRes = await stockService.applyTransactionalStockDelta(conn, {
        businessId,
        locationId: orderLocationId,
        items: normalizedItems,
        previousQtyMap: null,
        orderId,
        orderNumber: finalOrderNum,
        terminalId: termId,
        userId,
        changeTypeSale: 'Sale',
        notesPrefix: 'Offline Sale',
        throwOnInsufficient: shouldCheckNewStock,
      });
      if (offlineNewStockRes.stockShortages.length > 0) {
        console.warn(`[OfflineSync] Stock shortage recorded on synced Order #${finalOrderNum}:`, offlineNewStockRes.stockShortages);
      }
    }

    if (statusVal === 'Completed' && (await shouldRunOrderCommission(conn, businessId, rawOrder, orderLocationId))) {
      await calculateAndPersistOrderCommission(conn, {
        orderId,
        businessId,
        locationId: orderLocationId,
        userId,
        username: userName,
        orderTotal: finalGrandTotalVal,
      });
    }

    // 10. Table reserve on active Dine-In; Completed Dine-In preserves live guest tables
    if (typeVal === 'DineIn' && tId && isTransactionStatus(statusVal)) {
      await conn.execute("UPDATE tables SET status = 'Reserved' WHERE id = ?", [tId]);
    }

    // 11. Atomic sync-aware KDS ticket upsert inside the same transaction
    // Close-ticket-on-completion applies strictly to Dine-In; QuickSale keeps existing workflow unchanged.
    const isDineInSync = typeVal === 'DineIn';
    const syncDirectCloseTicket = isDineInSync
      ? (rawOrder.direct_close_ticket !== undefined
          ? Boolean(rawOrder.direct_close_ticket)
          : Boolean(kdsCfg.direct_close_ticket))
      : false;
    const ticketRes = await upsertSyncedKitchenTicket(conn, {
      orderId,
      orderNumber: finalOrderNum,
      clientOrderUuid,
      clientTicketUuid,
      orderType: typeVal,
      orderStatus: statusVal,
      businessId,
      locationId: orderLocationId,
      tableId: tId,
      tableName: typeVal === 'DineIn' ? (rawOrder.table_name || tableRecord?.table_name || null) : null,
      customerName: resolvedCustomer.customerName,
      notes: rawOrderNotes,
      items: normalizedItems,
      newlyVoidItems,
      offlineCreatedAt: offlineCreatedAtRaw,
      offlineKitchenStatus,
      requiresKitchenPrep,
      directCloseTicket: syncDirectCloseTicket,
      kdsSyncWindowMinutes: kdsCfg.kds_sync_window_minutes,
      referenceNowMs,
    });

    await conn.commit();
    return {
      client_order_uuid: clientOrderUuid,
      status: 'synced',
      server_order_id: orderId,
      order_number: finalOrderNum,
      order_type: typeVal,
      order_status: statusVal,
      table_id: tId,
      table_name: typeVal === 'DineIn' ? (rawOrder.table_name || tableRecord?.table_name || null) : null,
      customer_name: resolvedCustomer.customerName || null,
      notes: rawOrderNotes || null,
      grand_total: finalGrandTotalVal,
      revision_number: 1,
      location_id: orderLocationId,
      ticket_id: ticketRes?.ticket_id || null,
      kitchen_ticket_status: ticketRes?.kitchen_ticket_status || null,
      kds_persisted: Boolean(ticketRes?.ticket_id),
      is_active_kds: Boolean(ticketRes?.is_active_kds),
      ticket_items: Array.isArray(ticketRes?.items) ? ticketRes.items : [],
      ticket_void_items: Array.isArray(ticketRes?.void_items) ? ticketRes.void_items : [],
      ticket_created_at: ticketRes?.created_at || null,
    };
  } catch (err) {
    try { await conn.rollback(); } catch (_) {}
    if (err instanceof stockService.InsufficientStockError || err?.name === 'InsufficientStockError') {
      return {
        client_order_uuid: clientOrderUuid,
        status: 'out_of_stock',
        order_number: rawOrder?.offline_order_number || rawOrder?.order_number || null,
        table_id: rawOrder?.table_id ?? null,
        table_name: rawOrder?.table_name ?? null,
        insufficient_items: err.insufficientItems || [],
        kds_persisted: false,
        error: 'Out of Stock – Please Update Order',
      };
    }
    console.error(`[OfflineSync] order ${clientOrderUuid} failed:`, err.message);
    return {
      client_order_uuid: clientOrderUuid,
      status: 'failed',
      kds_persisted: false,
      error: err.message || 'Order synchronization error.',
    };
  } finally {
    conn.release();
  }
}

/**
 * POST /api/orders/sync-batch
 * Uploads a controlled chunk (1..100) of offline orders in chronological order
 * with per-order deduplication, table conflict checks, and KDS window filtering.
 */
async function syncOrdersBatch(req, res) {
  try {
    const reqBiz = req.body?.business_id || req.headers['x-business-id'] || req.query?.business_id;
    let businessId = (req.user && req.user.business_id)
      ? String(req.user.business_id).trim()
      : (reqBiz ? String(reqBiz).trim() : '');
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'business_id is required.' });
    }
    const bizValidation = await validateBusinessId(businessId);
    if (!bizValidation.valid) {
      return res.status(400).json({ success: false, message: bizValidation.message });
    }
    businessId = String(bizValidation.businessId || businessId).trim();

    const ordersInput = Array.isArray(req.body?.orders) ? req.body.orders : [];
    if (ordersInput.length === 0) {
      return res.status(200).json({ success: true, results: [], synced_count: 0, omitted_count: 0, failed_count: 0 });
    }
    if (ordersInput.length > 100) {
      return res.status(400).json({
        success: false,
        message: 'Maximum batch size is 100 orders per request.',
      });
    }

    const shiftIdMap = (req.body?.shift_id_map && typeof req.body.shift_id_map === 'object')
      ? req.body.shift_id_map
      : {};
    const referenceNowMs = req.body?.reference_now_ms && Number.isFinite(Number(req.body.reference_now_ms))
      ? Number(req.body.reference_now_ms)
      : Date.now();
    const validateStockFlag = Boolean(req.body?.validate_stock);
    const kdsCfgByLoc = new Map();

    const results = [];
    const batchSummaryByLoc = new Map();

    for (const rawOrder of ordersInput) {
      const outcome = await processSingleSyncedOrder(rawOrder, {
        req,
        businessId,
        kdsCfgByLoc,
        referenceNowMs,
        shiftIdMap,
        validateStock: validateStockFlag,
      });
      results.push(outcome);

      if ((outcome.status === 'synced' || outcome.status === 'already_synced') && outcome.location_id) {
        const locKey = Number(outcome.location_id);
        const cur = batchSummaryByLoc.get(locKey) || { activeAddedCount: 0, syncedCount: 0 };
        cur.syncedCount += outcome.status === 'synced' ? 1 : 0;
        cur.activeAddedCount += outcome.is_active_kds ? 1 : 0;
        batchSummaryByLoc.set(locKey, cur);
      }
    }

    for (const [locId, stats] of batchSummaryByLoc.entries()) {
      emitKitchenTicketsBatchSynced(businessId, locId, stats);
    }

    // For manageable interactive sync batches (<= 25 orders), emit per-order / ticket
    // updates so all connected Primary/Sub/KDS terminals converge immediately.
    const liveUpdates = results.filter((r) => r.status === 'synced' && r.location_id);
    if (liveUpdates.length > 0 && liveUpdates.length <= 25) {
      for (const u of liveUpdates) {
        try {
          emitToBusiness(businessId, u.was_merged_existing ? 'order.updated' : 'order.created', {
            business_id: businessId,
            location_id: u.location_id,
            order_id: u.server_order_id,
            order_number: u.order_number,
            order_type: u.order_type,
            order_status: u.order_status,
            table_id: u.table_id,
            table_name: u.table_name,
            grand_total: u.grand_total,
            revision_number: u.revision_number,
          });
          if (u.table_id && !isTransactionStatus(u.order_status)) {
            emitToBusiness(businessId, 'table.updated', {
              business_id: businessId,
              location_id: u.location_id,
              table_id: u.table_id,
              status: 'Available',
            });
          } else if (u.table_id && isTransactionStatus(u.order_status)) {
            emitToBusiness(businessId, 'table.updated', {
              business_id: businessId,
              location_id: u.location_id,
              table_id: u.table_id,
              status: 'Reserved',
            });
          }
          if (u.kitchen_ticket_status === 'Closed' && u.ticket_id) {
            emitToBusiness(businessId, 'kitchen_ticket_closed', {
              ticket_id: u.ticket_id,
              order_id: u.server_order_id,
              order_number: u.order_number,
              order_type: u.order_type,
              business_id: businessId,
              location_id: u.location_id,
              table_id: u.table_id,
              table_name: u.table_name,
              kitchen_ticket_status: 'Closed',
              is_voided: false,
            });
          } else if (u.is_active_kds && u.ticket_id && Array.isArray(u.ticket_items) && u.ticket_items.length > 0) {
            emitToBusiness(
              businessId,
              u.was_merged_existing ? 'kitchen_ticket_updated' : 'kitchen_ticket_created',
              {
                ticket_id: u.ticket_id,
                order_id: u.server_order_id,
                order_number: u.order_number,
                order_type: u.order_type,
                business_id: businessId,
                location_id: u.location_id,
                table_id: u.table_id,
                table_name: u.table_name,
                customer_name: u.customer_name || null,
                notes: u.notes || null,
                kitchen_ticket_status: u.kitchen_ticket_status || 'KitchenIn',
                items: u.ticket_items,
                void_items: u.ticket_void_items || [],
                grand_total: u.grand_total,
                pos_order_status: u.order_status,
                created_at: u.ticket_created_at || new Date().toISOString(),
                updated_at: new Date().toISOString(),
              }
            );
          }
        } catch (emitErr) {
          console.warn('[OfflineSync] live terminal distribute warning:', emitErr.message);
        }
      }
    }

    const syncedCount = results.filter((r) => r.status === 'synced' || r.status === 'already_synced').length;
    const omittedCount = results.filter(
      (r) =>
        r.status === 'omitted_table_occupied' ||
        r.status === 'omitted_subterminal_modified' ||
        r.status === 'omitted_order_closed'
    ).length;
    const failedCount = results.filter((r) => r.status === 'failed').length;
    const outOfStockCount = results.filter((r) => r.status === 'out_of_stock').length;

    return res.status(200).json({
      success: true,
      business_id: businessId,
      synced_count: syncedCount,
      omitted_count: omittedCount,
      failed_count: failedCount,
      out_of_stock_count: outOfStockCount,
      results,
    });
  } catch (error) {
    console.error('syncOrdersBatch error:', error);
    return res.status(500).json({ success: false, message: 'Failed to synchronize offline order batch.' });
  }
}

/**
 * POST /api/orders/verify-sync
 * Confirms every uploaded `client_order_uuid` exists in `orders`/`transactions`
 * and repairs any missing `kitchen_tickets` snapshot before local queue deletion.
 */
async function verifyOfflineOrdersSync(req, res) {
  try {
    const reqBiz = req.body?.business_id || req.headers['x-business-id'];
    let businessId = (req.user && req.user.business_id)
      ? String(req.user.business_id).trim()
      : (reqBiz ? String(reqBiz).trim() : '');
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'business_id is required.' });
    }

    const orderUuids = Array.isArray(req.body?.client_order_uuids)
      ? [...new Set(req.body.client_order_uuids.map((u) => String(u || '').trim()).filter(Boolean))]
      : [];
    const kdsUuids = Array.isArray(req.body?.kds_eligible_uuids)
      ? new Set(req.body.kds_eligible_uuids.map((u) => String(u || '').trim()).filter(Boolean))
      : new Set();

    if (orderUuids.length === 0) {
      return res.status(200).json({
        success: true,
        verified: true,
        verified_count: 0,
        missing_order_uuids: [],
        repaired_ticket_count: 0,
      });
    }

    const foundByUuid = new Map();
    const CHUNK = 500;
    for (let i = 0; i < orderUuids.length; i += CHUNK) {
      const slice = orderUuids.slice(i, i + CHUNK);
      const ph = slice.map(() => '?').join(', ');
      const [ordRows] = await db.execute(
        `SELECT id, order_number, client_order_uuid, order_type, order_status, location_id,
                table_id, table_name, notes, offline_created_at, created_at
           FROM orders
          WHERE business_id = ? AND client_order_uuid IN (${ph})`,
        [businessId, ...slice]
      );
      for (const r of ordRows) foundByUuid.set(String(r.client_order_uuid), r);

      const [txRows] = await db.execute(
        `SELECT id, order_number, client_order_uuid, order_type, order_status, location_id,
                table_id, table_name, notes, offline_created_at, created_at
           FROM transactions
          WHERE business_id = ? AND client_order_uuid IN (${ph})`,
        [businessId, ...slice]
      );
      for (const r of txRows) {
        if (!foundByUuid.has(String(r.client_order_uuid))) {
          foundByUuid.set(String(r.client_order_uuid), r);
        }
      }
    }

    const missingOrderUuids = orderUuids.filter((u) => !foundByUuid.has(u));

    let repairedTicketCount = 0;
    if (kdsUuids.size > 0) {
      const orderIdsToCheck = [];
      for (const uuid of kdsUuids) {
        const rec = foundByUuid.get(uuid);
        if (rec) orderIdsToCheck.push(rec);
      }
      if (orderIdsToCheck.length > 0) {
        const existingKtOrderIds = new Set();
        for (let i = 0; i < orderIdsToCheck.length; i += CHUNK) {
          const idSlice = orderIdsToCheck.slice(i, i + CHUNK).map((r) => r.id);
          const ph = idSlice.map(() => '?').join(', ');
          const [ktRows] = await db.execute(
            `SELECT order_id FROM kitchen_tickets WHERE order_id IN (${ph})`,
            idSlice
          );
          for (const k of ktRows) existingKtOrderIds.add(Number(k.order_id));
        }

        const kdsCfgCache = new Map();
        for (const rec of orderIdsToCheck) {
          if (!existingKtOrderIds.has(Number(rec.id))) {
            const locKey = Number(rec.location_id || 0);
            let cfg = kdsCfgCache.get(locKey);
            if (!cfg) {
              cfg = await getKdsAndTicketSettings(db, businessId, rec.location_id);
              kdsCfgCache.set(locKey, cfg);
            }
            const rep = await upsertSyncedKitchenTicket(db, {
              orderId: rec.id,
              orderNumber: rec.order_number,
              clientOrderUuid: rec.client_order_uuid,
              orderType: rec.order_type,
              orderStatus: rec.order_status,
              businessId,
              locationId: rec.location_id,
              tableId: rec.table_id,
              tableName: rec.table_name,
              notes: rec.notes,
              offlineCreatedAt: rec.offline_created_at || rec.created_at,
              directCloseTicket: cfg.direct_close_ticket,
              kdsSyncWindowMinutes: cfg.kds_sync_window_minutes,
            });
            if (rep && rep.ticket_id) repairedTicketCount += 1;
          }
        }
      }
    }

    return res.status(200).json({
      success: true,
      verified: missingOrderUuids.length === 0,
      verified_count: foundByUuid.size,
      missing_order_uuids: missingOrderUuids,
      repaired_ticket_count: repairedTicketCount,
    });
  } catch (error) {
    console.error('verifyOfflineOrdersSync error:', error);
    return res.status(500).json({ success: false, message: 'Failed to verify offline synchronization.' });
  }
}

/**
 * POST /api/orders/resolve-sync-conflict
 * Resolves a Primary vs Sub-Terminal Dine-In order conflict after explicit
 * user selection in the 3-option popup:
 *   - 'merge'          : combines both orders (base + Primary additions + Sub additions) without duplicates
 *   - 'accept_sub'     : keeps latest Sub-Terminal/server order untouched and returns it for local sync
 *   - 'accept_primary' : replaces server order items/totals with Primary Terminal's offline order
 */
async function resolveSyncConflict(req, res) {
  let conn;
  try {
    const reqBiz = req.body?.business_id || req.headers['x-business-id'];
    let businessId = (req.user && req.user.business_id)
      ? String(req.user.business_id).trim()
      : (reqBiz ? String(reqBiz).trim() : '');
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'business_id is required.' });
    }
    const bizValidation = await validateBusinessId(businessId);
    if (!bizValidation.valid) {
      return res.status(400).json({ success: false, message: bizValidation.message });
    }
    businessId = String(bizValidation.businessId || businessId).trim();

    const resolution = String(req.body?.resolution || '').trim().toLowerCase();
    if (!['merge', 'accept_sub', 'accept_primary'].includes(resolution)) {
      return res.status(400).json({
        success: false,
        message: 'resolution must be one of merge, accept_sub, or accept_primary.',
      });
    }

    const serverOrderId = parseInt(req.body?.server_order_id, 10);
    if (!Number.isFinite(serverOrderId) || serverOrderId <= 0) {
      return res.status(400).json({ success: false, message: 'Valid server_order_id is required.' });
    }

    const primaryOrder = (req.body?.primary_order && typeof req.body.primary_order === 'object')
      ? req.body.primary_order
      : {};
    const shiftIdMap = (req.body?.shift_id_map && typeof req.body.shift_id_map === 'object')
      ? req.body.shift_id_map
      : {};
    const clientOrderUuid = String(req.body?.client_order_uuid || primaryOrder.client_order_uuid || '').trim() || null;

    conn = await db.getConnection();
    await conn.beginTransaction();

    const matched = await findOrderAcrossTables(conn, serverOrderId, { businessId, forUpdate: true });
    if (!matched) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: `Server order #${serverOrderId} not found.` });
    }
    const serverRow = matched.row;
    const sourceTable = matched.table;
    const serverItemRows = await loadServerOrderItemsWithModifiers(conn, serverRow.id);

    // 1. Accept Sub-Terminal Order -> keep server untouched and return latest snapshot
    if (resolution === 'accept_sub') {
      await conn.commit();
      return res.status(200).json({
        success: true,
        resolution: 'accept_sub',
        server_order_id: serverRow.id,
        order_number: serverRow.order_number,
        order: { ...serverRow, items: serverItemRows },
      });
    }

    const rawItems = Array.isArray(primaryOrder.items) ? primaryOrder.items : [];
    const baseItems = Array.isArray(primaryOrder.base_items) ? primaryOrder.base_items : null;
    const offlineAddedItems = Array.isArray(primaryOrder.offline_added_items)
      ? primaryOrder.offline_added_items
      : [];

    const chosenInputItems = resolution === 'merge'
      ? mergeNonConflictingServerAndOfflineItems({
          serverItemRows,
          baseItems: baseItems && baseItems.length > 0 ? baseItems : null,
          rawItems,
          offlineAddedItems: baseItems && baseItems.length > 0 ? offlineAddedItems : rawItems,
        }).effectiveMergedInput
      : rawItems.map((it) => ({
          ...it,
          existing_order_item_id: null,
          preserve_snapshot: false,
          quantity: Math.max(1, parseInt(it?.quantity ?? 1, 10) || 1),
          price: normalizeSyncItemPrice(it?.price, it?.quantity, it?.total),
        }));

    if (chosenInputItems.length === 0) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Resolved order cannot have zero items.' });
    }

    const orderLocationId = serverRow.location_id || parseInt(primaryOrder.location_id, 10) || req.locationId || null;
    const kdsCfg = await getKdsAndTicketSettings(conn, businessId, orderLocationId);
    const rawTermId = primaryOrder.terminal_id ?? req.headers?.['x-terminal-id'];
    const terminal = await resolveTerminal(rawTermId, businessId, conn);
    const termId = terminal?.id ?? (rawTermId ? parseInt(rawTermId, 10) || null : null);
    const termName = terminal?.terminal_name ?? (primaryOrder.terminal_name || 'Primary POS');
    const userId = primaryOrder.user_id ?? req.user?.id ?? serverRow.user_id ?? null;
    const userName = primaryOrder.username ?? req.user?.username ?? serverRow.username ?? null;

    let statusVal = serverRow.order_status;
    if (resolution === 'accept_primary' && VALID_STATUSES.includes(primaryOrder.order_status)) {
      statusVal = primaryOrder.order_status === 'Canceled' ? 'Cancelled' : primaryOrder.order_status;
    } else if (resolution === 'merge' && VALID_STATUSES.includes(primaryOrder.order_status)) {
      if (primaryOrder.order_status === 'Completed' && isTransactionStatus(serverRow.order_status)) {
        statusVal = 'Completed';
      }
    }

    const baseNormItems = chosenInputItems.map((raw) => {
      const qty = Math.max(1, parseInt(raw.quantity, 10) || 1);
      const price = round2(Math.max(0, parseFloat(raw.price) || 0));
      return {
        product_id: raw.product_id ? (parseInt(raw.product_id, 10) || null) : null,
        variation_id: raw.variation_id ? (parseInt(raw.variation_id, 10) || null) : null,
        variation_sku: raw.variation_sku || null,
        variation_barcode: raw.variation_barcode || null,
        variation_label: raw.variation_label || null,
        variation_options_json: raw.variation_options_json || null,
        product_name: String(raw.product_name || 'Product').trim(),
        quantity: qty,
        price,
        total: round2(price * qty),
        notes: raw.notes != null && String(raw.notes).trim() !== '' ? String(raw.notes).trim() : null,
      };
    });

    let resolvedItems = [...baseNormItems];
    let resolvedSubtotal = resolvedItems.reduce((s, i) => round2(s + i.total), 0);
    try {
      const modRes = await resolveOrderItemsWithModifiers(
        conn,
        businessId,
        chosenInputItems,
        resolvedItems,
        { existingOrderId: serverRow.id, locationId: orderLocationId }
      );
      if (modRes.ok) {
        resolvedSubtotal = modRes.serverSubtotal;
        resolvedItems = resolvedItems.map((it, idx) => ({
          ...it,
          notes: baseNormItems[idx]?.notes || null,
        }));
      } else {
        const fb = normalizeOfflineItemsFallback(chosenInputItems);
        resolvedItems = fb.items;
        resolvedSubtotal = fb.subtotal;
      }
    } catch (_) {
      const fb = normalizeOfflineItemsFallback(chosenInputItems);
      resolvedItems = fb.items;
      resolvedSubtotal = fb.subtotal;
    }

    const rawDiscType = typeof primaryOrder.discount_type === 'string'
      ? primaryOrder.discount_type.trim().toLowerCase()
      : String(serverRow.discount_type || 'none').toLowerCase();
    const discountTypeVal = (rawDiscType === 'fixed' || rawDiscType === 'percentage') ? rawDiscType : 'none';
    const discountVal = round2(Math.max(0, parseFloat(
      resolution === 'accept_primary'
        ? (primaryOrder.discount_value ?? serverRow.discount_value)
        : (serverRow.discount_value ?? primaryOrder.discount_value)
    ) || 0));

    const resolvedTaxGroupId = resolution === 'accept_primary' && Object.prototype.hasOwnProperty.call(primaryOrder, 'tax_group_id')
      ? primaryOrder.tax_group_id
      : serverRow.tax_group_id;
    const bizTaxCfg = await getBusinessTaxConfig(conn, businessId, {
      overrideTaxGroupId: resolvedTaxGroupId,
      locationId: orderLocationId,
    });
    const reqTaxPct = parseFloat(primaryOrder.tax_percentage ?? serverRow.tax_percentage);
    const effectiveTaxPct = Number.isFinite(reqTaxPct) && reqTaxPct >= 0 ? round2(reqTaxPct) : bizTaxCfg.fallbackTaxPercentage;

    const itemTaxEnriched = await enrichOfflineItemsWithProductTax(
      conn,
      businessId,
      orderLocationId,
      resolvedItems,
      primaryOrder,
      chosenInputItems,
      serverItemRows
    );

    const totals = computeOrderTotals({
      subtotal: resolvedSubtotal,
      normalDiscountType: discountTypeVal,
      normalDiscountValue: discountVal,
      taxPercentage: effectiveTaxPct,
      taxGroup: bizTaxCfg.activeTaxGroup,
      coupons: [],
      items: itemTaxEnriched.items,
      productBasedTaxEnabled: itemTaxEnriched.productBasedTaxEnabled,
    });

    const serverRoundOffCfg = await getBusinessRoundOffSettings(conn, businessId, orderLocationId);
    const ro = (statusVal === 'Completed' || serverRoundOffCfg.enabled)
      ? computeRoundOff(totals.grand_total, serverRoundOffCfg)
      : { original_amount: totals.grand_total, round_off_amount: 0, payable_amount: totals.grand_total };
    const finalGrandTotalVal = serverRoundOffCfg.enabled ? ro.payable_amount : totals.grand_total;

    const nowSql = toMysqlDateTime(new Date());
    const nextRev = (parseInt(serverRow.revision_number ?? 1, 10) || 1) + 1;
    const shouldTransfer = sourceTable === 'transactions' && (statusVal === 'Completed' || statusVal === 'Cancelled');
    const isCompletingNow = serverRow.order_status !== 'Completed' && statusVal === 'Completed';
    let cashShiftId = serverRow.cash_shift_id || null;
    if (primaryOrder.client_shift_uuid && shiftIdMap[primaryOrder.client_shift_uuid]) {
      cashShiftId = shiftIdMap[primaryOrder.client_shift_uuid];
    } else if (!cashShiftId) {
      cashShiftId = await findOpenCashShiftId(businessId, conn, orderLocationId);
    }

    const rawPayInput = primaryOrder.payment_method || serverRow.payment_method || 'Cash';
    const resolvedPay = await resolvePaymentMethod(rawPayInput, { channel: 'POS', strict: false, runner: conn, businessId, locationId: orderLocationId });
    const finalPaymentMethod = resolvedPay.ok ? resolvedPay.name : (rawPayInput || 'Cash');

    const updateFields = {
      client_order_uuid: clientOrderUuid || serverRow.client_order_uuid || null,
      order_status: statusVal,
      payment_status: statusVal === 'Completed' ? 'Paid' : (statusVal === 'Cancelled' ? 'Cancelled' : serverRow.payment_status),
      payment_method: finalPaymentMethod,
      cash_shift_id: cashShiftId,
      pax: (primaryOrder.pax != null && parseInt(primaryOrder.pax, 10) > 0) ? Math.max(1, parseInt(primaryOrder.pax, 10)) : serverRow.pax,
      customer_id: primaryOrder.customer_id ?? serverRow.customer_id ?? null,
      customer_name: primaryOrder.customer_name ?? serverRow.customer_name ?? null,
      customer_phone: primaryOrder.customer_phone ?? serverRow.customer_phone ?? null,
      subtotal: totals.subtotal,
      discount_type: discountTypeVal,
      discount_value: discountVal,
      discount_amount: totals.normal_discount_amount,
      tax_group_id: totals.tax_group_id ?? null,
      tax_group_name: totals.tax_group_name ?? null,
      tax_percentage: totals.tax_percentage,
      tax_amount: totals.tax_amount,
      tax_breakdown: Array.isArray(totals.tax_breakdown) && totals.tax_breakdown.length > 0 ? JSON.stringify(totals.tax_breakdown) : null,
      grand_total: finalGrandTotalVal,
      original_amount: ro.original_amount,
      round_off_amount: ro.round_off_amount,
      payable_amount: ro.payable_amount,
      round_off_enabled: serverRoundOffCfg.enabled ? 1 : 0,
      round_off_type: serverRoundOffCfg.enabled ? (serverRoundOffCfg.type || 'Round Up') : null,
      round_off_value: serverRoundOffCfg.enabled ? (parseFloat(serverRoundOffCfg.value) || 0.05) : null,
      revision_number: nextRev,
      last_terminal_id: termId,
      last_terminal_name: termName,
      is_offline_synced: 1,
      synced_at: nowSql,
    };

    if (shouldTransfer) {
      await transferTransactionToOrders(conn, serverRow, updateFields);
    } else {
      await conn.execute(
        `UPDATE \`${sourceTable}\`
            SET client_order_uuid = ?, order_status = ?, payment_status = ?, payment_method = ?,
                cash_shift_id = COALESCE(?, cash_shift_id), pax = ?, customer_id = ?,
                subtotal = ?, discount_type = ?, discount_value = ?, discount_amount = ?,
                tax_group_id = ?, tax_group_name = ?, tax_percentage = ?, tax_amount = ?, tax_breakdown = ?,
                grand_total = ?, original_amount = ?, round_off_amount = ?, payable_amount = ?,
                round_off_enabled = ?, round_off_type = ?, round_off_value = ?,
                revision_number = ?, last_terminal_id = ?, last_terminal_name = ?,
                is_offline_synced = 1, synced_at = ?
          WHERE id = ?`,
        [
          updateFields.client_order_uuid, updateFields.order_status, updateFields.payment_status, updateFields.payment_method,
          updateFields.cash_shift_id, updateFields.pax, updateFields.customer_id,
          updateFields.subtotal, updateFields.discount_type, updateFields.discount_value, updateFields.discount_amount,
          updateFields.tax_group_id, updateFields.tax_group_name, updateFields.tax_percentage, updateFields.tax_amount, updateFields.tax_breakdown,
          updateFields.grand_total, updateFields.original_amount, updateFields.round_off_amount, updateFields.payable_amount,
          updateFields.round_off_enabled, updateFields.round_off_type, updateFields.round_off_value,
          nextRev, termId, termName, nowSql, serverRow.id,
        ]
      );
    }

    // Track stock delta against previous server quantities
    const prevQtyMap = new Map();
    for (const prev of serverItemRows) {
      if (prev.product_id) {
        const sk = `${prev.product_id}:${prev.variation_id || 0}`;
        prevQtyMap.set(sk, (prevQtyMap.get(sk) || 0) + (parseInt(prev.quantity, 10) || 0));
      }
    }

    // Replace items cleanly for accept_primary, or preserve untouched + insert new for merge
    const itemTaxBreakdowns = Array.isArray(totals.item_tax_breakdowns) ? totals.item_tax_breakdowns : [];
    const prevServerRowById = new Map(serverItemRows.map((r) => [Number(r.id), r]));

    if (resolution === 'accept_primary') {
      await conn.execute('DELETE FROM order_item_modifiers WHERE order_id = ?', [serverRow.id]);
      await conn.execute('DELETE FROM order_items WHERE order_id = ?', [serverRow.id]);
    }

    for (let idx = 0; idx < resolvedItems.length; idx++) {
      const item = resolvedItems[idx];
      const itemSnap = itemTaxBreakdowns[idx] || null;
      const inputMeta = idx < chosenInputItems.length ? chosenInputItems[idx] : null;
      const existingItemId =
        resolution === 'merge' && inputMeta && inputMeta.existing_order_item_id
          ? Number(inputMeta.existing_order_item_id)
          : null;
      const resolvedMods = Array.isArray(item.resolved_modifiers) ? item.resolved_modifiers : [];

      if (existingItemId && prevServerRowById.has(existingItemId)) {
        const prevRow = prevServerRowById.get(existingItemId);
        const prevQty = parseInt(prevRow.quantity, 10) || 1;
        const nextQty = parseInt(item.quantity, 10) || prevQty;
        const nextSnapStr = itemSnap ? JSON.stringify(itemSnap) : (prevRow.tax_breakdown ?? null);
        if (nextQty !== prevQty) {
          await conn.execute(
            'UPDATE order_items SET quantity = ?, total = ?, tax_breakdown = ? WHERE id = ?',
            [nextQty, round2(item.total), nextSnapStr, existingItemId]
          );
          await conn.execute(
            'UPDATE order_item_modifiers SET total_quantity = quantity * ?, total_price = ROUND(unit_price * quantity * ?, 2) WHERE order_item_id = ?',
            [nextQty, nextQty, existingItemId]
          );
        }
        continue;
      }

      const [insItem] = await conn.execute(
        `INSERT INTO order_items
           (order_id, business_id, location_id, product_id, variation_id, variation_sku, variation_barcode, variation_label, variation_options_json,
            product_name, quantity, price, total, tax_breakdown, product_type, base_price, modifiers_total, combo_items_json, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          serverRow.id, businessId, orderLocationId, item.product_id,
          item.variation_id || null, item.variation_sku || null, item.variation_barcode || null, item.variation_label || null,
          typeof item.variation_options_json === 'string'
            ? item.variation_options_json
            : (item.variation_options_json ? JSON.stringify(item.variation_options_json) : null),
          item.product_name, item.quantity,
          item.price, item.total, itemSnap ? JSON.stringify(itemSnap) : null,
          item.product_type || 'normal', item.base_price ?? item.price, item.modifiers_total ?? 0,
          item.combo_items_json || null, item.notes || null,
        ]
      );
      await persistOrderItemModifiers(conn, serverRow.id, insItem.insertId, businessId, item.quantity, resolvedMods, orderLocationId);
    }

    if (statusVal !== 'Cancelled') {
      await stockService.applyTransactionalStockDelta(conn, {
        businessId,
        locationId: orderLocationId,
        items: resolvedItems,
        previousQtyMap: prevQtyMap,
        orderId: serverRow.id,
        orderNumber: serverRow.order_number,
        terminalId: termId,
        userId,
        changeTypeSale: 'Sale',
        changeTypeRestore: 'Restock',
        notesPrefix: `Conflict Resolved (${resolution})`,
        throwOnInsufficient: false,
      });
    }

    if (isCompletingNow) {
      const payVal = await validateOrderPayments(conn, {
        businessId, locationId: orderLocationId, paymentMethod: finalPaymentMethod,
        rawSplitPayments: primaryOrder.split_payments, payableAmount: ro.payable_amount,
        customerId: updateFields.customer_id, status: statusVal, shouldSettleBalances: true,
        rawPointsUsed: primaryOrder.points_used ?? primaryOrder.points_redeemed ?? 0, channel: 'POS',
      });
      await recordOrderPayments(conn, {
        orderId: serverRow.id, orderNumber: serverRow.order_number, businessId,
        locationId: orderLocationId, cashShiftId, terminalId: termId,
        paymentMethod: payVal.ok ? payVal.paymentMethod : finalPaymentMethod,
        splitLines: payVal.ok ? payVal.splitLines : [], payableAmount: ro.payable_amount,
        pointsRedeemed: payVal.pointsRedeemed || 0,
      });
    }

    if (serverRow.order_type === 'DineIn' && serverRow.table_id && !isTransactionStatus(statusVal)) {
      const [activeCheck] = await conn.execute(
        "SELECT COUNT(*) AS active_cnt FROM transactions WHERE table_id = ? AND order_type = 'DineIn' AND order_status IN ('Pending', 'KitchenIn') AND id <> ?",
        [serverRow.table_id, serverRow.id]
      );
      if ((activeCheck[0]?.active_cnt || 0) === 0) {
        await conn.execute("UPDATE tables SET status = 'Available' WHERE id = ?", [serverRow.table_id]);
      }
    }

    const refreshedItems = await loadServerOrderItemsWithModifiers(conn, serverRow.id);
    const updatedOrder = { ...serverRow, ...updateFields, id: serverRow.id, items: refreshedItems };
    const resolvedKitchenStatus = isTransactionStatus(statusVal)
      ? 'KitchenIn'
      : (statusVal === 'Cancelled' ? 'Closed' : (kdsCfg.direct_close_ticket ? 'Closed' : 'KitchenIn'));

    const ticketRes = await upsertSyncedKitchenTicket(conn, {
      orderId: serverRow.id,
      orderNumber: serverRow.order_number,
      clientOrderUuid: updateFields.client_order_uuid,
      orderType: serverRow.order_type,
      orderStatus: statusVal,
      businessId,
      locationId: orderLocationId,
      tableId: serverRow.table_id,
      tableName: serverRow.table_name,
      customerName: updateFields.customer_name || null,
      notes: primaryOrder.notes || serverRow.notes,
      items: refreshedItems,
      offlineCreatedAt: serverRow.offline_created_at || serverRow.created_at,
      offlineKitchenStatus: resolvedKitchenStatus,
      requiresKitchenPrep: statusVal !== 'Cancelled' && refreshedItems.length > 0,
      directCloseTicket: kdsCfg.direct_close_ticket,
      kdsSyncWindowMinutes: kdsCfg.kds_sync_window_minutes,
      ignoreSyncWindow: isTransactionStatus(statusVal),
    });

    await conn.commit();

    // Broadcast resolved order and KDS ticket consistently to ALL terminals in this business/location
    try {
      const eventPayload = {
        id: serverRow.id,
        order_id: serverRow.id,
        order_number: serverRow.order_number,
        order_status: statusVal,
        order_type: serverRow.order_type,
        business_id: businessId,
        location_id: orderLocationId,
        table_id: serverRow.table_id,
        table_name: serverRow.table_name,
        terminal_id: termId,
        terminal_name: termName,
        revision_number: nextRev,
        grand_total: finalGrandTotalVal,
        item_count: sumItemQuantities(refreshedItems),
      };
      const tablePayload = (serverRow.order_type === 'DineIn' && serverRow.table_id)
        ? {
            table_id: serverRow.table_id,
            table_name: serverRow.table_name,
            status: isTransactionStatus(statusVal) ? 'Reserved' : 'Available',
            has_active_order: isTransactionStatus(statusVal),
            active_order_id: isTransactionStatus(statusVal) ? serverRow.id : null,
            active_order_number: isTransactionStatus(statusVal) ? serverRow.order_number : null,
            revision_number: nextRev,
          }
        : null;
      const ticketPayload = (ticketRes && ticketRes.ticket_id)
        ? {
            ticket_id: ticketRes.ticket_id,
            order_id: serverRow.id,
            order_number: serverRow.order_number,
            order_type: serverRow.order_type,
            business_id: businessId,
            location_id: orderLocationId,
            table_id: serverRow.table_id,
            table_name: serverRow.table_name,
            customer_name: updateFields.customer_name || null,
            notes: primaryOrder.notes || serverRow.notes || null,
            kitchen_ticket_status: ticketRes.kitchen_ticket_status || resolvedKitchenStatus,
            items: Array.isArray(ticketRes.items) && ticketRes.items.length > 0
              ? ticketRes.items
              : refreshedItems,
            void_items: Array.isArray(ticketRes.void_items) ? ticketRes.void_items : [],
            grand_total: finalGrandTotalVal,
            pos_order_status: statusVal,
            created_at: ticketRes.created_at || new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }
        : null;
      const ticketEventName =
        ticketPayload && ticketPayload.kitchen_ticket_status === 'Closed'
          ? 'kitchen_ticket_closed'
          : 'kitchen_ticket_updated';

      if (orderLocationId && typeof emitToLocation === 'function') {
        emitToLocation(businessId, orderLocationId, 'order.updated', eventPayload);
        if (tablePayload) {
          emitToLocation(businessId, orderLocationId, 'table.updated', tablePayload);
        }
        if (ticketPayload) {
          emitToLocation(businessId, orderLocationId, ticketEventName, ticketPayload);
        }
      } else {
        emitToBusiness(businessId, 'order.updated', eventPayload);
        if (tablePayload) {
          emitToBusiness(businessId, 'table.updated', tablePayload);
        }
        if (ticketPayload) {
          emitToBusiness(businessId, ticketEventName, ticketPayload);
        }
      }
    } catch (emitErr) {
      console.warn('[resolveSyncConflict] socket emit warning:', emitErr.message);
    }

    return res.status(200).json({
      success: true,
      resolution,
      server_order_id: serverRow.id,
      order_number: serverRow.order_number,
      revision_number: nextRev,
      order: updatedOrder,
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (_) {}
    }
    console.error('resolveSyncConflict error:', error);
    return res.status(500).json({ success: false, message: 'Failed to resolve order sync conflict.' });
  } finally {
    if (conn) conn.release();
  }
}

module.exports = {
  syncOrdersBatch,
  verifyOfflineOrdersSync,
  resolveSyncConflict,
  // Exported for targeted unit verification
  mergeNonConflictingServerAndOfflineItems,
  mergeAllPrimaryAndSubItems,
  buildConflictOrderPayload,
};
