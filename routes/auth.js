const express = require('express');
const router = express.Router();
const {
  register,
  login,
  validateSession,
  renewLicense,
  registrationStatus,
} = require('../controllers/authController');
const { validateRegister, validateLogin } = require('../middleware/validateAuth');

// POST /api/auth/register — Phase 1, writes the pending customer to Firestore.
router.post('/register', validateRegister, register);

// POST /api/auth/login — Phases 3-5, MySQL first and Firestore only as a fallback.
router.post('/login', validateLogin, login);

// POST / GET /api/auth/validate-session — verifies stored POS user session & password version.
router.post('/validate-session', validateSession);
router.get('/validate-session', validateSession);

// POST /api/auth/renew-license — Phase 6, files a renewal against the customer id.
router.post('/renew-license', renewLicense);

// GET /api/auth/registration/:customerId — polled by the "awaiting approval" screen.
router.get('/registration/:customerId', registrationStatus);

module.exports = router;
