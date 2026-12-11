const WEEKDAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const WEEKDAY_ALIASES = {
  mon: 'Mon',
  monday: 'Mon',
  '1': 'Mon',
  tue: 'Tue',
  tues: 'Tue',
  tuesday: 'Tue',
  '2': 'Tue',
  wed: 'Wed',
  weds: 'Wed',
  wednesday: 'Wed',
  '3': 'Wed',
  thu: 'Thu',
  thur: 'Thu',
  thurs: 'Thu',
  thursday: 'Thu',
  '4': 'Thu',
  fri: 'Fri',
  friday: 'Fri',
  '5': 'Fri',
  sat: 'Sat',
  saturday: 'Sat',
  '6': 'Sat',
  sun: 'Sun',
  sunday: 'Sun',
  '7': 'Sun',
  '0': 'Sun',
};

const JS_DAY_TO_CODE = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function isRealYmd(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/**
 * Formats a Date or date string into 'YYYY-MM-DD' using local calendar components,
 * or returns null when blank/unparseable.
 */
function formatDateYmd(val) {
  if (val === undefined || val === null) return null;
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    return `${val.getFullYear()}-${pad2(val.getMonth() + 1)}-${pad2(val.getDate())}`;
  }
  const str = String(val).trim();
  if (!str) return null;

  const ymdMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|T|\s)/);
  if (ymdMatch) {
    const y = parseInt(ymdMatch[1], 10);
    const m = parseInt(ymdMatch[2], 10);
    const d = parseInt(ymdMatch[3], 10);
    return isRealYmd(y, m, d) ? `${y}-${pad2(m)}-${pad2(d)}` : null;
  }

  const dmySlash = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmySlash) {
    const d = parseInt(dmySlash[1], 10);
    const m = parseInt(dmySlash[2], 10);
    const y = parseInt(dmySlash[3], 10);
    return isRealYmd(y, m, d) ? `${y}-${pad2(m)}-${pad2(d)}` : null;
  }

  return null;
}

function normalizeDateInput(raw, fieldLabel) {
  if (raw === undefined) return { provided: false, value: undefined };
  if (raw === null || String(raw).trim() === '') return { provided: true, value: null };
  const formatted = formatDateYmd(raw);
  if (!formatted) {
    return {
      provided: true,
      error: `${fieldLabel} must be a valid date in YYYY-MM-DD format.`,
    };
  }
  return { provided: true, value: formatted };
}

/**
 * Normalizes 'HH:mm', 'HH:mm:ss', or 'h:mm AM/PM' into 'HH:mm:ss' (24-hour),
 * or returns null when empty.
 */
function formatTimeHms(val) {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  if (!str) return null;

  const m24 = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/);
  if (m24) {
    const hh = parseInt(m24[1], 10);
    const mm = parseInt(m24[2], 10);
    const ss = m24[3] !== undefined ? parseInt(m24[3], 10) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
    return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  }

  const m12 = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (m12) {
    let hh = parseInt(m12[1], 10);
    const mm = parseInt(m12[2], 10);
    const ss = m12[3] !== undefined ? parseInt(m12[3], 10) : 0;
    const period = m12[4].toUpperCase();
    if (hh < 1 || hh > 12 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
    if (period === 'AM') {
      if (hh === 12) hh = 0;
    } else if (hh !== 12) {
      hh += 12;
    }
    return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  }

  return null;
}

function normalizeTimeInput(raw, fieldLabel) {
  if (raw === undefined) return { provided: false, value: undefined };
  if (raw === null || String(raw).trim() === '') return { provided: true, value: null };
  const formatted = formatTimeHms(raw);
  if (!formatted) {
    return {
      provided: true,
      error: `${fieldLabel} must be a valid time (HH:MM or HH:MM AM/PM).`,
    };
  }
  return { provided: true, value: formatted };
}

/**
 * Normalizes comma/array weekday lists into canonical Mon..Sun CSV (or null if empty).
 */
function normalizeDaysValue(raw) {
  if (raw === undefined) return { provided: false, value: undefined };
  if (raw === null) return { provided: true, value: null };

  let tokens;
  if (Array.isArray(raw)) {
    tokens = raw;
  } else {
    const str = String(raw).trim();
    if (!str) return { provided: true, value: null };
    if (str.startsWith('[')) {
      try {
        const parsed = JSON.parse(str);
        tokens = Array.isArray(parsed) ? parsed : str.split(/[,;|]+/);
      } catch (_) {
        tokens = str.split(/[,;|]+/);
      }
    } else {
      tokens = str.split(/[,;|]+/);
    }
  }

  const selected = new Set();
  for (const tok of tokens) {
    const clean = String(tok ?? '').trim().toLowerCase();
    if (!clean) continue;
    const mapped = WEEKDAY_ALIASES[clean];
    if (!mapped) {
      return {
        provided: true,
        error: `Invalid weekday "${String(tok).trim()}" in serving_days. Use Mon–Sun.`,
      };
    }
    selected.add(mapped);
  }

  if (selected.size === 0) return { provided: true, value: null };
  const ordered = WEEKDAY_ORDER.filter((day) => selected.has(day));
  return { provided: true, value: ordered.join(',') };
}

function normalizeSequenceInput(raw) {
  if (raw === undefined) return { provided: false, value: undefined };
  if (raw === null || String(raw).trim() === '') return { provided: true, value: null };
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    return {
      provided: true,
      error: 'serving_sequence must be a valid whole number.',
    };
  }
  const num = parseInt(str, 10);
  if (!Number.isFinite(num) || num < 0) {
    return {
      provided: true,
      error: 'serving_sequence must be 0 or greater.',
    };
  }
  return { provided: true, value: num };
}

function parseServingScheduleInput(body = {}, existing = null) {
  const startDate = normalizeDateInput(body.serving_start_date, 'Serving Start Date');
  if (startDate.error) return { ok: false, message: startDate.error };

  const endDate = normalizeDateInput(body.serving_end_date, 'Serving End Date');
  if (endDate.error) return { ok: false, message: endDate.error };

  const startTime = normalizeTimeInput(body.serving_start_time, 'Serving Start Time');
  if (startTime.error) return { ok: false, message: startTime.error };

  const endTime = normalizeTimeInput(body.serving_end_time, 'Serving End Time');
  if (endTime.error) return { ok: false, message: endTime.error };

  const days = normalizeDaysValue(body.serving_days);
  if (days.error) return { ok: false, message: days.error };

  const sequence = normalizeSequenceInput(body.serving_sequence);
  if (sequence.error) return { ok: false, message: sequence.error };

  const existingFormatted = existing ? formatProductServingSchedule(existing) : null;

  const resolved = {
    serving_start_date: startDate.provided
      ? startDate.value
      : (existingFormatted ? existingFormatted.serving_start_date : null),
    serving_end_date: endDate.provided
      ? endDate.value
      : (existingFormatted ? existingFormatted.serving_end_date : null),
    serving_start_time: startTime.provided
      ? startTime.value
      : (existingFormatted ? existingFormatted.serving_start_time : null),
    serving_end_time: endTime.provided
      ? endTime.value
      : (existingFormatted ? existingFormatted.serving_end_time : null),
    serving_days: days.provided
      ? days.value
      : (existingFormatted ? existingFormatted.serving_days : null),
    serving_sequence: sequence.provided
      ? sequence.value
      : (existingFormatted ? existingFormatted.serving_sequence : null),
  };

  if (
    resolved.serving_start_date &&
    resolved.serving_end_date &&
    resolved.serving_start_date > resolved.serving_end_date
  ) {
    return {
      ok: false,
      message: 'Serving end date cannot be earlier than serving start date.',
    };
  }

  return { ok: true, schedule: resolved };
}

function formatProductServingSchedule(row = {}) {
  const daysRes = normalizeDaysValue(row.serving_days);
  const seqRaw = row.serving_sequence;
  let parsedSeq = null;
  if (seqRaw !== undefined && seqRaw !== null && String(seqRaw).trim() !== '') {
    const n = parseInt(seqRaw, 10);
    if (Number.isFinite(n) && n >= 0) parsedSeq = n;
  }
  return {
    serving_start_date: formatDateYmd(row.serving_start_date),
    serving_end_date: formatDateYmd(row.serving_end_date),
    serving_start_time: formatTimeHms(row.serving_start_time),
    serving_end_time: formatTimeHms(row.serving_end_time),
    serving_days: daysRes.error ? null : (daysRes.value ?? null),
    serving_sequence: parsedSeq,
  };
}

function timeToSeconds(hms) {
  const norm = formatTimeHms(hms);
  if (!norm) return null;
  const [hh, mm, ss] = norm.split(':').map(Number);
  return hh * 3600 + mm * 60 + ss;
}

function isProductAvailableBySchedule(product, now = new Date()) {
  if (!product) return false;
  const sched = formatProductServingSchedule(product);
  const currentYmd = formatDateYmd(now);
  const currentDay = JS_DAY_TO_CODE[now.getDay()];
  const currentSeconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();

  if (sched.serving_start_date && currentYmd < sched.serving_start_date) return false;
  if (sched.serving_end_date && currentYmd > sched.serving_end_date) return false;

  if (sched.serving_days) {
    const allowedDays = sched.serving_days.split(',');
    if (!allowedDays.includes(currentDay)) return false;
  }

  const startSec = timeToSeconds(sched.serving_start_time);
  const endSec = timeToSeconds(sched.serving_end_time);
  if (startSec !== null && endSec !== null) {
    if (startSec <= endSec) {
      if (currentSeconds < startSec || currentSeconds > endSec) return false;
    } else {
      // Overnight time window (e.g., 22:00:00 -> 02:00:00)
      if (currentSeconds < startSec && currentSeconds > endSec) return false;
    }
  } else if (startSec !== null) {
    if (currentSeconds < startSec) return false;
  } else if (endSec !== null) {
    if (currentSeconds > endSec) return false;
  }

  return true;
}

function sortProductsByServingSequence(products = []) {
  return products
    .map((product, index) => ({
      product,
      index,
      seq: product.serving_sequence !== undefined &&
          product.serving_sequence !== null &&
          String(product.serving_sequence).trim() !== ''
        ? parseInt(product.serving_sequence, 10)
        : null,
    }))
    .sort((a, b) => {
      const aHas = Number.isFinite(a.seq);
      const bHas = Number.isFinite(b.seq);
      if (aHas && bHas) {
        if (a.seq !== b.seq) return a.seq - b.seq;
        return a.index - b.index;
      }
      if (aHas) return -1;
      if (bHas) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.product);
}

module.exports = {
  WEEKDAY_ORDER,
  formatDateYmd,
  formatTimeHms,
  normalizeDateInput,
  normalizeTimeInput,
  normalizeDaysValue,
  normalizeSequenceInput,
  parseServingScheduleInput,
  formatProductServingSchedule,
  isProductAvailableBySchedule,
  sortProductsByServingSequence,
};
