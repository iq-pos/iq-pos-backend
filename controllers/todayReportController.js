const fs = require('fs');
const path = require('path');
const {
  createOrReuseReportJob,
  listReportJobs,
  getReportJobById,
  getRawReportJobById,
  retryReportJob,
  resolveVerifiedReportFilePath,
} = require('../services/reportGenerationService');
const {
  resolveTargetDateRange,
  calculateTodaysReportData,
  calculateProductReportData,
  calculateCategoryReportData,
  calculateHourlyReportData,
} = require('../services/reportCalculationService');

function resolveAuthorizedScope(req) {
  const tokenBiz = req.user?.business_id != null ? String(req.user.business_id).trim() : '';
  const reqBiz = req.businessId != null ? String(req.businessId).trim() : '';
  if (!tokenBiz) {
    return { errorStatus: 401, message: 'Authenticated user business context is required.' };
  }
  if (reqBiz && reqBiz !== tokenBiz) {
    return { errorStatus: 403, message: 'Access denied for the requested business.' };
  }
  return {
    businessId: tokenBiz,
    locationId: req.locationId || null,
    allowedLocationIds: Array.isArray(req.allowedLocationIds) ? req.allowedLocationIds : null,
    locationName: req.location?.name || (req.locationScope === 'all' ? 'All Locations' : null),
    isStaff: Boolean(req.user && req.user.role === 'Staff'),
    userId: req.user?.id != null ? Number(req.user.id) : null,
    username: req.user?.username || null,
  };
}

function parsePositiveIntId(rawId) {
  const num = Number(rawId);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

/**
 * POST /api/reports/today/generate
 * Creates or reuses a Sidequest background report job for date ranges > 10 days.
 */
async function generateBackgroundReport(req, res) {
  try {
    const scope = resolveAuthorizedScope(req);
    if (scope.errorStatus) {
      return res.status(scope.errorStatus).json({ success: false, message: scope.message });
    }

    const body = req.body || {};
    const startDate = body.startDate || body.start_date;
    const endDate = body.endDate || body.end_date;
    const reportType = body.report_type || body.reportType || 'today';
    const filters = body.filters || {};

    if (!startDate || !endDate) {
      return res.status(400).json({
        success: false,
        message: 'startDate and endDate are required (YYYY-MM-DD).',
      });
    }

    const result = await createOrReuseReportJob({
      businessId: scope.businessId,
      locationId: scope.locationId,
      allowedLocationIds: scope.allowedLocationIds,
      locationName: scope.locationName,
      userId: scope.userId,
      fallbackUserName: scope.username,
      reportType,
      startDate,
      endDate,
      filters,
    });

    const statusCode = result.deduplicated ? 200 : 202;
    const message =
      result.reason === 'existing_valid_pdf'
        ? 'An up-to-date PDF report already exists for this date range.'
        : result.reason === 'already_in_progress'
          ? 'This report is already being generated in the background.'
          : 'Report generation started in the background.';

    return res.status(statusCode).json({
      success: true,
      deduplicated: result.deduplicated,
      reason: result.reason,
      message,
      job: result.job,
    });
  } catch (error) {
    const code = error.statusCode || 500;
    if (code >= 500) {
      console.error('generateBackgroundReport error:', error);
      return res.status(code).json({
        success: false,
        code: error.code || undefined,
        message: 'Something went wrong. Please check the internet connection and try again.',
      });
    }
    return res.status(code).json({
      success: false,
      code: error.code || undefined,
      message: error.message || 'Failed to schedule background report generation.',
    });
  }
}

/**
 * GET /api/reports/today/generated
 * Paginated list of generated report jobs + active Pending/Processing jobs for current business.
 */
async function listGeneratedReports(req, res) {
  try {
    const scope = resolveAuthorizedScope(req);
    if (scope.errorStatus) {
      return res.status(scope.errorStatus).json({ success: false, message: scope.message });
    }

    const reportType = req.query.report_type || req.query.reportType || null;
    const status = req.query.status || null;
    const page = req.query.page || 1;
    const pageSize = req.query.pageSize || req.query.limit || 10;

    const data = await listReportJobs({
      businessId: scope.businessId,
      locationId: scope.locationId,
      allowedLocationIds: scope.allowedLocationIds,
      isStaff: scope.isStaff,
      reportType,
      status,
      page,
      pageSize,
    });

    return res.status(200).json({
      success: true,
      ...data,
    });
  } catch (error) {
    console.error('listGeneratedReports error:', error);
    return res.status(500).json({
      success: false,
      message: 'Something went wrong. Please check the internet connection and try again.',
    });
  }
}

/**
 * GET /api/reports/today/generated/:id
 * Returns single generated report job status scoped strictly to authenticated business_id.
 */
async function getGeneratedReportStatus(req, res) {
  try {
    const scope = resolveAuthorizedScope(req);
    if (scope.errorStatus) {
      return res.status(scope.errorStatus).json({ success: false, message: scope.message });
    }

    const jobId = parsePositiveIntId(req.params.id);
    if (!jobId) {
      return res.status(400).json({ success: false, message: 'Invalid report job ID.' });
    }

    const job = await getReportJobById(jobId, scope.businessId, {
      locationId: scope.locationId,
      allowedLocationIds: scope.allowedLocationIds,
      isStaff: scope.isStaff,
    });
    if (!job) {
      return res.status(404).json({ success: false, message: 'Generated report not found.' });
    }

    return res.status(200).json({
      success: true,
      job,
    });
  } catch (error) {
    console.error('getGeneratedReportStatus error:', error);
    return res.status(500).json({
      success: false,
      message: 'Something went wrong. Please check the internet connection and try again.',
    });
  }
}

async function loadVerifiedCompletedReportRow(req) {
  const scope = resolveAuthorizedScope(req);
  if (scope.errorStatus) {
    return { errorStatus: scope.errorStatus, message: scope.message };
  }

  const jobId = parsePositiveIntId(req.params.id);
  if (!jobId) {
    return { errorStatus: 400, message: 'Invalid report job ID.' };
  }

  const row = await getRawReportJobById(jobId, scope.businessId, {
    allowedLocationIds: scope.allowedLocationIds,
    isStaff: scope.isStaff,
  });
  if (!row) {
    return { errorStatus: 404, message: 'Generated report not found.' };
  }

  if (row.status !== 'Completed') {
    return {
      errorStatus: 409,
      message: `Report is currently '${row.status}' and is not ready yet.`,
    };
  }

  const verified = await resolveVerifiedReportFilePath(row.file_path);
  if (!verified) {
    return {
      errorStatus: 404,
      message: 'Generated PDF file is missing on server storage. Please retry generation.',
    };
  }

  return { scope, row, verified };
}

async function streamReportFile(req, res, disposition = 'inline') {
  try {
    const check = await loadVerifiedCompletedReportRow(req);
    if (check.errorStatus) {
      return res.status(check.errorStatus).json({ success: false, message: check.message });
    }
    const { verified } = check;

    const downloadFilename = path.basename(verified.absolutePath).replace(/"/g, '');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${downloadFilename}"`
    );
    res.setHeader('Content-Length', String(verified.size));
    res.setHeader('Cache-Control', 'private, no-store');

    const stream = fs.createReadStream(verified.absolutePath);
    stream.on('error', (err) => {
      console.error('PDF stream error:', err);
      if (!res.headersSent) {
        res.status(500).json({ success: false, message: 'Failed to read PDF file.' });
      } else {
        res.destroy(err);
      }
    });
    return stream.pipe(res);
  } catch (error) {
    console.error('streamReportFile error:', error);
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        message: 'Something went wrong. Please check the internet connection and try again.',
      });
    }
  }
}

/**
 * GET /api/reports/today/generated/:id/data
 * Returns the structured report JSON computed on demand for a completed background job
 * across Today's, Product, Category, and Hourly reports without storing backend JSON files.
 */
async function getGeneratedReportData(req, res) {
  try {
    const check = await loadVerifiedCompletedReportRow(req);
    if (check.errorStatus) {
      return res.status(check.errorStatus).json({ success: false, message: check.message });
    }
    const { scope, row } = check;

    let filters = {};
    if (row.filters && typeof row.filters === 'object') {
      filters = row.filters;
    } else if (typeof row.filters === 'string') {
      try {
        filters = JSON.parse(row.filters) || {};
      } catch {
        filters = {};
      }
    }

    const range = resolveTargetDateRange({
      startDate: filters.startDate,
      endDate: filters.endDate,
    });
    if (!range) {
      return res.status(404).json({
        success: false,
        message: 'Report date range metadata unavailable.',
      });
    }

    const jobLocOpts = {
      locationId: row.location_id != null ? Number(row.location_id) : (filters.locationId || null),
      allowedLocationIds: Array.isArray(filters.allowedLocationIds)
        ? filters.allowedLocationIds
        : scope.allowedLocationIds,
    };

    let reportData = null;
    if (row.report_type === 'products') {
      reportData = await calculateProductReportData(scope.businessId, range, jobLocOpts);
    } else if (row.report_type === 'category') {
      reportData = await calculateCategoryReportData(scope.businessId, range, jobLocOpts);
    } else if (row.report_type === 'hourly') {
      reportData = await calculateHourlyReportData(scope.businessId, range, jobLocOpts);
    } else {
      reportData = await calculateTodaysReportData(scope.businessId, range, jobLocOpts);
    }

    return res.status(200).json({
      success: true,
      job_id: Number(row.id),
      report_type: row.report_type,
      start_date: filters.startDate || reportData?.startDate || null,
      end_date: filters.endDate || reportData?.endDate || null,
      completed_at: row.completed_at,
      data: reportData,
    });
  } catch (error) {
    console.error('getGeneratedReportData error:', error);
    return res.status(500).json({
      success: false,
      message: 'Something went wrong. Please check the internet connection and try again.',
    });
  }
}

async function viewGeneratedReport(req, res) {
  return streamReportFile(req, res, 'inline');
}

async function downloadGeneratedReport(req, res) {
  return streamReportFile(req, res, 'attachment');
}

/**
 * POST /api/reports/today/generated/:id/retry
 * Retries a Failed report job via Sidequest.
 */
async function retryGeneratedReport(req, res) {
  try {
    const scope = resolveAuthorizedScope(req);
    if (scope.errorStatus) {
      return res.status(scope.errorStatus).json({ success: false, message: scope.message });
    }

    const jobId = parsePositiveIntId(req.params.id);
    if (!jobId) {
      return res.status(400).json({ success: false, message: 'Invalid report job ID.' });
    }

    const job = await retryReportJob(
      jobId,
      scope.businessId,
      scope.userId,
      scope.username,
      { allowedLocationIds: scope.allowedLocationIds, isStaff: scope.isStaff }
    );

    return res.status(202).json({
      success: true,
      message: 'Report generation queued for retry.',
      job,
    });
  } catch (error) {
    const code = error.statusCode || 500;
    console.error('retryGeneratedReport error:', error);
    if (code >= 500) {
      return res.status(code).json({
        success: false,
        message: 'Something went wrong. Please check the internet connection and try again.',
      });
    }
    return res.status(code).json({
      success: false,
      message: error.message || 'Failed to retry report generation.',
    });
  }
}

module.exports = {
  generateBackgroundReport,
  listGeneratedReports,
  getGeneratedReportStatus,
  getGeneratedReportData,
  viewGeneratedReport,
  downloadGeneratedReport,
  retryGeneratedReport,
};
