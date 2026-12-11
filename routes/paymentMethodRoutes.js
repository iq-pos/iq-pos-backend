const express = require('express');
const router = express.Router();
const {
  getPaymentMethods,
  addPaymentMethod,
  updatePaymentMethod,
  togglePaymentMethod,
  deletePaymentMethod,
} = require('../controllers/paymentMethodController');

// Public & Customer endpoint: fetches payment methods (supports ?enabled_only=true&channel=pos|smart_ordering)
router.get('/', getPaymentMethods);

// Admin endpoints
router.post('/', addPaymentMethod);
router.put('/:id', updatePaymentMethod);
router.put('/:id/toggle', togglePaymentMethod);
router.patch('/:id/status', togglePaymentMethod);
router.put('/:id/status', togglePaymentMethod);
router.delete('/:id', deletePaymentMethod);

module.exports = router;
