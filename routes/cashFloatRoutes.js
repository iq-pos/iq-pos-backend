const express = require('express');
const router = express.Router();
const { attachUser } = require('../middleware/attachUser');
const {
  getCashFloatStatus,
  getCurrentShift,
  getUncompletedOrders,
  openShift,
  addTransaction,
  closeShift,
  syncCashFloatBatch,
  getShiftsHistory,
  getShiftDetails,
  getShiftSummary,
  getDailyConsolidated,
  getTerminalShiftReport,
} = require('../controllers/cashFloatController');

// Also parse JSON sent with text/plain Content-Type (e.g. from clients omitting application/json)
router.use(express.json({ type: ['application/json', 'text/plain'] }));
router.use(attachUser);

// Fast status check for login/startup (Primary & Subterminals)
router.get('/status', getCashFloatStatus);

// Active shift details with live dynamic totals
router.get('/current', getCurrentShift);

// Pre-close check for uncompleted Pending/KitchenIn orders by Dine-In & Takeaway
router.get('/uncompleted-orders', getUncompletedOrders);

// Shift lifecycle & movements (Primary Terminal only)
router.post('/open', openShift);
router.post('/transaction', addTransaction);
router.post('/close', closeShift);
router.post('/sync-batch', syncCashFloatBatch);

// History, single shift details, thermal slip summary, daily consolidated & terminal report
router.get('/shifts', getShiftsHistory);
router.get('/shifts/:id', getShiftDetails);
router.get('/summary/:id', getShiftSummary);
router.get('/daily-consolidated', getDailyConsolidated);
router.get('/terminal-report', getTerminalShiftReport);

module.exports = router;

