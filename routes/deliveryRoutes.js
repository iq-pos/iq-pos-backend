const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/requireAuth');
const {
  upload,
  handleDeliveryUploadError,
  getDeliveryPublicConfig,
  placeDeliveryOrder,
  getCustomerDeliveryOrders,
  getDeliveryPartners,
  createDeliveryPartner,
  updateDeliveryPartner,
  toggleDeliveryPartnerStatus,
  deleteDeliveryPartner,
  getAdminDeliveryConfig,
  saveAdminDeliveryConfig,
  uploadDeliveryLogo,
  deleteDeliveryLogo,
  getAdminDeliveryBanners,
  uploadDeliveryBanner,
  updateDeliveryBanner,
  toggleDeliveryBanner,
  deleteDeliveryBanner,
  getPosDeliveryOrders,
  getDeliveryOrderById,
  assignDeliveryPartner,
  updateDeliveryOrderStatus,
  deleteDeliveryOrder,
  getDeliveryPartnerContext,
  loginDeliveryPartner,
  getDeliveryPartnerMe,
  getDeliveryPartnerOrders,
  getDeliveryPartnerOrderById,
} = require('../controllers/deliveryController');

// Public customer storefront delivery config & banners
router.get('/config', getDeliveryPublicConfig);

// Delivery Partner Portal endpoints (JWT-authenticated delivery partner, no sockets)
router.get('/partner/context', getDeliveryPartnerContext);
router.post('/partner/login', loginDeliveryPartner);
router.get('/partner/me', getDeliveryPartnerMe);
router.get('/partner/orders', getDeliveryPartnerOrders);
router.get('/partner/orders/:id', getDeliveryPartnerOrderById);

// Customer Delivery Orders (Customer JWT enforced inside controller)
router.post('/orders', placeDeliveryOrder);
router.get('/my-orders', getCustomerDeliveryOrders);

// Admin & POS Staff Delivery Partners
router.get('/partners', requireAuth, getDeliveryPartners);
router.post('/partners', requireAuth, createDeliveryPartner);
router.put('/partners/:id', requireAuth, updateDeliveryPartner);
router.patch('/partners/:id/status', requireAuth, toggleDeliveryPartnerStatus);
router.delete('/partners/:id', requireAuth, deleteDeliveryPartner);

// Admin Delivery Configuration & Banners (logo + banners only)
router.get('/admin/config', requireAuth, getAdminDeliveryConfig);
router.post('/admin/config', requireAuth, saveAdminDeliveryConfig);
router.post('/admin/logo', requireAuth, upload.single('image'), handleDeliveryUploadError, uploadDeliveryLogo);
router.delete('/admin/logo', requireAuth, deleteDeliveryLogo);

router.get('/admin/banners', requireAuth, getAdminDeliveryBanners);
router.post('/admin/banners', requireAuth, upload.single('image'), handleDeliveryUploadError, uploadDeliveryBanner);
router.put('/admin/banners/:id', requireAuth, updateDeliveryBanner);
router.patch('/admin/banners/:id/toggle', requireAuth, toggleDeliveryBanner);
router.delete('/admin/banners/:id', requireAuth, deleteDeliveryBanner);

// POS Delivery Order Management (no sockets)
router.get('/orders', requireAuth, getPosDeliveryOrders);
router.get('/orders/:id', requireAuth, getDeliveryOrderById);
router.patch('/orders/:id/partner', requireAuth, assignDeliveryPartner);
router.patch('/orders/:id/status', requireAuth, updateDeliveryOrderStatus);
router.delete('/orders/:id', requireAuth, deleteDeliveryOrder);

module.exports = router;
