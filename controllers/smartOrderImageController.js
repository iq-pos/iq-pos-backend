const multer = require('multer');
const path = require('path');
const fs = require('fs');
const db = require('../config/db');
const { resolveBusinessIdFromReq } = require('../utils/businessValidator');
const {
  QR_ORDER_TYPE_KEY,
  normalizeQrOrderType,
  saveBusinessQrOrderType,
} = require('../utils/qrOrderTypeHelper');
const {
  GUEST_LOGIN_ENABLED_KEY,
  parseBooleanSetting,
  getSettingValue,
} = require('../utils/customerSettingsHelper');
const {
  extractRawLocationId,
  buildJunctionLocationFilterSql,
  resolveWriteLocationIds,
  validateLocationIdsForBusiness,
  hydrateLocationsMap,
  hydrateLocationOverridesMap,
  syncEntityLocations,
  upsertEntityLocationOverrides,
  applyLocationScopedEdit,
  parseNewLocationAssignments,
  resolveTargetLocationIdFromReq,
  getEntityLocationIds,
  parseLocationIds,
  getDefaultLocationForBusiness,
  buildDefaultOverrideJoinSql,
} = require('../utils/locationValidator');

const IMAGE_OVERRIDE_COLS = ['title', 'is_active', 'display_order'];

async function fetchImageRowsWithOverrides(id, locId = null, req = {}) {
  const ovJoin = locId
    ? {
        joinSql: 'LEFT JOIN smart_order_image_locations soil_ov ON soil_ov.image_id = soi.id AND soil_ov.location_id = ?',
        params: [locId],
      }
    : buildDefaultOverrideJoinSql('smart_order_image_locations', 'image_id', 'soi', 'soil_ov', req);
  return db.query(
    `SELECT soi.id, soi.business_id, soi.image_type, soi.image_url,
            COALESCE(soil_ov.title, '') AS title,
            COALESCE(soil_ov.is_active, 1) AS is_active,
            COALESCE(soil_ov.display_order, 0) AS display_order,
            soi.created_at, soi.updated_at
       FROM smart_order_images soi
       ${ovJoin.joinSql}
      WHERE soi.id = ?`,
    [...ovJoin.params, id]
  );
}

async function resolveImageReadLocationId(req, businessId) {
  if (req?.locationScope === 'single' && req.locationId) return Number(req.locationId);
  const rawTableId = req?.query?.tableId || req?.query?.table_id || null;
  if (rawTableId && businessId && !isNaN(parseInt(rawTableId, 10))) {
    const [tRows] = await db.execute(
      'SELECT location_id FROM tables WHERE id = ? AND business_id = ? LIMIT 1',
      [parseInt(rawTableId, 10), businessId]
    );
    if (tRows.length > 0 && tRows[0].location_id) return Number(tRows[0].location_id);
  }
  if (businessId) {
    const def = await getDefaultLocationForBusiness(businessId, db);
    if (def) return Number(def.id);
  }
  return null;
}

async function authorizeSmartOrderImageAccess(imageRow, businessId, req) {
  if (!imageRow) return false;
  if (businessId && imageRow.business_id && String(imageRow.business_id).trim() !== String(businessId).trim()) {
    return false;
  }
  if (!req || !req.locationScope) return true;
  const [locRows] = await db.execute(
    'SELECT location_id FROM smart_order_image_locations WHERE image_id = ?',
    [imageRow.id]
  );
  if (locRows.length === 0) return true;
  const imgLocs = locRows.map((r) => Number(r.location_id));
  if (req.locationScope === 'all') {
    return Array.isArray(req.locationIds) && imgLocs.some((id) => req.locationIds.includes(id));
  }
  return imgLocs.includes(Number(req.locationId));
}

// Ensure uploads directory exists
const uploadDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Multer Storage Configuration for Smart Ordering assets
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname) || '.png';
    cb(null, 'so-' + uniqueSuffix + ext);
  },
});

// Allowed MIME types for Smart Ordering assets (PNG, JPEG, WEBP, GIF, SVG)
const ALLOWED_MIME = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
];

const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: function (req, file, cb) {
    if (ALLOWED_MIME.includes(file.mimetype)) {
      return cb(null, true);
    }
    cb(new Error('UNSUPPORTED_FILE_TYPE'));
  },
});

function handleUploadError(err, req, res, next) {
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

  console.error('smart-order upload error:', err);
  return res.status(500).json({
    success: false,
    message: 'Image upload failed.',
  });
}

/**
 * Normalizes input image type string into 'landing' | 'banner' | 'logo'
 */
function normalizeImageType(type) {
  if (!type || typeof type !== 'string') return null;
  const lower = type.trim().toLowerCase();
  if (lower === 'landing' || lower === 'landing image' || lower === 'landing_image') {
    return 'landing';
  }
  if (lower === 'banner' || lower === 'banner image' || lower === 'banner_image') {
    return 'banner';
  }
  if (lower === 'logo') {
    return 'logo';
  }
  return null;
}

/**
 * Validates hex color code format (#RGB, #RRGGBB, #RRGGBBAA)
 */
function isValidHexColor(color) {
  if (!color || typeof color !== 'string') return false;
  return /^#([A-Fa-f0-9]{3}|[A-Fa-f0-9]{6}|[A-Fa-f0-9]{8})$/.test(color.trim());
}

/**
 * Formats database row into client-friendly image object
 */
function formatImageRow(row, req, locs = [], overrides = null, explicitLocId = null) {
  if (!row) return null;
  const protocol = req ? (req.protocol || 'http') : 'http';
  const host = req ? (req.get('host') || 'localhost:5000') : 'localhost:5000';
  const rawUrl = row.image_url || '';
  const fullUrl =
    rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
      ? rawUrl
      : `${protocol}://${host}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;

  const out = {
    id: Number(row.id),
    location_id: explicitLocId ? Number(explicitLocId) : (locs[0]?.id || null),
    location_ids: locs.map((l) => l.id),
    locations: locs,
    image_type: row.image_type,
    image_url: rawUrl,
    full_url: fullUrl,
    title: row.title || '',
    is_active: Boolean(row.is_active),
    display_order: Number(row.display_order || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (Array.isArray(overrides)) {
    out.location_overrides = overrides;
  }
  return out;
}

/**
 * Enforces single-active Landing/Logo rule within explicit locationIds without
 * clobbering active status in unrelated locations.
 */
async function deactivateCompetingSingleActiveImages(imageType, businessId, excludeImageId, locationIds = []) {
  if (imageType !== 'landing' && imageType !== 'logo') return;
  const cleanLocIds = (locationIds || []).map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n > 0);
  if (cleanLocIds.length === 0) {
    if (businessId) {
      await db.query(
        `UPDATE smart_order_image_locations soil
         INNER JOIN smart_order_images soi ON soi.id = soil.image_id
            SET soil.is_active = 0
          WHERE soi.image_type = ? AND soi.business_id = ? AND soil.image_id <> ?`,
        [imageType, businessId, excludeImageId || 0]
      );
    } else {
      await db.query(
        `UPDATE smart_order_image_locations soil
         INNER JOIN smart_order_images soi ON soi.id = soil.image_id
            SET soil.is_active = 0
          WHERE soi.image_type = ? AND soil.image_id <> ?`,
        [imageType, excludeImageId || 0]
      );
    }
    return;
  }
  const ph = cleanLocIds.map(() => '?').join(', ');
  const bizFilter = businessId ? ' AND soi.business_id = ?' : '';
  const params = businessId
    ? [imageType, excludeImageId || 0, ...cleanLocIds, businessId]
    : [imageType, excludeImageId || 0, ...cleanLocIds];
  await db.query(
    `UPDATE smart_order_image_locations soil
     INNER JOIN smart_order_images soi ON soi.id = soil.image_id
        SET soil.is_active = 0
      WHERE soi.image_type = ? AND soil.image_id <> ?
        AND soil.location_id IN (${ph})${bizFilter}`,
    params
  );
}

/**
 * Helper to fetch current headline & color config (plus QR order type) from settings table
 */
async function fetchHeadlineConfig(businessId = null, locationId = null) {
  let sql = `SELECT setting_key, setting_value, order_type FROM settings 
     WHERE setting_key IN(
    'smart_order_heading_1',
    'smart_order_color_1',
    'smart_order_heading_2',
    'smart_order_color_2',
       'smart_order_product_layout',
    'qr_order_type'
  )`;
  const params = [];
  if (businessId) {
    sql += ' AND business_id = ?';
    params.push(businessId);
  }
  if (locationId && Number.isFinite(Number(locationId)) && Number(locationId) > 0) {
    sql += ' AND location_id = ?';
    params.push(Number(locationId));
  }

  const [rows] = await db.query(sql, params);

  const map = {};
  let qrOrderType = 0; // Default: 0 = Dynamic QR
  for (const r of rows) {
    map[r.setting_key] = r.setting_value;
    if (r.setting_key === QR_ORDER_TYPE_KEY) {
      const rawOt = (r.order_type !== undefined && r.order_type !== null)
        ? r.order_type
        : r.setting_value;
      qrOrderType = normalizeQrOrderType(rawOt);
    }
  }

  const rawGuestLogin = businessId
    ? await getSettingValue(db, GUEST_LOGIN_ENABLED_KEY, 'true', businessId, null)
    : 'true';

  return {
    heading_1: map['smart_order_heading_1'] || '',
    color_1: map['smart_order_color_1'] || '#111827',
    heading_2: map['smart_order_heading_2'] || '',
    color_2: map['smart_order_color_2'] || '#16a34a',
    product_layout: map['smart_order_product_layout'] === 'layout_2' ? 'layout_2' : 'layout_1',
    order_type: qrOrderType,
    qr_order_type: qrOrderType,
    guest_login_enabled: parseBooleanSetting(rawGuestLogin, true),
  };
}

/**
 * GET /api/smart-order/display-assets
 * Public API for Customer Ordering Web App to retrieve active images and headline config.
 * - Active Landing Image (single)
 * - Active Logo (single)
 * - Active Banner Images (multiple, sorted by display_order ASC)
 * - Config (heading 1 & 2 texts and colors)
 */
async function getDisplayAssets(req, res) {
  try {
    const { type } = req.query;
    const requestedType = type ? normalizeImageType(type) : null;
    const rawBiz = resolveBusinessIdFromReq(req);
    const bizId = rawBiz ? String(rawBiz).trim() : null;
    const locId = await resolveImageReadLocationId(req, bizId);
    const defImgJoin = !locId
      ? buildDefaultOverrideJoinSql('smart_order_image_locations', 'image_id', 'soi', 'soil', {})
      : null;
    const imgJoinSql = locId
      ? ' INNER JOIN smart_order_image_locations soil ON soil.image_id = soi.id AND soil.location_id = ?'
      : ` ${defImgJoin.joinSql}`;
    const effSelect = `soi.id, soi.business_id, soi.image_type, soi.image_url,
         COALESCE(soil.title, '') AS title,
         COALESCE(soil.is_active, 1) AS is_active,
         COALESCE(soil.display_order, 0) AS display_order,
         soi.created_at, soi.updated_at`;
    const activeCond = 'COALESCE(soil.is_active, 1) = 1';
    const orderDisplayExpr = 'COALESCE(soil.display_order, 0)';
    const baseImgParams = locId ? [locId] : [...defImgJoin.params];

    // 1. Fetch active Landing Image (scoped to business & location if specified)
    const landingSql = bizId
      ? `SELECT ${effSelect} FROM smart_order_images soi${imgJoinSql}
         WHERE soi.image_type = 'landing' AND ${activeCond} AND (soi.business_id = ? OR soi.business_id IS NULL)
         ORDER BY (soi.business_id = ?) DESC, soi.id DESC LIMIT 1`
      : `SELECT ${effSelect} FROM smart_order_images soi${imgJoinSql}
         WHERE soi.image_type = 'landing' AND ${activeCond}
         ORDER BY soi.id DESC LIMIT 1`;
    const landingParams = bizId
      ? [...baseImgParams, bizId, bizId]
      : [...baseImgParams];
    const [landingRows] = await db.query(landingSql, landingParams);

    // 2. Fetch active Logo (scoped to business & location if specified)
    const logoSql = bizId
      ? `SELECT ${effSelect} FROM smart_order_images soi${imgJoinSql}
         WHERE soi.image_type = 'logo' AND ${activeCond} AND (soi.business_id = ? OR soi.business_id IS NULL)
         ORDER BY (soi.business_id = ?) DESC, soi.id DESC LIMIT 1`
      : `SELECT ${effSelect} FROM smart_order_images soi${imgJoinSql}
         WHERE soi.image_type = 'logo' AND ${activeCond}
         ORDER BY soi.id DESC LIMIT 1`;
    const logoParams = bizId
      ? [...baseImgParams, bizId, bizId]
      : [...baseImgParams];
    const [logoRows] = await db.query(logoSql, logoParams);

    // 3. Fetch active Banner Images (scoped to business & location if specified)
    const bannerSql = bizId
      ? `SELECT ${effSelect} FROM smart_order_images soi${imgJoinSql}
         WHERE soi.image_type = 'banner' AND ${activeCond} AND (soi.business_id = ? OR soi.business_id IS NULL)
         ORDER BY (soi.business_id = ?) DESC, ${orderDisplayExpr} ASC, soi.id DESC`
      : `SELECT ${effSelect} FROM smart_order_images soi${imgJoinSql}
         WHERE soi.image_type = 'banner' AND ${activeCond}
         ORDER BY ${orderDisplayExpr} ASC, soi.id DESC`;
    const bannerParams = bizId
      ? [...baseImgParams, bizId, bizId]
      : [...baseImgParams];
    const [bannerRows] = await db.query(bannerSql, bannerParams);

    const allAssetIds = [
      ...landingRows.map((r) => r.id),
      ...logoRows.map((r) => r.id),
      ...bannerRows.map((r) => r.id),
    ];
    const assetLocMap = await hydrateLocationsMap('smart_order_image_locations', 'image_id', allAssetIds, db);
    const landingImage = landingRows.length > 0 ? formatImageRow(landingRows[0], req, assetLocMap.get(Number(landingRows[0].id)) || [], null, locId) : null;
    const logo = logoRows.length > 0 ? formatImageRow(logoRows[0], req, assetLocMap.get(Number(logoRows[0].id)) || [], null, locId) : null;
    const bannerImages = bannerRows.map((r) => formatImageRow(r, req, assetLocMap.get(Number(r.id)) || [], null, locId));

    // 4. Fetch Headline & Color configuration
    const config = await fetchHeadlineConfig(bizId, locId);

    // If caller filtered by a specific type (e.g. ?type=banner or ?type=landing)
    let images = [];
    if (requestedType === 'landing') {
      images = landingImage ? [landingImage] : [];
    } else if (requestedType === 'logo') {
      images = logo ? [logo] : [];
    } else if (requestedType === 'banner') {
      images = bannerImages;
    } else {
      images = [
        ...(landingImage ? [landingImage] : []),
        ...(logo ? [logo] : []),
        ...bannerImages,
      ];
    }

    return res.status(200).json({
      success: true,
      business_id: bizId,
      location_id: locId,
      landing_image: landingImage,
      logo,
      banner_images: bannerImages,
      config,
      images,
    });
  } catch (error) {
    console.error('getDisplayAssets error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve display assets.',
    });
  }
}

/**
 * GET /api/smart-order/images
 * Admin API to retrieve all uploaded images (both active and inactive).
 * Query params: type (optional: 'landing' | 'banner' | 'logo')
 */
async function getAllImages(req, res) {
  try {
    const { type } = req.query;
    const requestedType = type ? normalizeImageType(type) : null;
    const rawBiz = resolveBusinessIdFromReq(req);
    const bizId = rawBiz ? String(rawBiz).trim() : null;

    const readLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const singleLoc = Boolean(readLocId);
    const locFilter = buildJunctionLocationFilterSql('smart_order_image_locations', 'image_id', 'soi', req);
    const defImgJoin = !singleLoc
      ? buildDefaultOverrideJoinSql('smart_order_image_locations', 'image_id', 'soi', 'soil_ov', {})
      : null;

    const joinSql = singleLoc
      ? ' LEFT JOIN smart_order_image_locations soil_ov ON soil_ov.image_id = soi.id AND soil_ov.location_id = ?'
      : ` ${defImgJoin.joinSql}`;
    const selectFields = `soi.id, soi.business_id, soi.image_type, soi.image_url,
         COALESCE(soil_ov.title, '') AS title,
         COALESCE(soil_ov.is_active, 1) AS is_active,
         COALESCE(soil_ov.display_order, 0) AS display_order,
         soi.created_at,
         GREATEST(soi.updated_at, COALESCE(soil_ov.updated_at, soi.updated_at)) AS updated_at`;

    let sql = `SELECT ${selectFields} FROM smart_order_images soi${joinSql} WHERE ${locFilter.clause}`;
    const params = singleLoc ? [readLocId, ...locFilter.params] : [...defImgJoin.params, ...locFilter.params];

    if (bizId) {
      sql += ' AND (soi.business_id = ? OR soi.business_id IS NULL)';
      params.push(bizId);
    }

    if (requestedType) {
      sql += ' AND soi.image_type = ?';
      params.push(requestedType);
    }

    sql += ' ORDER BY soi.image_type ASC, COALESCE(soil_ov.display_order, 0) ASC, soi.id DESC';

    const [rows] = await db.query(sql, params);
    const rowIds = rows.map((r) => r.id);
    const [locMap, ovMap] = await Promise.all([
      hydrateLocationsMap('smart_order_image_locations', 'image_id', rowIds, db),
      hydrateLocationOverridesMap('smart_order_image_locations', 'image_id', rowIds, IMAGE_OVERRIDE_COLS, db),
    ]);

    return res.status(200).json({
      success: true,
      business_id: bizId,
      count: rows.length,
      images: rows.map((r) =>
        formatImageRow(r, req, locMap.get(Number(r.id)) || [], ovMap.get(Number(r.id)) || [], readLocId)
      ),
    });
  } catch (error) {
    console.error('getAllImages error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch images.',
    });
  }
}

/**
 * POST /api/smart-order/images
 * Admin API to upload an image.
 * Multipart field 'image' + body 'image_type' ('landing' | 'banner' | 'logo') + optional 'title' + optional 'display_order'
 *
 * Rules:
 * - When Landing Image is uploaded: automatically deactivate previously active Landing Images.
 * - When Logo is uploaded: automatically deactivate previously active Logo.
 * - Multiple Banner Images can be active simultaneously.
 * - Newly uploaded images are active by default.
 */
async function uploadImage(req, res) {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No image file uploaded. Please select an image.',
      });
    }

    const rawType = req.body.image_type || req.body.type;
    const normType = normalizeImageType(rawType);

    if (!normType) {
      // Clean up uploaded file if invalid type
      const filePath = path.join(uploadDir, req.file.filename);
      if (fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch (e) {}
      }
      return res.status(400).json({
        success: false,
        message: 'Invalid image type. Allowed types: Landing Image, Banner Image, Logo.',
      });
    }

    const title = req.body.title ? String(req.body.title).trim() : null;
    const displayOrder = parseInt(req.body.display_order, 10) || 0;
    const relativeUrl = `/ uploads / ${ req.file.filename } `;

    const rawBiz = resolveBusinessIdFromReq(req);
    const bizId = rawBiz ? String(rawBiz).trim() : null;

    const locCheck = await resolveWriteLocationIds(req, { multi: true });
    if (!locCheck.valid) {
      const filePath = path.join(uploadDir, req.file.filename);
      if (fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch (e) {}
      }
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const writeLocationIds = locCheck.locationIds;

    const [result] = await db.query(
      `INSERT INTO smart_order_images(business_id, image_type, image_url)
  VALUES(?, ?, ?)`,
      [bizId, normType, relativeUrl]
    );
    const initOvValues = { title, is_active: 1, display_order: displayOrder };
    await upsertEntityLocationOverrides(
      db,
      'smart_order_image_locations',
      'image_id',
      bizId,
      result.insertId,
      writeLocationIds.map((lid) => ({ location_id: lid, values: initOvValues })),
      IMAGE_OVERRIDE_COLS
    );

    if (normType === 'landing' || normType === 'logo') {
      await deactivateCompetingSingleActiveImages(normType, bizId, result.insertId, writeLocationIds);
    }

    const [[newRows], locMap, ovMap] = await Promise.all([
      fetchImageRowsWithOverrides(result.insertId, writeLocationIds[0] || null, req),
      hydrateLocationsMap('smart_order_image_locations', 'image_id', [result.insertId], db),
      hydrateLocationOverridesMap('smart_order_image_locations', 'image_id', [result.insertId], IMAGE_OVERRIDE_COLS, db),
    ]);

    return res.status(201).json({
      success: true,
      message: `${ normType.charAt(0).toUpperCase() + normType.slice(1) } image uploaded successfully.`,
      image: formatImageRow(newRows[0], req, locMap.get(Number(result.insertId)) || [], ovMap.get(Number(result.insertId)) || []),
    });
  } catch (error) {
    console.error('uploadImage error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to upload image.',
    });
  }
}

/**
 * PATCH /api/smart-order/images/:id/toggle
 * PUT /api/smart-order/images/:id/status
 * Admin API to toggle or explicitly set active/inactive status.
 *
 * Rules:
 * - If activating a Landing Image: automatically deactivates any other Landing Image.
 * - If activating a Logo: automatically deactivates any other Logo.
 */
async function toggleImageStatus(req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid image ID.',
      });
    }

    const rawBiz = resolveBusinessIdFromReq(req);
    const bizId = rawBiz ? String(rawBiz).trim() : null;
    const baseImgJoin = buildDefaultOverrideJoinSql('smart_order_image_locations', 'image_id', 'soi', 'soil_ov', req);
    const [rows] = await db.query(
      `SELECT soi.id, soi.business_id, soi.image_type, soi.image_url,
              COALESCE(soil_ov.title, '') AS title,
              COALESCE(soil_ov.is_active, 1) AS is_active,
              COALESCE(soil_ov.display_order, 0) AS display_order,
              soi.created_at, soi.updated_at
         FROM smart_order_images soi
         ${baseImgJoin.joinSql}
        WHERE soi.id = ?
        LIMIT 1`,
      [...baseImgJoin.params, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Image not found.',
      });
    }

    const current = rows[0];
    if (!(await authorizeSmartOrderImageAccess(current, bizId, req))) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to modify this image for the selected location.',
      });
    }
    const targetLocId = resolveTargetLocationIdFromReq(req);
    let currentEffActive = true;
    if (targetLocId) {
      const [locRows] = await db.query(
        'SELECT is_active AS eff_active FROM smart_order_image_locations WHERE image_id = ? AND location_id = ? LIMIT 1',
        [id, targetLocId]
      );
      if (locRows.length > 0 && locRows[0].eff_active !== null && locRows[0].eff_active !== undefined) {
        currentEffActive = Boolean(locRows[0].eff_active);
      }
    } else {
      const [anyRows] = await db.query(
        'SELECT MAX(is_active) AS eff_active FROM smart_order_image_locations WHERE image_id = ?',
        [id]
      );
      if (anyRows.length > 0 && anyRows[0].eff_active !== null && anyRows[0].eff_active !== undefined) {
        currentEffActive = Boolean(anyRows[0].eff_active);
      }
    }

    let newStatus;
    if (req.body && req.body.is_active !== undefined) {
      newStatus = Boolean(req.body.is_active);
    } else {
      newStatus = !currentEffActive;
    }

    const effBizId = current.business_id || bizId;
    if (targetLocId) {
      if (newStatus && (current.image_type === 'landing' || current.image_type === 'logo')) {
        await deactivateCompetingSingleActiveImages(current.image_type, effBizId, id, [targetLocId]);
      }
      await upsertEntityLocationOverrides(
        db,
        'smart_order_image_locations',
        'image_id',
        effBizId,
        id,
        [{ location_id: targetLocId, values: { is_active: newStatus ? 1 : 0 } }],
        IMAGE_OVERRIDE_COLS
      );
    } else {
      const curLocIds = await getEntityLocationIds(db, 'smart_order_image_locations', 'image_id', id);
      if (newStatus && (current.image_type === 'landing' || current.image_type === 'logo')) {
        await deactivateCompetingSingleActiveImages(current.image_type, effBizId, id, curLocIds);
      }
      await db.query(
        'UPDATE smart_order_image_locations SET is_active = ? WHERE image_id = ?',
        [newStatus ? 1 : 0, id]
      );
    }

    const [[updatedRows], locMap, ovMap] = await Promise.all([
      fetchImageRowsWithOverrides(id, targetLocId, req),
      hydrateLocationsMap('smart_order_image_locations', 'image_id', [id], db),
      hydrateLocationOverridesMap('smart_order_image_locations', 'image_id', [id], IMAGE_OVERRIDE_COLS, db),
    ]);

    return res.status(200).json({
      success: true,
      message: `Image ${ newStatus ? 'activated' : 'deactivated' } successfully.`,
      image: formatImageRow(updatedRows[0], req, locMap.get(id) || [], ovMap.get(id) || [], targetLocId),
    });
  } catch (error) {
    console.error('toggleImageStatus error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update image status.',
    });
  }
}

/**
 * PUT /api/smart-order/images/:id
 * Admin API to update image title and/or display order.
 */
async function updateImageDetails(req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid image ID.',
      });
    }

    const rawBiz = resolveBusinessIdFromReq(req);
    const bizId = rawBiz ? String(rawBiz).trim() : null;
    const baseImgJoin = buildDefaultOverrideJoinSql('smart_order_image_locations', 'image_id', 'soi', 'soil_ov', req);
    const [rows] = await db.query(
      `SELECT soi.id, soi.business_id, soi.image_type, soi.image_url,
              COALESCE(soil_ov.title, '') AS title,
              COALESCE(soil_ov.is_active, 1) AS is_active,
              COALESCE(soil_ov.display_order, 0) AS display_order,
              soi.created_at, soi.updated_at
         FROM smart_order_images soi
         ${baseImgJoin.joinSql}
        WHERE soi.id = ?
        LIMIT 1`,
      [...baseImgJoin.params, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Image not found.',
      });
    }

    const current = rows[0];
    if (!(await authorizeSmartOrderImageAccess(current, bizId, req))) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to edit this image for the selected location.',
      });
    }

    const effBizId = current.business_id || bizId;
    const oldLocIds = await getEntityLocationIds(db, 'smart_order_image_locations', 'image_id', id);
    const editScopeRaw = String(req.body?.edit_scope || '').trim().toLowerCase();
    const explicitBodyLoc = req.body?.location_id !== undefined ? parseLocationIds([req.body.location_id])[0] || null : null;
    const explicitQueryLoc = req.query?.location_id !== undefined ? parseLocationIds([req.query.location_id])[0] || null : null;
    const targetLocId = explicitBodyLoc || explicitQueryLoc || resolveTargetLocationIdFromReq(req);
    let newLocationAssignments = parseNewLocationAssignments(req.body?.new_location_assignments);
    if (editScopeRaw === 'assign_locations' && newLocationAssignments.length === 0 && Array.isArray(req.body?.location_ids)) {
      newLocationAssignments = parseLocationIds(req.body.location_ids)
        .filter((lid) => !oldLocIds.includes(lid))
        .map((lid) => ({ location_id: lid, mode: 'same' }));
    }

    const buildImgOvValues = (input = {}, baseRow = {}) => ({
      title: input.title !== undefined ? String(input.title).trim() : baseRow.title,
      is_active: input.is_active !== undefined ? (Boolean(input.is_active) ? 1 : 0) : (Boolean(baseRow.is_active) ? 1 : 0),
      display_order:
        input.display_order !== undefined
          ? parseInt(input.display_order, 10) || 0
          : (parseInt(baseRow.display_order, 10) || 0),
    });

    const normalizeImgAssignments = (rawList, fallbackRow) =>
      rawList.map((item) => {
        const mode = String(item?.mode || 'same').toLowerCase();
        if (mode === 'custom' || mode === 'another') {
          return {
            location_id: item.location_id,
            mode: 'custom',
            values: buildImgOvValues(item.values || {}, fallbackRow),
          };
        }
        return { location_id: item.location_id, mode: 'same' };
      });

    // Mode A: Assign additional location(s)
    if (editScopeRaw === 'assign_locations') {
      const sourceLocId = parseLocationIds([req.body?.source_location_id ?? req.query?.source_location_id])[0] || null;
      let baseRow = current;
      if (sourceLocId) {
        const [srcRows] = await db.query(
          `SELECT COALESCE(soil.title, '') AS title,
                  COALESCE(soil.is_active, 1) AS is_active,
                  COALESCE(soil.display_order, 0) AS display_order
             FROM smart_order_images soi
             LEFT JOIN smart_order_image_locations soil ON soil.image_id = soi.id AND soil.location_id = ?
            WHERE soi.id = ?`,
          [sourceLocId, id]
        );
        if (srcRows.length > 0) baseRow = { ...current, ...srcRows[0] };
      }
      const baseValues = buildImgOvValues(req.body || {}, baseRow);
      const normAssignments = normalizeImgAssignments(newLocationAssignments, baseRow);
      if (normAssignments.length === 0) {
        return res.status(400).json({ success: false, message: 'Select at least one unassigned location to add.' });
      }
      const scopeRes = await applyLocationScopedEdit(db, {
        junctionTable: 'smart_order_image_locations',
        fkColumn: 'image_id',
        businessId: effBizId,
        entityId: id,
        targetLocationId: null,
        currentValues: baseValues,
        newLocationAssignments: normAssignments,
        allowedCols: IMAGE_OVERRIDE_COLS,
        user: req.user || null,
      });
      if (!scopeRes.valid) {
        return res.status(scopeRes.statusCode || 400).json({ success: false, message: scopeRes.message });
      }
      const activeNewLocs = normAssignments
        .filter((a) => ((a.mode === 'custom' || a.mode === 'another') ? a.values.is_active : baseValues.is_active) === 1)
        .map((a) => a.location_id);
      if (activeNewLocs.length > 0 && (current.image_type === 'landing' || current.image_type === 'logo')) {
        await deactivateCompetingSingleActiveImages(current.image_type, effBizId, id, activeNewLocs);
      }

      const previewLocId = sourceLocId || scopeRes.updatedLocationIds[0] || null;
      const [[updatedRows], locMap, ovMap] = await Promise.all([
        fetchImageRowsWithOverrides(id, previewLocId, req),
        hydrateLocationsMap('smart_order_image_locations', 'image_id', [id], db),
        hydrateLocationOverridesMap('smart_order_image_locations', 'image_id', [id], IMAGE_OVERRIDE_COLS, db),
      ]);
      return res.status(200).json({
        success: true,
        message: 'Image assigned to additional location(s) successfully.',
        updated_location_ids: scopeRes.updatedLocationIds,
        image: formatImageRow(updatedRows[0], req, locMap.get(id) || [], ovMap.get(id) || [], previewLocId),
      });
    }

    // Mode B: Single-location scoped edit
    const isSingleLocationEdit =
      editScopeRaw === 'location' ||
      ((explicitBodyLoc !== null || explicitQueryLoc !== null) && editScopeRaw !== 'master' && editScopeRaw !== 'all');

    if (isSingleLocationEdit) {
      if (!targetLocId) {
        return res.status(400).json({ success: false, message: 'location_id is required for location edit.' });
      }
      const locCheck = await validateLocationIdsForBusiness(effBizId, [targetLocId], {
        requireActive: false,
        user: req.user || null,
      });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      const [prevRows] = await db.query(
        `SELECT COALESCE(soil_ov.title, '') AS title,
                COALESCE(soil_ov.is_active, 1) AS is_active,
                COALESCE(soil_ov.display_order, 0) AS display_order
           FROM smart_order_images soi
           LEFT JOIN smart_order_image_locations soil_ov ON soil_ov.image_id = soi.id AND soil_ov.location_id = ?
          WHERE soi.id = ?`,
        [targetLocId, id]
      );
      const prevRow = { ...current, ...(prevRows[0] || {}) };
      const ovValues = buildImgOvValues(req.body || {}, prevRow);
      const normAssignments = normalizeImgAssignments(newLocationAssignments, { ...prevRow, ...ovValues });

      const scopeRes = await applyLocationScopedEdit(db, {
        junctionTable: 'smart_order_image_locations',
        fkColumn: 'image_id',
        businessId: effBizId,
        entityId: id,
        targetLocationId: targetLocId,
        currentValues: ovValues,
        newLocationAssignments: normAssignments,
        allowedCols: IMAGE_OVERRIDE_COLS,
        user: req.user || null,
      });
      if (!scopeRes.valid) {
        return res.status(scopeRes.statusCode || 400).json({ success: false, message: scopeRes.message });
      }

      const activeLocs = [];
      if (ovValues.is_active === 1) activeLocs.push(targetLocId);
      for (const a of normAssignments) {
        if (((a.mode === 'custom' || a.mode === 'another') ? a.values.is_active : ovValues.is_active) === 1) {
          activeLocs.push(a.location_id);
        }
      }
      if (activeLocs.length > 0 && (current.image_type === 'landing' || current.image_type === 'logo')) {
        await deactivateCompetingSingleActiveImages(current.image_type, effBizId, id, activeLocs);
      }

      const [[updatedRows], locMap, ovMap] = await Promise.all([
        db.query(
          `SELECT soi.id, soi.business_id, soi.image_type, soi.image_url,
                  COALESCE(soil_ov.title, '') AS title,
                  COALESCE(soil_ov.is_active, 1) AS is_active,
                  COALESCE(soil_ov.display_order, 0) AS display_order,
                  soi.created_at, soi.updated_at
             FROM smart_order_images soi
             LEFT JOIN smart_order_image_locations soil_ov ON soil_ov.image_id = soi.id AND soil_ov.location_id = ?
            WHERE soi.id = ?`,
          [targetLocId, id]
        ),
        hydrateLocationsMap('smart_order_image_locations', 'image_id', [id], db),
        hydrateLocationOverridesMap('smart_order_image_locations', 'image_id', [id], IMAGE_OVERRIDE_COLS, db),
      ]);
      return res.status(200).json({
        success: true,
        message: 'Image updated for selected location.',
        image: formatImageRow(updatedRows[0], req, locMap.get(id) || [], ovMap.get(id) || [], targetLocId),
      });
    }

    // Mode C: Full master update
    let nextLocationIds = null;
    if (req.body?.location_ids !== undefined || req.body?.location_id !== undefined) {
      const locCheck = await resolveWriteLocationIds(req, { multi: true });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({
          success: false,
          message: locCheck.message,
        });
      }
      nextLocationIds = locCheck.locationIds;
    }

    const title = req.body.title !== undefined ? String(req.body.title).trim() : current.title;
    const displayOrder =
      req.body.display_order !== undefined
        ? parseInt(req.body.display_order, 10) || 0
        : current.display_order;
    const isActiveVal = req.body.is_active !== undefined ? (Boolean(req.body.is_active) ? 1 : 0) : (Boolean(current.is_active) ? 1 : 0);

    const effectiveLocs = nextLocationIds || oldLocIds;
    if (nextLocationIds) {
      await syncEntityLocations(db, 'smart_order_image_locations', 'image_id', effBizId, id, nextLocationIds);
    }
    const addedLocs = effectiveLocs.filter((lid) => !oldLocIds.includes(lid));
    const hasFieldChange = req.body.title !== undefined || req.body.display_order !== undefined || req.body.is_active !== undefined;
    const locsToWriteOv = req.body?.apply_to_all_locations === true || effectiveLocs.length === 1
      ? effectiveLocs
      : (addedLocs.length > 0 ? addedLocs : (hasFieldChange ? effectiveLocs : []));
    if (locsToWriteOv.length > 0) {
      await upsertEntityLocationOverrides(
        db,
        'smart_order_image_locations',
        'image_id',
        effBizId,
        id,
        locsToWriteOv.map((lid) => ({ location_id: lid, values: { title, display_order: displayOrder, is_active: isActiveVal } })),
        IMAGE_OVERRIDE_COLS
      );
    }

    const [[updatedRows], locMap, ovMap] = await Promise.all([
      fetchImageRowsWithOverrides(id, null, req),
      hydrateLocationsMap('smart_order_image_locations', 'image_id', [id], db),
      hydrateLocationOverridesMap('smart_order_image_locations', 'image_id', [id], IMAGE_OVERRIDE_COLS, db),
    ]);

    return res.status(200).json({
      success: true,
      message: 'Image updated successfully.',
      image: formatImageRow(updatedRows[0], req, locMap.get(id) || [], ovMap.get(id) || []),
    });
  } catch (error) {
    console.error('updateImageDetails error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update image details.',
    });
  }
}

/**
 * DELETE /api/smart-order/images/:id
 * Admin API to delete an image record and remove its local file.
 */
async function deleteImage(req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid image ID.',
      });
    }

    const rawBiz = resolveBusinessIdFromReq(req);
    const bizId = rawBiz ? String(rawBiz).trim() : null;
    const baseImgJoin = buildDefaultOverrideJoinSql('smart_order_image_locations', 'image_id', 'soi', 'soil_ov', req);
    const [rows] = await db.query(
      `SELECT soi.id, soi.business_id, soi.image_type, soi.image_url,
              COALESCE(soil_ov.title, '') AS title,
              COALESCE(soil_ov.is_active, 1) AS is_active,
              COALESCE(soil_ov.display_order, 0) AS display_order,
              soi.created_at, soi.updated_at
         FROM smart_order_images soi
         ${baseImgJoin.joinSql}
        WHERE soi.id = ?
        LIMIT 1`,
      [...baseImgJoin.params, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Image not found.',
      });
    }

    const image = rows[0];
    if (!(await authorizeSmartOrderImageAccess(image, bizId, req))) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to delete this image for the selected location.',
      });
    }

    // Delete junction rows and record from database
    await db.query('DELETE FROM smart_order_image_locations WHERE image_id = ?', [id]);
    await db.query('DELETE FROM smart_order_images WHERE id = ?', [id]);

    // Remove file from disk if stored locally in /uploads
    if (image.image_url && image.image_url.includes('/uploads/')) {
      const filename = path.basename(image.image_url);
      const filePath = path.join(uploadDir, filename);
      if (fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch (fileErr) {
          console.warn('⚠️ Could not remove file from disk:', fileErr.message);
        }
      }
    }

    return res.status(200).json({
      success: true,
      message: 'Image deleted successfully.',
    });
  } catch (error) {
    console.error('deleteImage error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete image.',
    });
  }
}

/**
 * GET /api/smart-order/config
 * Public/Admin API to fetch Headline texts, color codes, and product layout.
 */
async function getConfig(req, res) {
  try {
    const rawBiz = req.businessId || resolveBusinessIdFromReq(req);
    const businessId = rawBiz ? String(rawBiz).trim() : null;
    const locId = await resolveImageReadLocationId(req, businessId);
    const config = await fetchHeadlineConfig(businessId, locId);
    return res.status(200).json({
      success: true,
      location_id: locId,
      config,
    });
  } catch (error) {
    console.error('getConfig error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch configuration.',
    });
  }
}

/**
 * POST /api/smart-order/config
 * Admin API to update Headline texts, color codes, and product layout.
 * Body: { heading_1, color_1, heading_2, color_2, product_layout }
 */
async function saveConfig(req, res) {
  try {
    const rawBiz = req.businessId || resolveBusinessIdFromReq(req);
    if (!rawBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }
    const businessId = String(rawBiz).trim();
    const body = req.body.config || req.body;
    const {
      heading_1,
      color_1,
      heading_2,
      color_2,
      product_layout,
      order_type,
      qr_order_type,
      guest_login_enabled,
      smart_order_guest_login_enabled,
    } = body;

    const rawGuestToggle =
      guest_login_enabled !== undefined ? guest_login_enabled : smart_order_guest_login_enabled;
    const hasLocationScopedUpdates =
      heading_1 !== undefined ||
      color_1 !== undefined ||
      heading_2 !== undefined ||
      color_2 !== undefined ||
      product_layout !== undefined ||
      order_type !== undefined ||
      qr_order_type !== undefined;

    let targetLocationId = null;
    if (hasLocationScopedUpdates) {
      const locCheck = await resolveWriteLocationIds(req, { multi: false, requireActive: false });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({
          success: false,
          message: locCheck.message,
        });
      }
      targetLocationId = locCheck.locationIds[0];
    } else {
      targetLocationId = await resolveImageReadLocationId(req, businessId);
    }

    const updates = [];

    if (heading_1 !== undefined) {
      const val = String(heading_1).trim();
      updates.push({ key: 'smart_order_heading_1', val: val || 'Good Food,' });
    }

    if (color_1 !== undefined) {
      const val = String(color_1).trim();
      const validColor = isValidHexColor(val) ? val : '#111827';
      updates.push({ key: 'smart_order_color_1', val: validColor });
    }

    if (heading_2 !== undefined) {
      const val = String(heading_2).trim();
      updates.push({ key: 'smart_order_heading_2', val: val || 'Great Mood' });
    }

    if (color_2 !== undefined) {
      const val = String(color_2).trim();
      const validColor = isValidHexColor(val) ? val : '#16a34a';
      updates.push({ key: 'smart_order_color_2', val: validColor });
    }

    if (product_layout !== undefined) {
      const validLayout = String(product_layout).trim().toLowerCase() === 'layout_2' ? 'layout_2' : 'layout_1';
      updates.push({ key: 'smart_order_product_layout', val: validLayout });
    }

    for (const u of updates) {
      await db.execute(
        `INSERT INTO settings(business_id, location_id, setting_key, setting_value)
  VALUES(?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE setting_value = ? `,
        [businessId, targetLocationId, u.key, u.val, u.val]
      );
    }

    // Store Guest Login strictly at business level (location_id = 0) across all branches
    if (rawGuestToggle !== undefined) {
      const guestVal = parseBooleanSetting(rawGuestToggle, true) ? 'true' : 'false';
      await db.execute(
        `DELETE FROM settings WHERE business_id = ? AND setting_key = ? AND location_id <> 0`,
        [businessId, GUEST_LOGIN_ENABLED_KEY]
      );
      await db.execute(
        `INSERT INTO settings (business_id, location_id, setting_key, setting_value)
         VALUES (?, 0, ?, ?)
         ON DUPLICATE KEY UPDATE setting_value = ?`,
        [businessId, GUEST_LOGIN_ENABLED_KEY, guestVal, guestVal]
      );
    }

    const rawOrderType = order_type !== undefined ? order_type : qr_order_type;
    if (rawOrderType !== undefined) {
      await saveBusinessQrOrderType(businessId, rawOrderType, targetLocationId);
    }

    const currentConfig = await fetchHeadlineConfig(businessId, targetLocationId);

    return res.status(200).json({
      success: true,
      message: 'Configuration saved successfully.',
      business_id: businessId,
      location_id: targetLocationId,
      order_type: currentConfig.order_type,
      config: currentConfig,
    });
  } catch (error) {
    console.error('saveConfig error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to save configuration.',
    });
  }
}

module.exports = {
  upload,
  handleUploadError,
  getDisplayAssets,
  getAllImages,
  uploadImage,
  toggleImageStatus,
  updateImageDetails,
  deleteImage,
  getConfig,
  saveConfig,
};
