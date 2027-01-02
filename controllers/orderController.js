const crypto = require('crypto');
const db = require('../config/db');
const { emitToBusiness, emitToTable } = require('../socket');
const {
  createTicketForOrder,
  closeTicketsForOrder,
  closeTicketsForOrderInBackground,
  readVoidItemsByOrderIds,
} = require('./kitchenTicketController');
const { getKdsAndTicketSettings } = require('./settingsController');
const { getActiveShiftFromCache, setActiveShiftInCache } = require('./cashFloatController');
const {
  round2,
  computeNormalDiscount,
  computeOrderTotals,
  validateCouponForCart,
  validateCouponsForCart,
  formatCouponRow,
  getDeductionMode,
  buildEffectiveCouponSelectSql,
  serializeAppliedCouponsJson,
} = require('../utils/couponValidator');
const { computeOrderRefundSnapshot, taxComponentKey } = require('../utils/refundCalculator');
const {
  getBusinessTaxConfig,
  parseJsonField,
  enrichItemsWithProductTax,
} = require('../utils/taxHelper');
const { computeRoundOff, getBusinessRoundOffSettings } = require('../utils/roundOffCalculator');
const { getPendingSyncForTerminal, parseTerminalId } = require('../utils/productSyncTracker');
const {
  resolveOrderItemsWithModifiers,
  persistOrderItemModifiers,
  attachOrderItemModifiersAndCombos,
} = require('../utils/modifierHelper');
const stockService = require('../services/stockService');
const {
  validateBusinessId,
} = require('../utils/businessValidator');
const {
  validateDynamicQrToken,
  bindActiveTokensToOrder,
  expireTokensForOrder,
} = require('../services/dynamicQrService');
const {
  parseCommissionEnabledFlag,
  isCommissionEnabledInDb,
  calculateAndPersistOrderCommission,
} = require('../services/commissionService');

async function shouldRunOrderCommission(conn, businessId, body, locationId = null) {
  const flag = parseCommissionEnabledFlag(
    body ? (body.sales_commission_enabled ?? body.is_commission_enabled) : undefined
  );
  if (flag === false) return false;
  if (flag === true) return true;
  return isCommissionEnabledInDb(conn, businessId, locationId);
}
const {
  isPointsPaymentMethod,
  computePointsValueInCurrency,
  computePointsRequiredForCurrency,
  calculateEarnedPoints,
  formatPointsReference,
  parsePointsUsedFromReference,
  getBusinessPointsConfig,
} = require('../utils/pointsHelper');
const {
  allocateRefundDestinations,
  extractOriginalPaymentLines,
  normalizePaymentMethodName,
  isCreditsMethod,
} = require('../utils/refundPaymentAllocator');
const {
  isTransactionStatus,
  insertUnifiedOrderRow,
  findOrderAcrossTables,
  transferTransactionToOrders,
  isOrderNumberAvailable,
} = require('../utils/orderTransactionsHelper');
const {
  extractRawLocationId,
  isAllLocationsToken,
  buildLocationFilterSql,
  validateLocationIdsForBusiness,
  getDefaultLocationForBusiness,
  buildDefaultOverrideJoinSql,
} = require('../utils/locationValidator');

function authorizeOrderReadLocation(orderLocationId, req) {
  if (!req || !req.locationScope) return true;
  if (orderLocationId === undefined || orderLocationId === null) return true;
  const locNum = Number(orderLocationId);
  if (!Number.isFinite(locNum)) return true;
  if (req.locationScope === 'all') {
    return Array.isArray(req.locationIds) ? req.locationIds.includes(locNum) : true;
  }
  if (req.locationId != null) {
    return Number(req.locationId) === locNum;
  }
  return true;
}

async function resolveOrderLocation(
  req,
  businessId,
  runner = db,
  {
    tableRow = null,
    floorRow = null,
    terminalRow = null,
    existingOrderRow = null,
    requireActive = true,
  } = {}
) {
  const rawExplicit = extractRawLocationId(req);
  if (isAllLocationsToken(rawExplicit)) {
    return {
      valid: false,
      statusCode: 400,
      message: 'Please select a specific location before performing this operation.',
    };
  }

  let explicitLocId = null;
  if (rawExplicit !== null && rawExplicit !== undefined && String(rawExplicit).trim() !== '') {
    const expCheck = await validateLocationIdsForBusiness(businessId, rawExplicit, {
      runner,
      requireActive,
      user: req.user || null,
    });
    if (!expCheck.valid) return expCheck;
    explicitLocId = expCheck.locationIds[0];
  }

  const toValidLocId = (val) => {
    const n = val !== undefined && val !== null ? Number(val) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const ordLoc = toValidLocId(existingOrderRow?.location_id);
  const tblLoc = toValidLocId(tableRow?.location_id);
  const flrLoc = toValidLocId(floorRow?.location_id);
  const termLoc = toValidLocId(terminalRow?.location_id);

  if (explicitLocId) {
    if (ordLoc && ordLoc !== explicitLocId) {
      return { valid: false, statusCode: 403, message: 'Order belongs to a different business location.' };
    }
    if (tblLoc && tblLoc !== explicitLocId) {
      return { valid: false, statusCode: 400, message: 'Selected table belongs to a different business location.' };
    }
    if (flrLoc && flrLoc !== explicitLocId) {
      return { valid: false, statusCode: 400, message: 'Selected floor belongs to a different business location.' };
    }
    if (termLoc && termLoc !== explicitLocId) {
      return { valid: false, statusCode: 400, message: 'Selected terminal belongs to a different business location.' };
    }
  }

  if (ordLoc && tblLoc && ordLoc !== tblLoc) {
    return { valid: false, statusCode: 400, message: 'Order and table belong to different business locations.' };
  }
  if (tblLoc && flrLoc && tblLoc !== flrLoc) {
    return { valid: false, statusCode: 400, message: 'Table and floor belong to different business locations.' };
  }
  if (tblLoc && termLoc && tblLoc !== termLoc) {
    return { valid: false, statusCode: 400, message: 'Table and terminal belong to different business locations.' };
  }
  if (ordLoc && termLoc && ordLoc !== termLoc) {
    return { valid: false, statusCode: 400, message: 'Order and terminal belong to different business locations.' };
  }
  if (flrLoc && termLoc && flrLoc !== termLoc) {
    return { valid: false, statusCode: 400, message: 'Floor and terminal belong to different business locations.' };
  }

  let resolvedLocId = ordLoc || tblLoc || termLoc || flrLoc || explicitLocId || (req.locationScope === 'single' ? req.locationId : null) || null;
  if (!resolvedLocId) {
    const defLoc = await getDefaultLocationForBusiness(businessId, runner);
    resolvedLocId = defLoc ? defLoc.id : null;
  }
  if (!resolvedLocId) {
    return { valid: false, statusCode: 400, message: 'No business location configured for this order.' };
  }

  const finalCheck = await validateLocationIdsForBusiness(businessId, resolvedLocId, {
    runner,
    requireActive,
    user: req.user || null,
  });
  if (!finalCheck.valid) return finalCheck;

  return {
    valid: true,
    locationId: finalCheck.locationIds[0],
  };
}

function attachRefundSummaries(orders, roundOffSettings = null) {
  if (!Array.isArray(orders)) return;
  for (const ord of orders) {
    if (ord.tax_breakdown !== undefined) {
      ord.tax_breakdown = parseJsonField(ord.tax_breakdown, null);
    }
    if (ord.refunded_tax_breakdown !== undefined) {
      ord.refunded_tax_breakdown = parseJsonField(ord.refunded_tax_breakdown, null);
    }
    if (Array.isArray(ord.items)) {
      for (const it of ord.items) {
        if (it && it.tax_breakdown !== undefined) {
          it.tax_breakdown = parseJsonField(it.tax_breakdown, null);
        }
        if (it && it.refunded_tax_breakdown !== undefined) {
          it.refunded_tax_breakdown = parseJsonField(it.refunded_tax_breakdown, null);
        }
        if (it && it.variation_options_json !== undefined) {
          it.variation_options = parseJsonField(it.variation_options_json, []);
        }
      }
    }
    const snap = computeOrderRefundSnapshot(ord, {
      currentRefundSubtotal: 0,
      roundOffSettings,
    });
    ord.original_summary = snap.original;
    ord.remaining_summary = snap.previous_remaining;
    ord.refunded_summary = snap.already_refunded;
    ord.remaining_refundable_amount = snap.previous_remaining.final_total;
    ord.original_tax_breakdown = snap.original_tax_breakdown || [];
    ord.remaining_tax_breakdown = snap.previous_remaining_tax_breakdown || [];
    ord.refunded_tax_breakdown_summary = snap.already_refunded_tax_breakdown || [];
    if (ord.round_off_enabled == null) {
      ord.round_off_enabled = snap.round_off_enabled;
    }
    if (!ord.round_off_type && snap.round_off_type) {
      ord.round_off_type = snap.round_off_type;
    }
    if (ord.round_off_value == null && snap.round_off_value != null) {
      ord.round_off_value = snap.round_off_value;
    }
  }
}

function buildRefundDestinationTotals(refunds = [], refundPaymentRows = []) {
  const map = new Map();
  const ordered = [];

  const addDest = (method, amount) => {
    const cleanMethod = normalizePaymentMethodName(method || 'Cash');
    const key = cleanMethod.toLowerCase();
    const amt = round2(Number(amount) || 0);
    if (amt <= 0) return;
    if (!map.has(key)) {
      const entry = { refund_method: cleanMethod, amount: 0 };
      map.set(key, entry);
      ordered.push(entry);
    }
    map.get(key).amount = round2(map.get(key).amount + amt);
  };

  const coveredRefundIds = new Set();
  if (Array.isArray(refundPaymentRows)) {
    for (const rp of refundPaymentRows) {
      if (!rp || rp.refund_status === 'Cancelled') continue;
      if (rp.refund_id != null) coveredRefundIds.add(Number(rp.refund_id));
      addDest(rp.refund_method, rp.amount);
    }
  }

  if (Array.isArray(refunds)) {
    for (const ref of refunds) {
      if (!ref || ref.refund_status === 'Cancelled') continue;
      if (ref.id != null && coveredRefundIds.has(Number(ref.id))) continue;
      const bk = parseJsonField(ref.refund_breakdown, null);
      if (bk && Array.isArray(bk.destinations) && bk.destinations.length > 0) {
        for (const d of bk.destinations) {
          addDest(d.refund_method || d.method, d.amount);
        }
      } else {
        addDest(ref.refund_payment_method || 'Cash', ref.refund_total_amount);
      }
    }
  }

  return ordered;
}

async function attachOrderRefundDetails(orders, runner = db) {
  if (!Array.isArray(orders) || orders.length === 0) return;

  const refundedOrderIds = [];
  for (const ord of orders) {
    if (!ord || !ord.id) continue;
    const totRef = Number(ord.total_refunded_amount) || 0;
    const refSt = String(ord.refund_status || '').trim();
    if (totRef > 0 || (refSt && refSt !== 'No Refund')) {
      refundedOrderIds.push(ord.id);
    } else {
      ord.refund_destination_totals = [];
    }
  }

  if (refundedOrderIds.length === 0) return;

  const placeholders = refundedOrderIds.map(() => '?').join(', ');
  const [refundRows] = await runner.execute(
    `SELECT * FROM order_refunds WHERE order_id IN (${placeholders}) ORDER BY created_at DESC`,
    refundedOrderIds
  );
  const [orpRows] = await runner.execute(
    `SELECT * FROM order_refund_payments WHERE order_id IN (${placeholders}) AND refund_status = 'Completed' ORDER BY id ASC`,
    refundedOrderIds
  );

  const refundsByOrder = new Map();
  for (const r of refundRows) {
    const parsedItems = parseJsonField(r.items, []);
    const parsedTaxBk = parseJsonField(r.refund_tax_breakdown, []);
    const parsedBk = parseJsonField(r.refund_breakdown, null);
    const enriched = {
      ...r,
      items: Array.isArray(parsedItems) ? parsedItems : [],
      refund_tax_breakdown: Array.isArray(parsedTaxBk) ? parsedTaxBk : [],
      refund_breakdown: parsedBk,
    };
    if (!refundsByOrder.has(r.order_id)) refundsByOrder.set(r.order_id, []);
    refundsByOrder.get(r.order_id).push(enriched);
  }

  const orpByOrder = new Map();
  for (const rp of orpRows) {
    if (!orpByOrder.has(rp.order_id)) orpByOrder.set(rp.order_id, []);
    orpByOrder.get(rp.order_id).push(rp);
  }

  for (const ord of orders) {
    if (!ord || !ord.id) continue;
    const oRefs = refundsByOrder.get(ord.id) || [];
    const oOrps = orpByOrder.get(ord.id) || [];
    if (!Array.isArray(ord.refunds) || ord.refunds.length === 0) {
      ord.refunds = oRefs;
    }
    ord.refund_destination_totals = buildRefundDestinationTotals(ord.refunds, oOrps);
  }
}

// Helper to generate unique order number (e.g. ORD-839201)
async function generateOrderNumber(runner = db, businessId = null) {
  let unique = false;
  let orderNumber = '';

  while (!unique) {
    const candidate = 'ORD-' + Math.floor(100000 + Math.random() * 900000);
    if (await isOrderNumberAvailable(runner, candidate, businessId)) {
      orderNumber = candidate;
      unique = true;
    }
  }

  return orderNumber;
}

/**
 * Resolve or register customer in the centralized `customers` table.
 * Returns { customerId, customerName, customerPhone }.
 */
async function resolveCustomerRecord(runner, { customerId = null, customerName = null, customerPhone = null, authCustomer = null, businessId = null, locationId = null, isGuest = false } = {}) {
  // Customers remain shared across all business locations (scoped only by business_id).
  let resolvedId = customerId ? parseInt(customerId, 10) : (authCustomer?.id ? parseInt(authCustomer.id, 10) : null);
  if (isNaN(resolvedId) || resolvedId <= 0) {
    resolvedId = null;
  }

  let nameVal = (customerName !== undefined && customerName !== null && String(customerName).trim())
    ? String(customerName).trim().substring(0, 150)
    : (authCustomer?.name ? String(authCustomer.name).trim().substring(0, 150) : null);

  let phoneVal = (customerPhone !== undefined && customerPhone !== null && String(customerPhone).trim())
    ? String(customerPhone).trim().substring(0, 30)
    : (authCustomer?.phone ? String(authCustomer.phone).trim().substring(0, 30) : null);

  // Guest checkout never persists or creates a customer row in `customers`.
  if (isGuest && !resolvedId && !phoneVal) {
    return {
      customerId: null,
      customerName: null,
      customerPhone: null,
      customerCredits: 0.0,
      customerPoints: 0,
    };
  }

  // 1. If customer_id provided, look up from customers table
  if (resolvedId) {
    const [cRows] = await runner.execute(
      'SELECT id, name, phone, credits, points, business_id FROM customers WHERE id = ? LIMIT 1',
      [resolvedId]
    );
    if (cRows.length > 0 && (!businessId || !cRows[0].business_id || String(cRows[0].business_id).trim() === String(businessId).trim())) {
      nameVal = cRows[0].name;
      phoneVal = cRows[0].phone;
      return {
        customerId: resolvedId,
        customerName: nameVal,
        customerPhone: phoneVal,
        customerCredits: parseFloat(cRows[0].credits || 0),
        customerPoints: parseInt(cRows[0].points || 0, 10),
      };
    }
    resolvedId = null;
  }

  // 2. If phone provided, find or insert customer in centralized table
  if (phoneVal) {
    let checkSql = 'SELECT id, name, phone, credits, points FROM customers WHERE phone = ?';
    const checkParams = [phoneVal];
    if (businessId) {
      checkSql += ' AND (business_id = ? OR business_id IS NULL)';
      checkParams.push(businessId);
    }
    checkSql += ' LIMIT 1';
    const [existing] = await runner.execute(checkSql, checkParams);
    if (existing.length > 0) {
      resolvedId = existing[0].id;
      nameVal = nameVal || existing[0].name;
      if (nameVal && nameVal !== 'Customer' && existing[0].name !== nameVal) {
        await runner.execute('UPDATE customers SET name = ? WHERE id = ?', [nameVal, resolvedId]);
      }
      return {
        customerId: resolvedId,
        customerName: nameVal,
        customerPhone: phoneVal,
        customerCredits: parseFloat(existing[0].credits || 0),
        customerPoints: parseInt(existing[0].points || 0, 10),
      };
    }

    const nameToSave = nameVal || 'Customer';
    const [ins] = await runner.execute(
      'INSERT INTO customers (name, phone, credits, points, status, business_id) VALUES (?, ?, 0.00, 0, ?, ?)',
      [nameToSave, phoneVal, 'Active', businessId]
    );
    return {
      customerId: ins.insertId,
      customerName: nameToSave,
      customerPhone: phoneVal,
      customerCredits: 0.0,
      customerPoints: 0,
    };
  }

  // 3. If only customer name provided (and not a generic walk-in/guest label)
  const lowerName = nameVal ? nameVal.toLowerCase() : '';
  if (nameVal && lowerName !== 'walk-in' && lowerName !== 'walk-in customer' && lowerName !== 'guest' && lowerName !== 'guest customer') {
    const [ins] = await runner.execute(
      'INSERT INTO customers (name, phone, credits, points, status, business_id) VALUES (?, NULL, 0.00, 0, ?, ?)',
      [nameVal, 'Active', businessId]
    );
    return {
      customerId: ins.insertId,
      customerName: nameVal,
      customerPhone: null,
      customerCredits: 0.0,
      customerPoints: 0,
    };
  }

  return {
    customerId: null,
    customerName: nameVal,
    customerPhone: null,
    customerCredits: 0.0,
    customerPoints: 0,
  };
}

const VALID_STATUSES = ['Pending', 'KitchenIn', 'Completed', 'Cancelled', 'Canceled'];
const VALID_TYPES = ['QuickSale', 'DineIn', 'Delivery'];
// Mirrors terminals.terminal_type. Whitelisted rather than interpolated so the
// filter cannot be used to smuggle SQL through the query string.
const VALID_TERMINAL_TYPES = ['Primary', 'Sub'];

/**
 * Resolve a payment method against the Admin Panel `payment_methods` table.
 *
 * POS and Smart Ordering always source payment options exclusively from
 * `payment_methods`. When `strict` is true (completed orders and customer
 * Smart Ordering checkouts), only enabled methods allowed for that channel
 * are accepted. When `strict` is false (uncompleted Pending / KitchenIn
 * placeholders created before final tender selection), an unresolved placeholder
 * passes through cleanly until order completion.
 */
async function resolvePaymentMethod(rawMethod, { channel = 'POS', strict = true, runner = db, businessId = null, locationId = null } = {}) {
  const raw = rawMethod !== undefined && rawMethod !== null ? String(rawMethod).trim() : '';
  const chanNorm = String(channel || '').trim().toLowerCase();

  const runMethodQuery = async () => {
    const hasLoc = locationId && Number.isFinite(Number(locationId)) && Number(locationId) > 0;
    const locNum = hasLoc ? Number(locationId) : null;
    const defPmJoin = !hasLoc
      ? buildDefaultOverrideJoinSql('payment_method_locations', 'payment_method_id', 'pm', 'pml_ov', {})
      : null;
    const pmJoinSql = hasLoc
      ? ' LEFT JOIN payment_method_locations pml_ov ON pml_ov.payment_method_id = pm.id AND pml_ov.location_id = ?'
      : ` ${defPmJoin.joinSql}`;
    let sql = `SELECT pm.id, pm.name, pm.code, COALESCE(pml_ov.available_in, 'Both') AS available_in
           FROM payment_methods pm
           ${pmJoinSql}
          WHERE COALESCE(pml_ov.is_enabled, 1) = 1`;
    /** @type {any[]} */
    const params = hasLoc ? [locNum] : [...defPmJoin.params];
    if (businessId) {
      sql += ' AND (pm.business_id = ? OR pm.business_id IS NULL)';
      params.push(String(businessId).trim());
    }
    if (hasLoc) {
      sql += ` AND (EXISTS (SELECT 1 FROM payment_method_locations pml WHERE pml.payment_method_id = pm.id AND pml.location_id = ?) OR NOT EXISTS (SELECT 1 FROM payment_method_locations pml_any WHERE pml_any.payment_method_id = pm.id))`;
      params.push(locNum);
    }
    const availCol = "COALESCE(pml_ov.available_in, 'Both')";
    if (chanNorm === 'pos') {
      sql += ` AND ${availCol} IN ('POS', 'Both')`;
    } else if (chanNorm === 'smart ordering' || chanNorm === 'smart_ordering' || chanNorm === 'smartordering') {
      sql += ` AND ${availCol} IN ('Smart Ordering', 'Both')`;
    }
    sql += ' ORDER BY COALESCE(pml_ov.display_order, 0) ASC, pm.id ASC';

    const [resultRows] = await runner.execute(sql, params);
    return resultRows;
  };

  let rows = await runMethodQuery();
  if (rows.length === 0 && businessId) {
    const cleanBiz = String(businessId).trim();
    const [anyBizMethods] = await runner.execute(
      'SELECT 1 FROM payment_methods WHERE business_id = ? LIMIT 1',
      [cleanBiz]
    );
    if (anyBizMethods.length === 0) {
      const { ensureDefaultPaymentMethodsForLocation } = require('../config/ensureSchema');
      await ensureDefaultPaymentMethodsForLocation(cleanBiz, locationId, runner);
      rows = await runMethodQuery();
    }
  }

  if (!raw) {
    if (strict) {
      return {
        ok: false,
        message: rows.length === 0
          ? `No enabled payment methods configured for ${channel}. Please enable one in Admin Panel.`
          : `Payment method is required for ${channel}.`,
      };
    }
    return { ok: true, name: 'Cash', code: 'cash' };
  }

  const target = raw.toLowerCase();
  if (target === 'credits' || target === 'credit') {
    return { ok: true, name: 'Credits', code: 'credits' };
  }
  if (target === 'pay at counter' || target === 'pay_at_counter') {
    return { ok: true, name: 'Pay at Counter', code: 'cash' };
  }
  if (isPointsPaymentMethod(target)) {
    return { ok: true, name: 'Points', code: 'points' };
  }
  if (target === 'split' || target === 'split payment' || target === 'split_payment') {
    return { ok: true, name: 'Split', code: 'split' };
  }

  const match = rows.find(
    (r) =>
      String(r.name || '').trim().toLowerCase() === target ||
      String(r.code || '').trim().toLowerCase() === target ||
      (target === 'card' && (String(r.code || '').toLowerCase() === 'card' || String(r.name || '').toLowerCase().includes('card')))
  );

  if (match) {
    return {
      ok: true,
      name: String(match.name).trim(),
      code: match.code,
      method: match,
    };
  }

  if (!strict) {
    return { ok: true, name: raw.substring(0, 100), code: target };
  }

  return {
    ok: false,
    message: rows.length === 0
      ? `No enabled payment methods configured for ${channel}. Please enable one in Admin Panel.`
      : `Payment method "${raw}" is not available or enabled for ${channel}.`,
  };
}

/**
 * Resolve the terminal an order claims to come from.
 *
 * The name and type are read from the `terminals` table rather than trusted
 * from the request, so a client cannot label its order as coming from some
 * other station. A terminal belonging to another business resolves to null â€”
 * the order still saves, it just carries no terminal attribution.
 */
async function resolveTerminal(terminalId, businessId, runner = db) {
  if (!terminalId) return null;

  const [rows] = await runner.execute(
    'SELECT id, location_id, terminal_name, terminal_type, print_receipt FROM terminals WHERE id = ? AND business_id = ?',
    [parseInt(terminalId, 10), String(businessId).trim()]
  );

  return rows[0] || null;
}


/**
 * Check whether an active ('Open') Cash Register shift exists in `cash_shifts`
 * for the given business (and location when provided). Returns its shift id or null when closed.
 * Fast-path checks in-memory cache first (0ms) and warms cache from DB on cold-start.
 */
async function findOpenCashShiftId(businessId, runner = db, locationId = null) {
  const bizId = businessId ? String(businessId).trim() : '';
  if (!bizId) return null;
  const locIdNum = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
    ? Number(locationId)
    : null;

  // 1. Fast-path: Check in-memory cache first (0ms, 0 SQL queries)
  const cachedShiftId = getActiveShiftFromCache(bizId, locIdNum);
  if (cachedShiftId && cachedShiftId > 0) {
    return cachedShiftId;
  }

  // 2. Cold-start fallback: query DB and warm in-memory cache
  const locSql = locIdNum ? ' AND (location_id = ? OR location_id IS NULL OR location_id = 0)' : '';
  const queryParams = locIdNum ? [bizId, locIdNum, locIdNum] : [bizId];
  const orderSql = locIdNum
    ? 'ORDER BY CASE WHEN location_id = ? THEN 0 ELSE 1 END, id DESC LIMIT 1'
    : 'ORDER BY id DESC LIMIT 1';
  const [openShifts] = await runner.execute(
    `SELECT id FROM cash_shifts WHERE business_id = ?${locSql} AND status = 'Open' ${orderSql}`,
    queryParams
  );
  const shiftId = openShifts.length > 0 ? openShifts[0].id : null;
  if (shiftId) {
    setActiveShiftInCache(bizId, shiftId, locIdNum);
  }
  return shiftId;
}

/**
 * Safely parse a split_payments value (from DB or request) into an array of lines.
 */
function parseSplitPayments(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

/**
 * Validate payment method and split payment breakdown for an order.
 * If status is Completed and Credits is used (either as single payment or a split portion),
 * validates available credits and deducts from customers table inside the given transaction.
 *
 * @param {object} runner - Database connection (transaction)
 * @param {object} [opts={}]
 * @param {string|null} [opts.businessId=null] - Business ID
 * @param {number|null} [opts.locationId=null] - Location ID
 * @param {string} [opts.paymentMethod='Cash'] - Declared payment method (e.g. 'Cash', 'Split', etc.)
 * @param {Array|string|null} [opts.rawSplitPayments=null] - Array or JSON string of split payment items
 * @param {number} [opts.payableAmount=0] - Total payable amount for the order
 * @param {number|null} [opts.customerId=null] - Resolved customer ID
 * @param {string} [opts.status='Pending'] - Order status (e.g. 'Completed', 'KitchenIn', 'Pending', 'Cancelled')
 * @param {boolean} [opts.shouldSettleBalances] - Whether to settle balances immediately
 * @param {number} [opts.rawPointsUsed] - Explicit loyalty points requested
 * @param {string} [opts.channel='POS'] - Payment channel
 * @returns {Promise<{ ok: boolean, statusCode?: number, message?: string, paymentMethod?: string, splitLines?: Array, splitJson?: string|null, customerCredits?: number|null, customerPoints?: number|null, pointsRedeemed?: number, pointsConfig?: object|null }>}
 */
async function validateOrderPayments(runner, {
  businessId = null,
  locationId = null,
  paymentMethod = 'Cash',
  rawSplitPayments = null,
  payableAmount = 0,
  customerId = null,
  status = 'Pending',
  shouldSettleBalances = undefined,
  rawPointsUsed = undefined,
  channel = 'POS',
} = {}) {
  const isCompleted = status === 'Completed';
  const settleNow = shouldSettleBalances !== undefined ? Boolean(shouldSettleBalances) : isCompleted;
  let parsedSplit = null;

  if (rawSplitPayments !== undefined && rawSplitPayments !== null) {
    if (Array.isArray(rawSplitPayments)) {
      parsedSplit = rawSplitPayments;
    } else if (typeof rawSplitPayments === 'string' && rawSplitPayments.trim() !== '') {
      try {
        parsedSplit = JSON.parse(rawSplitPayments);
      } catch (_) {
        return {
          ok: false,
          statusCode: 400,
          message: 'Invalid split_payments JSON format.',
        };
      }
    }
  }

  const methodStr = String(paymentMethod || '').trim();
  const isSplitDeclared =
    methodStr.toLowerCase() === 'split' ||
    methodStr.toLowerCase() === 'split payment' ||
    methodStr.toLowerCase() === 'split_payment' ||
    (Array.isArray(parsedSplit) && parsedSplit.length > 0);

  if (isSplitDeclared) {
    if (!Array.isArray(parsedSplit) || parsedSplit.length === 0) {
      if (isCompleted) {
        return {
          ok: false,
          statusCode: 400,
          message: 'split_payments array is required when payment method is Split.',
        };
      }
      return {
        ok: true,
        paymentMethod: 'Split',
        splitLines: [],
        splitJson: null,
        customerCredits: null,
        customerPoints: null,
        pointsRedeemed: 0,
        pointsConfig: null,
      };
    }

    const needsPointsConfig = parsedSplit.some((l) =>
      isPointsPaymentMethod(l?.payment_method || l?.paymentMethod || l?.method)
    );
    const pointsCfg = needsPointsConfig
      ? await getBusinessPointsConfig(runner, businessId, locationId)
      : null;

    const normalizedLines = [];
    let splitSum = 0;
    let totalCreditRequired = 0;
    let totalPointsRequired = 0;

    for (let i = 0; i < parsedSplit.length; i++) {
      const line = parsedSplit[i];
      if (!line || typeof line !== 'object') {
        return {
          ok: false,
          statusCode: 400,
          message: `Invalid split payment line item at index ${i}.`,
        };
      }

      const lineMethodRaw = line.payment_method || line.paymentMethod || line.method;
      if (!lineMethodRaw || typeof lineMethodRaw !== 'string' || !lineMethodRaw.trim()) {
        return {
          ok: false,
          statusCode: 400,
          message: `Each split payment item must specify a payment_method (index ${i}).`,
        };
      }

      const lineAmt = parseFloat(line.amount);
      if (!Number.isFinite(lineAmt) || lineAmt <= 0) {
        return {
          ok: false,
          statusCode: 400,
          message: `Split payment amount for "${lineMethodRaw}" must be greater than 0.`,
        };
      }

      const resolvedLine = await resolvePaymentMethod(lineMethodRaw, {
        channel,
        strict: isCompleted,
        runner,
        businessId,
        locationId,
      });

      if (!resolvedLine.ok) {
        return {
          ok: false,
          statusCode: 400,
          message: resolvedLine.message,
        };
      }

      if (resolvedLine.name === 'Split') {
        return {
          ok: false,
          statusCode: 400,
          message: 'Split payment item cannot have payment method Split.',
        };
      }

      const roundedAmt = round2(lineAmt);
      splitSum = round2(splitSum + roundedAmt);

      if (resolvedLine.name === 'Credits') {
        totalCreditRequired = round2(totalCreditRequired + roundedAmt);
      }

      let linePointsUsed = null;
      if (resolvedLine.name === 'Points') {
        const rawLinePts = line.points_used ?? line.points ?? line.pointsUsed;
        if (rawLinePts !== undefined && rawLinePts !== null && String(rawLinePts).trim() !== '') {
          const parsedPts = Number(rawLinePts);
          if (!Number.isFinite(parsedPts) || !Number.isInteger(parsedPts) || parsedPts <= 0) {
            return {
              ok: false,
              statusCode: 400,
              message: 'Redeemed points must be a positive whole number.',
            };
          }
          const expectedCurrency = computePointsValueInCurrency(
            parsedPts,
            pointsCfg.points_redeem_amount
          );
          if (Math.abs(expectedCurrency - roundedAmt) > 0.02) {
            return {
              ok: false,
              statusCode: 400,
              message: `Points amount mismatch: ${parsedPts} points = ₹${expectedCurrency.toFixed(2)} (received ₹${roundedAmt.toFixed(2)}).`,
            };
          }
          linePointsUsed = parsedPts;
        } else {
          linePointsUsed = computePointsRequiredForCurrency(
            roundedAmt,
            pointsCfg.points_redeem_amount
          );
        }
        totalPointsRequired += linePointsUsed;
      }

      const existingRef = (line.reference_number || line.referenceNumber || line.ref)
        ? String(line.reference_number || line.referenceNumber || line.ref).trim().substring(0, 100)
        : null;

      const normalizedLine = {
        payment_method: resolvedLine.name,
        amount: roundedAmt,
        reference_number:
          resolvedLine.name === 'Points' && !existingRef && linePointsUsed > 0
            ? formatPointsReference(linePointsUsed)
            : existingRef,
      };
      if (linePointsUsed !== null) {
        normalizedLine.points_used = linePointsUsed;
      }
      normalizedLines.push(normalizedLine);
    }

    const expectedPayable = round2(payableAmount);
    if (isCompleted && Math.abs(splitSum - expectedPayable) > 0.01) {
      return {
        ok: false,
        statusCode: 400,
        message: `Split payment total (${splitSum.toFixed(2)}) must equal order payable amount (${expectedPayable.toFixed(2)}).`,
      };
    }

    let customerCredits = null;
    let customerPoints = null;

    if (settleNow && (totalCreditRequired > 0 || totalPointsRequired > 0)) {
      if (!customerId) {
        return {
          ok: false,
          statusCode: 400,
          message:
            totalPointsRequired > 0 && totalCreditRequired === 0
              ? 'A customer must be assigned to the order to pay using Points.'
              : totalCreditRequired > 0 && totalPointsRequired === 0
                ? 'A customer must be assigned to the order to pay using Credits.'
                : 'A customer must be assigned to the order to pay using Credits or Points.',
        };
      }
      const [custRows] = await runner.execute(
        'SELECT id, credits, points FROM customers WHERE id = ? FOR UPDATE',
        [customerId]
      );
      if (custRows.length === 0) {
        return {
          ok: false,
          statusCode: 400,
          message: 'Assigned customer not found.',
        };
      }
      const availableCredits = round2(parseFloat(custRows[0].credits || 0));
      const availablePoints = Math.max(0, parseInt(custRows[0].points || 0, 10));

      if (totalCreditRequired > 0 && availableCredits < totalCreditRequired) {
        return {
          ok: false,
          statusCode: 400,
          message: `Insufficient customer credits (Available: ${availableCredits}, Required: ${totalCreditRequired}).`,
        };
      }
      if (totalPointsRequired > 0 && availablePoints < totalPointsRequired) {
        return {
          ok: false,
          statusCode: 400,
          message: `Insufficient customer points (Available: ${availablePoints}, Required: ${totalPointsRequired}).`,
        };
      }

      const nextCredits = totalCreditRequired > 0
        ? round2(availableCredits - totalCreditRequired)
        : availableCredits;
      const nextPoints = totalPointsRequired > 0
        ? Math.max(0, availablePoints - totalPointsRequired)
        : availablePoints;

      await runner.execute(
        'UPDATE customers SET credits = ?, points = ? WHERE id = ?',
        [nextCredits, nextPoints, customerId]
      );

      customerCredits = totalCreditRequired > 0 ? nextCredits : null;
      customerPoints = nextPoints;
    }

    return {
      ok: true,
      paymentMethod: normalizedLines.length > 1 ? 'Split' : normalizedLines[0].payment_method,
      splitLines: normalizedLines,
      splitJson: JSON.stringify(normalizedLines),
      customerCredits,
      customerPoints,
      pointsRedeemed: settleNow ? totalPointsRequired : 0,
      pointsConfig: pointsCfg,
    };
  }

  // Single payment method
  const resolvedPayment = await resolvePaymentMethod(paymentMethod, {
    channel,
    strict: isCompleted,
    runner,
    businessId,
    locationId,
  });

  if (!resolvedPayment.ok) {
    return {
      ok: false,
      statusCode: 400,
      message: resolvedPayment.message,
    };
  }

  const finalMethod = resolvedPayment.name;
  let customerCredits = null;
  let customerPoints = null;
  let pointsRedeemed = 0;
  let pointsCfg = null;

  if (settleNow && finalMethod === 'Credits') {
    if (!customerId) {
      return {
        ok: false,
        statusCode: 400,
        message: 'A customer must be assigned to the order to pay using Credits.',
      };
    }
    const [custRows] = await runner.execute(
      'SELECT id, credits, points FROM customers WHERE id = ? FOR UPDATE',
      [customerId]
    );
    if (custRows.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        message: 'Assigned customer not found.',
      };
    }
    const availableCredits = round2(parseFloat(custRows[0].credits || 0));
    const availablePoints = Math.max(0, parseInt(custRows[0].points || 0, 10));
    const requiredCredits = round2(payableAmount);
    if (availableCredits < requiredCredits) {
      return {
        ok: false,
        statusCode: 400,
        message: `Insufficient customer credits (Available: ${availableCredits}, Required: ${requiredCredits}).`,
      };
    }
    customerCredits = round2(availableCredits - requiredCredits);
    customerPoints = availablePoints;
    await runner.execute(
      'UPDATE customers SET credits = ? WHERE id = ?',
      [customerCredits, customerId]
    );
  } else if (settleNow && finalMethod === 'Points') {
    if (!customerId) {
      return {
        ok: false,
        statusCode: 400,
        message: 'A customer must be assigned to the order to pay using Points.',
      };
    }
    pointsCfg = await getBusinessPointsConfig(runner, businessId, locationId);
    const [custRows] = await runner.execute(
      'SELECT id, credits, points FROM customers WHERE id = ? FOR UPDATE',
      [customerId]
    );
    if (custRows.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        message: 'Assigned customer not found.',
      };
    }

    const availablePoints = Math.max(0, parseInt(custRows[0].points || 0, 10));
    const roundedPayable = round2(payableAmount);
    let requiredPoints = 0;

    if (rawPointsUsed !== undefined && rawPointsUsed !== null && String(rawPointsUsed).trim() !== '') {
      const parsedPts = Number(rawPointsUsed);
      if (!Number.isFinite(parsedPts) || !Number.isInteger(parsedPts) || parsedPts <= 0) {
        return {
          ok: false,
          statusCode: 400,
          message: 'Redeemed points must be a positive whole number.',
        };
      }
      const expectedCurrency = computePointsValueInCurrency(
        parsedPts,
        pointsCfg.points_redeem_amount
      );
      if (Math.abs(expectedCurrency - roundedPayable) > 0.02) {
        return {
          ok: false,
          statusCode: 400,
          message: `Points amount mismatch: ${parsedPts} points = ₹${expectedCurrency.toFixed(2)} (payable ₹${roundedPayable.toFixed(2)}).`,
        };
      }
      requiredPoints = parsedPts;
    } else {
      requiredPoints = computePointsRequiredForCurrency(
        roundedPayable,
        pointsCfg.points_redeem_amount
      );
    }

    if (requiredPoints <= 0) {
      return {
        ok: false,
        statusCode: 400,
        message: 'Order amount must be greater than 0 to redeem Points.',
      };
    }

    if (availablePoints < requiredPoints) {
      return {
        ok: false,
        statusCode: 400,
        message: `Insufficient customer points (Available: ${availablePoints}, Required: ${requiredPoints}).`,
      };
    }

    customerPoints = availablePoints - requiredPoints;
    pointsRedeemed = requiredPoints;
    await runner.execute(
      'UPDATE customers SET points = ? WHERE id = ?',
      [customerPoints, customerId]
    );
  }

  return {
    ok: true,
    paymentMethod: finalMethod,
    splitLines: [],
    splitJson: null,
    customerCredits,
    customerPoints,
    pointsRedeemed,
    pointsConfig: pointsCfg,
  };
}

/**
 * Record itemized payment records in `order_payments` table for an order.
 * Called when an order is Completed. Idempotently cleans up prior records first.
 */
async function recordOrderPayments(runner, {
  orderId,
  orderNumber,
  businessId = '',
  locationId = null,
  cashShiftId = null,
  terminalId = null,
  paymentMethod = 'Cash',
  splitLines = [],
  payableAmount = 0,
  pointsRedeemed = 0,
}) {
  if (!orderId) return;

  // 1. Idempotently remove any prior payment records for this order
  await runner.execute('DELETE FROM order_payments WHERE order_id = ?', [orderId]);

  const bizId = String(businessId || '').trim();
  const locIdVal = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
    ? Number(locationId)
    : null;
  const shiftId = cashShiftId ? parseInt(cashShiftId, 10) : null;
  const termId = terminalId ? parseInt(terminalId, 10) : null;

  // 2. If split payment lines exist, insert each line
  if (Array.isArray(splitLines) && splitLines.length > 0) {
    for (const line of splitLines) {
      const refNum = line.reference_number
        || (isPointsPaymentMethod(line.payment_method) && line.points_used > 0
          ? formatPointsReference(line.points_used)
          : null);
      await runner.execute(
        `INSERT INTO order_payments
          (order_id, order_number, business_id, location_id, cash_shift_id, terminal_id, payment_method, amount, reference_number)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          orderNumber,
          bizId,
          locIdVal,
          shiftId,
          termId,
          line.payment_method,
          round2(line.amount),
          refNum,
        ]
      );
    }
  } else {
    // 3. Single payment line
    const singleRef =
      isPointsPaymentMethod(paymentMethod) && pointsRedeemed > 0
        ? formatPointsReference(pointsRedeemed)
        : null;
    await runner.execute(
      `INSERT INTO order_payments
        (order_id, order_number, business_id, location_id, cash_shift_id, terminal_id, payment_method, amount, reference_number)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        orderId,
        orderNumber,
        bizId,
        locIdVal,
        shiftId,
        termId,
        paymentMethod,
        round2(payableAmount),
        singleRef,
      ]
    );
  }
}

/**
 * Award customer loyalty points when an order transitions cleanly to Completed.
 * Never awards if Points were used (full or split) or minimum order amount is unmet.
 */
async function applyOrderPointsOnCompletion(conn, {
  businessId,
  locationId = null,
  customerId,
  orderStatus,
  isCompletingNow,
  qualifyingAmount,
  paymentMethod,
  splitLines,
  prelockedCustomerPoints = null,
  pointsConfig = null,
}) {
  if (!customerId || Number(customerId) <= 0) {
    return { pointsEarned: 0, customerPoints: 0 };
  }

  if (!isCompletingNow || String(orderStatus || '').trim() !== 'Completed') {
    let pts = prelockedCustomerPoints;
    if (pts === null || pts === undefined) {
      const [rows] = await conn.execute('SELECT points FROM customers WHERE id = ? LIMIT 1', [customerId]);
      pts = rows.length > 0 ? Math.max(0, parseInt(rows[0].points || 0, 10)) : 0;
    }
    return { pointsEarned: 0, customerPoints: pts };
  }

  const cfg = pointsConfig || await getBusinessPointsConfig(conn, businessId, locationId);
  const pointsEarned = calculateEarnedPoints({
    orderStatus,
    customerId,
    qualifyingAmount,
    paymentMethod,
    splitPayments: splitLines,
    config: cfg,
  });

  if (pointsEarned > 0) {
    const [rows] = await conn.execute(
      'SELECT points FROM customers WHERE id = ? FOR UPDATE',
      [customerId]
    );
    const currentPts = rows.length > 0 ? Math.max(0, parseInt(rows[0].points || 0, 10)) : 0;
    const nextPts = currentPts + pointsEarned;
    await conn.execute('UPDATE customers SET points = ? WHERE id = ?', [nextPts, customerId]);
    return { pointsEarned, customerPoints: nextPts };
  }

  let pts = prelockedCustomerPoints;
  if (pts === null || pts === undefined) {
    const [rows] = await conn.execute('SELECT points FROM customers WHERE id = ? LIMIT 1', [customerId]);
    pts = rows.length > 0 ? Math.max(0, parseInt(rows[0].points || 0, 10)) : 0;
  }
  return { pointsEarned: 0, customerPoints: pts };
}

/**
 * Attach computed `points_earned` and `points_redeemed` fields to order rows
 * returned by listing/detail endpoints using recorded `order_payments` and settings.
 */
async function attachOrderPointsDetails(orders, runner = db, pointsConfigOverride = null) {
  if (!Array.isArray(orders) || orders.length === 0) return;

  const missingPaymentOrderIds = [];
  const bizIds = new Set();

  for (const ord of orders) {
    if (!ord || !ord.id) continue;
    if (ord.business_id) bizIds.add(String(ord.business_id).trim());
    if (!Array.isArray(ord.order_payments)) {
      missingPaymentOrderIds.push(ord.id);
    }
  }

  const paymentsByOrderId = new Map();
  if (missingPaymentOrderIds.length > 0) {
    const placeholders = missingPaymentOrderIds.map(() => '?').join(', ');
    const [pmRows] = await runner.execute(
      `SELECT order_id, payment_method, amount, reference_number
         FROM order_payments
        WHERE order_id IN (${placeholders})
        ORDER BY id ASC`,
      missingPaymentOrderIds
    );
    for (const row of pmRows) {
      if (!paymentsByOrderId.has(row.order_id)) {
        paymentsByOrderId.set(row.order_id, []);
      }
      paymentsByOrderId.get(row.order_id).push(row);
    }
  }

  const cfgByBiz = new Map();
  if (!pointsConfigOverride) {
    for (const bId of bizIds) {
      cfgByBiz.set(bId, await getBusinessPointsConfig(runner, bId));
    }
  }

  for (const ord of orders) {
    if (!ord) continue;
    const isCompleted = String(ord.order_status || '').trim() === 'Completed';
    const bId = String(ord.business_id || '').trim();
    const cfg = pointsConfigOverride || cfgByBiz.get(bId) || null;
    const effectiveCfg = cfg || await getBusinessPointsConfig(runner, bId);

    const opRows = Array.isArray(ord.order_payments)
      ? ord.order_payments
      : (paymentsByOrderId.get(ord.id) || []);

    let pointsRedeemed = 0;
    if (isCompleted) {
      if (opRows.length > 0) {
        for (const op of opRows) {
          if (!isPointsPaymentMethod(op.payment_method)) continue;
          const refPts = parsePointsUsedFromReference(op.reference_number);
          pointsRedeemed += refPts != null
            ? refPts
            : computePointsRequiredForCurrency(op.amount, effectiveCfg.points_redeem_amount);
        }
      } else if (Array.isArray(ord.split_payments) && ord.split_payments.length > 0) {
        for (const sp of ord.split_payments) {
          const spMethod = sp.payment_method ?? sp.method ?? sp.paymentMethod;
          if (!isPointsPaymentMethod(spMethod)) continue;
          const rawPts = sp.points_used ?? sp.points ?? parsePointsUsedFromReference(sp.reference_number);
          pointsRedeemed += rawPts != null
            ? Math.max(0, parseInt(rawPts, 10) || 0)
            : computePointsRequiredForCurrency(sp.amount, effectiveCfg.points_redeem_amount);
        }
      } else if (isPointsPaymentMethod(ord.payment_method)) {
        const payAmt = ord.payable_amount ?? ord.grand_total ?? 0;
        pointsRedeemed = computePointsRequiredForCurrency(
          payAmt,
          effectiveCfg.points_redeem_amount
        );
      }
    }

    const qualifyingAmount =
      ord.payable_amount != null && Number(ord.payable_amount) > 0
        ? ord.payable_amount
        : ord.grand_total;

    const paymentLinesForCheck =
      opRows.length > 0
        ? opRows
        : ord.split_payments;

    const pointsEarned = calculateEarnedPoints({
      orderStatus: ord.order_status,
      customerId: ord.customer_id,
      qualifyingAmount,
      paymentMethod: ord.payment_method,
      splitPayments: paymentLinesForCheck,
      config: effectiveCfg,
    });

    ord.points_redeemed = pointsRedeemed;
    ord.points_earned = pointsEarned;
  }
}

/**
 * Standard HTTP 400 error payload returned when any POS order action is
 * attempted while the Cash Register shift is Closed.
 */
function buildRegisterClosedError(terminalType) {
  const isSub = terminalType === 'Sub';
  return {
    success: false,
    register_closed: true,
    terminal_type: terminalType || 'Primary',
    message: isSub
      ? 'Cash Register is not opened for today. Please open the Cash Register from the Primary Terminal before placing or completing orders.'
      : 'Cash Register shift is closed. Please open the Cash Register before placing or completing orders.',
  };
}

function buildCouponFailurePayload(validation) {
  const payload = {
    success: false,
    error_code: validation.error_code || 'COUPON_INVALID',
    title: validation.title || 'Unable to Apply Coupon',
    message: validation.message || 'Coupon validation failed.',
  };
  if (validation.remaining_eligible_amount !== undefined) {
    payload.remaining_eligible_amount = validation.remaining_eligible_amount;
    payload.existing_discount_amount = validation.existing_discount_amount;
    payload.coupon_discount_amount = validation.coupon_discount_amount;
  }
  return payload;
}

function formatSnapshotRow(row, orderDeductionMode = null) {
  if (!row) return null;
  const qty = Math.max(1, parseInt(row.quantity ?? 1, 10) || 1);
  const actualDisc = round2(row.actual_discount_amount);
  const unitDisc = row.unit_discount_amount != null && Number(row.unit_discount_amount) > 0
    ? round2(row.unit_discount_amount)
    : round2(actualDisc / qty);
  const explicitMode =
    orderDeductionMode === 'before_gst' || orderDeductionMode === 'after_gst'
      ? orderDeductionMode
      : null;
  const deductionMode = explicitMode || getDeductionMode(row.coupon_type);
  return {
    id: row.id,
    sale_id: row.sale_id,
    coupon_id: row.coupon_id,
    business_id: String(row.business_id || ''),
    coupon_name: row.coupon_name,
    coupon_code: row.coupon_code,
    coupon_type: row.coupon_type,
    discount_type: row.discount_type,
    coupon_value: round2(row.coupon_value),
    quantity: qty,
    unit_discount_amount: unitDisc,
    actual_discount_amount: actualDisc,
    deduction_mode: deductionMode,
    applied_at: row.applied_at,
    is_staged: false,
  };
}

function buildStagedCouponDetails(order, couponRow, entryOverride = null) {
  if (!order) return null;
  const c = couponRow ? formatCouponRow(couponRow) : null;
  const entry = entryOverride || {};
  const qty = Math.max(1, parseInt(entry.quantity ?? 1, 10) || 1);
  const actualDisc = round2(entry.actual_discount_amount ?? order.coupon_discount_amount);
  const unitDisc = entry.unit_discount_amount != null && Number(entry.unit_discount_amount) > 0
    ? round2(entry.unit_discount_amount)
    : round2(actualDisc / qty);

  if (!c) {
    const cid = entry.coupon_id ?? order.applied_coupon_id ?? null;
    const ccode = entry.coupon_code ?? order.applied_coupon_code ?? '';
    if (!cid && !ccode && !entry.coupon_name) return null;
    const cType = entry.coupon_type || (order.coupon_deduction_mode === 'after_gst' ? 'Voucher' : 'Discount');
    return {
      sale_id: order.id,
      coupon_id: cid,
      business_id: String(entry.business_id || order.business_id || ''),
      coupon_name: entry.coupon_name || ccode || 'Applied Coupon',
      coupon_code: ccode,
      coupon_type: cType,
      discount_type: entry.discount_type || 'fixed',
      coupon_value: round2(entry.coupon_value ?? unitDisc),
      quantity: qty,
      unit_discount_amount: unitDisc,
      actual_discount_amount: actualDisc,
      deduction_mode: entry.deduction_mode || getDeductionMode(cType),
      applied_at: null,
      is_staged: true,
    };
  }
  return {
    sale_id: order.id,
    coupon_id: c.id,
    business_id: c.business_id,
    coupon_name: c.coupon_name,
    coupon_code: c.coupon_code,
    coupon_type: c.coupon_type,
    discount_type: c.discount_type,
    coupon_value: c.discount_value,
    quantity: qty,
    unit_discount_amount: unitDisc,
    actual_discount_amount: actualDisc,
    deduction_mode: entry.deduction_mode || c.deduction_mode,
    applied_at: null,
    is_staged: true,
    coupon: c,
  };
}

function buildStagedCouponListFromValidated(order, appliedEntries = []) {
  if (!Array.isArray(appliedEntries) || appliedEntries.length === 0) return [];
  return appliedEntries.map((entry) =>
    buildStagedCouponDetails(order, entry.coupon || entry, entry)
  ).filter(Boolean);
}

/**
 * Batch-load immutable `sales_coupon_details` for completed orders, or staged
 * coupon metadata for open Pending / KitchenIn orders.
 * Sets `ord.coupon_details_list`, `ord.applied_coupons`, and backward-compatible `ord.coupon_details`.
 */
async function attachCouponDetails(orders, runner = db) {
  if (!Array.isArray(orders) || orders.length === 0) return;

  const ids = orders.map((o) => parseInt(o.id, 10)).filter(Boolean);
  if (ids.length === 0) return;

  const [snapshotRows] = await runner.query(
    `SELECT * FROM sales_coupon_details WHERE sale_id IN (?) ORDER BY id ASC`,
    [ids]
  );

  const bySaleId = new Map();
  for (const row of snapshotRows) {
    const sid = parseInt(row.sale_id, 10);
    if (!bySaleId.has(sid)) bySaleId.set(sid, []);
    bySaleId.get(sid).push(row);
  }

  const missingCouponIds = [];
  for (const ord of orders) {
    const oId = parseInt(ord.id, 10);
    if (ord.applied_coupons_json !== undefined && ord.applied_coupons_json !== null) {
      ord.applied_coupons_json = parseJsonField(ord.applied_coupons_json, null);
    }
    if (!bySaleId.has(oId)) {
      if (Array.isArray(ord.applied_coupons_json)) {
        for (const entry of ord.applied_coupons_json) {
          if (entry && entry.coupon_id) {
            missingCouponIds.push(parseInt(entry.coupon_id, 10));
          }
        }
      }
      if (ord.applied_coupon_id) {
        missingCouponIds.push(parseInt(ord.applied_coupon_id, 10));
      }
    }
  }

  const couponsById = new Map();
  if (missingCouponIds.length > 0) {
    const uniqueIds = [...new Set(missingCouponIds.filter(Boolean))];
    if (uniqueIds.length > 0) {
      const couponOvJoin = buildDefaultOverrideJoinSql('coupon_locations', 'coupon_id', 'c', 'cpl_ov', {});
      const [cRows] = await runner.query(
        `SELECT ${buildEffectiveCouponSelectSql('c', 'cpl_ov')}
           FROM coupons c
           ${couponOvJoin.joinSql}
          WHERE c.id IN (?)`,
        [...couponOvJoin.params, uniqueIds]
      );
      for (const cRow of cRows) {
        couponsById.set(parseInt(cRow.id, 10), cRow);
      }
    }
  }

  for (const ord of orders) {
    const oId = parseInt(ord.id, 10);
    const snaps = bySaleId.get(oId);
    if (snaps && snaps.length > 0) {
      const singleMode = snaps.length === 1 ? (ord.coupon_deduction_mode || null) : null;
      const list = snaps.map((s) => formatSnapshotRow(s, singleMode));
      ord.coupon_details_list = list;
      ord.applied_coupons = list;
      ord.coupon_details = list[0] || null;
    } else if (Array.isArray(ord.applied_coupons_json) && ord.applied_coupons_json.length > 0) {
      const list = ord.applied_coupons_json
        .map((entry) => {
          const cid = entry && entry.coupon_id ? parseInt(entry.coupon_id, 10) : null;
          const cRow = cid ? couponsById.get(cid) : null;
          return buildStagedCouponDetails(ord, cRow, entry);
        })
        .filter(Boolean);
      ord.coupon_details_list = list;
      ord.applied_coupons = list;
      ord.coupon_details = list[0] || null;
    } else if (ord.applied_coupon_id || ord.applied_coupon_code) {
      const cRow = ord.applied_coupon_id ? couponsById.get(parseInt(ord.applied_coupon_id, 10)) : null;
      const single = buildStagedCouponDetails(ord, cRow);
      ord.coupon_details_list = single ? [single] : [];
      ord.applied_coupons = ord.coupon_details_list;
      ord.coupon_details = single;
    } else {
      ord.coupon_details_list = [];
      ord.applied_coupons = [];
      ord.coupon_details = null;
    }
  }
}

/**
 * Shared location-isolated stock delta helper for checkout, cancellation, and refund flows.
 * Mutates `product_locations` ONLY when a per-location mapping exists so other branches' stock stays isolated.
 */
async function applyOrderLocationStockDelta(
  conn,
  {
    productId,
    variationId = null,
    locationId = null,
    businessId,
    delta,
    orderId = null,
    terminalId = null,
    userId = null,
    changeType = 'Sale',
    notes = '',
    mode = 'deduct',
  }
) {
  if (!productId || !delta) return null;
  if (mode === 'restore' || delta < 0) {
    const qty = Math.abs(parseInt(delta, 10) || 0);
    if (qty <= 0) return null;
    const restored = await stockService.restoreOrderStock(conn, {
      businessId,
      locationId,
      items: [{ product_id: productId, variation_id: variationId, quantity: qty }],
      orderId,
      terminalId,
      userId,
      changeType: changeType || 'Restock',
      notes,
      enforceOrderItemCap: false,
    });
    return restored[0] || null;
  }
  const res = await stockService.applyTransactionalStockDelta(conn, {
    businessId,
    locationId,
    items: [{ product_id: productId, variation_id: variationId, quantity: delta }],
    orderId,
    terminalId,
    userId,
    changeTypeSale: changeType || 'Sale',
    notesPrefix: notes || 'Sold',
    throwOnInsufficient: false,
  });
  return res.updatedStocks[0] || null;
}

/**
 * Atomically increment `coupons.redeemed_quantity` by each entry's quantity and
 * write immutable `sales_coupon_details` snapshot rows inside caller's transaction.
 */
async function redeemAndSnapshotCoupons(conn, { orderId, businessId, locationId = null, appliedEntries = [] }) {
  const [existingSnap] = await conn.execute(
    'SELECT * FROM sales_coupon_details WHERE sale_id = ? ORDER BY id ASC',
    [orderId]
  );
  if (existingSnap.length > 0) {
    const snapshots = existingSnap.map((r) => formatSnapshotRow(r));
    return {
      ok: true,
      snapshots,
      snapshot: snapshots[0] || null,
    };
  }

  const targetBiz = String(businessId || '').trim();
  const locIdVal = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
    ? Number(locationId)
    : null;
  for (const entry of appliedEntries) {
    const coupon = entry.coupon || entry;
    const qty = Math.max(1, parseInt(entry.quantity ?? 1, 10) || 1);
    const couponId = coupon.id ?? entry.coupon_id;
    const unitDisc = round2(entry.unit_discount_amount ?? (Number(entry.actual_discount_amount || 0) / qty));
    const actualDisc = round2(entry.actual_discount_amount ?? 0);

    let redeemRes;
    if (locIdVal) {
      const [clCount] = await conn.execute(
        'SELECT COUNT(*) AS cnt FROM coupon_locations WHERE coupon_id = ?',
        [couponId]
      );
      if (Number(clCount[0]?.cnt || 0) > 0) {
        const [clUpdate] = await conn.execute(
          `UPDATE coupon_locations cl
           INNER JOIN coupons c ON c.id = cl.coupon_id
              SET cl.redeemed_quantity = COALESCE(cl.redeemed_quantity, 0) + ?
            WHERE cl.coupon_id = ? AND cl.location_id = ?
              AND (c.business_id = ? OR ? = '')
              AND (COALESCE(cl.total_quantity, 0) - COALESCE(cl.redeemed_quantity, 0)) >= ?`,
          [qty, couponId, locIdVal, targetBiz, targetBiz, qty]
        );
        redeemRes = { affectedRows: clUpdate && clUpdate.affectedRows > 0 ? 1 : 0 };
      } else {
        redeemRes = { affectedRows: 0 };
      }
    } else {
      const defLoc = targetBiz ? await getDefaultLocationForBusiness(targetBiz, conn) : null;
      let targetLocId = defLoc ? defLoc.id : null;
      if (targetLocId) {
        const [defExists] = await conn.execute(
          'SELECT 1 FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1',
          [couponId, targetLocId]
        );
        if (defExists.length === 0) targetLocId = null;
      }
      if (!targetLocId) {
        const [firstCl] = await conn.execute(
          'SELECT location_id FROM coupon_locations WHERE coupon_id = ? ORDER BY location_id ASC LIMIT 1',
          [couponId]
        );
        if (firstCl.length > 0) targetLocId = firstCl[0].location_id;
      }
      if (targetLocId) {
        const [clUpdate] = await conn.execute(
          `UPDATE coupon_locations cl
           INNER JOIN coupons c ON c.id = cl.coupon_id
              SET cl.redeemed_quantity = COALESCE(cl.redeemed_quantity, 0) + ?
            WHERE cl.coupon_id = ? AND cl.location_id = ?
              AND (c.business_id = ? OR ? = '')
              AND (COALESCE(cl.total_quantity, 0) - COALESCE(cl.redeemed_quantity, 0)) >= ?`,
          [qty, couponId, targetLocId, targetBiz, targetBiz, qty]
        );
        redeemRes = { affectedRows: clUpdate && clUpdate.affectedRows > 0 ? 1 : 0 };
      } else {
        redeemRes = { affectedRows: 0 };
      }
    }

    if (!redeemRes || redeemRes.affectedRows !== 1) {
      return {
        ok: false,
        statusCode: 409,
        error_code: qty > 1 ? 'COUPON_QUANTITY_EXCEEDED' : 'COUPON_OUT_OF_STOCK',
        title: 'Coupon Limit Reached',
        message: qty > 1
          ? `Coupon "${coupon.coupon_name}" does not have ${qty} remaining redemptions available.`
          : `Coupon "${coupon.coupon_name}" has no remaining redemptions available.`,
      };
    }

    await conn.execute(
      `INSERT INTO sales_coupon_details
         (sale_id, coupon_id, business_id, location_id, coupon_name, coupon_code, coupon_type,
          discount_type, coupon_value, quantity, unit_discount_amount, actual_discount_amount, applied_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        orderId,
        couponId,
        targetBiz,
        locIdVal,
        coupon.coupon_name,
        coupon.coupon_code,
        coupon.coupon_type,
        coupon.discount_type,
        round2(coupon.discount_value ?? entry.coupon_value),
        qty,
        unitDisc,
        actualDisc,
      ]
    );
  }

  const [createdSnaps] = await conn.execute(
    'SELECT * FROM sales_coupon_details WHERE sale_id = ? ORDER BY id ASC',
    [orderId]
  );

  const snapshots = createdSnaps.map((r) => formatSnapshotRow(r));
  return {
    ok: true,
    snapshots,
    snapshot: snapshots[0] || null,
  };
}

// POST /api/orders - Create Order (QuickSale or DineIn)
async function createOrder(req, res) {
  let conn;
  try {
    const {
      business_id = '',
      items = [],
      discount_type = 'none',
      discount_value = 0,
      tax_percentage = 0.0,
      order_status = 'Pending',
      floor_id = null,
      floor_name = null,
      table_id = null,
      table_name = null,
      pax = null,
      order_type = 'QuickSale',
      customer_id = null,
      customer_name = null,
      customer_phone = null,
      payment_method = 'Cash',
      split_payments = null,
      terminal_id = null,
      coupon_id = null,
      coupon_code = null,
      coupon_quantity = 1,
      coupons = null,
      notes = null,
      expected_order_id = null,
      expected_revision_number = null,
      merge_mode = null,
    } = req.body;
    const isAppendMode = String(merge_mode || '').trim().toLowerCase() === 'append';

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Order items cannot be empty.',
      });
    }

    // Recompute authoritative subtotal & total product count strictly from line items
    const normalizedItems = [];
    let serverSubtotal = 0;
    let serverTotalQty = 0;

    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== 'object') {
        return res.status(400).json({
          success: false,
          message: 'Invalid order item format.',
        });
      }
      const prodId = rawItem.product_id ? parseInt(rawItem.product_id, 10) : null;
      const prodName = String(rawItem.product_name || 'Product').trim();
      const parsedQty = parseInt(rawItem.quantity, 10);
      if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
        return res.status(400).json({
          success: false,
          message: `Item "${prodName}" must have quantity greater than 0.`,
        });
      }
      const parsedPrice = parseFloat(rawItem.price);
      if (
        rawItem.price !== undefined &&
        rawItem.price !== null &&
        (!Number.isFinite(parsedPrice) || parsedPrice < 0)
      ) {
        return res.status(400).json({
          success: false,
          message: `Item "${prodName}" has an invalid price.`,
        });
      }
      const price = round2(Number.isFinite(parsedPrice) ? Math.max(0, parsedPrice) : 0);
      const itemTotal = round2(price * parsedQty);
      serverSubtotal = round2(serverSubtotal + itemTotal);
      serverTotalQty += parsedQty;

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
        total: itemTotal,
        notes: rawItem.notes != null && String(rawItem.notes).trim() !== '' ? String(rawItem.notes).trim() : null,
      });
    }

    // The tenant this order belongs to: session first, then request body/headers/query,
    // and finally DB table lookup for anonymous Smart Ordering QR orders.
    const reqBiz = business_id || req.body?.businessId || req.headers['x-business-id'] || req.query?.businessId || req.query?.business_id;
    let prefetchedTableRows = null;
    let businessId = (req.user && req.user.business_id)
      ? String(req.user.business_id).trim()
      : (reqBiz ? String(reqBiz).trim() : '');

    let tableRecord = null;
    if (!businessId && table_id) {
      const [tRows] = await db.execute('SELECT id, business_id, location_id, floor_id, table_name FROM tables WHERE id = ? LIMIT 1', [table_id]);
      prefetchedTableRows = tRows;
      if (tRows.length === 0) {
        return res.status(404).json({
          success: false,
          message: `Table #${table_id} not found.`,
        });
      }
      if (tRows[0].business_id) {
        businessId = String(tRows[0].business_id).trim();
      }
    }

    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required.',
      });
    }

    // Validate business ID exists and is active on backend
    const bizValidation = await validateBusinessId(businessId);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        message: bizValidation.message,
      });
    }
    businessId = String(bizValidation.businessId || businessId).trim();

    // If table_id is specified (DineIn), verify the table belongs to this business
    if (table_id) {
      const tableRows = prefetchedTableRows || (await db.execute('SELECT id, business_id, location_id, floor_id, table_name FROM tables WHERE id = ? LIMIT 1', [table_id]))[0];
      if (tableRows.length === 0) {
        return res.status(404).json({
          success: false,
          message: `Table #${table_id} not found.`,
        });
      }
      tableRecord = tableRows[0];
      if (tableRecord.business_id && String(tableRecord.business_id).trim() !== businessId) {
        return res.status(403).json({
          success: false,
          message: `Table #${table_id} does not belong to business ${businessId}.`,
        });
      }
    }

    const rawDiscountType = typeof discount_type === 'string' ? discount_type.trim().toLowerCase() : 'none';
    const discountTypeVal = (rawDiscountType === 'fixed' || rawDiscountType === 'percentage')
      ? rawDiscountType
      : 'none';
    const discountValRaw = parseFloat(discount_value);
    const discountVal = Number.isFinite(discountValRaw) && discountValRaw > 0
      ? round2(discountValRaw)
      : 0;
    if (discountTypeVal === 'percentage' && discountVal > 100) {
      return res.status(400).json({
        success: false,
        message: 'Discount percentage cannot exceed 100%.',
      });
    }

    const normalDiscountAmt = computeNormalDiscount(serverSubtotal, discountTypeVal, discountVal);
    const rawTaxPct = parseFloat(tax_percentage);
    const taxPct = Number.isFinite(rawTaxPct) && rawTaxPct >= 0 ? round2(rawTaxPct) : 0;

    // Normalize status (accept Canceled -> Cancelled or vice versa)
    let statusVal = 'Pending';
    if (VALID_STATUSES.includes(order_status)) {
      statusVal = (order_status === 'Canceled') ? 'Cancelled' : order_status;
    }

    // Validate type â€” QuickSale or DineIn
    const typeVal = VALID_TYPES.includes(order_type) ? order_type : 'QuickSale';

    // For QuickSale, floor/table must always be NULL
    const fId = (typeVal === 'DineIn' && floor_id != null && String(floor_id).trim() !== '') ? parseInt(floor_id, 10) : (typeVal === 'DineIn' && tableRecord?.floor_id ? parseInt(tableRecord.floor_id, 10) : null);
    const fName = (typeVal === 'DineIn' && floor_name) ? String(floor_name).trim() : null;
    const tId = (typeVal === 'DineIn' && table_id != null) ? parseInt(table_id, 10) : null;
    const tName = (typeVal === 'DineIn' && table_name) ? String(table_name).trim() : (typeVal === 'DineIn' && tableRecord?.table_name ? String(tableRecord.table_name).trim() : null);
    const paxParsed = (pax != null && !isNaN(parseInt(pax, 10))) ? parseInt(pax, 10) : null;
    const paxVal = (paxParsed != null && paxParsed > 0) ? paxParsed : (typeVal === 'DineIn' ? 1 : 0);

    let floorRecord = null;
    if (typeVal === 'DineIn' && fId && !isNaN(fId) && fId > 0) {
      const [flrRows] = await db.execute(
        'SELECT id, business_id, location_id, name FROM floors WHERE id = ? AND business_id = ? LIMIT 1',
        [fId, businessId]
      );
      if (flrRows.length === 0) {
        return res.status(404).json({ success: false, message: `Floor #${fId} not found.` });
      }
      floorRecord = flrRows[0];
    }

    // Who placed this, and from where.
    const rawTermId = terminal_id ?? req.headers['x-terminal-id'];
    const terminal = await resolveTerminal(rawTermId, businessId);
    let termId = terminal?.id ?? null;
    let termName = terminal?.terminal_name ?? null;
    let termType = terminal?.terminal_type ?? null;
    const userId = req.user?.id ?? null;
    const userName = req.user?.username ?? null;

    // Resolve and validate authoritative location_id for this order
    const orderLocCheck = await resolveOrderLocation(req, businessId, db, {
      tableRow: typeVal === 'DineIn' ? tableRecord : null,
      floorRow: floorRecord,
      terminalRow: terminal,
      requireActive: true,
    });
    if (!orderLocCheck.valid) {
      return res.status(orderLocCheck.statusCode || 400).json({
        success: false,
        message: orderLocCheck.message,
      });
    }
    const orderLocationId = orderLocCheck.locationId;

    // Payment method resolution (scoped to business + location)
    const paymentChannel = req._paymentChannel || (req.body && req.body.channel === 'Smart Ordering' ? 'Smart Ordering' : 'POS');
    const isDineIn = typeVal === 'DineIn';
    const strictPayment = statusVal === 'Completed' || (paymentChannel === 'Smart Ordering' && !isDineIn);
    const hasSplitInput = (Array.isArray(split_payments) && split_payments.length > 0) ||
      (typeof split_payments === 'string' && split_payments.trim().startsWith('['));
    const rawPaymentInput = hasSplitInput
      ? 'Split'
      : (req.body.payment_method !== undefined ? req.body.payment_method : (strictPayment ? null : (payment_method || 'Cash')));
    const resolvedPayment = await resolvePaymentMethod(rawPaymentInput, {
      channel: isDineIn ? 'POS' : paymentChannel,
      strict: strictPayment,
      businessId,
      locationId: orderLocationId,
    });
    if (!resolvedPayment.ok) {
      return res.status(400).json({
        success: false,
        message: resolvedPayment.message,
      });
    }
    const paymentVal = resolvedPayment.name;

    const isSmartOrderRequest = paymentChannel === 'Smart Ordering' ||
      (req.body && (req.body.channel === 'Smart Ordering' || req.body.order_source === 'Smart Ordering'));
    const orderSource = isSmartOrderRequest ? 'Smart Ordering' : (req.body?.order_source || 'POS');
    if (orderSource === 'Smart Ordering') {
      if (!termName) termName = 'Smart Ordering';
      if (!termType) termType = 'SmartOrdering';
    }

    // Terminal-based product synchronization guard (Payment Protection):
    // Block Proceed to Payment (Dine-In KitchenIn/Completed, QuickSale Pending/Completed)
    // until this terminal has synchronized pending product updates into its local SQLite.
    const syncCheckTermId = termId ?? parseTerminalId(rawTermId);
    if (
      paymentChannel !== 'Smart Ordering' &&
      statusVal !== 'Cancelled' &&
      syncCheckTermId
    ) {
      const syncStatus = await getPendingSyncForTerminal(syncCheckTermId, businessId);
      if (syncStatus.sync_required) {
        return res.status(409).json({
          success: false,
          code: 'PRODUCT_SYNC_REQUIRED',
          sync_required: true,
          terminal_id: syncCheckTermId,
          pending_count: syncStatus.pending_count,
          pending_product_ids: syncStatus.pending_product_ids,
          pending_modifier_ids: syncStatus.pending_modifier_ids || [],
          pending_modifier_set_ids: syncStatus.pending_modifier_set_ids || [],
          message:
            'Some products have been updated in the Admin Panel. Please synchronize the latest product information before proceeding with payment.',
        });
      }
    }

    // Cash Shift linkage & validation: check active Open shift in cache/DB first
    const clientShiftId = req.body?.shift_id ? parseInt(req.body.shift_id, 10) : null;
    let cashShiftId = null;
    if (clientShiftId && clientShiftId > 0) {
      const cached = getActiveShiftFromCache(businessId, orderLocationId);
      if (cached && cached === clientShiftId) {
        cashShiftId = clientShiftId;
      }
    }
    if (!cashShiftId) {
      cashShiftId = await findOpenCashShiftId(businessId, db, orderLocationId);
    }
    const isPosTerminal = termType === 'Primary' || termType === 'Sub';

    // Block POS terminals (Primary or Sub) from creating Pending / KitchenIn /
    // Completed orders when no Cash Register shift is Open.
    // Smart Ordering QR orders and Cancelled status remain unaffected.
    if (
      paymentChannel !== 'Smart Ordering' &&
      isPosTerminal &&
      statusVal !== 'Cancelled' &&
      !cashShiftId
    ) {
      return res.status(400).json(buildRegisterClosedError(termType));
    }

    const rawCouponsInput = Array.isArray(coupons)
      ? coupons
      : (
        ((coupon_code !== null && coupon_code !== undefined && String(coupon_code).trim() !== '') ||
          (coupon_id !== null && coupon_id !== undefined && String(coupon_id).trim() !== ''))
          ? [{ coupon_id, coupon_code, quantity: parseInt(coupon_quantity, 10) || 1 }]
          : []
      );
    const hasCouponInput = rawCouponsInput.length > 0;

    conn = await db.getConnection();
    await conn.beginTransaction();

    // Validate & resolve modifier sets, modifier quantities, and combo selections
    // server-side inside the transaction, preserving any open Dine-In table snapshots.
    let peekExistingOrderId = null;
    if (typeVal === 'DineIn' && tId && statusVal === 'KitchenIn') {
      const [peekRows] = await conn.execute(
        `SELECT id FROM transactions WHERE table_id = ? AND order_type = 'DineIn' AND order_status = 'KitchenIn' ORDER BY created_at DESC LIMIT 1`,
        [tId]
      );
      if (peekRows.length > 0) peekExistingOrderId = peekRows[0].id;
    }
    const modifierResolution = await resolveOrderItemsWithModifiers(
      conn,
      businessId,
      items,
      normalizedItems,
      { existingOrderId: peekExistingOrderId, isSmartOrder: isSmartOrderRequest, locationId: orderLocationId }
    );
    if (!modifierResolution.ok) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: modifierResolution.message,
      });
    }
    serverSubtotal = modifierResolution.serverSubtotal;

    const resolvedCustomer = await resolveCustomerRecord(conn, {
      customerId: customer_id,
      customerName: customer_name,
      customerPhone: customer_phone,
      authCustomer: req.customer,
      businessId,
      locationId: orderLocationId,
      isGuest: Boolean(req.body?.is_guest),
    });
    const resolvedCustomerId = resolvedCustomer.customerId;
    const customerVal = resolvedCustomer.customerName;
    const customerPhoneVal = resolvedCustomer.customerPhone;

    // Server-side multi-coupon validation (never trust client-computed discount or totals).
    // Lock coupon rows with FOR UPDATE only when the order is actually completing
    // and consuming inventory right now.
    let appliedCouponEntries = [];
    if (hasCouponInput && statusVal !== 'Cancelled') {
      const validation = await validateCouponsForCart({
        runner: conn,
        businessId,
        locationId: orderLocationId,
        couponsInput: rawCouponsInput,
        subtotal: serverSubtotal,
        totalQuantity: serverTotalQty,
        normalDiscountAmount: normalDiscountAmt,
        lockForUpdate: statusVal === 'Completed',
      });
      if (!validation.ok) {
        await conn.rollback();
        return res.status(validation.statusCode || 400).json(buildCouponFailurePayload(validation));
      }
      appliedCouponEntries = validation.appliedCoupons || [];
    }

    // Resolve business/location-level Tax Group (or fallback default tax rate when none is active).
    const hasExplicitTaxGroup = Object.prototype.hasOwnProperty.call(req.body || {}, 'tax_group_id');
    const bizTaxCfg = await getBusinessTaxConfig(conn, businessId, {
      overrideTaxGroupId: hasExplicitTaxGroup ? req.body.tax_group_id : undefined,
      locationId: orderLocationId,
    });
    const effectiveFallbackTaxPct =
      req.body?.tax_percentage !== undefined && req.body?.tax_percentage !== null
        ? taxPct
        : bizTaxCfg.fallbackTaxPercentage;

    const {
      featureState: createProductTaxState,
      items: enrichedCalcItems,
    } = await enrichItemsWithProductTax(conn, businessId, orderLocationId, normalizedItems);

    const totals = computeOrderTotals({
      subtotal: serverSubtotal,
      normalDiscountType: discountTypeVal,
      normalDiscountValue: discountVal,
      normalDiscountAmountOverride: normalDiscountAmt,
      taxPercentage: effectiveFallbackTaxPct,
      taxGroup: bizTaxCfg.activeTaxGroup,
      coupons: appliedCouponEntries,
      items: enrichedCalcItems,
      productBasedTaxEnabled: createProductTaxState.product_based_tax_enabled,
    });

    let subtotalVal = totals.subtotal;
    let discountAmt = totals.normal_discount_amount;
    const orderTaxGroupId = totals.tax_group_id ?? null;
    const orderTaxGroupName = totals.tax_group_name ?? null;
    const effectiveTaxPctVal = totals.tax_percentage;
    let taxAmt = totals.tax_amount;
    const taxBreakdownJson =
      Array.isArray(totals.tax_breakdown) && totals.tax_breakdown.length > 0
        ? JSON.stringify(totals.tax_breakdown)
        : null;
    const itemTaxBreakdowns = Array.isArray(totals.item_tax_breakdowns) ? totals.item_tax_breakdowns : [];
    const totalVal = totals.grand_total;
    const couponDiscountAmt = totals.coupon_discount_amount;
    const couponBeforeGstAmt = totals.coupon_before_gst_amount || 0;
    const couponAfterGstAmt = totals.coupon_after_gst_amount || 0;
    const couponDeductionMode = totals.deduction_mode;
    const appliedCouponsJson = serializeAppliedCouponsJson(totals.applied_coupons);
    const primaryAppliedCoupon = appliedCouponEntries[0]?.coupon || null;
    const appliedCouponId = primaryAppliedCoupon ? primaryAppliedCoupon.id : null;
    const appliedCouponCode = primaryAppliedCoupon ? primaryAppliedCoupon.coupon_code : null;

    // Apply Round-Off matching POS calculation
    const roundOffSettings = await getBusinessRoundOffSettings(conn, businessId, orderLocationId);
    let originalAmountVal = totalVal;
    let roundOffAmountVal = 0.0;
    let payableAmountVal = totalVal;
    let finalGrandTotalVal = totalVal;
    const roStepVal = roundOffSettings.enabled ? (parseFloat(roundOffSettings.value) || 0.05) : null;
    const roTypeVal = roundOffSettings.enabled ? (roundOffSettings.type || 'Round Up') : null;
    const roEnabledFlag = roundOffSettings.enabled ? 1 : 0;

    if (statusVal === 'Completed' || roundOffSettings.enabled || (req.body.round_off_amount !== undefined && Math.abs(parseFloat(req.body.round_off_amount)) > 0)) {
      const ro = computeRoundOff(totalVal, roundOffSettings);
      originalAmountVal = ro.original_amount;
      roundOffAmountVal = ro.round_off_amount;
      payableAmountVal = ro.payable_amount;
      if (roundOffSettings.enabled) {
        finalGrandTotalVal = payableAmountVal;
      }
    }

    // Validate payments (both single method and split payments) & handle credit/point deductions
    const paymentValidation = await validateOrderPayments(conn, {
      businessId,
      locationId: orderLocationId,
      paymentMethod: paymentVal,
      rawSplitPayments: split_payments,
      payableAmount: payableAmountVal,
      customerId: resolvedCustomerId,
      status: statusVal,
      shouldSettleBalances: statusVal === 'Completed',
      rawPointsUsed: req.body?.points_used ?? req.body?.points_redeemed ?? req.body?.points,
      channel: paymentChannel,
    });
    if (!paymentValidation.ok) {
      await conn.rollback();
      return res.status(paymentValidation.statusCode || 400).json({
        success: false,
        message: paymentValidation.message,
      });
    }

    const finalPaymentMethod = paymentValidation.paymentMethod;
    const splitLines = paymentValidation.splitLines;
    const splitJson = paymentValidation.splitJson;
    let finalCustomerCredits = paymentValidation.customerCredits != null
      ? paymentValidation.customerCredits
      : (resolvedCustomer.customerCredits ?? 0.0);
    let finalCustomerPoints = paymentValidation.customerPoints != null
      ? paymentValidation.customerPoints
      : (resolvedCustomer.customerPoints ?? 0);
    const finalPointsRedeemed = paymentValidation.pointsRedeemed || 0;
    let finalPointsEarned = 0;

    // Check if an active KitchenIn order already exists for this DineIn table
    let orderId = null;
    let finalOrderNum = '';
    // Set when this call folds into a table's already-open order, which decides
    // whether the broadcast below is order.created or order.updated.
    let existingOrderId = null;
    let appendedToExisting = false;
    let nextRevisionNumber = 1;
    const previousItemQuantities = new Map();
    let previousKitchenLines = new Map();

    const orderNotesVal = notes != null && String(notes).trim() !== '' ? String(notes).trim() : null;

    if (typeVal === 'DineIn' && tId && statusVal === 'KitchenIn') {
      const [existingOrders] = await conn.execute(
        `SELECT id, order_number, COALESCE(revision_number, 1) AS revision_number,
                subtotal, discount_type, discount_value, discount_amount, tax_percentage,
                last_terminal_id, last_terminal_name
           FROM transactions
          WHERE table_id = ? AND order_type = 'DineIn' AND order_status = 'KitchenIn'
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [tId]
      );
      if (existingOrders.length > 0) {
        const existingRow = existingOrders[0];
        const serverRev = parseInt(existingRow.revision_number, 10) || 1;
        const hasExpOrder =
          expected_order_id !== undefined &&
          expected_order_id !== null &&
          String(expected_order_id).trim() !== '';
        const expOrderId = hasExpOrder ? parseInt(expected_order_id, 10) : null;
        const hasExpRev =
          expected_revision_number !== undefined &&
          expected_revision_number !== null &&
          String(expected_revision_number).trim() !== '';
        const expRev = hasExpRev ? parseInt(expected_revision_number, 10) : null;

        // Optimistic lock: prevent silently deleting another terminal's kitchened-in items
        // when two or more terminals opened the table concurrently.
        const tableNewlyOccupied =
          (hasExpOrder && expOrderId !== existingRow.id) ||
          (!hasExpOrder && hasExpRev && expRev === 0);
        const staleRevision = hasExpRev && expRev !== serverRev;
        if (!isAppendMode && (tableNewlyOccupied || staleRevision)) {
          await conn.rollback();
          conn.release();
          conn = null;
          let currentOrder = null;
          try {
            const [curRows] = await db.execute(
              `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone,
                      c.credits AS customer_credits, c.points AS customer_points
                 FROM transactions o
                 LEFT JOIN customers c ON o.customer_id = c.id
                WHERE o.id = ? LIMIT 1`,
              [existingRow.id]
            );
            if (curRows.length > 0) {
              await hydrateOrders(curRows, db, {
                businessId,
                locationId: orderLocationId,
              });
              currentOrder = curRows[0];
            }
          } catch (_) { }
          const tblLabel = /^table\s/i.test(String(tName || '').trim())
            ? String(tName).trim()
            : `Table ${tName || tId}`;
          return res.status(409).json({
            success: false,
            code: 'ORDER_CONFLICT',
            reason: tableNewlyOccupied ? 'TABLE_ALREADY_OCCUPIED' : 'STALE_REVISION',
            message: tableNewlyOccupied
              ? `${tblLabel} is already occupied${existingRow.last_terminal_name ? ` by ${existingRow.last_terminal_name}` : ''} (Order #${existingRow.order_number}).`
              : `${tblLabel} was updated by another terminal${existingRow.last_terminal_name ? ` (${existingRow.last_terminal_name})` : ''}. Please reload or append your items.`,
            current_order: currentOrder,
          });
        }

        orderId = existingRow.id;
        existingOrderId = orderId;
        finalOrderNum = existingRow.order_number;
        nextRevisionNumber = serverRev + 1;

        if (isAppendMode) {
          // Atomic append: preserve all previously committed items (never DELETE them).
          appendedToExisting = true;
          await conn.execute(
            `UPDATE transactions SET
              pax = CASE WHEN ? > 0 THEN ? ELSE pax END,
              customer_id = COALESCE(?, customer_id),
              notes = COALESCE(?, notes),
              revision_number = ?,
              last_terminal_id = ?,
              last_terminal_name = ?
             WHERE id = ?`,
            [
              paxVal,
              paxVal,
              resolvedCustomerId,
              orderNotesVal,
              nextRevisionNumber,
              termId,
              termName,
              orderId,
            ]
          );
        } else {
          // Full replace (same-revision edit from an up-to-date terminal)
          await conn.execute(
            `UPDATE transactions SET
              subtotal = ?, discount_type = ?, discount_value = ?, discount_amount = ?,
              tax_group_id = ?, tax_group_name = ?, tax_percentage = ?, tax_amount = ?, tax_breakdown = ?, grand_total = ?,
              original_amount = ?, round_off_amount = ?, payable_amount = ?,
              round_off_enabled = ?, round_off_type = ?, round_off_value = ?,
              applied_coupon_id = ?, applied_coupon_code = ?,
              coupon_discount_amount = ?, coupon_before_gst_amount = ?, coupon_after_gst_amount = ?, coupon_deduction_mode = ?, applied_coupons_json = ?,
              pax = CASE WHEN ? > 0 THEN ? ELSE pax END,
              customer_id = COALESCE(?, customer_id),
              payment_method = ?,
              split_payments = ?,
              notes = COALESCE(?, notes),
              terminal_id = COALESCE(terminal_id, ?), terminal_name = COALESCE(terminal_name, ?),
              terminal_type = COALESCE(terminal_type, ?),
              location_id = COALESCE(location_id, ?),
              user_id = COALESCE(user_id, ?), username = COALESCE(username, ?),
              cash_shift_id = COALESCE(cash_shift_id, ?),
              revision_number = ?,
              last_terminal_id = ?,
              last_terminal_name = ?
             WHERE id = ?`,
            [
              subtotalVal, discountTypeVal, discountVal, discountAmt,
              orderTaxGroupId, orderTaxGroupName, effectiveTaxPctVal, taxAmt, taxBreakdownJson, finalGrandTotalVal,
              originalAmountVal, roundOffAmountVal, payableAmountVal,
              roEnabledFlag, roTypeVal, roStepVal,
              appliedCouponId, appliedCouponCode, couponDiscountAmt, couponBeforeGstAmt, couponAfterGstAmt, couponDeductionMode, appliedCouponsJson,
              paxVal, paxVal,
              resolvedCustomerId, finalPaymentMethod, splitJson,
              orderNotesVal,
              termId, termName, termType, orderLocationId, userId, userName,
              cashShiftId,
              nextRevisionNumber,
              termId,
              termName,
              orderId,
            ]
          );

          // Capture previous kitchen lines before replacing order_items so voided items are recorded immediately
          previousKitchenLines = await readCurrentKitchenLines(conn, orderId);

          // Capture previous line item quantities to compute delta deduction
          const [oldItems] = await conn.execute(
            'SELECT product_id, COALESCE(variation_id, 0) AS variation_id, SUM(quantity) AS total_qty FROM order_items WHERE order_id = ? AND product_id IS NOT NULL GROUP BY product_id, COALESCE(variation_id, 0)',
            [orderId]
          );
          for (const row of oldItems) {
            previousItemQuantities.set(
              `${row.product_id}:${row.variation_id || 0}`,
              parseInt(row.total_qty, 10) || 0
            );
          }

          // Clear existing items to insert updated list
          await conn.execute('DELETE FROM order_items WHERE order_id = ?', [orderId]);
        }
      }
    }

    if (!orderId) {
      finalOrderNum = await generateOrderNumber(conn);
      const targetTable = isTransactionStatus(statusVal) ? 'transactions' : 'orders';
      const { insertId } = await insertUnifiedOrderRow(conn, targetTable, {
        order_number: finalOrderNum,
        business_id: businessId,
        location_id: orderLocationId,
        subtotal: subtotalVal,
        discount_type: discountTypeVal,
        discount_value: discountVal,
        discount_amount: discountAmt,
        tax_group_id: orderTaxGroupId,
        tax_group_name: orderTaxGroupName,
        tax_percentage: effectiveTaxPctVal,
        tax_amount: taxAmt,
        tax_breakdown: taxBreakdownJson,
        grand_total: finalGrandTotalVal,
        original_amount: originalAmountVal,
        round_off_amount: roundOffAmountVal,
        payable_amount: payableAmountVal,
        round_off_enabled: roEnabledFlag,
        round_off_type: roTypeVal,
        round_off_value: roStepVal,
        applied_coupon_id: appliedCouponId,
        applied_coupon_code: appliedCouponCode,
        coupon_discount_amount: couponDiscountAmt,
        coupon_before_gst_amount: couponBeforeGstAmt,
        coupon_after_gst_amount: couponAfterGstAmt,
        coupon_deduction_mode: couponDeductionMode,
        applied_coupons_json: appliedCouponsJson,
        payment_status: (req.body?.payment_status === 'Unpaid' || req.body?.payment_status === 'Pending' || statusVal === 'Pending') ? 'Pending' : 'Paid',
        order_status: statusVal,
        floor_id: fId,
        floor_name: fName,
        table_id: tId,
        table_name: tName,
        pax: paxVal,
        order_type: typeVal,
        customer_id: resolvedCustomerId,
        payment_method: finalPaymentMethod,
        split_payments: splitJson,
        terminal_id: termId,
        terminal_name: termName,
        terminal_type: termType,
        user_id: userId,
        username: userName,
        cash_shift_id: cashShiftId,
        order_source: orderSource,
        notes: orderNotesVal,
        revision_number: 1,
        last_terminal_id: termId,
        last_terminal_name: termName,
      });
      orderId = insertId;
    }

    // Insert order items & immutable modifier snapshots
    for (let idx = 0; idx < normalizedItems.length; idx++) {
      const item = normalizedItems[idx];
      const itemSnap = itemTaxBreakdowns[idx] || null;
      const itemTaxJson = itemSnap ? JSON.stringify(itemSnap) : null;
      item.tax_breakdown = itemSnap;
      const resolvedMods = Array.isArray(item.resolved_modifiers) ? item.resolved_modifiers : [];
      const [insItem] = await conn.execute(
        `INSERT INTO order_items
           (order_id, business_id, location_id, product_id, variation_id, variation_sku, variation_barcode, variation_label, variation_options_json,
            product_name, quantity, price, total, tax_breakdown, product_type, base_price, modifiers_total, combo_items_json, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          businessId,
          orderLocationId,
          item.product_id,
          item.variation_id || null,
          item.variation_sku || null,
          item.variation_barcode || null,
          item.variation_label || null,
          typeof item.variation_options_json === 'string'
            ? item.variation_options_json
            : (item.variation_options_json ? JSON.stringify(item.variation_options_json) : null),
          item.product_name,
          item.quantity,
          item.price,
          item.total,
          itemTaxJson,
          item.product_type || 'normal',
          item.base_price != null ? item.base_price : item.price,
          item.modifiers_total != null ? item.modifiers_total : 0,
          item.combo_items_json || null,
          item.notes || null,
        ]
      );
      const insertedItemId = insItem.insertId;
      item.id = insertedItemId;
      await persistOrderItemModifiers(
        conn,
        orderId,
        insertedItemId,
        businessId,
        item.quantity,
        resolvedMods,
        orderLocationId
      );
      item.modifiers = resolvedMods.map((m) => ({
        ...m,
        total_quantity: m.quantity * item.quantity,
        total_price: round2(m.unit_price * m.quantity * item.quantity),
      }));
      delete item.resolved_modifiers;
      delete item.combo_items_json;
    }

    // Recompute authoritative combined totals when atomically appending onto an existing order
    if (appendedToExisting && orderId) {
      const [[aggRow]] = await conn.execute(
        'SELECT COALESCE(SUM(total), 0) AS total_sub FROM order_items WHERE order_id = ?',
        [orderId]
      );
      const [[txMeta]] = await conn.execute(
        'SELECT discount_type, discount_value, discount_amount, tax_percentage, coupon_discount_amount FROM transactions WHERE id = ? LIMIT 1',
        [orderId]
      );
      const newSub = round2(parseFloat(aggRow?.total_sub) || 0);
      const dType = txMeta?.discount_type || 'none';
      const dVal = parseFloat(txMeta?.discount_value) || 0;
      const newDisc = (dType === 'percentage' || dType === 'percent')
        ? round2((newSub * dVal) / 100)
        : (dType === 'fixed' ? round2(Math.min(newSub, dVal)) : round2(parseFloat(txMeta?.discount_amount) || 0));
      const cDisc = round2(parseFloat(txMeta?.coupon_discount_amount) || 0);
      const taxable = Math.max(0, round2(newSub - newDisc - cDisc));
      const pct = parseFloat(txMeta?.tax_percentage) || 0;
      const newTax = round2((taxable * pct) / 100);
      const newGrand = round2(taxable + newTax);
      const ro = computeRoundOff(newGrand, roundOffSettings);
      subtotalVal = newSub;
      discountAmt = newDisc;
      taxAmt = newTax;
      originalAmountVal = ro.original_amount;
      roundOffAmountVal = ro.round_off_amount;
      payableAmountVal = ro.payable_amount;
      finalGrandTotalVal = roundOffSettings.enabled ? payableAmountVal : newGrand;
      await conn.execute(
        `UPDATE transactions
            SET subtotal = ?, discount_amount = ?, tax_amount = ?, grand_total = ?,
                original_amount = ?, round_off_amount = ?, payable_amount = ?
          WHERE id = ?`,
        [subtotalVal, discountAmt, taxAmt, finalGrandTotalVal, originalAmountVal, roundOffAmountVal, payableAmountVal, orderId]
      );
    }

    // Record itemized payment breakdown in order_payments if order is Completed
    if (statusVal === 'Completed') {
      await recordOrderPayments(conn, {
        orderId,
        orderNumber: finalOrderNum,
        businessId,
        locationId: orderLocationId,
        cashShiftId,
        terminalId: termId,
        paymentMethod: finalPaymentMethod,
        splitLines,
        payableAmount: payableAmountVal,
        pointsRedeemed: finalPointsRedeemed,
      });
    }

    // Consume coupon inventory and write immutable snapshot ONLY when Completed
    let couponDetails = null;
    let couponDetailsList = [];
    if (statusVal === 'Completed' && appliedCouponEntries.length > 0) {
      const redeemRes = await redeemAndSnapshotCoupons(conn, {
        orderId,
        businessId,
        locationId: orderLocationId,
        appliedEntries: totals.applied_coupons,
      });
      if (!redeemRes.ok) {
        await conn.rollback();
        return res.status(redeemRes.statusCode || 409).json(buildCouponFailurePayload(redeemRes));
      }
      couponDetailsList = redeemRes.snapshots || [];
      couponDetails = redeemRes.snapshot || couponDetailsList[0] || null;
    } else if (appliedCouponEntries.length > 0) {
      couponDetailsList = buildStagedCouponListFromValidated(
        {
          id: orderId,
          business_id: businessId,
        },
        totals.applied_coupons
      );
      couponDetails = couponDetailsList[0] || null;
    }

    // Award customer points upon successful order completion (if eligible)
    if (statusVal === 'Completed' && resolvedCustomerId) {
      const pointsCompletionRes = await applyOrderPointsOnCompletion(conn, {
        businessId,
        locationId: orderLocationId,
        customerId: resolvedCustomerId,
        orderStatus: statusVal,
        isCompletingNow: true,
        qualifyingAmount: payableAmountVal,
        paymentMethod: finalPaymentMethod,
        splitLines,
        prelockedCustomerPoints: paymentValidation.customerPoints,
        pointsConfig: paymentValidation.pointsConfig,
      });
      finalPointsEarned = pointsCompletionRes.pointsEarned;
      finalCustomerPoints = pointsCompletionRes.customerPoints;
    }

    // Deduct stock for tracked products (or adjust delta for existing DineIn orders)
    const stockUpdatesToBroadcast = [];
    if (statusVal !== 'Cancelled') {
      const stockRes = await stockService.applyTransactionalStockDelta(conn, {
        businessId,
        locationId: orderLocationId,
        items: normalizedItems,
        previousQtyMap: previousItemQuantities,
        orderId,
        orderNumber: finalOrderNum,
        terminalId: termId,
        userId,
        changeTypeSale: 'Sale',
        changeTypeRestore: 'Restock',
        throwOnInsufficient: true,
      });
      if (stockRes.updatedStocks.length > 0) {
        stockUpdatesToBroadcast.push(...stockRes.updatedStocks);
      }
    }

    let newlyVoidedKitchenItems = [];
    if (existingOrderId && previousKitchenLines.size > 0) {
      const updatedKitchenLines = await readCurrentKitchenLines(conn, orderId);
      const { voidItems } = computeKitchenDelta(updatedKitchenLines, previousKitchenLines);
      newlyVoidedKitchenItems = voidItems;
    }

    let commissionResult = null;
    if (statusVal === 'Completed' && (await shouldRunOrderCommission(conn, businessId, req.body, orderLocationId))) {
      commissionResult = await calculateAndPersistOrderCommission(conn, {
        orderId,
        businessId,
        locationId: orderLocationId,
        userId,
        username: userName,
        orderTotal: finalGrandTotalVal,
      });
    }

    await conn.commit();
    conn.release();
    conn = null;

    if (stockUpdatesToBroadcast.length > 0) {
      try {
        emitToBusiness(businessId, 'stock.updated', {
          business_id: businessId,
          location_id: orderLocationId,
          updates: stockUpdatesToBroadcast,
        });
      } catch (stockEmitErr) {
        console.error('stock broadcast error:', stockEmitErr.message);
      }
    }

    // Seat the table before the broadcast so floor-plan refetch sees Reserved.
    if (typeVal === 'DineIn' && tId && (statusVal === 'KitchenIn' || statusVal === 'Pending')) {
      try {
        await db.execute(
          "UPDATE tables SET status = 'Reserved' WHERE id = ?",
          [tId]
        );
        emitToBusiness(businessId, 'table.updated', {
          business_id: businessId,
          location_id: orderLocationId,
          table_id: tId,
          status: 'Reserved',
          has_active_order: true,
          active_order_id: orderId,
          active_order_number: finalOrderNum,
          revision_number: nextRevisionNumber,
          occupied_by_terminal_id: termId,
          last_terminal_name: termName,
        });
      } catch (tableError) {
        console.error('table reserve failed:', tableError.message);
      }

      try {
        const reqQrToken = req.body?.qr_token || req.body?.token || req.headers['x-qr-token'] || null;
        await bindActiveTokensToOrder({
          businessId,
          tableId: tId,
          orderId,
          token: reqQrToken,
        });
      } catch (qrBindErr) {
        console.warn('dynamic QR bind warning on createOrder:', qrBindErr.message);
      }
    } else if (typeVal === 'DineIn' && tId && (statusVal === 'Completed' || statusVal === 'Cancelled')) {
      try {
        const [activeCheck] = await db.execute(
          "SELECT COUNT(*) AS active_cnt FROM transactions WHERE table_id = ? AND order_type = 'DineIn' AND order_status IN ('Pending', 'KitchenIn') AND id <> ?",
          [tId, orderId]
        );
        const released = activeCheck[0].active_cnt === 0;
        if (released) {
          const nextTableStatus = statusVal === 'Completed' ? 'Completed' : 'Available';
          await db.execute('UPDATE tables SET status = ? WHERE id = ?', [nextTableStatus, tId]);
          emitToBusiness(businessId, 'table.updated', {
            business_id: businessId,
            location_id: orderLocationId,
            table_id: tId,
            status: nextTableStatus,
          });
        }
        await expireTokensForOrder({
          orderId,
          businessId,
          tableId: tId,
          expireAllForReleasedTable: released,
        });
      } catch (qrExpErr) {
        console.warn('dynamic QR expire warning on createOrder:', qrExpErr.message);
      }
    }

    // Create or update the kitchen-display ticket (Dine-In completion auto-close runs strictly for DineIn).
    let directCloseTicket = false;
    if (typeVal === 'DineIn' && statusVal === 'Completed') {
      const rawDirectClose = req.body?.direct_close_ticket;
      if (rawDirectClose !== undefined && rawDirectClose !== null) {
        directCloseTicket = rawDirectClose === true || rawDirectClose === 'true' || rawDirectClose === 1 || rawDirectClose === '1';
      } else {
        const kdsCfg = await getKdsAndTicketSettings(db, businessId, orderLocationId);
        directCloseTicket = Boolean(kdsCfg.direct_close_ticket);
      }
    }

    if (typeVal === 'DineIn') {
      if (statusVal === 'Completed' && directCloseTicket) {
        await createTicketForOrder({
          orderId,
          orderNumber: finalOrderNum,
          orderType: typeVal,
          businessId,
          locationId: orderLocationId,
          tableId: tId,
          tableName: tName,
          customerName: customerVal,
          notes: orderNotesVal,
          items: normalizedItems,
          newlyVoidItems: newlyVoidedKitchenItems,
          targetStatus: 'Closed',
          suppressEmit: true,
        });
        closeTicketsForOrderInBackground(
          orderId,
          businessId,
          { order_number: finalOrderNum, order_type: typeVal, location_id: orderLocationId, table_id: tId, table_name: tName, customer_name: customerVal },
          { isVoided: false }
        );
      } else if (statusVal !== 'Pending') {
        await createTicketForOrder({
          orderId,
          orderNumber: finalOrderNum,
          orderType: typeVal,
          businessId,
          locationId: orderLocationId,
          tableId: tId,
          tableName: tName,
          customerName: customerVal,
          notes: orderNotesVal,
          items: normalizedItems,
          newlyVoidItems: newlyVoidedKitchenItems,
        });
      }
    } else if (typeVal === 'QuickSale' && (statusVal === 'Completed' || statusVal === 'KitchenIn')) {
      await createTicketForOrder({
        orderId,
        orderNumber: finalOrderNum,
        orderType: typeVal,
        businessId,
        locationId: orderLocationId,
        tableId: null,
        tableName: null,
        customerName: customerVal,
        notes: orderNotesVal,
        items: normalizedItems,
        targetStatus: 'KitchenIn',
        suppressEmit: false,
      });
    }

    // Broadcast only after the order and all its items are committed
    const isUpdate = !!existingOrderId;
    try {
      emitToBusiness(businessId, isUpdate ? 'order.updated' : 'order.created', {
        order_id: orderId,
        order_number: finalOrderNum,
        business_id: businessId,
        location_id: orderLocationId,
        terminal_id: termId,
        terminal_name: termName,
        terminal_type: termType,
        revision_number: nextRevisionNumber,
        order_source: orderSource,
        print_receipt: terminal ? (terminal.print_receipt === 1 || terminal.print_receipt === true) : true,
        user_id: userId,
        username: userName,
        order_type: typeVal,
        order_status: statusVal,
        payment_method: finalPaymentMethod,
        split_payments: splitLines.length > 0 ? splitLines : null,
        table_id: tId,
        table_name: tName,
        customer_id: resolvedCustomerId,
        customer_name: customerVal,
        customer_phone: customerPhoneVal,
        item_count: normalizedItems.length,
        subtotal: subtotalVal,
        discount_amount: discountAmt,
        coupon_discount_amount: couponDiscountAmt,
        coupon_before_gst_amount: couponBeforeGstAmt,
        coupon_after_gst_amount: couponAfterGstAmt,
        coupon_deduction_mode: couponDeductionMode,
        applied_coupon_code: appliedCouponCode,
        applied_coupons: couponDetailsList,
        coupon_details_list: couponDetailsList,
        coupon_details: couponDetails,
        tax_amount: taxAmt,
        grand_total: totalVal,
        points_earned: finalPointsEarned,
        points_redeemed: finalPointsRedeemed,
        customer_points: finalCustomerPoints,
        timestamp: new Date().toISOString(),
      });
    } catch (emitError) {
      console.error('order broadcast failed:', emitError.message);
    }

    return res.status(201).json({
      success: true,
      message: 'Order placed successfully.',
      order_id: orderId,
      order_number: finalOrderNum,
      business_id: businessId,
      location_id: orderLocationId,
      subtotal: subtotalVal,
      discount_type: discountTypeVal,
      discount_value: discountVal,
      discount_amount: discountAmt,
      applied_coupon_id: appliedCouponId,
      applied_coupon_code: appliedCouponCode,
      coupon_discount_amount: couponDiscountAmt,
      coupon_before_gst_amount: couponBeforeGstAmt,
      coupon_after_gst_amount: couponAfterGstAmt,
      coupon_deduction_mode: couponDeductionMode,
      applied_coupons: couponDetailsList,
      coupon_details_list: couponDetailsList,
      coupon_details: couponDetails,
      tax_group_id: orderTaxGroupId,
      tax_group_name: orderTaxGroupName,
      tax_percentage: effectiveTaxPctVal,
      tax_amount: taxAmt,
      tax_breakdown: totals.tax_breakdown || [],
      grand_total: finalGrandTotalVal,
      original_amount: originalAmountVal,
      round_off_amount: roundOffAmountVal,
      payable_amount: payableAmountVal,
      round_off_enabled: Boolean(roundOffSettings.enabled),
      round_off_type: roTypeVal,
      round_off_value: roStepVal,
      order_status: statusVal,
      order_type: typeVal,
      payment_method: finalPaymentMethod,
      split_payments: splitLines.length > 0 ? splitLines : null,
      table_name: tName,
      terminal_id: termId,
      terminal_name: termName,
      terminal_type: termType,
      revision_number: nextRevisionNumber,
      customer_id: resolvedCustomerId,
      customer_name: customerVal,
      customer_phone: customerPhoneVal,
      customer_credits: finalCustomerCredits,
      customer_points: finalCustomerPoints,
      points_earned: finalPointsEarned,
      points_redeemed: finalPointsRedeemed,
      commission_type: commissionResult?.commission_type ?? null,
      commission_percentage: commissionResult?.commission_percentage ?? null,
      commission_amount: commissionResult?.commission_amount ?? 0,
      updated_stocks: stockUpdatesToBroadcast,
      order: {
        id: orderId,
        order_number: finalOrderNum,
        business_id: businessId,
        location_id: orderLocationId,
        subtotal: subtotalVal,
        discount_type: discountTypeVal,
        discount_value: discountVal,
        discount_amount: discountAmt,
        applied_coupon_id: appliedCouponId,
        applied_coupon_code: appliedCouponCode,
        coupon_discount_amount: couponDiscountAmt,
        coupon_before_gst_amount: couponBeforeGstAmt,
        coupon_after_gst_amount: couponAfterGstAmt,
        coupon_deduction_mode: couponDeductionMode,
        applied_coupons: couponDetailsList,
        coupon_details_list: couponDetailsList,
        coupon_details: couponDetails,
        tax_group_id: orderTaxGroupId,
        tax_group_name: orderTaxGroupName,
        tax_percentage: effectiveTaxPctVal,
        tax_amount: taxAmt,
        tax_breakdown: totals.tax_breakdown || [],
        grand_total: finalGrandTotalVal,
        original_amount: originalAmountVal,
        round_off_amount: roundOffAmountVal,
        payable_amount: payableAmountVal,
        round_off_enabled: Boolean(roundOffSettings.enabled),
        round_off_type: roTypeVal,
        round_off_value: roStepVal,
        order_status: statusVal,
        payment_status: (req.body?.payment_status === 'Unpaid' || req.body?.payment_status === 'Pending' || statusVal === 'Pending') ? 'Pending' : 'Paid',
        order_type: typeVal,
        table_id: tId,
        table_name: tName,
        customer_id: resolvedCustomerId,
        customer_name: customerVal,
        customer_phone: customerPhoneVal,
        customer_credits: finalCustomerCredits,
        customer_points: finalCustomerPoints,
        points_earned: finalPointsEarned,
        points_redeemed: finalPointsRedeemed,
        payment_method: finalPaymentMethod,
        split_payments: splitLines.length > 0 ? splitLines : null,
        items: normalizedItems,
      },
    });
  } catch (error) {
    if (conn) {
      try { await conn.rollback(); } catch (_) { }
    }
    if (error instanceof stockService.InsufficientStockError) {
      return res.status(error.statusCode || 409).json(error.toPayload());
    }
    console.error('createOrder error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  } finally {
    if (conn) conn.release();
  }
}

const ORDER_COMMISSION_RESPONSE_FIELDS = [
  'commission_type',
  'commission_percentage',
  'commission_amount',
  'commission_calculated_at',
];

/** Removes order-level commission fields from GET /api/orders responses. */
function stripOrderCommissionFields(order) {
  if (!order || typeof order !== 'object') return order;
  for (const key of ORDER_COMMISSION_RESPONSE_FIELDS) {
    delete order[key];
  }
  return order;
}

/**
 * Shared order hydrator reused by `getOrders`, `floorController.getFloorTableStatuses`,
 * and `409 ORDER_CONFLICT` responses so items, variations, modifiers, combos, taxes,
 * coupons, refunds, and kitchen-sent snapshots match identically everywhere.
 */
async function hydrateOrders(orders, runner = db, { businessId = null, locationId = null } = {}) {
  if (!Array.isArray(orders) || orders.length === 0) return orders;

  for (const ord of orders) {
    const [items] = await runner.execute(
      'SELECT oi.*, p.category_id, COALESCE(pl_ov.label_printer_enabled, 0) AS label_printer_enabled FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ? WHERE oi.order_id = ? ORDER BY oi.id ASC',
      [ord.location_id || null, ord.id]
    );
    ord.items = items;
    const parsedSplit = parseSplitPayments(ord.split_payments);
    ord.split_payments = parsedSplit.length > 0 ? parsedSplit : null;
  }

  await attachKitchenSentItems(orders);
  await attachKitchenVoidItems(orders);
  await attachCouponDetails(orders);
  await attachOrderItemModifiersAndCombos(runner, orders);
  const listBizId = businessId || orders[0]?.business_id || null;
  const listLocId = locationId || orders[0]?.location_id || null;
  const listRoSettings = listBizId ? await getBusinessRoundOffSettings(runner, listBizId, listLocId) : null;
  attachRefundSummaries(orders, listRoSettings);
  await attachOrderPointsDetails(orders, runner);
  await attachOrderRefundDetails(orders, runner);
  for (const ord of orders) {
    stripOrderCommissionFields(ord);
  }
  return orders;
}

// GET /api/orders - Get Orders List
// Query params: page, limit, status, floor_id, table_id, order_type, start_date, end_date, start_time, end_time, order_source, business_id
async function getOrders(req, res) {
  try {
    const {
      page = 1,
      limit = 40,
      status = '',
      floor_id = '',
      table_id = '',
      order_type = '',
      start_date = '',
      end_date = '',
      start_time = '',
      end_time = '',
      terminal_type = '',
      business_id = '',
      order_source = '',
      channel = '',
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 40);
    const offset = (pageNum - 1) * limitNum;

    const ordLocFilter = buildLocationFilterSql('location_id', req);
    const txLocFilter = buildLocationFilterSql('t.location_id', req);
    const outerLocFilter = buildLocationFilterSql('o.location_id', req);

    let fromClause;
    const fromParams = [];
    if (status === 'ongoing' || status === 'Pending' || status === 'KitchenIn') {
      fromClause = 'FROM transactions o LEFT JOIN customers c ON o.customer_id = c.id LEFT JOIN delivery_partners dp ON o.delivery_partner_id = dp.id';
    } else if (status === 'Completed' || status === 'Cancelled' || status === 'Canceled') {
      fromClause = 'FROM orders o LEFT JOIN customers c ON o.customer_id = c.id LEFT JOIN delivery_partners dp ON o.delivery_partner_id = dp.id';
    } else {
      const reqBizCheck = business_id || req.query.businessId;
      const preBizId = (req.user && req.user.business_id)
        ? String(req.user.business_id).trim()
        : (reqBizCheck ? String(reqBizCheck).trim() : (req.headers && req.headers['x-business-id'] ? String(req.headers['x-business-id']).trim() : null));
      const ordConds = [];
      const txConds = [];
      if (preBizId && preBizId !== 'all') {
        ordConds.push('business_id = ?');
        fromParams.push(preBizId);
        txConds.push('t.business_id = ?');
      }
      ordConds.push(ordLocFilter.clause);
      fromParams.push(...ordLocFilter.params);

      if (preBizId && preBizId !== 'all') {
        fromParams.push(preBizId);
      }
      txConds.push(txLocFilter.clause);
      txConds.push('NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)');
      fromParams.push(...txLocFilter.params);

      const ordSubWhere = ` WHERE ${ordConds.join(' AND ')}`;
      const txSubWhere = ` WHERE ${txConds.join(' AND ')}`;
      fromClause = `FROM (SELECT * FROM orders${ordSubWhere} UNION ALL SELECT t.* FROM transactions t${txSubWhere}) o LEFT JOIN customers c ON o.customer_id = c.id LEFT JOIN delivery_partners dp ON o.delivery_partner_id = dp.id`;
    }

    let sql = `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone, c.credits AS customer_credits, c.points AS customer_points,
                 dp.name AS delivery_partner_name, dp.phone AS delivery_partner_phone
                 ${fromClause}`;
    let countSql = `SELECT COUNT(*) as total ${fromClause}`;
    const whereClauses = [outerLocFilter.clause];
    const params = [...outerLocFilter.params];

    const reqBizId = business_id || req.query.businessId;
    const resolvedBizId = (req.user && req.user.business_id)
      ? String(req.user.business_id).trim()
      : (reqBizId ? String(reqBizId).trim() : (req.headers && req.headers['x-business-id'] ? String(req.headers['x-business-id']).trim() : null));

    if (resolvedBizId && resolvedBizId !== 'all') {
      whereClauses.push('o.business_id = ?');
      params.push(resolvedBizId);
    }

    // Filter by order source / channel
    const sourceFilter = order_source || channel || req.query.orderSource;
    if (sourceFilter) {
      if (sourceFilter.toLowerCase() === 'smart ordering' || sourceFilter.toLowerCase() === 'smart_ordering') {
        whereClauses.push('(o.order_source = "Smart Ordering" OR o.terminal_name = "Smart Ordering" OR o.terminal_type = "SmartOrdering")');
      } else {
        whereClauses.push('o.order_source = ?');
        params.push(sourceFilter);
      }
    }

    if (status === 'ongoing') {
      whereClauses.push("o.order_status IN ('Pending', 'KitchenIn')");
    } else if (status && VALID_STATUSES.includes(status)) {
      const matchStatus = (status === 'Canceled') ? 'Cancelled' : status;
      whereClauses.push('(o.order_status = ? OR (o.order_status = "Cancelled" AND ? = "Canceled"))');
      params.push(matchStatus, status);
    }

    if (floor_id && !isNaN(parseInt(floor_id, 10))) {
      whereClauses.push('o.floor_id = ?');
      params.push(parseInt(floor_id, 10));
    }

    if (table_id && !isNaN(parseInt(table_id, 10))) {
      whereClauses.push('o.table_id = ?');
      params.push(parseInt(table_id, 10));
    }

    if (order_type && VALID_TYPES.includes(order_type)) {
      whereClauses.push('o.order_type = ?');
      params.push(order_type);
    }

    // Which station rang the order.
    if (terminal_type && VALID_TERMINAL_TYPES.includes(terminal_type)) {
      whereClauses.push('o.terminal_type = ?');
      params.push(terminal_type);
    }

    const startVal = start_time || req.query.startTime || start_date || req.query.startDate;
    if (startVal) {
      const cleanStart = String(startVal).replace('T', ' ').replace('Z', '').split('.')[0];
      whereClauses.push('o.created_at >= ?');
      params.push(cleanStart.length === 10 ? `${cleanStart} 00:00:00` : cleanStart);
    }

    const endVal = end_time || req.query.endTime || end_date || req.query.endDate;
    if (endVal) {
      const cleanEnd = String(endVal).replace('T', ' ').replace('Z', '').split('.')[0];
      whereClauses.push('o.created_at <= ?');
      params.push(cleanEnd.length === 10 ? `${cleanEnd} 23:59:59` : cleanEnd);
    }

    if (req.query.customer_id && !isNaN(parseInt(req.query.customer_id, 10))) {
      whereClauses.push('o.customer_id = ?');
      params.push(parseInt(req.query.customer_id, 10));
    }

    if (req.query.search) {
      const s = `%${String(req.query.search).trim()}%`;
      whereClauses.push('(o.order_number LIKE ? OR c.name LIKE ? OR c.phone LIKE ?)');
      params.push(s, s, s);
    }

    if (whereClauses.length > 0) {
      const whereStr = ' WHERE ' + whereClauses.join(' AND ');
      sql += whereStr;
      countSql += whereStr;
    }

    sql += ` ORDER BY o.created_at DESC LIMIT ${limitNum} OFFSET ${offset}`;

    const queryParams = [...fromParams, ...params];
    const [orders] = await db.execute(sql, queryParams);
    const [countRes] = await db.execute(countSql, queryParams);
    const total = countRes[0].total;

    // Fetch line items for each order (enriched with category_id for Printer Group routing)
    for (const ord of orders) {
      const [items] = await db.execute(
        'SELECT oi.*, p.category_id, COALESCE(pl_ov.label_printer_enabled, 0) AS label_printer_enabled FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ? WHERE oi.order_id = ? ORDER BY oi.id ASC',
        [ord.location_id || null, ord.id]
      );
      ord.items = items;
      const parsedSplit = parseSplitPayments(ord.split_payments);
      ord.split_payments = parsedSplit.length > 0 ? parsedSplit : null;
    }

    await attachKitchenSentItems(orders);
    await attachKitchenVoidItems(orders);
    await attachCouponDetails(orders);
    await attachOrderItemModifiersAndCombos(db, orders);
    const listBizId = resolvedBizId && resolvedBizId !== 'all' ? resolvedBizId : (orders[0]?.business_id || null);
    const listLocId = req.locationScope === 'all' ? null : (req.locationId || null);
    const listRoSettings = listBizId ? await getBusinessRoundOffSettings(db, listBizId, listLocId) : null;
    attachRefundSummaries(orders, listRoSettings);
    await attachOrderPointsDetails(orders, db);
    await attachOrderRefundDetails(orders, db);
    for (const ord of orders) {
      stripOrderCommissionFields(ord);
    }

    return res.status(200).json({
      success: true,
      orders,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (error) {
    console.error('getOrders error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// GET /api/orders/pending-train - Lightweight pending & active delivery list for POS train overlay
async function getPendingEmergencyTrainOrders(req, res) {
  try {
    const resolvedBizId =
      req.businessId || (req.user && req.user.business_id) || req.query?.business_id;
    if (!resolvedBizId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const txLocFilter = buildLocationFilterSql('location_id', req);
    const doLocFilter = buildLocationFilterSql('location_id', req);

    const [[txRows], [deliveryRows]] = await Promise.all([
      db.execute(
        `SELECT order_number,
                order_status,
                CASE
                  WHEN order_source = 'Smart Ordering'
                    OR terminal_name = 'Smart Ordering'
                    OR terminal_type = 'SmartOrdering'
                    THEN 'SmartOrdering'
                  ELSE order_type
                END AS order_type
           FROM transactions
          WHERE business_id = ?
            AND ${txLocFilter.clause}
            AND order_status = 'Pending'
            AND order_type NOT IN ('Delivery', 'DineIn')
          ORDER BY created_at DESC, id DESC`,
        [resolvedBizId, ...txLocFilter.params]
      ),
      db.execute(
        `SELECT order_number,
                delivery_status AS order_status,
                'Delivery' AS order_type
           FROM delivery_orders
          WHERE business_id = ?
            AND ${doLocFilter.clause}
            AND delivery_status NOT IN ('Completed', 'Cancelled')
          ORDER BY created_at DESC, id DESC`,
        [resolvedBizId, ...doLocFilter.params]
      ),
    ]);

    let quickSale = 0;
    let smartOrdering = 0;
    let delivery = 0;
    const orders = [];

    for (const row of txRows || []) {
      const orderType = String(row.order_type || 'QuickSale');
      if (orderType === 'SmartOrdering') smartOrdering += 1;
      else quickSale += 1;
      orders.push({
        order_number: String(row.order_number || ''),
        order_status: String(row.order_status || 'Pending'),
        order_type: orderType,
      });
    }

    for (const row of deliveryRows || []) {
      delivery += 1;
      orders.push({
        order_number: String(row.order_number || ''),
        order_status: String(row.order_status || 'Pending'),
        order_type: 'Delivery',
      });
    }

    return res.status(200).json({
      success: true,
      orders,
      counts: {
        quick_sale: quickSale,
        delivery,
        smart_ordering: smartOrdering,
        total: orders.length,
      },
      fetched_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error('getPendingEmergencyTrainOrders error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// GET /api/orders/stats - Summary Counts for Cards
async function getOrderStats(req, res) {
  try {
    const resolvedBizId = req.businessId || (req.user && req.user.business_id) || req.query?.business_id;
    if (!resolvedBizId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const ordLocFilter = buildLocationFilterSql('location_id', req);
    const txLocFilter = buildLocationFilterSql('t.location_id', req);

    const [[ordStats]] = await db.execute(
      `SELECT COUNT(*) AS all_cnt,
              COUNT(CASE WHEN order_status = 'Completed' THEN 1 END) AS comp_cnt,
              COUNT(CASE WHEN order_status IN ('Cancelled', 'Canceled') THEN 1 END) AS canc_cnt
         FROM orders
        WHERE business_id = ? AND ${ordLocFilter.clause}`,
      [resolvedBizId, ...ordLocFilter.params]
    );
    const [[txStats]] = await db.execute(
      `SELECT COUNT(*) AS tx_all_cnt,
              COUNT(CASE WHEN order_status = 'Pending' THEN 1 END) AS pend_cnt,
              COUNT(CASE WHEN order_status = 'KitchenIn' THEN 1 END) AS kit_cnt
         FROM transactions t
        WHERE t.business_id = ? AND ${txLocFilter.clause}
          AND NOT EXISTS (SELECT 1 FROM orders eo WHERE eo.id = t.id)`,
      [resolvedBizId, ...txLocFilter.params]
    );

    const completed = parseInt(ordStats?.comp_cnt, 10) || 0;
    const cancelled = parseInt(ordStats?.canc_cnt, 10) || 0;
    const pending = parseInt(txStats?.pend_cnt, 10) || 0;
    const kitchenIn = parseInt(txStats?.kit_cnt, 10) || 0;
    const all = (parseInt(ordStats?.all_cnt, 10) || 0) + (parseInt(txStats?.tx_all_cnt, 10) || 0);

    return res.status(200).json({
      success: true,
      business_id: resolvedBizId,
      location_id: req.locationScope === 'all' ? 'all' : (req.locationId || null),
      stats: {
        all,
        completed,
        pending,
        cancelled,
        kitchen_in: kitchenIn,
      },
    });
  } catch (error) {
    console.error('getOrderStats error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// DELETE /api/orders/cancelled - Delete all cancelled orders permanently
async function deleteCancelledOrders(req, res) {
  try {
    const resolvedBizId = req.businessId || (req.user && req.user.business_id) || req.query?.business_id;
    if (!resolvedBizId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const locFilter = buildLocationFilterSql('location_id', req);
    const [cancOrd] = await db.execute(
      `SELECT id FROM orders WHERE order_status IN ("Cancelled", "Canceled") AND business_id = ? AND ${locFilter.clause}`,
      [resolvedBizId, ...locFilter.params]
    );
    const [cancTx] = await db.execute(
      `SELECT id FROM transactions WHERE order_status IN ("Cancelled", "Canceled") AND business_id = ? AND ${locFilter.clause}`,
      [resolvedBizId, ...locFilter.params]
    );

    const allIds = [...new Set([...cancOrd.map((o) => o.id), ...cancTx.map((o) => o.id)])];
    if (allIds.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'No canceled orders to delete.',
        deleted_count: 0,
      });
    }

    await db.query('DELETE FROM order_items WHERE order_id IN (?)', [allIds]);
    let affected = 0;
    if (cancOrd.length > 0) {
      const ordIds = cancOrd.map((o) => o.id);
      const [delOrd] = await db.query('DELETE FROM orders WHERE id IN (?) AND business_id = ?', [ordIds, resolvedBizId]);
      affected += delOrd.affectedRows || 0;
    }
    if (cancTx.length > 0) {
      const txIds = cancTx.map((o) => o.id);
      const [delTx] = await db.query('DELETE FROM transactions WHERE id IN (?) AND business_id = ?', [txIds, resolvedBizId]);
      affected += delTx.affectedRows || 0;
    }

    return res.status(200).json({
      success: true,
      message: `Permanently deleted ${affected} canceled orders.`,
      deleted_count: affected,
    });
  } catch (error) {
    console.error('deleteCancelledOrders error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// DELETE /api/orders/:id - Permanently delete an individual sale record (normal or refunded)
async function deleteOrderById(req, res) {
  let conn;
  try {
    const { id } = req.params;
    const orderId = parseInt(id, 10);
    if (isNaN(orderId) || orderId <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid order ID.',
      });
    }

    const reqBiz = req.query.business_id || req.query.businessId || req.body?.business_id || req.body?.businessId || req.headers['x-business-id'];
    const businessId = (reqBiz ? String(reqBiz).trim() : null)
      || (req.user?.business_id ? String(req.user.business_id).trim() : null)
      || (req.businessId ? String(req.businessId).trim() : null);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    let sourceTable = 'transactions';
    let [rows] = await db.execute('SELECT * FROM transactions WHERE id = ? AND business_id = ?', [orderId, businessId]);
    if (rows.length === 0) {
      const [txById] = await db.execute('SELECT * FROM transactions WHERE id = ?', [orderId]);
      if (txById.length > 0) {
        const orderBiz = String(txById[0].business_id || '').trim();
        const checkBiz = String(businessId).trim();
        if (!orderBiz || orderBiz === checkBiz) {
          rows = txById;
        }
      }
    }
    if (rows.length === 0) {
      sourceTable = 'orders';
      [rows] = await db.execute('SELECT * FROM orders WHERE id = ? AND business_id = ?', [orderId, businessId]);
      if (rows.length === 0) {
        const [orderById] = await db.execute('SELECT * FROM orders WHERE id = ?', [orderId]);
        if (orderById.length > 0) {
          const orderBiz = String(orderById[0].business_id || '').trim();
          const checkBiz = String(businessId).trim();
          if (!orderBiz || orderBiz === checkBiz) {
            rows = orderById;
          }
        }
      }
    }
    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Order not found.',
      });
    }

    const order = rows[0];
    if (!authorizeOrderReadLocation(order.location_id, req)) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to delete an order from another location.',
      });
    }
    const actualBusinessId = order.business_id || businessId;
    order.pax = parseInt(order.pax || (order.order_type === 'DineIn' ? 1 : 0), 10);

    conn = await db.getConnection();
    await conn.beginTransaction();

    let resolvedDeleteLocId = order.location_id || req.locationId || null;
    if (!resolvedDeleteLocId && order.table_id) {
      try {
        const [tblLocRows] = await conn.execute('SELECT location_id FROM tables WHERE id = ? LIMIT 1', [order.table_id]);
        if (tblLocRows[0]?.location_id) resolvedDeleteLocId = tblLocRows[0].location_id;
      } catch (_) { }
    }

    // Restore any active un-restored stock before permanently removing order
    let updatedStocksOnDelete = [];
    if (order.order_status !== 'Cancelled' && order.refund_status !== 'Fully Refunded') {
      const [deleteItemRows] = await conn.execute(
        `SELECT id AS order_item_id, product_id, variation_id, quantity,
                COALESCE(refunded_quantity, 0) AS refunded_quantity,
                COALESCE(restored_quantity, 0) AS restored_quantity
         FROM order_items
         WHERE order_id = ? AND product_id IS NOT NULL
         FOR UPDATE`,
        [orderId]
      );
      const restorableItems = [];
      for (const it of deleteItemRows) {
        const rem = Math.max(
          0,
          (parseInt(it.quantity, 10) || 0) -
          (parseInt(it.refunded_quantity, 10) || 0) -
          (parseInt(it.restored_quantity, 10) || 0)
        );
        if (rem > 0) {
          restorableItems.push({
            order_item_id: it.order_item_id,
            product_id: it.product_id,
            variation_id: it.variation_id || null,
            quantity: rem,
          });
        }
      }
      if (restorableItems.length > 0 && resolvedDeleteLocId) {
        updatedStocksOnDelete = await stockService.restoreOrderStock(conn, {
          businessId: actualBusinessId,
          locationId: resolvedDeleteLocId,
          items: restorableItems,
          orderId,
          terminalId: order.terminal_id ?? null,
          userId: req.user?.id ?? null,
          changeType: 'Cancellation',
          notes: `Restocked from Deleted Order #${order.order_number || orderId}`,
          enforceOrderItemCap: true,
        });
      }
    }

    // 1. Delete associated refund records (child table fk without cascade)
    await conn.execute('DELETE FROM order_refunds WHERE order_id = ?', [orderId]);

    // 2. Detach stock movement audit rows from deleted order ID (preserve inventory history)
    await conn.execute('UPDATE stock_movements SET order_id = NULL WHERE order_id = ?', [orderId]);

    // 3. Delete coupon details linked to this sale
    await conn.execute('DELETE FROM sales_coupon_details WHERE sale_id = ?', [orderId]);

    // 4. Delete kitchen items, print batches, and tickets
    await conn.execute('DELETE FROM order_kitchen_items WHERE order_id = ?', [orderId]);
    await conn.execute('DELETE FROM kitchen_print_batches WHERE order_id = ?', [orderId]);
    const [ktRows] = await conn.execute(
      'SELECT id, location_id, kitchen_ticket_status FROM kitchen_tickets WHERE order_id = ?',
      [orderId]
    );
    await conn.execute('DELETE FROM kitchen_tickets WHERE order_id = ?', [orderId]);

    // 5. Delete order line items
    await conn.execute('DELETE FROM order_items WHERE order_id = ?', [orderId]);

    // 6. Delete order payments
    await conn.execute('DELETE FROM order_payments WHERE order_id = ?', [orderId]);

    // 7. Delete the order itself from its owning table (and ensure no leftover copy)
    await conn.execute(`DELETE FROM \`${sourceTable}\` WHERE id = ?`, [orderId]);
    if (sourceTable === 'transactions') {
      await conn.execute('DELETE FROM orders WHERE id = ?', [orderId]);
    } else {
      await conn.execute('DELETE FROM transactions WHERE id = ?', [orderId]);
    }

    if (order.table_id) {
      const [activeCheck] = await conn.execute(
        "SELECT COUNT(*) AS active_cnt FROM transactions WHERE table_id = ? AND id <> ? AND order_status IN ('Pending', 'KitchenIn')",
        [order.table_id, orderId]
      );
      if (activeCheck[0].active_cnt === 0) {
        releasedTableOnDelete = true;
        await conn.execute("UPDATE tables SET status = 'Available' WHERE id = ?", [order.table_id]);
        if (resolvedDeleteLocId) {
          try {
            emitToBusiness(actualBusinessId, 'table.updated', {
              business_id: actualBusinessId,
              location_id: resolvedDeleteLocId,
              table_id: order.table_id,
              status: 'Available',
            });
          } catch (_) { }
        }
      }
    }

    try {
      await expireTokensForOrder({
        orderId,
        businessId: actualBusinessId,
        tableId: order.table_id,
        expireAllForReleasedTable: releasedTableOnDelete,
        runner: conn,
      });
    } catch (qrDelErr) {
      console.warn('dynamic QR expire warning on deleteOrderById:', qrDelErr.message);
    }

    await conn.commit();

    // Broadcast kitchen ticket closed event so KDS / ODS immediately remove the card
    try {
      for (const kt of ktRows) {
        const ktLocId = kt.location_id || resolvedDeleteLocId;
        const closedPayload = {
          ticket_id: kt.id,
          order_id: orderId,
          order_number: order.order_number,
          order_type: order.order_type,
          business_id: actualBusinessId,
          location_id: ktLocId,
          table_id: order.table_id,
          table_name: order.table_name,
          customer_name: order.customer_name,
          kitchen_ticket_status: 'Closed',
          is_voided: true,
        };
        if (ktLocId) {
          emitToBusiness(actualBusinessId, 'kitchen_ticket_closed', closedPayload);
        }
        if (order.table_id) {
          emitToTable(order.table_id, 'kitchen_ticket_closed', closedPayload, actualBusinessId);
        }
      }
    } catch (_) { }

    // Broadcast delete event via sockets if available
    if (resolvedDeleteLocId) {
      try {
        emitToBusiness(actualBusinessId, 'order:deleted', {
          business_id: actualBusinessId,
          location_id: resolvedDeleteLocId,
          orderId,
          orderNumber: order.order_number,
        });
        emitToBusiness(actualBusinessId, 'order:changed', {
          business_id: actualBusinessId,
          location_id: resolvedDeleteLocId,
          action: 'delete',
          orderId,
        });
      } catch (_) { }
    } else {
      console.warn(`[Orders] Skipping delete socket emits for order ${orderId}: missing location_id.`);
    }

    return res.status(200).json({
      success: true,
      message: `Sale #${order.order_number || orderId} has been permanently deleted.`,
      updated_stocks: updatedStocksOnDelete,
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (_) { }
    }
    console.error('deleteOrderById error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete sale record.',
      error: error.message,
    });
  } finally {
    if (conn) conn.release();
  }
}

// PUT /api/orders/:id/status - Update Order Status
async function updateOrderStatus(req, res) {
  let conn;
  try {
    const { id } = req.params;
    const orderIdNum = parseInt(id, 10);
    if (isNaN(orderIdNum) || orderIdNum <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid order ID.',
      });
    }

    let { order_status, payment_method, split_payments, pax } = req.body;
    const parsedUpdatePax = (pax != null && !isNaN(parseInt(pax, 10)) && parseInt(pax, 10) > 0)
      ? parseInt(pax, 10)
      : 0;

    if (!order_status || !VALID_STATUSES.includes(order_status)) {
      return res.status(400).json({
        success: false,
        message: `Valid order_status required: ${VALID_STATUSES.join(', ')}.`,
      });
    }

    if (order_status === 'Canceled') order_status = 'Cancelled';

    conn = await db.getConnection();
    await conn.beginTransaction();

    const foundSource = await findOrderAcrossTables(conn, orderIdNum, { forUpdate: true });
    if (!foundSource) {
      await conn.rollback();
      return res.status(404).json({
        success: false,
        message: 'Order not found.',
      });
    }

    const sourceTable = foundSource.table;
    const orderRow = foundSource.row;
    const reqUserBiz = req.user && req.user.business_id ? String(req.user.business_id).trim() : '';
    const orderRowBiz = orderRow.business_id ? String(orderRow.business_id).trim() : '';
    if (reqUserBiz && orderRowBiz && reqUserBiz !== orderRowBiz) {
      await conn.rollback();
      return res.status(403).json({
        success: false,
        message: 'Order does not belong to the authenticated business.',
      });
    }
    const orderBusinessId = String(
      orderRowBiz || reqUserBiz || req.body?.business_id || req.headers['x-business-id'] || ''
    ).trim();
    if (!orderBusinessId) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Order is missing business_id.',
      });
    }

    const reqTermIdRaw = req.body?.terminal_id || req.headers['x-terminal-id'];
    const reqTermIdParsed = parseTerminalId(reqTermIdRaw);
    const actingTermOnUpdate = reqTermIdParsed
      ? await resolveTerminal(reqTermIdParsed, orderBusinessId, conn)
      : null;

    const orderLocCheck = await resolveOrderLocation(req, orderBusinessId, conn, {
      terminalRow: actingTermOnUpdate,
      existingOrderRow: orderRow,
      requireActive: false,
    });
    if (!orderLocCheck.valid) {
      await conn.rollback();
      return res.status(orderLocCheck.statusCode || 400).json({
        success: false,
        message: orderLocCheck.message,
      });
    }
    const orderLocationId = orderLocCheck.locationId;

    let nextPaymentMethod = null;
    if (payment_method !== undefined && String(payment_method).trim() !== '') {
      const resolvedPayment = await resolvePaymentMethod(payment_method, {
        channel: 'POS',
        strict: order_status === 'Completed',
        runner: conn,
        businessId: orderBusinessId,
        locationId: orderLocationId,
      });
      if (!resolvedPayment.ok) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: resolvedPayment.message,
        });
      }
      nextPaymentMethod = resolvedPayment.name;
    }

    // Terminal-based product synchronization guard on status transitions
    // (e.g., Dine-In Complete Order, KitchenIn, or Pending confirmation).
    if (order_status !== 'Cancelled' && reqTermIdParsed) {
      const syncStatus = await getPendingSyncForTerminal(
        actingTermOnUpdate?.id ?? reqTermIdParsed,
        orderBusinessId,
        conn
      );
      if (syncStatus.sync_required) {
        await conn.rollback();
        return res.status(409).json({
          success: false,
          code: 'PRODUCT_SYNC_REQUIRED',
          sync_required: true,
          terminal_id: actingTermOnUpdate?.id ?? reqTermIdParsed,
          pending_count: syncStatus.pending_count,
          pending_product_ids: syncStatus.pending_product_ids,
          pending_modifier_ids: syncStatus.pending_modifier_ids || [],
          pending_modifier_set_ids: syncStatus.pending_modifier_set_ids || [],
          message:
            'Some products have been updated in the Admin Panel. Please synchronize the latest product information before proceeding with payment.',
        });
      }
    }
    const actingTermType = actingTermOnUpdate?.terminal_type ?? null;
    const isPosTerminalUpdate = actingTermType === 'Primary' || actingTermType === 'Sub';

    let attachShiftId = orderRow.cash_shift_id;
    if (order_status !== 'Cancelled') {
      const clientShiftId = req.body?.shift_id ? parseInt(req.body.shift_id, 10) : null;
      let openShiftId = null;
      if (clientShiftId && clientShiftId > 0) {
        const cached = getActiveShiftFromCache(orderBusinessId, orderLocationId);
        if (cached && cached === clientShiftId) {
          openShiftId = clientShiftId;
        }
      }
      if (!openShiftId) {
        openShiftId = await findOpenCashShiftId(orderBusinessId, conn, orderLocationId);
      }

      // Block POS terminals from moving orders into Pending / KitchenIn / Completed
      // while the Cash Register shift is Closed.
      if (isPosTerminalUpdate && !openShiftId) {
        await conn.rollback();
        return res.status(400).json(buildRegisterClosedError(actingTermType));
      }

      if (order_status === 'Completed' && orderRow.order_status !== 'Completed') {
        let needsActiveShift = !attachShiftId;
        if (attachShiftId) {
          const activeShift = getActiveShiftFromCache(orderBusinessId, orderLocationId);
          if (activeShift && activeShift === attachShiftId) {
            needsActiveShift = false;
          } else {
            const [linkedShifts] = await conn.execute(
              'SELECT status, location_id FROM cash_shifts WHERE id = ? LIMIT 1',
              [attachShiftId]
            );
            if (
              linkedShifts.length === 0 ||
              linkedShifts[0].status !== 'Open' ||
              (linkedShifts[0].location_id && Number(linkedShifts[0].location_id) !== orderLocationId)
            ) {
              needsActiveShift = true;
            }
          }
        }
        if (needsActiveShift && openShiftId) {
          attachShiftId = openShiftId;
        }
      } else if (!attachShiftId && openShiftId) {
        attachShiftId = openShiftId;
      }
    }

    const wasCompleted = orderRow.order_status === 'Completed';
    const isCompletingNow = order_status === 'Completed' && !wasCompleted;

    // Default to stored financial columns unless recalculated below
    let nextSubtotal = round2(orderRow.subtotal);
    let nextDiscountType = orderRow.discount_type || 'none';
    let nextDiscountValue = round2(orderRow.discount_value);
    let nextDiscountAmount = round2(orderRow.discount_amount);
    const nextTaxPct = orderRow.tax_percentage != null ? round2(orderRow.tax_percentage) : 0.0;
    let nextTaxAmount = round2(orderRow.tax_amount);
    let nextGrandTotal = round2(orderRow.grand_total);
    let nextAppliedCouponId = orderRow.applied_coupon_id || null;
    let nextAppliedCouponCode = orderRow.applied_coupon_code || null;
    let nextCouponDiscountAmount = round2(orderRow.coupon_discount_amount);
    let nextCouponBeforeGstAmount = round2(orderRow.coupon_before_gst_amount);
    let nextCouponAfterGstAmount = round2(orderRow.coupon_after_gst_amount);
    let nextCouponDeductionMode = orderRow.coupon_deduction_mode || null;
    const parsedExistingCouponsJson = parseJsonField(orderRow.applied_coupons_json, null);
    let nextAppliedCouponsJson =
      Array.isArray(parsedExistingCouponsJson) && parsedExistingCouponsJson.length > 0
        ? JSON.stringify(parsedExistingCouponsJson)
        : null;
    let couponDetails = null;
    let couponDetailsList = [];
    let deferredRedeemCoupons = null;
    let nextItemTaxBreakdowns = null;
    let nextTaxGroupId = orderRow.tax_group_id ?? null;
    let nextTaxGroupName = orderRow.tax_group_name ?? null;
    let nextTaxPercentage = orderRow.tax_percentage != null ? round2(orderRow.tax_percentage) : 0.0;
    let nextTaxBreakdownJson = orderRow.tax_breakdown
      ? (typeof orderRow.tax_breakdown === 'string' ? orderRow.tax_breakdown : JSON.stringify(orderRow.tax_breakdown))
      : null;

    if (!wasCompleted && order_status !== 'Cancelled') {
      const [orderItemRows] = await conn.execute(
        'SELECT id, product_id, quantity, price, total, tax_breakdown FROM order_items WHERE order_id = ? ORDER BY id ASC',
        [orderIdNum]
      );
      const itemCalcInputs = orderItemRows.map((oi) => ({
        id: oi.id,
        product_id: oi.product_id,
        quantity: oi.quantity,
        price: oi.price,
        total: oi.total,
      }));

      const hasItems = orderItemRows.length > 0;
      const effectiveSubtotal = hasItems
        ? orderItemRows.reduce((sum, it) => {
          const p = Math.max(0, parseFloat(it.price) || 0);
          const q = parseInt(it.quantity, 10) || 1;
          return round2(sum + round2(p * q));
        }, 0)
        : nextSubtotal;
      const effectiveTotalQty = hasItems
        ? orderItemRows.reduce((sum, it) => sum + (parseInt(it.quantity, 10) || 0), 0)
        : 1;

      const hasDiscountOverride =
        req.body?.discount_type !== undefined || req.body?.discount_value !== undefined;
      if (hasDiscountOverride) {
        const rawDt = typeof req.body.discount_type === 'string'
          ? req.body.discount_type.trim().toLowerCase()
          : 'none';
        nextDiscountType = (rawDt === 'fixed' || rawDt === 'percentage') ? rawDt : 'none';
        const parsedDv = parseFloat(req.body.discount_value);
        nextDiscountValue = Number.isFinite(parsedDv) && parsedDv > 0 ? round2(parsedDv) : 0;
        if (nextDiscountType === 'percentage' && nextDiscountValue > 100) {
          await conn.rollback();
          return res.status(400).json({
            success: false,
            message: 'Discount percentage cannot exceed 100%.',
          });
        }
        nextDiscountAmount = computeNormalDiscount(effectiveSubtotal, nextDiscountType, nextDiscountValue);
      } else if (nextDiscountType === 'fixed' || nextDiscountType === 'percentage') {
        nextDiscountAmount = nextDiscountValue > 0
          ? computeNormalDiscount(effectiveSubtotal, nextDiscountType, nextDiscountValue)
          : round2(Math.min(effectiveSubtotal, Math.max(0, nextDiscountAmount)));
      } else {
        nextDiscountAmount = 0;
      }

      const removeCouponFlag = req.body?.remove_coupon === true;
      const hasCouponsArrayInBody = Array.isArray(req.body?.coupons);
      const hasSingleCouponInBody =
        (req.body?.coupon_code !== undefined &&
          req.body?.coupon_code !== null &&
          String(req.body.coupon_code).trim() !== '') ||
        (req.body?.coupon_id !== undefined &&
          req.body?.coupon_id !== null &&
          String(req.body.coupon_id).trim() !== '');
      const hasCouponInBody = hasCouponsArrayInBody || hasSingleCouponInBody;

      let couponInputsToValidate = [];
      if (!removeCouponFlag) {
        if (hasCouponsArrayInBody) {
          couponInputsToValidate = req.body.coupons;
        } else if (hasSingleCouponInBody) {
          couponInputsToValidate = [
            {
              coupon_id: req.body.coupon_id,
              coupon_code: req.body.coupon_code,
              quantity: parseInt(req.body.coupon_quantity, 10) || 1,
            },
          ];
        } else if (Array.isArray(parsedExistingCouponsJson) && parsedExistingCouponsJson.length > 0) {
          couponInputsToValidate = parsedExistingCouponsJson;
        } else if (nextAppliedCouponId || nextAppliedCouponCode) {
          couponInputsToValidate = [
            {
              coupon_id: nextAppliedCouponId,
              coupon_code: nextAppliedCouponCode,
              quantity: 1,
            },
          ];
        }
      }

      let appliedCouponEntries = [];
      if (couponInputsToValidate.length > 0) {
        const validation = await validateCouponsForCart({
          runner: conn,
          businessId: orderBusinessId,
          locationId: orderLocationId,
          couponsInput: couponInputsToValidate,
          subtotal: effectiveSubtotal,
          totalQuantity: effectiveTotalQty,
          normalDiscountAmount: nextDiscountAmount,
          lockForUpdate: isCompletingNow,
        });
        if (!validation.ok) {
          await conn.rollback();
          return res.status(validation.statusCode || 400).json(buildCouponFailurePayload(validation));
        }
        appliedCouponEntries = validation.appliedCoupons || [];
      }

      const shouldRecalculateTotals =
        hasItems || hasDiscountOverride || hasCouponInBody || removeCouponFlag || appliedCouponEntries.length > 0;

      let computedAppliedCoupons = appliedCouponEntries;
      if (shouldRecalculateTotals) {
        const updateBizTaxCfg = await getBusinessTaxConfig(conn, orderBusinessId, {
          overrideTaxGroupId: orderRow.tax_group_id != null ? orderRow.tax_group_id : undefined,
          locationId: orderLocationId,
        });
        let taxGroupForCalc = updateBizTaxCfg.activeTaxGroup;
        if (!taxGroupForCalc && orderRow.tax_group_id != null) {
          const prevBreakdown = parseJsonField(orderRow.tax_breakdown, []);
          if (Array.isArray(prevBreakdown) && prevBreakdown.length > 0) {
            taxGroupForCalc = {
              id: orderRow.tax_group_id,
              name: orderRow.tax_group_name || 'Tax Group',
              taxes: prevBreakdown,
            };
          }
        }
        const {
          featureState: updateProductTaxState,
          items: enrichedUpdateItems,
        } = hasItems
            ? await enrichItemsWithProductTax(conn, orderBusinessId, orderLocationId, itemCalcInputs, {
              existingItemSnapshotsByKey: new Map(
                orderItemRows.map((oi) => [Number(oi.id), oi.tax_breakdown])
              ),
            })
            : { featureState: { product_based_tax_enabled: false }, items: [] };
        const hasPreservedProductWise = enrichedUpdateItems.some((it) => it.product_tax_enabled);
        let fallbackPctForCalc = nextTaxPct;
        if (hasPreservedProductWise || updateProductTaxState.product_based_tax_enabled) {
          const prevOrdBreakdown = parseJsonField(orderRow.tax_breakdown, []);
          const prevOverallComp = Array.isArray(prevOrdBreakdown)
            ? prevOrdBreakdown.find((c) => c && c.tax_source === 'overall')
            : null;
          if (prevOverallComp && Number.isFinite(Number(prevOverallComp.percentage))) {
            fallbackPctForCalc = Number(prevOverallComp.percentage);
          } else {
            fallbackPctForCalc = updateBizTaxCfg.fallbackTaxPercentage;
          }
        }
        const totals = computeOrderTotals({
          subtotal: effectiveSubtotal,
          normalDiscountType: nextDiscountType,
          normalDiscountValue: nextDiscountValue,
          normalDiscountAmountOverride: nextDiscountAmount,
          taxPercentage: fallbackPctForCalc,
          taxGroup: taxGroupForCalc,
          coupons: appliedCouponEntries,
          items: hasItems ? enrichedUpdateItems : null,
          productBasedTaxEnabled:
            updateProductTaxState.product_based_tax_enabled || hasPreservedProductWise,
        });
        nextSubtotal = totals.subtotal;
        nextDiscountAmount = totals.normal_discount_amount;
        nextTaxGroupId = totals.tax_group_id ?? null;
        nextTaxGroupName = totals.tax_group_name ?? null;
        nextTaxPercentage = totals.tax_percentage;
        nextTaxAmount = totals.tax_amount;
        nextTaxBreakdownJson =
          Array.isArray(totals.tax_breakdown) && totals.tax_breakdown.length > 0
            ? JSON.stringify(totals.tax_breakdown)
            : null;
        nextItemTaxBreakdowns = Array.isArray(totals.item_tax_breakdowns) ? totals.item_tax_breakdowns : null;
        nextGrandTotal = totals.grand_total;
        nextCouponDiscountAmount = totals.coupon_discount_amount;
        nextCouponBeforeGstAmount = totals.coupon_before_gst_amount || 0;
        nextCouponAfterGstAmount = totals.coupon_after_gst_amount || 0;
        nextCouponDeductionMode = totals.deduction_mode;
        computedAppliedCoupons = totals.applied_coupons || [];
        nextAppliedCouponsJson = serializeAppliedCouponsJson(computedAppliedCoupons);
      }

      if (appliedCouponEntries.length > 0) {
        const primaryCoupon = appliedCouponEntries[0]?.coupon || null;
        nextAppliedCouponId = primaryCoupon ? primaryCoupon.id : null;
        nextAppliedCouponCode = primaryCoupon ? primaryCoupon.coupon_code : null;
      } else if (removeCouponFlag || hasCouponsArrayInBody) {
        nextAppliedCouponId = null;
        nextAppliedCouponCode = null;
        nextCouponDiscountAmount = 0;
        nextCouponBeforeGstAmount = 0;
        nextCouponAfterGstAmount = 0;
        nextCouponDeductionMode = null;
        nextAppliedCouponsJson = null;
      }

      if (isCompletingNow && appliedCouponEntries.length > 0) {
        deferredRedeemCoupons = computedAppliedCoupons;
      } else if (appliedCouponEntries.length > 0) {
        couponDetailsList = buildStagedCouponListFromValidated(
          {
            id: orderIdNum,
            business_id: orderBusinessId,
          },
          computedAppliedCoupons
        );
        couponDetails = couponDetailsList[0] || null;
      }
    }

    let origAmount = nextGrandTotal;
    let roundOffAmount = 0.0;
    let payableAmount = nextGrandTotal;
    let updateRoEnabledFlag = orderRow.round_off_enabled ?? null;
    let updateRoTypeVal = orderRow.round_off_type ?? null;
    let updateRoStepVal = orderRow.round_off_value ?? null;

    if (order_status === 'Completed') {
      const roundOffSettings = await getBusinessRoundOffSettings(conn, orderBusinessId, orderLocationId);
      updateRoEnabledFlag = roundOffSettings.enabled ? 1 : 0;
      updateRoTypeVal = roundOffSettings.enabled ? (roundOffSettings.type || 'Round Up') : null;
      updateRoStepVal = roundOffSettings.enabled ? (parseFloat(roundOffSettings.value) || 0.05) : null;
      const ro = computeRoundOff(origAmount, roundOffSettings);
      origAmount = ro.original_amount;
      roundOffAmount = ro.round_off_amount;
      payableAmount = ro.payable_amount;
      if (roundOffSettings.enabled) {
        nextGrandTotal = payableAmount;
      }
    }

    let resolvedUpdateCustomerId = null;
    if (req.body?.customer_id !== undefined || req.body?.customer_name !== undefined || req.body?.customer_phone !== undefined) {
      const resolvedCustomer = await resolveCustomerRecord(conn, {
        customerId: req.body?.customer_id,
        customerName: req.body?.customer_name,
        customerPhone: req.body?.customer_phone,
        businessId: orderBusinessId,
        locationId: orderLocationId,
        isGuest: Boolean(req.body?.is_guest),
      });
      resolvedUpdateCustomerId = resolvedCustomer.customerId;
    }

    let finalUpdateCustomerCredits = null;
    const targetCustId = resolvedUpdateCustomerId || orderRow.customer_id;

    const hasExplicitSplitInBody = split_payments !== undefined;
    const hasExplicitMethodInBody = payment_method !== undefined && String(payment_method).trim() !== '';

    let rawSplitToValidate = null;
    let paymentMethodToValidate = null;

    if (hasExplicitSplitInBody) {
      rawSplitToValidate = split_payments;
      paymentMethodToValidate = nextPaymentMethod || 'Split';
    } else if (hasExplicitMethodInBody) {
      paymentMethodToValidate = nextPaymentMethod;
      rawSplitToValidate = (nextPaymentMethod === 'Split') ? orderRow.split_payments : null;
    } else {
      rawSplitToValidate = orderRow.split_payments;
      paymentMethodToValidate = rawSplitToValidate ? 'Split' : (orderRow.payment_method || 'Cash');
    }

    const paymentValidation = await validateOrderPayments(conn, {
      businessId: orderBusinessId,
      locationId: orderLocationId,
      paymentMethod: paymentMethodToValidate,
      rawSplitPayments: rawSplitToValidate,
      payableAmount,
      customerId: targetCustId,
      status: order_status,
      shouldSettleBalances: isCompletingNow,
      rawPointsUsed: req.body?.points_used ?? req.body?.points_redeemed ?? req.body?.points,
      channel: 'POS',
    });
    if (!paymentValidation.ok) {
      await conn.rollback();
      return res.status(paymentValidation.statusCode || 400).json({
        success: false,
        message: paymentValidation.message,
      });
    }

    const effectivePaymentMethod = paymentValidation.paymentMethod;
    const splitLines = paymentValidation.splitLines;
    const splitJson = paymentValidation.splitJson;
    if (paymentValidation.customerCredits != null) {
      finalUpdateCustomerCredits = paymentValidation.customerCredits;
    }
    let finalUpdateCustomerPoints = paymentValidation.customerPoints;
    const finalPointsRedeemed = paymentValidation.pointsRedeemed || 0;
    let finalPointsEarned = 0;

    const resolvedTaxGroupIdVal = typeof nextTaxGroupId !== 'undefined' ? nextTaxGroupId : (orderRow.tax_group_id ?? null);
    const resolvedTaxGroupNameVal = typeof nextTaxGroupName !== 'undefined' ? nextTaxGroupName : (orderRow.tax_group_name ?? null);
    const resolvedTaxPctVal = typeof nextTaxPercentage === 'number' ? nextTaxPercentage : nextTaxPct;
    const resolvedTaxBreakdownVal = typeof nextTaxBreakdownJson !== 'undefined'
      ? nextTaxBreakdownJson
      : (orderRow.tax_breakdown ? (typeof orderRow.tax_breakdown === 'string' ? orderRow.tax_breakdown : JSON.stringify(orderRow.tax_breakdown)) : null);

    const shouldTransferToOrders =
      sourceTable === 'transactions' && (order_status === 'Completed' || order_status === 'Cancelled');
    const destTable = shouldTransferToOrders ? 'orders' : sourceTable;

    if (shouldTransferToOrders) {
      await transferTransactionToOrders(conn, orderRow, {
        location_id: orderRow.location_id ?? orderLocationId,
        order_status,
        payment_status: order_status === 'Completed' ? 'Paid' : 'Cancelled',
        payment_method: effectivePaymentMethod,
        split_payments: splitJson,
        pax: parsedUpdatePax > 0 ? parsedUpdatePax : orderRow.pax,
        customer_id: resolvedUpdateCustomerId ?? orderRow.customer_id,
        cash_shift_id: attachShiftId ?? orderRow.cash_shift_id,
        subtotal: nextSubtotal,
        discount_type: nextDiscountType,
        discount_value: nextDiscountValue,
        discount_amount: nextDiscountAmount,
        tax_group_id: resolvedTaxGroupIdVal,
        tax_group_name: resolvedTaxGroupNameVal,
        tax_percentage: resolvedTaxPctVal,
        tax_amount: nextTaxAmount,
        tax_breakdown: resolvedTaxBreakdownVal,
        grand_total: nextGrandTotal,
        original_amount: origAmount,
        round_off_amount: roundOffAmount,
        payable_amount: payableAmount,
        round_off_enabled: updateRoEnabledFlag,
        round_off_type: updateRoTypeVal,
        round_off_value: updateRoStepVal,
        applied_coupon_id: nextAppliedCouponId,
        applied_coupon_code: nextAppliedCouponCode,
        coupon_discount_amount: nextCouponDiscountAmount,
        coupon_before_gst_amount: nextCouponBeforeGstAmount,
        coupon_after_gst_amount: nextCouponAfterGstAmount,
        coupon_deduction_mode: nextCouponDeductionMode,
        applied_coupons_json: nextAppliedCouponsJson,
        terminal_id: orderRow.terminal_id ?? (actingTermOnUpdate?.id ?? null),
        terminal_name: orderRow.terminal_name ?? (actingTermOnUpdate?.terminal_name ?? null),
        terminal_type: orderRow.terminal_type ?? (actingTermOnUpdate?.terminal_type ?? null),
        user_id: orderRow.user_id ?? (req.user?.id ?? null),
        username: orderRow.username ?? (req.user?.username ?? null),
        revision_number: (parseInt(orderRow.revision_number, 10) || 1) + 1,
        last_terminal_id: actingTermOnUpdate?.id ?? reqTermIdParsed ?? orderRow.last_terminal_id ?? null,
        last_terminal_name: actingTermOnUpdate?.terminal_name ?? orderRow.last_terminal_name ?? null,
      });
    } else {
      await conn.execute(
        `UPDATE \`${destTable}\`
            SET order_status = ?,
                location_id = COALESCE(location_id, ?),
                payment_method = ?,
                split_payments = ?,
                pax = CASE WHEN ? > 0 THEN ? ELSE pax END,
                customer_id = COALESCE(?, customer_id),
                cash_shift_id = COALESCE(?, cash_shift_id),
                subtotal = ?,
                discount_type = ?,
                discount_value = ?,
                discount_amount = ?,
                tax_group_id = ?,
                tax_group_name = ?,
                tax_percentage = ?,
                tax_amount = ?,
                tax_breakdown = ?,
                grand_total = ?,
                original_amount = ?,
                round_off_amount = ?,
                payable_amount = ?,
                round_off_enabled = ?,
                round_off_type = ?,
                round_off_value = ?,
                applied_coupon_id = ?,
                applied_coupon_code = ?,
                coupon_discount_amount = ?,
                coupon_before_gst_amount = ?,
                coupon_after_gst_amount = ?,
                coupon_deduction_mode = ?,
                applied_coupons_json = ?,
                terminal_id = COALESCE(terminal_id, ?),
                terminal_name = COALESCE(terminal_name, ?),
                terminal_type = COALESCE(terminal_type, ?),
                revision_number = COALESCE(revision_number, 1) + 1,
                last_terminal_id = COALESCE(?, last_terminal_id),
                last_terminal_name = COALESCE(?, last_terminal_name)
          WHERE id = ?`,
        [
          order_status,
          orderLocationId,
          effectivePaymentMethod,
          splitJson,
          parsedUpdatePax,
          parsedUpdatePax,
          resolvedUpdateCustomerId,
          attachShiftId,
          nextSubtotal,
          nextDiscountType,
          nextDiscountValue,
          nextDiscountAmount,
          resolvedTaxGroupIdVal,
          resolvedTaxGroupNameVal,
          resolvedTaxPctVal,
          nextTaxAmount,
          resolvedTaxBreakdownVal,
          nextGrandTotal,
          origAmount,
          roundOffAmount,
          payableAmount,
          updateRoEnabledFlag,
          updateRoTypeVal,
          updateRoStepVal,
          nextAppliedCouponId,
          nextAppliedCouponCode,
          nextCouponDiscountAmount,
          nextCouponBeforeGstAmount,
          nextCouponAfterGstAmount,
          nextCouponDeductionMode,
          nextAppliedCouponsJson,
          actingTermOnUpdate?.id ?? null,
          actingTermOnUpdate?.terminal_name ?? null,
          actingTermOnUpdate?.terminal_type ?? null,
          actingTermOnUpdate?.id ?? reqTermIdParsed ?? null,
          actingTermOnUpdate?.terminal_name ?? null,
          orderIdNum,
        ]
      );
    }

    if (deferredRedeemCoupons && deferredRedeemCoupons.length > 0) {
      const redeemRes = await redeemAndSnapshotCoupons(conn, {
        orderId: orderIdNum,
        businessId: orderBusinessId,
        locationId: orderLocationId,
        appliedEntries: deferredRedeemCoupons,
      });
      if (!redeemRes.ok) {
        await conn.rollback();
        return res.status(redeemRes.statusCode || 409).json(buildCouponFailurePayload(redeemRes));
      }
      couponDetailsList = redeemRes.snapshots || [];
      couponDetails = redeemRes.snapshot || couponDetailsList[0] || null;
    }

    if (typeof nextItemTaxBreakdowns !== 'undefined' && Array.isArray(nextItemTaxBreakdowns) && !wasCompleted && order_status !== 'Cancelled') {
      const [oiRowsToSync] = await conn.execute('SELECT id FROM order_items WHERE order_id = ? ORDER BY id ASC', [orderIdNum]);
      for (let idx = 0; idx < oiRowsToSync.length && idx < nextItemTaxBreakdowns.length; idx++) {
        const snap = nextItemTaxBreakdowns[idx];
        await conn.execute(
          'UPDATE order_items SET tax_breakdown = ? WHERE id = ?',
          [JSON.stringify(snap), oiRowsToSync[idx].id]
        );
      }
    }

    // Record or clear itemized payment breakdown in order_payments
    if (isCompletingNow) {
      await recordOrderPayments(conn, {
        orderId: orderIdNum,
        orderNumber: orderRow.order_number,
        businessId: orderBusinessId,
        locationId: orderLocationId,
        cashShiftId: attachShiftId,
        terminalId: actingTermOnUpdate?.id ?? orderRow.terminal_id,
        paymentMethod: effectivePaymentMethod,
        splitLines,
        payableAmount,
        pointsRedeemed: finalPointsRedeemed,
      });
    } else if (order_status === 'Cancelled') {
      await conn.execute('DELETE FROM order_payments WHERE order_id = ?', [orderIdNum]);
    }

    // Award customer points upon successful order completion transition (if eligible)
    if (isCompletingNow && targetCustId) {
      const ptsCompletionRes = await applyOrderPointsOnCompletion(conn, {
        businessId: orderBusinessId,
        locationId: orderLocationId,
        customerId: targetCustId,
        orderStatus: order_status,
        isCompletingNow,
        qualifyingAmount: payableAmount,
        paymentMethod: effectivePaymentMethod,
        splitLines,
        prelockedCustomerPoints: paymentValidation.customerPoints,
        pointsConfig: paymentValidation.pointsConfig,
      });
      finalPointsEarned = ptsCompletionRes.pointsEarned;
      finalUpdateCustomerPoints = ptsCompletionRes.customerPoints;
    }

    // Restore stock for non-deleted active items only on initial cancellation
    const stockUpdatesOnStatusChange = [];
    if (order_status === 'Cancelled' && orderRow.order_status !== 'Cancelled') {
      const [orderItemRows] = await conn.execute(
        `SELECT id AS order_item_id, product_id, variation_id, quantity,
                COALESCE(refunded_quantity, 0) AS refunded_quantity,
                COALESCE(restored_quantity, 0) AS restored_quantity
         FROM order_items
         WHERE order_id = ? AND product_id IS NOT NULL
         FOR UPDATE`,
        [orderIdNum]
      );
      const restorableItems = [];
      for (const item of orderItemRows) {
        const qtyRemaining = Math.max(
          0,
          (parseInt(item.quantity, 10) || 0) -
          (parseInt(item.refunded_quantity, 10) || 0) -
          (parseInt(item.restored_quantity, 10) || 0)
        );
        if (qtyRemaining > 0) {
          restorableItems.push({
            order_item_id: item.order_item_id,
            product_id: item.product_id,
            variation_id: item.variation_id || null,
            quantity: qtyRemaining,
          });
        }
      }
      if (restorableItems.length > 0) {
        const restored = await stockService.restoreOrderStock(conn, {
          businessId: orderBusinessId,
          locationId: orderLocationId,
          items: restorableItems,
          orderId: orderIdNum,
          terminalId: actingTermOnUpdate?.id ?? null,
          userId: req.user?.id ?? null,
          changeType: 'Cancellation',
          notes: `Restocked from Cancelled Order #${orderRow.order_number}`,
          enforceOrderItemCap: true,
        });
        stockUpdatesOnStatusChange.push(...restored);
      }
    }

    let commissionResult = null;
    if (isCompletingNow && (await shouldRunOrderCommission(conn, orderBusinessId, req.body, orderLocationId))) {
      commissionResult = await calculateAndPersistOrderCommission(conn, {
        orderId: orderIdNum,
        businessId: orderBusinessId,
        locationId: orderLocationId,
        userId: orderRow.user_id ?? (req.user?.id ?? null),
        username: orderRow.username ?? (req.user?.username ?? null),
        orderTotal: nextGrandTotal,
      });
    }

    await conn.commit();
    conn.release();
    conn = null;

    if (stockUpdatesOnStatusChange.length > 0) {
      try {
        emitToBusiness(orderBusinessId, 'stock.updated', {
          business_id: orderBusinessId,
          location_id: orderLocationId,
          updates: stockUpdatesOnStatusChange,
        });
      } catch (stockEmitErr) {
        console.error('stock broadcast error on cancellation:', stockEmitErr.message);
      }
    }

    // Fetch committed order + coupon snapshot for table reset and socket broadcast
    try {
      const [existingRows] = await db.execute(
        `SELECT o.*,
                c.name AS customer_name,
                c.phone AS customer_phone,
                c.credits AS customer_credits,
                c.points AS customer_points,
                t.print_receipt AS terminal_print_receipt
           FROM \`${destTable}\` o
           LEFT JOIN customers c ON c.id = o.customer_id
           LEFT JOIN terminals t ON t.id = o.terminal_id
          WHERE o.id = ?`,
        [orderIdNum]
      );
      if (existingRows.length > 0) {
        const ord = existingRows[0];
        if (!couponDetails && (!Array.isArray(couponDetailsList) || couponDetailsList.length === 0)) {
          await attachCouponDetails([ord]);
          couponDetailsList = ord.coupon_details_list || [];
          couponDetails = ord.coupon_details || null;
        } else {
          ord.coupon_details_list = couponDetailsList;
          ord.applied_coupons = couponDetailsList;
          ord.coupon_details = couponDetails;
        }
        const bId = String(ord.business_id || orderBusinessId || '').trim();
        // Default true when terminal has no explicit record (legacy orders).
        const printReceipt = ord.terminal_print_receipt === null ? true : ord.terminal_print_receipt === 1;

        // Table session completion teardown & Dynamic QR expiration
        if (order_status === 'Completed' || order_status === 'Cancelled') {
          let releasedTableOnUpdate = false;
          if (ord.order_type === 'DineIn' && ord.table_id) {
            const [activeCheck] = await db.execute(
              "SELECT COUNT(*) AS active_cnt FROM transactions WHERE table_id = ? AND order_type = 'DineIn' AND order_status IN ('Pending', 'KitchenIn') AND id <> ?",
              [ord.table_id, orderIdNum]
            );
            if (activeCheck[0].active_cnt === 0) {
              releasedTableOnUpdate = true;
              const nextTableStatus = order_status === 'Completed' ? 'Completed' : 'Available';
              await db.execute('UPDATE tables SET status = ? WHERE id = ?', [nextTableStatus, ord.table_id]);
              emitToBusiness(bId, 'table.updated', {
                business_id: bId,
                location_id: orderLocationId,
                table_id: ord.table_id,
                status: nextTableStatus,
              });
            }
          }

          try {
            await expireTokensForOrder({
              orderId: orderIdNum,
              businessId: bId,
              tableId: ord.table_id,
              expireAllForReleasedTable: releasedTableOnUpdate,
            });
          } catch (qrExpErr) {
            console.warn('dynamic QR expire warning on updateOrderStatus:', qrExpErr.message);
          }

          if (order_status === 'Cancelled') {
            await closeTicketsForOrder(orderIdNum, bId, ord);
          }
        }

        // When any QuickSale order transitions to KitchenIn or Completed, keep existing
        // ticket creation completely unchanged.
        // When a Dine-In order reaches Completed and `direct_close_ticket` ("Close
        // Kitchen Ticket When Order Is Completed") is ON, close its kitchen tickets
        // automatically in the background (exact same behavior as manual Close Ticket).
        if (order_status === 'Completed') {
          if (ord.order_type === 'DineIn') {
            const rawDirectClose = req.body?.direct_close_ticket;
            let directCloseTicket = true;
            if (rawDirectClose !== undefined && rawDirectClose !== null) {
              directCloseTicket = rawDirectClose === true || rawDirectClose === 'true' || rawDirectClose === 1 || rawDirectClose === '1';
            } else {
              const kdsCfg = await getKdsAndTicketSettings(db, orderBusinessId, orderLocationId);
              directCloseTicket = Boolean(kdsCfg.direct_close_ticket);
            }
            if (directCloseTicket) {
              closeTicketsForOrderInBackground(orderIdNum, bId, ord, { isVoided: false });
            }
          } else {
            const [ticketCheck] = await db.execute(
              'SELECT id FROM kitchen_tickets WHERE order_id = ?',
              [orderIdNum]
            );
            if (ticketCheck.length === 0) {
              const [orderItems] = await db.execute(
                'SELECT * FROM order_items WHERE order_id = ?',
                [orderIdNum]
              );
              await createTicketForOrder({
                orderId: orderIdNum,
                orderNumber: ord.order_number,
                orderType: ord.order_type,
                businessId: ord.business_id,
                locationId: ord.location_id ?? orderLocationId,
                tableId: ord.table_id,
                tableName: ord.table_name,
                customerName: ord.customer_name,
                notes: ord.notes || null,
                items: orderItems,
              });
            }
          }
        } else if (order_status === 'KitchenIn') {
          if (ord.order_type !== 'DineIn') {
            const [ticketCheck] = await db.execute(
              'SELECT id FROM kitchen_tickets WHERE order_id = ?',
              [orderIdNum]
            );
            if (ticketCheck.length === 0) {
              const [orderItems] = await db.execute(
                'SELECT * FROM order_items WHERE order_id = ?',
                [orderIdNum]
              );
              await createTicketForOrder({
                orderId: orderIdNum,
                orderNumber: ord.order_number,
                orderType: ord.order_type,
                businessId: ord.business_id,
                locationId: ord.location_id ?? orderLocationId,
                tableId: ord.table_id,
                tableName: ord.table_name,
                customerName: ord.customer_name,
                notes: ord.notes || null,
                items: orderItems,
              });
            }
          }
        }

        // Determine which terminal performed this update (if passed in request body)
        const reqTermId = req.body?.terminal_id ? parseInt(req.body.terminal_id, 10) : null;
        const actingTerminal = reqTermId ? await resolveTerminal(reqTermId, bId) : null;

        const broadcastTermId = actingTerminal?.id ?? ord.terminal_id;
        const broadcastTermName = actingTerminal?.terminal_name ?? null;
        const broadcastTermType = actingTerminal?.terminal_type ?? ord.terminal_type;
        const broadcastPrintReceipt = actingTerminal
          ? (actingTerminal.print_receipt === 1 || actingTerminal.print_receipt === true)
          : printReceipt;

        const resolvedCustPoints =
          finalUpdateCustomerPoints != null
            ? finalUpdateCustomerPoints
            : (ord.customer_points != null ? parseInt(ord.customer_points, 10) : 0);
        if (!isCompletingNow && order_status === 'Completed') {
          await attachOrderPointsDetails([ord], db);
        } else {
          ord.points_earned = finalPointsEarned;
          ord.points_redeemed = finalPointsRedeemed;
        }

        const eventPayload = {
          business_id: bId,
          location_id: orderLocationId,
          order_id: orderIdNum,
          order_number: ord.order_number,
          table_id: ord.table_id,
          table_name: ord.table_name,
          customer_id: ord.customer_id,
          customer_name: ord.customer_name,
          customer_phone: ord.customer_phone,
          customer_credits: ord.customer_credits != null ? parseFloat(ord.customer_credits) : finalUpdateCustomerCredits,
          customer_points: resolvedCustPoints,
          points_earned: ord.points_earned,
          points_redeemed: ord.points_redeemed,
          payment_method: ord.payment_method,
          split_payments: parseSplitPayments(ord.split_payments),
          order_type: ord.order_type,
          order_status: order_status,
          terminal_id: broadcastTermId,
          terminal_name: broadcastTermName,
          terminal_type: broadcastTermType,
          print_receipt: broadcastPrintReceipt,
          subtotal: nextSubtotal,
          discount_amount: nextDiscountAmount,
          coupon_discount_amount: nextCouponDiscountAmount,
          coupon_before_gst_amount: nextCouponBeforeGstAmount,
          coupon_after_gst_amount: nextCouponAfterGstAmount,
          coupon_deduction_mode: nextCouponDeductionMode,
          applied_coupon_code: nextAppliedCouponCode,
          applied_coupons: couponDetailsList,
          coupon_details_list: couponDetailsList,
          coupon_details: couponDetails,
          tax_amount: nextTaxAmount,
          grand_total: nextGrandTotal,
        };

        emitToBusiness(bId, 'order.updated', eventPayload);

        if (order_status === 'Completed' || order_status === 'Cancelled') {
          emitToBusiness(bId, 'order.completed', eventPayload);

          // Notify patron's Smart Ordering device — table is now free.
          if (ord.table_id) {
            emitToTable(ord.table_id, 'table_order.completed', {
              business_id: bId,
              location_id: orderLocationId,
              order_id: orderIdNum,
              order_number: ord.order_number,
              table_id: ord.table_id,
              order_status: order_status,
              payment_method: ord.payment_method,
              split_payments: parseSplitPayments(ord.split_payments),
            }, bId);
          }
        }
      }
    } catch (notifyErr) {
      console.error('Order status notification failed (non-fatal):', notifyErr.message);
    }

    let responsePointsEarned = finalPointsEarned;
    let responsePointsRedeemed = finalPointsRedeemed;
    let responseCommissionType = commissionResult?.commission_type ?? (orderRow.commission_type ?? null);
    let responseCommissionPct = commissionResult?.commission_percentage ?? (orderRow.commission_percentage != null ? Number(orderRow.commission_percentage) : null);
    let responseCommissionAmt = commissionResult?.commission_amount ?? (orderRow.commission_amount != null ? round2(orderRow.commission_amount) : 0);
    if (!isCompletingNow && order_status === 'Completed') {
      const [refetched] = await db.execute(
        `SELECT o.*, c.points AS customer_points
               FROM orders o
               LEFT JOIN customers c ON c.id = o.customer_id
              WHERE o.id = ? LIMIT 1`,
        [orderIdNum]
      );
      if (refetched.length > 0) {
        await attachOrderPointsDetails(refetched, db);
        responsePointsEarned = refetched[0].points_earned;
        responsePointsRedeemed = refetched[0].points_redeemed;
        responseCommissionType = refetched[0].commission_type ?? responseCommissionType;
        responseCommissionPct = refetched[0].commission_percentage != null
          ? Number(refetched[0].commission_percentage)
          : responseCommissionPct;
        responseCommissionAmt = refetched[0].commission_amount != null
          ? round2(refetched[0].commission_amount)
          : responseCommissionAmt;
        if (finalUpdateCustomerPoints == null && refetched[0].customer_points != null) {
          finalUpdateCustomerPoints = parseInt(refetched[0].customer_points, 10);
        }
      }
    }

    return res.status(200).json({
      success: true,
      message: `Order status updated to ${order_status}.`,
      location_id: orderLocationId,
      payment_method: effectivePaymentMethod,
      split_payments: splitLines.length > 0 ? splitLines : (splitJson ? parseSplitPayments(splitJson) : null),
      subtotal: nextSubtotal,
      discount_type: nextDiscountType,
      discount_value: nextDiscountValue,
      discount_amount: nextDiscountAmount,
      applied_coupon_id: nextAppliedCouponId,
      applied_coupon_code: nextAppliedCouponCode,
      coupon_discount_amount: nextCouponDiscountAmount,
      coupon_before_gst_amount: nextCouponBeforeGstAmount,
      coupon_after_gst_amount: nextCouponAfterGstAmount,
      coupon_deduction_mode: nextCouponDeductionMode,
      applied_coupons: couponDetailsList,
      coupon_details_list: couponDetailsList,
      coupon_details: couponDetails,
      tax_percentage: nextTaxPct,
      tax_amount: nextTaxAmount,
      grand_total: nextGrandTotal,
      original_amount: origAmount,
      round_off_amount: roundOffAmount,
      payable_amount: payableAmount,
      customer_credits: finalUpdateCustomerCredits,
      customer_points: finalUpdateCustomerPoints ?? 0,
      points_earned: responsePointsEarned,
      points_redeemed: responsePointsRedeemed,
      commission_type: responseCommissionType,
      commission_percentage: responseCommissionPct,
      commission_amount: responseCommissionAmt,
      updated_stocks: stockUpdatesOnStatusChange,
    });
  } catch (error) {
    if (conn) {
      try { await conn.rollback(); } catch (_) { }
    }
    console.error('updateOrderStatus error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  } finally {
    if (conn) conn.release();
  }
}

// POST /api/orders/:id/kitchen-print - Claim the right to print the kitchen copy
async function claimKitchenPrint(req, res) {
  let conn;
  try {
    const { id } = req.params;
    const orderId = parseInt(id, 10);
    if (!orderId) {
      return res.status(400).json({ success: false, message: 'Valid order id required.' });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    const found = await findOrderAcrossTables(conn, orderId, { forUpdate: true });
    if (!found) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }
    if (found.row && !authorizeOrderReadLocation(found.row.location_id, req)) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: 'Order belongs to another business location.' });
    }

    const twoPhase = req.body && req.body.two_phase === true;

    // In two-phase mode, expire stale Claimed rows so a crashed POS never
    // permanently blocks retrying a Quick Sale kitchen ticket.
    if (twoPhase) {
      await conn.execute(
        `UPDATE kitchen_print_batches
            SET status = 'Abandoned', settled_at = NOW()
          WHERE order_id = ? AND status = 'Claimed'
            AND created_at < (NOW() - INTERVAL ${KITCHEN_BATCH_STALE_SECONDS} SECOND)`,
        [orderId]
      );
    }

    const [sentRows] = await conn.execute(
      'SELECT id FROM order_kitchen_items WHERE order_id = ? LIMIT 1',
      [orderId]
    );
    const [batchRows] = await conn.execute(
      "SELECT id, status FROM kitchen_print_batches WHERE order_id = ? AND status IN ('Claimed', 'Printed') LIMIT 1",
      [orderId]
    );

    const hasFreshClaim = batchRows.some((r) => r.status === 'Claimed');
    const claimed = sentRows.length === 0 && batchRows.length === 0;
    let batchId = null;
    if (claimed) {
      const terminalId = req.body && req.body.terminal_id
        ? parseInt(req.body.terminal_id, 10) || null
        : null;
      const initialStatus = twoPhase ? 'Claimed' : 'Printed';
      const [inserted] = await conn.execute(
        `INSERT INTO kitchen_print_batches
           (order_id, business_id, location_id, terminal_id, status, payload, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ${twoPhase ? 'NULL' : 'NOW()'})`,
        [
          orderId,
          found.row?.business_id || null,
          found.row?.location_id || null,
          terminalId,
          initialStatus,
          JSON.stringify({ new_items: [], void_items: [] }),
        ]
      );
      batchId = inserted.insertId;
    }

    await conn.commit();
    return res.status(200).json({
      success: true,
      claimed,
      busy: !claimed && hasFreshClaim,
      ...(twoPhase && batchId != null ? { batch_id: batchId } : {}),
      message: claimed
        ? 'Kitchen print claimed.'
        : (hasFreshClaim
          ? 'Another terminal is printing this order right now.'
          : 'Kitchen copy has already been printed for this order.'),
    });
  } catch (error) {
    if (conn) {
      try { await conn.rollback(); } catch (_) { }
    }
    console.error('claimKitchenPrint error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  } finally {
    if (conn) conn.release();
  }
}

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
//  INCREMENTAL KITCHEN IN
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

/**
 * Identity of one kitchen line.
 */
function itemKeyFor(productId, productName, price, notes = null) {
  const cleanName = String(productName === null || productName === undefined ? '' : productName)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const cleanNotes = notes === null || notes === undefined
    ? ''
    : String(notes).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const base = [
    productId === null || productId === undefined
      ? 0
      : parseInt(productId, 10) || 0,
    cleanName,
    (Number(price) || 0).toFixed(2),
  ].join('|');
  const raw = cleanNotes.length > 0 ? `${base}|note:${cleanNotes}` : base;

  return crypto.createHash('sha1').update(raw, 'utf8').digest('hex');
}

/** What the table has ordered right now, collapsed by kitchen identity. */
async function readCurrentKitchenLines(runner, orderId, locationId = null) {
  const [rows] = await runner.execute(
    `SELECT oi.id, oi.product_id, oi.product_name, oi.quantity, oi.price, oi.notes,
                oi.product_type, oi.base_price, oi.modifiers_total, oi.combo_items_json,
                p.category_id, COALESCE(pl_ov.label_printer_enabled, 0) AS label_printer_enabled
           FROM order_items oi
           LEFT JOIN products p ON p.id = oi.product_id
           LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id
            AND pl_ov.location_id = COALESCE(?, (SELECT o.location_id FROM orders o WHERE o.id = oi.order_id LIMIT 1), (SELECT t.location_id FROM transactions t WHERE t.id = oi.order_id LIMIT 1))
          WHERE oi.order_id = ?
          ORDER BY oi.id ASC`,
    [locationId || null, orderId]
  );

  await attachOrderItemModifiersAndCombos(runner, rows);

  const lines = new Map();
  for (const row of rows) {
    const cleanNotes = row.notes != null && String(row.notes).trim() !== ''
      ? String(row.notes).trim()
      : null;
    const key = itemKeyFor(row.product_id, row.product_name, row.price, cleanNotes);
    const existing = lines.get(key);
    if (existing) {
      existing.quantity += parseInt(row.quantity, 10) || 0;
      continue;
    }
    lines.set(key, {
      item_key: key,
      product_id: row.product_id === null ? null : parseInt(row.product_id, 10),
      category_id: row.category_id === null || row.category_id === undefined ? null : parseInt(row.category_id, 10),
      label_printer_enabled: Boolean(row.label_printer_enabled),
      product_name: row.product_name,
      notes: cleanNotes,
      price: Number(row.price) || 0,
      base_price: row.base_price != null ? Number(row.base_price) : Number(row.price) || 0,
      modifiers_total: Number(row.modifiers_total) || 0,
      product_type: row.product_type || 'normal',
      combo_items: Array.isArray(row.combo_items) ? row.combo_items : [],
      modifiers: Array.isArray(row.modifiers) ? row.modifiers : [],
      quantity: parseInt(row.quantity, 10) || 0,
    });
  }
  return lines;
}

/** What the kitchen has already been told about this order. */
async function readSentKitchenLines(runner, orderId) {
  const [rows] = await runner.execute(
    'SELECT oki.item_key, oki.product_id, oki.product_name, oki.notes, oki.price, oki.sent_quantity, p.category_id FROM order_kitchen_items oki LEFT JOIN products p ON p.id = oki.product_id WHERE oki.order_id = ? ORDER BY oki.id ASC',
    [orderId]
  );

  const lines = new Map();
  for (const row of rows) {
    const cleanNotes = row.notes != null && String(row.notes).trim() !== ''
      ? String(row.notes).trim()
      : null;
    lines.set(row.item_key, {
      item_key: row.item_key,
      product_id: row.product_id === null ? null : parseInt(row.product_id, 10),
      category_id: row.category_id === null || row.category_id === undefined ? null : parseInt(row.category_id, 10),
      product_name: row.product_name,
      notes: cleanNotes,
      price: Number(row.price) || 0,
      quantity: parseInt(row.sent_quantity, 10) || 0,
    });
  }
  return lines;
}

/**
 * What still has to reach the kitchen.
 */
function computeKitchenDelta(current, sent) {
  const newItems = [];
  const voidItems = [];

  for (const line of current.values()) {
    const alreadySent = sent.has(line.item_key) ? sent.get(line.item_key).quantity : 0;
    const additional = line.quantity - alreadySent;
    if (additional > 0) newItems.push({ ...line, quantity: additional });
  }

  for (const line of sent.values()) {
    const stillOrdered = current.has(line.item_key) ? current.get(line.item_key).quantity : 0;
    const removed = line.quantity - stillOrdered;
    if (removed > 0) voidItems.push({ ...line, quantity: removed });
  }

  return { newItems, voidItems };
}

const KITCHEN_BATCH_STALE_SECONDS = 120;

// POST /api/orders/:id/kitchen-batch
async function claimKitchenBatch(req, res) {
  const { id } = req.params;
  const orderId = parseInt(id, 10);
  if (!orderId) {
    return res.status(400).json({ success: false, message: 'Valid order id required.' });
  }

  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    let [orderRows] = await conn.execute(
      `SELECT o.id, o.business_id, o.location_id, o.order_number, o.order_type, o.order_status, o.table_name,
              c.name AS customer_name, c.phone AS customer_phone,
              o.terminal_name, o.created_at
         FROM transactions o
         LEFT JOIN customers c ON o.customer_id = c.id
        WHERE o.id = ? FOR UPDATE`,
      [orderId]
    );
    if (orderRows.length === 0) {
      [orderRows] = await conn.execute(
        `SELECT o.id, o.business_id, o.location_id, o.order_number, o.order_type, o.order_status, o.table_name,
                c.name AS customer_name, c.phone AS customer_phone,
                o.terminal_name, o.created_at
           FROM orders o
           LEFT JOIN customers c ON o.customer_id = c.id
          WHERE o.id = ? FOR UPDATE`,
        [orderId]
      );
    }
    if (orderRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }
    if (!authorizeOrderReadLocation(orderRows[0].location_id, req)) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: 'Order belongs to another business location.' });
    }

    await conn.execute(
      `UPDATE kitchen_print_batches
         SET status = 'Abandoned', settled_at = NOW()
       WHERE order_id = ? AND status = 'Claimed'
         AND created_at < (NOW() - INTERVAL ${KITCHEN_BATCH_STALE_SECONDS} SECOND)`,
      [orderId]
    );

    const [openBatches] = await conn.execute(
      `SELECT id FROM kitchen_print_batches WHERE order_id = ? AND status = 'Claimed' LIMIT 1`,
      [orderId]
    );
    if (openBatches.length > 0) {
      await conn.commit();
      return res.status(200).json({
        success: true,
        claimed: false,
        busy: true,
        message: 'Another terminal is printing this order right now.',
      });
    }

    const current = await readCurrentKitchenLines(conn, orderId);
    const sent = await readSentKitchenLines(conn, orderId);
    const { newItems, voidItems } = computeKitchenDelta(current, sent);

    if (newItems.length === 0 && voidItems.length === 0) {
      await conn.commit();
      return res.status(200).json({
        success: true,
        claimed: false,
        busy: false,
        has_pending: false,
        first_send: sent.size === 0,
        new_items: [],
        void_items: [],
        message: 'The kitchen already has everything on this order.',
      });
    }

    const payload = JSON.stringify({ new_items: newItems, void_items: voidItems });
    const terminalId = req.body && req.body.terminal_id
      ? parseInt(req.body.terminal_id, 10) || null
      : null;

    const [inserted] = await conn.execute(
      'INSERT INTO kitchen_print_batches (order_id, business_id, location_id, terminal_id, status, payload) VALUES (?, ?, ?, ?, ?, ?)',
      [orderId, orderRows[0].business_id || null, orderRows[0].location_id || null, terminalId, 'Claimed', payload]
    );

    await conn.commit();

    return res.status(200).json({
      success: true,
      claimed: true,
      busy: false,
      has_pending: true,
      batch_id: inserted.insertId,
      first_send: sent.size === 0,
      new_items: newItems,
      void_items: voidItems,
      order: orderRows[0],
    });
  } catch (error) {
    if (conn) {
      try { await conn.rollback(); } catch (_) { /* transaction is already gone */ }
    }
    console.error('claimKitchenBatch error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  } finally {
    if (conn) conn.release();
  }
}

// POST /api/orders/:id/kitchen-batch/:batchId/settle   body: { printed: bool }
async function settleKitchenBatch(req, res) {
  const orderId = parseInt(req.params.id, 10);
  const batchId = parseInt(req.params.batchId, 10);
  const printed = req.body ? req.body.printed === true : false;

  if (!orderId || !batchId) {
    return res.status(400).json({ success: false, message: 'Valid order and batch id required.' });
  }

  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, status, payload FROM kitchen_print_batches WHERE id = ? AND order_id = ? FOR UPDATE',
      [batchId, orderId]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Kitchen batch not found.' });
    }

    const batch = rows[0];
    if (batch.status !== 'Claimed') {
      await conn.commit();
      return res.status(200).json({
        success: true,
        settled: false,
        committed: batch.status === 'Printed',
        message: `Batch was already ${batch.status.toLowerCase()}.`,
      });
    }

    if (!printed) {
      await conn.execute(
        `UPDATE kitchen_print_batches SET status = 'Abandoned', settled_at = NOW() WHERE id = ?`,
        [batchId]
      );
      await conn.commit();
      return res.status(200).json({
        success: true,
        settled: true,
        committed: false,
        message: 'Nothing printed, so nothing was marked as sent.',
      });
    }

    let parsed = { new_items: [], void_items: [] };
    try {
      parsed = typeof batch.payload === 'string' ? JSON.parse(batch.payload) : batch.payload;
    } catch (_) {
      parsed = { new_items: [], void_items: [] };
    }

    for (const item of parsed.new_items || []) {
      const cleanNotes = item.notes != null && String(item.notes).trim() !== ''
        ? String(item.notes).trim()
        : null;
      await conn.execute(
        `INSERT INTO order_kitchen_items
           (order_id, item_key, product_id, product_name, notes, price, sent_quantity)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           sent_quantity = sent_quantity + VALUES(sent_quantity),
           product_name  = VALUES(product_name),
           notes         = VALUES(notes),
           price         = VALUES(price)`,
        [
          orderId,
          item.item_key,
          item.product_id === null || item.product_id === undefined ? null : item.product_id,
          item.product_name,
          cleanNotes,
          Number(item.price) || 0,
          parseInt(item.quantity, 10) || 0,
        ]
      );
    }

    for (const item of parsed.void_items || []) {
      await conn.execute(
        `UPDATE order_kitchen_items
            SET sent_quantity = GREATEST(sent_quantity - ?, 0)
          WHERE order_id = ? AND item_key = ?`,
        [parseInt(item.quantity, 10) || 0, orderId, item.item_key]
      );
    }

    await conn.execute(
      'DELETE FROM order_kitchen_items WHERE order_id = ? AND sent_quantity <= 0',
      [orderId]
    );

    await conn.execute(
      `UPDATE kitchen_print_batches SET status = 'Printed', settled_at = NOW() WHERE id = ?`,
      [batchId]
    );

    await conn.commit();
    return res.status(200).json({
      success: true,
      settled: true,
      committed: true,
      message: 'Kitchen state updated.',
    });
  } catch (error) {
    if (conn) {
      try { await conn.rollback(); } catch (_) { /* transaction is already gone */ }
    }
    console.error('settleKitchenBatch error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  } finally {
    if (conn) conn.release();
  }
}

// GET /api/orders/:id/kitchen-pending
async function getKitchenPending(req, res) {
  try {
    const orderId = parseInt(req.params.id, 10);
    if (!orderId) {
      return res.status(400).json({ success: false, message: 'Valid order id required.' });
    }

    const foundOrder = await findOrderAcrossTables(db, orderId);
    if (!foundOrder) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }
    if (foundOrder.row && !authorizeOrderReadLocation(foundOrder.row.location_id, req)) {
      return res.status(403).json({ success: false, message: 'Order belongs to another business location.' });
    }

    const current = await readCurrentKitchenLines(db, orderId);
    const sent = await readSentKitchenLines(db, orderId);
    const { newItems, voidItems } = computeKitchenDelta(current, sent);

    return res.status(200).json({
      success: true,
      has_pending: newItems.length > 0 || voidItems.length > 0,
      first_send: sent.size === 0,
      new_items: newItems,
      void_items: voidItems,
      kitchen_sent_items: [...sent.values()],
    });
  } catch (error) {
    console.error('getKitchenPending error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

/**
 * Kitchen state for a list of orders, keyed by order id.
 */
async function attachKitchenSentItems(orders) {
  if (!Array.isArray(orders) || orders.length === 0) return;

  const ids = orders.map((o) => parseInt(o.id, 10)).filter(Boolean);
  if (ids.length === 0) return;

  const [rows] = await db.query(
    `SELECT oki.order_id, oki.item_key, oki.product_id, oki.product_name, oki.notes, oki.price, oki.sent_quantity, p.category_id
     FROM order_kitchen_items oki
     LEFT JOIN products p ON p.id = oki.product_id
     WHERE oki.order_id IN (?) AND oki.sent_quantity > 0
     ORDER BY oki.id ASC`,
    [ids]
  );

  const byOrder = new Map();
  for (const row of rows) {
    const cleanNotes = row.notes != null && String(row.notes).trim() !== ''
      ? String(row.notes).trim()
      : null;
    const list = byOrder.get(row.order_id) || [];
    list.push({
      item_key: row.item_key,
      product_id: row.product_id === null ? null : parseInt(row.product_id, 10),
      category_id: row.category_id === null ? null : parseInt(row.category_id, 10),
      product_name: row.product_name,
      notes: cleanNotes,
      price: Number(row.price) || 0,
      quantity: parseInt(row.sent_quantity, 10) || 0,
    });
    byOrder.set(row.order_id, list);
  }

  for (const order of orders) {
    order.kitchen_sent_items = byOrder.get(parseInt(order.id, 10)) || [];
  }
}

/**
 * Voided kitchen items for a list of orders, preferring `kitchen_tickets.void_items`
 * with printed `kitchen_print_batches` fallback for legacy rows.
 */
async function attachKitchenVoidItems(orders) {
  if (!Array.isArray(orders) || orders.length === 0) return;

  const ids = orders.map((o) => parseInt(o.id, 10)).filter(Boolean);
  if (ids.length === 0) return;

  const byOrder = await readVoidItemsByOrderIds(ids);

  for (const order of orders) {
    order.void_items = byOrder.get(parseInt(order.id, 10)) || [];
  }
}

// GET /api/orders/:id - Get single order by ID
async function getOrderById(req, res) {
  try {
    const { id } = req.params;
    const businessId = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.query.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const locFilter = buildLocationFilterSql('o.location_id', req);

    let [rows] = await db.execute(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone, c.credits AS customer_credits, c.points AS customer_points
         FROM transactions o
         LEFT JOIN customers c ON o.customer_id = c.id
        WHERE o.id = ? AND o.business_id = ? AND ${locFilter.clause}`,
      [id, businessId, ...locFilter.params]
    );
    if (rows.length === 0) {
      [rows] = await db.execute(
        `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone, c.credits AS customer_credits, c.points AS customer_points,
                dp.name AS delivery_partner_name, dp.phone AS delivery_partner_phone
           FROM orders o
           LEFT JOIN customers c ON o.customer_id = c.id
           LEFT JOIN delivery_partners dp ON o.delivery_partner_id = dp.id
          WHERE o.id = ? AND o.business_id = ? AND ${locFilter.clause}`,
        [id, businessId, ...locFilter.params]
      );
    }

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const order = rows[0];
    order.pax = parseInt(order.pax || (order.order_type === 'DineIn' ? 1 : 0), 10);
    const [items] = await db.execute(
      'SELECT oi.*, p.category_id, COALESCE(pl_ov.label_printer_enabled, 0) AS label_printer_enabled FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ? WHERE oi.order_id = ? ORDER BY oi.id ASC',
      [order.location_id || null, id]
    );
    order.items = items;
    const parsedSplit = parseSplitPayments(order.split_payments);
    order.split_payments = parsedSplit.length > 0 ? parsedSplit : null;

    // Attach itemized payment records from order_payments
    const [paymentRows] = await db.execute(
      'SELECT * FROM order_payments WHERE order_id = ? ORDER BY id ASC',
      [order.id]
    );
    order.order_payments = paymentRows;
    order.payments = paymentRows;

    await attachKitchenSentItems([order]);
    await attachKitchenVoidItems([order]);
    await attachCouponDetails([order]);
    await attachOrderItemModifiersAndCombos(db, [order]);
    const orderRoSettings = await getBusinessRoundOffSettings(db, businessId, order.location_id || null);
    attachRefundSummaries([order], orderRoSettings);
    await attachOrderPointsDetails([order], db);

    // Attach refund records if any
    const [refundRows] = await db.execute(
      'SELECT * FROM order_refunds WHERE order_id = ? AND business_id = ? ORDER BY created_at DESC',
      [id, businessId]
    );
    const [refundPaymentRows] = await db.execute(
      `SELECT * FROM order_refund_payments WHERE order_id = ? AND business_id = ? AND refund_status = 'Completed' ORDER BY id ASC`,
      [id, businessId]
    );
    order.refund_payments = refundPaymentRows;
    order.refunds = refundRows.map((r) => {
      const rItems = parseJsonField(r.items, []);
      const rTaxBreakdown = parseJsonField(r.refund_tax_breakdown, []);
      const rBreakdown = parseJsonField(r.refund_breakdown, null);
      return {
        ...r,
        items: Array.isArray(rItems) ? rItems : [],
        refund_tax_breakdown: Array.isArray(rTaxBreakdown) ? rTaxBreakdown : [],
        refund_breakdown: rBreakdown,
      };
    });
    order.refund_destination_totals = buildRefundDestinationTotals(
      order.refunds,
      refundPaymentRows
    );
    order.original_payments = extractOriginalPaymentLines(order, paymentRows);
    stripOrderCommissionFields(order);

    return res.status(200).json({ success: true, order });
  } catch (error) {
    console.error('getOrderById error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// GET /api/orders/active-table/:tableId - Get active order for a table
async function getActiveOrderByTable(req, res) {
  try {
    const { tableId } = req.params;
    const tId = parseInt(tableId, 10);
    if (isNaN(tId)) {
      return res.status(400).json({ success: false, message: 'Invalid table ID.' });
    }

    const suppliedBiz = req.query.businessId || req.query.business_id || req.headers['x-business-id'] || req.user?.business_id || null;

    let query = `
      SELECT o.*, c.name AS customer_name, c.phone AS customer_phone, c.credits AS customer_credits, c.points AS customer_points,
             t.table_name, t.floor_id, t.status AS table_status, f.name AS floor_name
      FROM transactions o
      JOIN tables t ON o.table_id = t.id
      LEFT JOIN floors f ON t.floor_id = f.id
      LEFT JOIN customers c ON o.customer_id = c.id
      WHERE o.table_id = ? AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn')
    `;
    /** @type {any[]} */
    const params = [tId];

    if (suppliedBiz) {
      query += ' AND (o.business_id = ? OR t.business_id = ?)';
      params.push(String(suppliedBiz).trim(), String(suppliedBiz).trim());
    }
    if (req.user || extractRawLocationId(req) !== null) {
      const tblLocFilter = buildLocationFilterSql('t.location_id', req);
      query += ` AND ${tblLocFilter.clause}`;
      params.push(...tblLocFilter.params);
    }

    query += ' ORDER BY o.created_at DESC LIMIT 1';

    const [rows] = await db.execute(query, params);

    if (rows.length === 0) {
      let tableStatus = 'Available';
      try {
        const [tRows] = await db.execute('SELECT status FROM tables WHERE id = ? LIMIT 1', [tId]);
        if (tRows.length > 0 && tRows[0].status) {
          tableStatus = String(tRows[0].status);
        }
      } catch (_) { }
      return res.status(200).json({
        success: true,
        has_active_order: false,
        table_status: tableStatus,
        order: null,
      });
    }

    const order = rows[0];
    const tableStatus = order.table_status ? String(order.table_status) : 'Reserved';
    order.pax = parseInt(order.pax || (order.order_type === 'DineIn' ? 1 : 0), 10);
    const [items] = await db.execute(
      'SELECT oi.*, p.category_id, COALESCE(pl_ov.label_printer_enabled, 0) AS label_printer_enabled FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ? WHERE oi.order_id = ? ORDER BY oi.id ASC',
      [order.location_id || null, order.id]
    );
    order.items = items;
    const parsedSplit = parseSplitPayments(order.split_payments);
    order.split_payments = parsedSplit.length > 0 ? parsedSplit : null;

    // Attach itemized payment records from order_payments
    const [paymentRows] = await db.execute(
      'SELECT * FROM order_payments WHERE order_id = ? ORDER BY id ASC',
      [order.id]
    );
    order.order_payments = paymentRows;
    order.payments = paymentRows;

    await attachKitchenSentItems([order]);
    await attachKitchenVoidItems([order]);
    await attachCouponDetails([order]);
    await attachOrderPointsDetails([order], db);
    await attachOrderItemModifiersAndCombos(db, [order]);

    return res.status(200).json({
      success: true,
      has_active_order: true,
      table_status: tableStatus,
      order,
    });
  } catch (error) {
    console.error('getActiveOrderByTable error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch active table order.' });
  }
}

// POST /api/orders/append-table/:tableId - Append items to existing active table order
async function appendItemsToTableOrder(req, res) {
  let appendConn = null;
  try {
    const { tableId } = req.params;
    const tId = parseInt(tableId, 10);
    if (isNaN(tId)) {
      return res.status(400).json({ success: false, message: 'Invalid table ID.' });
    }

    const {
      items = [],
      customer_id = null,
      customer_name = null,
      customer_phone = null,
      business_id: bodyBusinessId = null,
    } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Items cannot be empty.' });
    }

    // Verify table exists first so anonymous Smart Ordering requests can also resolve DB business_id
    const [tableRows] = await db.execute(
      `SELECT t.*, f.name as floor_name FROM tables t LEFT JOIN floors f ON t.floor_id = f.id WHERE t.id = ? LIMIT 1`,
      [tId]
    );
    if (tableRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Table not found.' });
    }

    const tableRecord = tableRows[0];
    const tableBiz = tableRecord.business_id ? String(tableRecord.business_id).trim() : null;
    const explicitBizId = bodyBusinessId || req.body?.businessId || req.headers['x-business-id'] || req.query?.businessId || req.query?.business_id || req.user?.business_id;
    const suppliedBizId = explicitBizId ? String(explicitBizId).trim() : tableBiz;

    if (!suppliedBizId) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    if (explicitBizId && tableBiz && tableBiz !== String(explicitBizId).trim()) {
      return res.status(403).json({
        success: false,
        message: 'Table does not belong to the specified business.',
      });
    }

    const bizValidation = await validateBusinessId(suppliedBizId);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        message: bizValidation.message,
      });
    }
    const validatedBiz = String(bizValidation.businessId || suppliedBizId).trim();

    // Validate Dynamic QR token if provided (Static QR scans do not include a token)
    const qrToken =
      req.body?.qr_token ||
      req.body?.token ||
      req.query?.qr_token ||
      req.query?.token ||
      req.headers['x-qr-token'] ||
      null;
    if (qrToken && String(qrToken).trim() !== '') {
      const rawExplicitLoc = extractRawLocationId(req);
      const qrValidation = await validateDynamicQrToken({
        token: qrToken,
        businessId: validatedBiz,
        tableId: tId,
        locationId: rawExplicitLoc !== null ? (req.locationScope === 'single' && req.locationId ? req.locationId : rawExplicitLoc) : null,
      });
      if (!qrValidation.valid) {
        return res.status(qrValidation.statusCode || 403).json({
          success: false,
          expired: Boolean(qrValidation.expired),
          code: qrValidation.code || 'QR_TOKEN_EXPIRED',
          message: qrValidation.message || 'QR Code Expired. Please Scan a New QR Code.',
        });
      }
    }

    // Check for existing active order on this table
    const [existingOrders] = await db.execute(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone,
              t.table_name, t.floor_id, f.name AS floor_name
       FROM transactions o
       JOIN tables t ON o.table_id = t.id
       LEFT JOIN floors f ON t.floor_id = f.id
       LEFT JOIN customers c ON o.customer_id = c.id
       WHERE o.table_id = ? AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn')
       ORDER BY o.created_at DESC LIMIT 1`,
      [tId]
    );

    if (existingOrders.length === 0) {
      if (tableRecord.status === 'Completed') {
        return res.status(409).json({
          success: false,
          code: 'TABLE_AWAITING_CLEANING',
          message: 'This table has completed payment and is waiting to be cleared by staff.',
        });
      }
      if (tableRecord.status === 'Reserved') {
        return res.status(403).json({
          success: false,
          message: 'This table is currently reserved. Please contact restaurant staff for assistance.',
          is_reserved: true,
        });
      }
      const isStaticQrFirst = req.body.is_static_qr === true;
      const rawFirstPm = String(req.body.payment_method || '').trim().toLowerCase();
      const firstIsPayAtCounter =
        isStaticQrFirst &&
        (rawFirstPm === 'pay at counter' || rawFirstPm === 'pay_at_counter' || rawFirstPm === 'cash');
      req.body.business_id = validatedBiz;
      req.body.floor_id = tableRecord.floor_id;
      req.body.floor_name = tableRecord.floor_name;
      req.body.table_id = tableRecord.id;
      req.body.table_name = tableRecord.table_name;
      req.body.order_type = 'DineIn';
      req.body.order_status = firstIsPayAtCounter ? 'Pending' : 'KitchenIn';
      if (firstIsPayAtCounter) {
        req.body.payment_method = 'Pay at Counter';
        req.body.payment_status = 'Pending';
      }
      req.body.order_source = 'Smart Ordering';
      req.body.channel = 'Smart Ordering';
      req.body.terminal_name = 'Smart Ordering';
      req.body.terminal_type = 'SmartOrdering';
      req._paymentChannel = 'Smart Ordering';
      return createOrder(req, res);
    }

    const order = existingOrders[0];
    const orderId = order.id;

    // Validate existing order business_id
    const orderBiz = order.business_id ? String(order.business_id).trim() : null;
    if (validatedBiz && orderBiz && orderBiz !== validatedBiz) {
      return res.status(403).json({
        success: false,
        message: 'Order does not belong to the specified business.',
      });
    }

    const bId = (req.user && req.user.business_id)
      ? String(req.user.business_id).trim()
      : (order.business_id
        ? String(order.business_id).trim()
        : validatedBiz);

    const appendLocCheck = await resolveOrderLocation(req, bId, db, {
      tableRow: tableRecord,
      existingOrderRow: order,
      requireActive: true,
    });
    if (!appendLocCheck.valid) {
      return res.status(appendLocCheck.statusCode || 400).json({
        success: false,
        message: appendLocCheck.message,
      });
    }
    const orderLocationId = appendLocCheck.locationId;

    const existingIsPayAtCounter =
      String(order.payment_method || '').trim().toLowerCase() === 'pay at counter';
    const isStaticQrAppend =
      req.body.is_static_qr === true || existingIsPayAtCounter;
    const nextOrderStatus =
      isStaticQrAppend && order.order_status === 'Pending'
        ? 'Pending'
        : 'KitchenIn';

    // Lock payment_method server-side to 'Pay at Counter' whenever the active
    // table order was started with Pay at Counter.
    const requestedAppendPm = existingIsPayAtCounter
      ? 'Pay at Counter'
      : (req.body.payment_method !== undefined ? req.body.payment_method : (order.payment_method || 'Cash'));
    const resolvedAppendPayment = await resolvePaymentMethod(
      requestedAppendPm,
      {
        channel: 'POS',
        strict: false,
        businessId: bId,
        locationId: orderLocationId,
      }
    );
    if (!resolvedAppendPayment.ok) {
      return res.status(400).json({
        success: false,
        message: resolvedAppendPayment.message,
      });
    }

    appendConn = await db.getConnection();
    await appendConn.beginTransaction();

    // Lock open transaction row for consistency under concurrent appends
    const [lockedOrdRows] = await appendConn.execute(
      'SELECT * FROM transactions WHERE id = ? AND order_status IN (\'Pending\', \'KitchenIn\') LIMIT 1 FOR UPDATE',
      [orderId]
    );
    if (lockedOrdRows.length === 0) {
      await appendConn.rollback();
      return res.status(409).json({
        success: false,
        message: 'Active table order is no longer open.',
      });
    }

    // Retrieve existing items inside transaction
    const [existingItems] = await appendConn.execute(
      'SELECT * FROM order_items WHERE order_id = ? FOR UPDATE',
      [orderId]
    );

    const normalizedAppendItems = items.map((newItem) => {
      const prodId = newItem.product_id ? parseInt(newItem.product_id, 10) : null;
      const prodName = String(newItem.product_name || 'Product').trim();
      const qty = parseInt(newItem.quantity, 10) || 1;
      const price = round2(parseFloat(newItem.price) || 0);
      return {
        product_id: prodId && !isNaN(prodId) ? prodId : null,
        variation_id: newItem.variation_id ? parseInt(newItem.variation_id, 10) || null : null,
        variation_sku: newItem.variation_sku || null,
        variation_barcode: newItem.variation_barcode || null,
        variation_label: newItem.variation_label || null,
        variation_options_json: newItem.variation_options_json || null,
        product_name: prodName,
        quantity: qty,
        price,
        total: round2(price * qty),
        notes: newItem.notes != null && String(newItem.notes).trim() !== '' ? String(newItem.notes).trim() : null,
      };
    });

    const appendModRes = await resolveOrderItemsWithModifiers(
      appendConn,
      bId,
      items,
      normalizedAppendItems,
      { isSmartOrder: false, locationId: orderLocationId }
    );
    if (!appendModRes.ok) {
      await appendConn.rollback();
      return res.status(400).json({
        success: false,
        message: appendModRes.message,
      });
    }

    // Atomically validate & deduct newly appended tracked items before mutating order_items
    const appendStockRes = await stockService.applyTransactionalStockDelta(appendConn, {
      businessId: bId,
      locationId: orderLocationId,
      items: normalizedAppendItems,
      previousQtyMap: null,
      orderId,
      orderNumber: order.order_number,
      terminalId: null,
      userId: req.user?.id ?? null,
      changeTypeSale: 'Sale',
      notesPrefix: 'Added in Table Order',
      throwOnInsufficient: true,
    });
    const appendUpdatedStocks = appendStockRes.updatedStocks || [];

    // Merge new items into existing items (matching price, variation, & notes so distinct lines do not collide)
    for (const newItem of normalizedAppendItems) {
      const prodId = newItem.product_id;
      const varId = newItem.variation_id || null;
      const prodName = newItem.product_name;
      const qty = newItem.quantity;
      const price = newItem.price;
      const itemTotal = newItem.total;
      const itemNotes = newItem.notes != null && String(newItem.notes).trim() !== ''
        ? String(newItem.notes).trim()
        : null;

      const matchIndex = existingItems.findIndex(
        (ei) =>
          (ei.product_id === prodId || (ei.product_id == null && prodId == null)) &&
          ((ei.variation_id || null) === varId) &&
          ei.product_name === prodName &&
          ((ei.notes != null && String(ei.notes).trim() !== '' ? String(ei.notes).trim() : null) === itemNotes) &&
          Math.abs((parseFloat(ei.price) || 0) - price) < 0.005
      );

      if (matchIndex !== -1) {
        const matched = existingItems[matchIndex];
        const newQty = matched.quantity + qty;
        const newTotal = round2(matched.price * newQty);
        await appendConn.execute(
          'UPDATE order_items SET quantity = ?, total = ? WHERE id = ?',
          [newQty, newTotal, matched.id]
        );
        await appendConn.execute(
          `UPDATE order_item_modifiers
                  SET total_quantity = quantity * ?,
                      total_price = ROUND(unit_price * quantity * ?, 2)
                WHERE order_item_id = ?`,
          [newQty, newQty, matched.id]
        );
        existingItems[matchIndex].quantity = newQty;
        existingItems[matchIndex].total = newTotal;
      } else {
        const [insertRes] = await appendConn.execute(
          `INSERT INTO order_items
                 (order_id, business_id, location_id, product_id, variation_id, variation_sku, variation_barcode, variation_label, variation_options_json,
                  product_name, quantity, price, total, product_type, base_price, modifiers_total, combo_items_json, notes)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            orderId,
            bId,
            orderLocationId,
            prodId,
            varId,
            newItem.variation_sku || null,
            newItem.variation_barcode || null,
            newItem.variation_label || null,
            typeof newItem.variation_options_json === 'string'
              ? newItem.variation_options_json
              : (newItem.variation_options_json ? JSON.stringify(newItem.variation_options_json) : null),
            prodName,
            qty,
            price,
            itemTotal,
            newItem.product_type || 'normal',
            newItem.base_price != null ? newItem.base_price : price,
            newItem.modifiers_total != null ? newItem.modifiers_total : 0,
            newItem.combo_items_json || null,
            itemNotes,
          ]
        );
        await persistOrderItemModifiers(
          appendConn,
          orderId,
          insertRes.insertId,
          bId,
          qty,
          newItem.resolved_modifiers || [],
          orderLocationId
        );
        existingItems.push({
          id: insertRes.insertId,
          order_id: orderId,
          product_id: prodId,
          variation_id: varId,
          variation_sku: newItem.variation_sku || null,
          variation_barcode: newItem.variation_barcode || null,
          variation_label: newItem.variation_label || null,
          product_name: prodName,
          quantity: qty,
          price,
          total: itemTotal,
          product_type: newItem.product_type || 'normal',
          base_price: newItem.base_price != null ? newItem.base_price : price,
          modifiers_total: newItem.modifiers_total != null ? newItem.modifiers_total : 0,
          combo_items_json: newItem.combo_items_json || null,
          notes: itemNotes,
        });
      }
    }

    const calcAppendItems = existingItems.map((it) => ({
      id: it.id,
      product_id: it.product_id,
      quantity: it.quantity,
      price: it.price,
      total: it.total,
      tax_breakdown: it.tax_breakdown,
    }));

    // Recalculate order totals cleanly with existing normal discount & staged coupon
    let newSubtotal = 0;
    let newTotalQty = 0;
    for (const it of existingItems) {
      newSubtotal = round2(newSubtotal + (parseFloat(it.total) || 0));
      newTotalQty += parseInt(it.quantity, 10) || 0;
    }
    newSubtotal = round2(newSubtotal);

    const discountTypeVal = order.discount_type || 'none';
    const discountVal = parseFloat(order.discount_value) || 0;
    const normalDiscountAmt = (discountTypeVal === 'fixed' || discountTypeVal === 'percentage')
      ? (discountVal > 0
        ? computeNormalDiscount(newSubtotal, discountTypeVal, discountVal)
        : round2(Math.min(newSubtotal, Math.max(0, parseFloat(order.discount_amount) || 0))))
      : 0;
    const appendBizTaxCfg = await getBusinessTaxConfig(appendConn, bId, {
      overrideTaxGroupId: order.tax_group_id != null ? order.tax_group_id : undefined,
      locationId: orderLocationId,
    });
    const taxPct = appendBizTaxCfg.fallbackTaxPercentage;

    const rawStagedAppend = parseJsonField(order.applied_coupons_json, null);
    const appendCouponInputs =
      Array.isArray(rawStagedAppend) && rawStagedAppend.length > 0
        ? rawStagedAppend
        : (order.applied_coupon_id || order.applied_coupon_code
          ? [{ coupon_id: order.applied_coupon_id, coupon_code: order.applied_coupon_code, quantity: 1 }]
          : []);

    let appliedEntries = [];
    if (appendCouponInputs.length > 0) {
      let accumOther = 0;
      for (const item of appendCouponInputs) {
        const v = await validateCouponForCart({
          runner: appendConn,
          businessId: bId,
          locationId: orderLocationId,
          couponId: item.coupon_id,
          couponCode: item.coupon_code,
          quantity: Math.max(1, parseInt(item.quantity ?? 1, 10) || 1),
          otherCouponsDiscountAmount: accumOther,
          subtotal: newSubtotal,
          totalQuantity: newTotalQty,
          normalDiscountAmount: normalDiscountAmt,
          lockForUpdate: false,
        });
        if (v.ok) {
          accumOther = round2(accumOther + v.coupon_discount_amount);
          appliedEntries.push({
            coupon: v.coupon,
            quantity: v.quantity,
            unit_discount_amount: v.unit_discount_amount,
            actual_discount_amount: v.coupon_discount_amount,
            deduction_mode: v.deduction_mode,
          });
        }
      }
    }

    const {
      featureState: appendProductTaxState,
      items: enrichedAppendItems,
    } = await enrichItemsWithProductTax(appendConn, bId, orderLocationId, calcAppendItems, {
      existingItemSnapshotsByKey: new Map(
        existingItems.filter((ei) => ei.id).map((ei) => [Number(ei.id), ei.tax_breakdown])
      ),
    });
    const appendHasProductWise = enrichedAppendItems.some((it) => it.product_tax_enabled);

    const totals = computeOrderTotals({
      subtotal: newSubtotal,
      normalDiscountType: discountTypeVal,
      normalDiscountValue: discountVal,
      normalDiscountAmountOverride: normalDiscountAmt,
      taxPercentage: taxPct,
      taxGroup: appendBizTaxCfg.activeTaxGroup,
      coupons: appliedEntries,
      items: enrichedAppendItems,
      productBasedTaxEnabled:
        appendProductTaxState.product_based_tax_enabled || appendHasProductWise,
    });
    const appendPrimaryCoupon = appliedEntries[0]?.coupon || null;
    const appendAppliedCouponsJson = serializeAppliedCouponsJson(totals.applied_coupons);

    const appendTaxGroupId = totals.tax_group_id ?? null;
    const appendTaxGroupName = totals.tax_group_name ?? null;
    const taxAmt = totals.tax_amount;
    const effectiveAppendTaxPct = totals.tax_percentage;
    const appendTaxBreakdownJson =
      Array.isArray(totals.tax_breakdown) && totals.tax_breakdown.length > 0
        ? JSON.stringify(totals.tax_breakdown)
        : null;
    const appendItemBreakdowns = Array.isArray(totals.item_tax_breakdowns) ? totals.item_tax_breakdowns : [];
    const grandTotal = totals.grand_total;

    // Apply Round-Off matching POS calculation
    const roundOffSettings = await getBusinessRoundOffSettings(appendConn, bId, orderLocationId);
    let originalAmt = grandTotal;
    let roundOffAmt = 0.00;
    let payableAmt = grandTotal;
    let finalGt = grandTotal;
    const appendRoEnabledFlag = roundOffSettings.enabled ? 1 : 0;
    const appendRoTypeVal = roundOffSettings.enabled ? (roundOffSettings.type || 'Round Up') : null;
    const appendRoStepVal = roundOffSettings.enabled ? (parseFloat(roundOffSettings.value) || 0.05) : null;

    if (roundOffSettings.enabled || (req.body.round_off_amount !== undefined && Math.abs(parseFloat(req.body.round_off_amount)) > 0)) {
      const ro = computeRoundOff(grandTotal, roundOffSettings);
      originalAmt = ro.original_amount;
      roundOffAmt = ro.round_off_amount;
      payableAmt = ro.payable_amount;
      if (roundOffSettings.enabled) {
        finalGt = payableAmt;
      }
    }

    let resolvedAppendCustomerId = req.body?.customer_id
      ? parseInt(req.body.customer_id, 10)
      : (req.customer?.id ? parseInt(req.customer.id, 10) : (order.customer_id ? parseInt(order.customer_id, 10) : null));
    if (isNaN(resolvedAppendCustomerId) || resolvedAppendCustomerId <= 0) {
      resolvedAppendCustomerId = order.customer_id ? parseInt(order.customer_id, 10) : null;
    }

    let customerVal = customer_name ? String(customer_name).trim().substring(0, 150) : order.customer_name;
    let customerPhoneVal = customer_phone
      ? String(customer_phone).trim().substring(0, 30)
      : (order.customer_phone || (req.customer?.phone ? String(req.customer.phone).trim().substring(0, 30) : null));

    if (customer_id || customer_name || customer_phone || req.customer) {
      const resolvedCust = await resolveCustomerRecord(appendConn, {
        customerId: resolvedAppendCustomerId,
        customerName: customerVal,
        customerPhone: customerPhoneVal,
        authCustomer: req.customer,
        businessId: bId,
        locationId: orderLocationId,
        isGuest: Boolean(req.body?.is_guest),
      });
      resolvedAppendCustomerId = resolvedCust.customerId || resolvedAppendCustomerId;
      customerVal = resolvedCust.customerName || customerVal;
      customerPhoneVal = resolvedCust.customerPhone || customerPhoneVal;
    }
    const paymentVal = resolvedAppendPayment.name;

    await appendConn.execute(
      `UPDATE transactions SET
        subtotal = ?,
        discount_amount = ?,
        tax_group_id = ?,
        tax_group_name = ?,
        tax_percentage = ?,
        tax_amount = ?,
        tax_breakdown = ?,
        grand_total = ?,
        original_amount = ?,
        round_off_amount = ?,
        payable_amount = ?,
        round_off_enabled = ?,
        round_off_type = ?,
        round_off_value = ?,
        applied_coupon_id = ?,
        applied_coupon_code = ?,
        coupon_discount_amount = ?,
        coupon_before_gst_amount = ?,
        coupon_after_gst_amount = ?,
        coupon_deduction_mode = ?,
        applied_coupons_json = ?,
        customer_id = COALESCE(?, customer_id),
        payment_method = ?,
        business_id = COALESCE(NULLIF(business_id, ''), ?),
        location_id = COALESCE(location_id, ?),
        order_source = 'Smart Ordering',
        order_status = ?,
        revision_number = COALESCE(revision_number, 1) + 1,
        last_terminal_id = NULL,
        last_terminal_name = 'Smart Ordering'
       WHERE id = ?`,
      [
        newSubtotal,
        totals.normal_discount_amount,
        appendTaxGroupId,
        appendTaxGroupName,
        effectiveAppendTaxPct,
        taxAmt,
        appendTaxBreakdownJson,
        finalGt,
        originalAmt,
        roundOffAmt,
        payableAmt,
        appendRoEnabledFlag,
        appendRoTypeVal,
        appendRoStepVal,
        appendPrimaryCoupon ? appendPrimaryCoupon.id : null,
        appendPrimaryCoupon ? appendPrimaryCoupon.coupon_code : null,
        totals.coupon_discount_amount,
        totals.coupon_before_gst_amount || 0,
        totals.coupon_after_gst_amount || 0,
        totals.deduction_mode,
        appendAppliedCouponsJson,
        resolvedAppendCustomerId,
        paymentVal,
        bId,
        orderLocationId,
        nextOrderStatus,
        orderId,
      ]
    );

    for (let idx = 0; idx < existingItems.length && idx < appendItemBreakdowns.length; idx++) {
      const snap = appendItemBreakdowns[idx];
      await appendConn.execute(
        'UPDATE order_items SET tax_breakdown = ? WHERE id = ?',
        [JSON.stringify(snap), existingItems[idx].id]
      );
    }

    // Keep table reserved
    await appendConn.execute("UPDATE tables SET status = 'Reserved' WHERE id = ?", [tId]);
    await appendConn.commit();
    appendConn.release();
    appendConn = null;

    if (appendUpdatedStocks.length > 0) {
      try {
        emitToBusiness(bId, 'stock.updated', {
          business_id: bId,
          location_id: orderLocationId,
          updates: appendUpdatedStocks,
        });
      } catch (_) { }
    }

    emitToBusiness(bId, 'table.updated', {
      business_id: bId,
      location_id: orderLocationId,
      table_id: tId,
      status: 'Reserved',
    });

    // Bind dynamic QR token (and any unlinked active tokens on this table) to the active order
    try {
      await bindActiveTokensToOrder({
        businessId: bId,
        tableId: tId,
        orderId,
        token: qrToken,
      });
    } catch (qrBindErr) {
      console.warn('dynamic QR bind warning on appendItemsToTableOrder:', qrBindErr.message);
    }

    // Send Kitchen ticket update only when the order is in KitchenIn (Static QR
    // Pay at Counter orders remain Pending until staff clicks Complete Order).
    if (nextOrderStatus === 'KitchenIn') {
      try {
        await createTicketForOrder({
          orderId,
          orderNumber: order.order_number,
          orderType: 'DineIn',
          businessId: bId,
          locationId: orderLocationId,
          tableId: tId,
          tableName: order.table_name,
          customerName: customerVal,
          customerPhone: customerPhoneVal,
          items: existingItems,
        });
      } catch (kErr) {
        console.warn('Kitchen ticket append notice error:', kErr);
      }
    }

    // Emit live socket event to POS / KDS terminals
    const broadcastPayload = {
      order_id: orderId,
      order_number: order.order_number,
      business_id: bId,
      location_id: orderLocationId,
      terminal_id: null,
      terminal_name: 'Smart Ordering',
      terminal_type: 'SmartOrdering',
      order_source: 'Smart Ordering',
      order_type: 'DineIn',
      order_status: nextOrderStatus,
      table_id: tId,
      table_name: order.table_name,
      customer_id: resolvedAppendCustomerId,
      customer_name: customerVal,
      customer_phone: customerPhoneVal,
      payment_method: paymentVal,
      item_count: existingItems.length,
      items_added: items.length,
      grand_total: grandTotal,
      timestamp: new Date().toISOString(),
    };
    emitToBusiness(bId, 'order.updated', broadcastPayload);
    emitToTable(tId, 'table_order.updated', broadcastPayload, bId);

    const [updatedOrderRows] = await db.execute(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone, c.credits AS customer_credits, c.points AS customer_points,
              t.table_name, t.floor_id, f.name AS floor_name
       FROM transactions o
       JOIN tables t ON o.table_id = t.id
       LEFT JOIN floors f ON t.floor_id = f.id
       LEFT JOIN customers c ON o.customer_id = c.id
       WHERE o.id = ?`,
      [orderId]
    );

    const fullOrder = updatedOrderRows[0];
    const [refreshedAppendItems] = await db.execute(
      'SELECT oi.*, p.category_id, COALESCE(pl_ov.label_printer_enabled, 0) AS label_printer_enabled FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ? WHERE oi.order_id = ? ORDER BY oi.id ASC',
      [fullOrder.location_id || null, orderId]
    );
    fullOrder.items = refreshedAppendItems;
    await attachCouponDetails([fullOrder]);
    await attachOrderItemModifiersAndCombos(db, [fullOrder]);

    return res.status(200).json({
      success: true,
      message: 'Items added to existing table order successfully.',
      updated_stocks: appendUpdatedStocks,
      order: fullOrder,
    });
  } catch (error) {
    if (appendConn) {
      try { await appendConn.rollback(); } catch (_) { }
    }
    if (error instanceof stockService.InsufficientStockError) {
      return res.status(error.statusCode || 409).json(error.toPayload());
    }
    console.error('appendItemsToTableOrder error:', error);
    return res.status(500).json({ success: false, message: 'Failed to add items to table order.' });
  } finally {
    if (appendConn) appendConn.release();
  }
}

// POST /api/orders/takeaway - Smart Ordering Takeaway (QuickSale Completed)
async function createTakeawayOrder(req, res) {
  req._paymentChannel = 'Smart Ordering';
  if (!req.body) req.body = {};
  const takeawayBiz = req.body.business_id || req.body.businessId || req.headers['x-business-id'] || req.query?.businessId || req.query?.business_id;
  if (!takeawayBiz) {
    return res.status(400).json({
      success: false,
      message: 'Business ID is required.',
    });
  }
  const bizValidation = await validateBusinessId(takeawayBiz);
  if (!bizValidation.valid) {
    return res.status(400).json({
      success: false,
      message: bizValidation.message,
    });
  }
  req.body.business_id = String(bizValidation.businessId).trim();
  req.body.channel = 'Smart Ordering';
  req.body.order_source = 'Smart Ordering';
  req.body.terminal_name = 'Smart Ordering';
  req.body.terminal_type = 'SmartOrdering';

  const rawPmNorm = String(req.body.payment_method || '').trim().toLowerCase();
  const isPayAtCounter =
    rawPmNorm === 'pay at counter' ||
    rawPmNorm === 'pay_at_counter' ||
    rawPmNorm === 'cash';
  const reqTableId = parseInt(req.body.table_id, 10);
  const isStaticQr =
    req.body.is_static_qr === true &&
    Number.isFinite(reqTableId) &&
    reqTableId > 0;

  if (isStaticQr) {
    const [tblRows] = await db.execute(
      `SELECT t.*, f.name AS floor_name
         FROM tables t
         LEFT JOIN floors f ON t.floor_id = f.id
        WHERE t.id = ? AND t.business_id = ?
        LIMIT 1`,
      [reqTableId, req.body.business_id]
    );
    if (tblRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Table not found for this business.',
      });
    }
    const tableRow = tblRows[0];
    if (tableRow.status === 'Completed') {
      return res.status(409).json({
        success: false,
        code: 'TABLE_AWAITING_CLEANING',
        message: 'This table has completed payment and is waiting to be cleared by staff.',
      });
    }

    const [activeTblOrders] = await db.execute(
      `SELECT id, payment_method
         FROM transactions
        WHERE table_id = ?
          AND order_type = 'DineIn'
          AND order_status IN ('Pending', 'KitchenIn')
        ORDER BY created_at DESC
        LIMIT 1`,
      [reqTableId]
    );

    if (activeTblOrders.length > 0) {
      const existingPm = String(activeTblOrders[0].payment_method || '').trim().toLowerCase();
      if (isPayAtCounter || existingPm === 'pay at counter') {
        // Delegate cleanly to appendItemsToTableOrder so repeated Add to Table
        // rounds always merge into the SAME active table order.
        req.params = { ...(req.params || {}), tableId: String(reqTableId) };
        req.body.is_static_qr = true;
        req.body.payment_method = 'Pay at Counter';
        return appendItemsToTableOrder(req, res);
      }
      return res.status(409).json({
        success: false,
        code: 'ORDER_ALREADY_ACTIVE',
        message: 'An order is already active for this table.',
      });
    }

    req.body.table_id = tableRow.id;
    req.body.table_name = tableRow.table_name;
    req.body.floor_id = tableRow.floor_id;
    req.body.floor_name = tableRow.floor_name || null;
    req.body.order_type = 'DineIn';
    if (isPayAtCounter) {
      req.body.payment_method = 'Pay at Counter';
      req.body.order_status = 'Pending';
      req.body.payment_status = 'Pending';
    } else {
      req.body.order_status = 'Completed';
      req.body.payment_status = 'Paid';
      if (!req.body.payment_method) req.body.payment_method = 'Card';
    }
    return createOrder(req, res);
  }

  req.body.order_type = 'QuickSale';
  req.body.table_id = null;
  req.body.table_name = null;
  req.body.floor_id = null;
  req.body.floor_name = null;

  if (isPayAtCounter) {
    req.body.payment_method = 'Pay at Counter';
    req.body.order_status = 'Pending';
    req.body.payment_status = 'Pending';
  } else {
    req.body.order_status = 'Completed';
    req.body.payment_status = 'Paid';
    if (!req.body.payment_method) {
      req.body.payment_method = 'Card';
    }
  }

  return createOrder(req, res);
}

// GET /api/orders/:id/refundable - Get order details with refundable items and balances
async function getRefundableOrder(req, res) {
  try {
    const { id } = req.params;
    const orderId = parseInt(id, 10);
    if (isNaN(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid order ID.' });
    }

    const businessId = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.query.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const locFilter = buildLocationFilterSql('o.location_id', req);
    const [orderRows] = await db.execute(
      `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone, c.credits AS customer_credits, c.points AS customer_points,
              dp.name AS delivery_partner_name, dp.phone AS delivery_partner_phone
             FROM orders o
             LEFT JOIN customers c ON o.customer_id = c.id
             LEFT JOIN delivery_partners dp ON o.delivery_partner_id = dp.id
            WHERE o.id = ? AND o.business_id = ? AND ${locFilter.clause}`,
      [orderId, businessId, ...locFilter.params]
    );
    if (orderRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const order = orderRows[0];
    await attachCouponDetails([order]);

    const [orderPayments] = await db.execute(
      'SELECT * FROM order_payments WHERE order_id = ? ORDER BY id ASC',
      [orderId]
    );
    order.order_payments = orderPayments;
    const parsedOrderSplit = parseSplitPayments(order.split_payments);
    order.split_payments = parsedOrderSplit.length > 0 ? parsedOrderSplit : null;

    const [items] = await db.execute(
      'SELECT id, order_id, product_id, variation_id, variation_sku, variation_barcode, variation_label, variation_options_json, product_name, quantity, COALESCE(refunded_quantity, 0) AS refunded_quantity, price, total, tax_breakdown, COALESCE(refunded_tax_amount, 0) AS refunded_tax_amount, refunded_tax_breakdown FROM order_items WHERE order_id = ?',
      [orderId]
    );

    const refundRoSettings = await getBusinessRoundOffSettings(db, businessId, order.location_id || null);
    const snapshot = computeOrderRefundSnapshot(
      { ...order, items },
      { currentRefundSubtotal: 0, roundOffSettings: refundRoSettings }
    );
    const orig = snapshot.original;
    const isAfterGstCoupon = snapshot.deduction_mode === 'after_gst';
    const taxPct = snapshot.tax_percentage;

    const preTaxDiscountOrig = isAfterGstCoupon
      ? orig.discount_amount
      : round2(orig.discount_amount + orig.coupon_amount);
    const preTaxRatio = orig.subtotal > 0 ? (preTaxDiscountOrig / orig.subtotal) : 0;
    const postGstCouponRatio = (isAfterGstCoupon && orig.subtotal > 0)
      ? (orig.coupon_amount / orig.subtotal)
      : 0;
    const normalDiscRatio = orig.subtotal > 0 ? (orig.discount_amount / orig.subtotal) : 0;
    const couponRatio = orig.subtotal > 0 ? (orig.coupon_amount / orig.subtotal) : 0;

    const enrichedItems = items.map((it) => {
      const qty = parseInt(it.quantity, 10) || 0;
      const refQty = parseInt(it.refunded_quantity, 10) || 0;
      const remQty = Math.max(0, qty - refQty);
      const price = parseFloat(it.price) || 0;
      const parsedItemTax = parseJsonField(it.tax_breakdown, null);
      const parsedRefItemTax = parseJsonField(it.refunded_tax_breakdown, []);
      const itemTaxesList = Array.isArray(parsedItemTax?.taxes)
        ? parsedItemTax.taxes
        : Array.isArray(parsedItemTax)
          ? parsedItemTax
          : null;

      const unitNormalDiscount = round2(price * normalDiscRatio);
      const unitCouponDiscount = round2(price * couponRatio);
      const unitPreTaxDiscount = round2(price * preTaxRatio);
      const unitNet = Math.max(0, round2(price - unitPreTaxDiscount));
      let unitTax = round2(unitNet * (taxPct / 100));
      if (itemTaxesList !== null && qty > 0) {
        const totalItemTax =
          parsedItemTax?.total_tax_amount != null
            ? Number(parsedItemTax.total_tax_amount)
            : itemTaxesList.reduce((s, t) => s + (Number(t.tax_amount) || 0), 0);
        unitTax = round2(totalItemTax / qty);
      }
      const unitPostGstCoupon = isAfterGstCoupon ? round2(price * postGstCouponRatio) : 0;
      const unitDiscount = round2(unitPreTaxDiscount + unitPostGstCoupon);
      const unitNetRefund = Math.max(0, round2(unitNet + unitTax - unitPostGstCoupon));

      return {
        ...it,
        tax_breakdown: parsedItemTax,
        refunded_tax_breakdown: Array.isArray(parsedRefItemTax) ? parsedRefItemTax : [],
        quantity: qty,
        refunded_quantity: refQty,
        remaining_quantity: remQty,
        can_refund: remQty > 0,
        unit_normal_discount: unitNormalDiscount,
        unit_coupon_discount: unitCouponDiscount,
        unit_discount: unitDiscount,
        unit_tax: unitTax,
        unit_net_refund: unitNetRefund,
      };
    });

    const [refundRows] = await db.execute(
      'SELECT * FROM order_refunds WHERE order_id = ? ORDER BY created_at DESC',
      [orderId]
    );
    const [refundPaymentRows] = await db.execute(
      `SELECT * FROM order_refund_payments WHERE order_id = ? AND refund_status = 'Completed' ORDER BY id ASC`,
      [orderId]
    );

    const parsedRefunds = refundRows.map((r) => {
      const parsedItems = parseJsonField(r.items, []);
      const parsedTaxBk = parseJsonField(r.refund_tax_breakdown, []);
      const parsedBk = parseJsonField(r.refund_breakdown, null);
      return {
        ...r,
        items: Array.isArray(parsedItems) ? parsedItems : [],
        refund_tax_breakdown: Array.isArray(parsedTaxBk) ? parsedTaxBk : [],
        refund_breakdown: parsedBk,
      };
    });

    const allocPreview = allocateRefundDestinations({
      order,
      orderPayments,
      previousRefunds: parsedRefunds,
      priorRefundPaymentRows: refundPaymentRows,
      currentRefundTotal: 0,
      isFinishingAllItems: false,
    });
    const refundDestinationTotals = buildRefundDestinationTotals(
      parsedRefunds,
      refundPaymentRows
    );

    const grandTotal = orig.final_total;
    const totalRefunded = parseFloat(order.total_refunded_amount) || 0;
    const remainingRefundableAmount = snapshot.previous_remaining.final_total;

    return res.status(200).json({
      success: true,
      order: {
        ...order,
        order_payments: orderPayments,
        original_payments: allocPreview.original_payments,
        refund_mode: allocPreview.mode,
        refund_destinations: allocPreview.original_destinations,
        already_refunded_by_method: allocPreview.already_refunded_by_method,
        refund_destination_totals: refundDestinationTotals,
        tax_breakdown: snapshot.original_tax_breakdown || [],
        refunded_tax_breakdown: snapshot.already_refunded_tax_breakdown || [],
        remaining_tax_breakdown: snapshot.previous_remaining_tax_breakdown || [],
        grand_total: grandTotal,
        total_refunded_amount: totalRefunded,
        refunded_coupon_amount: parseFloat(order.refunded_coupon_amount) || 0,
        remaining_refundable_amount: remainingRefundableAmount,
        refund_status: order.refund_status || 'No Refund',
        original_amount: orig.original_amount ?? parseFloat(order.original_amount) ?? orig.final_total,
        round_off_amount: orig.round_off_amount ?? (parseFloat(order.round_off_amount) || 0),
        payable_amount: orig.payable_amount ?? orig.final_total,
        round_off_enabled: snapshot.round_off_enabled,
        round_off_type: order.round_off_type || snapshot.round_off_type || null,
        round_off_value: order.round_off_value != null ? parseFloat(order.round_off_value) : snapshot.round_off_value,
        original_summary: snapshot.original,
        remaining_summary: snapshot.previous_remaining,
        refunded_summary: snapshot.already_refunded,
        original_tax_breakdown: snapshot.original_tax_breakdown || [],
        refunded_tax_breakdown_summary: snapshot.already_refunded_tax_breakdown || [],
        items: enrichedItems,
        previous_refunds: parsedRefunds,
      },
    });
  } catch (error) {
    console.error('getRefundableOrder error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// POST /api/orders/:id/refund - Process a Partial or Full Refund
async function processRefund(req, res) {
  let conn;
  try {
    const { id } = req.params;
    const orderId = parseInt(id, 10);
    if (isNaN(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid order ID.' });
    }

    let rawBody = req.body;
    if (typeof rawBody === 'string') {
      try {
        rawBody = JSON.parse(rawBody);
      } catch (_) {
        return res.status(400).json({ success: false, message: 'Invalid JSON request body.' });
      }
    }
    const safeBody = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody))
      ? rawBody
      : {};

    const rawRefundPaymentMethod = safeBody.refund_payment_method;
    const {
      refund_type: rawRefundType,
      return_type: rawReturnType,
      items = [],
      refund_reason,
      refund_payment_method = 'Cash',
      notes = '',
      terminal_id = null,
    } = safeBody;

    const refund_type = String(rawRefundType ?? rawReturnType ?? 'Partial').trim() || 'Partial';
    if (refund_type !== 'Partial' && refund_type !== 'Full') {
      return res.status(400).json({
        success: false,
        message: 'Invalid refund_type. Must be Partial or Full.',
      });
    }

    if (!refund_reason || !String(refund_reason).trim()) {
      return res.status(400).json({ success: false, message: 'Refund reason is required.' });
    }

    const businessId = req.businessId || req.user?.business_id || req.headers['x-business-id'] || safeBody.business_id || req.query.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    // 1. Lock the order row
    const [orderRows] = await conn.execute(
      'SELECT * FROM orders WHERE id = ? AND business_id = ? FOR UPDATE',
      [orderId, businessId]
    );

    if (orderRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const order = orderRows[0];

    const terminal = await resolveTerminal(terminal_id, businessId, conn);
    const refundLocCheck = await resolveOrderLocation(req, businessId, conn, {
      terminalRow: terminal,
      existingOrderRow: order,
      requireActive: false,
    });
    if (!refundLocCheck.valid) {
      await conn.rollback();
      return res.status(refundLocCheck.statusCode || 400).json({
        success: false,
        message: refundLocCheck.message,
      });
    }
    const refundLocationId = refundLocCheck.locationId;

    if (order.order_status !== 'Completed') {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Only completed orders can be refunded.',
      });
    }

    if (order.refund_status === 'Fully Refunded') {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'This order is already fully refunded.',
      });
    }

    // 2. Lock item rows
    const [dbItems] = await conn.execute(
      `SELECT id, order_id, product_id, variation_id, variation_sku, variation_barcode, variation_label,
                  product_name, quantity,
                  COALESCE(refunded_quantity, 0) AS refunded_quantity,
                  COALESCE(restored_quantity, 0) AS restored_quantity,
                  price, total, tax_breakdown,
                  COALESCE(refunded_tax_amount, 0) AS refunded_tax_amount,
                  refunded_tax_breakdown,
                  product_type, base_price, modifiers_total, combo_items_json
             FROM order_items
            WHERE order_id = ?
            FOR UPDATE`,
      [orderId]
    );

    await attachOrderItemModifiersAndCombos(conn, dbItems);

    if (dbItems.length === 0) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Order has no items.' });
    }

    const itemMap = new Map();
    for (const it of dbItems) {
      itemMap.set(it.id, it);
    }

    // 3. Resolve requested items and quantities
    const itemsToRefund = [];

    if (refund_type === 'Full') {
      for (const it of dbItems) {
        const qty = parseInt(it.quantity, 10) || 0;
        const refQty = parseInt(it.refunded_quantity, 10) || 0;
        const restoredQty = parseInt(it.restored_quantity, 10) || 0;
        const remaining = Math.max(0, qty - refQty - restoredQty);
        if (remaining > 0) {
          itemsToRefund.push({
            orderItem: it,
            refund_quantity: remaining,
          });
        }
      }
    } else {
      if (!Array.isArray(items) || items.length === 0) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: 'At least one item must be selected for partial refund.',
        });
      }

      for (const reqItem of items) {
        if (!reqItem || typeof reqItem !== 'object') continue;
        const itemId = parseInt(reqItem.order_item_id, 10);
        const reqQty = parseInt(reqItem.refund_quantity, 10);

        if (isNaN(reqQty) || reqQty <= 0) continue;

        const it = itemMap.get(itemId);
        if (!it) {
          await conn.rollback();
          return res.status(400).json({
            success: false,
            message: `Item with ID ${itemId} does not belong to this order.`,
          });
        }

        const qty = parseInt(it.quantity, 10) || 0;
        const refQty = parseInt(it.refunded_quantity, 10) || 0;
        const restoredQty = parseInt(it.restored_quantity, 10) || 0;
        const available = Math.max(0, qty - refQty - restoredQty);

        if (reqQty > available) {
          await conn.rollback();
          return res.status(400).json({
            success: false,
            message: `Cannot refund ${reqQty} units of "${it.product_name}". Only ${available} available.`,
          });
        }

        itemsToRefund.push({
          orderItem: it,
          refund_quantity: reqQty,
        });
      }
    }

    if (itemsToRefund.length === 0) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'No eligible items or quantities selected for refund.',
      });
    }

    // Check if this refund exhausts all remaining quantities on the entire order
    let isFinishingAllItems = true;
    for (const it of dbItems) {
      const qty = parseInt(it.quantity, 10) || 0;
      const refQty = parseInt(it.refunded_quantity, 10) || 0;
      const currentRef = itemsToRefund.find((x) => x.orderItem.id === it.id)?.refund_quantity || 0;
      if (refQty + currentRef < qty) {
        isFinishingAllItems = false;
        break;
      }
    }

    // 4. Calculations — Proportional from Original Order Snapshot using Cumulative Refunded Subtotal
    await attachCouponDetails([order], conn);

    let grossSubtotalRef = 0;
    const lineRawShares = [];
    for (const { orderItem, refund_quantity } of itemsToRefund) {
      const price = parseFloat(orderItem.price) || 0;
      const lineSubtotal = round2(refund_quantity * price);
      grossSubtotalRef = round2(grossSubtotalRef + lineSubtotal);
      lineRawShares.push({ orderItem, refund_quantity, price, lineSubtotal });
    }

    const refundRoSettings = await getBusinessRoundOffSettings(conn, businessId, refundLocationId);
    const snapshot = computeOrderRefundSnapshot(
      { ...order, items: dbItems },
      {
        currentRefundSubtotal: grossSubtotalRef,
        isAllRefunded: isFinishingAllItems,
        roundOffSettings: refundRoSettings,
        refundItems: itemsToRefund.map(({ orderItem, refund_quantity }) => ({
          order_item_id: orderItem.id,
          refund_quantity,
        })),
      }
    );

    grossSubtotalRef = snapshot.current_reduction.subtotal;
    const allocatedDiscountRef = snapshot.current_reduction.discount_amount;
    const allocatedCouponRef = snapshot.current_reduction.coupon_amount;
    const allocatedTaxableRef = snapshot.current_reduction.taxable_subtotal;
    const allocatedTaxRef = snapshot.current_reduction.tax_amount;
    const allocatedTotalInclGstRef = snapshot.current_reduction.total_incl_gst;
    const allocatedRoundOffRef = snapshot.current_reduction.round_off_amount || 0;
    const netRefundTotal = snapshot.current_reduction.final_total;
    const currentTaxBreakdownRef = snapshot.current_reduction_tax_breakdown || [];
    const itemTaxRefundsMap = snapshot.item_tax_refunds || {};
    const hasExactItemTaxRefunds = lineRawShares.every(
      ({ orderItem }) => Boolean(itemTaxRefundsMap[orderItem.id])
    );

    if (grossSubtotalRef <= 0 && netRefundTotal <= 0) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Calculated refund amount must be greater than zero.',
      });
    }

    // 5. Compute authoritative refund payment destinations from original payment breakdown
    let customerMeta = null;
    if (order.customer_id) {
      const [cMetaRows] = await conn.execute(
        'SELECT id, name, phone, credits, points FROM customers WHERE id = ? LIMIT 1',
        [order.customer_id]
      );
      if (cMetaRows.length > 0) customerMeta = cMetaRows[0];
    }

    const [orderPaymentRows] = await conn.execute(
      'SELECT id, payment_method, amount, reference_number FROM order_payments WHERE order_id = ? ORDER BY id ASC',
      [orderId]
    );
    const [priorRefundRows] = await conn.execute(
      'SELECT id, refund_total_amount, refund_payment_method, refund_status, refund_breakdown FROM order_refunds WHERE order_id = ? ORDER BY id ASC',
      [orderId]
    );
    const [priorOrpRows] = await conn.execute(
      `SELECT * FROM order_refund_payments WHERE order_id = ? AND refund_status = 'Completed' ORDER BY id ASC`,
      [orderId]
    );

    const paymentAllocation = allocateRefundDestinations({
      order: {
        ...order,
        customer_name: customerMeta?.name || null,
        customer_phone: customerMeta?.phone || null,
      },
      orderPayments: orderPaymentRows,
      previousRefunds: priorRefundRows,
      priorRefundPaymentRows: priorOrpRows,
      currentRefundTotal: netRefundTotal,
      isFinishingAllItems: isFinishingAllItems,
      requestedPaymentMethod: refund_payment_method,
    });

    const hasExplicitMethodInput =
      rawRefundPaymentMethod !== undefined &&
      rawRefundPaymentMethod !== null &&
      String(rawRefundPaymentMethod).trim() !== '';

    if (
      paymentAllocation.mode === 'credits_only' &&
      hasExplicitMethodInput &&
      !isCreditsMethod(rawRefundPaymentMethod) &&
      normalizePaymentMethodName(rawRefundPaymentMethod).toLowerCase() !== 'split'
    ) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Orders paid with Credits or Points can only be refunded to Customer Credits.',
      });
    }

    let creditsRestoreAmount = round2(paymentAllocation.credits_restored || 0);
    let updatedCustomerCredits = null;
    if (creditsRestoreAmount > 0) {
      if (!order.customer_id) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: 'Cannot restore Credits refund because no customer is assigned to this order.',
        });
      }
      const [lockedCustRows] = await conn.execute(
        'SELECT id, credits, points FROM customers WHERE id = ? FOR UPDATE',
        [order.customer_id]
      );
      if (lockedCustRows.length === 0) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: 'Assigned customer not found for Credits refund restoration.',
        });
      }
      const prevCredits = round2(parseFloat(lockedCustRows[0].credits || 0));
      updatedCustomerCredits = round2(prevCredits + creditsRestoreAmount);
      await conn.execute(
        'UPDATE customers SET credits = ? WHERE id = ?',
        [updatedCustomerCredits, order.customer_id]
      );
    }

    const effectiveRefundPaymentMethod = paymentAllocation.summary_payment_method;
    const cashRefundPortion = round2(paymentAllocation.cash_refund_amount || 0);
    const refundBreakdownJson = JSON.stringify(paymentAllocation.refund_breakdown);

    // Allocate exact line breakdown proportional to lineSubtotal (using stored per-item tax breakdown when available)
    const refundedLines = [];
    let accDisc = 0;
    let accCoup = 0;
    let accTax = 0;
    let accTotal = 0;
    lineRawShares.forEach(({ orderItem, refund_quantity, price, lineSubtotal }, idx) => {
      const isLast = idx === lineRawShares.length - 1;
      const shareRatio = grossSubtotalRef > 0 ? lineSubtotal / grossSubtotalRef : 0;
      const lineDisc = isLast
        ? round2(allocatedDiscountRef - accDisc)
        : round2(allocatedDiscountRef * shareRatio);
      const lineCoup = isLast
        ? round2(allocatedCouponRef - accCoup)
        : round2(allocatedCouponRef * shareRatio);
      const itemTaxSnap = itemTaxRefundsMap[orderItem.id];
      const lineTax = hasExactItemTaxRefunds && itemTaxSnap
        ? round2(itemTaxSnap.total_tax_amount)
        : isLast
          ? round2(allocatedTaxRef - accTax)
          : round2(allocatedTaxRef * shareRatio);
      const lineTotal = isLast
        ? round2(netRefundTotal - accTotal)
        : hasExactItemTaxRefunds && itemTaxSnap
          ? round2(Math.max(0, lineSubtotal - lineDisc + lineTax - lineCoup))
          : round2(netRefundTotal * shareRatio);

      accDisc = round2(accDisc + lineDisc);
      accCoup = round2(accCoup + lineCoup);
      accTax = round2(accTax + lineTax);
      accTotal = round2(accTotal + lineTotal);

      refundedLines.push({
        order_item_id: orderItem.id,
        product_id: orderItem.product_id,
        variation_id: orderItem.variation_id || null,
        variation_sku: orderItem.variation_sku || null,
        variation_label: orderItem.variation_label || null,
        product_name: orderItem.product_name,
        product_type: orderItem.product_type || 'normal',
        base_price: orderItem.base_price != null ? Number(orderItem.base_price) : price,
        modifiers_total: Number(orderItem.modifiers_total || 0),
        combo_items: Array.isArray(orderItem.combo_items) ? orderItem.combo_items : [],
        modifiers: Array.isArray(orderItem.modifiers) ? orderItem.modifiers : [],
        original_quantity: parseInt(orderItem.quantity, 10),
        refund_quantity: refund_quantity,
        unit_price: price,
        item_subtotal: lineSubtotal,
        item_discount: lineDisc,
        item_coupon_discount: lineCoup,
        item_tax: lineTax,
        item_tax_breakdown: itemTaxSnap?.taxes || [],
        item_net_refund: lineTotal,
      });
    });

    // 6. Generate Refund Number
    const [cntRows] = await conn.execute(
      'SELECT COUNT(*) AS cnt FROM order_refunds WHERE order_id = ?',
      [orderId]
    );
    const refundIdx = (cntRows[0]?.cnt || 0) + 1;
    const refundNumber = `RFND-${order.order_number}-${refundIdx}`;

    // Attribution

    const termId = terminal?.id ?? (order.terminal_id || null);
    const termName = terminal?.terminal_name ?? (order.terminal_name || null);
    const termType = terminal?.terminal_type ?? (order.terminal_type || null);
    const userId = req.user?.id ?? null;
    const userName = req.user?.username ?? null;

    // Look up active Primary cash shift for this business location
    let cashShiftId = null;
    const [openShifts] = await conn.execute(
      `SELECT id FROM cash_shifts WHERE business_id = ? AND location_id = ? AND status = 'Open' ORDER BY id DESC LIMIT 1`,
      [businessId, refundLocationId]
    );
    if (openShifts.length > 0) {
      cashShiftId = openShifts[0].id;
    } else if (termType === 'Sub' && cashRefundPortion > 0) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        register_closed: true,
        message: 'Cash Register is not opened for today. Please open the Cash Register from the Primary Terminal before proceeding with cash refunds.',
      });
    }

    // 7. Insert into order_refunds and itemized order_refund_payments
    const refundTaxBreakdownJson =
      Array.isArray(currentTaxBreakdownRef) && currentTaxBreakdownRef.length > 0
        ? JSON.stringify(currentTaxBreakdownRef)
        : null;
    const [refundResult] = await conn.execute(
      `INSERT INTO order_refunds
        (refund_number, order_id, business_id, location_id, customer_id, refund_type, refund_subtotal,
         refund_discount_amount, refund_coupon_amount, refund_taxable_subtotal,
         refund_tax_amount, refund_tax_breakdown, refund_round_off_amount, refund_total_incl_gst, refund_total_amount,
         refund_reason, refund_payment_method, refund_breakdown, refund_status,
         terminal_id, terminal_name, terminal_type, user_id, username, notes, items, cash_shift_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Completed', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        refundNumber,
        orderId,
        businessId,
        refundLocationId,
        order.customer_id || null,
        refund_type,
        grossSubtotalRef,
        allocatedDiscountRef,
        allocatedCouponRef,
        allocatedTaxableRef,
        allocatedTaxRef,
        refundTaxBreakdownJson,
        allocatedRoundOffRef,
        allocatedTotalInclGstRef,
        netRefundTotal,
        String(refund_reason).trim(),
        String(effectiveRefundPaymentMethod).trim(),
        refundBreakdownJson,
        termId,
        termName,
        termType,
        userId,
        userName,
        notes ? String(notes).trim() : null,
        JSON.stringify(refundedLines),
        cashShiftId,
      ]
    );

    const refundId = refundResult.insertId;

    for (const alloc of paymentAllocation.active_allocations) {
      await conn.execute(
        `INSERT INTO order_refund_payments
              (refund_id, order_id, business_id, location_id, cash_shift_id, terminal_id, customer_id,
               source_payment_method, refund_method, amount, refund_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Completed')`,
        [
          refundId,
          orderId,
          String(businessId).trim(),
          refundLocationId,
          cashShiftId,
          termId,
          order.customer_id || null,
          String(alloc.source_payment_method || alloc.refund_method).trim().substring(0, 100),
          String(alloc.refund_method).trim().substring(0, 100),
          round2(alloc.amount),
        ]
      );
    }

    // 8. Update order_items refunded_quantity + cumulative refunded_tax_breakdown
    for (const { order_item_id, refund_quantity, item_tax, item_tax_breakdown } of refundedLines) {
      const origItemRow = dbItems.find((it) => Number(it.id) === Number(order_item_id));
      const prevRefTaxArr = parseJsonField(origItemRow?.refunded_tax_breakdown, []);
      const mergedItemTaxMap = new Map();
      if (Array.isArray(prevRefTaxArr)) {
        for (const prevT of prevRefTaxArr) {
          const tk = taxComponentKey(prevT);
          mergedItemTaxMap.set(tk, {
            tax_id: prevT.tax_id ?? null,
            name: String(prevT.name || 'Tax').trim(),
            percentage: Number(prevT.percentage) || 0,
            tax_amount: round2(Number(prevT.tax_amount) || 0),
            ...(prevT.tax_source ? { tax_source: prevT.tax_source } : {}),
          });
        }
      }
      for (const curT of item_tax_breakdown || []) {
        const tk = taxComponentKey(curT);
        if (!mergedItemTaxMap.has(tk)) {
          mergedItemTaxMap.set(tk, {
            tax_id: curT.tax_id ?? null,
            name: String(curT.name || 'Tax').trim(),
            percentage: Number(curT.percentage) || 0,
            tax_amount: 0,
            ...(curT.tax_source ? { tax_source: curT.tax_source } : {}),
          });
        }
        const ex = mergedItemTaxMap.get(tk);
        ex.tax_amount = round2(ex.tax_amount + (Number(curT.tax_amount) || 0));
      }
      const nextItemRefTaxes = Array.from(mergedItemTaxMap.values());
      await conn.execute(
        'UPDATE order_items SET refunded_quantity = refunded_quantity + ?, refunded_tax_amount = refunded_tax_amount + ?, refunded_tax_breakdown = ? WHERE id = ? AND order_id = ?',
        [
          refund_quantity,
          round2(item_tax || 0),
          nextItemRefTaxes.length > 0 ? JSON.stringify(nextItemRefTaxes) : null,
          order_item_id,
          orderId,
        ]
      );
    }

    // 9. Update orders cumulative totals and status (authoritative cumulative values from original)
    const newRefundStatus = isFinishingAllItems ? 'Fully Refunded' : 'Partially Refunded';
    const cumRef = snapshot.cumulative_refunded;
    const cumRefTaxBreakdownJson =
      Array.isArray(snapshot.cumulative_refunded_tax_breakdown) &&
        snapshot.cumulative_refunded_tax_breakdown.length > 0
        ? JSON.stringify(snapshot.cumulative_refunded_tax_breakdown)
        : null;

    await conn.execute(
      `UPDATE orders SET
        refund_status = ?,
        total_refunded_amount = ?,
        refunded_subtotal = ?,
        refunded_discount_amount = ?,
        refunded_coupon_amount = ?,
        refunded_tax_amount = ?,
        refunded_tax_breakdown = ?,
        refunded_round_off_amount = ?
       WHERE id = ?`,
      [
        newRefundStatus,
        cumRef.final_total,
        cumRef.subtotal,
        cumRef.discount_amount,
        cumRef.coupon_amount,
        cumRef.tax_amount,
        cumRefTaxBreakdownJson,
        cumRef.round_off_amount || 0,
        orderId,
      ]
    );

    // 10. Restore stock for refunded items (unless restock is explicitly false)
    const shouldRestock = safeBody.restock !== false;
    const stockUpdatesOnRefund = [];

    if (shouldRestock) {
      const itemsToRestore = [];
      for (const { order_item_id, refund_quantity } of refundedLines) {
        const itemRow = itemMap.get(order_item_id) || dbItems.find((it) => it.id === order_item_id);
        if (itemRow && itemRow.product_id && refund_quantity > 0) {
          itemsToRestore.push({
            order_item_id: itemRow.id,
            product_id: itemRow.product_id,
            variation_id: itemRow.variation_id || null,
            quantity: refund_quantity,
          });
        }
      }
      if (itemsToRestore.length > 0) {
        const restored = await stockService.restoreOrderStock(conn, {
          businessId,
          locationId: refundLocationId,
          items: itemsToRestore,
          orderId,
          terminalId: termId,
          userId,
          changeType: 'Refund',
          notes: `Restocked from Refund #${refundNumber}`,
          enforceOrderItemCap: false, // `refunded_quantity` already updated above under item lock
        });
        stockUpdatesOnRefund.push(...restored);
      }
    }

    await conn.commit();

    if (stockUpdatesOnRefund.length > 0) {
      try {
        emitToBusiness(businessId, 'stock.updated', {
          business_id: businessId,
          location_id: refundLocationId,
          updates: stockUpdatesOnRefund,
        });
      } catch (stockEmitErr) {
        console.error('stock broadcast error on refund:', stockEmitErr.message);
      }
    }

    // 10. Broadcast via socket
    try {
      emitToBusiness(businessId, 'order.refunded', {
        business_id: businessId,
        location_id: refundLocationId,
        order_id: orderId,
        order_number: order.order_number,
        refund_id: refundId,
        refund_number: refundNumber,
        refund_total_amount: netRefundTotal,
        refund_status: newRefundStatus,
        refund_reason: String(refund_reason).trim(),
        username: userName,
        timestamp: new Date().toISOString(),
      });
    } catch (sockErr) {
      console.error('order.refunded broadcast error:', sockErr.message);
    }

    const remainingBalance = snapshot.new_remaining.final_total;

    return res.status(201).json({
      success: true,
      message: `${refund_type} refund processed successfully.`,
      updated_stocks: stockUpdatesOnRefund,
      refund: {
        id: refundId,
        refund_number: refundNumber,
        order_id: orderId,
        order_number: order.order_number,
        location_id: refundLocationId,
        refund_type: refund_type,
        refund_subtotal: grossSubtotalRef,
        refund_discount_amount: allocatedDiscountRef,
        refund_coupon_amount: allocatedCouponRef,
        refund_taxable_subtotal: allocatedTaxableRef,
        refund_tax_amount: allocatedTaxRef,
        refund_tax_breakdown: currentTaxBreakdownRef,
        refund_round_off_amount: allocatedRoundOffRef,
        refund_total_incl_gst: allocatedTotalInclGstRef,
        refund_total_amount: netRefundTotal,
        round_off_enabled: snapshot.round_off_enabled,
        round_off_type: order.round_off_type || snapshot.round_off_type || null,
        round_off_value: order.round_off_value != null ? parseFloat(order.round_off_value) : snapshot.round_off_value,
        tax_percentage: snapshot.tax_percentage,
        coupon_name: (Array.isArray(order.applied_coupons) && order.applied_coupons.length > 0)
          ? order.applied_coupons.map((c) => c.coupon_name).filter(Boolean).join(', ')
          : (order.coupon_details?.coupon_name || order.coupon_name || null),
        coupon_code: order.coupon_details?.coupon_code || order.applied_coupon_code || null,
        coupon_type: order.coupon_details?.coupon_type || null,
        coupon_deduction_mode: snapshot.deduction_mode,
        applied_coupons: Array.isArray(order.applied_coupons) ? order.applied_coupons : [],
        coupon_details_list: Array.isArray(order.coupon_details_list) ? order.coupon_details_list : [],
        refund_reason: refund_reason,
        refund_payment_method: effectiveRefundPaymentMethod,
        refund_breakdown: paymentAllocation.refund_breakdown,
        refund_destinations: paymentAllocation.refund_breakdown.destinations,
        credits_restored: creditsRestoreAmount,
        updated_customer_credits: updatedCustomerCredits,
        customer_id: order.customer_id || null,
        customer_name: customerMeta?.name || null,
        customer_phone: customerMeta?.phone || null,
        refund_status: newRefundStatus,
        remaining_balance: remainingBalance,
        original_summary: snapshot.original,
        remaining_summary: snapshot.new_remaining,
        original_tax_breakdown: snapshot.original_tax_breakdown || [],
        remaining_tax_breakdown: snapshot.new_remaining_tax_breakdown || [],
        created_at: new Date().toISOString(),
        items: refundedLines,
      },
    });
  } catch (error) {
    if (conn) {
      try { await conn.rollback(); } catch (_) { }
    }
    console.error('processRefund error:', error);
    return res.status(500).json({ success: false, message: 'Failed to process refund: ' + error.message });
  } finally {
    if (conn) conn.release();
  }
}

// GET /api/orders/:id/refunds - Get all refund receipts for an order
async function getOrderRefunds(req, res) {
  try {
    const { id } = req.params;
    const orderId = parseInt(id, 10);
    if (isNaN(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid order ID.' });
    }

    const businessId = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.query.business_id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const locFilter = buildLocationFilterSql('location_id', req);
    const [rows] = await db.execute(
      `SELECT * FROM order_refunds WHERE order_id = ? AND business_id = ? AND ${locFilter.clause} ORDER BY created_at DESC`,
      [orderId, businessId, ...locFilter.params]
    );
    const [orpRows] = await db.execute(
      `SELECT * FROM order_refund_payments WHERE order_id = ? AND business_id = ? AND ${locFilter.clause} AND refund_status = 'Completed' ORDER BY id ASC`,
      [orderId, businessId, ...locFilter.params]
    );
    const orpByRefund = new Map();
    for (const rp of orpRows) {
      if (!orpByRefund.has(rp.refund_id)) orpByRefund.set(rp.refund_id, []);
      orpByRefund.get(rp.refund_id).push(rp);
    }

    const refunds = rows.map((r) => {
      const items = parseJsonField(r.items, []);
      const refundTaxBreakdown = parseJsonField(r.refund_tax_breakdown, []);
      const refundBreakdown = parseJsonField(r.refund_breakdown, null);
      return {
        ...r,
        items: Array.isArray(items) ? items : [],
        refund_tax_breakdown: Array.isArray(refundTaxBreakdown) ? refundTaxBreakdown : [],
        refund_breakdown: refundBreakdown,
        refund_payments: orpByRefund.get(r.id) || [],
      };
    });

    return res.status(200).json({ success: true, refunds });
  } catch (error) {
    console.error('getOrderRefunds error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

module.exports = {
  createOrder,
  createTakeawayOrder,
  getOrders,
  getOrderStats,
  getPendingEmergencyTrainOrders,
  deleteCancelledOrders,
  deleteOrderById,
  getOrderById,
  getActiveOrderByTable,
  appendItemsToTableOrder,
  updateOrderStatus,
  claimKitchenPrint,
  claimKitchenBatch,
  settleKitchenBatch,
  getKitchenPending,
  getRefundableOrder,
  processRefund,
  getOrderRefunds,
  resolveCustomerRecord,
  resolveOrderLocation,
  resolvePaymentMethod,
  resolveTerminal,
  findOpenCashShiftId,
  validateOrderPayments,
  recordOrderPayments,
  applyOrderPointsOnCompletion,
  applyOrderLocationStockDelta,
  redeemAndSnapshotCoupons,
  shouldRunOrderCommission,
  generateOrderNumber,
  itemKeyFor,
  computeKitchenDelta,
  stripOrderCommissionFields,
  hydrateOrders,
};
