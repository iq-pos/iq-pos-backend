const db = require('../config/db');
const {
  STATUSES,
  MAX_NOTES_LENGTH,
  cleanText,
  validateEnquiry,
  toCsv,
} = require('../utils/enquiryValidation');

// Hidden form field. People never see it, so a filled value means a bot.
const HONEYPOT_FIELD = 'iq_ref_code';
const MAX_PAGE_SIZE = 100;
const DAY_SECONDS = 24 * 60 * 60;

// Times are read as epoch seconds so results do not depend on the timezone of
// the database session or the server.
const SELECT_COLUMNS = `id, name, mobile, email, business_name, business_type, city,
  num_locations, num_terminals, interest, plan, message, consent, status, notes,
  UNIX_TIMESTAMP(created_at) AS created_ts, UNIX_TIMESTAMP(updated_at) AS updated_ts`;

function toEnquiry(row) {
  const { created_ts, updated_ts, consent, ...rest } = row;
  return {
    ...rest,
    consent: Boolean(consent),
    created_at: new Date(Number(created_ts) * 1000).toISOString(),
    updated_at: new Date(Number(updated_ts) * 1000).toISOString(),
  };
}

function parseId(raw) {
  return /^[1-9]\d{0,9}$/.test(String(raw)) ? Number(raw) : null;
}

/** Epoch seconds at the start of an Indian calendar day, or null if invalid. */
function startOfIndianDay(raw) {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const utcDay = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(utcDay.getTime()) || utcDay.toISOString().slice(0, 10) !== raw) return null;
  return Date.parse(`${raw}T00:00:00+05:30`) / 1000;
}

/** Turns list/export query parameters into a WHERE clause. */
function buildFilters(query) {
  const conditions = [];
  const params = [];

  const search = typeof query.search === 'string' ? query.search.trim().slice(0, 100) : '';
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
    const fields = ['name', 'mobile', 'email', 'business_name', 'city'];
    const parts = fields.map((field) => `${field} LIKE ?`);
    params.push(...fields.map(() => like));

    // "+91 98765 43210" should still find 9876543210.
    const digits = search.replace(/\D/g, '');
    if (digits.length >= 4 && /^[\d\s+().-]+$/.test(search)) {
      parts.push('mobile LIKE ?');
      params.push(`%${digits.slice(-10)}%`);
    }
    conditions.push(`(${parts.join(' OR ')})`);
  }

  if (query.status && query.status !== 'all') {
    if (!STATUSES.includes(query.status)) return { error: 'Invalid status filter.' };
    conditions.push('status = ?');
    params.push(query.status);
  }

  if (query.from) {
    const start = startOfIndianDay(query.from);
    if (start === null) return { error: 'Invalid from date. Use YYYY-MM-DD.' };
    conditions.push('created_at >= FROM_UNIXTIME(?)');
    params.push(start);
  }
  if (query.to) {
    const start = startOfIndianDay(query.to);
    if (start === null) return { error: 'Invalid to date. Use YYYY-MM-DD.' };
    conditions.push('created_at < FROM_UNIXTIME(?)');
    params.push(start + DAY_SECONDS);
  }

  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

function serverError(res, action, error) {
  // Only the message is logged: the request body holds personal details.
  console.error(`Enquiry ${action} error:`, error.message);
  return res.status(500).json({ success: false, message: 'Internal server error.' });
}

/** POST /api/public/enquiries */
async function createEnquiry(req, res) {
  try {
    const message = 'Thank you. We have received your enquiry and will contact you soon.';

    // Bots get the normal reply, so they learn nothing.
    if (req.body && req.body[HONEYPOT_FIELD]) {
      return res.status(201).json({ success: true, message });
    }

    const { errors, value } = validateEnquiry(req.body);
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Please check the highlighted fields.',
        errors,
      });
    }

    await db.execute(
      `INSERT INTO enquiries
         (name, mobile, email, business_name, business_type, city,
          num_locations, num_terminals, interest, plan, message, consent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        value.name,
        value.mobile,
        value.email,
        value.business_name,
        value.business_type,
        value.city,
        value.num_locations,
        value.num_terminals,
        value.interest,
        value.plan,
        value.message,
      ]
    );

    return res.status(201).json({ success: true, message });
  } catch (error) {
    return serverError(res, 'create', error);
  }
}

/** GET /api/superadmin/enquiries */
async function listEnquiries(req, res) {
  try {
    const filters = buildFilters(req.query);
    if (filters.error) {
      return res.status(400).json({ success: false, message: filters.error });
    }

    const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 1000000);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), MAX_PAGE_SIZE);
    const offset = (page - 1) * limit;

    const [[{ total }]] = await db.query(
      `SELECT COUNT(*) AS total FROM enquiries ${filters.where}`,
      filters.params
    );
    const [rows] = await db.query(
      `SELECT ${SELECT_COLUMNS} FROM enquiries ${filters.where}
        ORDER BY created_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`,
      filters.params
    );
    const [statusRows] = await db.query(
      'SELECT status, COUNT(*) AS cnt FROM enquiries GROUP BY status'
    );

    const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
    for (const row of statusRows) counts[row.status] = Number(row.cnt);

    return res.status(200).json({
      success: true,
      data: rows.map(toEnquiry),
      counts,
      pagination: {
        page,
        limit,
        total: Number(total),
        total_pages: Math.max(Math.ceil(Number(total) / limit), 1),
      },
    });
  } catch (error) {
    return serverError(res, 'list', error);
  }
}

async function findEnquiry(id) {
  const [rows] = await db.query(`SELECT ${SELECT_COLUMNS} FROM enquiries WHERE id = ?`, [id]);
  return rows.length > 0 ? toEnquiry(rows[0]) : null;
}

/** GET /api/superadmin/enquiries/:id */
async function getEnquiry(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid enquiry id.' });

    const enquiry = await findEnquiry(id);
    if (!enquiry) return res.status(404).json({ success: false, message: 'Enquiry not found.' });
    return res.status(200).json({ success: true, data: enquiry });
  } catch (error) {
    return serverError(res, 'read', error);
  }
}

/** PATCH /api/superadmin/enquiries/:id — status and notes only. */
async function updateEnquiry(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid enquiry id.' });

    const { status, notes } = req.body || {};
    const sets = [];
    const params = [];

    if (status !== undefined) {
      if (!STATUSES.includes(status)) {
        return res.status(400).json({ success: false, message: 'Invalid status.' });
      }
      sets.push('status = ?');
      params.push(status);
    }
    if (notes !== undefined) {
      if (notes !== null && typeof notes !== 'string') {
        return res.status(400).json({ success: false, message: 'Notes must be text.' });
      }
      const cleanNotes = notes === null ? null : cleanText(notes, { multiline: true }) || null;
      if (cleanNotes && cleanNotes.length > MAX_NOTES_LENGTH) {
        return res.status(400).json({
          success: false,
          message: `Notes must be ${MAX_NOTES_LENGTH} characters or fewer.`,
        });
      }
      sets.push('notes = ?');
      params.push(cleanNotes);
    }
    if (sets.length === 0) {
      return res.status(400).json({ success: false, message: 'Send a status or notes to update.' });
    }

    await db.query(`UPDATE enquiries SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    const enquiry = await findEnquiry(id);
    if (!enquiry) return res.status(404).json({ success: false, message: 'Enquiry not found.' });
    return res.status(200).json({ success: true, message: 'Enquiry updated.', data: enquiry });
  } catch (error) {
    return serverError(res, 'update', error);
  }
}

/** GET /api/superadmin/enquiries/export — CSV with the same filters as the list. */
async function exportEnquiries(req, res) {
  try {
    const filters = buildFilters(req.query);
    if (filters.error) {
      return res.status(400).json({ success: false, message: filters.error });
    }

    const [rows] = await db.query(
      `SELECT ${SELECT_COLUMNS} FROM enquiries ${filters.where} ORDER BY created_at DESC, id DESC`,
      filters.params
    );
    const indianTime = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'short',
      timeStyle: 'medium',
    });

    const csv = toCsv(
      ['ID', 'Received (IST)', 'Status', 'Name', 'Mobile', 'Email', 'Business name', 'Business type',
        'City', 'Locations', 'Terminals', 'Interest', 'Plan', 'Message', 'Notes', 'Consent'],
      rows.map((row) => [
        row.id,
        indianTime.format(new Date(Number(row.created_ts) * 1000)),
        row.status,
        row.name,
        row.mobile,
        row.email,
        row.business_name,
        row.business_type,
        row.city,
        row.num_locations,
        row.num_terminals,
        row.interest,
        row.plan,
        row.message,
        row.notes,
        row.consent ? 'yes' : 'no',
      ])
    );

    const today = indianTime.format(new Date()).slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="iqpos-enquiries-${today}.csv"`);
    return res.status(200).send(csv);
  } catch (error) {
    return serverError(res, 'export', error);
  }
}

module.exports = {
  createEnquiry,
  listEnquiries,
  getEnquiry,
  updateEnquiry,
  exportEnquiries,
};
