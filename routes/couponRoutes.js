const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/requireAuth');
const { requireAdmin } = require('../middleware/requireAdmin');
const {
  getCoupons,
  createCoupon,
  updateCoupon,
  updateCouponStatus,
  deleteCoupon,
  getAvailableCoupons,
  validateCoupon,
} = require('../controllers/couponController');

router.use(requireAuth);

// POS routes (any authenticated staff/admin terminal) — registered ahead of /:id
router.get('/available', getAvailableCoupons);
router.post('/validate', validateCoupon);

// Admin Portal CRUD routes
router.get('/', requireAdmin, getCoupons);
router.post('/', requireAdmin, createCoupon);
router.put('/:id', requireAdmin, updateCoupon);
router.patch('/:id/status', requireAdmin, updateCouponStatus);
router.delete('/:id', requireAdmin, deleteCoupon);

module.exports = router;

