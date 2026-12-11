const express = require('express');
const router = express.Router();
const {
  getAnalyticsData,
  seedSampleData,
  getProductAnalysis,
  getCategoryAnalysis,
  createReportJob,
  getLatestReportJob,
  getReportJobStatus,
  downloadReportPdf,
} = require('../controllers/analyticsController');

router.get('/', getAnalyticsData);
router.get('/product-analysis', getProductAnalysis);
router.get('/category-analysis', getCategoryAnalysis);
router.post('/seed', seedSampleData);

// Background report jobs
router.post('/report-jobs', createReportJob);
router.get('/report-jobs/latest', getLatestReportJob);
router.get('/report-jobs/:id', getReportJobStatus);
router.get('/report-jobs/:id/download', downloadReportPdf);

module.exports = router;
