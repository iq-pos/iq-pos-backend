const express = require('express');
const router  = express.Router();
const { attachUser } = require('../middleware/attachUser');
const {
  createOrder,
  createTakeawayOrder,
  getOrders,
  getOrderStats,
  getPendingEmergencyTrainOrders,
  deleteCancelledOrders,
  deleteOrderById,
  getOrderById,
  getActiveOrderByTable,
  appendItemsToTableOrder,
  updateOrderStatus,
  claimKitchenPrint,
  claimKitchenBatch,
  settleKitchenBatch,
  getKitchenPending,
  getRefundableOrder,
  processRefund,
  getOrderRefunds,
} = require('../controllers/orderController');
const { getCustomerOrders } = require('../controllers/customerController');
const {
  syncOrdersBatch,
  verifyOfflineOrdersSync,
  resolveSyncConflict,
} = require('../services/offlineSyncService');

// Optional, not required: these routes have always accepted anonymous calls and
// some POS screens still make them. When a token is present the order records
// who placed it; when it is not, the order still saves.
router.use(attachUser);

router.post('/',                      createOrder);
router.get('/',                       getOrders);
router.get('/smart-ordering',         getOrders);
router.get('/customer-history',       getCustomerOrders);
router.get('/stats',                  getOrderStats);
router.get('/pending-train',          getPendingEmergencyTrainOrders);
router.post('/sync-batch',              syncOrdersBatch);
router.post('/verify-sync',             verifyOfflineOrdersSync);
router.post('/resolve-sync-conflict',   resolveSyncConflict);
router.delete('/cancelled',           deleteCancelledOrders);

// Active Table Order routes for Smart Ordering
router.get('/active-table/:tableId',  getActiveOrderByTable);
router.post('/append-table/:tableId', appendItemsToTableOrder);
router.post('/takeaway',              createTakeawayOrder);

router.get('/:id',                    getOrderById);
router.delete('/:id',                 deleteOrderById);
router.put('/:id/status',             updateOrderStatus);
router.post('/:id/kitchen-print',     claimKitchenPrint);

// Refund routes
router.get('/:id/refundable',         getRefundableOrder);
router.post('/:id/refund',            express.text({ type: 'text/*' }), processRefund);
router.get('/:id/refunds',            getOrderRefunds);

// Incremental Kitchen In. Registered before the bare '/:id' patterns would
// matter — Express matches in order and these are all longer paths, so the
// grouping here is for reading, not for routing.
router.get('/:id/kitchen-pending',            getKitchenPending);
router.post('/:id/kitchen-batch',             claimKitchenBatch);
router.post('/:id/kitchen-batch/:batchId/settle', settleKitchenBatch);

module.exports = router;
