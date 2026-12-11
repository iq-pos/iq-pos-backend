/**
 * Proportional refund destination allocator for Credits, Points, Cash, and Split payments.
 *
 * Rules implemented:
 * 1. Always derives splits from the order's original payment breakdown (`order_payments`
 *    or `orders.split_payments` / `orders.payment_method`), never current settings.
 * 2. Credits-only payments refund 100% back to Customer Credits.
 * 3. Points-only or Points + Credits payments refund 100% to Customer Credits
 *    (Points are NEVER restored or increased on refunds).
 * 4. Split payments involving Points, Credits, or multiple tenders distribute the
 *    refunded amount cumulatively & proportionally by original tender share, mapping
 *    any Points share -> Credits and any other tender share -> its original method.
 * 5. Single-method non-loyalty orders (Cash, Card, UPI, etc.) preserve standard
 *    manual refund method selection.
 */

const round2 = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const rounded = Math.round((num + Number.EPSILON) * 100) / 100;
  return rounded === 0 ? 0 : rounded;
};

const clamp = (val, min, max) => Math.min(Math.max(val, min), max);

function isCreditsMethod(method) {
  const m = String(method || '').trim().toLowerCase();
  return m === 'credits' || m === 'credit' || m === 'customer credits' || m === 'credit balance';
}

function isPointsMethod(method) {
  const m = String(method || '').trim().toLowerCase();
  return m === 'points' || m === 'point' || m === 'customer points' || m === 'loyalty points';
}

function isCashMethod(method) {
  return String(method || '').trim().toLowerCase() === 'cash';
}

function normalizePaymentMethodName(method) {
  const raw = String(method || '').trim();
  if (!raw) return 'Cash';
  if (isCreditsMethod(raw)) return 'Credits';
  if (isPointsMethod(raw)) return 'Points';
  if (isCashMethod(raw)) return 'Cash';
  return raw;
}

function mapSourceMethodToRefundMethod(sourceMethod) {
  const norm = normalizePaymentMethodName(sourceMethod);
  if (norm === 'Credits' || norm === 'Points') {
    return 'Credits';
  }
  return norm;
}

function parseJsonSafe(raw, fallback = null) {
  if (raw == null) return fallback;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return fallback;
    try {
      return JSON.parse(t);
    } catch (_) {
      return fallback;
    }
  }
  return fallback;
}

/**
 * Extracts authoritative original payment tender lines for an order.
 */
function extractOriginalPaymentLines(order = {}, orderPayments = []) {
  const lines = [];

  if (Array.isArray(orderPayments) && orderPayments.length > 0) {
    for (const row of orderPayments) {
      if (!row || typeof row !== 'object') continue;
      const amt = round2(parseFloat(row.amount) || 0);
      if (amt <= 0) continue;
      lines.push({
        payment_method: normalizePaymentMethodName(row.payment_method),
        amount: amt,
        reference_number: row.reference_number || null,
      });
    }
  }

  if (lines.length === 0) {
    const parsedSplit = parseJsonSafe(order.split_payments, []);
    if (Array.isArray(parsedSplit) && parsedSplit.length > 0) {
      for (const s of parsedSplit) {
        if (!s || typeof s !== 'object') continue;
        const amt = round2(parseFloat(s.amount) || 0);
        if (amt <= 0) continue;
        lines.push({
          payment_method: normalizePaymentMethodName(
            s.payment_method || s.method || 'Cash'
          ),
          amount: amt,
          reference_number: s.reference_number || null,
        });
      }
    }
  }

  if (lines.length === 0) {
    const singleMethod = normalizePaymentMethodName(order.payment_method || 'Cash');
    const payable = round2(
      parseFloat(order.payable_amount) > 0
        ? parseFloat(order.payable_amount)
        : parseFloat(order.grand_total) || 0
    );
    if (payable > 0 || singleMethod) {
      lines.push({
        payment_method: singleMethod === 'Split' ? 'Cash' : singleMethod,
        amount: payable > 0 ? payable : 0,
        reference_number: null,
      });
    }
  }

  return lines;
}

/**
 * Aggregates original payment sources into ordered refund destination buckets.
 * Note: Both Credits and Points map onto the 'Credits' refund destination.
 */
function aggregateOriginalDestinations(origLines = []) {
  const map = new Map();
  const ordered = [];

  for (const line of origLines) {
    const source = normalizePaymentMethodName(line.payment_method);
    const dest = mapSourceMethodToRefundMethod(source);
    const key = dest.toLowerCase();
    const amt = round2(line.amount);

    if (!map.has(key)) {
      const entry = {
        refund_method: dest,
        original_amount: 0,
        source_methods: [],
      };
      map.set(key, entry);
      ordered.push(entry);
    }
    const bucket = map.get(key);
    bucket.original_amount = round2(bucket.original_amount + amt);
    if (!bucket.source_methods.includes(source)) {
      bucket.source_methods.push(source);
    }
  }

  return ordered;
}

/**
 * Computes prior cumulative refunded amounts grouped by destination key (lowercase).
 */
function extractPriorRefundByMethod(previousRefunds = [], priorRefundPaymentRows = []) {
  const totals = new Map();

  const addAmt = (methodName, amount) => {
    const norm = normalizePaymentMethodName(methodName);
    const key = norm.toLowerCase();
    const amt = round2(amount);
    if (amt <= 0) return;
    totals.set(key, round2((totals.get(key) || 0) + amt));
  };

  const refundIdsCovered = new Set();
  if (Array.isArray(priorRefundPaymentRows)) {
    for (const row of priorRefundPaymentRows) {
      if (!row || row.refund_status === 'Cancelled') continue;
      if (row.refund_id != null) refundIdsCovered.add(Number(row.refund_id));
      addAmt(row.refund_method, row.amount);
    }
  }

  if (Array.isArray(previousRefunds)) {
    for (const ref of previousRefunds) {
      if (!ref || ref.refund_status === 'Cancelled') continue;
      if (ref.id != null && refundIdsCovered.has(Number(ref.id))) continue;

      const bk = parseJsonSafe(ref.refund_breakdown, null);
      if (bk && Array.isArray(bk.destinations) && bk.destinations.length > 0) {
        for (const d of bk.destinations) {
          addAmt(d.refund_method || d.method, d.amount);
        }
      } else {
        const legacyDest = mapSourceMethodToRefundMethod(ref.refund_payment_method || 'Cash');
        addAmt(legacyDest, ref.refund_total_amount);
      }
    }
  }

  return totals;
}

/**
 * Determines refund mode:
 * - 'credits_only': Order paid with Credits only, Points only, or Points + Credits.
 * - 'forced_split': Split payment with >= 2 distinct refund destinations (e.g. Credits + Cash,
 *                   Credits + PhonePe, Points + Cash, Cash + Card).
 * - 'standard':     Single non-loyalty payment method (Cash, Card, PhonePe, etc.).
 */
function determineRefundMode(origLines = [], destinations = []) {
  const hasLoyalty = origLines.some(
    (l) => isCreditsMethod(l.payment_method) || isPointsMethod(l.payment_method)
  );
  const allRefundToCredits =
    destinations.length === 1 &&
    destinations[0].refund_method.toLowerCase() === 'credits';

  if (hasLoyalty && allRefundToCredits) {
    return 'credits_only';
  }
  if (destinations.length > 1) {
    return 'forced_split';
  }
  return 'standard';
}

/**
 * Allocates `currentRefundTotal` across refund destinations based strictly on original payment
 * proportions while remaining drift-free across partial and multiple refunds.
 */
function allocateRefundDestinations({
  order = {},
  orderPayments = [],
  previousRefunds = [],
  priorRefundPaymentRows = [],
  currentRefundTotal = 0,
  isFinishingAllItems = false,
  requestedPaymentMethod = null,
}) {
  const origLines = extractOriginalPaymentLines(order, orderPayments);
  const origDestinations = aggregateOriginalDestinations(origLines);
  const mode = determineRefundMode(origLines, origDestinations);
  const origTotalPaid = round2(
    origDestinations.reduce((sum, d) => sum + d.original_amount, 0)
  );

  const priorMap = extractPriorRefundByMethod(previousRefunds, priorRefundPaymentRows);
  const priorTotalRefunded = round2(
    Number(order.total_refunded_amount) ||
      Array.from(priorMap.values()).reduce((s, v) => s + v, 0)
  );

  const refundAmt = round2(Math.max(0, Number(currentRefundTotal) || 0));

  const alreadyRefundedByMethod = {};
  for (const dest of origDestinations) {
    const key = dest.refund_method.toLowerCase();
    alreadyRefundedByMethod[dest.refund_method] = round2(priorMap.get(key) || 0);
  }

  let allocations = [];

  if (mode === 'standard') {
    const chosenMethod = normalizePaymentMethodName(
      requestedPaymentMethod || (origDestinations[0]?.refund_method ?? 'Cash')
    );
    const origSource =
      origLines[0]?.payment_method || chosenMethod;
    allocations = [
      {
        refund_method: chosenMethod,
        source_payment_method: origSource,
        source_methods: [origSource],
        original_amount: origTotalPaid,
        already_refunded: priorTotalRefunded,
        amount: refundAmt,
      },
    ];
  } else if (mode === 'credits_only') {
    const dest = origDestinations[0] || {
      refund_method: 'Credits',
      original_amount: origTotalPaid,
      source_methods: ['Credits'],
    };
    const priorCred = round2(priorMap.get('credits') || 0);
    allocations = [
      {
        refund_method: 'Credits',
        source_payment_method: dest.source_methods.join(' + '),
        source_methods: [...dest.source_methods],
        original_amount: dest.original_amount,
        already_refunded: priorCred,
        amount: refundAmt,
      },
    ];
  } else {
    // 'forced_split' — cumulative proportional allocation with exact remainder reconciliation
    const cumRefundAfter = round2(priorTotalRefunded + refundAmt);
    const totalRemainingCap = round2(
      origDestinations.reduce((s, d) => {
        const prior = round2(priorMap.get(d.refund_method.toLowerCase()) || 0);
        return s + Math.max(0, round2(d.original_amount - prior));
      }, 0)
    );

    const draft = origDestinations.map((d) => {
      const prior = round2(priorMap.get(d.refund_method.toLowerCase()) || 0);
      const remCap = Math.max(0, round2(d.original_amount - prior));
      const shareRatio = origTotalPaid > 0 ? d.original_amount / origTotalPaid : 0;
      const targetCum = isFinishingAllItems
        ? d.original_amount
        : round2(cumRefundAfter * shareRatio);
      const curr = clamp(round2(targetCum - prior), 0, remCap);
      return {
        refund_method: d.refund_method,
        source_payment_method: d.source_methods.join(' + '),
        source_methods: [...d.source_methods],
        original_amount: d.original_amount,
        already_refunded: prior,
        remaining_capacity: remCap,
        amount: curr,
      };
    });

    // Reconcile any rounding delta against remaining capacities so sum(amount) === refundAmt
    let currentSum = round2(draft.reduce((s, d) => s + d.amount, 0));
    let delta = round2(refundAmt - currentSum);

    if (Math.abs(delta) > 0.0001) {
      // First pass: distribute delta within remaining capacities (starting from last destination)
      for (let i = draft.length - 1; i >= 0 && Math.abs(delta) > 0.0001; i--) {
        const item = draft[i];
        if (delta > 0) {
          const room = round2(Math.max(0, item.remaining_capacity - item.amount));
          const add = Math.min(delta, room);
          if (add > 0) {
            item.amount = round2(item.amount + add);
            delta = round2(delta - add);
          }
        } else {
          const reducible = item.amount;
          const sub = Math.min(Math.abs(delta), reducible);
          if (sub > 0) {
            item.amount = round2(item.amount - sub);
            delta = round2(delta + sub);
          }
        }
      }
      // Edge fallback: if round-off pushed refundAmt slightly beyond totalRemainingCap
      if (delta > 0.0001 && draft.length > 0) {
        const targetIdx =
          draft.findIndex((d) => !isCreditsMethod(d.refund_method)) >= 0
            ? draft.findIndex((d) => !isCreditsMethod(d.refund_method))
            : draft.length - 1;
        draft[targetIdx].amount = round2(draft[targetIdx].amount + delta);
      }
    }

    allocations = draft.map(({ remaining_capacity, ...rest }) => rest);
  }

  const activeAllocations = allocations.filter((a) => a.amount > 0);
  const creditsRestored = round2(
    allocations
      .filter((a) => isCreditsMethod(a.refund_method))
      .reduce((s, a) => s + a.amount, 0)
  );
  const cashRefundAmount = round2(
    allocations
      .filter((a) => isCashMethod(a.refund_method))
      .reduce((s, a) => s + a.amount, 0)
  );

  let summaryPaymentMethod = 'Cash';
  if (mode === 'credits_only') {
    summaryPaymentMethod = 'Credits';
  } else if (mode === 'standard') {
    summaryPaymentMethod = allocations[0]?.refund_method || 'Cash';
  } else {
    summaryPaymentMethod =
      activeAllocations.length === 1
        ? activeAllocations[0].refund_method
        : 'Split';
  }

  const refundBreakdown = {
    mode,
    original_payment_method: order.payment_method || summaryPaymentMethod,
    original_total_paid: origTotalPaid,
    original_payments: origLines,
    destinations: activeAllocations.map((a) => ({
      refund_method: a.refund_method,
      source_payment_method: a.source_payment_method,
      source_methods: a.source_methods,
      amount: a.amount,
    })),
    credits_restored: creditsRestored,
    cash_refund_amount: cashRefundAmount,
    points_restored: 0,
    customer_id: order.customer_id || null,
    customer_name: order.customer_name || null,
    customer_phone: order.customer_phone || null,
  };

  return {
    mode,
    original_payments: origLines,
    original_destinations: origDestinations,
    already_refunded_by_method: alreadyRefundedByMethod,
    allocations,
    active_allocations: activeAllocations,
    summary_payment_method: summaryPaymentMethod,
    credits_restored: creditsRestored,
    cash_refund_amount: cashRefundAmount,
    refund_breakdown: refundBreakdown,
  };
}

module.exports = {
  round2,
  isCreditsMethod,
  isPointsMethod,
  isCashMethod,
  normalizePaymentMethodName,
  mapSourceMethodToRefundMethod,
  extractOriginalPaymentLines,
  aggregateOriginalDestinations,
  extractPriorRefundByMethod,
  determineRefundMode,
  allocateRefundDestinations,
};
