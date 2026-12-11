const express = require('express');
const router = express.Router();
const {
  getSummary,
  getSalesTrend,
  getTopProducts,
  getRecentOrders,
  getCategorySales,
} = require('../controllers/dashboardController');

router.get('/summary',        getSummary);
router.get('/sales-trend',    getSalesTrend);
router.get('/top-products',   getTopProducts);
router.get('/recent-orders',  getRecentOrders);
router.get('/category-sales', getCategorySales);

module.exports = router;

