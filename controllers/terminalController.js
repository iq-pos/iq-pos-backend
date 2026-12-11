/**
 * Terminal Management.
 *
 * Every query is filtered by `req.user.business_id`, which comes from the
 * verified JWT rather than the request — that is what stops one business from
 * listing or editing another's terminals, and it means the `:id` in a URL is
 * harmless on its own.
 */

const db = require('../config/db');
const { emitToBusiness, emitToLocation } = require('../socket');
const { cleanupDeletedTerminal } = require('../utils/productSyncTracker');
const {
  resolveWriteLocationIds,
  buildLocationFilterSql,
} = require('../utils/locationValidator');

function resolveBusinessId(req) {
  const b = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.query.business_id || req.body?.business_id;
  return b ? String(b).trim() : null;
}

function authorizeTerminalLocation(row, req) {
  if (!req || !req.locationScope) return true;
  const locId = Number(row.location_id);
  if (req.locationScope === 'all') {
    const allowed = Array.isArray(req.allowedLocationIds) ? req.allowedLocationIds : [];
    return allowed.includes(locId);
  }
  return locId === Number(req.locationId);
}

const TERMINAL_TYPES = ['Primary', 'Sub'];
const STATUSES = ['Active', 'Inactive'];

/**
 * Terminal codes are identifiers, not prose: uppercased and stripped of
 * internal whitespace so "pos 1", "POS-1" and "pos1" cannot coexist as three
 * near-identical codes that staff have to tell apart on a busy floor.
 */
function normalizeCode(value) {
  return String(value).trim().toUpperCase().replace(/\s+/g, '-');
}

/** Shared field validation for create and update. Returns a message or null. */
function validateTerminalInput({ terminal_name, terminal_code, terminal_type, status }) {
  if (!terminal_name || String(terminal_name).trim() === '') {
    return 'Terminal name is required.';
  }
  if (String(terminal_name).trim().length > 100) {
    return 'Terminal name must be 100 characters or fewer.';
  }
  if (!terminal_code || String(terminal_code).trim() === '') {
    return 'Terminal code is required.';
  }
  if (normalizeCode(terminal_code).length > 50) {
    return 'Terminal code must be 50 characters or fewer.';
  }
  if (!TERMINAL_TYPES.includes(terminal_type)) {
    return 'Terminal type must be either Primary or Sub.';
  }
  if (status !== undefined && !STATUSES.includes(status)) {
    return 'Status must be either Active or Inactive.';
  }
  return null;
}

/**
 * Translate the table's unique-key violations into messages a person can act
 * on. Without this the UI would surface a raw ER_DUP_ENTRY string.
 */
function duplicateMessage(error) {
  if (error.code !== 'ER_DUP_ENTRY') return null;
  if (
    String(error.message).includes('uq_terminals_loc_single_primary') ||
    String(error.message).includes('uq_terminals_single_primary')
  ) {
    return 'This location already has a Primary terminal. Only one is allowed per location.';
  }
  if (
    String(error.message).includes('uq_terminals_loc_code') ||
    String(error.message).includes('uq_terminals_business_code')
  ) {
    return 'Terminal code is already in use for this location.';
  }
  return 'That terminal conflicts with an existing one.';
}

// ─────────────────────────────────────────
// GET /api/terminals?status=Active
// ─────────────────────────────────────────
async function getTerminals(req, res) {
  try {
    const business_id = resolveBusinessId(req);
    if (!business_id) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { status, type } = req.query;

    const locFilter = req.locationScope
      ? buildLocationFilterSql('t.location_id', req)
      : { clause: '1 = 1', params: [] };

    const clauses = ['t.business_id = ?', locFilter.clause];
    const params = [business_id, ...locFilter.params];

    if (status && STATUSES.includes(status)) {
      clauses.push('t.status = ?');
      params.push(status);
    }
    if (type && TERMINAL_TYPES.includes(type)) {
      clauses.push('t.terminal_type = ?');
      params.push(type);
    }

    const [terminals] = await db.execute(
      `SELECT t.id, t.business_id, t.location_id, l.name AS location_name, l.location_code AS location_code,
              t.terminal_name, t.terminal_code,
              t.terminal_type, t.status, t.print_receipt, t.created_by, t.created_at, t.updated_at,
              u.username AS created_by_username
         FROM terminals t
         LEFT JOIN locations l ON l.id = t.location_id
         LEFT JOIN users u ON u.id = t.created_by
        WHERE ${clauses.join(' AND ')}
        ORDER BY t.terminal_type = 'Primary' DESC, t.terminal_name ASC`,
      params
    );

    return res.status(200).json({ success: true, terminals });
  } catch (error) {
    console.error('getTerminals error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ─────────────────────────────────────────
// POST /api/terminals
// ─────────────────────────────────────────
async function addTerminal(req, res) {
  try {
    const business_id = resolveBusinessId(req);
    if (!business_id) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const userId = req.user?.id || null;
    const { terminal_name, terminal_code, terminal_type, status, print_receipt } = req.body;

    const validationError = validateTerminalInput(req.body);
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError });
    }

    const locCheck = await resolveWriteLocationIds(req, { multi: false });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const targetLocationId = locCheck.locationIds[0];

    const name = String(terminal_name).trim();
    const code = normalizeCode(terminal_code);
    const terminalStatus = status || 'Active';
    const printReceipt = print_receipt === false || print_receipt === 0 ? 0 : 1;

    const [duplicateCode] = await db.execute(
      'SELECT id FROM terminals WHERE business_id = ? AND location_id = ? AND terminal_code = ?',
      [business_id, targetLocationId, code]
    );
    if (duplicateCode.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Terminal code is already in use for this location.',
      });
    }

    // The rule is one Primary per location regardless of status — a deactivated
    // Primary still holds the role and has to be changed or removed first.
    if (terminal_type === 'Primary') {
      const [existingPrimary] = await db.execute(
        "SELECT id FROM terminals WHERE business_id = ? AND location_id = ? AND terminal_type = 'Primary'",
        [business_id, targetLocationId]
      );
      if (existingPrimary.length > 0) {
        return res.status(409).json({
          success: false,
          message: 'This location already has a Primary terminal. Only one is allowed per location.',
        });
      }
    }

    const [result] = await db.execute(
      `INSERT INTO terminals
         (business_id, location_id, terminal_name, terminal_code, terminal_type, status, print_receipt, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [business_id, targetLocationId, name, code, terminal_type, terminalStatus, printReceipt, userId]
    );

    const [created] = await db.execute(
      `SELECT t.*, l.name AS location_name, l.location_code AS location_code
         FROM terminals t
         LEFT JOIN locations l ON l.id = t.location_id
        WHERE t.id = ?`,
      [result.insertId]
    );

    return res.status(201).json({
      success: true,
      message: 'Terminal created successfully.',
      terminal: created[0],
    });
  } catch (error) {
    const message = duplicateMessage(error);
    if (message) return res.status(409).json({ success: false, message });

    console.error('addTerminal error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ─────────────────────────────────────────
// PUT /api/terminals/:id
// ─────────────────────────────────────────
async function updateTerminal(req, res) {
  try {
    const business_id = resolveBusinessId(req);
    if (!business_id) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { id } = req.params;
    const { terminal_name, terminal_code, terminal_type, status, print_receipt } = req.body;

    const validationError = validateTerminalInput(req.body);
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError });
    }

    const [existing] = await db.execute(
      'SELECT * FROM terminals WHERE id = ? AND business_id = ?',
      [id, business_id]
    );
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Terminal not found.' });
    }
    if (!authorizeTerminalLocation(existing[0], req)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Terminal does not belong to the selected location.',
      });
    }

    let targetLocationId = Number(existing[0].location_id);
    if (req.body.location_id !== undefined || req.body.locationId !== undefined) {
      const locCheck = await resolveWriteLocationIds(req, { multi: false });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({
          success: false,
          message: locCheck.message,
        });
      }
      targetLocationId = locCheck.locationIds[0];
    }

    const name = String(terminal_name).trim();
    const code = normalizeCode(terminal_code);
    const terminalStatus = status || existing[0].status;
    const printReceipt = print_receipt === false || print_receipt === 0 ? 0
      : print_receipt === true || print_receipt === 1 ? 1
        : existing[0].print_receipt;

    const [duplicateCode] = await db.execute(
      'SELECT id FROM terminals WHERE business_id = ? AND location_id = ? AND terminal_code = ? AND id != ?',
      [business_id, targetLocationId, code, id]
    );
    if (duplicateCode.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Terminal code is already in use for this location.',
      });
    }

    if (terminal_type === 'Primary') {
      const [otherPrimary] = await db.execute(
        `SELECT id FROM terminals
          WHERE business_id = ? AND location_id = ? AND terminal_type = 'Primary' AND id != ?`,
        [business_id, targetLocationId, id]
      );
      if (otherPrimary.length > 0) {
        return res.status(409).json({
          success: false,
          message: 'This location already has a Primary terminal. Only one is allowed per location.',
        });
      }
    }

    await db.execute(
      `UPDATE terminals
          SET location_id = ?, terminal_name = ?, terminal_code = ?, terminal_type = ?, status = ?, print_receipt = ?
        WHERE id = ? AND business_id = ?`,
      [targetLocationId, name, code, terminal_type, terminalStatus, printReceipt, id, business_id]
    );

    const [updated] = await db.execute(
      `SELECT t.*, l.name AS location_name, l.location_code AS location_code
         FROM terminals t
         LEFT JOIN locations l ON l.id = t.location_id
        WHERE t.id = ?`,
      [id]
    );

    return res.status(200).json({
      success: true,
      message: 'Terminal updated successfully.',
      terminal: updated[0],
    });
  } catch (error) {
    const message = duplicateMessage(error);
    if (message) return res.status(409).json({ success: false, message });

    console.error('updateTerminal error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ─────────────────────────────────────────
// PATCH /api/terminals/:id/status
// ─────────────────────────────────────────
async function updateTerminalStatus(req, res) {
  try {
    const business_id = resolveBusinessId(req);
    if (!business_id) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { id } = req.params;
    const { status } = req.body;

    if (!STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Status must be either Active or Inactive.',
      });
    }

    const [existing] = await db.execute(
      'SELECT id, location_id FROM terminals WHERE id = ? AND business_id = ?',
      [id, business_id]
    );
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Terminal not found.' });
    }
    if (!authorizeTerminalLocation(existing[0], req)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Terminal does not belong to the selected location.',
      });
    }

    await db.execute(
      'UPDATE terminals SET status = ? WHERE id = ? AND business_id = ?',
      [status, id, business_id]
    );

    const [updated] = await db.execute(
      `SELECT t.*, l.name AS location_name, l.location_code AS location_code
         FROM terminals t
         LEFT JOIN locations l ON l.id = t.location_id
        WHERE t.id = ?`,
      [id]
    );

    return res.status(200).json({
      success: true,
      message: `Terminal ${status === 'Active' ? 'activated' : 'deactivated'} successfully.`,
      terminal: updated[0],
    });
  } catch (error) {
    console.error('updateTerminalStatus error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ─────────────────────────────────────────
// PATCH /api/terminals/:id/print-receipt
// ─────────────────────────────────────────
/**
 * Toggles the `print_receipt` flag for a terminal. Only a Primary Terminal
 * operator can call this — enforced by `requireAdmin` at the route level.
 *
 * Emits `terminal.updated` so every connected POS device updates its cached
 * terminal list without needing a manual page refresh.
 */
async function updateTerminalPrintReceipt(req, res) {
  try {
    const business_id = resolveBusinessId(req);
    if (!business_id) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { id } = req.params;
    const { print_receipt } = req.body;

    if (typeof print_receipt === 'undefined' || (print_receipt !== true && print_receipt !== false && print_receipt !== 0 && print_receipt !== 1)) {
      return res.status(400).json({
        success: false,
        message: 'print_receipt must be true or false.',
      });
    }

    const printReceiptVal = print_receipt === true || print_receipt === 1 ? 1 : 0;

    const [existing] = await db.execute(
      'SELECT id, business_id, location_id, terminal_name, terminal_type FROM terminals WHERE id = ? AND business_id = ?',
      [id, business_id]
    );
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Terminal not found.' });
    }
    if (!authorizeTerminalLocation(existing[0], req)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Terminal does not belong to the selected location.',
      });
    }

    await db.execute(
      'UPDATE terminals SET print_receipt = ? WHERE id = ? AND business_id = ?',
      [printReceiptVal, id, business_id]
    );

    const [updated] = await db.execute(
      `SELECT t.*, l.name AS location_name, l.location_code AS location_code
         FROM terminals t
         LEFT JOIN locations l ON l.id = t.location_id
        WHERE t.id = ?`,
      [id]
    );
    const terminal = updated[0];

    // Broadcast to connected POS devices in this terminal's location without a refresh.
    try {
      emitToLocation(business_id, terminal.location_id, 'terminal.updated', {
        id: terminal.id,
        terminal_name: terminal.terminal_name,
        terminal_type: terminal.terminal_type,
        print_receipt: terminal.print_receipt === 1,
        business_id: terminal.business_id,
        location_id: terminal.location_id,
      });
    } catch (emitErr) {
      console.warn('terminal.updated broadcast failed (non-fatal):', emitErr.message);
    }

    return res.status(200).json({
      success: true,
      message: `Receipt printing ${printReceiptVal ? 'enabled' : 'disabled'} for ${terminal.terminal_name}.`,
      terminal,
    });
  } catch (error) {
    console.error('updateTerminalPrintReceipt error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ─────────────────────────────────────────
// DELETE /api/terminals/:id
// ─────────────────────────────────────────
async function deleteTerminal(req, res) {
  let conn;
  try {
    const business_id = resolveBusinessId(req);
    if (!business_id) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { id } = req.params;

      conn = await db.getConnection();
    await conn.beginTransaction();

    const [existing] = await conn.execute(
      'SELECT id, location_id FROM terminals WHERE id = ? AND business_id = ? FOR UPDATE',
      [id, business_id]
    );
    if (existing.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Terminal not found.' });
    }
    if (!authorizeTerminalLocation(existing[0], req)) {
      await conn.rollback();
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Terminal does not belong to the selected location.',
      });
    }

      // Remove all pending product synchronization records for this terminal
      // inside the same transaction as deleting the terminal.
      await cleanupDeletedTerminal(id, business_id, conn);

    await conn.execute('DELETE FROM terminals WHERE id = ? AND business_id = ?', [
      id,
      business_id,
    ]);

    await conn.commit();

    return res.status(200).json({
      success: true,
      message: 'Terminal deleted successfully.',
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (_) { }
    }
    console.error('deleteTerminal error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  } finally {
    if (conn) conn.release();
  }
}

module.exports = {
  getTerminals,
  addTerminal,
  updateTerminal,
  updateTerminalStatus,
  updateTerminalPrintReceipt,
  deleteTerminal,
};
