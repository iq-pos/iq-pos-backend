const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const {
  parseOptionalCoordinates,
  hasValidCoordinates,
  parseCoordOrNull,
  parseGoogleDurationSeconds,
  formatDistanceMeters,
  formatDurationSeconds,
} = require('../utils/geoValidator');
const { round2 } = require('../utils/couponValidator');
const { computeOrderTotals, serializeAppliedCouponsJson } = require('../utils/couponValidator');
const { computeRoundOff, getBusinessRoundOffSettings } = require('../utils/roundOffCalculator');
const {
  getBusinessTaxConfig,
  parseJsonField,
  enrichItemsWithProductTax,
} = require('../utils/taxHelper');
const {
  resolveOrderItemsWithModifiers,
  persistOrderItemModifiers,
} = require('../utils/modifierHelper');
const {
  resolveBusinessIdFromReq,
  validateBusinessId,
} = require('../utils/businessValidator');
const {
  extractRawLocationId,
  isAllLocationsToken,
  resolveWriteLocationIds,
  getDefaultLocationForBusiness,
} = require('../utils/locationValidator');
const { insertUnifiedOrderRow, isOrderNumberAvailable } = require('../utils/orderTransactionsHelper');
const {
  resolvePaymentMethod,
  findOpenCashShiftId,
  recordOrderPayments,
  applyOrderPointsOnCompletion,
  applyOrderLocationStockDelta,
  shouldRunOrderCommission,
  calculateAndPersistOrderCommission,
} = require('./orderController');
const {
  createTicketForDeliveryOrder,
  closeTicketsForDeliveryOrder,
} = require('./kitchenTicketController');
const {
  isEncryptedPassword,
  encryptPartnerPassword,
  decryptPartnerPassword,
  verifyPartnerPassword,
} = require('../utils/partnerPasswordCrypto');
const { isLocationMapModuleEnabled } = require('../utils/locationModuleHelper');
const stockService = require('../services/stockService');

const CUSTOMER_JWT_SECRET = process.env.JWT_SECRET || 'iq_pos_smart_ordering_jwt_secret_key_2026';
const PARTNER_JWT_SECRET =
  process.env.DELIVERY_PARTNER_JWT_SECRET ||
  `${process.env.JWT_SECRET || 'iq_pos_smart_ordering_jwt_secret_key_2026'}_delivery_partner`;

function formatPartnerRow(row) {
  if (!row) return null;
  const stored = row.password_hash ? String(row.password_hash) : '';
  return {
    id: Number(row.id),
    business_id: row.business_id,
    location_id: Number(row.location_id),
    name: row.name,
    phone: row.phone,
    status: row.status || 'Active',
    has_password: stored.length > 0,
    can_view_password: isEncryptedPassword(stored),
    last_login_at: row.last_login_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Verifies the currently logged-in admin user's password from the `users` table.
 * Returns HTTP 403 (not 401) on mismatch so AdminApi does not clear a valid JWT session.
 */
async function verifyCurrentAdminPassword(req, res, businessId, adminPassword) {
  const candidate = String(adminPassword ?? '');
  if (!candidate) {
    res.status(400).json({
      success: false,
      message: 'Please enter your admin password to verify.',
    });
    return false;
  }

  const [userRows] = await db.execute(
    'SELECT id, business_id, password FROM users WHERE id = ? LIMIT 1',
    [req.user.id]
  );
  if (userRows.length === 0) {
    res.status(403).json({
      success: false,
      message: 'Unable to verify admin account.',
    });
    return false;
  }

  const adminUser = userRows[0];
  if (adminUser.business_id && String(adminUser.business_id).trim() !== String(businessId).trim()) {
    res.status(403).json({
      success: false,
      message: 'Access denied for this business.',
    });
    return false;
  }

  const matches = await bcrypt.compare(candidate, String(adminUser.password || ''));
  if (!matches) {
    res.status(403).json({
      success: false,
      message: 'Incorrect admin password. Please try again.',
    });
    return false;
  }

  return true;
}

const DELIVERY_STATUSES = ['Pending', 'Accepted', 'Started', 'OutForDelivery', 'Completed', 'Cancelled'];
const ACTIVE_POS_DELIVERY_STATUSES = ['Pending', 'Accepted', 'Started', 'OutForDelivery'];
const DELIVERY_STEP_RANK = {
  Pending: 0,
  Accepted: 1,
  Started: 2,
  OutForDelivery: 3,
  Completed: 4,
};

const uploadDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const ALLOWED_MIME = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
];

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const ext = path.extname(file.originalname) || '.png';
    cb(null, `del-${uniqueSuffix}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    if (ALLOWED_MIME.includes(String(file.mimetype || '').toLowerCase())) {
      return cb(null, true);
    }
    return cb(new Error('UNSUPPORTED_FILE_TYPE'));
  },
});

function handleDeliveryUploadError(err, req, res, next) {
  if (!err) return next();
  if (err.message === 'UNSUPPORTED_FILE_TYPE') {
    return res.status(400).json({
      success: false,
      message: 'Only PNG, JPG, WEBP, GIF, and SVG images are supported.',
    });
  }
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({
      success: false,
      message: 'Image is larger than 10 MB. Please upload a smaller file.',
    });
  }
  return res.status(500).json({ success: false, message: 'Image upload failed.' });
}

function isValidHexColor(color) {
  if (!color || typeof color !== 'string') return false;
  return /^#([A-Fa-f0-9]{3}|[A-Fa-f0-9]{6}|[A-Fa-f0-9]{8})$/.test(color.trim());
}

function buildFullUrl(rawUrl, req) {
  if (!rawUrl) return null;
  const clean = String(rawUrl).trim();
  if (!clean) return null;
  if (clean.startsWith('http://') || clean.startsWith('https://')) return clean;
  const protocol = req ? (req.protocol || 'http') : 'http';
  const host = req ? (req.get('host') || 'localhost:5000') : 'localhost:5000';
  return `${protocol}://${host}${clean.startsWith('/') ? '' : '/'}${clean}`;
}

function unlinkUploadedFile(relativeUrl) {
  if (!relativeUrl || typeof relativeUrl !== 'string') return;
  const trimmed = relativeUrl.trim();
  if (!trimmed.startsWith('/uploads/')) return;
  const filename = path.basename(trimmed);
  if (!filename) return;
  const diskPath = path.join(uploadDir, filename);
  if (fs.existsSync(diskPath)) {
    try {
      fs.unlinkSync(diskPath);
    } catch (_) {
      // ignore disk cleanup failure
    }
  }
}

async function resolveDeliveryBusiness(req, res) {
  const rawBiz = req.businessId || resolveBusinessIdFromReq(req);
  if (!rawBiz) {
    res.status(400).json({ success: false, message: 'Business ID is required.' });
    return null;
  }
  const bizCheck = await validateBusinessId(rawBiz);
  if (!bizCheck.valid) {
    res.status(400).json({ success: false, message: bizCheck.message });
    return null;
  }
  return String(bizCheck.businessId).trim();
}

async function resolveDeliveryReadLocation(req, businessId) {
  const rawLoc = extractRawLocationId(req);
  if (isAllLocationsToken(rawLoc)) {
    const def = await getDefaultLocationForBusiness(businessId, db);
    return def ? Number(def.id) : null;
  }
  if (req.locationScope === 'single' && req.locationId) {
    return Number(req.locationId);
  }
  if (rawLoc !== null && Number.isFinite(Number(rawLoc)) && Number(rawLoc) > 0) {
    return Number(rawLoc);
  }
  const def = await getDefaultLocationForBusiness(businessId, db);
  return def ? Number(def.id) : null;
}

async function resolveDeliveryWriteLocation(req, res) {
  const locCheck = await resolveWriteLocationIds(req, { multi: false, requireActive: false });
  if (!locCheck.valid) {
    res.status(locCheck.statusCode || 400).json({
      success: false,
      message: locCheck.message,
    });
    return null;
  }
  return Number(locCheck.locationIds[0]);
}

async function requireDeliveryStaff(req, res) {
  if (!req.user || !req.user.id || !req.user.role) {
    res.status(401).json({ success: false, message: 'Staff authentication required.' });
    return null;
  }
  const businessId = await resolveDeliveryBusiness(req, res);
  if (!businessId) return null;
  if (req.user.business_id && String(req.user.business_id).trim() !== businessId) {
    res.status(403).json({ success: false, message: 'Access denied for this business.' });
    return null;
  }
  return { user: req.user, businessId };
}

async function requireDeliveryCustomer(req, res) {
  const businessId = await resolveDeliveryBusiness(req, res);
  if (!businessId) return null;

  let customerId = req.customer?.id ? parseInt(req.customer.id, 10) : null;
  if (!customerId) {
    const authHeader = req.headers.authorization || '';
    const [scheme, token] = authHeader.split(' ');
    if (scheme === 'Bearer' && token) {
      try {
        const payload = jwt.verify(token, CUSTOMER_JWT_SECRET);
        if (payload && payload.id && !payload.role) {
          customerId = parseInt(payload.id, 10);
        }
      } catch (_) {
        // invalid or expired
      }
    }
  }

  if (!customerId || isNaN(customerId)) {
    res.status(401).json({
      success: false,
      message: 'Please sign in or register to place and view delivery orders. Guest checkout is not allowed.',
    });
    return null;
  }

  const [rows] = await db.execute(
    "SELECT id, business_id, name, phone, DATE_FORMAT(dob, '%Y-%m-%d') AS dob, email, address, credits, points, status FROM customers WHERE id = ? LIMIT 1",
    [customerId]
  );
  if (rows.length === 0) {
    res.status(401).json({ success: false, message: 'Customer account not found.' });
    return null;
  }
  const cust = rows[0];
  if (cust.business_id && String(cust.business_id).trim() !== businessId) {
    res.status(403).json({ success: false, message: 'Customer does not belong to this business.' });
    return null;
  }
  if (cust.status === 'Inactive') {
    res.status(403).json({ success: false, message: 'Your account is inactive. Please contact restaurant staff.' });
    return null;
  }
  return { customer: cust, businessId };
}

function formatDeliveryConfig(row, req, businessId, locationId) {
  const logoUrl = row?.logo_url ? String(row.logo_url).trim() : null;
  return {
    id: row?.id ? Number(row.id) : null,
    business_id: row?.business_id || businessId,
    location_id: row?.location_id ? Number(row.location_id) : (locationId ? Number(locationId) : null),
    logo_url: logoUrl,
    logo_full_url: buildFullUrl(logoUrl, req),
    delivery_fee: round2(parseFloat(row?.delivery_fee || 0)),
    heading_1: row?.heading_1 ?? 'Fresh Food,',
    color_1: row?.color_1 || '#111827',
    heading_2: row?.heading_2 ?? 'Delivered Fast',
    color_2: row?.color_2 || '#16a34a',
    product_layout: row?.product_layout === 'layout_2' ? 'layout_2' : 'layout_1',
    is_active: row ? Boolean(row.is_active) : true,
    created_at: row?.created_at || null,
    updated_at: row?.updated_at || null,
  };
}

function formatDeliveryBanner(row, req) {
  if (!row) return null;
  return {
    id: Number(row.id),
    business_id: row.business_id,
    location_id: Number(row.location_id),
    image_url: row.image_url,
    full_url: buildFullUrl(row.image_url, req),
    title: row.title || '',
    display_order: parseInt(row.display_order, 10) || 0,
    is_active: Boolean(row.is_active),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normalizeDeliveryStatusInput(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (DELIVERY_STATUSES.includes(s)) return s;
  const lower = s.toLowerCase().replace(/[\s_-]+/g, '');
  if (lower === 'pending') return 'Pending';
  if (lower === 'accepted' || lower === 'accept') return 'Accepted';
  if (lower === 'started' || lower === 'start' || lower === 'startorder') return 'Started';
  if (lower === 'outfordelivery') return 'OutForDelivery';
  if (lower === 'completed' || lower === 'complete' || lower === 'delivered') return 'Completed';
  if (lower === 'cancelled' || lower === 'canceled' || lower === 'cancel') return 'Cancelled';
  return null;
}

function sanitizeStoredItemsForClient(rawItems) {
  const arr = Array.isArray(rawItems) ? rawItems : parseJsonField(rawItems, []);
  if (!Array.isArray(arr)) return [];
  return arr.map((it) => ({
    product_id: it.product_id ?? null,
    product_name: it.product_name || 'Product',
    product_type: it.product_type || 'normal',
    quantity: parseInt(it.quantity, 10) || 1,
    base_price: round2(it.base_price != null ? it.base_price : it.price),
    modifiers_total: round2(it.modifiers_total || 0),
    price: round2(it.price || 0),
    total: round2(it.total || 0),
    variation_id: it.variation_id || null,
    variation_sku: it.variation_sku || null,
    variation_barcode: it.variation_barcode || null,
    variation_label: it.variation_label || null,
    variation_options_json: parseJsonField(it.variation_options_json, null),
    modifiers: Array.isArray(it.resolved_modifiers) ? it.resolved_modifiers : (Array.isArray(it.modifiers) ? it.modifiers : []),
    combo_items: parseJsonField(it.combo_items_json, Array.isArray(it.combo_items) ? it.combo_items : []),
    tax_breakdown: parseJsonField(it.tax_breakdown, null),
    notes: it.notes || null,
  }));
}

function formatDeliveryOrder(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    order_number: row.order_number,
    business_id: row.business_id,
    location_id: Number(row.location_id),
    customer_id: Number(row.customer_id),
    customer_name: row.customer_name || null,
    customer_phone: row.customer_phone || null,
    customer_email: row.customer_email || null,
    delivery_partner_id: row.delivery_partner_id != null ? Number(row.delivery_partner_id) : null,
    partner_name: row.partner_name || null,
    partner_phone: row.partner_phone || null,
    main_order_id: row.main_order_id != null ? Number(row.main_order_id) : null,
    order_items: sanitizeStoredItemsForClient(row.order_items),
    subtotal: round2(row.subtotal),
    delivery_fee: round2(row.delivery_fee),
    tax_group_id: row.tax_group_id != null ? Number(row.tax_group_id) : null,
    tax_group_name: row.tax_group_name || null,
    tax_percentage: round2(row.tax_percentage),
    tax_amount: round2(row.tax_amount),
    tax_breakdown: parseJsonField(row.tax_breakdown, []),
    discount_amount: round2(row.discount_amount),
    round_off_amount: round2(row.round_off_amount),
    grand_total: round2(row.grand_total),
    delivery_address: row.delivery_address || '',
    delivery_latitude: parseCoordOrNull(
      row.delivery_latitude != null ? row.delivery_latitude : row.customer_latitude
    ),
    delivery_longitude: parseCoordOrNull(
      row.delivery_longitude != null ? row.delivery_longitude : row.customer_longitude
    ),
    route_distance_meters:
      row.route_distance_meters != null ? Number(row.route_distance_meters) : null,
    route_distance_text: formatDistanceMeters(row.route_distance_meters),
    route_duration_seconds:
      row.route_duration_seconds != null ? Number(row.route_duration_seconds) : null,
    route_duration_text: formatDurationSeconds(row.route_duration_seconds),
    restaurant_location:
      row.restaurant_name !== undefined ||
      row.restaurant_latitude !== undefined ||
      row.restaurant_longitude !== undefined
        ? {
            name: row.restaurant_name || null,
            formatted_address: row.restaurant_formatted_address || row.restaurant_address || null,
            latitude: parseCoordOrNull(row.restaurant_latitude),
            longitude: parseCoordOrNull(row.restaurant_longitude),
          }
        : null,
    notes: row.notes || null,
    payment_method: row.payment_method || 'Cash',
    payment_status: row.payment_status || 'Pending',
    delivery_status: row.delivery_status || 'Pending',
    is_scheduled: Boolean(row.is_scheduled),
    scheduled_at: null,
    accepted_at: row.accepted_at || null,
    started_at: row.started_at || null,
    out_for_delivery_at: row.out_for_delivery_at || null,
    completed_at: row.completed_at || null,
    cancelled_at: row.cancelled_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function generateDeliveryOrderNumber(runner, businessId) {
  for (let i = 0; i < 20; i++) {
    const candidate = `DEL-${Math.floor(100000 + Math.random() * 900000)}`;
    const [existingDel] = await runner.execute(
      'SELECT 1 FROM delivery_orders WHERE order_number = ? AND business_id = ? LIMIT 1',
      [candidate, businessId]
    );
    if (existingDel.length > 0) continue;
    if (await isOrderNumberAvailable(runner, candidate, businessId)) {
      return candidate;
    }
  }
  return `DEL-${Date.now().toString().slice(-8)}`;
}

// ═══════════════════════════════════════════════════════════════════════════
//  PUBLIC CUSTOMER ENDPOINTS (No Socket.IO)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * GET /api/delivery/config
 * Public Food Delivery website bootstrap: logo, config, delivery fee, and active banners.
 */
async function getDeliveryPublicConfig(req, res) {
  try {
    const businessId = await resolveDeliveryBusiness(req, res);
    if (!businessId) return;
    const locationId = await resolveDeliveryReadLocation(req, businessId);
    if (!locationId) {
      return res.status(400).json({ success: false, message: 'Location ID is required.' });
    }

    const [[cfgRows], [bannerRows]] = await Promise.all([
      db.execute(
        'SELECT * FROM delivery_configurations WHERE business_id = ? AND location_id = ? LIMIT 1',
        [businessId, locationId]
      ),
      db.execute(
        'SELECT * FROM delivery_banners WHERE business_id = ? AND location_id = ? AND is_active = 1 ORDER BY display_order ASC, id DESC',
        [businessId, locationId]
      ),
    ]);

    const config = formatDeliveryConfig(cfgRows[0] || null, req, businessId, locationId);
    const banners = bannerRows.map((b) => formatDeliveryBanner(b, req));
    const locationMapEnabled = await isLocationMapModuleEnabled(db, businessId, locationId);

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: locationId,
      module_location_map: Boolean(locationMapEnabled),
      config,
      logo_url: config.logo_full_url,
      logo: config.logo_full_url ? { image_url: config.logo_url, full_url: config.logo_full_url } : null,
      banners,
    });
  } catch (error) {
    console.error('getDeliveryPublicConfig error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load delivery configuration.' });
  }
}

/**
 * POST /api/delivery/orders
 * Authenticated customer creates a Food Delivery order in `delivery_orders`.
 * Never inserts into main `orders` or `transactions` while delivery is in progress.
 */
async function placeDeliveryOrder(req, res) {
  let conn;
  try {
    const auth = await requireDeliveryCustomer(req, res);
    if (!auth) return;
    const { customer, businessId } = auth;

    const locationId = await resolveDeliveryReadLocation(req, businessId);
    if (!locationId) {
      return res.status(400).json({ success: false, message: 'Delivery location ID is required.' });
    }

    const {
      items,
      delivery_address,
      address,
      notes,
      payment_method = 'Cash',
    } = req.body || {};

    const cleanAddress = String(delivery_address || address || '').trim();
    if (!cleanAddress) {
      return res.status(400).json({ success: false, message: 'Delivery address is required.' });
    }
    const bodyCoords = parseOptionalCoordinates(req.body || {}, {
      latKey: 'delivery_latitude',
      lngKey: 'delivery_longitude',
    });
    if (bodyCoords.error) {
      return res.status(400).json({ success: false, message: bodyCoords.error });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one item is required to place a delivery order.' });
    }

    const normalizedItems = [];
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== 'object') {
        return res.status(400).json({ success: false, message: 'Invalid order item format.' });
      }
      const prodId = rawItem.product_id ? parseInt(rawItem.product_id, 10) : null;
      const parsedQty = parseInt(rawItem.quantity, 10);
      const prodName = String(rawItem.product_name || 'Product').trim();
      if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
        return res.status(400).json({ success: false, message: `Item "${prodName}" must have quantity > 0.` });
      }
      const parsedPrice = parseFloat(rawItem.price);
      const price = round2(Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : 0);
      normalizedItems.push({
        product_id: prodId && !isNaN(prodId) ? prodId : null,
        variation_id: rawItem.variation_id ? parseInt(rawItem.variation_id, 10) || null : null,
        variation_sku: rawItem.variation_sku || null,
        variation_barcode: rawItem.variation_barcode || null,
        variation_label: rawItem.variation_label || null,
        variation_options_json: rawItem.variation_options_json || null,
        product_name: prodName,
        quantity: parsedQty,
        price,
        total: round2(price * parsedQty),
        notes: rawItem.notes != null && String(rawItem.notes).trim() !== '' ? String(rawItem.notes).trim() : null,
      });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    const resolvedPayment = await resolvePaymentMethod(payment_method, {
      channel: 'Smart Ordering',
      strict: true,
      runner: conn,
      businessId,
      locationId,
    });
    if (!resolvedPayment.ok) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: resolvedPayment.message });
    }
    const paymentVal = resolvedPayment.name;
    const payCode = String(resolvedPayment.code || paymentVal).trim().toLowerCase();
    if (payCode === 'credits' || payCode === 'credit' || payCode === 'points' || payCode === 'split') {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Credits, Points, and Split payments are not supported for Food Delivery checkout.',
      });
    }

    const modRes = await resolveOrderItemsWithModifiers(
      conn,
      businessId,
      items,
      normalizedItems,
      { isSmartOrder: true, locationId }
    );
    if (!modRes.ok) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: modRes.message });
    }

    const [bizTaxCfg, enrichedTaxResult, roundOffSettings, [delCfgRows]] = await Promise.all([
      getBusinessTaxConfig(conn, businessId, { locationId }),
      enrichItemsWithProductTax(conn, businessId, locationId, normalizedItems),
      getBusinessRoundOffSettings(conn, businessId, locationId),
      conn.execute(
        'SELECT delivery_fee FROM delivery_configurations WHERE business_id = ? AND location_id = ? LIMIT 1',
        [businessId, locationId]
      ),
    ]);

    const totals = computeOrderTotals({
      subtotal: modRes.serverSubtotal,
      normalDiscountType: 'none',
      normalDiscountValue: 0,
      taxPercentage: bizTaxCfg.fallbackTaxPercentage,
      taxGroup: bizTaxCfg.activeTaxGroup,
      coupons: [],
      items: enrichedTaxResult.items,
      productBasedTaxEnabled: enrichedTaxResult.featureState.product_based_tax_enabled,
    });

    const deliveryFee = delCfgRows.length > 0 ? round2(parseFloat(delCfgRows[0].delivery_fee || 0)) : 0.0;
    const itemBreakdowns = Array.isArray(totals.item_tax_breakdowns) ? totals.item_tax_breakdowns : [];
    const itemsToPersist = normalizedItems.map((it, idx) => ({
      product_id: it.product_id,
      product_name: it.product_name,
      product_type: it.product_type || 'normal',
      quantity: it.quantity,
      base_price: it.base_price != null ? round2(it.base_price) : round2(it.price),
      modifiers_total: round2(it.modifiers_total || 0),
      price: round2(it.price),
      total: round2(it.total),
      variation_id: it.variation_id || null,
      variation_sku: it.variation_sku || null,
      variation_barcode: it.variation_barcode || null,
      variation_label: it.variation_label || null,
      variation_options_json: it.variation_options_json || null,
      resolved_modifiers: Array.isArray(it.resolved_modifiers) ? it.resolved_modifiers : [],
      combo_items_json: it.combo_items_json || null,
      tax_breakdown: itemBreakdowns[idx] || null,
      notes: it.notes || null,
    }));

    const preRoundTotal = round2(totals.grand_total + deliveryFee);
    const ro = computeRoundOff(preRoundTotal, roundOffSettings);
    const finalGrandTotal = roundOffSettings.enabled ? ro.payable_amount : preRoundTotal;
    const roundOffAmt = roundOffSettings.enabled ? ro.round_off_amount : 0.0;

    const initialPaymentStatus = payCode === 'cash' || paymentVal.toLowerCase().includes('cash')
      ? 'Pending'
      : 'Paid';

    const orderNumber = await generateDeliveryOrderNumber(conn, businessId);
    const notesVal = notes != null && String(notes).trim() !== '' ? String(notes).trim() : null;

    // Validate & atomically deduct tracked stock immediately on Delivery order placement
    const deliveryStockRes = await stockService.applyTransactionalStockDelta(conn, {
      businessId,
      locationId,
      items: itemsToPersist,
      previousQtyMap: null,
      orderId: null,
      orderNumber,
      userId: null,
      changeTypeSale: 'Sale',
      notesPrefix: 'Sold in Delivery Order',
      throwOnInsufficient: true,
    });

    // Optional customer coordinate snapshot: never blocks ordering when absent.
    let snapshotLat = bodyCoords.provided ? bodyCoords.latitude : null;
    let snapshotLng = bodyCoords.provided ? bodyCoords.longitude : null;
    if (!bodyCoords.provided) {
      const [custLocRows] = await conn.execute(
        'SELECT latitude, longitude FROM customers WHERE id = ? LIMIT 1',
        [customer.id]
      );
      if (custLocRows.length > 0 && hasValidCoordinates(custLocRows[0].latitude, custLocRows[0].longitude)) {
        snapshotLat = Number(custLocRows[0].latitude);
        snapshotLng = Number(custLocRows[0].longitude);
      }
    }

    const [insRes] = await conn.execute(
      `INSERT INTO delivery_orders
        (order_number, business_id, location_id, customer_id, delivery_partner_id, main_order_id,
         order_items, subtotal, delivery_fee, tax_group_id, tax_group_name, tax_percentage, tax_amount,
         tax_breakdown, discount_amount, round_off_amount, grand_total, delivery_address,
         delivery_latitude, delivery_longitude, notes,
         payment_method, payment_status, delivery_status, stock_deducted, stock_restored, is_scheduled)
       VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0.00, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 1, 0, 0)`,
      [
        orderNumber,
        businessId,
        locationId,
        customer.id,
        JSON.stringify(itemsToPersist),
        totals.subtotal,
        deliveryFee,
        totals.tax_group_id ?? null,
        totals.tax_group_name ?? null,
        totals.tax_percentage,
        totals.tax_amount,
        Array.isArray(totals.tax_breakdown) && totals.tax_breakdown.length > 0
          ? JSON.stringify(totals.tax_breakdown)
          : null,
        roundOffAmt,
        finalGrandTotal,
        cleanAddress,
        snapshotLat,
        snapshotLng,
        notesVal,
        paymentVal,
        initialPaymentStatus,
      ]
    );

    const [createdRows] = await conn.execute(
      `SELECT d.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email
         FROM delivery_orders d
         LEFT JOIN customers c ON c.id = d.customer_id
        WHERE d.id = ? LIMIT 1`,
      [insRes.insertId]
    );

    await conn.commit();
    return res.status(201).json({
      success: true,
      message: 'Delivery order placed successfully.',
      updated_stocks: deliveryStockRes.updatedStocks || [],
      order: formatDeliveryOrder(createdRows[0]),
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    if (error instanceof stockService.InsufficientStockError) {
      return res.status(error.statusCode || 409).json(error.toPayload());
    }
    console.error('placeDeliveryOrder error:', error);
    return res.status(500).json({ success: false, message: 'Failed to place delivery order.' });
  } finally {
    if (conn) conn.release();
  }
}

/**
 * GET /api/delivery/my-orders
 * Customer History: returns only the logged-in customer's delivery orders for this business/location.
 */
async function getCustomerDeliveryOrders(req, res) {
  try {
    const auth = await requireDeliveryCustomer(req, res);
    if (!auth) return;
    const { customer, businessId } = auth;

    const rawLoc = extractRawLocationId(req);
    const hasLoc = rawLoc && !isAllLocationsToken(rawLoc) && Number.isFinite(Number(rawLoc)) && Number(rawLoc) > 0;
    const locNum = hasLoc ? Number(rawLoc) : null;

    let sql = `
      SELECT d.*,
             c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
             dp.name AS partner_name, dp.phone AS partner_phone
        FROM delivery_orders d
        LEFT JOIN customers c ON c.id = d.customer_id
        LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
       WHERE d.customer_id = ? AND d.business_id = ?`;
    const params = [customer.id, businessId];
    if (locNum) {
      sql += ' AND d.location_id = ?';
      params.push(locNum);
    }
    sql += ' ORDER BY d.created_at DESC, d.id DESC LIMIT 100';

    const [rows] = await db.execute(sql, params);
    return res.status(200).json({
      success: true,
      orders: rows.map(formatDeliveryOrder),
    });
  } catch (error) {
    console.error('getCustomerDeliveryOrders error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch customer delivery history.' });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  ADMIN PANEL — DELIVERY PARTNERS CRUD
// ═══════════════════════════════════════════════════════════════════════════

async function getDeliveryPartners(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const locationId = await resolveDeliveryReadLocation(req, businessId);
    if (!locationId) {
      return res.status(400).json({ success: false, message: 'Location ID is required.' });
    }

    const statusFilter = String(req.query.status || '').trim();
    const search = String(req.query.search || '').trim();
    let sql = 'SELECT * FROM delivery_partners WHERE business_id = ? AND location_id = ?';
    const params = [businessId, locationId];
    if (statusFilter === 'Active' || statusFilter === 'Inactive') {
      sql += ' AND status = ?';
      params.push(statusFilter);
    }
    if (search) {
      const wildcard = `%${search}%`;
      sql += ' AND (name LIKE ? OR phone LIKE ?)';
      params.push(wildcard, wildcard);
    }
    sql += ' ORDER BY status ASC, id DESC';

    const [rows] = await db.execute(sql, params);
    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: locationId,
      partners: rows.map(formatPartnerRow),
    });
  } catch (error) {
    console.error('getDeliveryPartners error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load delivery partners.' });
  }
}

async function createDeliveryPartner(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const locationId = await resolveDeliveryWriteLocation(req, res);
    if (!locationId) return;

    const { name, phone, status, password } = req.body || {};
    const trimmedName = String(name || '').trim();
    const trimmedPhone = String(phone || '').trim();
    const trimmedPassword = password !== undefined && password !== null ? String(password).trim() : '';
    const statusVal = status === 'Inactive' ? 'Inactive' : 'Active';

    if (!trimmedName) {
      return res.status(400).json({ success: false, message: 'Partner name is required.' });
    }
    if (!trimmedPhone) {
      return res.status(400).json({ success: false, message: 'Phone number is required.' });
    }
    if (trimmedPassword && trimmedPassword.length < 4) {
      return res.status(400).json({ success: false, message: 'Password must be at least 4 characters.' });
    }
    if (trimmedPassword && trimmedPassword.length > 100) {
      return res.status(400).json({ success: false, message: 'Password must be 100 characters or fewer.' });
    }

    const [dup] = await db.execute(
      'SELECT id FROM delivery_partners WHERE business_id = ? AND location_id = ? AND phone = ? LIMIT 1',
      [businessId, locationId, trimmedPhone]
    );
    if (dup.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'A delivery partner with this phone number already exists at this location.',
      });
    }

    const storedPassword = trimmedPassword ? encryptPartnerPassword(trimmedPassword) : null;
    const [ins] = await db.execute(
      'INSERT INTO delivery_partners (business_id, location_id, name, phone, password_hash, status) VALUES (?, ?, ?, ?, ?, ?)',
      [businessId, locationId, trimmedName.substring(0, 150), trimmedPhone.substring(0, 30), storedPassword, statusVal]
    );
    const [rows] = await db.execute('SELECT * FROM delivery_partners WHERE id = ? LIMIT 1', [ins.insertId]);

    return res.status(201).json({
      success: true,
      message: 'Delivery partner added successfully.',
      partner: formatPartnerRow(rows[0]),
    });
  } catch (error) {
    console.error('createDeliveryPartner error:', error);
    return res.status(500).json({ success: false, message: 'Failed to add delivery partner.' });
  }
}

async function updateDeliveryPartner(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({ success: false, message: 'Invalid partner ID.' });
    }

    const [existingRows] = await db.execute(
      'SELECT * FROM delivery_partners WHERE id = ? AND business_id = ? LIMIT 1',
      [id, businessId]
    );
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Delivery partner not found.' });
    }
    const existing = existingRows[0];

    const { name, phone, status, password } = req.body || {};
    const nextName = name !== undefined ? String(name || '').trim() : existing.name;
    const nextPhone = phone !== undefined ? String(phone || '').trim() : existing.phone;
    const nextStatus = status === 'Inactive' ? 'Inactive' : (status === 'Active' ? 'Active' : existing.status);
    const trimmedPassword = password !== undefined && password !== null ? String(password).trim() : '';

    if (!nextName) {
      return res.status(400).json({ success: false, message: 'Partner name is required.' });
    }
    if (!nextPhone) {
      return res.status(400).json({ success: false, message: 'Phone number is required.' });
    }
    if (trimmedPassword) {
      return res.status(400).json({
        success: false,
        message: 'To change the password, use Reset Password with admin password verification.',
      });
    }

    const [dup] = await db.execute(
      'SELECT id FROM delivery_partners WHERE business_id = ? AND location_id = ? AND phone = ? AND id <> ? LIMIT 1',
      [businessId, existing.location_id, nextPhone, id]
    );
    if (dup.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Another delivery partner with this phone number already exists at this location.',
      });
    }

    await db.execute(
      'UPDATE delivery_partners SET name = ?, phone = ?, status = ? WHERE id = ? AND business_id = ?',
      [nextName.substring(0, 150), nextPhone.substring(0, 30), nextStatus, id, businessId]
    );
    const [updatedRows] = await db.execute('SELECT * FROM delivery_partners WHERE id = ? LIMIT 1', [id]);
    return res.status(200).json({
      success: true,
      message: 'Delivery partner updated successfully.',
      partner: formatPartnerRow(updatedRows[0]),
    });
  } catch (error) {
    console.error('updateDeliveryPartner error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update delivery partner.' });
  }
}

async function viewDeliveryPartnerPassword(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({ success: false, message: 'Invalid partner ID.' });
    }

    const verified = await verifyCurrentAdminPassword(req, res, businessId, req.body?.admin_password);
    if (!verified) return;

    const [rows] = await db.execute(
      'SELECT id, password_hash FROM delivery_partners WHERE id = ? AND business_id = ? LIMIT 1',
      [id, businessId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Delivery partner not found.' });
    }

    const partner = rows[0];
    if (!partner.password_hash) {
      return res.status(404).json({
        success: false,
        message: 'No login password has been set for this partner yet.',
      });
    }
    if (!isEncryptedPassword(partner.password_hash)) {
      return res.status(409).json({
        success: false,
        message: 'This password was stored as a legacy one-way hash. Use Reset Password to set a viewable password.',
      });
    }

    let plainPassword = null;
    try {
      plainPassword = decryptPartnerPassword(partner.password_hash);
    } catch {
      plainPassword = null;
    }
    if (plainPassword === null) {
      return res.status(500).json({
        success: false,
        message: 'Unable to retrieve the stored password. Please use Reset Password to set a new one.',
      });
    }

    return res.status(200).json({
      success: true,
      password: plainPassword,
    });
  } catch (error) {
    console.error('viewDeliveryPartnerPassword error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve partner password.' });
  }
}

async function resetDeliveryPartnerPassword(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({ success: false, message: 'Invalid partner ID.' });
    }

    const newPassword = String(req.body?.new_password ?? '').trim();
    const confirmPassword = String(req.body?.confirm_password ?? '').trim();

    if (!newPassword) {
      return res.status(400).json({ success: false, message: 'New password is required.' });
    }
    if (newPassword.length < 4) {
      return res.status(400).json({ success: false, message: 'New password must be at least 4 characters.' });
    }
    if (newPassword.length > 100) {
      return res.status(400).json({ success: false, message: 'New password must be 100 characters or fewer.' });
    }
    if (!confirmPassword) {
      return res.status(400).json({ success: false, message: 'Please confirm the new password.' });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ success: false, message: 'New password and confirm password do not match.' });
    }

    const verified = await verifyCurrentAdminPassword(req, res, businessId, req.body?.admin_password);
    if (!verified) return;

    const [existingRows] = await db.execute(
      'SELECT id FROM delivery_partners WHERE id = ? AND business_id = ? LIMIT 1',
      [id, businessId]
    );
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Delivery partner not found.' });
    }

    const nextStored = encryptPartnerPassword(newPassword);
    await db.execute(
      'UPDATE delivery_partners SET password_hash = ? WHERE id = ? AND business_id = ?',
      [nextStored, id, businessId]
    );
    const [updatedRows] = await db.execute('SELECT * FROM delivery_partners WHERE id = ? LIMIT 1', [id]);

    return res.status(200).json({
      success: true,
      message: 'Delivery partner password reset successfully.',
      partner: formatPartnerRow(updatedRows[0]),
    });
  } catch (error) {
    console.error('resetDeliveryPartnerPassword error:', error);
    return res.status(500).json({ success: false, message: 'Failed to reset partner password.' });
  }
}

async function toggleDeliveryPartnerStatus(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({ success: false, message: 'Invalid partner ID.' });
    }
    const [rows] = await db.execute(
      'SELECT * FROM delivery_partners WHERE id = ? AND business_id = ? LIMIT 1',
      [id, businessId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Delivery partner not found.' });
    }
    const requested = req.body?.status;
    const nextStatus = (requested === 'Active' || requested === 'Inactive')
      ? requested
      : (rows[0].status === 'Active' ? 'Inactive' : 'Active');

    await db.execute(
      'UPDATE delivery_partners SET status = ? WHERE id = ? AND business_id = ?',
      [nextStatus, id, businessId]
    );
    const [updated] = await db.execute('SELECT * FROM delivery_partners WHERE id = ? LIMIT 1', [id]);
    return res.status(200).json({
      success: true,
      message: `Delivery partner marked ${nextStatus}.`,
      partner: formatPartnerRow(updated[0]),
    });
  } catch (error) {
    console.error('toggleDeliveryPartnerStatus error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update partner status.' });
  }
}

async function deleteDeliveryPartner(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({ success: false, message: 'Invalid partner ID.' });
    }
    const [rows] = await db.execute(
      'SELECT id FROM delivery_partners WHERE id = ? AND business_id = ? LIMIT 1',
      [id, businessId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Delivery partner not found.' });
    }

    const [[activeAssigned]] = await db.execute(
      `SELECT COUNT(*) AS cnt FROM delivery_orders
        WHERE delivery_partner_id = ? AND business_id = ?
          AND delivery_status IN ('Accepted', 'Started', 'OutForDelivery')`,
      [id, businessId]
    );
    if (Number(activeAssigned?.cnt || 0) > 0) {
      return res.status(409).json({
        success: false,
        message: 'Cannot delete partner currently assigned to an in-progress delivery order. Reassign or complete first.',
      });
    }

    await db.execute('DELETE FROM delivery_partners WHERE id = ? AND business_id = ?', [id, businessId]);
    return res.status(200).json({ success: true, message: 'Delivery partner deleted successfully.' });
  } catch (error) {
    console.error('deleteDeliveryPartner error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete delivery partner.' });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  ADMIN PANEL — DELIVERY CONFIGURATION & BANNERS (Logo + Banners only)
// ═══════════════════════════════════════════════════════════════════════════

async function getAdminDeliveryConfig(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const locationId = await resolveDeliveryReadLocation(req, businessId);
    if (!locationId) {
      return res.status(400).json({ success: false, message: 'Location ID is required.' });
    }

    const [rows] = await db.execute(
      'SELECT * FROM delivery_configurations WHERE business_id = ? AND location_id = ? LIMIT 1',
      [businessId, locationId]
    );
    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: locationId,
      config: formatDeliveryConfig(rows[0] || null, req, businessId, locationId),
    });
  } catch (error) {
    console.error('getAdminDeliveryConfig error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load delivery configuration.' });
  }
}

async function saveAdminDeliveryConfig(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const locationId = await resolveDeliveryWriteLocation(req, res);
    if (!locationId) return;

    const body = req.body?.config || req.body || {};
    const [existingRows] = await db.execute(
      'SELECT * FROM delivery_configurations WHERE business_id = ? AND location_id = ? LIMIT 1',
      [businessId, locationId]
    );
    const existing = existingRows[0] || {};

    const feeRaw = body.delivery_fee !== undefined ? parseFloat(body.delivery_fee) : parseFloat(existing.delivery_fee || 0);
    const deliveryFee = Number.isFinite(feeRaw) && feeRaw >= 0 ? round2(feeRaw) : 0.0;
    const heading1 = body.heading_1 !== undefined ? (String(body.heading_1).trim() || 'Fresh Food,') : (existing.heading_1 ?? 'Fresh Food,');
    const color1 = body.color_1 !== undefined && isValidHexColor(body.color_1) ? body.color_1.trim() : (existing.color_1 || '#111827');
    const heading2 = body.heading_2 !== undefined ? (String(body.heading_2).trim() || 'Delivered Fast') : (existing.heading_2 ?? 'Delivered Fast');
    const color2 = body.color_2 !== undefined && isValidHexColor(body.color_2) ? body.color_2.trim() : (existing.color_2 || '#16a34a');
    const productLayout = body.product_layout !== undefined
      ? (String(body.product_layout).trim().toLowerCase() === 'layout_2' ? 'layout_2' : 'layout_1')
      : (existing.product_layout === 'layout_2' ? 'layout_2' : 'layout_1');
    const isActive = body.is_active !== undefined ? (body.is_active ? 1 : 0) : (existing.is_active != null ? Number(existing.is_active) : 1);

    await db.execute(
      `INSERT INTO delivery_configurations
        (business_id, location_id, logo_url, delivery_fee, heading_1, color_1, heading_2, color_2, product_layout, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         delivery_fee = VALUES(delivery_fee),
         heading_1 = VALUES(heading_1),
         color_1 = VALUES(color_1),
         heading_2 = VALUES(heading_2),
         color_2 = VALUES(color_2),
         product_layout = VALUES(product_layout),
         is_active = VALUES(is_active)`,
      [businessId, locationId, existing.logo_url || null, deliveryFee, heading1, color1, heading2, color2, productLayout, isActive]
    );

    const [updated] = await db.execute(
      'SELECT * FROM delivery_configurations WHERE business_id = ? AND location_id = ? LIMIT 1',
      [businessId, locationId]
    );
    return res.status(200).json({
      success: true,
      message: 'Delivery configuration saved successfully.',
      config: formatDeliveryConfig(updated[0], req, businessId, locationId),
    });
  } catch (error) {
    console.error('saveAdminDeliveryConfig error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save delivery configuration.' });
  }
}

async function uploadDeliveryLogo(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) {
      if (req.file) unlinkUploadedFile(`/uploads/${req.file.filename}`);
      return;
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Please select a logo image file to upload.' });
    }
    const { businessId } = auth;
    const locationId = await resolveDeliveryWriteLocation(req, res);
    if (!locationId) {
      unlinkUploadedFile(`/uploads/${req.file.filename}`);
      return;
    }

    const relativeUrl = `/uploads/${req.file.filename}`;
    const [existingRows] = await db.execute(
      'SELECT logo_url FROM delivery_configurations WHERE business_id = ? AND location_id = ? LIMIT 1',
      [businessId, locationId]
    );
    const oldLogo = existingRows[0]?.logo_url || null;

    await db.execute(
      `INSERT INTO delivery_configurations (business_id, location_id, logo_url)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE logo_url = VALUES(logo_url)`,
      [businessId, locationId, relativeUrl]
    );

    if (oldLogo && oldLogo !== relativeUrl) {
      unlinkUploadedFile(oldLogo);
    }

    const [updated] = await db.execute(
      'SELECT * FROM delivery_configurations WHERE business_id = ? AND location_id = ? LIMIT 1',
      [businessId, locationId]
    );
    return res.status(200).json({
      success: true,
      message: 'Delivery platform logo uploaded successfully.',
      config: formatDeliveryConfig(updated[0], req, businessId, locationId),
    });
  } catch (error) {
    console.error('uploadDeliveryLogo error:', error);
    return res.status(500).json({ success: false, message: 'Failed to upload delivery logo.' });
  }
}

async function deleteDeliveryLogo(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const locationId = await resolveDeliveryWriteLocation(req, res);
    if (!locationId) return;

    const [existingRows] = await db.execute(
      'SELECT logo_url FROM delivery_configurations WHERE business_id = ? AND location_id = ? LIMIT 1',
      [businessId, locationId]
    );
    const oldLogo = existingRows[0]?.logo_url || null;
    await db.execute(
      'UPDATE delivery_configurations SET logo_url = NULL WHERE business_id = ? AND location_id = ?',
      [businessId, locationId]
    );
    if (oldLogo) unlinkUploadedFile(oldLogo);

    const [updated] = await db.execute(
      'SELECT * FROM delivery_configurations WHERE business_id = ? AND location_id = ? LIMIT 1',
      [businessId, locationId]
    );
    return res.status(200).json({
      success: true,
      message: 'Delivery logo removed.',
      config: formatDeliveryConfig(updated[0] || null, req, businessId, locationId),
    });
  } catch (error) {
    console.error('deleteDeliveryLogo error:', error);
    return res.status(500).json({ success: false, message: 'Failed to remove delivery logo.' });
  }
}

async function getAdminDeliveryBanners(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const locationId = await resolveDeliveryReadLocation(req, businessId);
    if (!locationId) {
      return res.status(400).json({ success: false, message: 'Location ID is required.' });
    }

    const [rows] = await db.execute(
      'SELECT * FROM delivery_banners WHERE business_id = ? AND location_id = ? ORDER BY display_order ASC, id DESC',
      [businessId, locationId]
    );
    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: locationId,
      banners: rows.map((b) => formatDeliveryBanner(b, req)),
    });
  } catch (error) {
    console.error('getAdminDeliveryBanners error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load delivery banners.' });
  }
}

async function uploadDeliveryBanner(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) {
      if (req.file) unlinkUploadedFile(`/uploads/${req.file.filename}`);
      return;
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Please select a banner image file.' });
    }
    const { businessId } = auth;
    const locationId = await resolveDeliveryWriteLocation(req, res);
    if (!locationId) {
      unlinkUploadedFile(`/uploads/${req.file.filename}`);
      return;
    }

    const relativeUrl = `/uploads/${req.file.filename}`;
    const title = req.body?.title ? String(req.body.title).trim().substring(0, 150) : '';
    const displayOrder = parseInt(req.body?.display_order, 10) || 0;
    const isActive = req.body?.is_active !== undefined ? (String(req.body.is_active) === 'false' || req.body.is_active === false || req.body.is_active === '0' ? 0 : 1) : 1;

    const [ins] = await db.execute(
      'INSERT INTO delivery_banners (business_id, location_id, image_url, title, display_order, is_active) VALUES (?, ?, ?, ?, ?, ?)',
      [businessId, locationId, relativeUrl, title, displayOrder, isActive]
    );
    const [rows] = await db.execute('SELECT * FROM delivery_banners WHERE id = ? LIMIT 1', [ins.insertId]);

    return res.status(201).json({
      success: true,
      message: 'Delivery banner added successfully.',
      banner: formatDeliveryBanner(rows[0], req),
    });
  } catch (error) {
    console.error('uploadDeliveryBanner error:', error);
    return res.status(500).json({ success: false, message: 'Failed to upload delivery banner.' });
  }
}

async function updateDeliveryBanner(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({ success: false, message: 'Invalid banner ID.' });
    }

    const [rows] = await db.execute(
      'SELECT * FROM delivery_banners WHERE id = ? AND business_id = ? LIMIT 1',
      [id, businessId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Delivery banner not found.' });
    }
    const existing = rows[0];
    const nextTitle = req.body?.title !== undefined ? String(req.body.title || '').trim().substring(0, 150) : existing.title;
    const nextOrder = req.body?.display_order !== undefined ? (parseInt(req.body.display_order, 10) || 0) : existing.display_order;
    const nextActive = req.body?.is_active !== undefined ? (req.body.is_active ? 1 : 0) : existing.is_active;

    await db.execute(
      'UPDATE delivery_banners SET title = ?, display_order = ?, is_active = ? WHERE id = ? AND business_id = ?',
      [nextTitle, nextOrder, nextActive, id, businessId]
    );
    const [updated] = await db.execute('SELECT * FROM delivery_banners WHERE id = ? LIMIT 1', [id]);

    return res.status(200).json({
      success: true,
      message: 'Delivery banner updated.',
      banner: formatDeliveryBanner(updated[0], req),
    });
  } catch (error) {
    console.error('updateDeliveryBanner error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update delivery banner.' });
  }
}

async function toggleDeliveryBanner(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({ success: false, message: 'Invalid banner ID.' });
    }

    const [rows] = await db.execute(
      'SELECT * FROM delivery_banners WHERE id = ? AND business_id = ? LIMIT 1',
      [id, businessId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Delivery banner not found.' });
    }
    const nextActive = req.body?.is_active !== undefined
      ? (req.body.is_active ? 1 : 0)
      : (rows[0].is_active ? 0 : 1);

    await db.execute(
      'UPDATE delivery_banners SET is_active = ? WHERE id = ? AND business_id = ?',
      [nextActive, id, businessId]
    );
    const [updated] = await db.execute('SELECT * FROM delivery_banners WHERE id = ? LIMIT 1', [id]);

    return res.status(200).json({
      success: true,
      message: `Banner ${nextActive ? 'enabled' : 'disabled'}.`,
      banner: formatDeliveryBanner(updated[0], req),
    });
  } catch (error) {
    console.error('toggleDeliveryBanner error:', error);
    return res.status(500).json({ success: false, message: 'Failed to toggle delivery banner.' });
  }
}

async function deleteDeliveryBanner(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({ success: false, message: 'Invalid banner ID.' });
    }

    const [rows] = await db.execute(
      'SELECT image_url FROM delivery_banners WHERE id = ? AND business_id = ? LIMIT 1',
      [id, businessId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Delivery banner not found.' });
    }

    await db.execute('DELETE FROM delivery_banners WHERE id = ? AND business_id = ?', [id, businessId]);
    unlinkUploadedFile(rows[0].image_url);

    return res.status(200).json({ success: true, message: 'Delivery banner deleted successfully.' });
  } catch (error) {
    console.error('deleteDeliveryBanner error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete delivery banner.' });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  POS FRONTEND — DELIVERY ORDERS, PARTNER ASSIGNMENT & COMPLETION PROMOTION
// ═══════════════════════════════════════════════════════════════════════════

/**
 * GET /api/delivery/orders
 * Returns active unscheduled delivery orders for the staff user's current business and location.
 * Excludes Completed orders (and Cancelled by default) as well as any scheduled orders.
 */
async function getPosDeliveryOrders(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const locationId = await resolveDeliveryReadLocation(req, businessId);
    if (!locationId) {
      return res.status(400).json({ success: false, message: 'Location ID is required.' });
    }

    let sql = `
      SELECT d.*,
             c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
             c.latitude AS customer_latitude, c.longitude AS customer_longitude,
             dp.name AS partner_name, dp.phone AS partner_phone,
             l.name AS restaurant_name, l.address AS restaurant_address,
             l.formatted_address AS restaurant_formatted_address,
             l.latitude AS restaurant_latitude, l.longitude AS restaurant_longitude
        FROM delivery_orders d
        LEFT JOIN customers c ON c.id = d.customer_id
        LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
        LEFT JOIN locations l ON l.id = d.location_id
       WHERE d.business_id = ?
         AND d.location_id = ?
         AND COALESCE(d.is_scheduled, 0) = 0
         AND d.delivery_status IN (${ACTIVE_POS_DELIVERY_STATUSES.map(() => '?').join(', ')})`;
    const params = [businessId, locationId, ...ACTIVE_POS_DELIVERY_STATUSES];

    const search = String(req.query.search || '').trim();
    if (search) {
      const wildcard = `%${search}%`;
      sql += ' AND (d.order_number LIKE ? OR c.name LIKE ? OR c.phone LIKE ? OR d.delivery_address LIKE ?)';
      params.push(wildcard, wildcard, wildcard, wildcard);
    }
    sql += ' ORDER BY d.created_at DESC, d.id DESC LIMIT 200';

    const [rows] = await db.execute(sql, params);
    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: locationId,
      orders: rows.map(formatDeliveryOrder),
    });
  } catch (error) {
    console.error('getPosDeliveryOrders error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load delivery orders.' });
  }
}

async function getDeliveryOrderById(req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({ success: false, message: 'Invalid delivery order ID.' });
    }
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;

    const [rows] = await db.execute(
      `SELECT d.*,
              c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
              c.latitude AS customer_latitude, c.longitude AS customer_longitude,
              dp.name AS partner_name, dp.phone AS partner_phone,
              l.name AS restaurant_name, l.address AS restaurant_address,
              l.formatted_address AS restaurant_formatted_address,
              l.latitude AS restaurant_latitude, l.longitude AS restaurant_longitude
         FROM delivery_orders d
         LEFT JOIN customers c ON c.id = d.customer_id
         LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
         LEFT JOIN locations l ON l.id = d.location_id
        WHERE d.id = ? AND d.business_id = ?
        LIMIT 1`,
      [id, businessId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Delivery order not found.' });
    }

    return res.status(200).json({
      success: true,
      order: formatDeliveryOrder(rows[0]),
    });
  } catch (error) {
    console.error('getDeliveryOrderById error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch delivery order details.' });
  }
}

async function assignDeliveryPartner(req, res) {
  let conn;
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const orderId = parseInt(req.params.id, 10);
    const partnerId = parseInt(req.body?.delivery_partner_id, 10);
    if (!orderId || isNaN(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid delivery order ID.' });
    }
    if (!partnerId || isNaN(partnerId)) {
      return res.status(400).json({ success: false, message: 'Valid delivery partner ID is required.' });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    const [ordRows] = await conn.execute(
      'SELECT * FROM delivery_orders WHERE id = ? AND business_id = ? LIMIT 1 FOR UPDATE',
      [orderId, businessId]
    );
    if (ordRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Delivery order not found.' });
    }
    const orderRow = ordRows[0];

    if (req.locationScope === 'single' && req.locationId && Number(orderRow.location_id) !== Number(req.locationId)) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: 'Order does not belong to the selected location.' });
    }
    if (orderRow.delivery_status === 'Completed' || orderRow.delivery_status === 'Cancelled') {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `Cannot assign delivery partner to a ${orderRow.delivery_status} order.`,
      });
    }

    const [partnerRows] = await conn.execute(
      'SELECT * FROM delivery_partners WHERE id = ? AND business_id = ? AND location_id = ? LIMIT 1',
      [partnerId, businessId, orderRow.location_id]
    );
    if (partnerRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({
        success: false,
        message: 'Selected delivery partner does not belong to this business location.',
      });
    }
    if (partnerRows[0].status !== 'Active') {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Selected delivery partner is currently Inactive.',
      });
    }

    await conn.execute(
      'UPDATE delivery_orders SET delivery_partner_id = ? WHERE id = ? AND business_id = ?',
      [partnerId, orderId, businessId]
    );

    const [updatedRows] = await conn.execute(
      `SELECT d.*,
              c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
              dp.name AS partner_name, dp.phone AS partner_phone
         FROM delivery_orders d
         LEFT JOIN customers c ON c.id = d.customer_id
         LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
        WHERE d.id = ? LIMIT 1`,
      [orderId]
    );
    await conn.commit();

    return res.status(200).json({
      success: true,
      message: 'Delivery partner assigned successfully.',
      order: formatDeliveryOrder(updatedRows[0]),
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('assignDeliveryPartner error:', error);
    return res.status(500).json({ success: false, message: 'Failed to assign delivery partner.' });
  } finally {
    if (conn) conn.release();
  }
}

/**
 * Inside an active transaction with `deliveryRow` locked (`FOR UPDATE`), promotes a
 * Completed delivery order into the main `orders`, `order_items`, and `order_payments`
 * tables once and links `delivery_orders.main_order_id` idempotently.
 */
async function promoteCompletedDeliveryOrderToMainOrders(conn, deliveryRow, actorUser = null) {
  if (deliveryRow.main_order_id) {
    const [existingMain] = await conn.execute(
      'SELECT id, order_number FROM orders WHERE id = ? LIMIT 1',
      [deliveryRow.main_order_id]
    );
    return {
      mainOrderId: Number(deliveryRow.main_order_id),
      mainOrderNumber: existingMain[0]?.order_number || deliveryRow.order_number,
      alreadyExisted: true,
    };
  }

  // Also guard by UNIQUE orders.delivery_order_id
  const [alreadyLinked] = await conn.execute(
    'SELECT id, order_number FROM orders WHERE delivery_order_id = ? LIMIT 1',
    [deliveryRow.id]
  );
  if (alreadyLinked.length > 0) {
    return {
      mainOrderId: Number(alreadyLinked[0].id),
      mainOrderNumber: alreadyLinked[0].order_number,
      alreadyExisted: true,
    };
  }

  const businessId = String(deliveryRow.business_id).trim();
  const locationId = Number(deliveryRow.location_id);

  let mainOrderNumber = String(deliveryRow.order_number || '').trim();
  if (!mainOrderNumber || !(await isOrderNumberAvailable(conn, mainOrderNumber, businessId))) {
    mainOrderNumber = await generateDeliveryOrderNumber(conn, businessId);
  }

  const cashShiftId = await findOpenCashShiftId(businessId, conn, locationId);
  const payableAmt = round2(deliveryRow.grand_total);
  const roAmt = round2(deliveryRow.round_off_amount || 0);
  const origAmt = round2(payableAmt - roAmt);
  const storedItems = parseJsonField(deliveryRow.order_items, []);
  const itemsArr = Array.isArray(storedItems) ? storedItems : [];
  const rawTaxBreakdown = parseJsonField(deliveryRow.tax_breakdown, []);

  const { insertId: mainOrderId } = await insertUnifiedOrderRow(conn, 'orders', {
    order_number: mainOrderNumber,
    business_id: businessId,
    location_id: locationId,
    delivery_order_id: deliveryRow.id,
    delivery_partner_id: deliveryRow.delivery_partner_id || null,
    delivery_fee: round2(deliveryRow.delivery_fee || 0),
    delivery_address: deliveryRow.delivery_address || null,
    subtotal: round2(deliveryRow.subtotal),
    discount_type: 'none',
    discount_value: 0,
    discount_amount: round2(deliveryRow.discount_amount || 0),
    tax_group_id: deliveryRow.tax_group_id ?? null,
    tax_group_name: deliveryRow.tax_group_name ?? null,
    tax_percentage: round2(deliveryRow.tax_percentage || 0),
    tax_amount: round2(deliveryRow.tax_amount || 0),
    tax_breakdown: Array.isArray(rawTaxBreakdown) && rawTaxBreakdown.length > 0
      ? JSON.stringify(rawTaxBreakdown)
      : null,
    grand_total: payableAmt,
    original_amount: origAmt,
    round_off_amount: roAmt,
    payable_amount: payableAmt,
    round_off_enabled: Math.abs(roAmt) > 0 ? 1 : 0,
    round_off_type: Math.abs(roAmt) > 0 ? (roAmt >= 0 ? 'Round Up' : 'Round Down') : null,
    payment_status: 'Paid',
    order_status: 'Completed',
    order_type: 'Delivery',
    order_source: 'Food Delivery',
    customer_id: deliveryRow.customer_id,
    payment_method: deliveryRow.payment_method || 'Cash',
    terminal_name: 'Food Delivery',
    terminal_type: null,
    user_id: actorUser?.id ?? null,
    username: actorUser?.username ?? null,
    cash_shift_id: cashShiftId,
    notes: deliveryRow.notes || null,
    revision_number: 1,
  });

  for (const it of itemsArr) {
    const qty = Math.max(1, parseInt(it.quantity, 10) || 1);
    const price = round2(it.price || 0);
    const total = round2(it.total != null ? it.total : price * qty);
    const itemTaxJson = it.tax_breakdown
      ? (typeof it.tax_breakdown === 'string' ? it.tax_breakdown : JSON.stringify(it.tax_breakdown))
      : null;

    const [insItem] = await conn.execute(
      `INSERT INTO order_items
         (order_id, business_id, location_id, product_id, variation_id, variation_sku, variation_barcode,
          variation_label, variation_options_json, product_name, quantity, price, total, tax_breakdown,
          product_type, base_price, modifiers_total, combo_items_json, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        mainOrderId,
        businessId,
        locationId,
        it.product_id || null,
        it.variation_id || null,
        it.variation_sku || null,
        it.variation_barcode || null,
        it.variation_label || null,
        it.variation_options_json
          ? (typeof it.variation_options_json === 'string'
            ? it.variation_options_json
            : JSON.stringify(it.variation_options_json))
          : null,
        it.product_name || 'Product',
        qty,
        price,
        total,
        itemTaxJson,
        it.product_type || 'normal',
        it.base_price != null ? round2(it.base_price) : price,
        round2(it.modifiers_total || 0),
        it.combo_items_json
          ? (typeof it.combo_items_json === 'string' ? it.combo_items_json : JSON.stringify(it.combo_items_json))
          : null,
        it.notes || null,
      ]
    );

    const mods = Array.isArray(it.resolved_modifiers) ? it.resolved_modifiers : [];
    if (mods.length > 0) {
      await persistOrderItemModifiers(conn, mainOrderId, insItem.insertId, businessId, qty, mods, locationId);
    }
  }

  // Legacy pre-migration delivery orders created with stock_deducted = 0 still deduct cleanly once
  if (Number(deliveryRow.stock_deducted) !== 1) {
    await stockService.applyTransactionalStockDelta(conn, {
      businessId,
      locationId,
      items: itemsToInsert,
      previousQtyMap: null,
      orderId: mainOrderId,
      orderNumber: mainOrderNumber,
      userId: actorUser?.id ?? null,
      changeTypeSale: 'Sale',
      notesPrefix: 'Sold in Delivery Order',
      throwOnInsufficient: true,
    });
    await conn.execute('UPDATE delivery_orders SET stock_deducted = 1 WHERE id = ?', [deliveryRow.id]);
  }

  await recordOrderPayments(conn, {
    orderId: mainOrderId,
    orderNumber: mainOrderNumber,
    businessId,
    locationId,
    cashShiftId,
    paymentMethod: deliveryRow.payment_method || 'Cash',
    payableAmount: payableAmt,
  });

  if (deliveryRow.customer_id) {
    await applyOrderPointsOnCompletion(conn, {
      businessId,
      locationId,
      customerId: deliveryRow.customer_id,
      orderStatus: 'Completed',
      isCompletingNow: true,
      qualifyingAmount: payableAmt,
      paymentMethod: deliveryRow.payment_method || 'Cash',
    });
  }

  if (await shouldRunOrderCommission(conn, businessId, {}, locationId)) {
    await calculateAndPersistOrderCommission(conn, {
      orderId: mainOrderId,
      businessId,
      locationId,
      userId: actorUser?.id ?? null,
      username: actorUser?.username ?? null,
      orderTotal: payableAmt,
      orderStatus: 'Completed',
      orderType: 'Delivery',
      orderNumber: mainOrderNumber,
      items: itemsArr,
      subtotal: round2(deliveryRow.subtotal),
      discountAmount: round2(deliveryRow.discount_amount || 0),
    });
  }

  return { mainOrderId, mainOrderNumber, alreadyExisted: false };
}

async function updateDeliveryOrderStatus(req, res) {
  let conn;
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { user, businessId } = auth;
    const orderId = parseInt(req.params.id, 10);
    if (!orderId || isNaN(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid delivery order ID.' });
    }

    const nextStatus = normalizeDeliveryStatusInput(req.body?.delivery_status || req.body?.status);
    if (!nextStatus) {
      return res.status(400).json({
        success: false,
        message: 'Valid delivery_status is required (Pending, Accepted, Started, OutForDelivery, Completed, Cancelled).',
      });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT * FROM delivery_orders WHERE id = ? AND business_id = ? LIMIT 1 FOR UPDATE',
      [orderId, businessId]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Delivery order not found.' });
    }
    const current = rows[0];

    if (req.locationScope === 'single' && req.locationId && Number(current.location_id) !== Number(req.locationId)) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: 'Order does not belong to this location.' });
    }

    // Idempotent safe return if Completed is triggered again
    if (current.delivery_status === 'Completed' && nextStatus === 'Completed') {
      const [already] = await conn.execute(
        `SELECT d.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
                dp.name AS partner_name, dp.phone AS partner_phone
           FROM delivery_orders d
           LEFT JOIN customers c ON c.id = d.customer_id
           LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
          WHERE d.id = ? LIMIT 1`,
        [orderId]
      );
      await conn.commit();
      return res.status(200).json({
        success: true,
        message: 'Delivery order already completed.',
        main_order_id: current.main_order_id,
        order: formatDeliveryOrder(already[0]),
      });
    }

    if (current.delivery_status === 'Completed' || current.delivery_status === 'Cancelled') {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `Cannot change status from terminal state ${current.delivery_status}.`,
      });
    }

    if (nextStatus !== 'Cancelled' && nextStatus !== 'Pending' && !current.delivery_partner_id) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Assign a delivery partner before advancing the delivery status.',
      });
    }

    if (nextStatus !== 'Cancelled') {
      const currRank = DELIVERY_STEP_RANK[current.delivery_status] ?? 0;
      const nextRank = DELIVERY_STEP_RANK[nextStatus] ?? 0;
      if (nextRank < currRank) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `Cannot move delivery status backward from ${current.delivery_status} to ${nextStatus}.`,
        });
      }
    }

    const setClauses = ['delivery_status = ?'];
    const params = [nextStatus];

    if (nextStatus === 'Accepted' && !current.accepted_at) setClauses.push('accepted_at = NOW()');
    if (nextStatus === 'Started') {
      if (!current.accepted_at) setClauses.push('accepted_at = NOW()');
      if (!current.started_at) setClauses.push('started_at = NOW()');
    }
    if (nextStatus === 'OutForDelivery') {
      if (!current.accepted_at) setClauses.push('accepted_at = NOW()');
      if (!current.started_at) setClauses.push('started_at = NOW()');
      if (!current.out_for_delivery_at) setClauses.push('out_for_delivery_at = NOW()');
    }
    if (nextStatus === 'Cancelled') {
      setClauses.push('cancelled_at = COALESCE(cancelled_at, NOW())');
      if (Number(current.stock_deducted) === 1 && Number(current.stock_restored) !== 1) {
        const rawItems = parseJsonField(current.order_items, []);
        if (Array.isArray(rawItems) && rawItems.length > 0) {
          await stockService.restoreOrderStock(conn, {
            businessId,
            locationId: current.location_id,
            items: rawItems,
            orderId: current.main_order_id || null,
            userId: user?.id ?? null,
            changeType: 'Cancellation',
            notes: `Restocked from Cancelled Delivery #${current.order_number}`,
            enforceOrderItemCap: false,
          });
        }
        setClauses.push('stock_restored = 1');
      }
    }

    let promotedMainOrderId = current.main_order_id || null;
    if (nextStatus === 'Completed') {
      const promo = await promoteCompletedDeliveryOrderToMainOrders(conn, current, user);
      promotedMainOrderId = promo.mainOrderId;
      if (!current.accepted_at) setClauses.push('accepted_at = NOW()');
      if (!current.started_at) setClauses.push('started_at = NOW()');
      if (!current.out_for_delivery_at) setClauses.push('out_for_delivery_at = NOW()');
      setClauses.push('completed_at = COALESCE(completed_at, NOW())');
      setClauses.push("payment_status = 'Paid'");
      setClauses.push('main_order_id = ?');
      params.push(promotedMainOrderId);
    }

    params.push(orderId, businessId);
    await conn.execute(
      `UPDATE delivery_orders SET ${setClauses.join(', ')} WHERE id = ? AND business_id = ?`,
      params
    );

    const [updatedRows] = await conn.execute(
      `SELECT d.*,
              c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
              dp.name AS partner_name, dp.phone AS partner_phone
         FROM delivery_orders d
         LEFT JOIN customers c ON c.id = d.customer_id
         LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
        WHERE d.id = ? LIMIT 1`,
      [orderId]
    );
    await conn.commit();
    conn.release();
    conn = null;

    const updatedOrder = updatedRows[0];
    if (nextStatus === 'Started' && updatedOrder) {
      await createTicketForDeliveryOrder(updatedOrder);
    } else if (nextStatus === 'OutForDelivery' || nextStatus === 'Completed') {
      await closeTicketsForDeliveryOrder(orderId, businessId, updatedOrder || current, { isVoided: false });
    } else if (nextStatus === 'Cancelled') {
      await closeTicketsForDeliveryOrder(orderId, businessId, updatedOrder || current, { isVoided: true });
    }

    return res.status(200).json({
      success: true,
      message: `Delivery status updated to ${nextStatus}.`,
      main_order_id: promotedMainOrderId,
      order: formatDeliveryOrder(updatedOrder),
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    if (error instanceof stockService.InsufficientStockError) {
      return res.status(error.statusCode || 409).json(error.toPayload());
    }
    console.error('updateDeliveryOrderStatus error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update delivery status.' });
  } finally {
    if (conn) conn.release();
  }
}

async function deleteDeliveryOrder(req, res) {
  let conn;
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const orderId = parseInt(req.params.id, 10);
    if (!orderId || isNaN(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid delivery order ID.' });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, order_number, location_id, delivery_status, main_order_id, order_items, stock_deducted, stock_restored FROM delivery_orders WHERE id = ? AND business_id = ? LIMIT 1 FOR UPDATE',
      [orderId, businessId]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Delivery order not found.' });
    }
    const row = rows[0];
    if (req.locationScope === 'single' && req.locationId && Number(row.location_id) !== Number(req.locationId)) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: 'Order does not belong to this location.' });
    }
    if (row.delivery_status === 'Completed' || row.main_order_id != null) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Completed delivery orders are stored in Sales History and cannot be deleted from Delivery.',
      });
    }

    if (
      row.delivery_status !== 'Cancelled' &&
      Number(row.stock_deducted) === 1 &&
      Number(row.stock_restored) !== 1
    ) {
      const rawItems = parseJsonField(row.order_items, []);
      if (Array.isArray(rawItems) && rawItems.length > 0) {
        await stockService.restoreOrderStock(conn, {
          businessId,
          locationId: row.location_id,
          items: rawItems,
          orderId: null,
          userId: auth.user?.id ?? null,
          changeType: 'Cancellation',
          notes: `Restocked from Deleted Delivery #${row.order_number || orderId}`,
          enforceOrderItemCap: false,
        });
      }
    }

    await conn.execute('DELETE FROM delivery_orders WHERE id = ? AND business_id = ?', [orderId, businessId]);
    await conn.commit();

    await closeTicketsForDeliveryOrder(orderId, businessId, row, { isVoided: true });

    return res.status(200).json({ success: true, message: 'Delivery order deleted successfully.' });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('deleteDeliveryOrder error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete delivery order.' });
  } finally {
    if (conn) conn.release();
  }
}

/**
 * GET /api/delivery/orders/:id/route
 * Computes (and caches) driving route polyline, distance, and ETA between the
 * branch's saved coordinates and the customer's delivery coordinates using
 * Google Routes API (Compute Routes Essentials: TRAFFIC_UNAWARE + FieldMask).
 */
async function getDeliveryOrderRoute(req, res) {
  try {
    const auth = await requireDeliveryStaff(req, res);
    if (!auth) return;
    const { businessId } = auth;
    const orderId = parseInt(req.params.id, 10);
    if (!orderId || isNaN(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid delivery order ID.' });
    }

    const [rows] = await db.execute(
      `SELECT d.id, d.order_number, d.business_id, d.location_id, d.delivery_address,
              d.delivery_latitude, d.delivery_longitude,
              d.route_distance_meters, d.route_duration_seconds, d.route_polyline, d.route_computed_at,
              c.name AS customer_name, c.latitude AS customer_latitude, c.longitude AS customer_longitude,
              l.name AS restaurant_name, l.address AS restaurant_address,
              l.formatted_address AS restaurant_formatted_address,
              l.latitude AS restaurant_latitude, l.longitude AS restaurant_longitude
         FROM delivery_orders d
         LEFT JOIN customers c ON c.id = d.customer_id
         LEFT JOIN locations l ON l.id = d.location_id
        WHERE d.id = ? AND d.business_id = ?
        LIMIT 1`,
      [orderId, businessId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Delivery order not found.' });
    }
    const row = rows[0];
    if (req.locationScope === 'single' && req.locationId && Number(row.location_id) !== Number(req.locationId)) {
      return res.status(403).json({ success: false, message: 'Order does not belong to this location.' });
    }
    const locationMapEnabled = await isLocationMapModuleEnabled(db, businessId, row.location_id);
    if (!locationMapEnabled) {
      return res.status(403).json({
        success: false,
        message: 'Location & Maps module is not enabled for this location.',
      });
    }

    const originLat = parseCoordOrNull(row.restaurant_latitude);
    const originLng = parseCoordOrNull(row.restaurant_longitude);
    if (!hasValidCoordinates(originLat, originLng)) {
      return res.status(422).json({
        success: false,
        code: 'MISSING_BUSINESS_LOCATION',
        message: 'Business location coordinates are not set. Go to Account -> Add Location to save your restaurant location.',
      });
    }

    const destLat = parseCoordOrNull(
      row.delivery_latitude != null ? row.delivery_latitude : row.customer_latitude
    );
    const destLng = parseCoordOrNull(
      row.delivery_longitude != null ? row.delivery_longitude : row.customer_longitude
    );
    if (!hasValidCoordinates(destLat, destLng)) {
      return res.status(422).json({
        success: false,
        code: 'MISSING_CUSTOMER_LOCATION',
        message: 'Customer has not saved map coordinates for this delivery order.',
        origin: {
          latitude: originLat,
          longitude: originLng,
          label: row.restaurant_name || 'Restaurant',
          address: row.restaurant_formatted_address || row.restaurant_address || null,
        },
      });
    }

    const forceRefresh = req.query?.refresh === 'true' || req.query?.refresh === '1';
    const hasCache =
      !forceRefresh &&
      row.route_computed_at != null &&
      row.route_distance_meters != null &&
      row.route_duration_seconds != null &&
      row.route_polyline;

    let distanceMeters = hasCache ? Number(row.route_distance_meters) : null;
    let durationSeconds = hasCache ? Number(row.route_duration_seconds) : null;
    let polyline = hasCache ? String(row.route_polyline) : null;
    let cached = hasCache;

    if (!hasCache) {
      const serverKey = String(process.env.GOOGLE_MAPS_SERVER_API_KEY || '').trim();
      if (!serverKey) {
        return res.status(503).json({
          success: false,
          code: 'ROUTES_API_KEY_MISSING',
          message: 'GOOGLE_MAPS_SERVER_API_KEY is not configured on the backend server.',
          origin: {
            latitude: originLat,
            longitude: originLng,
            label: row.restaurant_name || 'Restaurant',
            address: row.restaurant_formatted_address || row.restaurant_address || null,
          },
          destination: {
            latitude: destLat,
            longitude: destLng,
            label: row.customer_name || 'Customer',
            address: row.delivery_address || null,
          },
        });
      }

      const routeRes = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': serverKey,
          'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline',
        },
        body: JSON.stringify({
          origin: {
            location: {
              latLng: { latitude: originLat, longitude: originLng },
            },
          },
          destination: {
            location: {
              latLng: { latitude: destLat, longitude: destLng },
            },
          },
          travelMode: 'DRIVE',
          routingPreference: 'TRAFFIC_UNAWARE',
          computeAlternativeRoutes: false,
          units: 'METRIC',
        }),
      });

      if (!routeRes.ok) {
        const errText = await routeRes.text().catch(() => '');
        console.error('Routes API HTTP error:', routeRes.status, errText);
        return res.status(502).json({
          success: false,
          code: 'ROUTES_API_ERROR',
          message: 'Unable to calculate driving route from Google Routes API.',
        });
      }

      const routeJson = await routeRes.json();
      const firstRoute = Array.isArray(routeJson?.routes) ? routeJson.routes[0] : null;
      if (!firstRoute) {
        return res.status(404).json({
          success: false,
          code: 'ROUTE_NOT_FOUND',
          message: 'No driving route was found between the restaurant and customer locations.',
        });
      }

      distanceMeters = Number.isFinite(Number(firstRoute.distanceMeters))
        ? Number(firstRoute.distanceMeters)
        : 0;
      durationSeconds = parseGoogleDurationSeconds(firstRoute.duration) ?? 0;
      polyline = String(firstRoute.polyline?.encodedPolyline || '');

      await db.execute(
        `UPDATE delivery_orders
            SET delivery_latitude = COALESCE(delivery_latitude, ?),
                delivery_longitude = COALESCE(delivery_longitude, ?),
                route_distance_meters = ?,
                route_duration_seconds = ?,
                route_polyline = ?,
                route_computed_at = NOW()
          WHERE id = ? AND business_id = ?`,
        [destLat, destLng, distanceMeters, durationSeconds, polyline, orderId, businessId]
      ).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      order_id: Number(row.id),
      order_number: row.order_number,
      cached,
      origin: {
        latitude: originLat,
        longitude: originLng,
        label: row.restaurant_name || 'Restaurant',
        address: row.restaurant_formatted_address || row.restaurant_address || null,
      },
      destination: {
        latitude: destLat,
        longitude: destLng,
        label: row.customer_name || 'Customer',
        address: row.delivery_address || null,
      },
      distance_meters: distanceMeters,
      distance_text: formatDistanceMeters(distanceMeters),
      duration_seconds: durationSeconds,
      duration_text: formatDurationSeconds(durationSeconds),
      polyline,
    });
  } catch (error) {
    console.error('getDeliveryOrderRoute error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load delivery route.' });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  DELIVERY PARTNER APP ENDPOINTS (Business/Location Scoped JWT)
// ═══════════════════════════════════════════════════════════════════════════

function requireDeliveryPartner(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const [scheme, token] = authHeader.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ success: false, message: 'Delivery partner authentication required.' });
  }
  try {
    const payload = jwt.verify(token, PARTNER_JWT_SECRET);
    if (
      !payload ||
      payload.role !== 'delivery_partner' ||
      payload.type !== 'delivery_partner' ||
      !payload.partner_id
    ) {
      return res.status(403).json({ success: false, message: 'Invalid delivery partner token.' });
    }
    if (req.businessId && String(payload.business_id).trim() !== String(req.businessId).trim()) {
      return res.status(403).json({ success: false, message: 'Partner token does not match this business.' });
    }
    if (req.locationScope === 'single' && req.locationId && Number(payload.location_id) !== Number(req.locationId)) {
      return res.status(403).json({ success: false, message: 'Partner token does not match this location.' });
    }
    req.deliveryPartner = payload;
    return next();
  } catch (_) {
    return res.status(401).json({ success: false, message: 'Session expired or invalid. Please sign in again.' });
  }
}

/**
 * POST /api/delivery/partner/login
 * Authenticates a delivery partner scoped to (business_id, location_id, phone).
 */
async function partnerLogin(req, res) {
  try {
    const businessId = await resolveDeliveryBusiness(req, res);
    if (!businessId) return;
    const locationId = await resolveDeliveryReadLocation(req, businessId);
    if (!locationId) {
      return res.status(400).json({ success: false, message: 'Location ID is required.' });
    }

    const phone = String(req.body?.phone || '').trim();
    const password = String(req.body?.password || '').trim();
    if (!phone || !password) {
      return res.status(400).json({ success: false, message: 'Phone number and password are required.' });
    }

    const [rows] = await db.execute(
      `SELECT dp.*, l.name AS location_name
         FROM delivery_partners dp
         LEFT JOIN locations l ON l.id = dp.location_id
        WHERE dp.business_id = ? AND dp.location_id = ? AND dp.phone = ?
        LIMIT 1`,
      [businessId, locationId, phone]
    );
    if (rows.length === 0) {
      return res.status(401).json({ success: false, message: 'Invalid phone number or password.' });
    }
    const partner = rows[0];
    if (partner.status !== 'Active') {
      return res.status(403).json({ success: false, message: 'Your delivery partner account is inactive.' });
    }
    if (!partner.password_hash) {
      return res.status(401).json({
        success: false,
        message: 'No login password has been set for this partner. Please ask your admin to set one.',
      });
    }

    const ok = await verifyPartnerPassword(password, partner.password_hash);
    if (!ok) {
      return res.status(401).json({ success: false, message: 'Invalid phone number or password.' });
    }

    await db.execute('UPDATE delivery_partners SET last_login_at = NOW() WHERE id = ?', [partner.id]).catch(() => {});

    const token = jwt.sign(
      {
        partner_id: Number(partner.id),
        business_id: String(partner.business_id),
        location_id: Number(partner.location_id),
        name: partner.name,
        phone: partner.phone,
        role: 'delivery_partner',
        type: 'delivery_partner',
      },
      PARTNER_JWT_SECRET,
      { expiresIn: '14d' }
    );

    const locationMapEnabled = await isLocationMapModuleEnabled(db, businessId, locationId);

    return res.status(200).json({
      success: true,
      token,
      module_location_map: Boolean(locationMapEnabled),
      partner: {
        ...formatPartnerRow(partner),
        location_name: partner.location_name || null,
      },
    });
  } catch (error) {
    console.error('partnerLogin error:', error);
    return res.status(500).json({ success: false, message: 'Failed to sign in.' });
  }
}

/**
 * GET /api/delivery/partner/orders
 * Returns ONLY orders assigned to the authenticated delivery partner.
 */
async function getPartnerOrders(req, res) {
  try {
    const partner = req.deliveryPartner;
    const includeCompleted = req.query?.include_completed === 'true' || req.query?.status === 'All';
    const statuses = includeCompleted
      ? DELIVERY_STATUSES.filter((s) => s !== 'Cancelled')
      : ACTIVE_POS_DELIVERY_STATUSES;

    const [rows] = await db.execute(
      `SELECT d.*,
              c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
              c.latitude AS customer_latitude, c.longitude AS customer_longitude,
              dp.name AS partner_name, dp.phone AS partner_phone
         FROM delivery_orders d
         LEFT JOIN customers c ON c.id = d.customer_id
         LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
        WHERE d.business_id = ?
          AND d.location_id = ?
          AND d.delivery_partner_id = ?
          AND COALESCE(d.is_scheduled, 0) = 0
          AND d.delivery_status IN (${statuses.map(() => '?').join(', ')})
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT 200`,
      [partner.business_id, partner.location_id, partner.partner_id, ...statuses]
    );

    const locationMapEnabled = await isLocationMapModuleEnabled(
      db,
      partner.business_id,
      partner.location_id
    );

    return res.status(200).json({
      success: true,
      module_location_map: Boolean(locationMapEnabled),
      orders: rows.map(formatDeliveryOrder),
    });
  } catch (error) {
    console.error('getPartnerOrders error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load assigned orders.' });
  }
}

async function getPartnerOrderById(req, res) {
  try {
    const partner = req.deliveryPartner;
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({ success: false, message: 'Invalid delivery order ID.' });
    }
    const [rows] = await db.execute(
      `SELECT d.*,
              c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
              c.latitude AS customer_latitude, c.longitude AS customer_longitude,
              dp.name AS partner_name, dp.phone AS partner_phone
         FROM delivery_orders d
         LEFT JOIN customers c ON c.id = d.customer_id
         LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
        WHERE d.id = ?
          AND d.business_id = ?
          AND d.location_id = ?
          AND d.delivery_partner_id = ?
        LIMIT 1`,
      [id, partner.business_id, partner.location_id, partner.partner_id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Assigned order not found.' });
    }
    const locationMapEnabled = await isLocationMapModuleEnabled(
      db,
      partner.business_id,
      partner.location_id
    );
    return res.status(200).json({
      success: true,
      module_location_map: Boolean(locationMapEnabled),
      order: formatDeliveryOrder(rows[0]),
    });
  } catch (error) {
    console.error('getPartnerOrderById error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load order details.' });
  }
}

async function updatePartnerOrderStatus(req, res) {
  let conn;
  try {
    const partner = req.deliveryPartner;
    const orderId = parseInt(req.params.id, 10);
    const nextStatus = String(req.body?.delivery_status || '').trim();
    if (!orderId || isNaN(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid delivery order ID.' });
    }
    if (!['Accepted', 'Started', 'OutForDelivery', 'Completed'].includes(nextStatus)) {
      return res.status(400).json({ success: false, message: 'Unsupported delivery status transition.' });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      `SELECT * FROM delivery_orders
        WHERE id = ? AND business_id = ? AND location_id = ? AND delivery_partner_id = ?
        LIMIT 1 FOR UPDATE`,
      [orderId, partner.business_id, partner.location_id, partner.partner_id]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Assigned order not found.' });
    }
    const current = rows[0];
    if (current.delivery_status === 'Completed' || current.delivery_status === 'Cancelled') {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `Order is already ${current.delivery_status}.`,
      });
    }
    const currRank = DELIVERY_STEP_RANK[current.delivery_status] ?? 0;
    const nextRank = DELIVERY_STEP_RANK[nextStatus] ?? 0;
    if (nextRank < currRank) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `Cannot move delivery status backward from ${current.delivery_status} to ${nextStatus}.`,
      });
    }

    const setClauses = ['delivery_status = ?'];
    const params = [nextStatus];
    if (nextStatus === 'Accepted' && !current.accepted_at) setClauses.push('accepted_at = NOW()');
    if (nextStatus === 'Started') {
      if (!current.accepted_at) setClauses.push('accepted_at = NOW()');
      if (!current.started_at) setClauses.push('started_at = NOW()');
    }
    if (nextStatus === 'OutForDelivery') {
      if (!current.accepted_at) setClauses.push('accepted_at = NOW()');
      if (!current.started_at) setClauses.push('started_at = NOW()');
      if (!current.out_for_delivery_at) setClauses.push('out_for_delivery_at = NOW()');
    }
    if (nextStatus === 'Completed') {
      const promo = await promoteCompletedDeliveryOrderToMainOrders(conn, current, {
        id: null,
        username: `Partner: ${partner.name}`,
      });
      if (!current.accepted_at) setClauses.push('accepted_at = NOW()');
      if (!current.started_at) setClauses.push('started_at = NOW()');
      if (!current.out_for_delivery_at) setClauses.push('out_for_delivery_at = NOW()');
      setClauses.push('completed_at = COALESCE(completed_at, NOW())');
      setClauses.push("payment_status = 'Paid'");
      setClauses.push('main_order_id = ?');
      params.push(promo.mainOrderId);
    }

    params.push(orderId, partner.business_id);
    await conn.execute(
      `UPDATE delivery_orders SET ${setClauses.join(', ')} WHERE id = ? AND business_id = ?`,
      params
    );

    const [updatedRows] = await conn.execute(
      `SELECT d.*,
              c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
              c.latitude AS customer_latitude, c.longitude AS customer_longitude,
              dp.name AS partner_name, dp.phone AS partner_phone
         FROM delivery_orders d
         LEFT JOIN customers c ON c.id = d.customer_id
         LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
        WHERE d.id = ? LIMIT 1`,
      [orderId]
    );
    await conn.commit();
    conn.release();
    conn = null;

    const updatedOrder = updatedRows[0];
    if (nextStatus === 'Started' && updatedOrder) {
      await createTicketForDeliveryOrder(updatedOrder);
    } else if (nextStatus === 'OutForDelivery' || nextStatus === 'Completed') {
      await closeTicketsForDeliveryOrder(orderId, partner.business_id, updatedOrder || current, { isVoided: false });
    }

    return res.status(200).json({
      success: true,
      message: `Order status updated to ${nextStatus}.`,
      order: formatDeliveryOrder(updatedOrder),
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('updatePartnerOrderStatus error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update order status.' });
  } finally {
    if (conn) conn.release();
  }
}

module.exports = {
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
};
