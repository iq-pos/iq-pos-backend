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
  return {
    item_key: vi.item_key || null,
    product_id: vi.product_id === null || vi.product_id === undefined ? null : parseInt(vi.product_id, 10),
    product_name: vi.product_name != null ? String(vi.product_name) : 'Product',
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
          (item.product_name === vi.product_name && Number(item.price) === Number(vi.price))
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

/**
 * Called from orderController after a successful INSERT / UPDATE.
 *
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
          `SELECT id, product_id, product_name, quantity, price, total,
                  product_type, base_price, modifiers_total, combo_items_json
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

    let ticketId = null;

    if (isUpdate) {
      ticketId = existing[0].id;
      if (hasVoidCol) {
        await db.execute(
          `UPDATE kitchen_tickets
              SET kitchen_ticket_status = 'KitchenIn',
                  location_id = COALESCE(?, location_id),
                  items = ?,
                  void_items = ?,
                  order_number = ?,
                  order_type = ?,
                  table_id = ?,
                  table_name = ?,
                  customer_name = ?,
                  updated_at = NOW()
            WHERE id = ?`,
          [
            resolvedLocationId,
            itemsJson,
            voidItemsJson,
            safeStr(orderNumber),
            orderType,
            tableId ? safeInt(tableId) : null,
            tableName ? safeStr(tableName) : null,
            customerName ? safeStr(customerName) : null,
            ticketId,
          ]
        );
      } else {
        await db.execute(
          `UPDATE kitchen_tickets
              SET kitchen_ticket_status = 'KitchenIn',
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
             (order_id, order_number, order_type, business_id, location_id,
              table_id, table_name, customer_name,
              kitchen_ticket_status, items, void_items)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'KitchenIn', ?, ?)`,
          [
            orderId,
            safeStr(orderNumber),
            orderType,
            safeStr(businessId),
            resolvedLocationId,
            tableId ? safeInt(tableId) : null,
            tableName ? safeStr(tableName) : null,
            customerName ? safeStr(customerName) : null,
            itemsJson,
            voidItemsJson,
          ]
        );
        ticketId = result.insertId;
      } else {
        const [result] = await db.execute(
          `INSERT INTO kitchen_tickets
             (order_id, order_number, order_type, business_id, location_id,
              table_id, table_name, customer_name,
              kitchen_ticket_status, items)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'KitchenIn', ?)`,
          [
            orderId,
            safeStr(orderNumber),
            orderType,
            safeStr(businessId),
            resolvedLocationId,
            tableId ? safeInt(tableId) : null,
            tableName ? safeStr(tableName) : null,
            customerName ? safeStr(customerName) : null,
            itemsJson,
          ]
        );
        ticketId = result.insertId;
      }
    }

    const [[ktTimes]] = await db.execute(
      'SELECT created_at, updated_at FROM kitchen_tickets WHERE id = ?',
      [ticketId]
    );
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
      kitchen_ticket_status: 'KitchenIn',
      items: fullItems || [],
      void_items: accumulatedVoidItems || [],
      grand_total: orderMeta.grand_total ?? 0,
      subtotal: orderMeta.subtotal ?? 0,
      terminal_name: orderMeta.terminal_name ?? null,
      order_source: orderMeta.order_source ?? null,
      pos_order_status: orderMeta.pos_order_status ?? 'KitchenIn',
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
      console.warn(`[KitchenTicket] Skipping kitchen_ticket_${isUpdate ? 'updated' : 'created'} staff emit for order ${orderId}: missing location_id.`);
    }
    if (tableId) {
      emitToTable(tableId, 'kitchen_ticket_updated', payload, businessId);
    }
  } catch (err) {
    console.error('createTicketForOrder failed (non-fatal):', err.message);
  }
}

/**
 * Closes any non-closed kitchen tickets when an order is cancelled/voided via
 * status update and notifies all connected KDS/ODS and Smart Ordering clients.
 */
async function closeTicketsForOrder(orderId, businessId = null, orderFallback = {}) {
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
          const ordRow = await findOrderAcrossTables(kt.order_id, null);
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
        is_voided: true,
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

    const VALID_TICKET_STATUSES = ['KitchenIn', 'Ready', 'Closed'];
    const VALID_TYPES = ['DineIn', 'QuickSale'];

    const ktLocFilter = buildLocationFilterSql('kt.location_id', req);
    const ordLocFilter = buildLocationFilterSql('location_id', req);
    const txLocFilter = buildLocationFilterSql('t.location_id', req);

    const where = [
      'kt.business_id = ?',
      ktLocFilter.clause,
      'kt.kitchen_ticket_status <> \'Closed\'',
      'o.order_status NOT IN (\'Cancelled\', \'Canceled\')',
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

    // Fetch tickets joined with order grand_total for the card footer
    const hasVoidCol = await hasVoidItemsColumn();
    const voidSelect = hasVoidCol ? 'kt.void_items AS ticket_void_items,' : '';
    const queryParams = [
      businessId,
      ...ordLocFilter.params,
      businessId,
      ...txLocFilter.params,
      ...params,
    ];
    const [tickets] = await db.execute(
      `SELECT
         kt.id                    AS ticket_id,
         kt.order_id,
         COALESCE(NULLIF(kt.order_number, ''), o.order_number, 'ORD-0000') AS order_number,
         COALESCE(NULLIF(kt.order_type, ''), o.order_type, 'QuickSale')     AS order_type,
         kt.business_id,
         kt.location_id,
         COALESCE(kt.table_id, o.table_id)                                  AS table_id,
         COALESCE(NULLIF(kt.table_name, ''), o.table_name)                  AS table_name,
         COALESCE(NULLIF(kt.customer_name, ''), c.name)                    AS customer_name,
         kt.kitchen_ticket_status,
         kt.items                 AS ticket_items,
         ${voidSelect}
         kt.created_at,
         kt.updated_at,
         o.grand_total,
         o.subtotal,
         o.terminal_name,
         o.order_source,
         o.order_status           AS pos_order_status
       FROM kitchen_tickets kt
       JOIN (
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
       ${whereStr}
       ORDER BY kt.created_at ASC`,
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
      if (!Array.isArray(itemsList) || itemsList.length === 0) {
        const [orderItems] = await db.execute(
          'SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC',
          [ticket.order_id]
        );
        itemsList = orderItems;
      }
      if (Array.isArray(itemsList) && itemsList.length > 0) {
        await attachOrderItemModifiersAndCombos(db, itemsList);
      }
      ticket.items = itemsList;
      if (ticket.created_at) ticket.created_at = toIsoTimestamp(ticket.created_at);
      if (ticket.updated_at) ticket.updated_at = toIsoTimestamp(ticket.updated_at);
    }

    // ── Attach void_items (kt.void_items preferred, printed batch fallback) ──
    const orderIds = tickets.map((t) => t.order_id).filter(Boolean);
    if (orderIds.length > 0) {
      const voidByOrder = await readVoidItemsByOrderIds(orderIds, tickets);
      for (const ticket of tickets) {
        ticket.void_items = voidByOrder.get(ticket.order_id) || [];
        delete ticket.ticket_void_items;
      }
    }

    return res.status(200).json({ success: true, tickets });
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
         kt.business_id,
         COALESCE(kt.location_id, o.location_id) AS location_id,
         kt.kitchen_ticket_status,
         COALESCE(NULLIF(kt.order_number, ''), o.order_number, 'ORD-0000') AS order_number,
         COALESCE(NULLIF(kt.order_type, ''), o.order_type, 'QuickSale')     AS order_type,
         COALESCE(kt.table_id, o.table_id)                                  AS table_id,
         COALESCE(NULLIF(kt.table_name, ''), o.table_name)                  AS table_name,
         COALESCE(NULLIF(kt.customer_name, ''), c.name)                    AS customer_name
       FROM kitchen_tickets kt
       LEFT JOIN (
         SELECT id, location_id, order_number, order_type, table_id, table_name, customer_id
           FROM orders WHERE business_id = ?
         UNION ALL
         SELECT t.id, t.location_id, t.order_number, t.order_type, t.table_id, t.table_name, t.customer_id
           FROM transactions t WHERE t.business_id = ? AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)
       ) o ON o.id = kt.order_id
       LEFT JOIN customers c ON c.id = o.customer_id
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
      "UPDATE kitchen_tickets SET kitchen_ticket_status = 'Ready' WHERE id = ? AND business_id = ?",
      [ticketId, businessId]
    );

    const resolvedReadyLocId = ticket.location_id || req.locationId || null;
    const readyPayload = {
      ticket_id: ticketId,
      order_id: ticket.order_id,
      order_number: ticket.order_number,
      order_type: ticket.order_type,
      business_id: ticket.business_id,
      location_id: resolvedReadyLocId,
      table_id: ticket.table_id,
      table_name: ticket.table_name,
      customer_name: ticket.customer_name,
      kitchen_ticket_status: 'Ready',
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
         kt.business_id,
         COALESCE(kt.location_id, o.location_id) AS location_id,
         kt.kitchen_ticket_status,
         COALESCE(NULLIF(kt.order_number, ''), o.order_number, 'ORD-0000') AS order_number,
         COALESCE(NULLIF(kt.order_type, ''), o.order_type, 'QuickSale')     AS order_type,
         COALESCE(kt.table_id, o.table_id)                                  AS table_id,
         COALESCE(NULLIF(kt.table_name, ''), o.table_name)                  AS table_name,
         COALESCE(NULLIF(kt.customer_name, ''), c.name)                    AS customer_name
       FROM kitchen_tickets kt
       LEFT JOIN (
         SELECT id, location_id, order_number, order_type, table_id, table_name, customer_id
           FROM orders WHERE business_id = ?
         UNION ALL
         SELECT t.id, t.location_id, t.order_number, t.order_type, t.table_id, t.table_name, t.customer_id
           FROM transactions t WHERE t.business_id = ? AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)
       ) o ON o.id = kt.order_id
       LEFT JOIN customers c ON c.id = o.customer_id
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
      order_id: ticket.order_id,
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
  closeTicketsForOrder,
  getKitchenTickets,
  markTicketReady,
  closeTicket,
  mergeVoidItems,
  readVoidItemsByOrderIds,
};
