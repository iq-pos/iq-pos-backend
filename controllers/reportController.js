const {
  resolveTargetDateRange,
  calculateTodaysReportData,
  calculateProductReportData,
  calculateHourlyReportData,
} = require('../services/reportCalculationService');

function resolveBusinessId(req) {
  const b =
    (req.user && req.user.business_id) ||
    req.headers['x-business-id'] ||
    req.headers['business-id'] ||
    req.headers['business_id'] ||
    req.query.business_id ||
    req.query.businessId;
  return b ? String(b).trim() : null;
}

/**
 * Shared request validator and dispatcher for report endpoints so query parsing,
 * business scoping, and error formatting stay consistent across reports.
 */
async function executeReportRequest(req, res, calculator, failureMessage) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const range = resolveTargetDateRange(req.query);
    if (!range) {
      return res.status(400).json({
        success: false,
        message: 'Date parameters must use YYYY-MM-DD format.',
      });
    }

    const locOpts = {
      locationId: req.locationId || null,
      allowedLocationIds: Array.isArray(req.allowedLocationIds) ? req.allowedLocationIds : null,
      locationName: req.location?.name || (req.locationScope === 'all' ? 'All Locations' : null),
    };
    const payload = await calculator(businessId, range, locOpts);
    return res.status(200).json({
      ...payload,
      business_id: businessId,
      location_id: req.locationId ?? null,
    });
  } catch (error) {
    console.error(`${failureMessage}:`, error);
    return res.status(500).json({
      success: false,
      message: `${failureMessage}.`,
      error: error.message,
    });
  }
}

/**
 * GET /api/reports/today
 *
 * Returns Today's Report in the exact Shift History Z-Report summary payload format,
 * aggregating all completed sales, completed refunds, and cash float movements
 * for the target date or date range across all terminals and shifts WITHOUT shift-based filtering.
 */
async function getTodaysReport(req, res) {
  return executeReportRequest(
    req,
    res,
    calculateTodaysReportData,
    "Failed to generate Today's Report"
  );
}

/**
 * GET /api/reports/products
 *
 * Returns product-wise sales grouped by category (also consumed by Category Report).
 */
async function getProductReport(req, res) {
  return executeReportRequest(
    req,
    res,
    calculateProductReportData,
    'Failed to generate Product Report'
  );
}

/**
 * GET /api/reports/hourly
 *
 * Returns hourly sales breakdown (only hours with recorded sales activity).
 */
async function getHourlyReport(req, res) {
  return executeReportRequest(
    req,
    res,
    calculateHourlyReportData,
    'Failed to generate Hourly Report'
  );
}

module.exports = {
  getTodaysReport,
  getProductReport,
  getHourlyReport,
};
