/**
 * Verification script for multi-report background generation & /generated/:id/data:
 *   1. TodayReportGenerationJob writes PDFs for today, products, category, and hourly
 *      without creating any backend `.data.json` companion files.
 *   2. GET /api/reports/today/generated/:id/data computes and serves report JSON cleanly
 *      for all 4 report types without storing JSON on backend disk.
 *   3. Cross-business access is rejected with 404.
 *   4. reportRetentionService.deleteStoredPdfFile removes the PDF cleanly.
 *
 * Uses isolated business_id = '996' and cleans up all test DB rows and storage files.
 */
require('dotenv').config();
const assert = require('assert');
const fs = require('fs');
const db = require('../config/db');
const { TodayReportGenerationJob } = require('../jobs/TodayReportGenerationJob');
const { getGeneratedReportData } = require('../controllers/todayReportController');
const {
  resolveSafeStoragePath,
  deleteStoredPdfFile,
} = require('../services/reportRetentionService');

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

async function main() {
  const BIZ = '996';
  const startDate = '2026-01-01';
  const endDate = '2026-01-15';
  const generatedFilePaths = [];

  async function cleanup() {
    for (const filePath of generatedFilePaths) {
      await deleteStoredPdfFile(filePath).catch(() => {});
    }
    await db.execute('DELETE FROM report_generation_jobs WHERE business_id = ?', [BIZ]);
    await db.execute('DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE business_id = ?)', [BIZ]);
    await db.execute('DELETE FROM orders WHERE business_id = ?', [BIZ]);
  }

  await cleanup();

  try {
    // Seed 2 orders + items in the 15-day window
    const [o1] = await db.execute(
      `INSERT INTO orders
         (order_number, business_id, subtotal, discount_amount, tax_percentage, tax_amount,
          grand_total, original_amount, round_off_amount, payable_amount,
          payment_method, payment_status, order_status, order_type, created_at)
       VALUES
         ('RPT-DATA-1', ?, 100.00, 0.00, 10.0, 10.00, 110.00, 110.00, 0.00, 110.00, 'Cash', 'Paid', 'Completed', 'Takeaway', '2026-01-02 10:00:00')`,
      [BIZ]
    );
    const [o2] = await db.execute(
      `INSERT INTO orders
         (order_number, business_id, subtotal, discount_amount, tax_percentage, tax_amount,
          grand_total, original_amount, round_off_amount, payable_amount,
          payment_method, payment_status, order_status, order_type, created_at)
       VALUES
         ('RPT-DATA-2', ?, 200.00, 0.00, 10.0, 20.00, 220.00, 220.00, 0.00, 220.00, 'Card', 'Paid', 'Completed', 'Dine-In', '2026-01-14 15:30:00')`,
      [BIZ]
    );

    await db.execute(
      `INSERT INTO order_items (order_id, product_id, product_name, quantity, price, total)
       VALUES (?, NULL, 'Sample Espresso', 1, 100.00, 100.00),
              (?, NULL, 'Sample Latte', 2, 100.00, 200.00)`,
      [o1.insertId, o2.insertId]
    );

    const reportTypes = ['today', 'products', 'category', 'hourly'];
    let lastJobId = null;

    for (const reportType of reportTypes) {
      const [insertJob] = await db.execute(
        `INSERT INTO report_generation_jobs
           (business_id, user_id, generated_by_name, report_type, report_name, filters, filter_hash, status, progress)
         VALUES (?, 1, 'Tester', ?, ?, ?, ?, 'Pending', 0)`,
        [
          BIZ,
          reportType,
          `${reportType} Report (15d)`,
          JSON.stringify({ reportType, startDate, endDate }),
          `hash_test_996_${reportType}`,
        ]
      );
      const reportJobId = insertJob.insertId;
      lastJobId = reportJobId;

      const job = new TodayReportGenerationJob();
      await job.run({
        reportJobId,
        businessId: BIZ,
        userId: 1,
        generatedByName: 'Tester',
        reportType,
        startDate,
        endDate,
      });

      const [rows] = await db.execute(
        'SELECT * FROM report_generation_jobs WHERE id = ?',
        [reportJobId]
      );
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].status, 'Completed');
      assert(rows[0].file_path, `Job (${reportType}) should persist file_path`);
      const filePath = rows[0].file_path;
      generatedFilePaths.push(filePath);

      const absPdf = resolveSafeStoragePath(filePath);
      const absData = `${absPdf}.data.json`;
      assert(fs.existsSync(absPdf), `PDF should exist at ${absPdf}`);
      assert(!fs.existsSync(absData), `Backend must NOT create companion .data.json at ${absData}`);

      const res = mockRes();
      await getGeneratedReportData(
        { user: { business_id: BIZ, id: 1, username: 'Tester' }, params: { id: String(reportJobId) } },
        res
      );
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.job_id, reportJobId);
      assert.strictEqual(res.body.report_type, reportType);
      assert.strictEqual(res.body.start_date, startDate);
      assert.strictEqual(res.body.end_date, endDate);
      assert(res.body.data && res.body.data.summary, `${reportType} response must include data.summary`);

      if (reportType === 'today') {
        assert.strictEqual(Number(res.body.data.summary.gross_sales), 330);
      } else if (reportType === 'products' || reportType === 'category') {
        assert(Array.isArray(res.body.data.categories), `${reportType} must include categories array`);
      } else if (reportType === 'hourly') {
        assert(Array.isArray(res.body.data.hours), 'hourly must include hours array');
        assert.strictEqual(res.body.data.hours.length, 2);
      }

      assert(!fs.existsSync(absData), `getGeneratedReportData (${reportType}) must NOT write .data.json`);
    }

    // Cross-business isolation check
    const resOther = mockRes();
    await getGeneratedReportData(
      { user: { business_id: '995', id: 2, username: 'Other' }, params: { id: String(lastJobId) } },
      resOther
    );
    assert.strictEqual(resOther.statusCode, 404);

    // Retention cleanup removes backend PDF cleanly
    for (const filePath of generatedFilePaths) {
      const absPdf = resolveSafeStoragePath(filePath);
      const removed = await deleteStoredPdfFile(filePath);
      assert.strictEqual(removed, true);
      assert(!fs.existsSync(absPdf), 'PDF should be removed by deleteStoredPdfFile');
    }
    generatedFilePaths.length = 0;

    console.log('✅ All multi-report backend checks passed without .data.json!');
  } finally {
    await cleanup();
    await db.end();
  }
}

main().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
