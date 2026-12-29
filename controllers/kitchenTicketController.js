/**
 * Kitchen Ticket Controller
 *
 * Manages the kitchen-display lifecycle for orders:
 *   KitchenIn → Ready → Closed
 *
 * This lifecycle is ENTIRELY separate from POS order_status
 * (Pending / KitchenIn / Completed / Cancelled). These functions
 * never write to orders.order_status, payment_status, or table
 * status — those remain the POS cashier's responsibility.
 */

const db = require('../config/db');
const { emitToBusiness, emitToTable } = require('../socket');
const { attachOrderItemModifiersAndCombos } = require('../utils/modifierHelper');
const { findOrderAcrossTables } = require('../utils/orderTransactionsHelper');
const { buildLocationFilterSql, getDefaultLocationForBusiness } = require('../utils/locationValidator');

// ── Helpers ────────────────────────────────────────────────────

function safeStr(v) {
  return v != null ? String(v).trim() : null;
}

function safeInt(v) {
  const n = parseInt(v, 10);
  return isNaN(n) ? null : n;
}

function toIsoTimestamp(val) {
  if (!val) return null;
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? null : val.toISOString();
  }
  const d = new Date(val);
  return isNaN(d.getTime()) ? String(val) : d.toISOString();
}

function parseJsonArray(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function normalizeVoidItem(vi) {
  if (!vi || typeof vi !== 'object') return null;
  const qty = parseInt(vi.quantity, 10) || 0;
  if (qty <= 0) return null;
  const cleanNotes = vi.notes != null && String(vi.notes).trim() !== ''
    ? String(vi.notes).trim()
    : null;
  return {
    item_key: vi.item_key || null,
    product_id: vi.product_id === null || vi.product_id === undefined ? null : parseInt(vi.product_id, 10),
    product_name: vi.product_name != null ? String(vi.product_name) : 'Product',
    notes: cleanNotes,
    price: Number(vi.price) || 0,
    quantity: qty,
  };
}

function mergeVoidItems(baseList = [], incomingList = []) {
  const merged = [];
  const appendList = (list) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const vi = normalizeVoidItem(raw);
      if (!vi) continue;
      const existing = merged.find(
        (item) =>
          (item.item_key && vi.item_key && item.item_key === vi.item_key) ||
          (item.product_name === vi.product_name &&
            (item.notes || null) === (vi.notes || null) &&
            Number(item.price) === Number(vi.price))
      );
      if (existing) {
        existing.quantity += vi.quantity;
      } else {
        merged.push({ ...vi });
      }
    }
  };
  appendList(baseList);
  appendList(incomingList);
  return merged;
}

let _hasVoidItemsCol = null;
async function hasVoidItemsColumn() {
  if (_hasVoidItemsCol === true) return true;
  try {
    const [cols] = await db.execute("SHOW COLUMNS FROM kitchen_tickets LIKE 'void_items'");
    _hasVoidItemsCol = cols.length > 0;
    return _hasVoidItemsCol;
  } catch (_) {
    return false;
  }
}

async function readVoidItemsFromPrintedBatches(orderIds) {
  const byOrder = new Map();
  if (!Array.isArray(orderIds) || orderIds.length === 0) return byOrder;

  const [batches] = await db.query(
    `SELECT order_id, payload FROM kitchen_print_batches WHERE order_id IN (?) AND status = 'Printed' ORDER BY id ASC`,
    [orderIds]
  );

  for (const batch of batches) {
    try {
      const parsed = typeof batch.payload === 'string' ? JSON.parse(batch.payload) : batch.payload;
      if (parsed && Array.isArray(parsed.void_items) && parsed.void_items.length > 0) {
        const current = byOrder.get(batch.order_id) || [];
        byOrder.set(batch.order_id, mergeVoidItems(current, parsed.void_items));
      }
    } catch (_) { }
  }
  return byOrder;
}

/**
 * Resolves accumulated voided items for a list of order IDs.
 * Prefers `kitchen_tickets.void_items` when populated (works even without a
 * physical kitchen printer), falling back to printed `kitchen_print_batches`
 * only for legacy rows created before `kitchen_tickets.void_items` existed.
 */
async function readVoidItemsByOrderIds(orderIds, prefetchedTicketRows = null) {
  const result = new Map();
  const cleanIds = [...new Set((orderIds || []).map((id) => parseInt(id, 10)).filter((id) => id > 0))];
  if (cleanIds.length === 0) return result;

  const legacyIds = [];
  const hasVoidCol = await hasVoidItemsColumn();

  if (hasVoidCol) {
    let ticketRows = prefetchedTicketRows;
    if (!ticketRows) {
      const [rows] = await db.query(
        'SELECT order_id, void_items AS ticket_void_items FROM kitchen_tickets WHERE order_id IN (?)',
        [cleanIds]
      );
      ticketRows = rows;
    }

    const rowByOrder = new Map();
    for (const row of ticketRows) {
      if (row && row.order_id) rowByOrder.set(parseInt(row.order_id, 10), row);
    }

    for (const oid of cleanIds) {
      const row = rowByOrder.get(oid);
      const parsed = row ? parseJsonArray(row.ticket_void_items) : null;
      if (parsed !== null) {
        result.set(oid, mergeVoidItems([], parsed));
      } else {
        legacyIds.push(oid);
      }
    }
  } else {
    legacyIds.push(...cleanIds);
  }

  if (legacyIds.length > 0) {
    const legacyMap = await readVoidItemsFromPrintedBatches(legacyIds);
    for (const oid of legacyIds) {
      result.set(oid, legacyMap.get(oid) || []);
    }
  }

  return result;
}

async function fetchOrderTicketMeta(orderId) {
  if (!orderId) return {};
  try {
    const found = await findOrderAcrossTables(db, orderId);
    const ord = found && (found.row || found.order);
    if (!ord) return {};
    return {
      location_id: ord.location_id ? safeInt(ord.location_id) : null,
      grand_total: Number(ord.grand_total) || 0,
      subtotal: Number(ord.subtotal) || 0,
      terminal_name: ord.terminal_name || null,
      order_source: ord.order_source || null,
      pos_order_status: ord.order_status || null,
    };
  } catch (_) {
    return {};
  }
}

// ── Internal: create a ticket after order insert ───────────────

const _batchSyncDebounceTimers = new Map();
const _batchSyncPendingCounts = new Map();

/**
 * Throttled/debounced summary notification emitted during offline batch sync
 * so syncing 4,000 orders never floods KDS or POS sockets with 4,000 events.
 */
function emitKitchenTicketsBatchSynced(businessId, locationId, { activeAddedCount = 0, syncedCount = 0 } = {}) {
  const biz = safeStr(businessId);
  const loc = safeInt(locationId);
  if (!biz || !loc) return;

  const key = `${biz}:${loc}`;
  const prev = _batchSyncPendingCounts.get(key) || { activeAddedCount: 0, syncedCount: 0 };
  _batchSyncPendingCounts.set(key, {
    activeAddedCount: prev.activeAddedCount + (Number(activeAddedCount) || 0),
    syncedCount: prev.syncedCount + (Number(syncedCount) || 0),
  });

  if (_batchSyncDebounceTimers.has(key)) {
    return;
  }

  const timer = setTimeout(async () => {
    _batchSyncDebounceTimers.delete(key);
    const agg = _batchSyncPendingCounts.get(key) || { activeAddedCount: 0, syncedCount: 0 };
    _batchSyncPendingCounts.delete(key);

    try {
      const [countRows] = await db.execute(
        `SELECT
           SUM(CASE WHEN kt.kitchen_ticket_status = 'KitchenIn' THEN 1 ELSE 0 END) AS preparing_count,
           SUM(CASE WHEN kt.kitchen_ticket_status = 'Ready' THEN 1 ELSE 0 END) AS ready_count
         FROM kitchen_tickets kt
         WHERE kt.business_id = ? AND kt.location_id = ? AND kt.kitchen_ticket_status <> 'Closed'`,
        [biz, loc]
      );
      const preparing = Number(countRows[0]?.preparing_count || 0);
      const ready = Number(countRows[0]?.ready_count || 0);
      emitToBusiness(biz, 'kitchen_tickets.batch_synced', {
        business_id: biz,
        location_id: loc,
        active_added_count: agg.activeAddedCount,
        synced_count: agg.syncedCount,
        preparing_count: preparing,
        ready_count: ready,
        total_pending_kds: preparing + ready,
        synced_at: new Date().toISOString(),
      });
      emitToBusiness(biz, 'orders.batch_synced', {
        business_id: biz,
        location_id: loc,
        synced_count: agg.syncedCount,
        synced_at: new Date().toISOString(),
      });
    } catch (err) {
      console.warn('[KitchenTicket] emitKitchenTicketsBatchSynced warning:', err.message);
    }
  }, 1200);
  if (typeof timer.unref === 'function') timer.unref();
  _batchSyncDebounceTimers.set(key, timer);
}

/**
 * Formats an ISO/Date string or Date into a UTC MySQL DATETIME string `'YYYY-MM-DD HH:MM:SS'`.
 */
function toMysqlDateTimeOrNull(raw) {
  if (!raw) return null;
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Sync-aware idempotent upsert for offline orders reaching the backend.
 * Honors `kdsSyncWindowMinutes` (e.g., 15 min) and `directCloseTicket` / `offlineKitchenStatus`
 * without forcing completed/stale tickets back to KitchenIn or emitting per-order socket floods.
 */
async function upsertSyncedKitchenTicket(runner = db, {
  orderId,
  orderNumber,
  clientOrderUuid = null,
  clientTicketUuid = null,
  orderType = 'QuickSale',
  orderStatus = 'Completed',
  businessId,
  locationId = null,
  tableId = null,
  tableName = null,
  customerName = null,
  notes = null,
  items = [],
  newlyVoidItems = [],
  offlineCreatedAt = null,
  offlineKitchenStatus = null,
  requiresKitchenPrep = true,
  directCloseTicket = false,
  kdsSyncWindowMinutes = 15,
  ignoreSyncWindow = false,
  referenceNowMs = Date.now(),
}) {
  const execRunner = runner || db;
  const oid = safeInt(orderId);
  const biz = safeStr(businessId);
  if (!oid || !biz) return null;

  let fullItems = Array.isArray(items) ? items : [];
  if (fullItems.length === 0) {
    try {
      const [orderItemRows] = await execRunner.execute(
        `SELECT id, product_id, variation_id, variation_sku, variation_barcode, variation_label,
                product_name, quantity, price, total,
                product_type, base_price, modifiers_total, combo_items_json, notes
           FROM order_items
          WHERE order_id = ?
          ORDER BY id ASC`,
        [oid]
      );
      if (orderItemRows.length > 0) {
        await attachOrderItemModifiersAndCombos(execRunner, orderItemRows);
        fullItems = orderItemRows.map((row) => {
          const copy = { ...row };
          delete copy.combo_items_json;
          return copy;
        });
      }
    } catch (err) {
      console.warn('upsertSyncedKitchenTicket fetch order_items warning:', err.message);
    }
  }

  let resolvedStatus = 'KitchenIn';
  const normalizedOfflineKitchen = String(offlineKitchenStatus || '').trim();
  const normalizedOrderStatus = String(orderStatus || '').trim();
  const createdMs = offlineCreatedAt ? new Date(offlineCreatedAt).getTime() : NaN;
  const windowMin = Number.isFinite(Number(kdsSyncWindowMinutes)) ? Number(kdsSyncWindowMinutes) : 15;
  const isOutsideWindow =
    !ignoreSyncWindow &&
    windowMin > 0 &&
    Number.isFinite(createdMs) &&
    createdMs < (referenceNowMs - windowMin * 60 * 1000);

  if (
    normalizedOrderStatus === 'Cancelled' ||
    !fullItems ||
    fullItems.length === 0 ||
    requiresKitchenPrep === false ||
    normalizedOfflineKitchen === 'Closed' ||
    (directCloseTicket === true && normalizedOrderStatus === 'Completed') ||
    isOutsideWindow
  ) {
    resolvedStatus = 'Closed';
  } else if (normalizedOfflineKitchen === 'Ready') {
    resolvedStatus = 'Ready';
  } else {
    resolvedStatus = 'KitchenIn';
  }

  const createdMysql = toMysqlDateTimeOrNull(offlineCreatedAt) || toMysqlDateTimeOrNull(new Date());
  const offlineCreatedMysql = toMysqlDateTimeOrNull(offlineCreatedAt);
  const itemsJson = JSON.stringify(fullItems || []);
  const voidItemsJson = JSON.stringify(mergeVoidItems([], newlyVoidItems || []));
  const cleanUuid = clientOrderUuid ? safeStr(clientOrderUuid) : null;
  const cleanTicketUuid = clientTicketUuid ? safeStr(clientTicketUuid) : null;
  const cleanNotes = notes != null && String(notes).trim() !== '' ? String(notes).trim() : null;
  const locId = safeInt(locationId) || null;
  const tId = tableId ? safeInt(tableId) : null;
  const tName = tableName ? safeStr(tableName) : null;
  const cName = customerName ? safeStr(customerName) : null;
  const oNum = safeStr(orderNumber || 'ORD-0000').slice(0, 50);

  const [resInsert] = await execRunner.execute(
    `INSERT INTO kitchen_tickets
       (order_id, order_number, client_order_uuid, client_ticket_uuid, order_type, business_id, location_id,
        table_id, table_name, customer_name, notes, kitchen_ticket_status, items, void_items,
        offline_created_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       order_number = VALUES(order_number),
       client_order_uuid = COALESCE(client_order_uuid, VALUES(client_order_uuid)),
       client_ticket_uuid = COALESCE(client_ticket_uuid, VALUES(client_ticket_uuid)),
       order_type = VALUES(order_type),
       location_id = COALESCE(location_id, VALUES(location_id)),
       table_id = VALUES(table_id),
       table_name = VALUES(table_name),
       customer_name = VALUES(customer_name),
       notes = COALESCE(VALUES(notes), notes),
       items = VALUES(items),
       void_items = VALUES(void_items),
       kitchen_ticket_status = IF(
         kitchen_ticket_status = 'Closed' OR VALUES(kitchen_ticket_status) = 'Closed',
         VALUES(kitchen_ticket_status),
         VALUES(kitchen_ticket_status)
       ),
       updated_at = NOW()`,
    [
      oid,
      oNum,
      cleanUuid,
      cleanTicketUuid,
      orderType === 'DineIn' ? 'DineIn' : 'QuickSale',
      biz,
      locId,
      tId,
      tName,
      cName,
      cleanNotes,
      resolvedStatus,
      itemsJson,
      voidItemsJson,
      offlineCreatedMysql,
      createdMysql,
    ]
  );

  let ticketId = resInsert && resInsert.insertId ? Number(resInsert.insertId) : 0;
  if (!ticketId) {
    const [ktRows] = await execRunner.execute(
      'SELECT id FROM kitchen_tickets WHERE order_id = ? LIMIT 1',
      [oid]
    );
    ticketId = ktRows[0]?.id ? Number(ktRows[0].id) : null;
  }

  return {
    ticket_id: ticketId,
    order_id: oid,
    kitchen_ticket_status: resolvedStatus,
    is_active_kds: resolvedStatus !== 'Closed',
    items: fullItems || [],
    void_items: mergeVoidItems([], newlyVoidItems || []),
    created_at: toIsoTimestamp(offlineCreatedAt) || new Date().toISOString(),
  };
}

/**
 * Creates or reopens a kitchen_tickets row and broadcasts
 * `kitchen_ticket_created` (new) or `kitchen_ticket_updated` (updated)
 * with the full ticket snapshot (items, void_items, totals, timestamps).
 */
async function createTicketForOrder({
  orderId,
  orderNumber,
  orderType,
  businessId,
  locationId = null,
  tableId = null,
  tableName = null,
  customerName = null,
  items = [],
  newlyVoidItems = [],
  targetStatus = 'KitchenIn',
  clientOrderUuid = null,
  notes = null,
  createdAtOverride = null,
  suppressEmit = false,
}) {
  try {
    const orderMeta = await fetchOrderTicketMeta(orderId);
    let resolvedLocationId = safeInt(locationId) || orderMeta.location_id || null;
    if (!resolvedLocationId && businessId) {
      const defLoc = await getDefaultLocationForBusiness(businessId, db);
      resolvedLocationId = defLoc ? defLoc.id : null;
    }
    // Always use the complete accumulated item list for the order so the
    // Kitchen In Mode screen displays all dishes ordered across all rounds.
    let fullItems = items || [];
    if (orderId) {
      try {
        const [orderItemRows] = await db.execute(
          `SELECT id, product_id, variation_id, variation_sku, variation_barcode, variation_label,
                  product_name, quantity, price, total,
                  product_type, base_price, modifiers_total, combo_items_json, notes
             FROM order_items
            WHERE order_id = ?
            ORDER BY id ASC`,
          [orderId]
        );
        if (orderItemRows && orderItemRows.length > 0) {
          await attachOrderItemModifiersAndCombos(db, orderItemRows);
          fullItems = orderItemRows.map((row) => {
            const copy = { ...row };
            delete copy.combo_items_json;
            return copy;
          });
        } else if (orderItemRows && orderItemRows.length === 0 && (!items || items.length === 0)) {
          fullItems = [];
        }
      } catch (dbErr) {
        console.warn('createTicketForOrder fetch order_items warning:', dbErr.message);
      }
    }

    const hasVoidCol = await hasVoidItemsColumn();

    // Check if a ticket already exists for this order
    const [existing] = await db.execute(
      hasVoidCol
        ? 'SELECT id, kitchen_ticket_status, void_items, created_at FROM kitchen_tickets WHERE order_id = ?'
        : 'SELECT id, kitchen_ticket_status, created_at FROM kitchen_tickets WHERE order_id = ?',
      [orderId]
    );

    // If all items have been removed/voided from the order, close the kitchen ticket and remove it from KDS
    if (!fullItems || fullItems.length === 0) {
      if (existing.length > 0) {
        const ticketId = existing[0].id;
        await db.execute(
          "UPDATE kitchen_tickets SET kitchen_ticket_status = 'Closed', items = '[]', updated_at = NOW() WHERE id = ?",
          [ticketId]
        );
        const closedPayload = {
          ticket_id: ticketId,
          order_id: orderId,
          order_number: orderNumber,
          order_type: orderType,
          business_id: businessId,
          location_id: resolvedLocationId,
          table_id: tableId,
          table_name: tableName,
          customer_name: customerName,
          kitchen_ticket_status: 'Closed',
          is_voided: true,
        };
        if (resolvedLocationId) {
          emitToBusiness(businessId, 'kitchen_ticket_closed', closedPayload);
        } else {
          console.warn(`[KitchenTicket] Skipping kitchen_ticket_closed staff emit for voided order ${orderId}: missing location_id.`);
        }
        if (tableId) {
          emitToTable(tableId, 'kitchen_ticket_closed', closedPayload, businessId);
        }
      }
      return;
    }

    const isUpdate = existing.length > 0;
    let accumulatedVoidItems = [];
    if (isUpdate) {
      let baseVoids = hasVoidCol ? parseJsonArray(existing[0].void_items) : null;
      if (baseVoids === null && orderId) {
        const legacyMap = await readVoidItemsFromPrintedBatches([orderId]);
        baseVoids = legacyMap.get(orderId) || [];
      }
      accumulatedVoidItems = mergeVoidItems(baseVoids || [], newlyVoidItems);
    } else {
      accumulatedVoidItems = mergeVoidItems([], newlyVoidItems);
    }

    const itemsJson = JSON.stringify(fullItems || []);
    const voidItemsJson = JSON.stringify(accumulatedVoidItems || []);

    const normalizedTargetStatus = ['KitchenIn', 'Ready', 'Closed'].includes(targetStatus)
      ? targetStatus
      : 'KitchenIn';
    const createdMysqlOverride = toMysqlDateTimeOrNull(createdAtOverride);
    const cleanClientUuid = clientOrderUuid ? safeStr(clientOrderUuid) : null;
    const cleanTicketNotes = notes != null && String(notes).trim() !== '' ? String(notes).trim() : null;

    let ticketId = null;

    let isDuplicateUpdate = isUpdate;
    if (isUpdate) {
      ticketId = existing[0].id;
      if (hasVoidCol) {
        await db.execute(
          `UPDATE kitchen_tickets
              SET kitchen_ticket_status = ?,
                  location_id = COALESCE(?, location_id),
                  items = ?,
                  void_items = ?,
                  order_number = ?,
                  order_type = ?,
                  table_id = ?,
                  table_name = ?,
                  customer_name = ?,
                  client_order_uuid = COALESCE(client_order_uuid, ?),
                  notes = COALESCE(?, notes),
                  updated_at = NOW()
            WHERE id = ?`,
          [
            normalizedTargetStatus,
            resolvedLocationId,
            itemsJson,
            voidItemsJson,
            safeStr(orderNumber),
            orderType,
            tableId ? safeInt(tableId) : null,
            tableName ? safeStr(tableName) : null,
            customerName ? safeStr(customerName) : null,
            cleanClientUuid,
            cleanTicketNotes,
            ticketId,
          ]
        );
      } else {
        await db.execute(
          `UPDATE kitchen_tickets
              SET kitchen_ticket_status = ?,
                  location_id = COALESCE(?, location_id),
                  items = ?,
                  order_number = ?,
                  order_type = ?,
                  table_id = ?,
                  table_name = ?,
                  customer_name = ?,
                  updated_at = NOW()
            WHERE id = ?`,
          [
            normalizedTargetStatus,
            resolvedLocationId,
            itemsJson,
            safeStr(orderNumber),
            orderType,
            tableId ? safeInt(tableId) : null,
            tableName ? safeStr(tableName) : null,
            customerName ? safeStr(customerName) : null,
            ticketId,
          ]
        );
      }

      // Clean up any extra duplicate tickets for this order if any exist
      if (existing.length > 1) {
        await db.execute('DELETE FROM kitchen_tickets WHERE order_id = ? AND id != ?', [orderId, ticketId]);
      }
    } else {
      if (hasVoidCol) {
        const [result] = await db.execute(
          `INSERT INTO kitchen_tickets
             (order_id, order_number, client_order_uuid, order_type, business_id, location_id,
              table_id, table_name, customer_name, notes,
              kitchen_ticket_status, items, void_items${createdMysqlOverride ? ', created_at, offline_created_at' : ''})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${createdMysqlOverride ? ', ?, ?' : ''})
           ON DUPLICATE KEY UPDATE
             order_number = VALUES(order_number),
             order_type = VALUES(order_type),
             location_id = COALESCE(VALUES(location_id), location_id),
             table_id = VALUES(table_id),
             table_name = VALUES(table_name),
             customer_name = VALUES(customer_name),
             client_order_uuid = COALESCE(client_order_uuid, VALUES(client_order_uuid)),
             notes = COALESCE(VALUES(notes), notes),
             items = VALUES(items),
             void_items = VALUES(void_items),
             kitchen_ticket_status = VALUES(kitchen_ticket_status),
             updated_at = NOW()`,
          [
            orderId,
            safeStr(orderNumber),
            cleanClientUuid,
            orderType,
            safeStr(businessId),
            resolvedLocationId,
            tableId ? safeInt(tableId) : null,
            tableName ? safeStr(tableName) : null,
            customerName ? safeStr(customerName) : null,
            cleanTicketNotes,
            normalizedTargetStatus,
            itemsJson,
            voidItemsJson,
            ...(createdMysqlOverride ? [createdMysqlOverride, createdMysqlOverride] : []),
          ]
        );
        ticketId = result.insertId;
        if (Number(result.affectedRows) === 2) {
          isDuplicateUpdate = true;
        }
      } else {
        const [result] = await db.execute(
          `INSERT INTO kitchen_tickets
             (order_id, order_number, order_type, business_id, location_id,
              table_id, table_name, customer_name,
              kitchen_ticket_status, items)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            orderId,
            safeStr(orderNumber),
            orderType,
            safeStr(businessId),
            resolvedLocationId,
            tableId ? safeInt(tableId) : null,
            tableName ? safeStr(tableName) : null,
            customerName ? safeStr(customerName) : null,
            normalizedTargetStatus,
            itemsJson,
          ]
        );
        ticketId = result.insertId;
      }
      if (!ticketId) {
        const [retryRow] = await db.execute('SELECT id FROM kitchen_tickets WHERE order_id = ? LIMIT 1', [orderId]);
        ticketId = retryRow[0]?.id || null;
        if (ticketId) isDuplicateUpdate = true;
      }
    }

    const [ktTimeRows] = await db.execute(
      'SELECT created_at, updated_at FROM kitchen_tickets WHERE id = ?',
      [ticketId]
    );
    const ktTimes = ktTimeRows && ktTimeRows[0] ? ktTimeRows[0] : null;
    const createdAtIso = toIsoTimestamp(ktTimes?.created_at || existing[0]?.created_at) || new Date().toISOString();
    const updatedAtIso = toIsoTimestamp(ktTimes?.updated_at) || new Date().toISOString();

    const payload = {
      ticket_id: ticketId,
      order_id: orderId,
      order_number: orderNumber,
      order_type: orderType,
      business_id: businessId,
      location_id: resolvedLocationId,
      table_id: tableId,
      table_name: tableName,
      customer_name: customerName,
      kitchen_ticket_status: normalizedTargetStatus,
      items: fullItems || [],
      void_items: accumulatedVoidItems || [],
      notes: cleanTicketNotes,
      grand_total: orderMeta.grand_total ?? 0,
      subtotal: orderMeta.subtotal ?? 0,
      terminal_name: orderMeta.terminal_name ?? null,
      order_source: orderMeta.order_source ?? null,
      pos_order_status: orderMeta.pos_order_status ?? 'KitchenIn',
      created_at: createdAtIso,
      updated_at: updatedAtIso,
    };

    if (!suppressEmit) {
      if (resolvedLocationId) {
        emitToBusiness(
          businessId,
          isDuplicateUpdate ? 'kitchen_ticket_updated' : 'kitchen_ticket_created',
          payload
        );
      } else {
        console.warn(`[KitchenTicket] Skipping kitchen_ticket_${isDuplicateUpdate ? 'updated' : 'created'} staff emit for order ${orderId}: missing location_id.`);
      }
      if (tableId) {
        emitToTable(tableId, 'kitchen_ticket_updated', payload, businessId);
      }
    }
    return payload;
  } catch (err) {
    console.error('createTicketForOrder failed (non-fatal):', err.message);
  }
}

/**
 * Normalizes Food Delivery stored order_items into KDS-ready item objects
 * containing product name, quantity, pricing, variation_label, modifiers,
 * combo_items, and item-level notes.
 */
function normalizeDeliveryItemsForKitchen(rawItems) {
  let arr = [];
  if (Array.isArray(rawItems)) {
    arr = rawItems;
  } else if (typeof rawItems === 'string' && rawItems.trim() !== '') {
    try {
      const parsed = JSON.parse(rawItems);
      if (Array.isArray(parsed)) arr = parsed;
    } catch (_) {
      arr = [];
    }
  }
  return arr.map((it) => {
    const qty = Math.max(1, parseInt(it.quantity, 10) || 1);
    const price = Number(it.price || 0);
    const parsedCombos = parseJsonArray(it.combo_items_json) || (Array.isArray(it.combo_items) ? it.combo_items : []);
    const rawMods = Array.isArray(it.resolved_modifiers)
      ? it.resolved_modifiers
      : (Array.isArray(it.modifiers) ? it.modifiers : []);
    const cleanName = it.product_name != null ? String(it.product_name) : 'Product';
    return {
      product_id: it.product_id ?? null,
      variation_id: it.variation_id ?? null,
      variation_sku: it.variation_sku || null,
      variation_barcode: it.variation_barcode || null,
      variation_label: it.variation_label || null,
      product_name: cleanName,
      product_type: it.product_type || (parsedCombos.length > 0 ? 'combo' : 'normal'),
      quantity: qty,
      price,
      total: it.total != null ? Number(it.total) : price * qty,
      base_price: it.base_price != null ? Number(it.base_price) : price,
      modifiers_total: Number(it.modifiers_total || 0),
      modifiers: rawMods,
      combo_items: parsedCombos,
      notes: it.notes != null && String(it.notes).trim() !== '' ? String(it.notes).trim() : null,
    };
  });
}

/**
 * Creates or reopens a Kitchen Mode ticket for a Food Delivery order when its
 * status moves to Started, emitting `kitchen_ticket_created` or `kitchen_ticket_updated`
 * strictly to that business and location room.
 */
async function createTicketForDeliveryOrder(deliveryOrder) {
  try {
    const delId = safeInt(deliveryOrder?.id);
    const businessId = safeStr(deliveryOrder?.business_id);
    if (!delId || !businessId) return null;

    let resolvedLocationId = safeInt(deliveryOrder.location_id);
    let sourceRow = deliveryOrder;
    if (!resolvedLocationId || !sourceRow.order_items) {
      const [delRows] = await db.execute(
        `SELECT d.*, c.name AS customer_name, c.phone AS customer_phone,
                dp.name AS partner_name
           FROM delivery_orders d
           LEFT JOIN customers c ON c.id = d.customer_id
           LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
          WHERE d.id = ? AND d.business_id = ? LIMIT 1`,
        [delId, businessId]
      );
      if (delRows.length > 0) {
        sourceRow = { ...sourceRow, ...delRows[0] };
        resolvedLocationId = resolvedLocationId || safeInt(delRows[0].location_id);
      }
    }
    if (!resolvedLocationId) {
      const defLoc = await getDefaultLocationForBusiness(businessId, db);
      resolvedLocationId = defLoc ? safeInt(defLoc.id) : null;
    }

    const fullItems = normalizeDeliveryItemsForKitchen(sourceRow.order_items);
    if (!fullItems || fullItems.length === 0) return null;

    const orderNumber = safeStr(sourceRow.order_number || `DEL-${delId}`).slice(0, 50);
    const customerName = sourceRow.customer_name ? safeStr(sourceRow.customer_name) : null;
    const customerPhone = sourceRow.customer_phone ? safeStr(sourceRow.customer_phone) : null;
    const deliveryAddress = sourceRow.delivery_address ? safeStr(sourceRow.delivery_address) : null;
    const partnerName = sourceRow.partner_name ? safeStr(sourceRow.partner_name) : null;
    const cleanNotes = sourceRow.notes != null && String(sourceRow.notes).trim() !== ''
      ? String(sourceRow.notes).trim()
      : null;
    const itemsJson = JSON.stringify(fullItems);

    const hasVoidCol = await hasVoidItemsColumn();
    const [existing] = await db.execute(
      'SELECT id, kitchen_ticket_status, created_at FROM kitchen_tickets WHERE delivery_order_id = ? LIMIT 1',
      [delId]
    );

    const isUpdate = existing.length > 0;
    let ticketId = null;

    if (isUpdate) {
      ticketId = existing[0].id;
      if (hasVoidCol) {
        await db.execute(
          `UPDATE kitchen_tickets
              SET kitchen_ticket_status = 'KitchenIn',
                  location_id = COALESCE(?, location_id),
                  order_number = ?,
                  order_type = 'Delivery',
                  customer_name = ?,
                  notes = ?,
                  items = ?,
                  updated_at = NOW()
            WHERE id = ?`,
          [resolvedLocationId, orderNumber, customerName, cleanNotes, itemsJson, ticketId]
        );
      } else {
        await db.execute(
          `UPDATE kitchen_tickets
              SET kitchen_ticket_status = 'KitchenIn',
                  location_id = COALESCE(?, location_id),
                  order_number = ?,
                  order_type = 'Delivery',
                  customer_name = ?,
                  items = ?,
                  updated_at = NOW()
            WHERE id = ?`,
          [resolvedLocationId, orderNumber, customerName, itemsJson, ticketId]
        );
      }
    } else {
      if (hasVoidCol) {
        const [insRes] = await db.execute(
          `INSERT INTO kitchen_tickets
             (order_id, delivery_order_id, order_number, order_type, business_id, location_id,
              table_id, table_name, customer_name, notes, kitchen_ticket_status, items, void_items)
           VALUES (NULL, ?, ?, 'Delivery', ?, ?, NULL, NULL, ?, ?, 'KitchenIn', ?, '[]')
           ON DUPLICATE KEY UPDATE
             order_number = VALUES(order_number),
             order_type = 'Delivery',
             location_id = COALESCE(VALUES(location_id), location_id),
             customer_name = VALUES(customer_name),
             notes = VALUES(notes),
             items = VALUES(items),
             kitchen_ticket_status = 'KitchenIn',
             updated_at = NOW()`,
          [delId, orderNumber, businessId, resolvedLocationId, customerName, cleanNotes, itemsJson]
        );
        ticketId = insRes.insertId;
      } else {
        const [insRes] = await db.execute(
          `INSERT INTO kitchen_tickets
             (order_id, delivery_order_id, order_number, order_type, business_id, location_id,
              table_id, table_name, customer_name, kitchen_ticket_status, items)
           VALUES (NULL, ?, ?, 'Delivery', ?, ?, NULL, NULL, ?, 'KitchenIn', ?)`,
          [delId, orderNumber, businessId, resolvedLocationId, customerName, itemsJson]
        );
        ticketId = insRes.insertId;
      }
      if (!ticketId) {
        const [retry] = await db.execute(
          'SELECT id FROM kitchen_tickets WHERE delivery_order_id = ? LIMIT 1',
          [delId]
        );
        ticketId = retry[0]?.id || null;
      }
    }

    const [ktTimeRows] = await db.execute(
      'SELECT created_at, updated_at FROM kitchen_tickets WHERE id = ?',
      [ticketId]
    );
    const ktTimes = ktTimeRows && ktTimeRows[0] ? ktTimeRows[0] : null;
    const createdAtIso = toIsoTimestamp(ktTimes?.created_at || existing[0]?.created_at) || new Date().toISOString();
    const updatedAtIso = toIsoTimestamp(ktTimes?.updated_at) || new Date().toISOString();

    const payload = {
      ticket_id: ticketId,
      order_id: null,
      delivery_order_id: delId,
      order_number: orderNumber,
      order_type: 'Delivery',
      business_id: businessId,
      location_id: resolvedLocationId,
      table_id: null,
      table_name: null,
      customer_name: customerName,
      customer_phone: customerPhone,
      delivery_address: deliveryAddress,
      partner_name: partnerName,
      kitchen_ticket_status: 'KitchenIn',
      items: fullItems,
      void_items: [],
      notes: cleanNotes,
      grand_total: Number(sourceRow.grand_total) || 0,
      subtotal: Number(sourceRow.subtotal) || 0,
      terminal_name: 'Food Delivery',
      order_source: 'Food Delivery',
      pos_order_status: sourceRow.delivery_status || 'Started',
      created_at: createdAtIso,
      updated_at: updatedAtIso,
    };

    if (resolvedLocationId) {
      emitToBusiness(
        businessId,
        isUpdate ? 'kitchen_ticket_updated' : 'kitchen_ticket_created',
        payload
      );
    } else {
      console.warn(`[KitchenTicket] Skipping delivery ticket emit for order ${delId}: missing location_id.`);
    }
    return payload;
  } catch (err) {
    console.error('createTicketForDeliveryOrder failed (non-fatal):', err.message);
    return null;
  }
}

/**
 * Closes any non-closed kitchen ticket belonging to a Food Delivery order
 * (e.g. when moved to OutForDelivery if kitchen hasn't closed it yet, or when
 * Cancelled/Deleted) and notifies connected Kitchen Mode & ODS displays in the
 * exact business & location room.
 */
async function closeTicketsForDeliveryOrder(
  deliveryOrderId,
  businessId = null,
  orderFallback = {},
  { isVoided = false } = {}
) {
  try {
    const delId = safeInt(deliveryOrderId);
    if (!delId) return;

    const [ktRows] = await db.execute(
      `SELECT id, order_id, delivery_order_id, order_number, order_type, business_id, location_id,
              customer_name, kitchen_ticket_status
         FROM kitchen_tickets
        WHERE delivery_order_id = ? AND kitchen_ticket_status <> 'Closed'`,
      [delId]
    );
    if (ktRows.length === 0) return;

    await db.execute(
      "UPDATE kitchen_tickets SET kitchen_ticket_status = 'Closed', updated_at = NOW() WHERE delivery_order_id = ? AND kitchen_ticket_status <> 'Closed'",
      [delId]
    );

    for (const kt of ktRows) {
      const biz = kt.business_id || businessId || orderFallback.business_id || null;
      let locId = kt.location_id ?? orderFallback.location_id ?? null;
      if (!locId) {
        try {
          const [dRows] = await db.execute(
            'SELECT location_id FROM delivery_orders WHERE id = ? LIMIT 1',
            [delId]
          );
          if (dRows[0]?.location_id) locId = dRows[0].location_id;
        } catch (_) {}
      }

      const closedPayload = {
        ticket_id: kt.id,
        order_id: kt.order_id ?? null,
        delivery_order_id: delId,
        order_number: kt.order_number || orderFallback.order_number || '',
        order_type: kt.order_type || 'Delivery',
        business_id: biz,
        location_id: locId,
        table_id: null,
        table_name: null,
        customer_name: kt.customer_name ?? orderFallback.customer_name ?? null,
        kitchen_ticket_status: 'Closed',
        is_voided: Boolean(isVoided),
      };

      if (locId && biz) {
        emitToBusiness(biz, 'kitchen_ticket_closed', closedPayload);
      } else {
        console.warn(`[KitchenTicket] Skipping kitchen_ticket_closed emit for delivery ticket ${kt.id}: missing business/location.`);
      }
    }
  } catch (err) {
    console.error('closeTicketsForDeliveryOrder failed (non-fatal):', err.message);
  }
}

/**
 * Closes any non-closed kitchen tickets when an order is cancelled/voided via
 * status update and notifies all connected KDS/ODS and Smart Ordering clients.
 */
async function closeTicketsForOrder(orderId, businessId = null, orderFallback = {}, { isVoided = true } = {}) {
  try {
    if (!orderId) return;
    const [ktRows] = await db.execute(
      `SELECT id, order_id, order_number, order_type, business_id, location_id,
              table_id, table_name, customer_name, kitchen_ticket_status
         FROM kitchen_tickets
        WHERE order_id = ? AND kitchen_ticket_status <> 'Closed'`,
      [orderId]
    );
    if (ktRows.length === 0) return;

    await db.execute(
      "UPDATE kitchen_tickets SET kitchen_ticket_status = 'Closed', updated_at = NOW() WHERE order_id = ? AND kitchen_ticket_status <> 'Closed'",
      [orderId]
    );

    for (const kt of ktRows) {
      const biz = kt.business_id || businessId || orderFallback.business_id || null;
      const tId = kt.table_id ?? orderFallback.table_id ?? null;
      let locId = kt.location_id ?? orderFallback.location_id ?? null;
      if (!locId && kt.order_id) {
        try {
          const foundOrd = await findOrderAcrossTables(db, kt.order_id);
          const ordRow = foundOrd?.row || null;
          if (ordRow?.location_id) locId = ordRow.location_id;
        } catch (_) {}
      }
      if (!locId && tId) {
        try {
          const [tLocRows] = await db.execute('SELECT location_id FROM tables WHERE id = ? LIMIT 1', [tId]);
          if (tLocRows[0]?.location_id) locId = tLocRows[0].location_id;
        } catch (_) {}
      }
      const closedPayload = {
        ticket_id: kt.id,
        order_id: kt.order_id,
        order_number: kt.order_number || orderFallback.order_number || '',
        order_type: kt.order_type || orderFallback.order_type || 'QuickSale',
        business_id: biz,
        location_id: locId,
        table_id: tId,
        table_name: kt.table_name ?? orderFallback.table_name ?? null,
        customer_name: kt.customer_name ?? orderFallback.customer_name ?? null,
        kitchen_ticket_status: 'Closed',
        is_voided: Boolean(isVoided),
      };
      if (locId) {
        emitToBusiness(biz, 'kitchen_ticket_closed', closedPayload);
      } else {
        console.warn(`[KitchenTicket] Skipping kitchen_ticket_closed staff emit for ticket ${kt.id}: missing location_id.`);
      }
      if (tId) {
        emitToTable(tId, 'kitchen_ticket_closed', closedPayload, biz);
      }
    }
  } catch (err) {
    console.error('closeTicketsForOrder failed (non-fatal):', err.message);
  }
}

/**
 * Triggers non-blocking background closure of all open kitchen tickets for a
 * completed Dine-In order (behaving identically to manual Close Ticket in KDS).
 */
function closeTicketsForOrderInBackground(orderId, businessId = null, orderFallback = {}, { isVoided = false } = {}) {
  setImmediate(async () => {
    try {
      await closeTicketsForOrder(orderId, businessId, orderFallback, { isVoided });
    } catch (err) {
      console.error('closeTicketsForOrderInBackground failed (non-fatal):', err.message);
    }
  });
}

// ── GET /api/kitchen-tickets ───────────────────────────────────

/**
 * Returns all kitchen tickets that are NOT Closed, joined with
 * their order's items list.
 *
 * Query params:
 *   status     – 'KitchenIn' | 'Ready' (omit for both)
 *   order_type – 'DineIn' | 'QuickSale' (omit for both)
 */
async function getKitchenTickets(req, res) {
  try {
    const businessId = req.businessId || (req.user && req.user.business_id) || req.query.business_id || req.body?.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const { status = '', order_type = '' } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;

    const VALID_TICKET_STATUSES = ['KitchenIn', 'Ready', 'Closed'];
    const VALID_TYPES = ['DineIn', 'QuickSale', 'Delivery'];

    const ktLocFilter = buildLocationFilterSql('kt.location_id', req);
    const ordLocFilter = buildLocationFilterSql('location_id', req);
    const txLocFilter = buildLocationFilterSql('t.location_id', req);
    const delLocFilter = buildLocationFilterSql('d.location_id', req);

    const where = [
      'kt.business_id = ?',
      ktLocFilter.clause,
      'kt.kitchen_ticket_status <> \'Closed\'',
      `(
         (kt.order_id IS NOT NULL AND o.id IS NOT NULL AND o.order_status NOT IN ('Cancelled', 'Canceled'))
         OR
         (kt.delivery_order_id IS NOT NULL AND d.id IS NOT NULL AND d.delivery_status NOT IN ('Completed', 'Cancelled') AND COALESCE(d.is_scheduled, 0) = 0)
       )`,
    ];
    const params = [businessId, ...ktLocFilter.params];

    if (status && VALID_TICKET_STATUSES.includes(status)) {
      where.push('kt.kitchen_ticket_status = ?');
      params.push(status);
    }

    if (order_type && VALID_TYPES.includes(order_type)) {
      where.push('kt.order_type = ?');
      params.push(order_type);
    }

    const whereStr = where.length ? ' WHERE ' + where.join(' AND ') : '';

    // Base summary counts across all active KDS tickets for tabs/badges
    const [countRows] = await db.execute(
      `SELECT
         COUNT(*) AS total_count,
         SUM(CASE WHEN kt.kitchen_ticket_status = 'KitchenIn' THEN 1 ELSE 0 END) AS preparing_count,
         SUM(CASE WHEN kt.kitchen_ticket_status = 'Ready' THEN 1 ELSE 0 END) AS ready_count,
         SUM(CASE WHEN kt.delivery_order_id IS NULL AND COALESCE(NULLIF(kt.order_type, ''), o.order_type, 'QuickSale') = 'DineIn' THEN 1 ELSE 0 END) AS dine_in_count,
         SUM(CASE WHEN kt.delivery_order_id IS NOT NULL OR kt.order_type = 'Delivery' THEN 1 ELSE 0 END) AS delivery_count,
         SUM(CASE WHEN kt.delivery_order_id IS NULL AND COALESCE(NULLIF(kt.order_type, ''), o.order_type, 'QuickSale') NOT IN ('DineIn', 'Delivery') THEN 1 ELSE 0 END) AS quick_sale_count
       FROM kitchen_tickets kt
       LEFT JOIN (
         SELECT id, order_type, order_status FROM orders WHERE business_id = ? AND ${ordLocFilter.clause}
         UNION ALL
         SELECT t.id, t.order_type, t.order_status FROM transactions t
          WHERE t.business_id = ? AND ${txLocFilter.clause}
            AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)
       ) o ON o.id = kt.order_id
       LEFT JOIN delivery_orders d
         ON d.id = kt.delivery_order_id AND d.business_id = ? AND ${delLocFilter.clause}
       ${whereStr}`,
      [businessId, ...ordLocFilter.params, businessId, ...txLocFilter.params, businessId, ...delLocFilter.params, ...params]
    );
    const total = Number(countRows[0]?.total_count || 0);
    const counts = {
      total,
      preparing: Number(countRows[0]?.preparing_count || 0),
      ready: Number(countRows[0]?.ready_count || 0),
      dine_in: Number(countRows[0]?.dine_in_count || 0),
      delivery: Number(countRows[0]?.delivery_count || 0),
      quick_sale: Number(countRows[0]?.quick_sale_count || 0),
    };

    // Fetch paginated tickets joined with order grand_total for the card footer
    const hasVoidCol = await hasVoidItemsColumn();
    const voidSelect = hasVoidCol ? 'kt.void_items AS ticket_void_items,' : '';
    const queryParams = [
      businessId,
      ...ordLocFilter.params,
      businessId,
      ...txLocFilter.params,
      businessId,
      ...delLocFilter.params,
      ...params,
    ];
    const [tickets] = await db.execute(
      `SELECT
         kt.id                    AS ticket_id,
         kt.order_id,
         kt.delivery_order_id,
         COALESCE(NULLIF(kt.order_number, ''), o.order_number, d.order_number, 'ORD-0000') AS order_number,
         CASE
           WHEN kt.delivery_order_id IS NOT NULL THEN 'Delivery'
           ELSE COALESCE(NULLIF(kt.order_type, ''), o.order_type, 'QuickSale')
         END                      AS order_type,
         kt.business_id,
         kt.location_id,
         COALESCE(kt.table_id, o.table_id)                                  AS table_id,
         COALESCE(NULLIF(kt.table_name, ''), o.table_name)                  AS table_name,
         COALESCE(NULLIF(kt.customer_name, ''), c.name, dc.name)            AS customer_name,
         dc.phone                                                           AS customer_phone,
         d.delivery_address                                                 AS delivery_address,
         dp.name                                                            AS partner_name,
         kt.kitchen_ticket_status,
         kt.items                 AS ticket_items,
         d.order_items            AS delivery_order_items,
         COALESCE(NULLIF(kt.notes, ''), d.notes)                            AS notes,
         ${voidSelect}
         kt.created_at,
         kt.updated_at,
         COALESCE(o.grand_total, d.grand_total, 0)                          AS grand_total,
         COALESCE(o.subtotal, d.subtotal, 0)                                AS subtotal,
         CASE WHEN kt.delivery_order_id IS NOT NULL THEN 'Food Delivery' ELSE o.terminal_name END AS terminal_name,
         CASE WHEN kt.delivery_order_id IS NOT NULL THEN 'Food Delivery' ELSE o.order_source END AS order_source,
         COALESCE(o.order_status, d.delivery_status)                        AS pos_order_status
       FROM kitchen_tickets kt
       LEFT JOIN (
         SELECT id, order_number, order_type, table_id, table_name, customer_id,
                grand_total, subtotal, terminal_name, order_source, order_status
           FROM orders
          WHERE business_id = ? AND ${ordLocFilter.clause}
         UNION ALL
         SELECT t.id, t.order_number, t.order_type, t.table_id, t.table_name, t.customer_id,
                t.grand_total, t.subtotal, t.terminal_name, t.order_source, t.order_status
           FROM transactions t
          WHERE t.business_id = ? AND ${txLocFilter.clause}
            AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)
       ) o ON o.id = kt.order_id
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN delivery_orders d
         ON d.id = kt.delivery_order_id AND d.business_id = ? AND ${delLocFilter.clause}
       LEFT JOIN customers dc ON dc.id = d.customer_id
       LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
       ${whereStr}
       ORDER BY kt.updated_at DESC, kt.id DESC
       LIMIT ${limit} OFFSET ${offset}`,
      queryParams
    );

    // Attach items to each ticket
    for (const ticket of tickets) {
      let itemsList = [];
      if (ticket.ticket_items) {
        try {
          itemsList = typeof ticket.ticket_items === 'string'
            ? JSON.parse(ticket.ticket_items)
            : ticket.ticket_items;
        } catch (_) {
          itemsList = [];
        }
      }
      if (ticket.delivery_order_id) {
        if (!Array.isArray(itemsList) || itemsList.length === 0) {
          itemsList = normalizeDeliveryItemsForKitchen(ticket.delivery_order_items);
        } else {
          itemsList = normalizeDeliveryItemsForKitchen(itemsList);
        }
      } else {
        if ((!Array.isArray(itemsList) || itemsList.length === 0) && ticket.order_id) {
          const [orderItems] = await db.execute(
            'SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC',
            [ticket.order_id]
          );
          itemsList = orderItems;
        } else if (
          Array.isArray(itemsList) &&
          itemsList.length > 0 &&
          ticket.order_id &&
          itemsList.some((it) => it && it.id && it.notes === undefined)
        ) {
          // Backfill item notes for legacy ticket JSON snapshots created before notes were selected.
          const [noteRows] = await db.execute(
            'SELECT id, notes FROM order_items WHERE order_id = ?',
            [ticket.order_id]
          );
          const noteById = new Map(noteRows.map((r) => [Number(r.id), r.notes]));
          for (const it of itemsList) {
            if (it && it.id && it.notes === undefined && noteById.has(Number(it.id))) {
              it.notes = noteById.get(Number(it.id));
            }
          }
        }
        if (Array.isArray(itemsList) && itemsList.length > 0) {
          await attachOrderItemModifiersAndCombos(db, itemsList);
        }
      }
      ticket.items = itemsList;
      delete ticket.delivery_order_items;
      if (ticket.created_at) ticket.created_at = toIsoTimestamp(ticket.created_at);
      if (ticket.updated_at) ticket.updated_at = toIsoTimestamp(ticket.updated_at);
    }

    // ── Attach void_items (kt.void_items preferred, printed batch fallback) ──
    const orderIds = tickets.map((t) => t.order_id).filter(Boolean);
    if (orderIds.length > 0) {
      const voidByOrder = await readVoidItemsByOrderIds(orderIds, tickets);
      for (const ticket of tickets) {
        ticket.void_items = ticket.order_id ? (voidByOrder.get(ticket.order_id) || []) : [];
        delete ticket.ticket_void_items;
      }
    } else {
      for (const ticket of tickets) {
        ticket.void_items = [];
        delete ticket.ticket_void_items;
      }
    }

    return res.status(200).json({
      success: true,
      tickets,
      page,
      limit,
      total,
      has_more: offset + tickets.length < total,
      counts,
    });
  } catch (error) {
    console.error('getKitchenTickets error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ── POST /api/kitchen-tickets/:id/ready ───────────────────────

/**
 * Advances a ticket from KitchenIn → Ready.
 * Emits `kitchen_ticket_ready`.
 * Does NOT touch orders.order_status.
 */
async function markTicketReady(req, res) {
  try {
    const businessId = req.businessId || (req.user && req.user.business_id) || req.query.business_id || req.body?.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const ticketId = safeInt(req.params.id);
    if (!ticketId) {
      return res.status(400).json({ success: false, message: 'Invalid ticket id.' });
    }

    const ktLocFilter = buildLocationFilterSql('kt.location_id', req);
    const [rows] = await db.execute(
      `SELECT
         kt.id,
         kt.order_id,
         kt.delivery_order_id,
         kt.business_id,
         COALESCE(kt.location_id, o.location_id, d.location_id) AS location_id,
         kt.kitchen_ticket_status,
         COALESCE(NULLIF(kt.order_number, ''), o.order_number, d.order_number, 'ORD-0000') AS order_number,
         CASE WHEN kt.delivery_order_id IS NOT NULL THEN 'Delivery' ELSE COALESCE(NULLIF(kt.order_type, ''), o.order_type, 'QuickSale') END AS order_type,
         COALESCE(kt.table_id, o.table_id)                                  AS table_id,
         COALESCE(NULLIF(kt.table_name, ''), o.table_name)                  AS table_name,
         COALESCE(NULLIF(kt.customer_name, ''), c.name, dc.name)            AS customer_name
       FROM kitchen_tickets kt
       LEFT JOIN (
         SELECT id, location_id, order_number, order_type, table_id, table_name, customer_id
           FROM orders WHERE business_id = ?
         UNION ALL
         SELECT t.id, t.location_id, t.order_number, t.order_type, t.table_id, t.table_name, t.customer_id
           FROM transactions t WHERE t.business_id = ? AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)
       ) o ON o.id = kt.order_id
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN delivery_orders d ON d.id = kt.delivery_order_id AND d.business_id = kt.business_id
       LEFT JOIN customers dc ON dc.id = d.customer_id
       WHERE kt.id = ? AND kt.business_id = ? AND ${ktLocFilter.clause}`,
      [businessId, businessId, ticketId, businessId, ...ktLocFilter.params]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Ticket not found.' });
    }

    const ticket = rows[0];

    if (ticket.kitchen_ticket_status === 'Closed') {
      return res.status(409).json({ success: false, message: 'Ticket is already closed.' });
    }

    await db.execute(
      "UPDATE kitchen_tickets SET kitchen_ticket_status = 'Ready', updated_at = NOW() WHERE id = ? AND business_id = ?",
      [ticketId, businessId]
    );

    const [timeRows] = await db.execute(
      'SELECT created_at, updated_at FROM kitchen_tickets WHERE id = ? LIMIT 1',
      [ticketId]
    );
    const timeRow = timeRows && timeRows[0] ? timeRows[0] : null;
    const createdAtIso = toIsoTimestamp(timeRow?.created_at);
    const updatedAtIso = toIsoTimestamp(timeRow?.updated_at) || new Date().toISOString();

    const resolvedReadyLocId = ticket.location_id || req.locationId || null;
    const readyPayload = {
      ticket_id: ticketId,
      order_id: ticket.order_id ?? null,
      delivery_order_id: ticket.delivery_order_id ?? null,
      order_number: ticket.order_number,
      order_type: ticket.order_type,
      business_id: ticket.business_id,
      location_id: resolvedReadyLocId,
      table_id: ticket.table_id,
      table_name: ticket.table_name,
      customer_name: ticket.customer_name,
      kitchen_ticket_status: 'Ready',
      ...(createdAtIso ? { created_at: createdAtIso } : {}),
      updated_at: updatedAtIso,
    };
    if (resolvedReadyLocId) {
      emitToBusiness(ticket.business_id, 'kitchen_ticket_ready', readyPayload);
    } else {
      console.warn(`[KitchenTicket] Skipping kitchen_ticket_ready staff emit for ticket ${ticketId}: missing location_id.`);
    }

    // Notify patron's Smart Ordering device that food is ready.
    // Non-fatal no-op when Delivery module is off or table has no patron connected.
    if (ticket.table_id) {
      emitToTable(ticket.table_id, 'kitchen_ticket_ready', readyPayload, ticket.business_id);
    }

    return res.status(200).json({
      success: true,
      message: 'Ticket marked as ready.',
      ticket_id: ticketId,
      kitchen_ticket_status: 'Ready',
      ...(createdAtIso ? { created_at: createdAtIso } : {}),
      updated_at: updatedAtIso,
    });
  } catch (error) {
    console.error('markTicketReady error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ── POST /api/kitchen-tickets/:id/close ───────────────────────

/**
 * Closes a ticket (any status → Closed).
 * Emits `kitchen_ticket_closed`.
 * Does NOT touch orders.order_status, table status, or receipts.
 */
async function closeTicket(req, res) {
  try {
    const businessId = req.businessId || (req.user && req.user.business_id) || req.query.business_id || req.body?.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const ticketId = safeInt(req.params.id);
    if (!ticketId) {
      return res.status(400).json({ success: false, message: 'Invalid ticket id.' });
    }

    const ktLocFilter = buildLocationFilterSql('kt.location_id', req);
    const [rows] = await db.execute(
      `SELECT
         kt.id,
         kt.order_id,
         kt.delivery_order_id,
         kt.business_id,
         COALESCE(kt.location_id, o.location_id, d.location_id) AS location_id,
         kt.kitchen_ticket_status,
         COALESCE(NULLIF(kt.order_number, ''), o.order_number, d.order_number, 'ORD-0000') AS order_number,
         CASE WHEN kt.delivery_order_id IS NOT NULL THEN 'Delivery' ELSE COALESCE(NULLIF(kt.order_type, ''), o.order_type, 'QuickSale') END AS order_type,
         COALESCE(kt.table_id, o.table_id)                                  AS table_id,
         COALESCE(NULLIF(kt.table_name, ''), o.table_name)                  AS table_name,
         COALESCE(NULLIF(kt.customer_name, ''), c.name, dc.name)            AS customer_name
       FROM kitchen_tickets kt
       LEFT JOIN (
         SELECT id, location_id, order_number, order_type, table_id, table_name, customer_id
           FROM orders WHERE business_id = ?
         UNION ALL
         SELECT t.id, t.location_id, t.order_number, t.order_type, t.table_id, t.table_name, t.customer_id
           FROM transactions t WHERE t.business_id = ? AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)
       ) o ON o.id = kt.order_id
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN delivery_orders d ON d.id = kt.delivery_order_id AND d.business_id = kt.business_id
       LEFT JOIN customers dc ON dc.id = d.customer_id
       WHERE kt.id = ? AND kt.business_id = ? AND ${ktLocFilter.clause}`,
      [businessId, businessId, ticketId, businessId, ...ktLocFilter.params]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Ticket not found.' });
    }

    const ticket = rows[0];

    if (ticket.kitchen_ticket_status === 'Closed') {
      // Idempotent — already closed is fine
      return res.status(200).json({
        success: true,
        message: 'Ticket was already closed.',
        ticket_id: ticketId,
        kitchen_ticket_status: 'Closed',
      });
    }

    await db.execute(
      "UPDATE kitchen_tickets SET kitchen_ticket_status = 'Closed' WHERE id = ? AND business_id = ?",
      [ticketId, businessId]
    );

    const resolvedClosedLocId = ticket.location_id || req.locationId || null;
    const closedPayload = {
      ticket_id: ticketId,
      order_id: ticket.order_id ?? null,
      delivery_order_id: ticket.delivery_order_id ?? null,
      order_number: ticket.order_number,
      order_type: ticket.order_type,
      business_id: ticket.business_id,
      location_id: resolvedClosedLocId,
      table_id: ticket.table_id,
      table_name: ticket.table_name,
      customer_name: ticket.customer_name,
      kitchen_ticket_status: 'Closed',
    };
    if (resolvedClosedLocId) {
      emitToBusiness(ticket.business_id, 'kitchen_ticket_closed', closedPayload);
    } else {
      console.warn(`[KitchenTicket] Skipping kitchen_ticket_closed staff emit for ticket ${ticketId}: missing location_id.`);
    }

    // Notify patron's Smart Ordering device that the ticket is closed.
    if (ticket.table_id) {
      emitToTable(ticket.table_id, 'kitchen_ticket_closed', closedPayload, ticket.business_id);
    }

    return res.status(200).json({
      success: true,
      message: 'Ticket closed.',
      ticket_id: ticketId,
      kitchen_ticket_status: 'Closed',
    });
  } catch (error) {
    console.error('closeTicket error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

module.exports = {
  createTicketForOrder,
  createTicketForDeliveryOrder,
  upsertSyncedKitchenTicket,
  emitKitchenTicketsBatchSynced,
  closeTicketsForOrder,
  closeTicketsForDeliveryOrder,
  closeTicketsForOrderInBackground,
  getKitchenTickets,
  markTicketReady,
  closeTicket,
  mergeVoidItems,
  readVoidItemsByOrderIds,
};
