require('dotenv').config();

process.on('uncaughtException', (err) => {
  console.error('⚠️ Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('⚠️ Unhandled Rejection at:', promise, 'reason:', reason);
});

const express = require('express');
const http = require('http');
const cors = require('cors');
const path = require('path');
const socket = require('./socket');
const authRoutes = require('./routes/auth');
const categoryRoutes = require('./routes/categoryRoutes');
const productRoutes = require('./routes/productRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const settingsRoutes = require('./routes/settingsRoutes');
const orderRoutes = require('./routes/orderRoutes');
const floorRoutes = require('./routes/floorRoutes');
const tableRoutes = require('./routes/tableRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');
const dashboardRoutes = require('./routes/dashboardRoutes');
const accountRoutes = require('./routes/accountRoutes');
const terminalRoutes = require('./routes/terminalRoutes');
const userRoutes = require('./routes/userRoutes');
const kitchenTicketRoutes = require('./routes/kitchenTicketRoutes');
const customerRoutes = require('./routes/customerRoutes');
const paymentMethodRoutes = require('./routes/paymentMethodRoutes');
const locationRoutes = require('./routes/locationRoutes');
const {
  ensureDashboardSchema,
  ensureTerminalPortalSchema,
  ensureTerminalDevicePairingSchema,
  ensureLicenseSchema,
  ensureKitchenDeltaSchema,
  ensureKitchenTicketsSchema,
  ensureCustomerSchema,
  ensurePaymentMethodsSchema,
  ensureFloorTableSchema,
  ensureAnalyticsIndexes,
  ensureReportJobsSchema,
  ensureReportGenerationJobsSchema,
  ensureSuperAdminSchema,
  ensureEmailSendersSchema,
  ensureEnquiriesSchema,
  ensureRefundSchema,
  ensureCashFloatSchema,
  ensureCouponSchema,
  ensureStockManagementSchema,
  ensureRoundOffSchema,
  ensurePrintersSchema,
  ensurePrinterGroupsSchema,
  ensureProductSyncTrackingSchema,
  ensureSplitPaymentsSchema,
  ensureSmartOrderAssetsSchema,
  ensureBusinessModulesSchema,
  ensureMandatoryBusinessIdSchema,
  ensureDynamicQrSchema,
  ensureQrOrderTypeSchema,
  ensureMultiTaxSchema,
  ensureProductWiseTaxSchema,
  ensureProductVariationsSchema,
  ensureCustomerPointsSchema,
  ensureTransactionsSchema,
  ensureModifierSetsSchema,
  ensureSalesCommissionSchema,
  ensureLocationSchema,
  ensureOfflinePosSchema,
  ensureOfflinePosIndexes,
  ensureDeliverySchema,
  ensureCentralStocksSchema,
  ensureUnusedColumnsCleanup,
} = require('./config/ensureSchema');
const cryptoUtil = require('./utils/cryptoUtil');
const { validateJwtSecret } = require('./utils/securityConfig');
const { requireAuth } = require('./middleware/requireAuth');
const { attachUser } = require('./middleware/attachUser');
const { requireBusinessId } = require('./middleware/requireBusinessId');
const { requireLocationId } = require('./middleware/requireLocationId');
const { sendReportEmail } = require('./controllers/emailSenderController');
const { startEmbeddedSidequestWorker } = require('./services/reportGenerationService');
const multer = require('multer');

// Validate encryption secret on startup — fail fast if missing
cryptoUtil.validateEncryptionSecret();
validateJwtSecret();

const app = express();
const PORT = process.env.PORT || 5000;

// ── Website enquiries (public) ───────────────────────
// Keep this above the global CORS and body parser: it has stricter rules of its own.
app.use('/api/public/enquiries', require('./routes/publicEnquiryRoutes'));

// ── Middleware ───────────────────────────────────────
app.use(
  cors({
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'ngrok-skip-browser-warning',
      'bypass-tunnel-reminder',
      'Accept',
      'X-Requested-With',
      'X-Terminal-Id',
      'x-terminal-id',
      'X-Business-Id',
      'x-business-id',
      'business-id',
      'business_id',
      'X-Location-Id',
      'x-location-id',
      'location-id',
      'location_id',
    ],
  })
);
const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || '50mb';
app.use(express.json({ limit: JSON_BODY_LIMIT }));

app.use(express.urlencoded({ extended: true, limit: JSON_BODY_LIMIT }));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Terminal Management Portal — plain HTML/CSS/JS served straight from Express.
// It talks to the same /api endpoints as the POS clients, so there is no
// server-side rendering or session state here, only static assets.
app.use('/portal', express.static(path.join(__dirname, 'public', 'portal')));

app.get('/portal/login', (req, res) => {
  res.redirect('/portal/');
});

app.get('/portal/login.html', (req, res) => {
  res.redirect('/portal/');
});

app.get('/portal/dashboard', (req, res) => {
  res.redirect('/portal/dashboard.html');
});

// Super Admin Portal static assets & HTML views
app.use('/superadmin', express.static(path.join(__dirname, 'public', 'superadmin')));

app.get('/superadmin', (req, res) => {
  res.redirect('/superadmin/login');
});

app.get('/superadmin/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'superadmin', 'login.html'));
});

app.get('/superadmin/register', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'superadmin', 'register.html'));
});

app.get('/superadmin/dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'superadmin', 'dashboard.html'));
});

app.get('/superadmin/email-settings', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'superadmin', 'email-settings.html'));
});

app.get('/superadmin/terminal-management', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'superadmin', 'terminal-management.html'));
});

app.get('/superadmin/enquiries', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'superadmin', 'enquiries.html'));
});

app.get('/superadmin/terminals', (req, res) => {
  res.redirect('/superadmin/terminal-management');
});

app.get('/superadmin/business-settings', (req, res) => {
  res.redirect('/superadmin/email-settings');
});

// ── Routes ───────────────────────────────────────────
const smartOrderRoutes = require('./routes/smartOrderRoutes');
const categoryProductFilterRoutes = require('./routes/categoryProductFilterRoutes');
const superAdminRoutes = require('./routes/superAdminRoutes');
const appUpdateRoutes = require('./routes/appUpdateRoutes');
const mapsEmbedRoutes = require('./routes/mapsEmbedRoutes');

// Embedded Google Maps pages shared by IQ POS Flutter (Android & Windows WebViews)
app.use('/maps', mapsEmbedRoutes);

// Global attachUser for all /api endpoints to decode JWT if present
app.use('/api', attachUser);

// Public / Platform routes (no business_id requirement)
app.use('/api/auth', authRoutes);
app.use('/api/superadmin', superAdminRoutes);
app.use('/api/super-admin', superAdminRoutes);
app.use('/api/app-update', appUpdateRoutes);

// Business Location Management Routes (requires valid business_id)
app.use('/api/locations', requireBusinessId, locationRoutes);

// POS & Restaurant Module Routes (Mandatory Business ID First + Location ID Validation)
app.use('/api/categories', requireBusinessId, requireLocationId, categoryRoutes);
app.use('/api/products', requireBusinessId, requireLocationId, productRoutes);
app.use('/api/category-products', requireBusinessId, requireLocationId, categoryProductFilterRoutes);
app.use('/api/smart-order', requireBusinessId, requireLocationId, smartOrderRoutes);
app.use('/api/upload', requireBusinessId, requireLocationId, uploadRoutes);
app.use('/api/settings', requireBusinessId, requireLocationId, settingsRoutes);
app.use('/api/orders', requireBusinessId, requireLocationId, orderRoutes);
app.use('/api/floors', requireBusinessId, requireLocationId, floorRoutes);
app.use('/api/tables', requireBusinessId, requireLocationId, tableRoutes);
app.use('/api/analytics', requireBusinessId, requireLocationId, analyticsRoutes);
app.use('/api/dashboard', requireBusinessId, requireLocationId, dashboardRoutes);
app.use('/api/account', requireBusinessId, requireLocationId, accountRoutes);
app.use('/api/terminals', requireBusinessId, requireLocationId, terminalRoutes);
app.use('/api/users', requireBusinessId, requireLocationId, userRoutes);
app.use('/api/kitchen-tickets', requireBusinessId, requireLocationId, kitchenTicketRoutes);
app.use('/api/customer', requireBusinessId, requireLocationId, customerRoutes);
app.use('/api/customers', requireBusinessId, requireLocationId, customerRoutes);
app.use('/api/payment-methods', requireBusinessId, requireLocationId, paymentMethodRoutes);
const cashFloatRoutes = require('./routes/cashFloatRoutes');
app.use('/api/cash-float', requireBusinessId, requireLocationId, cashFloatRoutes);
const couponRoutes = require('./routes/couponRoutes');
app.use('/api/coupons', requireBusinessId, requireLocationId, couponRoutes);
const todayReportRoutes = require('./routes/todayReportRoutes');
app.use('/api/reports/today', requireBusinessId, requireLocationId, todayReportRoutes);
const reportRoutes = require('./routes/reportRoutes');
app.use('/api/reports', requireBusinessId, requireLocationId, reportRoutes);
const printerRoutes = require('./routes/printerRoutes');
app.use('/api/printers', requireBusinessId, requireLocationId, printerRoutes);
const printerGroupRoutes = require('./routes/printerGroupRoutes');
app.use('/api/printer-groups', requireBusinessId, requireLocationId, printerGroupRoutes);
const taxRoutes = require('./routes/taxRoutes');
app.use('/api/taxes', requireBusinessId, requireLocationId, taxRoutes);

const modifierRoutes = require('./routes/modifierRoutes');
const modifierSetRoutes = require('./routes/modifierSetRoutes');
const variationRoutes = require('./routes/variationRoutes');
const salesCommissionRoutes = require('./routes/salesCommissionRoutes');
const deliveryRoutes = require('./routes/deliveryRoutes');
const stockRoutes = require('./routes/stockRoutes');
app.use('/api/modifiers', requireBusinessId, requireLocationId, modifierRoutes);
app.use('/api/modifier-sets', requireBusinessId, requireLocationId, modifierSetRoutes);
app.use('/api/variations', requireBusinessId, requireLocationId, variationRoutes);
app.use('/api/sales-commission', requireBusinessId, requireLocationId, salesCommissionRoutes);
app.use('/api/delivery', requireBusinessId, requireLocationId, deliveryRoutes);
app.use('/api/stocks', requireBusinessId, requireLocationId, stockRoutes);

// ── Report Email Sending (Protected & Multi-part upload) ──────
const reportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB
});
app.post('/api/reports/send-email', requireBusinessId, requireLocationId, reportUpload.single('file'), sendReportEmail);

// ── Root & Health check ──────────────────────────────
// Open Admin Panel at root (login.js / layout.js handles redirecting to
// login vs dashboard based on the stored Admin session).
app.get('/', (req, res) => {
  res.redirect('/portal/');
});

app.get('/login', (req, res) => {
  res.redirect('/portal/');
});

app.get('/dashboard', (req, res) => {
  res.redirect('/portal/dashboard.html');
});

app.get('/api/health', (req, res) => {
  res.status(200).json({
    success: true,
    status: 'OK',
    timestamp: new Date().toISOString(),
  });
});

// ── 404 handler ──────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Route not found.' });
});

// ── Global error handler ─────────────────────────────
app.use((err, req, res, next) => {
  if (
    err &&
    (err.type === 'entity.too.large' ||
      err.status === 413 ||
      err.statusCode === 413)
  ) {
    return res.status(413).json({
      success: false,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request payload is too large. Please retry with a smaller batch.',
    });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ success: false, message: 'Internal server error.' });
});

// ── Start server ─────────────────────────────────────
// Express is mounted on an explicit http.Server so Socket.IO can share the
// same port — the POS clients then need only one host and one firewall rule.
const server = http.createServer(app);
socket.init(server);

server.listen(PORT, async () => {
  console.log(`✅ Server running on http://localhost:${PORT}`);
  console.log(`🖥️  Terminal portal on http://localhost:${PORT}/portal`);
  console.log(`🛡️  Super Admin portal on http://localhost:${PORT}/superadmin/login`);
  await ensureDashboardSchema();
  await ensureTerminalPortalSchema();
  await ensureLicenseSchema();
  await ensureFloorTableSchema();
  // Last: its tables carry a foreign key onto `orders`, which the migrations
  // above are the ones that finish shaping.
  await ensureKitchenDeltaSchema();
  // Kitchen display tickets — depends on orders existing (FK), so runs last.
  await ensureKitchenTicketsSchema();
  // Smart Ordering customer table and default settings
  await ensureCustomerSchema();
  // Payment methods management and defaults
  await ensurePaymentMethodsSchema();
  // Composite indexes for analytics date-range aggregations
  await ensureAnalyticsIndexes();
  // Background report job queue (legacy analytics)
  await ensureReportJobsSchema();
  // Sidequest background report PDF generation jobs & isolated forked worker
  await ensureReportGenerationJobsSchema();
  await startEmbeddedSidequestWorker();
  // Super Admin account schema
  await ensureSuperAdminSchema();
  // Email senders Gmail OAuth schema
  await ensureEmailSendersSchema();
  // Website demo and quote enquiries
  await ensureEnquiriesSchema();
  // Order refunds schema
  await ensureRefundSchema();
  // Cash register shifts & float schema
  await ensureCashFloatSchema();
  // Coupon management & redemption snapshot schema
  await ensureCouponSchema();
  // Stock tracking & movements ledger schema
  await ensureStockManagementSchema();
  // Round-Off configuration & order columns schema
  await ensureRoundOffSchema();
  // LAN Printers schema
  await ensurePrintersSchema();
  // Printer Groups schema
  await ensurePrinterGroupsSchema();
  // Terminal-based product synchronization tracking schema
  await ensureProductSyncTrackingSchema();
  // Split payments schema and itemized ledger
  await ensureSplitPaymentsSchema();
  // Smart ordering images & headline asset schema
  await ensureSmartOrderAssetsSchema();
  // Business module configuration & customer admin pos_modules schema
  await ensureBusinessModulesSchema();
  // Mandatory multi-tenant business_id schema & VIEW
  await ensureMandatoryBusinessIdSchema();
  // Smart Ordering QR Order Type column & business defaults in settings table
  await ensureQrOrderTypeSchema();
  // Dynamic QR single-session Dine-In token schema
  await ensureDynamicQrSchema();
  // Multi-tax configuration, tax groups, and order tax snapshot schema
  await ensureMultiTaxSchema();
  await ensureProductWiseTaxSchema();
  await ensureModifierSetsSchema();
  await ensureProductVariationsSchema();
  await ensureCustomerPointsSchema();
  await ensureSalesCommissionSchema();
  await ensureDeliverySchema();
  await ensureOfflinePosSchema();
  await ensureTransactionsSchema();
  await ensureLocationSchema();
  await ensureTerminalDevicePairingSchema();
  await ensureCentralStocksSchema();
  await ensureOfflinePosIndexes();
  await ensureUnusedColumnsCleanup();
});


