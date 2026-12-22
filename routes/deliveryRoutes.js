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
  viewDeliveryPartnerPassword,
  resetDeliveryPartnerPassword,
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
  getDeliveryOrderRoute,
  assignDeliveryPartner,
  updateDeliveryOrderStatus,
  deleteDeliveryOrder,
  requireDeliveryPartner,
  partnerLogin,
  getPartnerOrders,
  getPartnerOrderById,
  updatePartnerOrderStatus,
} = require('../controllers/deliveryController');

// Public customer storefront delivery config & banners
router.get('/config', getDeliveryPublicConfig);

// Customer Delivery Orders (Customer JWT enforced inside controller)
router.post('/orders', placeDeliveryOrder);
router.get('/my-orders', getCustomerDeliveryOrders);

// Admin & POS Staff Delivery Partners
router.get('/partners', requireAuth, getDeliveryPartners);
router.post('/partners', requireAuth, createDeliveryPartner);
router.put('/partners/:id', requireAuth, updateDeliveryPartner);
router.post('/partners/:id/view-password', requireAuth, viewDeliveryPartnerPassword);
router.post('/partners/:id/reset-password', requireAuth, resetDeliveryPartnerPassword);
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

// Delivery Partner App endpoints (business/location-scoped Partner JWT)
router.post('/partner/login', partnerLogin);
router.get('/partner/orders', requireDeliveryPartner, getPartnerOrders);
router.get('/partner/orders/:id', requireDeliveryPartner, getPartnerOrderById);
router.patch('/partner/orders/:id/status', requireDeliveryPartner, updatePartnerOrderStatus);

// POS Delivery Order Management (no sockets)
router.get('/orders', requireAuth, getPosDeliveryOrders);
router.get('/orders/:id', requireAuth, getDeliveryOrderById);
router.get('/orders/:id/route', requireAuth, getDeliveryOrderRoute);
router.patch('/orders/:id/partner', requireAuth, assignDeliveryPartner);
router.patch('/orders/:id/status', requireAuth, updateDeliveryOrderStatus);
router.delete('/orders/:id', requireAuth, deleteDeliveryOrder);

module.exports = router;
