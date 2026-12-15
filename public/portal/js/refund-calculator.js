/**
 * Proportional Refund Calculator (Portal Client-side)
 * ----------------------------------------------------
 * Mirrors `pos_frontend/lib/utils/refund_calculator.dart` and `pos_backend/utils/refundCalculator.js`.
 * Always computes remaining order amounts from the ORIGINAL order snapshot using
 * the CUMULATIVE refunded product subtotal, so repeated partial refunds never
 * double-deduct discounts or coupons and never drift across refunds.
 */

(function (global) {
  'use strict';

  function round2(n) {
    var num = Number(n) || 0;
    return Math.round((num >= 0 ? num + 1e-9 : num - 1e-9) * 100) / 100;
  }

  function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
  }

  function computeRoundOff(amount, opts) {
    opts = opts || {};
    var orig = round2(Math.max(0, Number(amount) || 0));
    if (!opts.enabled || orig <= 0) {
      return {
        original_amount: orig,
        round_off_amount: 0,
        payable_amount: orig,
      };
    }
    var val = Number(opts.value);
    var stepCents = Math.round((Number.isFinite(val) && val > 0 ? val : 0.05) * 100);
    if (stepCents <= 0) {
      return {
        original_amount: orig,
        round_off_amount: 0,
        payable_amount: orig,
      };
    }
    var cents = Math.round(orig * 100);
    var rem = cents % stepCents;
    if (rem === 0) {
      return {
        original_amount: orig,
        round_off_amount: 0,
        payable_amount: orig,
      };
    }
    var isDown = String(opts.type || 'Round Up').trim().toLowerCase() === 'round down';
    var roundedCents = isDown ? cents - rem : cents + (stepCents - rem);
    var payable = round2(roundedCents / 100);
    var adj = round2((roundedCents - cents) / 100);
    return {
      original_amount: orig,
      round_off_amount: adj,
      payable_amount: payable,
    };
  }

  function parseOptionalBool(v) {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    var s = String(v).trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes') return true;
    if (s === 'false' || s === '0' || s === 'no') return false;
    return null;
  }

  function resolveOrderRoundOffSettings(order, explicitOpts) {
    order = order || {};
    explicitOpts = explicitOpts || null;
    var rawRo = round2(Number(order.round_off_amount) || 0);
    var hasNonZeroRo = Math.abs(rawRo) > 0.0001;
    var rawOrig = Number(order.original_amount);
    var rawPay = Number(order.payable_amount);
    var rawGrand = Number(order.grand_total);
    var origPre = Number.isFinite(rawOrig) && rawOrig > 0
      ? round2(rawOrig)
      : (Number.isFinite(rawPay) && rawPay > 0
        ? round2(Math.max(0, rawPay - rawRo))
        : (Number.isFinite(rawGrand) && rawGrand >= 0 ? round2(Math.max(0, rawGrand - rawRo)) : 0));

    var ordEnabled = parseOptionalBool(order.round_off_enabled);
    var ordType = order.round_off_type != null && String(order.round_off_type).trim() !== ''
      ? String(order.round_off_type).trim()
      : null;
    // Never let global business round-off settings retroactively enable rounding on historical
    // orders that lack round_off_enabled/round_off_type and have round_off_amount === 0.
    var enabled = hasNonZeroRo
      ? true
      : (ordEnabled !== null ? ordEnabled : Boolean(ordType));
    var optType = explicitOpts && explicitOpts.type != null && String(explicitOpts.type).trim() !== ''
      ? String(explicitOpts.type).trim()
      : null;
    var roType = ordType || (hasNonZeroRo ? (rawRo > 0 ? 'Round Up' : 'Round Down') : (optType || 'Round Up'));

    var ordVal = Number(order.round_off_value);
    var optVal = explicitOpts ? Number(explicitOpts.value) : NaN;
    var step = 0.05;
    if (Number.isFinite(ordVal) && ordVal > 0) {
      step = ordVal;
    } else if (hasNonZeroRo && origPre > 0) {
      var candidates = [];
      if (Number.isFinite(optVal) && optVal > 0) candidates.push(optVal);
      [0.05, 0.10, 0.25, 0.50, 1.00].forEach(function (c) {
        if (candidates.indexOf(c) === -1) candidates.push(c);
      });
      var matched = null;
      for (var i = 0; i < candidates.length; i++) {
        var trial = computeRoundOff(origPre, { enabled: true, type: roType, value: candidates[i] });
        if (Math.abs(trial.round_off_amount - rawRo) <= 0.001) {
          matched = candidates[i];
          break;
        }
      }
      step = matched !== null ? matched : (Number.isFinite(optVal) && optVal > 0 ? optVal : 0.05);
    } else if (Number.isFinite(optVal) && optVal > 0) {
      step = optVal;
    }

    return {
      enabled: enabled,
      type: roType,
      value: step,
    };
  }

  function makeSummaryObj(fields) {
    var s = round2(fields.subtotal || 0);
    var d = round2(fields.discountAmount || 0);
    var c = round2(fields.couponAmount || 0);
    var ts = round2(fields.taxableSubtotal || 0);
    var t = round2(fields.taxAmount || 0);
    var ig = round2(fields.totalInclGst || 0);
    var fin = round2(fields.finalTotal != null ? fields.finalTotal : (fields.payableAmount || 0));
    var roAmt = round2(fields.roundOffAmount || 0);
    var origAmt = round2(fields.originalAmount != null ? fields.originalAmount : Math.max(0, fin - roAmt));
    var payAmt = round2(fields.payableAmount != null ? fields.payableAmount : fin);
    return {
      subtotal: s,
      discountAmount: d,
      discount_amount: d,
      couponAmount: c,
      coupon_amount: c,
      taxableSubtotal: ts,
      taxable_subtotal: ts,
      taxAmount: t,
      tax_amount: t,
      totalInclGst: ig,
      total_incl_gst: ig,
      originalAmount: origAmt,
      original_amount: origAmt,
      roundOffAmount: roAmt,
      round_off_amount: roAmt,
      payableAmount: payAmt,
      payable_amount: payAmt,
      finalTotal: payAmt,
      final_total: payAmt,
    };
  }

  function resolveDeductionMode(order) {
    order = order || {};
    var couponDetails = order.coupon_details;
    var detailsMap = (couponDetails && typeof couponDetails === 'object') ? couponDetails : null;

    var explicit =
      order.coupon_deduction_mode ||
      (detailsMap && detailsMap.deduction_mode) ||
      order.deduction_mode;

    if (explicit) {
      var s = String(explicit).trim().toLowerCase();
      if (s === 'before_gst' || s === 'after_gst') return s;
    }

    var cType =
      order.coupon_type ||
      (detailsMap && detailsMap.coupon_type) ||
      '';
    if (String(cType).trim().toLowerCase() === 'discount') {
      return 'before_gst';
    }
    return 'after_gst';
  }

  function extractCouponSplitAmounts(order, totalCouponAmount, mode) {
    order = order || {};
    var total = round2(Math.max(0, Number(totalCouponAmount) || 0));
    if (total <= 0.0001) {
      return { beforeGst: 0, afterGst: 0, mode: mode };
    }
    var rawBefore = Number(order.coupon_before_gst_amount);
    var rawAfter = Number(order.coupon_after_gst_amount);
    if (Number.isFinite(rawBefore) && Number.isFinite(rawAfter) && (rawBefore > 0 || rawAfter > 0)) {
      var b = clamp(round2(rawBefore), 0, total);
      var a = clamp(round2(rawAfter), 0, total);
      if (Math.abs((b + a) - total) <= 0.02) {
        return {
          beforeGst: b,
          afterGst: round2(Math.max(0, total - b)),
          mode: (b > 0 && a > 0) ? 'mixed' : (b > 0 ? 'before_gst' : 'after_gst'),
        };
      }
    }
    var list = Array.isArray(order.applied_coupons)
      ? order.applied_coupons
      : (Array.isArray(order.coupon_details_list) ? order.coupon_details_list : null);
    if (list && list.length > 0) {
      var sumB = 0;
      var sumA = 0;
      for (var i = 0; i < list.length; i++) {
        var entry = list[i];
        if (!entry) continue;
        var amt = round2(Math.max(0, Number(entry.actual_discount_amount != null ? entry.actual_discount_amount : entry.coupon_discount_amount) || 0));
        var dMode = entry.deduction_mode || (String(entry.coupon_type || '').trim().toLowerCase() === 'discount' ? 'before_gst' : 'after_gst');
        if (dMode === 'before_gst') sumB = round2(sumB + amt);
        else sumA = round2(sumA + amt);
      }
      if (sumB > 0 || sumA > 0) {
        var cb = clamp(sumB, 0, total);
        var ca = round2(Math.max(0, total - cb));
        return {
          beforeGst: cb,
          afterGst: ca,
          mode: (cb > 0 && ca > 0) ? 'mixed' : (cb > 0 ? 'before_gst' : 'after_gst'),
        };
      }
    }
    if (mode === 'before_gst') {
      return { beforeGst: total, afterGst: 0, mode: 'before_gst' };
    }
    return { beforeGst: 0, afterGst: total, mode: 'after_gst' };
  }

  function splitCouponAmountProportional(couponAmt, origBefore, origAfter, fallbackMode) {
    var amt = round2(Math.max(0, Number(couponAmt) || 0));
    if (amt <= 0.0001) return { beforeGst: 0, afterGst: 0 };
    var origTotal = round2((origBefore || 0) + (origAfter || 0));
    if (origTotal <= 0.0001) {
      return fallbackMode === 'before_gst'
        ? { beforeGst: amt, afterGst: 0 }
        : { beforeGst: 0, afterGst: amt };
    }
    if ((origAfter || 0) <= 0.0001) return { beforeGst: amt, afterGst: 0 };
    if ((origBefore || 0) <= 0.0001) return { beforeGst: 0, afterGst: amt };
    var b = clamp(round2(amt * (origBefore / origTotal)), 0, amt);
    return { beforeGst: b, afterGst: round2(Math.max(0, amt - b)) };
  }

  function extractOriginalSummary(order, deductionMode) {
    order = order || {};
    var mode = deductionMode || resolveDeductionMode(order);
    var subtotal = round2(Math.max(0, Number(order.subtotal) || 0));
    var discount = round2(Math.max(0, Number(order.discount_amount) || 0));
    var coupon = round2(Math.max(0, Number(order.coupon_discount_amount != null ? order.coupon_discount_amount : order.coupon_discount) || 0));
    var couponSplit = extractCouponSplitAmounts(order, coupon, mode);
    mode = couponSplit.mode || mode;
    var taxAmount = round2(Math.max(0, Number(order.tax_amount) || 0));
    var taxPercentage = round2(Math.max(0, Number(order.tax_percentage) || 0));

    var taxableSubtotal = round2(Math.max(0, subtotal - discount - couponSplit.beforeGst));

    var totalInclGst = round2(taxableSubtotal + taxAmount);
    var preRoundFallback = round2(Math.max(0, totalInclGst - couponSplit.afterGst));

    var rawRo = round2(Number(order.round_off_amount) || 0);
    var rawPay = Number(order.payable_amount);
    var rawGrand = Number(order.grand_total);
    var rawOrig = Number(order.original_amount);

    var payableAmount =
      (order.payable_amount != null && Number.isFinite(rawPay) && rawPay > 0)
        ? round2(rawPay)
        : ((order.grand_total != null && Number.isFinite(rawGrand) && rawGrand >= 0)
            ? round2(rawGrand)
            : round2(Math.max(0, preRoundFallback + rawRo)));

    var originalAmount =
      (order.original_amount != null && Number.isFinite(rawOrig) && rawOrig > 0)
        ? round2(rawOrig)
        : (Math.abs(rawRo) > 0.0001
            ? round2(Math.max(0, payableAmount - rawRo))
            : preRoundFallback);

    var roundOffAmount = Math.abs(rawRo) > 0.0001
      ? rawRo
      : round2(payableAmount - originalAmount);

    return {
      deductionMode: mode,
      taxPercentage: taxPercentage,
      beforeGstCouponAmount: couponSplit.beforeGst,
      afterGstCouponAmount: couponSplit.afterGst,
      summary: makeSummaryObj({
        subtotal: subtotal,
        discountAmount: discount,
        couponAmount: coupon,
        taxableSubtotal: taxableSubtotal,
        taxAmount: taxAmount,
        totalInclGst: totalInclGst,
        originalAmount: originalAmount,
        roundOffAmount: roundOffAmount,
        payableAmount: payableAmount,
        finalTotal: payableAmount,
      }),
    };
  }

  function computeRemainingAt(params) {
    var original = params.original;
    var taxPercentage = params.taxPercentage;
    var deductionMode = params.deductionMode;
    var origBeforeCoupon = params.beforeGstCouponAmount || 0;
    var origAfterCoupon = params.afterGstCouponAmount || 0;
    var refundedSubtotal = params.refundedSubtotal;
    var isAllRefunded = !!params.isAllRefunded;
    var roundOffSettings = params.roundOffSettings || null;

    var s0 = original.subtotal;
    var d0 = original.discountAmount != null ? original.discountAmount : (original.discount_amount || 0);
    var c0 = original.couponAmount != null ? original.couponAmount : (original.coupon_amount || 0);

    var clampedR = clamp(round2(refundedSubtotal), 0, s0);

    if (isAllRefunded || s0 <= 0 || clampedR >= s0 - 0.001) {
      return makeSummaryObj({
        subtotal: 0,
        discountAmount: 0,
        couponAmount: 0,
        taxableSubtotal: 0,
        taxAmount: 0,
        totalInclGst: 0,
        originalAmount: 0,
        roundOffAmount: 0,
        payableAmount: 0,
        finalTotal: 0,
      });
    }

    if (clampedR <= 0.0001) {
      return Object.assign({}, original);
    }

    var ratio = clampedR / s0;
    var remSubtotal = round2(Math.max(0, s0 - clampedR));

    var discReductionCum = d0 > 0 ? round2(ratio * d0) : 0;
    var remDiscount = round2(Math.max(0, d0 - discReductionCum));

    var couponReductionCum = c0 > 0 ? round2(ratio * c0) : 0;
    var remCoupon = round2(Math.max(0, c0 - couponReductionCum));
    var remSplit = splitCouponAmountProportional(remCoupon, origBeforeCoupon, origAfterCoupon, deductionMode);

    var remTaxable = round2(Math.max(0, remSubtotal - remDiscount - remSplit.beforeGst));
    var remTax = round2(remTaxable * (taxPercentage / 100.0));
    var remTotalInclGst = round2(remTaxable + remTax);
    var remPreRound = round2(Math.max(0, remTotalInclGst - remSplit.afterGst));
    var ro = computeRoundOff(remPreRound, roundOffSettings);

    return makeSummaryObj({
      subtotal: remSubtotal,
      discountAmount: remDiscount,
      couponAmount: remCoupon,
      taxableSubtotal: remTaxable,
      taxAmount: remTax,
      totalInclGst: remTotalInclGst,
      originalAmount: ro.original_amount,
      roundOffAmount: ro.round_off_amount,
      payableAmount: ro.payable_amount,
      finalTotal: ro.payable_amount,
    });
  }

  function diff(higher, lower) {
    var hDisc = higher.discountAmount != null ? higher.discountAmount : (higher.discount_amount || 0);
    var lDisc = lower.discountAmount != null ? lower.discountAmount : (lower.discount_amount || 0);
    var hCoup = higher.couponAmount != null ? higher.couponAmount : (higher.coupon_amount || 0);
    var lCoup = lower.couponAmount != null ? lower.couponAmount : (lower.coupon_amount || 0);
    var hTaxable = higher.taxableSubtotal != null ? higher.taxableSubtotal : (higher.taxable_subtotal || 0);
    var lTaxable = lower.taxableSubtotal != null ? lower.taxableSubtotal : (lower.taxable_subtotal || 0);
    var hTax = higher.taxAmount != null ? higher.taxAmount : (higher.tax_amount || 0);
    var lTax = lower.taxAmount != null ? lower.taxAmount : (lower.tax_amount || 0);
    var hIncl = higher.totalInclGst != null ? higher.totalInclGst : (higher.total_incl_gst || 0);
    var lIncl = lower.totalInclGst != null ? lower.totalInclGst : (lower.total_incl_gst || 0);
    var hFinal = higher.finalTotal != null ? higher.finalTotal : (higher.final_total || 0);
    var lFinal = lower.finalTotal != null ? lower.finalTotal : (lower.final_total || 0);
    var hOrig = higher.originalAmount != null ? higher.originalAmount : (higher.original_amount != null ? higher.original_amount : hFinal);
    var lOrig = lower.originalAmount != null ? lower.originalAmount : (lower.original_amount != null ? lower.original_amount : lFinal);
    var hRo = higher.roundOffAmount != null ? higher.roundOffAmount : (higher.round_off_amount || 0);
    var lRo = lower.roundOffAmount != null ? lower.roundOffAmount : (lower.round_off_amount || 0);
    var hPay = higher.payableAmount != null ? higher.payableAmount : (higher.payable_amount != null ? higher.payable_amount : hFinal);
    var lPay = lower.payableAmount != null ? lower.payableAmount : (lower.payable_amount != null ? lower.payable_amount : lFinal);

    return makeSummaryObj({
      subtotal: round2(higher.subtotal - lower.subtotal),
      discountAmount: round2(hDisc - lDisc),
      couponAmount: round2(hCoup - lCoup),
      taxableSubtotal: round2(hTaxable - lTaxable),
      taxAmount: round2(hTax - lTax),
      totalInclGst: round2(hIncl - lIncl),
      originalAmount: round2(hOrig - lOrig),
      roundOffAmount: round2(hRo - lRo),
      payableAmount: round2(hPay - lPay),
      finalTotal: round2(hPay - lPay),
    });
  }

  function parseJsonSafe(raw, fallback) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    if (typeof raw === 'object') return raw;
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch (_) { return fallback; }
    }
    return fallback;
  }

  function taxKey(entry) {
    var prefix = entry && entry.tax_source === 'product_wise' ? 'pw:' : '';
    var tid = entry && entry.tax_id != null && Number(entry.tax_id) > 0 ? parseInt(entry.tax_id, 10) : null;
    if (tid !== null) return prefix + 'id:' + tid;
    var name = String((entry && entry.name) || 'Tax').trim().toLowerCase() || 'tax';
    var pct = Math.round(((Number(entry && entry.percentage) || 0) + 1e-12) * 10000) / 10000;
    return prefix + 'name:' + name + ':' + pct;
  }

  function normalizeTaxBreakdown(raw) {
    var arr = parseJsonSafe(raw, null);
    if (!Array.isArray(arr)) return [];
    var mergedMap = {};
    var keys = [];
    for (var i = 0; i < arr.length; i++) {
      var e = arr[i];
      if (!e || typeof e !== 'object') continue;
      var k = taxKey(e);
      if (!mergedMap[k]) {
        keys.push(k);
        mergedMap[k] = {
          tax_id: e.tax_id != null && Number(e.tax_id) > 0 ? parseInt(e.tax_id, 10) : null,
          name: String(e.name || 'Tax').trim() || 'Tax',
          percentage: Math.round(((Number(e.percentage) || 0) + 1e-12) * 10000) / 10000,
          taxable_amount: round2(Number(e.taxable_amount) || 0),
          tax_amount: round2(Number(e.tax_amount != null ? e.tax_amount : (e.refunded_tax_amount || 0))),
          is_default: !!e.is_default,
          tax_source: e.tax_source || null,
        };
      } else {
        mergedMap[k].taxable_amount = round2(mergedMap[k].taxable_amount + (Number(e.taxable_amount) || 0));
        mergedMap[k].tax_amount = round2(mergedMap[k].tax_amount + (Number(e.tax_amount != null ? e.tax_amount : (e.refunded_tax_amount || 0))));
      }
    }
    return keys.map(function (k) { return mergedMap[k]; });
  }

  function scaleTaxBreakdown(base, ratio, targetOverride) {
    if (!Array.isArray(base) || !base.length) return [];
    var totalBase = round2(base.reduce(function (s, c) { return s + (Number(c.tax_amount) || 0); }, 0));
    var target = targetOverride != null ? round2(Math.max(0, targetOverride)) : round2(Math.max(0, totalBase * ratio));
    if (target <= 0 || totalBase <= 0) {
      return base.map(function (c) { return Object.assign({}, c, { tax_amount: 0 }); });
    }
    var targetPaise = Math.round(target * 100);
    var weights = base.map(function (c) { return Math.max(0, Math.round(round2(c.tax_amount) * 100)); });
    var totalWeight = weights.reduce(function (s, v) { return s + v; }, 0);
    if (totalWeight <= 0) return base.map(function (c) { return Object.assign({}, c, { tax_amount: 0 }); });
    var floors = [];
    var rems = [];
    var used = 0;
    for (var i = 0; i < base.length; i++) {
      var prod = targetPaise * weights[i];
      var fl = Math.trunc(prod / totalWeight);
      floors.push(fl);
      rems.push(prod % totalWeight);
      used += fl;
    }
    var leftover = targetPaise - used;
    if (leftover > 0) {
      var order = base.map(function (_, idx) { return idx; }).sort(function (a, b) {
        return rems[b] !== rems[a] ? rems[b] - rems[a] : a - b;
      });
      for (var k = 0; k < leftover && k < order.length; k++) floors[order[k]] += 1;
    }
    return base.map(function (c, idx) {
      return Object.assign({}, c, { tax_amount: round2(floors[idx] / 100) });
    });
  }

  function subtractTaxBreakdown(higher, lower) {
    var lMap = {};
    (lower || []).forEach(function (x) {
      var k = taxKey(x);
      lMap[k] = round2((lMap[k] || 0) + (Number(x.tax_amount) || 0));
    });
    return (higher || []).map(function (h) {
      var k = taxKey(h);
      return Object.assign({}, h, {
        tax_amount: round2(Math.max(0, (Number(h.tax_amount) || 0) - (lMap[k] || 0))),
      });
    });
  }

  function computeMultiTaxDetails(order, original, prevAlreadyAllRefunded, nowAllRefunded, previousRemaining, newRemaining, refundItems) {
    var origBk = normalizeTaxBreakdown(order.original_tax_breakdown && order.original_tax_breakdown.length ? order.original_tax_breakdown : order.tax_breakdown);
    if (!origBk.length) return null;

    var prevStoredBk = normalizeTaxBreakdown(order.refunded_tax_breakdown_summary && order.refunded_tax_breakdown_summary.length ? order.refunded_tax_breakdown_summary : order.refunded_tax_breakdown);
    var alreadyBk;
    if (prevStoredBk.length) {
      var pMap = {};
      prevStoredBk.forEach(function (x) { pMap[taxKey(x)] = x.tax_amount; });
      alreadyBk = origBk.map(function (o) {
        return Object.assign({}, o, { tax_amount: clamp(round2(pMap[taxKey(o)] || 0), 0, o.tax_amount) });
      });
    } else if (prevAlreadyAllRefunded) {
      alreadyBk = origBk.map(function (o) { return Object.assign({}, o); });
    } else {
      var prevTaxAmt = clamp(round2(Number(order.refunded_tax_amount) || 0), 0, original.taxAmount);
      alreadyBk = prevTaxAmt > 0 ? scaleTaxBreakdown(origBk, 0, prevTaxAmt) : origBk.map(function (o) { return Object.assign({}, o, { tax_amount: 0 }); });
    }

    var prevRemBk = subtractTaxBreakdown(origBk, alreadyBk);
    var prevRemTaxSum = round2(prevRemBk.reduce(function (s, c) { return s + c.tax_amount; }, 0));
    var reqItems = Array.isArray(refundItems) ? refundItems : [];
    var orderItems = Array.isArray(order.items) ? order.items : [];
    var hasProductWiseSnapshot =
      origBk.some(function (x) { return x && x.tax_source === 'product_wise'; }) ||
      orderItems.some(function (oi) {
        var snap = parseJsonSafe(oi && oi.tax_breakdown, null);
        if (!snap) return false;
        if (snap.source === 'product_wise' || snap.product_tax_enabled) return true;
        var arr = Array.isArray(snap.taxes) ? snap.taxes : (Array.isArray(snap) ? snap : []);
        return arr.some(function (t) { return t && t.tax_source === 'product_wise'; });
      });

    if ((hasProductWiseSnapshot || !nowAllRefunded) && reqItems.length > 0 && orderItems.length > 0) {
      var oiMap = {};
      orderItems.forEach(function (oi) { if (oi && oi.id != null) oiMap[Number(oi.id)] = oi; });
      var accumByKey = {};
      var hasAny = false;
      var allSnap = true;
      for (var i = 0; i < reqItems.length; i++) {
        var ri = reqItems[i];
        var oiId = Number(ri.order_item_id || ri.id);
        var refQty = parseInt(ri.refund_qty != null ? ri.refund_qty : ri.quantity, 10) || 0;
        if (!oiId || refQty <= 0) continue;
        var oi = oiMap[oiId];
        var parsedSnap = parseJsonSafe(oi && oi.tax_breakdown, null);
        var snapTaxes = parsedSnap && Array.isArray(parsedSnap.taxes) ? parsedSnap.taxes : (Array.isArray(parsedSnap) ? parsedSnap : null);
        if (!oi || !snapTaxes) { allSnap = false; break; }
        var origQty = Math.max(1, parseInt(oi.quantity, 10) || 1);
        var prevRefQty = Math.min(origQty, Math.max(0, parseInt(oi.refunded_quantity, 10) || 0));
        var remQtyBefore = Math.max(0, origQty - prevRefQty);
        var clampedQty = Math.min(refQty, remQtyBefore);
        if (clampedQty <= 0) continue;
        var prevItemRefArr = parseJsonSafe(oi.refunded_tax_breakdown, []);
        var prevItemMap = {};
        if (Array.isArray(prevItemRefArr)) {
          prevItemRefArr.forEach(function (p) { prevItemMap[taxKey(p)] = round2(Number(p.tax_amount) || 0); });
        }
        var isFinalUnits = clampedQty >= remQtyBefore;
        snapTaxes.forEach(function (t) {
          var k = taxKey(t);
          var origAmt = round2(Math.max(0, Number(t.tax_amount) || 0));
          var prevAmt = clamp(round2(prevItemMap[k] || 0), 0, origAmt);
          var remAmt = round2(Math.max(0, origAmt - prevAmt));
          var curAmt = isFinalUnits ? remAmt : clamp(round2((origAmt * clampedQty) / origQty), 0, remAmt);
          accumByKey[k] = round2((accumByKey[k] || 0) + curAmt);
          hasAny = true;
        });
      }
      if (allSnap && hasAny) {
        var curRedBk = origBk.map(function (o, idx) {
          var k = taxKey(o);
          return Object.assign({}, o, { tax_amount: clamp(round2(accumByKey[k] || 0), 0, prevRemBk[idx].tax_amount) });
        });
        var newRemBk = subtractTaxBreakdown(prevRemBk, curRedBk);
        var cumBk = origBk.map(function (o, idx) {
          return Object.assign({}, o, { tax_amount: round2(alreadyBk[idx].tax_amount + curRedBk[idx].tax_amount) });
        });
        return {
          origBk: origBk,
          alreadyBk: alreadyBk,
          prevRemBk: prevRemBk,
          curRedBk: curRedBk,
          newRemBk: newRemBk,
          cumBk: cumBk,
          prevRemTaxSum: prevRemTaxSum,
          remTaxSum: round2(newRemBk.reduce(function (s, c) { return s + c.tax_amount; }, 0)),
        };
      }
    }

    var fallbackNewRem = nowAllRefunded
      ? origBk.map(function (o) { return Object.assign({}, o, { tax_amount: 0 }); })
      : (previousRemaining.subtotal > 0 && newRemaining.subtotal < previousRemaining.subtotal
        ? scaleTaxBreakdown(prevRemBk, newRemaining.subtotal / previousRemaining.subtotal)
        : prevRemBk.map(function (x) { return Object.assign({}, x); }));
    var fallbackCurRed = subtractTaxBreakdown(prevRemBk, fallbackNewRem);
    var fallbackCum = subtractTaxBreakdown(origBk, fallbackNewRem);
    return {
      origBk: origBk,
      alreadyBk: alreadyBk,
      prevRemBk: prevRemBk,
      curRedBk: fallbackCurRed,
      newRemBk: fallbackNewRem,
      cumBk: fallbackCum,
      prevRemTaxSum: prevRemTaxSum,
      remTaxSum: round2(fallbackNewRem.reduce(function (s, c) { return s + c.tax_amount; }, 0)),
    };
  }

  function computeSnapshot(order, currentRefundSubtotal, isAllRefunded, refundItems, roundOffSettings) {
    order = order || {};
    currentRefundSubtotal = Number(currentRefundSubtotal) || 0;
    isAllRefunded = !!isAllRefunded;

    var deductionMode = resolveDeductionMode(order);
    var taxPercentage = round2(Math.max(0, Number(order.tax_percentage) || 0));
    var extracted = extractOriginalSummary(order, deductionMode);
    deductionMode = extracted.deductionMode || deductionMode;
    var origBeforeCoupon = extracted.beforeGstCouponAmount || 0;
    var origAfterCoupon = extracted.afterGstCouponAmount || 0;
    var original = extracted.summary;
    var roSettings = resolveOrderRoundOffSettings(order, roundOffSettings);

    var prevRefSub = clamp(round2(Number(order.refunded_subtotal) || 0), 0, original.subtotal);
    var prevAlreadyAllRefunded =
      order.refund_status === 'Fully Refunded' ||
      (original.subtotal > 0 && prevRefSub >= original.subtotal - 0.001);

    var formulaPrevRemaining = computeRemainingAt({
      original: original,
      taxPercentage: taxPercentage,
      deductionMode: deductionMode,
      beforeGstCouponAmount: origBeforeCoupon,
      afterGstCouponAmount: origAfterCoupon,
      refundedSubtotal: prevRefSub,
      isAllRefunded: prevAlreadyAllRefunded,
      roundOffSettings: roSettings,
    });

    var prevStoredTotal = Number(order.total_refunded_amount) || 0;
    var hasPrevRefund = prevRefSub > 0.001 || prevStoredTotal > 0.001;

    var prevStoredDisc = clamp(round2(Number(order.refunded_discount_amount) || 0), 0, original.discountAmount);
    var prevStoredCoup = clamp(round2(Number(order.refunded_coupon_amount) || 0), 0, original.couponAmount);
    var prevStoredTax = clamp(round2(Number(order.refunded_tax_amount) || 0), 0, original.taxAmount);
    var prevStoredFinal = clamp(round2(prevStoredTotal), 0, original.finalTotal);

    var curSub = round2(Math.max(0, currentRefundSubtotal));
    var cumulativeSubtotal = clamp(round2(prevRefSub + curSub), 0, original.subtotal);
    var nowAllRefunded =
      isAllRefunded ||
      prevAlreadyAllRefunded ||
      (original.subtotal > 0 && cumulativeSubtotal >= original.subtotal - 0.001);

    var prelimNewRemaining =
      curSub <= 0.0001 && !isAllRefunded
        ? formulaPrevRemaining
        : computeRemainingAt({
            original: original,
            taxPercentage: taxPercentage,
            deductionMode: deductionMode,
            beforeGstCouponAmount: origBeforeCoupon,
            afterGstCouponAmount: origAfterCoupon,
            refundedSubtotal: cumulativeSubtotal,
            isAllRefunded: nowAllRefunded,
            roundOffSettings: roSettings,
          });

    var multiTax = computeMultiTaxDetails(order, original, prevAlreadyAllRefunded, nowAllRefunded, formulaPrevRemaining, prelimNewRemaining, refundItems);

    function rebuildSummaryWithTax(baseSum, taxAmt, isZero) {
      if (isZero) {
        return makeSummaryObj({
          subtotal: 0, discountAmount: 0, couponAmount: 0, taxableSubtotal: 0,
          taxAmount: 0, totalInclGst: 0, originalAmount: 0, roundOffAmount: 0,
          payableAmount: 0, finalTotal: 0,
        });
      }
      var tSub = baseSum.taxableSubtotal != null ? baseSum.taxableSubtotal : (baseSum.taxable_subtotal || 0);
      var cAmt = baseSum.couponAmount != null ? baseSum.couponAmount : (baseSum.coupon_amount || 0);
      var cSplit = splitCouponAmountProportional(cAmt, origBeforeCoupon, origAfterCoupon, deductionMode);
      var incl = round2(tSub + taxAmt);
      var preRo = round2(Math.max(0, incl - cSplit.afterGst));
      var ro = computeRoundOff(preRo, roSettings);
      return makeSummaryObj({
        subtotal: baseSum.subtotal,
        discountAmount: baseSum.discountAmount != null ? baseSum.discountAmount : (baseSum.discount_amount || 0),
        couponAmount: cAmt,
        taxableSubtotal: tSub,
        taxAmount: taxAmt,
        totalInclGst: incl,
        originalAmount: ro.original_amount,
        roundOffAmount: ro.round_off_amount,
        payableAmount: ro.payable_amount,
        finalTotal: ro.payable_amount,
      });
    }

    if (multiTax && !prevAlreadyAllRefunded) {
      formulaPrevRemaining = prevRefSub <= 0.0001
        ? Object.assign({}, original)
        : rebuildSummaryWithTax(formulaPrevRemaining, multiTax.prevRemTaxSum, false);
    }

    var formulaPrevCum = diff(original, formulaPrevRemaining);
    var storedMatchesFormula =
      !hasPrevRefund ||
      (Math.abs(prevStoredFinal - formulaPrevCum.finalTotal) <= 0.02 &&
        Math.abs(prevStoredCoup - formulaPrevCum.couponAmount) <= 0.02);

    var previousRemaining;
    if (storedMatchesFormula) {
      previousRemaining = formulaPrevRemaining;
    } else if (prevAlreadyAllRefunded) {
      previousRemaining = rebuildSummaryWithTax({}, 0, true);
    } else {
      var remSub = round2(Math.max(0, original.subtotal - prevRefSub));
      var remDisc = round2(Math.max(0, original.discountAmount - prevStoredDisc));
      var remCoup = round2(Math.max(0, original.couponAmount - prevStoredCoup));
      var remCoupSplit = splitCouponAmountProportional(remCoup, origBeforeCoupon, origAfterCoupon, deductionMode);
      var remTax = multiTax
        ? multiTax.prevRemTaxSum
        : round2(Math.max(0, original.taxAmount - prevStoredTax));
      var remTaxable = round2(Math.max(0, remSub - remDisc - remCoupSplit.beforeGst));
      var remInclGst = round2(remTaxable + remTax);
      var remPreRo = round2(Math.max(0, remInclGst - remCoupSplit.afterGst));
      var remRo = computeRoundOff(remPreRo, roSettings);
      previousRemaining = makeSummaryObj({
        subtotal: remSub,
        discountAmount: remDisc,
        couponAmount: remCoup,
        taxableSubtotal: remTaxable,
        taxAmount: remTax,
        totalInclGst: remInclGst,
        originalAmount: remRo.original_amount,
        roundOffAmount: roSettings.enabled ? remRo.round_off_amount : 0,
        payableAmount: roSettings.enabled ? remRo.payable_amount : round2(Math.max(0, original.finalTotal - prevStoredFinal)),
        finalTotal: roSettings.enabled ? remRo.payable_amount : round2(Math.max(0, original.finalTotal - prevStoredFinal)),
      });
    }

    var alreadyRefunded = diff(original, previousRemaining);

    var newRemaining =
      curSub <= 0.0001 && !isAllRefunded
        ? previousRemaining
        : (multiTax
            ? rebuildSummaryWithTax(prelimNewRemaining, nowAllRefunded ? 0 : multiTax.remTaxSum, nowAllRefunded)
            : prelimNewRemaining);

    var cumulativeRefunded = diff(original, newRemaining);

    var currentReduction =
      curSub <= 0.0001 && !isAllRefunded
        ? makeSummaryObj({
            subtotal: 0, discountAmount: 0, couponAmount: 0, taxableSubtotal: 0,
            taxAmount: 0, totalInclGst: 0, originalAmount: 0, roundOffAmount: 0,
            payableAmount: 0, finalTotal: 0,
          })
        : makeSummaryObj({
            subtotal: round2(Math.max(0, previousRemaining.subtotal - newRemaining.subtotal)),
            discountAmount: round2(Math.max(0, (previousRemaining.discountAmount || 0) - (newRemaining.discountAmount || 0))),
            couponAmount: round2(Math.max(0, (previousRemaining.couponAmount || 0) - (newRemaining.couponAmount || 0))),
            taxableSubtotal: round2(Math.max(0, (previousRemaining.taxableSubtotal || 0) - (newRemaining.taxableSubtotal || 0))),
            taxAmount: round2(Math.max(0, (previousRemaining.taxAmount || 0) - (newRemaining.taxAmount || 0))),
            totalInclGst: round2(Math.max(0, (previousRemaining.totalInclGst || 0) - (newRemaining.totalInclGst || 0))),
            originalAmount: round2(Math.max(0, (previousRemaining.originalAmount || 0) - (newRemaining.originalAmount || 0))),
            roundOffAmount: round2((previousRemaining.roundOffAmount || 0) - (newRemaining.roundOffAmount || 0)),
            payableAmount: round2(Math.max(0, (previousRemaining.payableAmount || 0) - (newRemaining.payableAmount || 0))),
            finalTotal: round2(Math.max(0, (previousRemaining.finalTotal || 0) - (newRemaining.finalTotal || 0))),
          });

    return {
      deductionMode: deductionMode,
      deduction_mode: deductionMode,
      taxPercentage: taxPercentage,
      tax_percentage: taxPercentage,
      isBeforeGst: deductionMode === 'before_gst',
      isAfterGst: deductionMode !== 'before_gst',
      roundOffEnabled: roSettings.enabled,
      round_off_enabled: roSettings.enabled,
      roundOffType: roSettings.enabled ? roSettings.type : null,
      round_off_type: roSettings.enabled ? roSettings.type : null,
      roundOffValue: roSettings.value,
      round_off_value: roSettings.value,
      original: original,
      alreadyRefunded: alreadyRefunded,
      already_refunded: alreadyRefunded,
      previousRemaining: previousRemaining,
      previous_remaining: previousRemaining,
      currentReduction: currentReduction,
      current_reduction: currentReduction,
      newRemaining: newRemaining,
      new_remaining: newRemaining,
      cumulativeRefunded: cumulativeRefunded,
      cumulative_refunded: cumulativeRefunded,
      originalTaxBreakdown: multiTax ? multiTax.origBk : [],
      original_tax_breakdown: multiTax ? multiTax.origBk : [],
      alreadyRefundedTaxBreakdown: multiTax ? multiTax.alreadyBk : [],
      previousRemainingTaxBreakdown: multiTax ? multiTax.prevRemBk : [],
      currentReductionTaxBreakdown: multiTax
        ? (curSub <= 0.0001 && !isAllRefunded ? multiTax.origBk.map(function (o) { return Object.assign({}, o, { tax_amount: 0 }); }) : multiTax.curRedBk)
        : [],
      newRemainingTaxBreakdown: multiTax
        ? (curSub <= 0.0001 && !isAllRefunded ? multiTax.prevRemBk : multiTax.newRemBk)
        : [],
      cumulativeRefundedTaxBreakdown: multiTax
        ? (curSub <= 0.0001 && !isAllRefunded ? multiTax.alreadyBk : multiTax.cumBk)
        : [],
    };
  }

  global.RefundCalculator = {
    round2: round2,
    clamp: clamp,
    computeRoundOff: computeRoundOff,
    resolveOrderRoundOffSettings: resolveOrderRoundOffSettings,
    resolveDeductionMode: resolveDeductionMode,
    extractOriginalSummary: extractOriginalSummary,
    computeRemainingAt: computeRemainingAt,
    diff: diff,
    computeSnapshot: computeSnapshot,
  };
})(typeof window !== 'undefined' ? window : this);
