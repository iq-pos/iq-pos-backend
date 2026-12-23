const db = require('../config/db');

const VALID_FILTERS = ['All', 'Approved', 'Pending', 'Rejected'];

/**
 * GET /api/super-admin/terminals/businesses
 * Lists every business with cross-location terminal counts and latest Super Admin approval info.
 */
async function getTerminalBusinesses(req, res) {
  try {
    const [rows] = await db.query(`
      SELECT
        b.business_id,
        COALESCE(NULLIF(TRIM(b.company_name), ''), CONCAT('Business ', b.business_id)) AS business_name,
        b.owner_name,
        b.status AS business_status,
        COALESCE(loc_stats.location_count, 0) AS location_count,
        COALESCE(term_stats.total_terminals, 0) AS total_terminals,
        COALESCE(term_stats.approved_terminals, 0) AS approved_terminals,
        COALESCE(term_stats.pending_terminals, 0) AS pending_terminals,
        COALESCE(term_stats.rejected_terminals, 0) AS rejected_terminals,
        last_app.approved_by,
        last_app.approved_by_name,
        last_app.approved_at
      FROM businesses b
      LEFT JOIN (
        SELECT business_id, COUNT(*) AS location_count
        FROM locations
        GROUP BY business_id
      ) loc_stats ON loc_stats.business_id = b.business_id
      LEFT JOIN (
        SELECT
          business_id,
          COUNT(*) AS total_terminals,
          SUM(CASE WHEN COALESCE(approval_status, 'Approved') = 'Approved' THEN 1 ELSE 0 END) AS approved_terminals,
          SUM(CASE WHEN approval_status = 'Pending' THEN 1 ELSE 0 END) AS pending_terminals,
          SUM(CASE WHEN approval_status = 'Rejected' THEN 1 ELSE 0 END) AS rejected_terminals
        FROM terminals
        GROUP BY business_id
      ) term_stats ON term_stats.business_id = b.business_id
      LEFT JOIN (
        SELECT t1.business_id, t1.approved_by, a.username AS approved_by_name, t1.approved_at
        FROM terminals t1
        LEFT JOIN admins a ON a.id = t1.approved_by
        INNER JOIN (
          SELECT business_id, MAX(id) AS latest_id
          FROM terminals
          WHERE approved_at IS NOT NULL AND approved_by IS NOT NULL
            AND (business_id, approved_at) IN (
              SELECT business_id, MAX(approved_at)
              FROM terminals
              WHERE approved_at IS NOT NULL AND approved_by IS NOT NULL
              GROUP BY business_id
            )
          GROUP BY business_id
        ) pick ON pick.latest_id = t1.id
      ) last_app ON last_app.business_id = b.business_id
      ORDER BY pending_terminals DESC, total_terminals DESC, business_name ASC
    `);

    const businesses = rows.map((r) => ({
      business_id: r.business_id,
      business_name: r.business_name,
      owner_name: r.owner_name || '',
      business_status: r.business_status || 'active',
      location_count: Number(r.location_count || 0),
      total_terminals: Number(r.total_terminals || 0),
      approved_terminals: Number(r.approved_terminals || 0),
      pending_terminals: Number(r.pending_terminals || 0),
      rejected_terminals: Number(r.rejected_terminals || 0),
      approved_by: r.approved_by ? Number(r.approved_by) : null,
      approved_by_name: r.approved_by_name || null,
      approved_at: r.approved_at || null,
    }));

    return res.status(200).json({ success: true, businesses });
  } catch (error) {
    console.error('getTerminalBusinesses error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to load business terminal summaries.',
    });
  }
}

/**
 * GET /api/super-admin/terminals/:business_id
 * Returns business details and terminals grouped by location with optional status filter.
 */
async function getBusinessTerminals(req, res) {
  try {
    const businessId = String(req.params.business_id || '').trim();
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'business_id is required.' });
    }

    const rawStatus = String(req.query.status || 'All').trim();
    const statusFilter = VALID_FILTERS.find(
      (s) => s.toLowerCase() === rawStatus.toLowerCase()
    ) || 'All';

    const [bizRows] = await db.execute(
      `SELECT business_id, COALESCE(NULLIF(TRIM(company_name), ''), CONCAT('Business ', business_id)) AS business_name,
              owner_name, email, phone, status
         FROM businesses
        WHERE business_id = ? OR id = ?
        LIMIT 1`,
      [businessId, businessId]
    );
    if (bizRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Business not found.' });
    }
    const business = bizRows[0];
    const resolvedBizId = business.business_id;

    const [locations] = await db.execute(
      `SELECT id, name, location_code, status, is_default
         FROM locations
        WHERE business_id = ?
        ORDER BY is_default DESC, name ASC, id ASC`,
      [resolvedBizId]
    );

    const [allTerminals] = await db.execute(
      `SELECT t.id, t.business_id, t.location_id, l.name AS location_name, l.location_code,
              t.terminal_name, t.terminal_code, t.terminal_type, t.status, t.print_receipt,
              t.device_id, t.device_name,
              COALESCE(t.pairing_status, 'Unpaired') AS pairing_status,
              COALESCE(t.approval_status, 'Approved') AS approval_status,
              t.paired_at, t.approved_at, t.approved_by,
              a.username AS approved_by_name,
              t.created_at, t.updated_at
         FROM terminals t
         LEFT JOIN locations l ON l.id = t.location_id
         LEFT JOIN admins a ON a.id = t.approved_by
        WHERE t.business_id = ?
        ORDER BY t.location_id ASC, t.terminal_type = 'Primary' DESC, t.id ASC`,
      [resolvedBizId]
    );

    const counts = {
      total: allTerminals.length,
      approved: 0,
      pending: 0,
      rejected: 0,
    };
    for (const t of allTerminals) {
      const st = t.approval_status || 'Approved';
      if (st === 'Approved') counts.approved += 1;
      else if (st === 'Pending') counts.pending += 1;
      else if (st === 'Rejected') counts.rejected += 1;
    }

    const filteredTerminals =
      statusFilter === 'All'
        ? allTerminals
        : allTerminals.filter(
            (t) => String(t.approval_status || 'Approved') === statusFilter
          );

    const groupMap = new Map();
    for (const loc of locations) {
      groupMap.set(Number(loc.id), {
        location_id: Number(loc.id),
        location_name: loc.name || `Location #${loc.id}`,
        location_code: loc.location_code || '',
        status: loc.status || 'Active',
        is_default: Boolean(loc.is_default),
        terminals: [],
      });
    }

    for (const term of filteredTerminals) {
      const locKey = Number(term.location_id || 0);
      if (!groupMap.has(locKey)) {
        groupMap.set(locKey, {
          location_id: locKey,
          location_name: term.location_name || (locKey === 0 ? 'Unassigned Location' : `Location #${locKey}`),
          location_code: term.location_code || '',
          status: 'Active',
          is_default: false,
          terminals: [],
        });
      }
      groupMap.get(locKey).terminals.push(term);
    }

    return res.status(200).json({
      success: true,
      business,
      filter: statusFilter,
      counts,
      locations: Array.from(groupMap.values()),
      terminals: filteredTerminals,
    });
  } catch (error) {
    console.error('getBusinessTerminals error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to load terminals for this business.',
    });
  }
}

async function setTerminalApproval(req, res, nextStatus) {
  try {
    const terminalId = parseInt(req.params.id, 10);
    if (!Number.isFinite(terminalId) || terminalId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid terminal id.' });
    }

    const adminId = req.superAdmin?.id || null;
    const [existing] = await db.execute(
      'SELECT id, business_id, location_id, terminal_name, approval_status FROM terminals WHERE id = ? LIMIT 1',
      [terminalId]
    );
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Terminal not found.' });
    }

    await db.execute(
      `UPDATE terminals
          SET approval_status = ?, approved_at = NOW(), approved_by = ?
        WHERE id = ?`,
      [nextStatus, adminId, terminalId]
    );

    const [updatedRows] = await db.execute(
      `SELECT t.id, t.business_id, t.location_id, l.name AS location_name, l.location_code,
              t.terminal_name, t.terminal_code, t.terminal_type, t.status, t.print_receipt,
              t.device_id, t.device_name,
              COALESCE(t.pairing_status, 'Unpaired') AS pairing_status,
              COALESCE(t.approval_status, 'Approved') AS approval_status,
              t.paired_at, t.approved_at, t.approved_by,
              a.username AS approved_by_name,
              t.created_at, t.updated_at
         FROM terminals t
         LEFT JOIN locations l ON l.id = t.location_id
         LEFT JOIN admins a ON a.id = t.approved_by
        WHERE t.id = ?
        LIMIT 1`,
      [terminalId]
    );

    return res.status(200).json({
      success: true,
      message: `Terminal ${nextStatus === 'Approved' ? 'approved' : 'rejected'} successfully.`,
      terminal: updatedRows[0],
    });
  } catch (error) {
    console.error(`setTerminalApproval(${nextStatus}) error:`, error);
    return res.status(500).json({
      success: false,
      message: `Failed to ${nextStatus === 'Approved' ? 'approve' : 'reject'} terminal.`,
    });
  }
}

const approveTerminal = (req, res) => setTerminalApproval(req, res, 'Approved');
const rejectTerminal = (req, res) => setTerminalApproval(req, res, 'Rejected');

module.exports = {
  getTerminalBusinesses,
  getBusinessTerminals,
  approveTerminal,
  rejectTerminal,
};
