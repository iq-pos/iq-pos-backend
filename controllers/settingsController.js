const db = require('../config/db');
const { formatPrinter } = require('./printerController');
const {
  QR_ORDER_TYPE_KEY,
  normalizeQrOrderType,
  saveBusinessQrOrderType,
} = require('../utils/qrOrderTypeHelper');
const {
  ACTIVE_TAX_GROUP_KEY,
  PRODUCT_BASED_TAX_ENABLED_KEY,
  parseBoolSettingFlag,
  deriveLocationTaxMode,
  isProductTaxModuleAllowed,
  getProductTaxFeatureState,
  fetchTaxesForBusiness,
  fetchTaxGroupsForBusiness,
  getBusinessTaxConfig,
  setBusinessActiveTaxGroup,
} = require('../utils/taxHelper');
const {
  POINTS_VALUE_KEY,
  POINTS_MIN_ORDER_AMOUNT_KEY,
  POINTS_REDEEM_AMOUNT_KEY,
  getBusinessPointsConfig,
  saveBusinessPointsConfig,
} = require('../utils/pointsHelper');
const {
  REGISTER_WITH_PASSWORD_KEY,
  PHONE_ONLY_KEY,
  ENABLE_DELIVERY_MODULE_KEY,
  normalizeSmartOrderingBaseUrl,
  CUSTOMER_SETTING_DEFAULTS,
  parseBooleanSetting,
  formatBooleanSetting,
  isCustomerBooleanSettingKey,
  applyCustomerSettingsDefaults,
} = require('../utils/customerSettingsHelper');
const { disconnectTableSockets } = require('../socket');
const { isCommissionEnabledInDb } = require('../services/commissionService');
const {
  resolveWriteLocationIds,
  getDefaultLocationForBusiness,
} = require('../utils/locationValidator');

const KDS_SYNC_WINDOW_MINUTES_KEY = 'kds_sync_window_minutes';
const DIRECT_CLOSE_TICKET_KEY = 'direct_close_ticket';
const PENDING_EMERGENCY_TRAIN_ENABLED_KEY = 'pending_emergency_train_enabled';
const PENDING_EMERGENCY_TRAIN_INTERVAL_SECONDS_KEY = 'pending_emergency_train_interval_seconds';
const PENDING_EMERGENCY_TRAIN_SPEED_KEY = 'pending_emergency_train_speed';

function parsePendingTrainEnabled(raw, fallback = false) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  return parseBooleanSetting(raw, fallback);
}

function parsePendingTrainIntervalSeconds(raw, fallback = 30) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const n = parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n) || n < 15) return fallback;
  return Math.min(3600, n);
}

function parsePendingTrainSpeed(raw, fallback = 50) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const n = parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(100, n));
}

/**
 * Parses `kds_sync_window_minutes`: 0 means "All Orders", positive ints
 * define the lookback window in minutes (defaults to 15 when unset/invalid).
 */
function parseKdsSyncWindowMinutes(raw, fallback = 15) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const n = parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

/**
 * Parses `direct_close_ticket` boolean flag ("Close Kitchen Ticket When Order Is
 * Completed" for Dine-In orders; defaults to true).
 */
function parseDirectCloseTicket(raw, fallback = true) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  return parseBooleanSetting(raw, fallback);
}

/**
 * Reads KDS sync window and Direct Close Ticket settings for a business/location.
 */
async function getKdsAndTicketSettings(runner, businessId, locationId = null) {
  const bId = String(businessId || '').trim();
  if (!bId) {
    return { kds_sync_window_minutes: 15, direct_close_ticket: true };
  }
  let loc = locationId != null ? Number(locationId) : null;
  if (!loc || !Number.isFinite(loc) || loc <= 0) {
    const defLoc = await getDefaultLocationForBusiness(bId, runner);
    loc = defLoc ? Number(defLoc.id) : 0;
  }

  const [rows] = await runner.execute(
    `SELECT setting_key, setting_value
       FROM settings
      WHERE business_id = ?
        AND location_id IN (?, 0)
        AND setting_key IN (?, ?)
      ORDER BY location_id DESC`,
    [bId, loc, KDS_SYNC_WINDOW_MINUTES_KEY, DIRECT_CLOSE_TICKET_KEY]
  );

  const map = {};
  for (const r of rows) {
    if (map[r.setting_key] === undefined) {
      map[r.setting_key] = r.setting_value;
    }
  }
  return {
    kds_sync_window_minutes: parseKdsSyncWindowMinutes(map[KDS_SYNC_WINDOW_MINUTES_KEY], 15),
    direct_close_ticket: parseDirectCloseTicket(map[DIRECT_CLOSE_TICKET_KEY], true),
  };
}

async function resolveReadLocationId(req, businessId) {
  if (req.locationScope === 'single' && req.locationId) {
    return Number(req.locationId);
  }
  const defLoc = await getDefaultLocationForBusiness(businessId, db);
  return defLoc ? Number(defLoc.id) : null;
}

// GET /api/settings
async function getSettings(req, res) {
  try {
    const businessId = req.businessId;
    const locationId = await resolveReadLocationId(req, businessId);
    if (!locationId) {
      return res.status(400).json({ success: false, message: 'No business location found.' });
    }
    const [rows] = await db.execute(
      'SELECT setting_key, setting_value, order_type FROM settings WHERE business_id = ? AND location_id = ?',
      [businessId, locationId]
    );

    const settingsObj = {};
    let qrOrderType = 0; // Default: 0 = Dynamic QR
    rows.forEach((row) => {
      settingsObj[row.setting_key] = row.setting_value;
      if (row.setting_key === QR_ORDER_TYPE_KEY) {
        const rawOt = (row.order_type !== undefined && row.order_type !== null)
          ? row.order_type
          : row.setting_value;
        qrOrderType = normalizeQrOrderType(rawOt);
      }
    });
    settingsObj[QR_ORDER_TYPE_KEY] = String(qrOrderType);

    const customerCfg = applyCustomerSettingsDefaults(settingsObj);
    const kdsSyncWindowMinutes = parseKdsSyncWindowMinutes(settingsObj[KDS_SYNC_WINDOW_MINUTES_KEY], 15);
    const directCloseTicket = parseDirectCloseTicket(settingsObj[DIRECT_CLOSE_TICKET_KEY], true);
    const pendingEmergencyTrainEnabled = parsePendingTrainEnabled(
      settingsObj[PENDING_EMERGENCY_TRAIN_ENABLED_KEY],
      false
    );
    const pendingEmergencyTrainIntervalSeconds = parsePendingTrainIntervalSeconds(
      settingsObj[PENDING_EMERGENCY_TRAIN_INTERVAL_SECONDS_KEY],
      30
    );
    const pendingEmergencyTrainSpeed = parsePendingTrainSpeed(
      settingsObj[PENDING_EMERGENCY_TRAIN_SPEED_KEY],
      50
    );
    settingsObj[KDS_SYNC_WINDOW_MINUTES_KEY] = String(kdsSyncWindowMinutes);
    settingsObj[DIRECT_CLOSE_TICKET_KEY] = directCloseTicket ? 'true' : 'false';
    settingsObj[PENDING_EMERGENCY_TRAIN_ENABLED_KEY] = pendingEmergencyTrainEnabled ? 'true' : 'false';
    settingsObj[PENDING_EMERGENCY_TRAIN_INTERVAL_SECONDS_KEY] = String(pendingEmergencyTrainIntervalSeconds);
    settingsObj[PENDING_EMERGENCY_TRAIN_SPEED_KEY] = String(pendingEmergencyTrainSpeed);

    const [
      bizTaxCfg,
      taxes,
      taxGroups,
      pointsCfg,
      salesCommissionEnabled,
      productTaxState,
    ] = await Promise.all([
      getBusinessTaxConfig(db, businessId, { locationId }),
      fetchTaxesForBusiness(db, businessId, { activeOnly: true, locationId }),
      fetchTaxGroupsForBusiness(db, businessId, { activeOnly: true, locationId }),
      getBusinessPointsConfig(db, businessId, locationId),
      isCommissionEnabledInDb(db, businessId, locationId).catch(() => false),
      getProductTaxFeatureState(db, businessId, locationId),
    ]);

    const taxMode = deriveLocationTaxMode({
      activeTaxGroup: bizTaxCfg.activeTaxGroup,
      activeTaxGroupId: bizTaxCfg.activeTaxGroupId,
      productBasedTaxAllowed: productTaxState.product_based_tax_allowed,
      productBasedTaxEnabled: productTaxState.product_based_tax_enabled,
    });
    settingsObj[PRODUCT_BASED_TAX_ENABLED_KEY] = productTaxState.product_based_tax_enabled ? 'true' : 'false';

    settingsObj[POINTS_VALUE_KEY] = String(pointsCfg.points_value);
    settingsObj[POINTS_MIN_ORDER_AMOUNT_KEY] = pointsCfg.points_min_order_amount.toFixed(2);
    settingsObj[POINTS_REDEEM_AMOUNT_KEY] = pointsCfg.points_redeem_amount.toFixed(2);

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: locationId,
      tax_percentage: bizTaxCfg.fallbackTaxPercentage,
      active_tax_group_id: bizTaxCfg.activeTaxGroupId,
      active_tax_group: bizTaxCfg.activeTaxGroup,
      product_based_tax_allowed: productTaxState.product_based_tax_allowed,
      product_based_tax_enabled: productTaxState.product_based_tax_enabled,
      tax_mode: taxMode,
      taxes,
      tax_groups: taxGroups,
      order_type: qrOrderType,
      qr_order_type: qrOrderType,
      points_value: pointsCfg.points_value,
      points_min_order_amount: pointsCfg.points_min_order_amount,
      points_redeem_amount: pointsCfg.points_redeem_amount,
      points_conversion_base: pointsCfg.points_conversion_base,
      register_with_password: customerCfg.register_with_password,
      phone_only: customerCfg.phone_only,
      enable_delivery_module: customerCfg.enable_delivery_module,
      customer_credits_enabled: customerCfg.customer_credits_enabled,
      customer_points_enabled: customerCfg.customer_points_enabled,
      sales_commission_enabled: Boolean(salesCommissionEnabled),
      is_commission_enabled: Boolean(salesCommissionEnabled),
      kds_sync_window_minutes: kdsSyncWindowMinutes,
      direct_close_ticket: directCloseTicket,
      pending_emergency_train_enabled: pendingEmergencyTrainEnabled,
      pending_emergency_train_interval_seconds: pendingEmergencyTrainIntervalSeconds,
      pending_emergency_train_speed: pendingEmergencyTrainSpeed,
      settings: settingsObj,
    });
  } catch (error) {
    console.error('getSettings error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

async function upsertSettingRow(businessId, locationId, settingKey, settingValue) {
  await db.execute(
    `INSERT INTO settings (setting_key, setting_value, business_id, location_id) 
     VALUES (?, ?, ?, ?) 
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [settingKey, settingValue, businessId, locationId]
  );
}

async function saveStandardSetting(businessId, locationId, keyStr, rawVal) {
  let valStr;
  if (keyStr === KDS_SYNC_WINDOW_MINUTES_KEY) {
    valStr = String(parseKdsSyncWindowMinutes(rawVal, 15));
  } else if (keyStr === DIRECT_CLOSE_TICKET_KEY) {
    valStr = formatBooleanSetting(rawVal, true);
  } else if (keyStr === PENDING_EMERGENCY_TRAIN_ENABLED_KEY) {
    valStr = formatBooleanSetting(rawVal, false);
  } else if (keyStr === PENDING_EMERGENCY_TRAIN_INTERVAL_SECONDS_KEY) {
    valStr = String(parsePendingTrainIntervalSeconds(rawVal, 30));
  } else if (keyStr === PENDING_EMERGENCY_TRAIN_SPEED_KEY) {
    valStr = String(parsePendingTrainSpeed(rawVal, 50));
  } else if (keyStr === PRODUCT_BASED_TAX_ENABLED_KEY) {
    const requested = parseBoolSettingFlag(rawVal, false);
    if (requested) {
      const allowed = await isProductTaxModuleAllowed(db, businessId, locationId);
      if (!allowed) {
        const err = new Error('Product-Based Tax is not enabled for this business/location.');
        err.statusCode = 403;
        throw err;
      }
    }
    valStr = requested ? 'true' : 'false';
  } else if (isCustomerBooleanSettingKey(keyStr)) {
    const defaultBool = CUSTOMER_SETTING_DEFAULTS[keyStr] ?? false;
    valStr = formatBooleanSetting(rawVal, keyStr === PHONE_ONLY_KEY ? true : defaultBool);
  } else {
    valStr = String(rawVal !== undefined && rawVal !== null ? rawVal : '').trim();
  }

  await upsertSettingRow(businessId, locationId, keyStr, valStr);

  if (keyStr === REGISTER_WITH_PASSWORD_KEY) {
    const isPass = parseBooleanSetting(valStr, false);
    await upsertSettingRow(businessId, locationId, PHONE_ONLY_KEY, isPass ? 'false' : 'true');
  } else if (keyStr === PHONE_ONLY_KEY) {
    const isPhoneOnly = parseBooleanSetting(valStr, true);
    await upsertSettingRow(businessId, locationId, REGISTER_WITH_PASSWORD_KEY, isPhoneOnly ? 'false' : 'true');
  } else if (keyStr === ENABLE_DELIVERY_MODULE_KEY && !parseBooleanSetting(valStr, false)) {
    disconnectTableSockets(businessId, locationId);
  }

  return valStr;
}

// POST /api/settings
async function updateSetting(req, res) {
  try {
    const businessId = req.businessId;
    const locCheck = await resolveWriteLocationIds(req, { multi: false, requireActive: false });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const locationId = locCheck.locationIds[0];
    const {
      setting_key,
      setting_value,
      settings,
      points_value,
      points_min_order_amount,
      points_redeem_amount,
    } = req.body;

    // Support direct top-level points config payload alongside `{ settings: {...} }`
    const mergedSettings =
      settings && typeof settings === 'object' && !Array.isArray(settings)
        ? { ...settings }
        : (!setting_key &&
            (points_value !== undefined ||
              points_min_order_amount !== undefined ||
              points_redeem_amount !== undefined)
          ? {}
          : null);

    if (mergedSettings) {
      if (points_value !== undefined && mergedSettings[POINTS_VALUE_KEY] === undefined) {
        mergedSettings[POINTS_VALUE_KEY] = points_value;
      }
      if (
        points_min_order_amount !== undefined &&
        mergedSettings[POINTS_MIN_ORDER_AMOUNT_KEY] === undefined
      ) {
        mergedSettings[POINTS_MIN_ORDER_AMOUNT_KEY] = points_min_order_amount;
      }
      if (
        points_redeem_amount !== undefined &&
        mergedSettings[POINTS_REDEEM_AMOUNT_KEY] === undefined
      ) {
        mergedSettings[POINTS_REDEEM_AMOUNT_KEY] = points_redeem_amount;
      }

      const keys = Object.keys(mergedSettings);
      if (keys.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'Settings object cannot be empty.',
        });
      }

      const pointsPatch = {};
      let hasPointsPatch = false;
      const otherKeys = [];

      for (const k of keys) {
        const keyTrimmed = String(k).trim();
        if (
          keyTrimmed === POINTS_VALUE_KEY ||
          keyTrimmed === POINTS_MIN_ORDER_AMOUNT_KEY ||
          keyTrimmed === POINTS_REDEEM_AMOUNT_KEY
        ) {
          pointsPatch[keyTrimmed] = mergedSettings[k];
          hasPointsPatch = true;
        } else {
          otherKeys.push(keyTrimmed);
        }
      }

      let savedPointsCfg = null;
      if (hasPointsPatch) {
        savedPointsCfg = await saveBusinessPointsConfig(db, businessId, pointsPatch, locationId);
        mergedSettings[POINTS_VALUE_KEY] = String(savedPointsCfg.points_value);
        mergedSettings[POINTS_MIN_ORDER_AMOUNT_KEY] = savedPointsCfg.points_min_order_amount.toFixed(2);
        mergedSettings[POINTS_REDEEM_AMOUNT_KEY] = savedPointsCfg.points_redeem_amount.toFixed(2);
      }

      for (const keyTrimmed of otherKeys) {
        if (keyTrimmed === QR_ORDER_TYPE_KEY) {
          await saveBusinessQrOrderType(businessId, mergedSettings[keyTrimmed], locationId);
        } else if (keyTrimmed === ACTIVE_TAX_GROUP_KEY) {
          await setBusinessActiveTaxGroup(db, businessId, mergedSettings[keyTrimmed], locationId);
        } else {
          // If both register_with_password and phone_only are in the batch, skip phone_only
          // here so register_with_password stays authoritative and syncs phone_only deterministically.
          if (
            keyTrimmed === PHONE_ONLY_KEY &&
            otherKeys.includes(REGISTER_WITH_PASSWORD_KEY)
          ) {
            continue;
          }
          const savedVal = await saveStandardSetting(businessId, locationId, keyTrimmed, mergedSettings[keyTrimmed]);
          mergedSettings[keyTrimmed] = savedVal;
          if (keyTrimmed === REGISTER_WITH_PASSWORD_KEY) {
            mergedSettings[PHONE_ONLY_KEY] = parseBooleanSetting(savedVal, false) ? 'false' : 'true';
          } else if (keyTrimmed === PHONE_ONLY_KEY) {
            mergedSettings[REGISTER_WITH_PASSWORD_KEY] = parseBooleanSetting(savedVal, true) ? 'false' : 'true';
          }
        }
      }

      return res.status(200).json({
        success: true,
        business_id: businessId,
        location_id: locationId,
        message: 'Settings saved successfully.',
        ...(savedPointsCfg
          ? {
              points_value: savedPointsCfg.points_value,
              points_min_order_amount: savedPointsCfg.points_min_order_amount,
              points_redeem_amount: savedPointsCfg.points_redeem_amount,
              points_conversion_base: savedPointsCfg.points_conversion_base,
            }
          : {}),
        settings: mergedSettings,
      });
    }

    if (!setting_key || setting_value === undefined) {
      return res.status(400).json({
        success: false,
        message: 'setting_key and setting_value are required.',
      });
    }

    const keyStr = String(setting_key).trim();
    const valStr = String(setting_value).trim();

    if (
      keyStr === POINTS_VALUE_KEY ||
      keyStr === POINTS_MIN_ORDER_AMOUNT_KEY ||
      keyStr === POINTS_REDEEM_AMOUNT_KEY
    ) {
      const savedPts = await saveBusinessPointsConfig(db, businessId, {
        [keyStr]: setting_value,
      }, locationId);
      return res.status(200).json({
        success: true,
        business_id: businessId,
        location_id: locationId,
        message: 'Setting saved successfully.',
        key: keyStr,
        value: String(savedPts[keyStr]),
        points_value: savedPts.points_value,
        points_min_order_amount: savedPts.points_min_order_amount,
        points_redeem_amount: savedPts.points_redeem_amount,
        points_conversion_base: savedPts.points_conversion_base,
      });
    }

    if (keyStr === QR_ORDER_TYPE_KEY) {
      const savedOt = await saveBusinessQrOrderType(businessId, valStr, locationId);
      return res.status(200).json({
        success: true,
        business_id: businessId,
        location_id: locationId,
        message: 'Setting saved successfully.',
        key: keyStr,
        value: String(savedOt),
        order_type: savedOt,
      });
    }

    if (keyStr === ACTIVE_TAX_GROUP_KEY) {
      const savedGroupId = await setBusinessActiveTaxGroup(db, businessId, valStr, locationId);
      return res.status(200).json({
        success: true,
        business_id: businessId,
        location_id: locationId,
        message: 'Setting saved successfully.',
        key: keyStr,
        value: savedGroupId ? String(savedGroupId) : '',
        active_tax_group_id: savedGroupId,
      });
    }

    const savedVal = await saveStandardSetting(businessId, locationId, keyStr, setting_value);

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: locationId,
      message: 'Setting saved successfully.',
      key: keyStr,
      value: savedVal,
    });
  } catch (error) {
    const clientStatus = error.statusCode || error.status;
    if (clientStatus === 400 || clientStatus === 403) {
      return res.status(clientStatus).json({
        success: false,
        message: error.message,
      });
    }
    console.error('updateSetting error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// GET /api/settings/sync
// Fetches Taxes/Settings, Floors, Tables, Payment Types, QR Order Type, and LAN Printers in one round trip
// for local POS storage (SharedPreferences).
async function syncSettings(req, res) {
  try {
    const businessId = req.businessId || req.user?.business_id || req.query?.business_id;
    const rawTermId = req.query?.terminal_id || req.headers?.['x-terminal-id'];
    let locationId = await resolveReadLocationId(req, businessId);
    if (rawTermId && !req.headers?.['x-location-id'] && !req.query?.location_id) {
      const [tRows] = await db.execute(
        'SELECT location_id FROM terminals WHERE id = ? AND business_id = ? LIMIT 1',
        [parseInt(rawTermId, 10) || 0, businessId]
      );
      if (tRows.length > 0 && tRows[0].location_id) {
        locationId = Number(tRows[0].location_id);
      }
    }
    if (!locationId) {
      return res.status(400).json({ success: false, message: 'No business location found.' });
    }
    const [locMetaRows] = await db.execute(
      'SELECT is_default FROM locations WHERE id = ? AND business_id = ? LIMIT 1',
      [locationId, businessId]
    );
    const isDefaultLoc = Boolean(locMetaRows[0]?.is_default);
    const floorLocCond = isDefaultLoc ? '(f.location_id = ? OR f.location_id = 0 OR f.location_id IS NULL)' : 'f.location_id = ?';
    const tableLocCond = isDefaultLoc ? '(t.location_id = ? OR t.location_id = 0 OR t.location_id IS NULL)' : 't.location_id = ?';
    const [
      [settingRows],
      [floors],
      [tables],
      [paymentMethods],
      [lanPrinters],
    ] = await Promise.all([
      db.execute(
        'SELECT setting_key, setting_value, order_type FROM settings WHERE business_id = ? AND location_id = ?',
        [businessId, locationId]
      ),
      db.execute(
        `SELECT f.*, COUNT(t.id) AS table_count
           FROM floors f
           LEFT JOIN tables t ON f.id = t.floor_id AND t.business_id = f.business_id AND (${tableLocCond} OR t.location_id = f.location_id)
          WHERE f.business_id = ? AND ${floorLocCond}
          GROUP BY f.id
          ORDER BY f.id ASC`,
        [locationId, businessId, locationId]
      ),
      db.execute(
        `SELECT t.*, f.name AS floor_name,
                (SELECT COUNT(*) FROM transactions o WHERE o.table_id = t.id AND o.business_id = t.business_id AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn')) > 0 AS has_active_order,
                (SELECT o.id FROM transactions o WHERE o.table_id = t.id AND o.business_id = t.business_id AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn') ORDER BY o.id DESC LIMIT 1) AS active_order_id,
                (SELECT o.order_number FROM transactions o WHERE o.table_id = t.id AND o.business_id = t.business_id AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn') ORDER BY o.id DESC LIMIT 1) AS active_order_number
           FROM tables t
           JOIN floors f ON t.floor_id = f.id AND f.business_id = t.business_id
          WHERE t.business_id = ? AND ${tableLocCond}
          ORDER BY t.id ASC`,
        [businessId, locationId]
      ),
      db.execute(
        `SELECT pm.id, pm.business_id, pm.name, pm.code,
                COALESCE(pml_ov.is_enabled, 1) AS is_enabled,
                COALESCE(pml_ov.display_order, 0) AS display_order,
                COALESCE(pml_ov.available_in, 'Both') AS available_in,
                pm.created_at, pm.updated_at
           FROM payment_methods pm
           LEFT JOIN payment_method_locations pml_ov
             ON pml_ov.payment_method_id = pm.id AND pml_ov.location_id = ?
          WHERE pm.business_id = ?
            AND (EXISTS (SELECT 1 FROM payment_method_locations pml WHERE pml.payment_method_id = pm.id AND pml.location_id = ?)
                 OR NOT EXISTS (SELECT 1 FROM payment_method_locations pml_any WHERE pml_any.payment_method_id = pm.id))
          ORDER BY COALESCE(pml_ov.display_order, 0) ASC, pm.id ASC`,
        [locationId, businessId, locationId]
      ),
      db.execute(
        "SELECT * FROM printers WHERE business_id = ? AND location_id = ? AND connection_type = 'lan' ORDER BY is_default DESC, printer_name ASC",
        [businessId, locationId]
      ),
    ]);

    const settingsObj = {};
    let qrOrderType = 0; // Default: 0 = Dynamic QR
    settingRows.forEach((row) => {
      settingsObj[row.setting_key] = row.setting_value;
      if (row.setting_key === QR_ORDER_TYPE_KEY) {
        const rawOt = (row.order_type !== undefined && row.order_type !== null)
          ? row.order_type
          : row.setting_value;
        qrOrderType = normalizeQrOrderType(rawOt);
      }
    });
    settingsObj[QR_ORDER_TYPE_KEY] = String(qrOrderType);

    const parsedTax = parseFloat(settingsObj.tax_percentage);
    const taxPercentage = Number.isFinite(parsedTax) ? parsedTax : 0.0;

    const [
      taxes,
      taxGroups,
      bizTaxCfg,
      pointsCfg,
      salesCommissionEnabled,
      productTaxState,
    ] = await Promise.all([
      fetchTaxesForBusiness(db, businessId, { activeOnly: true, locationId }),
      fetchTaxGroupsForBusiness(db, businessId, { activeOnly: true, locationId }),
      getBusinessTaxConfig(db, businessId, { locationId }),
      getBusinessPointsConfig(db, businessId, locationId),
      isCommissionEnabledInDb(db, businessId, locationId).catch(() => false),
      getProductTaxFeatureState(db, businessId, locationId),
    ]);

    const taxMode = deriveLocationTaxMode({
      activeTaxGroup: bizTaxCfg.activeTaxGroup,
      activeTaxGroupId: bizTaxCfg.activeTaxGroupId,
      productBasedTaxAllowed: productTaxState.product_based_tax_allowed,
      productBasedTaxEnabled: productTaxState.product_based_tax_enabled,
    });
    settingsObj[PRODUCT_BASED_TAX_ENABLED_KEY] = productTaxState.product_based_tax_enabled ? 'true' : 'false';

    settingsObj[POINTS_VALUE_KEY] = String(pointsCfg.points_value);
    settingsObj[POINTS_MIN_ORDER_AMOUNT_KEY] = pointsCfg.points_min_order_amount.toFixed(2);
    settingsObj[POINTS_REDEEM_AMOUNT_KEY] = pointsCfg.points_redeem_amount.toFixed(2);

    const customerCfg = applyCustomerSettingsDefaults(settingsObj);
    const kdsSyncWindowMinutes = parseKdsSyncWindowMinutes(settingsObj[KDS_SYNC_WINDOW_MINUTES_KEY], 15);
    const directCloseTicket = parseDirectCloseTicket(settingsObj[DIRECT_CLOSE_TICKET_KEY], true);
    const pendingEmergencyTrainEnabled = parsePendingTrainEnabled(
      settingsObj[PENDING_EMERGENCY_TRAIN_ENABLED_KEY],
      false
    );
    const pendingEmergencyTrainIntervalSeconds = parsePendingTrainIntervalSeconds(
      settingsObj[PENDING_EMERGENCY_TRAIN_INTERVAL_SECONDS_KEY],
      30
    );
    const pendingEmergencyTrainSpeed = parsePendingTrainSpeed(
      settingsObj[PENDING_EMERGENCY_TRAIN_SPEED_KEY],
      50
    );
    settingsObj[KDS_SYNC_WINDOW_MINUTES_KEY] = String(kdsSyncWindowMinutes);
    settingsObj[DIRECT_CLOSE_TICKET_KEY] = directCloseTicket ? 'true' : 'false';
    settingsObj[PENDING_EMERGENCY_TRAIN_ENABLED_KEY] = pendingEmergencyTrainEnabled ? 'true' : 'false';
    settingsObj[PENDING_EMERGENCY_TRAIN_INTERVAL_SECONDS_KEY] = String(pendingEmergencyTrainIntervalSeconds);
    settingsObj[PENDING_EMERGENCY_TRAIN_SPEED_KEY] = String(pendingEmergencyTrainSpeed);

    const roundOffEnabled = settingsObj.round_off_enabled === 'true' || settingsObj.round_off_enabled === '1';
    const roundOffType = settingsObj.round_off_type || 'Round Up';
    const roundOffValue = settingsObj.round_off_value || '0.05';

    const rawBaseUrl = settingsObj.smart_ordering_base_url;
    const baseUrl = normalizeSmartOrderingBaseUrl(rawBaseUrl);

    const formattedTables = tables.map((t) => {
      const bizParam = `&business_id=${encodeURIComponent(businessId)}`;
      return {
        ...t,
        business_id: businessId,
        pax: parseInt(t.pax || 0, 10),
        has_active_order: Boolean(t.has_active_order),
        qr_url: `${baseUrl}/?tableId=${t.id}${bizParam}`,
      };
    });

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: locationId,
      synced_at: new Date().toISOString(),
      settings: settingsObj,
      tax_percentage: bizTaxCfg.fallbackTaxPercentage,
      active_tax_group_id: bizTaxCfg.activeTaxGroupId,
      active_tax_group: bizTaxCfg.activeTaxGroup,
      product_based_tax_allowed: productTaxState.product_based_tax_allowed,
      product_based_tax_enabled: productTaxState.product_based_tax_enabled,
      tax_mode: taxMode,
      taxes,
      tax_groups: taxGroups,
      round_off_enabled: roundOffEnabled,
      round_off_type: roundOffType,
      round_off_value: roundOffValue,
      order_type: qrOrderType,
      qr_order_type: qrOrderType,
      points_value: pointsCfg.points_value,
      points_min_order_amount: pointsCfg.points_min_order_amount,
      points_redeem_amount: pointsCfg.points_redeem_amount,
      points_conversion_base: pointsCfg.points_conversion_base,
      register_with_password: customerCfg.register_with_password,
      phone_only: customerCfg.phone_only,
      enable_delivery_module: customerCfg.enable_delivery_module,
      customer_credits_enabled: customerCfg.customer_credits_enabled,
      customer_points_enabled: customerCfg.customer_points_enabled,
      sales_commission_enabled: Boolean(salesCommissionEnabled),
      is_commission_enabled: Boolean(salesCommissionEnabled),
      kds_sync_window_minutes: kdsSyncWindowMinutes,
      direct_close_ticket: directCloseTicket,
      pending_emergency_train_enabled: pendingEmergencyTrainEnabled,
      pending_emergency_train_interval_seconds: pendingEmergencyTrainIntervalSeconds,
      pending_emergency_train_speed: pendingEmergencyTrainSpeed,
      floors,
      tables: formattedTables,
      payment_methods: paymentMethods,
      lan_printers: (lanPrinters || []).map(formatPrinter),
      lan_printer_count: (lanPrinters || []).length,
    });
  } catch (error) {
    console.error('syncSettings error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to sync settings.',
    });
  }
}

// GET /api/settings/tax
async function getTaxSettings(req, res) {
  try {
    const businessId = req.businessId;
    const locationId = await resolveReadLocationId(req, businessId);
    const [bizTaxCfg, productTaxState] = await Promise.all([
      getBusinessTaxConfig(db, businessId, { locationId }),
      getProductTaxFeatureState(db, businessId, locationId),
    ]);
    const taxMode = deriveLocationTaxMode({
      activeTaxGroup: bizTaxCfg.activeTaxGroup,
      activeTaxGroupId: bizTaxCfg.activeTaxGroupId,
      productBasedTaxAllowed: productTaxState.product_based_tax_allowed,
      productBasedTaxEnabled: productTaxState.product_based_tax_enabled,
    });

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: locationId,
      tax_percentage: bizTaxCfg.fallbackTaxPercentage,
      active_tax_group_id: bizTaxCfg.activeTaxGroupId,
      active_tax_group: bizTaxCfg.activeTaxGroup,
      product_based_tax_allowed: productTaxState.product_based_tax_allowed,
      product_based_tax_enabled: productTaxState.product_based_tax_enabled,
      tax_mode: taxMode,
    });
  } catch (error) {
    console.error('getTaxSettings error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve tax settings.',
    });
  }
}

module.exports = {
  getSettings,
  updateSetting,
  syncSettings,
  getTaxSettings,
  parseKdsSyncWindowMinutes,
  parseDirectCloseTicket,
  parsePendingTrainEnabled,
  parsePendingTrainIntervalSeconds,
  parsePendingTrainSpeed,
  getKdsAndTicketSettings,
};
