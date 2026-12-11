const db = require('../config/db');
const {
  VALID_STATUSES,
  COUPON_OVERRIDE_COLS,
  buildEffectiveCouponSelectSql,
  round2,
  normalizeCouponCode,
  normalizeCouponType,
  normalizeDiscountType,
  toYmd,
  parseTimeToSeconds,
  getLocalDateParts,
  formatCouponRow,
  computeNormalDiscount,
  computeOrderTotals,
  validateCouponForCart,
  validateCouponsForCart,
} = require('../utils/couponValidator');
const { getBusinessTaxConfig } = require('../utils/taxHelper');
const {
  buildJunctionLocationFilterSql,
  buildDefaultOverrideJoinSql,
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
} = require('../utils/locationValidator');

async function authorizeCouponAccess(couponId, req) {
  if (!req || !req.locationScope) return true;
  const [rows] = await db.execute(
    'SELECT location_id FROM coupon_locations WHERE coupon_id = ?',
    [couponId]
  );
  if (rows.length === 0) return true;
  const locIds = rows.map((r) => Number(r.location_id));
  if (req.locationScope === 'all') {
    return Array.isArray(req.locationIds) && locIds.some((id) => req.locationIds.includes(id));
  }
  return locIds.includes(Number(req.locationId));
}

function resolveBusinessId(req) {
  const b = req.businessId || req.user?.business_id || req.headers['x-business-id'] || req.query.business_id || req.body?.business_id;
  return b ? String(b).trim() : null;
}

async function getConfiguredTaxPercentage(businessId) {
  return getBusinessDefaultTaxPercentage(db, businessId);
}

function isValidYmd(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function validateAndNormalizePayload(body = {}) {
  const couponName = String(body.coupon_name ?? '').trim();
  if (!couponName) {
    return { ok: false, message: 'Coupon Name is required.' };
  }
  if (couponName.length > 150) {
    return { ok: false, message: 'Coupon Name must be 150 characters or fewer.' };
  }

  const rawCode = normalizeCouponCode(body.coupon_code);
  if (!rawCode) {
    return { ok: false, message: 'Coupon Code is required.' };
  }
  if (!/^[A-Z0-9_-]{2,64}$/.test(rawCode)) {
    return {
      ok: false,
      message: 'Coupon Code must be 2–64 characters using only letters, numbers, "-" or "_".',
    };
  }

  const couponType = normalizeCouponType(body.coupon_type);
  if (!couponType) {
    return {
      ok: false,
      message: 'Coupon Type must be Discount, Promo Code, or Voucher.',
    };
  }

  const discountType = normalizeDiscountType(body.discount_type);
  if (!discountType) {
    return {
      ok: false,
      message: 'Discount Type must be fixed or percentage.',
    };
  }

  const discountValue = Number(body.discount_value);
  if (!Number.isFinite(discountValue) || discountValue <= 0) {
    return {
      ok: false,
      message: 'Discount Value must be greater than 0.',
    };
  }
  if (discountType === 'percentage' && discountValue > 100) {
    return {
      ok: false,
      message: 'Percentage discount value cannot exceed 100%.',
    };
  }

  const minPurchaseRaw =
    body.min_purchase_amount !== undefined && body.min_purchase_amount !== null && String(body.min_purchase_amount).trim() !== ''
      ? Number(body.min_purchase_amount)
      : 0;
  if (!Number.isFinite(minPurchaseRaw) || minPurchaseRaw < 0) {
    return {
      ok: false,
      message: 'Minimum Purchase Amount must be 0 or greater.',
    };
  }

  const minQuantityRaw =
    body.min_quantity !== undefined && body.min_quantity !== null && String(body.min_quantity).trim() !== ''
      ? Number(body.min_quantity)
      : 1;
  if (!Number.isInteger(minQuantityRaw) || minQuantityRaw < 1) {
    return {
      ok: false,
      message: 'Minimum Quantity must be a whole number of at least 1.',
    };
  }

  const rawTotalQty = body.total_quantity !== undefined ? body.total_quantity : body.coupon_quantity;
  const totalQuantity = Number(rawTotalQty);
  if (!Number.isInteger(totalQuantity) || totalQuantity < 1) {
    return {
      ok: false,
      message: 'Coupon Quantity must be a whole number of at least 1.',
    };
  }

  const startDate = toYmd(body.start_date);
  const endDate = toYmd(body.end_date);
  if (!isValidYmd(startDate)) {
    return { ok: false, message: 'Valid Start Date (YYYY-MM-DD) is required.' };
  }
  if (!isValidYmd(endDate)) {
    return { ok: false, message: 'Valid End Date (YYYY-MM-DD) is required.' };
  }
  if (endDate < startDate) {
    return { ok: false, message: 'End Date cannot be earlier than Start Date.' };
  }

  const startTimeParsed = parseTimeToSeconds(body.start_time);
  const rawEndTimeStr = String(body.end_time ?? '').trim();
  const endTimeParsed = parseTimeToSeconds(rawEndTimeStr);
  if (!startTimeParsed) {
    return { ok: false, message: 'Valid Start Time (HH:MM or HH:MM:SS) is required.' };
  }
  if (!endTimeParsed) {
    return { ok: false, message: 'Valid End Time (HH:MM or HH:MM:SS) is required.' };
  }

  // Normalize "23:59" (without seconds) to "23:59:59" so end-of-day stays valid through 23:59:59.
  const endTimeHms =
    /^23:59$/.test(rawEndTimeStr)
      ? '23:59:59'
      : endTimeParsed.hms;
  const endTimeSeconds =
    endTimeHms === '23:59:59' ? 86399 : endTimeParsed.seconds;

  if (endTimeSeconds <= startTimeParsed.seconds) {
    return { ok: false, message: 'End Time must be later than Start Time.' };
  }

  const rawStatus = body.status !== undefined && body.status !== null && String(body.status).trim() !== ''
    ? String(body.status).trim()
    : 'Active';
  const normalizedStatus = VALID_STATUSES.find((s) => s.toLowerCase() === rawStatus.toLowerCase());
  if (!normalizedStatus) {
    return { ok: false, message: 'Status must be Active or Inactive.' };
  }

  return {
    ok: true,
    data: {
      coupon_name: couponName,
      coupon_code: rawCode,
      coupon_type: couponType,
      discount_type: discountType,
      discount_value: round2(discountValue),
      min_purchase_amount: round2(minPurchaseRaw),
      min_quantity: minQuantityRaw,
      total_quantity: totalQuantity,
      start_date: startDate,
      end_date: endDate,
      start_time: startTimeParsed.hms,
      end_time: endTimeHms,
      status: normalizedStatus,
    },
  };
}

/**
 * Validates and normalizes coupon override columns against an existing base row.
 */
function buildCouponLocationOverrideValues(input = {}, baseRow = {}) {
  const merged = {
    coupon_name: input.coupon_name ?? baseRow.coupon_name,
    coupon_code: input.coupon_code ?? baseRow.coupon_code,
    coupon_type: input.coupon_type ?? baseRow.coupon_type,
    discount_type: input.discount_type ?? baseRow.discount_type,
    discount_value: input.discount_value ?? baseRow.discount_value,
    min_purchase_amount:
      input.min_purchase_amount !== undefined ? input.min_purchase_amount : baseRow.min_purchase_amount,
    min_quantity: input.min_quantity !== undefined ? input.min_quantity : baseRow.min_quantity,
    total_quantity:
      input.total_quantity !== undefined
        ? input.total_quantity
        : (input.coupon_quantity !== undefined ? input.coupon_quantity : baseRow.total_quantity),
    start_date: input.start_date !== undefined ? input.start_date : toYmd(baseRow.start_date),
    end_date: input.end_date !== undefined ? input.end_date : toYmd(baseRow.end_date),
    start_time: input.start_time !== undefined ? input.start_time : baseRow.start_time,
    end_time: input.end_time !== undefined ? input.end_time : baseRow.end_time,
    status: input.status !== undefined ? input.status : baseRow.status,
  };
  const v = validateAndNormalizePayload(merged);
  if (!v.ok) return v;
  return {
    ok: true,
    values: {
      discount_type: v.data.discount_type,
      discount_value: v.data.discount_value,
      min_purchase_amount: v.data.min_purchase_amount,
      min_quantity: v.data.min_quantity,
      total_quantity: v.data.total_quantity,
      start_date: v.data.start_date,
      end_date: v.data.end_date,
      start_time: v.data.start_time,
      end_time: v.data.end_time,
      status: v.data.status,
    },
  };
}

/**
 * Fetches and formats a single coupon (with optional location override hydration).
 */
async function fetchFormattedCouponById(couponId, readLocId = null) {
  const singleLoc = Boolean(readLocId);
  const ovJoin = singleLoc
    ? {
        joinSql: 'LEFT JOIN coupon_locations cpl_ov ON cpl_ov.coupon_id = c.id AND cpl_ov.location_id = ?',
        params: [readLocId],
      }
    : buildDefaultOverrideJoinSql('coupon_locations', 'coupon_id', 'c', 'cpl_ov', {});
  const sql = `SELECT ${buildEffectiveCouponSelectSql('c', 'cpl_ov')}
       FROM coupons c
       ${ovJoin.joinSql}
      WHERE c.id = ?`;
  const params = [...ovJoin.params, couponId];
  const [rows] = await db.execute(sql, params);
  if (rows.length === 0) return null;
  const [locMap, ovMap] = await Promise.all([
    hydrateLocationsMap('coupon_locations', 'coupon_id', [couponId], db),
    hydrateLocationOverridesMap('coupon_locations', 'coupon_id', [couponId], COUPON_OVERRIDE_COLS, db),
  ]);
  return formatCouponRow(rows[0], locMap.get(Number(couponId)) || [], ovMap.get(Number(couponId)) || [], readLocId);
}

/**
 * GET /api/coupons
 * Admin endpoint: lists all coupons for this business with optional filters.
 */
async function getCoupons(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const { status, coupon_type, search } = req.query;
    const readLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const singleLoc = Boolean(readLocId);

    const locFilter = buildJunctionLocationFilterSql('coupon_locations', 'coupon_id', 'c', req);
    const ovJoin = singleLoc
      ? {
          joinSql: ' LEFT JOIN coupon_locations cpl_ov ON cpl_ov.coupon_id = c.id AND cpl_ov.location_id = ?',
          params: [readLocId],
        }
      : buildDefaultOverrideJoinSql('coupon_locations', 'coupon_id', 'c', 'cpl_ov', req);
    const conditions = ['c.business_id = ?', locFilter.clause];
    const params = [...ovJoin.params, businessId, ...locFilter.params];

    if (status && VALID_STATUSES.includes(status)) {
      conditions.push("COALESCE(cpl_ov.status, 'Active') = ?");
      params.push(status);
    }

    if (coupon_type) {
      const normType = normalizeCouponType(coupon_type);
      if (normType) {
        conditions.push('c.coupon_type = ?');
        params.push(normType);
      }
    }

    if (search && String(search).trim() !== '') {
      const q = `%${String(search).trim()}%`;
      conditions.push('(c.coupon_name LIKE ? OR c.coupon_code LIKE ?)');
      params.push(q, q);
    }

    const [rows] = await db.execute(
      `SELECT ${buildEffectiveCouponSelectSql('c', 'cpl_ov')}
         FROM coupons c
         ${ovJoin.joinSql}
        WHERE ${conditions.join(' AND ')}
        ORDER BY c.id DESC`,
      params
    );
    const ids = rows.map((r) => r.id);
    const [locMap, ovMap] = await Promise.all([
      hydrateLocationsMap('coupon_locations', 'coupon_id', ids, db),
      hydrateLocationOverridesMap('coupon_locations', 'coupon_id', ids, COUPON_OVERRIDE_COLS, db),
    ]);

    return res.status(200).json({
      success: true,
      coupons: rows.map((r) =>
        formatCouponRow(r, locMap.get(Number(r.id)) || [], ovMap.get(Number(r.id)) || [], readLocId)
      ),
    });
  } catch (error) {
    console.error('getCoupons error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch coupons.',
    });
  }
}

/**
 * POST /api/coupons
 * Admin endpoint: creates a new coupon.
 */
async function createCoupon(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const validated = validateAndNormalizePayload(req.body);
    if (!validated.ok) {
      return res.status(400).json({
        success: false,
        message: validated.message,
      });
    }

    const locCheck = await resolveWriteLocationIds(req, { multi: true });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const writeLocationIds = locCheck.locationIds;

    const d = validated.data;

    const [dupRows] = await db.execute(
      'SELECT id FROM coupons WHERE business_id = ? AND UPPER(TRIM(coupon_code)) = ? LIMIT 1',
      [businessId, d.coupon_code]
    );
    if (dupRows.length > 0) {
      return res.status(409).json({
        success: false,
        message: `Coupon code "${d.coupon_code}" already exists.`,
      });
    }

    const [insertRes] = await db.execute(
      `INSERT INTO coupons (
         business_id, coupon_name, coupon_code, coupon_type
       ) VALUES (?, ?, ?, ?)`,
      [
        businessId,
        d.coupon_name,
        d.coupon_code,
        d.coupon_type,
      ]
    );
    const initOvValues = {
      discount_type: d.discount_type,
      discount_value: d.discount_value,
      min_purchase_amount: d.min_purchase_amount,
      min_quantity: d.min_quantity,
      total_quantity: d.total_quantity,
      redeemed_quantity: 0,
      start_date: d.start_date,
      end_date: d.end_date,
      start_time: d.start_time,
      end_time: d.end_time,
      status: d.status,
    };
    await upsertEntityLocationOverrides(
      db,
      'coupon_locations',
      'coupon_id',
      businessId,
      insertRes.insertId,
      writeLocationIds.map((lid) => ({ location_id: lid, values: initOvValues })),
      COUPON_OVERRIDE_COLS
    );

    const createdCoupon = await fetchFormattedCouponById(insertRes.insertId, writeLocationIds[0] || null);

    return res.status(201).json({
      success: true,
      message: 'Coupon created successfully.',
      coupon: createdCoupon,
    });
  } catch (error) {
    if (error && error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({
        success: false,
        message: 'A coupon with this coupon code already exists.',
      });
    }
    console.error('createCoupon error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to create coupon.',
    });
  }
}

/**
 * PUT /api/coupons/:id
 * Admin endpoint: updates an existing coupon.
 */
async function updateCoupon(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const couponId = parseInt(req.params.id, 10);
    if (!couponId || isNaN(couponId)) {
      return res.status(400).json({ success: false, message: 'Valid coupon ID is required.' });
    }

    const [existingRows] = await db.execute(
      'SELECT * FROM coupons WHERE id = ? AND business_id = ? LIMIT 1',
      [couponId, businessId]
    );
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Coupon not found.' });
    }
    if (!(await authorizeCouponAccess(couponId, req))) {
      return res.status(403).json({ success: false, message: 'Coupon belongs to another business location.' });
    }
    const existing = existingRows[0];
    const oldLocIds = await getEntityLocationIds(db, 'coupon_locations', 'coupon_id', couponId);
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

    const normalizeCouponAssignments = (rawList, fallbackRow) => {
      const list = [];
      for (const item of rawList) {
        const mode = String(item?.mode || 'same').toLowerCase();
        if (mode === 'custom' || mode === 'another') {
          const ovRes = buildCouponLocationOverrideValues(item.values || {}, fallbackRow);
          if (!ovRes.ok) return { ok: false, message: `Location ${item.location_id}: ${ovRes.message}` };
          list.push({
            location_id: item.location_id,
            mode: 'custom',
            values: { ...ovRes.values, redeemed_quantity: 0 },
          });
        } else {
          list.push({ location_id: item.location_id, mode: 'same' });
        }
      }
      return { ok: true, assignments: list };
    };

    // Mode A: Assign additional location(s) from the Edit popup
    if (editScopeRaw === 'assign_locations') {
      const sourceLocId = parseLocationIds([req.body?.source_location_id ?? req.query?.source_location_id])[0] || oldLocIds[0] || null;
      let baseRow = existing;
      if (sourceLocId) {
        const [srcRows] = await db.execute(
          `SELECT ${buildEffectiveCouponSelectSql('c', 'cpl_ov')}
             FROM coupons c
             LEFT JOIN coupon_locations cpl_ov ON cpl_ov.coupon_id = c.id AND cpl_ov.location_id = ?
            WHERE c.id = ?`,
          [sourceLocId, couponId]
        );
        if (srcRows.length > 0) baseRow = srcRows[0];
      }
      const baseOv = buildCouponLocationOverrideValues(req.body || {}, baseRow);
      if (!baseOv.ok) return res.status(400).json({ success: false, message: baseOv.message });
      const normRes = normalizeCouponAssignments(newLocationAssignments, baseRow);
      if (!normRes.ok) return res.status(400).json({ success: false, message: normRes.message });
      if (normRes.assignments.length === 0) {
        return res.status(400).json({ success: false, message: 'Select at least one unassigned location to add.' });
      }
      const scopeRes = await applyLocationScopedEdit(db, {
        junctionTable: 'coupon_locations',
        fkColumn: 'coupon_id',
        businessId,
        entityId: couponId,
        targetLocationId: null,
        currentValues: { ...baseOv.values, redeemed_quantity: 0 },
        newLocationAssignments: normRes.assignments,
        allowedCols: COUPON_OVERRIDE_COLS,
        user: req.user || null,
      });
      if (!scopeRes.valid) {
        return res.status(scopeRes.statusCode || 400).json({ success: false, message: scopeRes.message });
      }
      const previewCoupon = await fetchFormattedCouponById(couponId, sourceLocId || scopeRes.updatedLocationIds[0] || null);
      return res.status(200).json({
        success: true,
        message: 'Coupon assigned to additional location(s) successfully.',
        updated_location_ids: scopeRes.updatedLocationIds,
        coupon: previewCoupon,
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
      const locCheck = await validateLocationIdsForBusiness(businessId, [targetLocId], {
        requireActive: false,
        user: req.user || null,
      });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      const [prevRows] = await db.execute(
        `SELECT ${buildEffectiveCouponSelectSql('c', 'cpl_ov')}
           FROM coupons c
           LEFT JOIN coupon_locations cpl_ov ON cpl_ov.coupon_id = c.id AND cpl_ov.location_id = ?
          WHERE c.id = ?`,
        [targetLocId, couponId]
      );
      const prevLocRow = prevRows[0] || existing;
      const locRedeemed = parseInt(prevLocRow.redeemed_quantity, 10) || 0;
      const ovRes = buildCouponLocationOverrideValues(req.body || {}, prevLocRow);
      if (!ovRes.ok) {
        return res.status(400).json({ success: false, message: ovRes.message });
      }
      if (ovRes.values.total_quantity < locRedeemed) {
        return res.status(400).json({
          success: false,
          message: `Coupon Quantity (${ovRes.values.total_quantity}) cannot be less than already redeemed quantity (${locRedeemed}) for this location.`,
        });
      }

      if (req.body?.update_master === true) {
        const masterName = String(req.body?.coupon_name ?? existing.coupon_name).trim();
        const masterCode = normalizeCouponCode(req.body?.coupon_code ?? existing.coupon_code);
        const masterType = normalizeCouponType(req.body?.coupon_type ?? existing.coupon_type);
        if (!masterName || !masterCode || !masterType) {
          return res.status(400).json({ success: false, message: 'Valid coupon name, code, and type are required.' });
        }
        const [dupRows] = await db.execute(
          'SELECT id FROM coupons WHERE business_id = ? AND UPPER(TRIM(coupon_code)) = ? AND id <> ? LIMIT 1',
          [businessId, masterCode, couponId]
        );
        if (dupRows.length > 0) {
          return res.status(409).json({ success: false, message: `Coupon code "${masterCode}" already exists.` });
        }
        await db.execute(
          'UPDATE coupons SET coupon_name = ?, coupon_code = ?, coupon_type = ? WHERE id = ? AND business_id = ?',
          [masterName, masterCode, masterType, couponId, businessId]
        );
      }

      const normRes = normalizeCouponAssignments(newLocationAssignments, { ...prevLocRow, ...ovRes.values });
      if (!normRes.ok) return res.status(400).json({ success: false, message: normRes.message });

      const scopeRes = await applyLocationScopedEdit(db, {
        junctionTable: 'coupon_locations',
        fkColumn: 'coupon_id',
        businessId,
        entityId: couponId,
        targetLocationId: targetLocId,
        currentValues: ovRes.values,
        newLocationAssignments: normRes.assignments,
        allowedCols: COUPON_OVERRIDE_COLS,
        user: req.user || null,
      });
      if (!scopeRes.valid) {
        return res.status(scopeRes.statusCode || 400).json({ success: false, message: scopeRes.message });
      }
      const updatedCoupon = await fetchFormattedCouponById(couponId, targetLocId);
      return res.status(200).json({
        success: true,
        message: 'Coupon updated for selected location.',
        coupon: updatedCoupon,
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

    const validated = validateAndNormalizePayload(req.body);
    if (!validated.ok) {
      return res.status(400).json({
        success: false,
        message: validated.message,
      });
    }

    const d = validated.data;
    const [redRows] = await db.execute(
      'SELECT COALESCE(MAX(redeemed_quantity), 0) AS max_redeemed FROM coupon_locations WHERE coupon_id = ?',
      [couponId]
    );
    const redeemedQty = parseInt(redRows[0]?.max_redeemed, 10) || 0;
    if (d.total_quantity < redeemedQty) {
      return res.status(400).json({
        success: false,
        message: `Coupon Quantity (${d.total_quantity}) cannot be less than already redeemed quantity (${redeemedQty}).`,
      });
    }

    const [dupRows] = await db.execute(
      'SELECT id FROM coupons WHERE business_id = ? AND UPPER(TRIM(coupon_code)) = ? AND id <> ? LIMIT 1',
      [businessId, d.coupon_code, couponId]
    );
    if (dupRows.length > 0) {
      return res.status(409).json({
        success: false,
        message: `Coupon code "${d.coupon_code}" already exists.`,
      });
    }

    await db.execute(
      `UPDATE coupons
          SET coupon_name = ?,
              coupon_code = ?,
              coupon_type = ?
        WHERE id = ? AND business_id = ?`,
      [
        d.coupon_name,
        d.coupon_code,
        d.coupon_type,
        couponId,
        businessId,
      ]
    );
    const effectiveLocs = nextLocationIds || oldLocIds;
    if (nextLocationIds) {
      await syncEntityLocations(db, 'coupon_locations', 'coupon_id', businessId, couponId, nextLocationIds);
    }
    const addedLocs = effectiveLocs.filter((lid) => !oldLocIds.includes(lid));
    const locsToWriteOv = req.body?.apply_to_all_locations === true || effectiveLocs.length === 1 ? effectiveLocs : addedLocs;
    if (locsToWriteOv.length > 0) {
      await upsertEntityLocationOverrides(
        db,
        'coupon_locations',
        'coupon_id',
        businessId,
        couponId,
        locsToWriteOv.map((lid) => ({
          location_id: lid,
          values: {
            discount_type: d.discount_type,
            discount_value: d.discount_value,
            min_purchase_amount: d.min_purchase_amount,
            min_quantity: d.min_quantity,
            total_quantity: d.total_quantity,
            start_date: d.start_date,
            end_date: d.end_date,
            start_time: d.start_time,
            end_time: d.end_time,
            status: d.status,
          },
        })),
        COUPON_OVERRIDE_COLS
      );
    }

    const updatedCoupon = await fetchFormattedCouponById(couponId, null);

    return res.status(200).json({
      success: true,
      message: 'Coupon updated successfully.',
      coupon: updatedCoupon,
    });
  } catch (error) {
    if (error && error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({
        success: false,
        message: 'A coupon with this coupon code already exists.',
      });
    }
    console.error('updateCoupon error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update coupon.',
    });
  }
}

/**
 * PATCH /api/coupons/:id/status
 * Admin endpoint: toggles or sets Active/Inactive status.
 */
async function updateCouponStatus(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const couponId = parseInt(req.params.id, 10);
    if (!couponId || isNaN(couponId)) {
      return res.status(400).json({ success: false, message: 'Valid coupon ID is required.' });
    }

    const [existingRows] = await db.execute(
      'SELECT * FROM coupons WHERE id = ? AND business_id = ? LIMIT 1',
      [couponId, businessId]
    );
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Coupon not found.' });
    }
    if (!(await authorizeCouponAccess(couponId, req))) {
      return res.status(403).json({ success: false, message: 'Coupon belongs to another business location.' });
    }

    const targetLocId = resolveTargetLocationIdFromReq(req);
    let currentEffectiveStatus = 'Active';
    if (targetLocId) {
      const [locRows] = await db.execute(
        "SELECT COALESCE(status, 'Active') AS eff_status FROM coupon_locations WHERE coupon_id = ? AND location_id = ? LIMIT 1",
        [couponId, targetLocId]
      );
      if (locRows.length > 0) currentEffectiveStatus = locRows[0].eff_status;
    } else {
      const [locRows] = await db.execute(
        "SELECT COALESCE(status, 'Active') AS eff_status FROM coupon_locations WHERE coupon_id = ? ORDER BY location_id ASC LIMIT 1",
        [couponId]
      );
      if (locRows.length > 0) currentEffectiveStatus = locRows[0].eff_status;
    }

    let nextStatus = currentEffectiveStatus === 'Active' ? 'Inactive' : 'Active';
    if (req.body && req.body.status !== undefined) {
      const requested = VALID_STATUSES.find(
        (s) => s.toLowerCase() === String(req.body.status).trim().toLowerCase()
      );
      if (!requested) {
        return res.status(400).json({
          success: false,
          message: 'Status must be Active or Inactive.',
        });
      }
      nextStatus = requested;
    }

    if (targetLocId) {
      await upsertEntityLocationOverrides(
        db,
        'coupon_locations',
        'coupon_id',
        businessId,
        couponId,
        [{ location_id: targetLocId, values: { status: nextStatus } }],
        COUPON_OVERRIDE_COLS
      );
    } else {
      await db.execute(
        'UPDATE coupon_locations SET status = ? WHERE coupon_id = ? AND business_id = ?',
        [nextStatus, couponId, businessId]
      );
    }

    const updatedCoupon = await fetchFormattedCouponById(couponId, targetLocId);

    return res.status(200).json({
      success: true,
      message: `Coupon status updated to ${nextStatus}.`,
      coupon: updatedCoupon,
    });
  } catch (error) {
    console.error('updateCouponStatus error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update coupon status.',
    });
  }
}

/**
 * DELETE /api/coupons/:id
 * Admin endpoint: deletes coupon; historical sales_coupon_details snapshots remain intact.
 */
async function deleteCoupon(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const couponId = parseInt(req.params.id, 10);
    if (!couponId || isNaN(couponId)) {
      return res.status(400).json({ success: false, message: 'Valid coupon ID is required.' });
    }

    const [existingRows] = await db.execute(
      'SELECT id FROM coupons WHERE id = ? AND business_id = ? LIMIT 1',
      [couponId, businessId]
    );
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Coupon not found.' });
    }
    if (!(await authorizeCouponAccess(couponId, req))) {
      return res.status(403).json({ success: false, message: 'Coupon belongs to another business location.' });
    }

    await db.execute('DELETE FROM coupon_locations WHERE coupon_id = ?', [couponId]);
    const [result] = await db.execute(
      'DELETE FROM coupons WHERE id = ? AND business_id = ?',
      [couponId, businessId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Coupon not found.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Coupon deleted successfully.',
    });
  } catch (error) {
    console.error('deleteCoupon error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete coupon.',
    });
  }
}

/**
 * GET /api/coupons/available
 * POS endpoint: lists all currently active, in-date, in-time, and in-stock coupons.
 */
async function getAvailableCoupons(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const nowParts = getLocalDateParts(new Date());
    const readLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const singleLoc = Boolean(readLocId);
    const locFilter = buildJunctionLocationFilterSql('coupon_locations', 'coupon_id', 'c', req);

    const ovJoin = singleLoc
      ? {
          joinSql: 'INNER JOIN coupon_locations cpl_ov ON cpl_ov.coupon_id = c.id AND cpl_ov.location_id = ?',
          params: [readLocId],
        }
      : buildDefaultOverrideJoinSql('coupon_locations', 'coupon_id', 'c', 'cpl_ov', req);

    const [rows] = await db.execute(
      `SELECT ${buildEffectiveCouponSelectSql('c', 'cpl_ov')}
         FROM coupons c
         ${ovJoin.joinSql}
        WHERE c.business_id = ?${singleLoc ? '' : ` AND ${locFilter.clause}`}
          AND COALESCE(cpl_ov.status, 'Active') = 'Active'
          AND COALESCE(cpl_ov.redeemed_quantity, 0) < cpl_ov.total_quantity
          AND cpl_ov.start_date <= ?
          AND cpl_ov.end_date >= ?
          AND cpl_ov.start_time <= ?
          AND cpl_ov.end_time >= ?
        ORDER BY c.id DESC`,
      [
        ...ovJoin.params,
        businessId,
        ...(singleLoc ? [] : locFilter.params),
        nowParts.ymd,
        nowParts.ymd,
        nowParts.hms,
        nowParts.hms,
      ]
    );
    const ids = rows.map((r) => r.id);
    const [locMap, ovMap] = await Promise.all([
      hydrateLocationsMap('coupon_locations', 'coupon_id', ids, db),
      hydrateLocationOverridesMap('coupon_locations', 'coupon_id', ids, COUPON_OVERRIDE_COLS, db),
    ]);

    return res.status(200).json({
      success: true,
      coupons: rows.map((r) =>
        formatCouponRow(r, locMap.get(Number(r.id)) || [], ovMap.get(Number(r.id)) || [], readLocId)
      ),
    });
  } catch (error) {
    console.error('getAvailableCoupons error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch available coupons.',
    });
  }
}

/**
 * POST /api/coupons/validate
 * POS endpoint: validates coupon eligibility & combined Normal Discount + other-coupon cap,
 * and returns the authoritative Before-GST / After-GST pricing breakdown.
 */
async function validateCoupon(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }
    const {
      coupon_code = null,
      coupon_id = null,
      quantity = 1,
      existing_coupons = null,
      coupons = null,
      subtotal = 0,
      total_quantity = 0,
      normal_discount_type = 'none',
      normal_discount_value = 0,
      normal_discount_amount = null,
      tax_percentage = null,
      items = null,
    } = req.body || {};

    const s = round2(Math.max(0, Number(subtotal) || 0));
    const qty = parseInt(total_quantity, 10) || 0;
    const requestedCouponQty = Math.max(1, parseInt(quantity, 10) || 1);

    let normalDiscountAmt = 0;
    if (normal_discount_type && normal_discount_type !== 'none') {
      normalDiscountAmt = computeNormalDiscount(s, normal_discount_type, normal_discount_value);
    } else if (normal_discount_amount !== null && normal_discount_amount !== undefined) {
      normalDiscountAmt = round2(Math.min(s, Math.max(0, Number(normal_discount_amount) || 0)));
    }

    const validateLocId = req.locationScope === 'single' ? (req.locationId || null) : null;
    const hasExplicitGroup = Object.prototype.hasOwnProperty.call(req.body || {}, 'tax_group_id');
    const bizTaxCfg = await getBusinessTaxConfig(db, businessId, {
      overrideTaxGroupId: hasExplicitGroup ? req.body.tax_group_id : undefined,
      locationId: validateLocId,
    });
    const taxPct =
      tax_percentage !== null && tax_percentage !== undefined && Number.isFinite(Number(tax_percentage))
        ? Math.max(0, Number(tax_percentage))
        : bizTaxCfg.fallbackTaxPercentage;

    // Multi-coupon batch validation mode when `coupons` array is sent without a single coupon target
    if (Array.isArray(coupons) && !coupon_code && !coupon_id) {
      const multiRes = await validateCouponsForCart({
        runner: db,
        businessId,
        locationId: validateLocId,
        couponsInput: coupons,
        subtotal: s,
        totalQuantity: qty,
        normalDiscountAmount: normalDiscountAmt,
        lockForUpdate: false,
      });

      if (!multiRes.ok) {
        return res.status(multiRes.statusCode || 400).json({
          success: false,
          valid: false,
          error_code: multiRes.error_code,
          title: multiRes.title || 'Unable to Apply Coupon',
          message: multiRes.message,
          ...(multiRes.remaining_eligible_amount !== undefined
            ? { remaining_eligible_amount: multiRes.remaining_eligible_amount }
            : {}),
          ...(multiRes.existing_discount_amount !== undefined
            ? { existing_discount_amount: multiRes.existing_discount_amount }
            : {}),
          ...(multiRes.coupon_discount_amount !== undefined
            ? { coupon_discount_amount: multiRes.coupon_discount_amount }
            : {}),
        });
      }

      const pricing = computeOrderTotals({
        subtotal: s,
        normalDiscountAmountOverride: normalDiscountAmt,
        taxPercentage: taxPct,
        taxGroup: bizTaxCfg.activeTaxGroup,
        coupons: multiRes.appliedCoupons,
        items: Array.isArray(items) && items.length > 0 ? items : null,
      });

      return res.status(200).json({
        success: true,
        valid: true,
        applied_coupons: pricing.applied_coupons,
        coupon: multiRes.appliedCoupons[0]?.coupon || null,
        pricing,
      });
    }

    // Validate other already-applied coupons (excluding the target coupon if updating its qty)
    let otherValidated = [];
    let otherCouponsDiscountAmt = 0;
    if (Array.isArray(existing_coupons) && existing_coupons.length > 0) {
      const othersRes = await validateCouponsForCart({
        runner: db,
        businessId,
        locationId: validateLocId,
        couponsInput: existing_coupons,
        subtotal: s,
        totalQuantity: qty,
        normalDiscountAmount: normalDiscountAmt,
        lockForUpdate: false,
      });
      if (othersRes.ok) {
        otherValidated = othersRes.appliedCoupons;
        otherCouponsDiscountAmt = othersRes.total_coupon_discount;
      }
    }

    const result = await validateCouponForCart({
      runner: db,
      businessId,
      locationId: validateLocId,
      couponCode: coupon_code,
      couponId: coupon_id,
      quantity: requestedCouponQty,
      otherCouponsDiscountAmount: otherCouponsDiscountAmt,
      subtotal: s,
      totalQuantity: qty,
      normalDiscountAmount: normalDiscountAmt,
      lockForUpdate: false,
    });

    if (!result.ok) {
      return res.status(result.statusCode || 400).json({
        success: false,
        valid: false,
        error_code: result.error_code,
        title: result.title || 'Unable to Apply Coupon',
        message: result.message,
        ...(result.remaining_eligible_amount !== undefined
          ? { remaining_eligible_amount: result.remaining_eligible_amount }
          : {}),
        ...(result.existing_discount_amount !== undefined
          ? { existing_discount_amount: result.existing_discount_amount }
          : {}),
        ...(result.coupon_discount_amount !== undefined
          ? { coupon_discount_amount: result.coupon_discount_amount }
          : {}),
      });
    }

    const combinedEntries = [
      ...otherValidated,
      { coupon: result.coupon, quantity: result.quantity || requestedCouponQty },
    ];

    const pricing = computeOrderTotals({
      subtotal: s,
      normalDiscountAmountOverride: normalDiscountAmt,
      taxPercentage: taxPct,
      taxGroup: bizTaxCfg.activeTaxGroup,
      coupons: combinedEntries,
      items: Array.isArray(items) && items.length > 0 ? items : null,
    });

    return res.status(200).json({
      success: true,
      valid: true,
      coupon: result.coupon,
      quantity: result.quantity || requestedCouponQty,
      unit_discount_amount: result.unit_discount_amount,
      coupon_discount_amount: result.coupon_discount_amount,
      applied_coupons: pricing.applied_coupons,
      pricing,
    });
  } catch (error) {
    console.error('validateCoupon error:', error);
    return res.status(500).json({
      success: false,
      valid: false,
      message: 'Failed to validate coupon.',
    });
  }
}

module.exports = {
  getCoupons,
  createCoupon,
  updateCoupon,
  updateCouponStatus,
  deleteCoupon,
  getAvailableCoupons,
  validateCoupon,
};
