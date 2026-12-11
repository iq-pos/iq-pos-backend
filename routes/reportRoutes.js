const express = require('express');
const router = express.Router();
const { attachUser } = require('../middleware/attachUser');
const {
  getTodaysReport,
  getProductReport,
  getHourlyReport,
} = require('../controllers/reportController');

router.use(attachUser);

router.get('/today', getTodaysReport);
router.get('/products', getProductReport);
router.get('/category', getProductReport);
router.get('/categories', getProductReport);
router.get('/hourly', getHourlyReport);

module.exports = router;

