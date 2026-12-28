const express = require('express');
const router = express.Router();
const {
  registerSuperAdmin,
  loginSuperAdmin,
  getDashboardOverview,
  getBusinesses,
  getBusinessById,
  updateBusinessStatus,
  updateBusinessModules,
  updateBusinessRenewal,
} = require('../controllers/superAdminController');
const { requireSuperAdmin } = require('../middleware/superAdminMiddleware');

const {
  getAllEmailConfigs,
  getEmailConfig,
  saveEmailConfig,
  initiateOAuth,
  handleOAuthCallback,
  testEmailConfig,
} = require('../controllers/emailSenderController');
const {
  getTerminalBusinesses,
  getBusinessTerminals,
  approveTerminal,
  rejectTerminal,
} = require('../controllers/superAdminTerminalController');
const {
  listEnquiries,
  getEnquiry,
  updateEnquiry,
  exportEnquiries,
} = require('../controllers/enquiryController');

// Public routes
router.post('/register', registerSuperAdmin);
router.post('/login', loginSuperAdmin);

// OAuth routes (initiate and Google callback)
router.get('/email-settings/oauth/connect', initiateOAuth);
router.get('/email-settings/oauth/callback', handleOAuthCallback);

// Protected routes (Super Admin only)
router.get('/overview', requireSuperAdmin, getDashboardOverview);
router.get('/businesses', requireSuperAdmin, getBusinesses);
router.get('/businesses/:id', requireSuperAdmin, getBusinessById);
router.patch('/businesses/:id/status', requireSuperAdmin, updateBusinessStatus);
router.patch('/businesses/:id/modules', requireSuperAdmin, updateBusinessModules);
router.patch('/businesses/:id/renewal', requireSuperAdmin, updateBusinessRenewal);
router.put('/businesses/:id/renewal', requireSuperAdmin, updateBusinessRenewal);
router.patch('/businesses/:id/locations/:locationId/modules', requireSuperAdmin, updateBusinessModules);
router.patch('/businesses/:id/locations/:locationId/renewal', requireSuperAdmin, updateBusinessRenewal);
router.put('/businesses/:id/locations/:locationId/renewal', requireSuperAdmin, updateBusinessRenewal);
router.get('/email-settings', requireSuperAdmin, getAllEmailConfigs);
router.get('/email-settings/:business_id', requireSuperAdmin, getEmailConfig);
router.post('/email-settings', requireSuperAdmin, saveEmailConfig);
router.post('/email-settings/test', requireSuperAdmin, testEmailConfig);

// Terminal Device Pairing & Approval management
router.get('/terminals/businesses', requireSuperAdmin, getTerminalBusinesses);
router.get('/terminals/:business_id', requireSuperAdmin, getBusinessTerminals);
router.post('/terminals/:id/approve', requireSuperAdmin, approveTerminal);
router.post('/terminals/:id/reject', requireSuperAdmin, rejectTerminal);

// Website enquiries (/export must stay above /:id)
router.use('/enquiries', requireSuperAdmin, (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
router.get('/enquiries', listEnquiries);
router.get('/enquiries/export', exportEnquiries);
router.get('/enquiries/:id', getEnquiry);
router.patch('/enquiries/:id', updateEnquiry);

module.exports = router;

