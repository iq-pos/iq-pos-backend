const fs = require('fs');
const path = require('path');
const { Job } = require('sidequest');
const db = require('../config/db');
const {
  resolveTargetDateRange,
  calculateTodaysReportData,
  calculateProductReportData,
  calculateHourlyReportData,
} = require('../services/reportCalculationService');
const {
  GENERATED_REPORTS_ROOT,
  generateReportPdfToFile,
  getReportTitle,
} = require('../utils/reportPdfGenerator');
const {
  pruneExcessGeneratedReportsForBusiness,
} = require('../services/reportRetentionService');

function sanitizeSegment(raw) {
  return String(raw || 'unknown')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
}

class TodayReportGenerationJob extends Job {
  async updateJobProgress(reportJobId, businessId, progress, fields = {}) {
    const sets = ['progress = ?'];
    const params = [Math.max(0, Math.min(100, Math.round(progress)))];

    for (const [col, val] of Object.entries(fields)) {
      sets.push(`${col} = ?`);
      params.push(val);
    }

    params.push(reportJobId, businessId);
    await db.execute(
      `UPDATE report_generation_jobs
          SET ${sets.join(', ')}
        WHERE id = ? AND business_id = ?`,
      params
    );
  }

  async resolveBusinessContext(businessId, userId, fallbackUserName) {
    let businessName = `Business ${businessId}`;
    let userName = fallbackUserName || 'Admin';

    try {
      const [bizRows] = await db.execute(
        `SELECT company_name FROM businesses WHERE business_id = ? LIMIT 1`,
        [businessId]
      );
      if (bizRows && bizRows[0]?.company_name) {
        businessName = String(bizRows[0].company_name).trim();
      } else {
        const [uBiz] = await db.execute(
          `SELECT company_name FROM users WHERE business_id = ? AND company_name IS NOT NULL LIMIT 1`,
          [businessId]
        );
        if (uBiz && uBiz[0]?.company_name) {
          businessName = String(uBiz[0].company_name).trim();
        }
      }
    } catch {
      // ignore fallback name lookup failure
    }

    if (userId) {
      try {
        const [uRows] = await db.execute(
          `SELECT COALESCE(NULLIF(TRIM(username), ''), NULLIF(TRIM(owner_name), ''), 'Admin') AS display_name
             FROM users
            WHERE id = ? AND business_id = ?
            LIMIT 1`,
          [userId, businessId]
        );
        if (uRows && uRows[0]?.display_name) {
          userName = String(uRows[0].display_name).trim();
        }
      } catch {
        // ignore user name lookup failure
      }
    }

    return { businessName, userName };
  }

  async run(payload) {
    const {
      reportJobId,
      businessId,
      locationId = null,
      allowedLocationIds = null,
      locationName = null,
      userId = null,
      generatedByName = 'Admin',
      reportType = 'today',
      startDate,
      endDate,
    } = payload || {};

    if (!reportJobId || !businessId || !startDate || !endDate) {
      return this.fail('Missing required report generation job payload fields.');
    }

    const range = resolveTargetDateRange({ startDate, endDate });
    if (!range) {
      await this.updateJobProgress(reportJobId, businessId, 0, {
        status: 'Failed',
        error_message: 'Invalid date range supplied to background job.',
      });
      return this.fail('Invalid date range supplied to background job.');
    }

    const [[jobRow]] = await db.execute(
      `SELECT id, status, file_path
         FROM report_generation_jobs
        WHERE id = ? AND business_id = ?
        LIMIT 1`,
      [reportJobId, businessId]
    );

    if (!jobRow) {
      return this.fail(`Report generation job #${reportJobId} not found for business ${businessId}.`);
    }

    let lastSavedProgress = 5;
    try {
      await this.updateJobProgress(reportJobId, businessId, 5, {
        status: 'Processing',
        sidequest_job_id: this.id || null,
        error_message: null,
      });

      const { businessName, userName } = await this.resolveBusinessContext(
        businessId,
        userId,
        generatedByName
      );

      await this.updateJobProgress(reportJobId, businessId, 12);
      lastSavedProgress = 12;

      const onCalcProgress = async (pct) => {
        // Scale 10..65% calculator progress to 15..70% overall progress
        const mapped = Math.min(70, Math.max(15, Math.round(10 + pct * 0.85)));
        if (mapped - lastSavedProgress >= 5 || mapped >= 70) {
          lastSavedProgress = mapped;
          await this.updateJobProgress(reportJobId, businessId, mapped);
        }
      };

      const calcOptions = {
        locationId,
        allowedLocationIds,
        onProgress: onCalcProgress,
        abortSignal: this.abortSignal,
      };

      let reportData;
      if (reportType === 'products' || reportType === 'category') {
        reportData = await calculateProductReportData(businessId, range, calcOptions);
      } else if (reportType === 'hourly') {
        reportData = await calculateHourlyReportData(businessId, range, calcOptions);
      } else {
        reportData = await calculateTodaysReportData(businessId, range, calcOptions);
      }

      if (this.abortSignal?.aborted) {
        throw new Error('Job aborted before PDF rendering.');
      }

      await this.updateJobProgress(reportJobId, businessId, 78);

      const now = new Date();
      const yyyy = String(now.getFullYear());
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const safeBiz = sanitizeSegment(businessId);
      const safeLoc = locationId ? `loc_${sanitizeSegment(locationId)}` : 'loc_all';
      const safeType = sanitizeSegment(reportType);
      const fileName = `${safeType}_report_${safeLoc}_${range.startDate}_to_${range.endDate}_job_${reportJobId}.pdf`;
      const relativeFilePath = path
        .join(`business_${safeBiz}`, safeLoc, yyyy, mm, fileName)
        .replace(/\\/g, '/');
      const absoluteFilePath = path.resolve(GENERATED_REPORTS_ROOT, relativeFilePath);

      await this.updateJobProgress(reportJobId, businessId, 86);

      let resolvedLocLabel = locationName || (locationId ? `Location #${locationId}` : 'All Locations');
      if (locationId && !locationName) {
        try {
          const [locRows] = await db.execute('SELECT name FROM locations WHERE id = ? LIMIT 1', [locationId]);
          if (locRows[0]?.name) resolvedLocLabel = String(locRows[0].name).trim();
        } catch (_) {}
      }

      const fileSize = await generateReportPdfToFile({
        reportType,
        data: reportData,
        outputFilePath: absoluteFilePath,
        meta: {
          reportJobId,
          businessName,
          locationName: resolvedLocLabel,
          reportType,
          title: getReportTitle(reportType),
          rangeLabel: `${range.startDate} to ${range.endDate}`,
          statusLabel:
            reportData?.summary?.status ||
            (reportType === 'today' ? 'Closed' : 'Generated'),
          generatedByName: userName,
          generatedAt: now,
        },
      });

      const stat = await fs.promises.stat(absoluteFilePath);
      if (!stat || stat.size <= 0) {
        throw new Error('Generated PDF failed post-write file verification.');
      }

      await db.execute(
        `UPDATE report_generation_jobs
            SET status = 'Completed',
                progress = 100,
                file_path = ?,
                error_message = NULL,
                completed_at = NOW()
          WHERE id = ? AND business_id = ?`,
        [relativeFilePath, reportJobId, businessId]
      );

      // Maintain at most 20 latest generated reports per business (row + PDF file)
      try {
        await pruneExcessGeneratedReportsForBusiness(businessId, {
          preserveJobId: reportJobId,
        });
      } catch (pruneErr) {
        console.error(
          `[ReportRetention] Failed to prune old reports for business ${businessId}:`,
          pruneErr.message
        );
      }

      return {
        reportJobId,
        businessId,
        reportType,
        filePath: relativeFilePath,
        fileSize,
      };
    } catch (err) {
      const msg = err?.message || 'Report generation failed unexpectedly.';
      const attempt = Number(this.attempt || 1);
      const maxAttempts = Number(this.max_attempts || 3);
      const isFinalAttempt = attempt >= maxAttempts;

      try {
        await db.execute(
          `UPDATE report_generation_jobs
              SET status = ?,
                  error_message = ?
            WHERE id = ? AND business_id = ?`,
          [
            isFinalAttempt ? 'Failed' : 'Pending',
            isFinalAttempt
              ? msg.slice(0, 1000)
              : `Attempt ${attempt}/${maxAttempts} failed (${msg.slice(0, 400)}); scheduled retry.`,
            reportJobId,
            businessId,
          ]
        );
      } catch (dbErr) {
        console.error('Failed to persist job error state:', dbErr.message);
      }

      if (isFinalAttempt) {
        return this.fail(err);
      }
      return this.retry(err);
    }
  }
}

module.exports = {
  TodayReportGenerationJob,
};
