const express = require('express');
const router = express.Router();
const {
  getStocks,
  validateStocks,
  validateOfflineSyncStocks,
  upsertStock,
} = require('../controllers/stockController');

router.get('/', getStocks);
router.post('/validate', validateStocks);
router.post('/validate-offline-sync', validateOfflineSyncStocks);
router.put('/', upsertStock);
router.patch('/adjust', upsertStock);

module.exports = router;
