const express = require('express');
const router = express.Router();
const {
  getCustomerSettings,
  registerCustomer,
  loginCustomer,
  getCustomerMe,
  getAllCustomers,
  deleteCustomer,
  lookupCustomerByPhone,
  addCustomer,
  topupCustomerCredits,
  getCustomerCreditTransactions,
  getAllCreditTransactions,
  updateCustomerProfile,
  getCustomerOrders,
  getCustomerLocation,
  updateCustomerLocation,
} = require('../controllers/customerController');

// Customer Public / Session endpoints
router.get('/settings', getCustomerSettings);
router.post('/register', registerCustomer);
router.post('/login', loginCustomer);
router.get('/me', getCustomerMe);
router.get('/location', getCustomerLocation);
router.put('/location', updateCustomerLocation);
router.get('/orders', getCustomerOrders);
router.put('/profile', updateCustomerProfile);
router.put('/:id', updateCustomerProfile);

// POS Fast Customer Lookup & Registration
router.get('/lookup', lookupCustomerByPhone);
router.get('/by-phone/:phone', lookupCustomerByPhone);
router.post('/add', addCustomer);

// Customer Credits Top-Up & Transaction endpoints
router.post('/credits/topup', topupCustomerCredits);
router.get('/credits/transactions', getAllCreditTransactions);
router.get('/credits/all', getAllCreditTransactions);
router.get('/credits/transactions/:customerId', getCustomerCreditTransactions);
router.get('/credits/:customerId', getCustomerCreditTransactions);

// Admin / Management endpoints
router.get('/all', getAllCustomers);
router.delete('/:id', deleteCustomer);

module.exports = router;
