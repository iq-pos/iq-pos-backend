/**
 * Socket.IO layer.
 *
 * Supports two types of authenticated clients:
 *
 * 1. Staff terminals (POS, KDS, ODS, Sub-terminals) — authenticated with the
 *    same JWT the REST API uses, placed in an isolated room named after their
 *    business (`business:${businessId}`). Shared global rooms (like `staff:all`)
 *    are strictly forbidden so businesses never receive each other's events.
 *
 * 2. Customer / table clients (Smart Ordering web app) — authenticated by
 *    table_id and validated against the owning business in the database, then
 *    placed in a business- and table-specific room (`table:${businessId}:${tableId}`).
 *    This path is only accepted when `enable_delivery_module` is enabled for
 *    that specific business. When disabled, the handshake is rejected.
 *
 * The HTTP request that created an order is what triggers the broadcast, not
 * the client's own socket. A Sub terminal cannot forge an `order.created` for
 * a business it does not belong to, because it never emits that event at all.
 */

const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const {
  ENABLE_DELIVERY_MODULE_KEY,
  parseBooleanSetting,
} = require('../utils/customerSettingsHelper');
require('dotenv').config();

let io = null;

// ── Room helpers ──────────────────────────────────────────────────────────────

/**
 * Room name for a business's staff terminals.
 * Normalised here rather than at call sites so joins and emits always agree.
 */
function normalizeId(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Room name for a business's staff terminals.
 * Normalised here rather than at call sites so joins and emits always agree.
 */
function businessRoom(businessId) {
  const clean = normalizeId(businessId);
  return clean ? `business:${clean}` : '';
}

/**
 * Room name for a specific business location's staff terminals.
 */
function locationRoom(businessId, locationId) {
  const cleanBiz = normalizeId(businessId);
  const cleanLoc = normalizeId(locationId);
  return cleanBiz && cleanLoc ? `location:${cleanBiz}:${cleanLoc}` : '';
}

/**
 * Room name for a single table's customer-facing clients (Smart Ordering).
 * Scoped by businessId AND tableId so patrons or businesses never cross paths.
 */
function tableRoom(tableId, businessId = null) {
  const cleanTable = normalizeId(tableId) || '';
  const cleanBiz = normalizeId(businessId);
  if (cleanBiz) {
    return `table:${cleanBiz}:${cleanTable}`;
  }
  return `table:${cleanTable}`;
}

// ── Token extraction ──────────────────────────────────────────────────────────

/**
 * Pull the JWT out of a staff handshake.
 * `auth.token` is the primary path; query param and Authorization header are
 * accepted for older Dart client transports.
 */
function readToken(socket) {
  const auth = socket.handshake.auth || {};
  if (auth.token) return String(auth.token);

  const query = socket.handshake.query || {};
  if (query.token) return String(query.token);

  const header = socket.handshake.headers.authorization || '';
  const [scheme, value] = header.split(' ');
  if (scheme === 'Bearer' && value) return value;

  return null;
}

// ── Delivery module check ─────────────────────────────────────────────────────

/**
 * Returns true when the Smart Ordering / Delivery module is enabled for the
 * given business in the settings table. Never falls back to another tenant's
 * setting row.
 */
async function isDeliveryModuleEnabled(businessId = null, locationId = null) {
  try {
    const biz = normalizeId(businessId);
    if (!biz) return false;
    const locNum = Number(locationId);
    if (Number.isFinite(locNum) && locNum > 0) {
      const [locRows] = await db.execute(
        'SELECT setting_value FROM settings WHERE business_id = ? AND location_id = ? AND setting_key = ? LIMIT 1',
        [biz, locNum, ENABLE_DELIVERY_MODULE_KEY]
      );
      if (locRows.length > 0) {
        return parseBooleanSetting(locRows[0].setting_value, false);
      }
    }
    const [bizRows] = await db.execute(
      'SELECT setting_value FROM settings WHERE business_id = ? AND setting_key = ? LIMIT 1',
      [biz, ENABLE_DELIVERY_MODULE_KEY]
    );
    if (bizRows.length === 0) return false;
    return parseBooleanSetting(bizRows[0].setting_value, false);
  } catch {
    return false;
  }
}

/**
 * Resolve default or staff-authorized location ID for a socket handshake.
 */
async function resolveSocketLocationId(businessId, user = null, explicitLocId = null) {
  const cleanBiz = normalizeId(businessId);
  if (!cleanBiz) return null;

  const isStaff = Boolean(user && String(user.role || '').trim() === 'Staff');
  let allowedIds = null;

  if (isStaff && user?.id != null) {
    const [ulRows] = await db.execute(
      `SELECT ul.location_id
         FROM user_locations ul
         INNER JOIN locations l ON l.id = ul.location_id
        WHERE ul.user_id = ? AND l.business_id = ? AND l.status = 'Active'
        ORDER BY l.is_default DESC, l.id ASC`,
      [user.id, cleanBiz]
    );
    allowedIds = ulRows.map((r) => Number(r.location_id));
    if (allowedIds.length === 0) {
      return { valid: false, reason: 'No active locations assigned to this staff account.' };
    }
  }

  const parsedExplicit = parseInt(explicitLocId, 10);
  if (Number.isFinite(parsedExplicit) && parsedExplicit > 0) {
    const [locRows] = await db.execute(
      'SELECT id FROM locations WHERE id = ? AND business_id = ? LIMIT 1',
      [parsedExplicit, cleanBiz]
    );
    if (!locRows || locRows.length === 0) {
      return { valid: false, reason: 'Location does not belong to the authenticated business.' };
    }
    if (allowedIds && !allowedIds.includes(parsedExplicit)) {
      return { valid: false, reason: 'User is not authorized for the requested location.' };
    }
    return { valid: true, locationId: parsedExplicit, allowedIds };
  }

  if (allowedIds && allowedIds.length > 0) {
    return { valid: true, locationId: allowedIds[0], allowedIds };
  }

  const [defRows] = await db.execute(
    `SELECT id FROM locations WHERE business_id = ?
      ORDER BY is_default DESC, CASE WHEN status = 'Active' THEN 0 ELSE 1 END, id ASC LIMIT 1`,
    [cleanBiz]
  );
  let defId = defRows[0]?.id ? Number(defRows[0].id) : null;
  if (!defId) {
    const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
    const createdDef = await getDefaultLocationForBusiness(cleanBiz, db);
    defId = createdDef?.id ? Number(createdDef.id) : null;
  }
  return {
    valid: true,
    locationId: defId,
    allowedIds,
  };
}

/**
 * Validates that a business exists in the businesses (or fallback users) table
 * and is currently active.
 */
async function validateActiveBusiness(businessId) {
  const cleanBiz = normalizeId(businessId);
  if (!cleanBiz) {
    return { valid: false, reason: 'business_id is required.' };
  }

  let [rows] = await db.execute(
    'SELECT business_id, status FROM businesses WHERE business_id = ? LIMIT 1',
    [cleanBiz]
  );

  if (!rows || rows.length === 0) {
    [rows] = await db.execute(
      `SELECT business_id, 'Active' AS status
       FROM users
       WHERE business_id = ?
       ORDER BY (CASE WHEN role = 'Admin' THEN 0 ELSE 1 END), id ASC
       LIMIT 1`,
      [cleanBiz]
    );
  }

  if (!rows || rows.length === 0) {
    return { valid: false, reason: `Business '${cleanBiz}' not found.` };
  }

  const row = rows[0];
  if (row.status && String(row.status).trim().toLowerCase() === 'inactive') {
    return { valid: false, reason: `Business '${cleanBiz}' is inactive.` };
  }

  return { valid: true, businessId: normalizeId(row.business_id) || cleanBiz };
}

/**
 * Validates terminal ownership if terminalId is registered in the database.
 */
async function validateTerminalBusiness(terminalId, expectedBusinessId) {
  const cleanTerminalId = normalizeId(terminalId);
  if (!cleanTerminalId) return { valid: true, locationId: null };

  const [termRows] = await db.execute(
    'SELECT id, business_id, location_id FROM terminals WHERE id = ? LIMIT 1',
    [cleanTerminalId]
  );

  if (termRows && termRows.length > 0) {
    const termBiz = normalizeId(termRows[0].business_id);
    if (termBiz !== expectedBusinessId) {
      return {
        valid: false,
        reason: 'Terminal does not belong to the authenticated business.',
      };
    }
    return {
      valid: true,
      locationId:
        termRows[0].location_id != null && Number(termRows[0].location_id) > 0
          ? Number(termRows[0].location_id)
          : null,
    };
  }

  return { valid: true, locationId: null };
}

// ── Server initialisation ─────────────────────────────────────────────────────

function init(httpServer) {
  io = new Server(httpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
    // Accept both Engine.IO v3 (Socket.IO ≤ 3.x) and v4 clients.
    // Without this flag a Flutter socket_io_client built against EIO3
    // is rejected at handshake with a protocol mismatch.
    allowEIO3: true,
    // Allow the HTTP long-polling fallback so ngrok / reverse proxies that
    // strip the Upgrade header do not leave the client connectionless.
    transports: ['websocket', 'polling'],
    // Tablets on restaurant wifi drop off constantly; a longer window lets a
    // brief dead spot resume the same session instead of forcing a full
    // reconnect-and-rejoin cycle.
    pingTimeout: 25000,
    pingInterval: 20000,
  });

  // ── Authentication middleware ─────────────────────────────────────────────
  io.use(async (socket, next) => {
    const auth = socket.handshake.auth || {};

    // ── Path A: Customer / table client (Smart Ordering) ──────────────────
    if (auth.client_type === 'table') {
      const cleanTableId = normalizeId(auth.table_id);
      if (!cleanTableId) {
        return next(new Error('table_id is required for table connections.'));
      }

      const claimedBiz = normalizeId(
        auth.business_id ||
          socket.handshake.query?.business_id ||
          socket.handshake.headers?.['x-business-id']
      );

      try {
        // Resolve the authoritative business directly from the tables table
        // so a patron cannot join another tenant's table room.
        const [tableRows] = await db.execute(
          'SELECT id, business_id, location_id FROM tables WHERE id = ? LIMIT 1',
          [cleanTableId]
        );
        if (!tableRows || tableRows.length === 0) {
          return next(new Error('Table not found.'));
        }

        const resolvedBiz = normalizeId(tableRows[0].business_id);
        const resolvedLocId = tableRows[0].location_id != null ? Number(tableRows[0].location_id) : null;
        if (!resolvedBiz) {
          return next(new Error('Table is not bound to a valid business.'));
        }

        if (claimedBiz && claimedBiz !== resolvedBiz) {
          return next(
            new Error('Table does not belong to the requested business.')
          );
        }

        const claimedLocRaw =
          auth.location_id ??
          auth.locationId ??
          socket.handshake.query?.location_id ??
          socket.handshake.query?.locationId ??
          socket.handshake.headers?.['x-location-id'];
        if (
          claimedLocRaw !== undefined &&
          claimedLocRaw !== null &&
          String(claimedLocRaw).trim() !== ''
        ) {
          const parsedClaimedLoc = parseInt(claimedLocRaw, 10);
          if (
            !Number.isFinite(parsedClaimedLoc) ||
            parsedClaimedLoc <= 0 ||
            (resolvedLocId && parsedClaimedLoc !== resolvedLocId)
          ) {
            return next(
              new Error('Table does not belong to the requested location.')
            );
          }
        }

        const bizCheck = await validateActiveBusiness(resolvedBiz);
        if (!bizCheck.valid) {
          return next(new Error(bizCheck.reason));
        }

        // Gate on the Delivery Module setting for this specific business/location.
        const enabled = await isDeliveryModuleEnabled(bizCheck.businessId, resolvedLocId);
        if (!enabled) {
          return next(new Error('Smart Ordering & Delivery module is disabled.'));
        }

        socket.data.clientType = 'table';
        socket.data.tableId = String(tableRows[0].id);
        socket.data.businessId = bizCheck.businessId;
        socket.data.locationId = resolvedLocId;
        return next();
      } catch (err) {
        return next(new Error('Failed to validate table connection.'));
      }
    }

    // ── Path B: Staff terminal (POS / KDS / ODS / Sub) ────────────────────
    // Always active — no module check required.
    const token = readToken(socket);
    if (!token) return next(new Error('Authentication required.'));

    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      const tokenBizId = normalizeId(payload?.business_id);
      if (!tokenBizId) {
        return next(new Error('Token does not contain a valid business_id.'));
      }

      // Reject explicit business_id overrides in handshake/query/headers/terminal.
      const claimedBiz = normalizeId(
        auth.business_id ||
          socket.handshake.query?.business_id ||
          socket.handshake.headers?.['x-business-id'] ||
          auth.terminal?.business_id
      );
      if (claimedBiz && claimedBiz !== tokenBizId) {
        return next(
          new Error('Requested business_id does not match authenticated user.')
        );
      }

      const bizCheck = await validateActiveBusiness(tokenBizId);
      if (!bizCheck.valid) {
        return next(new Error(bizCheck.reason));
      }

      // If the user record exists in DB, verify active status and business ownership.
      if (payload.id !== undefined && payload.id !== null) {
        const [userRows] = await db.execute(
          'SELECT id, business_id, role FROM users WHERE id = ? LIMIT 1',
          [payload.id]
        );
        if (userRows && userRows.length > 0) {
          const dbUserBiz = normalizeId(userRows[0].business_id);
          if (dbUserBiz !== bizCheck.businessId) {
            return next(
              new Error('User does not belong to the token business_id.')
            );
          }
          if (userRows[0].role === 'Staff') {
            const [ulRows] = await db.execute(
              'SELECT status FROM user_locations WHERE user_id = ?',
              [payload.id]
            );
            if (
              ulRows.length > 0 &&
              ulRows.every((r) => String(r.status || 'Active').trim().toLowerCase() === 'inactive')
            ) {
              return next(new Error('User account is inactive.'));
            }
          }
        }
      }

      const handshakeTerminal = auth.terminal || {};
      const terminalCheck = await validateTerminalBusiness(
        handshakeTerminal.id,
        bizCheck.businessId
      );
      if (!terminalCheck.valid) {
        return next(new Error(terminalCheck.reason));
      }

      const claimedLocId =
        terminalCheck.locationId ??
        handshakeTerminal.location_id ??
        auth.location_id ??
        socket.handshake.query?.location_id ??
        socket.handshake.headers?.['x-location-id'] ??
        null;
      const locCheck = await resolveSocketLocationId(
        bizCheck.businessId,
        { id: payload.id, role: payload.role },
        claimedLocId
      );
      if (!locCheck.valid) {
        return next(new Error(locCheck.reason));
      }

      socket.data.clientType = 'staff';
      socket.data.businessId = bizCheck.businessId;
      socket.data.locationId = locCheck.locationId;
      socket.data.allowedLocationIds = locCheck.allowedIds;
      socket.data.user = {
        id: payload.id,
        business_id: bizCheck.businessId,
        username: payload.username,
        role: payload.role,
      };
      return next();
    } catch {
      return next(new Error('Invalid or expired session token.'));
    }
  });

  // ── Connection handler ────────────────────────────────────────────────────
  io.on('connection', (socket) => {
    if (socket.data.clientType === 'table') {
      // Customer / Smart Ordering client — join an isolated business+table room.
      const tid = socket.data.tableId;
      const bizId = socket.data.businessId;
      socket.join(tableRoom(tid, bizId));

      console.log(
        `📱 Smart Ordering connected on table ${tid} (business ${bizId})`
      );

      socket.emit('connection.ready', {
        table_id: tid,
        business_id: bizId,
        location_id: socket.data.locationId ?? null,
      });

      socket.on('disconnect', (reason) => {
        console.log(
          `📱 Smart Ordering table ${tid} (business ${bizId}) disconnected (${reason})`
        );
      });

      return;
    }

    // Staff terminal connection — isolated to its own business and location room.
    const user = socket.data.user;
    const bizId = user.business_id;
    const initLocId = socket.data.locationId;
    socket.join(businessRoom(bizId));
    if (initLocId) {
      socket.join(locationRoom(bizId, initLocId));
    }

    // The terminal identity is informational for display; authorization binds
    // only to user.business_id and DB-verified terminal ownership.
    const handshakeTerminal = socket.handshake.auth?.terminal || {};
    socket.data.terminal = {
      id: handshakeTerminal.id ?? null,
      name: handshakeTerminal.name ?? null,
      type: handshakeTerminal.type ?? null,
      business_id: bizId,
      location_id: initLocId ?? null,
    };

    console.log(
      `🔌 ${user.username} connected` +
        (socket.data.terminal.name ? ` on ${socket.data.terminal.name}` : '') +
        ` (business ${bizId}` +
        (initLocId ? `, location ${initLocId}` : '') +
        `)`
    );

    socket.emit('connection.ready', {
      user: { id: user.id, username: user.username, role: user.role },
      business_id: bizId,
      location_id: initLocId ?? null,
      terminal: socket.data.terminal,
    });

    // Lets a terminal update its identity after selection while validating it
    // does not cross into another business or unauthorized location.
    socket.on('terminal.register', async (payload = {}) => {
      try {
        const claimedBiz = normalizeId(payload?.business_id);
        if (claimedBiz && claimedBiz !== bizId) {
          socket.emit('terminal.error', {
            error: 'Cross-business terminal registration rejected.',
          });
          return;
        }

        const terminalCheck = await validateTerminalBusiness(payload?.id, bizId);
        if (!terminalCheck.valid) {
          socket.emit('terminal.error', { error: terminalCheck.reason });
          return;
        }

        const targetLocInput = terminalCheck.locationId ?? payload?.location_id ?? socket.data.locationId;
        const locCheck = await resolveSocketLocationId(bizId, user, targetLocInput);
        if (!locCheck.valid) {
          socket.emit('terminal.error', { error: locCheck.reason });
          return;
        }

        if (socket.data.locationId && Number(socket.data.locationId) !== Number(locCheck.locationId)) {
          socket.leave(locationRoom(bizId, socket.data.locationId));
        }
        socket.data.locationId = locCheck.locationId;
        if (locCheck.locationId) {
          socket.join(locationRoom(bizId, locCheck.locationId));
        }

        socket.data.terminal = {
          id: payload.id ?? null,
          name: payload.name ?? null,
          type: payload.type ?? null,
          business_id: bizId,
          location_id: locCheck.locationId ?? null,
        };
        socket.emit('terminal.registered', socket.data.terminal);
      } catch {
        socket.emit('terminal.error', {
          error: 'Failed to validate terminal registration.',
        });
      }
    });

    socket.on('disconnect', (reason) => {
      console.log(`🔌 ${user.username} (business ${bizId}) disconnected (${reason})`);
    });
  });

  console.log('🔊 Socket.IO ready');
  return io;
}

// ── Broadcast helpers ─────────────────────────────────────────────────────────

/**
 * Normalizes an object payload to always carry the target business_id and
 * verifies there is no cross-tenant mismatch before emitting.
 */
function prepareScopedPayload(payload, targetBizId, event) {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const payloadBiz = normalizeId(payload.business_id ?? payload.businessId);
    if (payloadBiz && payloadBiz !== targetBizId) {
      console.error(
        `⛔ [Socket] Refusing cross-tenant emit '${event}': target='${targetBizId}' != payload='${payloadBiz}'`
      );
      return { ok: false, payload: null };
    }
    if (!payloadBiz) {
      return { ok: true, payload: { ...payload, business_id: targetBizId } };
    }
    return {
      ok: true,
      payload: payload.business_id ? payload : { ...payload, business_id: targetBizId },
    };
  }
  return { ok: true, payload };
}

/**
 * Explicitly allowlisted business-wide events that intentionally target every
 * authorized terminal across all locations of a business (`business:<businessId>`).
 * Location-specific operational and catalog events must NEVER be placed here.
 */
const BUSINESS_WIDE_EVENTS = new Set([
  'business.updated',
  'business_modules.updated',
  'license.updated',
  'settings.updated',
  'user.updated',
  'location.created',
  'location.updated',
  'location.deleted',
]);

function isBusinessWideEvent(event) {
  return BUSINESS_WIDE_EVENTS.has(String(event || '').trim());
}

function parseValidLocationId(value) {
  if (value === undefined || value === null || value === '') return null;
  const str = String(value).trim();
  if (!/^\d+$/.test(str)) return null;
  const n = Number(str);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function extractValidLocationIds(rawList) {
  if (!Array.isArray(rawList)) return { supplied: false, rawCount: 0, ids: [] };
  const ids = rawList
    .map(parseValidLocationId)
    .filter((n) => n !== null);
  return {
    supplied: true,
    rawCount: rawList.length,
    ids: [...new Set(ids)],
  };
}

/**
 * Emit a genuinely business-wide event to all authenticated terminals of a
 * business (`business:<businessId>`). Refuses location-scoped event names.
 */
function emitToBusinessWide(businessId, event, payload) {
  if (!io) return false;
  const biz = normalizeId(businessId);
  if (!biz) {
    console.warn(`⛔ [Socket] Refusing business-wide emit '${event}' without valid business_id.`);
    return false;
  }
  if (!isBusinessWideEvent(event)) {
    console.warn(
      `⛔ [Socket] Refusing emitToBusinessWide for non-business-wide event '${event}'.`
    );
    return false;
  }

  const scoped = prepareScopedPayload(payload, biz, event);
  if (!scoped.ok) return false;

  const finalPayload =
    scoped.payload && typeof scoped.payload === 'object' && !Array.isArray(scoped.payload)
      ? { ...scoped.payload, event_scope: 'business' }
      : scoped.payload;

  io.to(businessRoom(biz)).emit(event, finalPayload);
  return true;
}

function emitToLocation(businessId, locationId, event, payload) {
  if (!io) return false;
  const biz = normalizeId(businessId);
  const loc = parseValidLocationId(locationId);
  if (!biz || !loc) {
    console.warn(
      `⛔ [Socket] Refusing emitToLocation('${event}') without valid business_id ('${businessId}') and location_id ('${locationId}').`
    );
    return false;
  }

  const scoped = prepareScopedPayload(payload, biz, event);
  if (!scoped.ok) return false;

  const p = scoped.payload;
  if (p && typeof p === 'object' && !Array.isArray(p)) {
    const rawPayloadLoc = p.location_id ?? p.locationId;
    if (rawPayloadLoc !== undefined && rawPayloadLoc !== null && String(rawPayloadLoc).trim() !== '') {
      const parsedPayloadLoc = parseValidLocationId(rawPayloadLoc);
      if (!parsedPayloadLoc || parsedPayloadLoc !== loc) {
        console.error(
          `⛔ [Socket] Refusing location mismatch on '${event}': target=${loc} payload=${rawPayloadLoc}`
        );
        return false;
      }
    }
  }

  const finalPayload =
    p && typeof p === 'object' && !Array.isArray(p) && !p.location_id
      ? { ...p, location_id: loc }
      : p;

  io.to(locationRoom(biz, loc)).emit(event, finalPayload);
  return true;
}

/**
 * Route an event for a single business:
 * - Explicitly allowlisted business-wide events route to `business:<businessId>`.
 * - Location-specific events route strictly to `location:<businessId>:<locationId>`
 *   based on `payload.location_ids` or `payload.location_id`.
 * - Missing/invalid location info NEVER falls back to `business:<businessId>`.
 */
function emitToBusiness(businessId, event, payload) {
  if (!io) return false;
  const biz = normalizeId(businessId);
  if (!biz) {
    console.warn(`⛔ [Socket] Refusing to emit '${event}' without valid business_id.`);
    return false;
  }

  const scoped = prepareScopedPayload(payload, biz, event);
  if (!scoped.ok) return false;

  if (isBusinessWideEvent(event)) {
    return emitToBusinessWide(biz, event, scoped.payload);
  }

  const p = scoped.payload;
  if (p && typeof p === 'object' && !Array.isArray(p)) {
    const rawList = p.location_ids !== undefined ? p.location_ids : p.locationIds;
    const extracted = extractValidLocationIds(rawList);
    if (extracted.supplied && extracted.rawCount > 0 && extracted.ids.length === 0) {
      console.warn(
        `⛔ [Socket] Refusing location-scoped emit '${event}' for business '${biz}': all location_ids are invalid.`
      );
      return false;
    }

    if (extracted.ids.length > 0) {
      let target = io;
      for (const lid of extracted.ids) {
        target = target.to(locationRoom(biz, lid));
      }
      target.emit(event, p);
      return true;
    }

    const singleLoc = parseValidLocationId(p.location_id ?? p.locationId);
    if (singleLoc) {
      io.to(locationRoom(biz, singleLoc)).emit(event, p);
      return true;
    }
  }

  console.warn(
    `⛔ [Socket] Refusing location-scoped emit '${event}' for business '${biz}': missing or invalid location_id/location_ids.`
  );
  return false;
}

/**
 * Broadcast to the Smart Ordering clients connected on a specific table
 * belonging to a specific business (`table:${businessId}:${tableId}`).
 * Refuses to emit if businessId cannot be resolved.
 */
function emitToTable(tableId, event, payload, businessId = null) {
  if (!io) return false;
  const cleanTableId = normalizeId(tableId);
  if (!cleanTableId) return false;

  const explicitBiz = normalizeId(businessId);
  const payloadBiz =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? normalizeId(payload.business_id ?? payload.businessId)
      : null;

  if (explicitBiz && payloadBiz && explicitBiz !== payloadBiz) {
    console.error(
      `⛔ [Socket] Refusing cross-tenant table emit '${event}': explicit='${explicitBiz}' != payload='${payloadBiz}'`
    );
    return false;
  }

  const resolvedBiz = explicitBiz || payloadBiz;
  if (!resolvedBiz) {
    console.warn(
      `⛔ [Socket] Refusing to emit table event '${event}' for table ${cleanTableId} without valid business_id.`
    );
    return false;
  }

  const scoped = prepareScopedPayload(payload, resolvedBiz, event);
  if (!scoped.ok) return false;

  io.to(tableRoom(cleanTableId, resolvedBiz)).emit(event, scoped.payload);
  return true;
}

/** Connected staff terminals for a business (optionally scoped to a location). */
function connectedTerminals(businessId, locationId = null) {
  const biz = normalizeId(businessId);
  if (!io || !biz) return [];

  const targetRoom =
    locationId !== null && locationId !== undefined && Number.isFinite(Number(locationId)) && Number(locationId) > 0
      ? locationRoom(biz, Number(locationId))
      : businessRoom(biz);
  const room = io.sockets.adapter.rooms.get(targetRoom);
  if (!room) return [];

  return [...room]
    .map((socketId) => {
      const socket = io.sockets.sockets.get(socketId);
      if (!socket) return null;
      if (socket.data.clientType === 'table') return null; // exclude patron devices
      return {
        socket_id: socketId,
        user: socket.data.user ? socket.data.user.username : null,
        location_id: socket.data.locationId ?? null,
        terminal: socket.data.terminal,
      };
    })
    .filter(Boolean);
}

/** Disconnects active customer table sockets while preserving staff (POS/KDS/ODS) connections. */
function disconnectTableSockets(businessId = null, locationId = null) {
  if (!io) return 0;
  const biz = normalizeId(businessId);
  const targetLoc =
    locationId !== null && locationId !== undefined && Number.isFinite(Number(locationId)) && Number(locationId) > 0
      ? Number(locationId)
      : null;
  let disconnected = 0;
  for (const socket of io.sockets.sockets.values()) {
    if (socket.data?.clientType !== 'table') continue;
    const sockBiz = normalizeId(socket.data?.businessId);
    if (biz && sockBiz !== biz) {
      continue;
    }
    if (targetLoc && Number(socket.data?.locationId) !== targetLoc) {
      continue;
    }
    socket.disconnect(true);
    disconnected++;
  }
  return disconnected;
}

module.exports = {
  init,
  emitToBusiness,
  emitToBusinessWide,
  emitToLocation,
  emitToTable,
  connectedTerminals,
  disconnectTableSockets,
  businessRoom,
  locationRoom,
  tableRoom,
  BUSINESS_WIDE_EVENTS,
  isBusinessWideEvent,
};

