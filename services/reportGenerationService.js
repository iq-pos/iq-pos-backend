const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Sidequest } = require('sidequest');
const db = require('../config/db');
const {
  REPORT_QUEUE_NAME,
  getSidequestCommonOptions,
} = require('../config/sidequestConfig');
const { TodayReportGenerationJob } = require('../jobs/TodayReportGenerationJob');
const {
  resolveTargetDateRange,
  countInclusiveDays,
} = require('./reportCalculationService');
const { GENERATED_REPORTS_ROOT } = require('../utils/reportPdfGenerator');

const ALLOWED_REPORT_TYPES = new Set(['today', 'products', 'category', 'hourly']);

const REPORT_DISPLAY_NAMES = {
  today: "Today's Report",
  products: 'Product Report',
  category: 'Category Report',
  hourly: 'Hourly Report',
};

let sidequestInitPromise = null;
let embeddedWorkerStartPromise = null;

function normalizeReportType(raw) {
  const val = String(raw || 'today').trim().toLowerCase();
  if (val === 'product' || val === 'products') return 'products';
  if (val === 'category' || val === 'categories') return 'category';
  if (val === 'hourly' || val === 'hours') return 'hourly';
  if (val === 'today' || val === 'todays' || val === 'today_report') return 'today';
  return ALLOWED_REPORT_TYPES.has(val) ? val : null;
}

function getReportDisplayName(reportType) {
  return REPORT_DISPLAY_NAMES[reportType] || "Today's Report";
}

function sanitizeFilters(rawFilters = {}) {
  if (!rawFilters || typeof rawFilters !== 'object' || Array.isArray(rawFilters)) {
    return {};
  }
  const clean = {};
  for (const key of Object.keys(rawFilters).sort()) {
    const val = rawFilters[key];
    if (val !== undefined && val !== null && val !== '') {
      clean[key] = val;
    }
  }
  return clean;
}

function buildCanonicalFilterHash({
  businessId,
  locationId = null,
  allowedLocationIds = null,
  reportType,
  startDate,
  endDate,
  filters,
}) {
  const locKey = locationId && Number.isFinite(Number(locationId))
    ? Number(locationId)
    : (Array.isArray(allowedLocationIds)
        ? `subset:${[...allowedLocationIds].map(Number).filter(Boolean).sort((a, b) => a - b).join(',')}`
        : 'all');
  const canonicalPayload = JSON.stringify({
    business_id: String(businessId).trim(),
    location_scope: locKey,
    report_type: reportType,
    start_date: startDate,
    end_date: endDate,
    filters: sanitizeFilters(filters),
  });
  return crypto.createHash('sha256').update(canonicalPayload).digest('hex');
}

function parseJsonSafe(raw, fallback = {}) {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function formatReportJobRow(row) {
  if (!row) return null;
  const filters = parseJsonSafe(row.filters, {});
  const startDate = filters.startDate || null;
  const endDate = filters.endDate || null;
  return {
    id: Number(row.id),
    sidequest_job_id: row.sidequest_job_id != null ? Number(row.sidequest_job_id) : null,
    business_id: String(row.business_id),
    location_id: row.location_id != null ? Number(row.location_id) : (filters.locationId != null ? Number(filters.locationId) : null),
    location_name: row.location_name || filters.locationName || (row.location_id == null ? 'All Locations' : null),
    user_id: row.user_id != null ? Number(row.user_id) : null,
    generated_by:
      row.generated_by ||
      row.generated_by_name ||
      row.user_name ||
      'Admin',
    report_type: row.report_type,
    report_name: row.report_name || getReportDisplayName(row.report_type),
    start_date: startDate,
    end_date: endDate,
    date_range_label:
      startDate && endDate
        ? startDate === endDate
          ? startDate
          : `${startDate} to ${endDate}`
        : '',
    filters,
    filter_hash: row.filter_hash,
    status: row.status,
    progress: Number(row.progress || 0),
    has_file: Boolean(row.file_path && row.status === 'Completed'),
    error_message: row.error_message || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    completed_at: row.completed_at,
  };
}

/**
 * Resolves a stored file_path strictly within GENERATED_REPORTS_ROOT and verifies
 * the PDF file exists and is non-empty.
 */
async function resolveVerifiedReportFilePath(storedFilePath) {
  if (!storedFilePath) return null;
  const cleanRel = String(storedFilePath).replace(/^\/+/, '');
  const resolved = path.resolve(GENERATED_REPORTS_ROOT, cleanRel);
  const rootWithSep = GENERATED_REPORTS_ROOT.endsWith(path.sep)
    ? GENERATED_REPORTS_ROOT
    : GENERATED_REPORTS_ROOT + path.sep;

  if (!resolved.startsWith(rootWithSep)) {
    return null;
  }

  try {
    const stat = await fs.promises.stat(resolved);
    if (!stat.isFile() || stat.size <= 0) {
      return null;
    }
    return { absolutePath: resolved, size: stat.size };
  } catch {
    return null;
  }
}

/**
 * Ensures Sidequest is configured as a producer (without launching a worker loop here).
 */
async function ensureSidequestProducerConfigured() {
  if (embeddedWorkerStartPromise) {
    await embeddedWorkerStartPromise;
  }
  if (!sidequestInitPromise) {
    sidequestInitPromise = (async () => {
      await Sidequest.configure(getSidequestCommonOptions());
      const backend = Sidequest.getBackend();
      if (backend && typeof backend.migrate === 'function') {
        await backend.migrate();
      }
      return true;
    })().catch((err) => {
      sidequestInitPromise = null;
      throw err;
    });
  }
  return sidequestInitPromise;
}

/**
 * Starts Sidequest's isolated background worker child process from the backend server
 * unless explicitly disabled via `REPORT_EMBEDDED_WORKER=false` (e.g. when running
 * `npm run worker:reports` as a separate external worker process).
 */
async function startEmbeddedSidequestWorker() {
  if (process.env.REPORT_EMBEDDED_WORKER === 'false') {
    await ensureSidequestProducerConfigured();
    console.log(
      'ℹ️  [ReportWorker] Embedded worker disabled (REPORT_EMBEDDED_WORKER=false); run "npm run worker:reports" separately.'
    );
    return false;
  }

  if (!embeddedWorkerStartPromise) {
    embeddedWorkerStartPromise = (async () => {
      if (sidequestInitPromise) {
        await sidequestInitPromise;
      }

      const dashboardEnabled = process.env.SIDEQUEST_DASHBOARD_ENABLED === 'true';
      const dashboardPort =
        parseInt(process.env.SIDEQUEST_DASHBOARD_PORT, 10) || 8678;

      const options = getSidequestCommonOptions({
        fork: true,
        runner: 'thread',
        minThreads: 1,
        maxThreads: parseInt(process.env.REPORT_WORKER_THREADS, 10) || 2,
        gracefulShutdown: true,
        dashboard: {
          enabled: dashboardEnabled,
          port: dashboardPort,
        },
      });

      await Sidequest.start(options);
      sidequestInitPromise = Promise.resolve(true);
      await reconcileInterruptedJobsOnWorkerBoot();
      console.log(
        `✅ [ReportWorker] Sidequest background worker active (forked process, queue="${options.queues[0].name}", concurrency=${options.queues[0].concurrency})`
      );
      return true;
    })().catch((err) => {
      embeddedWorkerStartPromise = null;
      console.error('⚠️  Failed to start embedded Sidequest worker:', err.message);
      throw err;
    });
  }

  return embeddedWorkerStartPromise;
}

/**
 * Checks whether any underlying order, refund, or cash float activity in the
 * covered period changed after an already-completed report PDF was built.
 */
async function isCompletedReportStillFresh(
  businessId,
  startDate,
  endDate,
  completedAt,
  { locationId = null, allowedLocationIds = null } = {}
) {
  if (!completedAt) return false;
  const startDt = `${startDate} 00:00:00`;
  const endDt = `${endDate} 23:59:59`;
  const completedDt = new Date(completedAt);
  if (Number.isNaN(completedDt.getTime())) return false;

  const { buildOptionalLocationFilterSql } = require('../utils/locationValidator');
  const locFilter = buildOptionalLocationFilterSql('location_id', { locationId, allowedLocationIds });

  const [[latestOrders], [latestRefunds], [latestFloat]] = await Promise.all([
    db.execute(
      `SELECT MAX(created_at) AS latest_at
         FROM orders
        WHERE business_id = ?
          AND created_at >= ? AND created_at <= ?${locFilter.clause}`,
      [businessId, startDt, endDt, ...locFilter.params]
    ),
    db.execute(
      `SELECT MAX(created_at) AS latest_at
         FROM order_refunds
        WHERE business_id = ?
          AND created_at >= ? AND created_at <= ?${locFilter.clause}`,
      [businessId, startDt, endDt, ...locFilter.params]
    ),
    db.execute(
      `SELECT MAX(created_at) AS latest_at
         FROM cash_float_transactions
        WHERE business_id = ?
          AND created_at >= ? AND created_at <= ?${locFilter.clause}`,
      [businessId, startDt, endDt, ...locFilter.params]
    ),
  ]);

  const candidates = [
    latestOrders?.[0]?.latest_at,
    latestRefunds?.[0]?.latest_at,
    latestFloat?.[0]?.latest_at,
  ].filter(Boolean);

  for (const ts of candidates) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime()) && d.getTime() > completedDt.getTime()) {
      return false;
    }
  }
  return true;
}

/**
 * Reconciles active report_generation_jobs rows whose underlying Sidequest queue job
 * ended in failed/canceled outside the job catch block (e.g. thread crash or timeout kill).
 */
async function reconcileDeadSidequestJobs(businessId) {
  try {
    const [activeRows] = await db.execute(
      `SELECT id, sidequest_job_id, status
         FROM report_generation_jobs
        WHERE business_id = ?
          AND status IN ('Pending', 'Processing')
          AND sidequest_job_id IS NOT NULL`,
      [businessId]
    );
    if (!activeRows || activeRows.length === 0) return;

    const sqIds = activeRows
      .map((r) => Number(r.sidequest_job_id))
      .filter((id) => Number.isFinite(id) && id > 0);
    if (sqIds.length === 0) return;

    const placeholders = sqIds.map(() => '?').join(',');
    const [sqRows] = await db.query(
      `SELECT id, state, errors
         FROM sidequest_jobs
        WHERE id IN (${placeholders})`,
      sqIds
    );
    const sqMap = new Map();
    for (const s of sqRows) {
      sqMap.set(Number(s.id), s);
    }

    for (const row of activeRows) {
      const sq = sqMap.get(Number(row.sidequest_job_id));
      if (!sq) continue;
      if (sq.state === 'failed' || sq.state === 'canceled') {
        const errs = parseJsonSafe(sq.errors, []);
        const lastMsg =
          Array.isArray(errs) && errs.length > 0
            ? errs[errs.length - 1]?.message || 'Worker execution failed.'
            : `Background job ${sq.state}.`;
        await db.execute(
          `UPDATE report_generation_jobs
              SET status = 'Failed',
                  error_message = ?
            WHERE id = ? AND business_id = ? AND status IN ('Pending', 'Processing')`,
          [String(lastMsg).slice(0, 1000), row.id, businessId]
        );
      } else if (sq.state === 'waiting' && row.status === 'Processing') {
        // Released back to waiting by Sidequest stale job reaper
        await db.execute(
          `UPDATE report_generation_jobs
              SET status = 'Pending',
                  progress = 0
            WHERE id = ? AND business_id = ? AND status = 'Processing'`,
          [row.id, businessId]
        );
      }
    }
  } catch (err) {
    console.warn('reconcileDeadSidequestJobs warning:', err.message);
  }
}

async function resolveUserDisplayName(userId, businessId, fallbackName) {
  if (!userId) return fallbackName || 'Admin';
  try {
    const [rows] = await db.execute(
      `SELECT COALESCE(NULLIF(TRIM(username), ''), NULLIF(TRIM(owner_name), ''), 'Admin') AS display_name
         FROM users
        WHERE id = ? AND business_id = ?
        LIMIT 1`,
      [userId, businessId]
    );
    if (rows && rows[0]?.display_name) {
      return String(rows[0].display_name).trim();
    }
  } catch {
    // ignore lookup error
  }
  return fallbackName || 'Admin';
}

const GENERATED_BY_SQL =
  "COALESCE(NULLIF(r.generated_by_name, ''), NULLIF(TRIM(u.username), ''), NULLIF(TRIM(u.owner_name), ''), 'Admin') AS generated_by";

async function enqueueSidequestReportJob(payload) {
  await ensureSidequestProducerConfigured();
  const timeoutMs =
    parseInt(process.env.REPORT_JOB_TIMEOUT_MS, 10) || 15 * 60 * 1000;
  return Sidequest.build(TodayReportGenerationJob)
    .queue(REPORT_QUEUE_NAME)
    .maxAttempts(3)
    .backoffStrategy('exponential')
    .retryDelay(5000)
    .timeout(timeoutMs)
    .enqueue(payload);
}

/**
 * Enqueues a background report generation job for > 10 day date ranges,
 * preventing duplicate jobs for identical business + report_type + range + filters.
 */
async function createOrReuseReportJob({
  businessId,
  locationId = null,
  allowedLocationIds = null,
  locationName = null,
  userId = null,
  fallbackUserName = null,
  reportType = 'today',
  startDate,
  endDate,
  filters = {},
}) {
  const cleanType = normalizeReportType(reportType);
  if (!cleanType) {
    const err = new Error('Unsupported report type.');
    err.statusCode = 400;
    throw err;
  }

  const range = resolveTargetDateRange({ startDate, endDate });
  if (!range) {
    const err = new Error('startDate and endDate must use YYYY-MM-DD format.');
    err.statusCode = 400;
    throw err;
  }

  const totalDays = countInclusiveDays(range.startDate, range.endDate);
  if (totalDays <= 10) {
    const err = new Error(
      'Date ranges of 1 to 10 days are downloaded directly without background generation.'
    );
    err.statusCode = 400;
    err.code = 'DIRECT_PDF_RANGE';
    throw err;
  }

  await reconcileDeadSidequestJobs(businessId);

  const cleanLocId = locationId && Number.isFinite(Number(locationId)) ? Number(locationId) : null;
  const cleanAllowed = Array.isArray(allowedLocationIds)
    ? allowedLocationIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : null;
  const sanitizedExtras = sanitizeFilters(filters);
  const storedFilters = {
    startDate: range.startDate,
    endDate: range.endDate,
    days: totalDays,
    locationId: cleanLocId,
    locationName: locationName || (cleanLocId ? `Location #${cleanLocId}` : 'All Locations'),
    ...(cleanLocId == null && cleanAllowed ? { allowedLocationIds: cleanAllowed } : {}),
    ...sanitizedExtras,
  };
  const filterHash = buildCanonicalFilterHash({
    businessId,
    locationId: cleanLocId,
    allowedLocationIds: cleanLocId ? null : cleanAllowed,
    reportType: cleanType,
    startDate: range.startDate,
    endDate: range.endDate,
    filters: sanitizedExtras,
  });

  // 1. Reuse existing active Pending/Processing job with the same filter_hash
  const [activeDupes] = await db.execute(
    `SELECT r.*, l.name AS location_name, ${GENERATED_BY_SQL}
       FROM report_generation_jobs r
       LEFT JOIN users u ON u.id = r.user_id
       LEFT JOIN locations l ON l.id = r.location_id
      WHERE r.business_id = ?
        AND r.filter_hash = ?
        AND r.status IN ('Pending', 'Processing')
      ORDER BY r.id DESC
      LIMIT 1`,
    [businessId, filterHash]
  );

  if (activeDupes && activeDupes.length > 0) {
    return {
      job: formatReportJobRow(activeDupes[0]),
      deduplicated: true,
      reason: 'already_in_progress',
    };
  }

  // 2. Reuse existing Completed job if PDF file exists on disk AND data has not changed since completed_at
  const [completedDupes] = await db.execute(
    `SELECT r.*, l.name AS location_name, ${GENERATED_BY_SQL}
       FROM report_generation_jobs r
       LEFT JOIN users u ON u.id = r.user_id
       LEFT JOIN locations l ON l.id = r.location_id
      WHERE r.business_id = ?
        AND r.filter_hash = ?
        AND r.status = 'Completed'
      ORDER BY r.id DESC
      LIMIT 1`,
    [businessId, filterHash]
  );

  if (completedDupes && completedDupes.length > 0) {
    const existing = completedDupes[0];
    const verifiedFile = await resolveVerifiedReportFilePath(existing.file_path);
    if (verifiedFile) {
      const stillFresh = await isCompletedReportStillFresh(
        businessId,
        range.startDate,
        range.endDate,
        existing.completed_at,
        { locationId: cleanLocId, allowedLocationIds: cleanAllowed }
      );
      if (stillFresh) {
        return {
          job: formatReportJobRow(existing),
          deduplicated: true,
          reason: 'existing_valid_pdf',
        };
      }
    }
  }

  // 3. Create new application job record first, then enqueue in Sidequest
  const generatedByName = await resolveUserDisplayName(
    userId,
    businessId,
    fallbackUserName
  );
  const reportName = getReportDisplayName(cleanType);

  const [insertRes] = await db.execute(
    `INSERT INTO report_generation_jobs
       (business_id, location_id, user_id, generated_by_name, report_type, report_name, filters, filter_hash, status, progress)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 0)`,
    [
      businessId,
      cleanLocId,
      userId,
      generatedByName,
      cleanType,
      reportName,
      JSON.stringify(storedFilters),
      filterHash,
    ]
  );
  const reportJobId = Number(insertRes.insertId);

  try {
    const sqJob = await enqueueSidequestReportJob({
      reportJobId,
      businessId,
      locationId: cleanLocId,
      allowedLocationIds: cleanLocId ? null : cleanAllowed,
      locationName: storedFilters.locationName,
      userId,
      generatedByName,
      reportType: cleanType,
      startDate: range.startDate,
      endDate: range.endDate,
      filters: sanitizedExtras,
    });

    await db.execute(
      `UPDATE report_generation_jobs SET sidequest_job_id = ? WHERE id = ?`,
      [sqJob?.id || null, reportJobId]
    );
  } catch (err) {
    await db.execute(
      `UPDATE report_generation_jobs
          SET status = 'Failed',
              error_message = ?
        WHERE id = ?`,
      [String(err.message || 'Failed to enqueue background job.').slice(0, 1000), reportJobId]
    );
    throw err;
  }

  const created = await getReportJobById(reportJobId, businessId);
  return {
    job: created,
    deduplicated: false,
    reason: null,
  };
}

async function listReportJobs({
  businessId,
  locationId = null,
  allowedLocationIds = null,
  isStaff = false,
  reportType = null,
  status = null,
  page = 1,
  pageSize = 10,
}) {
  await reconcileDeadSidequestJobs(businessId);

  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(50, Math.max(1, parseInt(pageSize, 10) || 10));
  const offset = (safePage - 1) * safeLimit;

  const whereClauses = ['r.business_id = ?'];
  const params = [businessId];
  const activeWhere = ['r.business_id = ?', "r.status IN ('Pending', 'Processing')"];
  const activeParams = [businessId];

  if (locationId && Number.isFinite(Number(locationId))) {
    whereClauses.push('r.location_id = ?');
    params.push(Number(locationId));
    activeWhere.push('r.location_id = ?');
    activeParams.push(Number(locationId));
  } else if (isStaff && Array.isArray(allowedLocationIds)) {
    const cleanAllowed = allowedLocationIds.map(Number).filter((n) => Number.isFinite(n) && n > 0);
    if (cleanAllowed.length === 0) {
      whereClauses.push('1 = 0');
      activeWhere.push('1 = 0');
    } else {
      const ph = cleanAllowed.map(() => '?').join(',');
      whereClauses.push(`r.location_id IN (${ph})`);
      params.push(...cleanAllowed);
      activeWhere.push(`r.location_id IN (${ph})`);
      activeParams.push(...cleanAllowed);
    }
  }

  if (reportType && reportType !== 'all') {
    const cleanType = normalizeReportType(reportType);
    if (cleanType) {
      whereClauses.push('r.report_type = ?');
      params.push(cleanType);
    }
  }
  if (status) {
    whereClauses.push('r.status = ?');
    params.push(status);
  }

  const whereSql = whereClauses.join(' AND ');
  const activeWhereSql = activeWhere.join(' AND ');

  const [[countRow], [rows], [activeRows]] = await Promise.all([
    db.execute(
      `SELECT COUNT(*) AS total FROM report_generation_jobs r WHERE ${whereSql}`,
      params
    ),
    db.query(
      `SELECT r.*, l.name AS location_name, ${GENERATED_BY_SQL}
         FROM report_generation_jobs r
         LEFT JOIN users u ON u.id = r.user_id
         LEFT JOIN locations l ON l.id = r.location_id
        WHERE ${whereSql}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT ${safeLimit} OFFSET ${offset}`,
      params
    ),
    db.execute(
      `SELECT r.*, l.name AS location_name, ${GENERATED_BY_SQL}
         FROM report_generation_jobs r
         LEFT JOIN users u ON u.id = r.user_id
         LEFT JOIN locations l ON l.id = r.location_id
        WHERE ${activeWhereSql}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT 20`,
      activeParams
    ),
  ]);

  const total = Number(countRow?.[0]?.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));

  return {
    items: (rows || []).map(formatReportJobRow),
    activeJobs: (activeRows || []).map(formatReportJobRow),
    pagination: {
      page: safePage,
      pageSize: safeLimit,
      total,
      totalPages,
    },
  };
}

async function getReportJobById(jobId, businessId, { locationId = null, allowedLocationIds = null, isStaff = false } = {}) {
  await reconcileDeadSidequestJobs(businessId);
  let sql = `SELECT r.*, l.name AS location_name, ${GENERATED_BY_SQL}
       FROM report_generation_jobs r
       LEFT JOIN users u ON u.id = r.user_id
       LEFT JOIN locations l ON l.id = r.location_id
      WHERE r.id = ? AND r.business_id = ?`;
  const params = [jobId, businessId];
  if (isStaff && Array.isArray(allowedLocationIds)) {
    const cleanAllowed = allowedLocationIds.map(Number).filter((n) => Number.isFinite(n) && n > 0);
    if (cleanAllowed.length === 0) return null;
    sql += ` AND r.location_id IN (${cleanAllowed.map(() => '?').join(',')})`;
    params.push(...cleanAllowed);
  }
  sql += ' LIMIT 1';
  const [rows] = await db.execute(sql, params);
  if (!rows || rows.length === 0) return null;
  return formatReportJobRow(rows[0]);
}

async function getRawReportJobById(jobId, businessId, { allowedLocationIds = null, isStaff = false } = {}) {
  let sql = `SELECT * FROM report_generation_jobs WHERE id = ? AND business_id = ?`;
  const params = [jobId, businessId];
  if (isStaff && Array.isArray(allowedLocationIds)) {
    const cleanAllowed = allowedLocationIds.map(Number).filter((n) => Number.isFinite(n) && n > 0);
    if (cleanAllowed.length === 0) return null;
    sql += ` AND location_id IN (${cleanAllowed.map(() => '?').join(',')})`;
    params.push(...cleanAllowed);
  }
  sql += ' LIMIT 1';
  const [rows] = await db.execute(sql, params);
  return rows && rows[0] ? rows[0] : null;
}

async function retryReportJob(jobId, businessId, userId = null, fallbackUserName = null, accessOpts = {}) {
  const row = await getRawReportJobById(jobId, businessId, accessOpts);
  if (!row) {
    const err = new Error('Generated report job not found.');
    err.statusCode = 404;
    throw err;
  }

  if (row.status === 'Pending' || row.status === 'Processing') {
    const err = new Error('Report job is already active.');
    err.statusCode = 409;
    throw err;
  }

  const parsedFilters = parseJsonSafe(row.filters, {});
  const startDate = parsedFilters.startDate;
  const endDate = parsedFilters.endDate;
  if (!startDate || !endDate) {
    const err = new Error('Stored job filters are missing date range.');
    err.statusCode = 400;
    throw err;
  }

  const { days: _d, startDate: _s, endDate: _e, ...extraFilters } = parsedFilters;
  const generatedByName =
    row.generated_by_name ||
    (await resolveUserDisplayName(userId || row.user_id, businessId, fallbackUserName));

  await db.execute(
    `UPDATE report_generation_jobs
        SET status = 'Pending',
            progress = 0,
            error_message = NULL,
            file_path = NULL,
            completed_at = NULL
      WHERE id = ? AND business_id = ?`,
    [row.id, businessId]
  );

  try {
    const sqJob = await enqueueSidequestReportJob({
      reportJobId: Number(row.id),
      businessId,
      locationId: row.location_id != null ? Number(row.location_id) : (parsedFilters.locationId || null),
      allowedLocationIds: parsedFilters.allowedLocationIds || null,
      locationName: parsedFilters.locationName || null,
      userId: userId || row.user_id,
      generatedByName,
      reportType: row.report_type,
      startDate,
      endDate,
      filters: extraFilters,
    });

    await db.execute(
      `UPDATE report_generation_jobs
          SET sidequest_job_id = ?
        WHERE id = ? AND business_id = ?`,
      [sqJob?.id || null, row.id, businessId]
    );
  } catch (err) {
    await db.execute(
      `UPDATE report_generation_jobs
          SET status = 'Failed',
              error_message = ?
        WHERE id = ? AND business_id = ?`,
      [String(err.message || 'Retry enqueue failed.').slice(0, 1000), row.id, businessId]
    );
    throw err;
  }

  return getReportJobById(row.id, businessId);
}

/**
 * Reconciles interrupted Pending/Processing report jobs when a worker boots after a hard crash.
 */
async function reconcileInterruptedJobsOnWorkerBoot() {
  try {
    const [stuckRows] = await db.execute(
      `SELECT r.id, r.business_id, r.sidequest_job_id, r.status, sq.state AS sq_state, sq.errors
         FROM report_generation_jobs r
         LEFT JOIN sidequest_jobs sq ON sq.id = r.sidequest_job_id
        WHERE r.status IN ('Pending', 'Processing')`
    );

    for (const row of stuckRows) {
      if (row.sq_state === 'failed' || row.sq_state === 'canceled') {
        const errs = parseJsonSafe(row.errors, []);
        const lastMsg =
          Array.isArray(errs) && errs.length > 0
            ? errs[errs.length - 1]?.message || 'Worker execution failed.'
            : `Sidequest job ${row.sq_state}.`;
        await db.execute(
          `UPDATE report_generation_jobs
              SET status = 'Failed',
                  error_message = ?
            WHERE id = ?`,
          [String(lastMsg).slice(0, 1000), row.id]
        );
      } else if (
        row.status === 'Processing' &&
        (row.sq_state === 'waiting' || row.sq_state === 'claimed' || !row.sq_state)
      ) {
        await db.execute(
          `UPDATE report_generation_jobs
              SET status = 'Pending',
                  progress = 0
            WHERE id = ?`,
          [row.id]
        );
      }
    }
  } catch (err) {
    console.warn('reconcileInterruptedJobsOnWorkerBoot warning:', err.message);
  }
}

module.exports = {
  ALLOWED_REPORT_TYPES,
  normalizeReportType,
  getReportDisplayName,
  ensureSidequestProducerConfigured,
  startEmbeddedSidequestWorker,
  createOrReuseReportJob,
  listReportJobs,
  getReportJobById,
  getRawReportJobById,
  retryReportJob,
  resolveVerifiedReportFilePath,
  reconcileInterruptedJobsOnWorkerBoot,
};
