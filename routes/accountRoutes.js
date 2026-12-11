const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
require('dotenv').config();
const {
  getAccount,
  updateAccount,
  changePassword,
  getBusinessModules,
  updateBusinessModules,
} = require('../controllers/accountController');
const { requireAuth } = require('../middleware/requireAuth');
const {
  validateAccountUpdate,
  validatePasswordChange,
} = require('../middleware/validateAccount');

// Middleware for modules route: supports JWT Bearer token OR public business_id query/header
function authenticateModules(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme === 'Bearer' && token) {
    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      req.user = {
        id: payload.id,
        business_id: payload.business_id,
        username: payload.username,
        role: payload.role,
      };
      return next();
    } catch (_) {
      // If token invalid, still check if business_id is passed as fallback
    }
  }

  const queryBiz = req.query.business_id || req.headers['x-business-id'];
  if (queryBiz) {
    return next();
  }

  return res.status(401).json({
    success: false,
    message: 'Authentication or business_id required.',
  });
}

// GET /api/account/modules (Accessible with token or business_id during startup validation)
router.get('/modules', authenticateModules, getBusinessModules);

// Protected routes (strict authentication required for all sensitive account operations)
router.use(requireAuth);

// GET /api/account
router.get('/', getAccount);

// PUT /api/account
router.put('/', validateAccountUpdate, updateAccount);

// PUT /api/account/password
router.put('/password', validatePasswordChange, changePassword);

// PUT /api/account/modules
router.put('/modules', updateBusinessModules);
router.post('/modules', updateBusinessModules);

module.exports = router;
