const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const {
  generateBackgroundReport,
  listGeneratedReports,
  getGeneratedReportStatus,
  getGeneratedReportData,
  viewGeneratedReport,
  downloadGeneratedReport,
  retryGeneratedReport,
} = require('../controllers/todayReportController');

const router = express.Router();

// All generated report background APIs require an authenticated JWT matching X-Business-Id
router.use(requireAuth);

router.post('/generate', generateBackgroundReport);
router.get('/generated', listGeneratedReports);
router.get('/generated/:id', getGeneratedReportStatus);
router.get('/generated/:id/data', getGeneratedReportData);
router.get('/generated/:id/view', viewGeneratedReport);
router.get('/generated/:id/download', downloadGeneratedReport);
router.post('/generated/:id/retry', retryGeneratedReport);

module.exports = router;
