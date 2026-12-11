const fs = require('fs');
const path = require('path');
const db = require('../config/db');
const { GENERATED_REPORTS_ROOT } = require('../utils/reportPdfGenerator');

const MAX_GENERATED_REPORTS_PER_BUSINESS = Math.max(
  1,
  parseInt(process.env.MAX_GENERATED_REPORTS_PER_BUSINESS, 10) || 20
);

/**
 * Resolves a relative file_path safely within GENERATED_REPORTS_ROOT.
 * Returns null if missing or outside the allowed root.
 */
function resolveSafeStoragePath(storedFilePath) {
  if (!storedFilePath) return null;
  const cleanRel = String(storedFilePath).replace(/^\/+/, '');
  const resolved = path.resolve(GENERATED_REPORTS_ROOT, cleanRel);
  const rootWithSep = GENERATED_REPORTS_ROOT.endsWith(path.sep)
    ? GENERATED_REPORTS_ROOT
    : GENERATED_REPORTS_ROOT + path.sep;
  if (!resolved.startsWith(rootWithSep)) {
    return null;
  }
  return resolved;
}

/**
 * Deletes an orphaned generated PDF file safely from disk without throwing on ENOENT.
 */
async function deleteStoredPdfFile(storedFilePath) {
  const absPath = resolveSafeStoragePath(storedFilePath);
  if (!absPath) return false;
  let removed = false;
  try {
    await fs.promises.unlink(absPath);
    removed = true;
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.warn(
        `[ReportRetention] Failed to unlink PDF "${absPath}": ${err.message}`
      );
    }
  }
  return removed;
}

/**
 * Enforces the maximum generated reports retention limit separately per business.
 *
 * When the count of persisted report records for `businessId` exceeds `limit` (default 20),
 * deletes the oldest finished record(s) (never deleting active Pending/Processing jobs or
 * `preserveJobId`) and removes their associated PDF file(s) from server storage.
 */
async function pruneExcessGeneratedReportsForBusiness(
  businessId,
  { limit = MAX_GENERATED_REPORTS_PER_BUSINESS, preserveJobId = null } = {}
) {
  const cleanBizId = businessId != null ? String(businessId).trim() : '';
  if (!cleanBizId) {
    return { deletedCount: 0, deletedIds: [], deletedFiles: [] };
  }

  const maxLimit = Math.max(1, parseInt(limit, 10) || MAX_GENERATED_REPORTS_PER_BUSINESS);
  const preserveIdNum = preserveJobId != null ? Number(preserveJobId) : null;

  const conn = await db.getConnection();
  let deletedRows = [];
  let deletedIds = [];

  try {
    await conn.beginTransaction();

    // Lock only rows belonging to this specific business_id so concurrent businesses never block
    const [rows] = await conn.query(
      `SELECT id, status, file_path, created_at
         FROM report_generation_jobs
        WHERE business_id = ?
        ORDER BY created_at DESC, id DESC
        FOR UPDATE`,
      [cleanBizId]
    );

    if (!rows || rows.length <= maxLimit) {
      await conn.commit();
      return { deletedCount: 0, deletedIds: [], deletedFiles: [] };
    }

    const excessNeeded = rows.length - maxLimit;
    const toDelete = [];
    const toDeleteIdSet = new Set();

    // Walk from oldest row to newest, picking oldest deletable (non-active, non-preserved) rows
    for (let i = rows.length - 1; i >= 0 && toDelete.length < excessNeeded; i--) {
      const row = rows[i];
      const rowId = Number(row.id);
      if (preserveIdNum && rowId === preserveIdNum) continue;
      if (row.status === 'Pending' || row.status === 'Processing') continue;
      toDelete.push(row);
      toDeleteIdSet.add(rowId);
    }

    if (toDelete.length === 0) {
      await conn.commit();
      return { deletedCount: 0, deletedIds: [], deletedFiles: [] };
    }

    deletedIds = toDelete.map((r) => Number(r.id));
    const placeholders = deletedIds.map(() => '?').join(',');
    await conn.query(
      `DELETE FROM report_generation_jobs
        WHERE business_id = ?
          AND id IN (${placeholders})`,
      [cleanBizId, ...deletedIds]
    );

    // Defensive check: ensure no remaining record for this business still points to the same file_path
    const remainingFilePaths = new Set(
      rows
        .filter((r) => !toDeleteIdSet.has(Number(r.id)) && r.file_path)
        .map((r) => String(r.file_path))
    );

    deletedRows = toDelete.filter(
      (r) => r.file_path && !remainingFilePaths.has(String(r.file_path))
    );

    await conn.commit();
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      // ignore rollback error
    }
    throw err;
  } finally {
    conn.release();
  }

  const deletedFiles = [];
  for (const row of deletedRows) {
    const removed = await deleteStoredPdfFile(row.file_path);
    if (removed) {
      deletedFiles.push(row.file_path);
    }
  }

  return {
    deletedCount: deletedIds.length,
    deletedIds,
    deletedFiles,
  };
}

module.exports = {
  MAX_GENERATED_REPORTS_PER_BUSINESS,
  resolveSafeStoragePath,
  deleteStoredPdfFile,
  pruneExcessGeneratedReportsForBusiness,
};
