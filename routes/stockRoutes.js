const express = require('express');
const router = express.Router();
const {
  getStocks,
  validateStocks,
  upsertStock,
} = require('../controllers/stockController');

router.get('/', getStocks);
router.post('/validate', validateStocks);
router.put('/', upsertStock);
router.patch('/adjust', upsertStock);

module.exports = router;
