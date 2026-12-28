/**
 * Validation and CSV helpers for website enquiries.
 * Enquiries are anonymous input, so everything is type-checked and trimmed here.
 */

const BUSINESS_TYPES = ['restaurant', 'cafe', 'juice_shop', 'retail', 'other'];
const INTERESTS = ['demo', 'quote'];
const PLANS = ['starter', 'growth', 'business'];
const STATUSES = ['new', 'contacted', 'demo_scheduled', 'won', 'lost'];
const MAX_NOTES_LENGTH = 5000;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Control characters have no place in a form field; tab and newline are kept
// only for multi-line text.
function cleanText(value, { multiline = false } = {}) {
  const text = value.replace(/\r\n?/g, '\n');
  return (multiline
    ? text.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    : text.replace(/[\u0000-\u001F\u007F]+/g, ' ')
  ).trim();
}

/** Returns the 10-digit number, or null when it is not an Indian mobile number. */
function normalizeIndianMobile(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const compact = String(value).trim().replace(/[\s().-]/g, '');
  const match = /^(?:\+91|0091|91|0)?([6-9]\d{9})$/.exec(compact);
  return match ? match[1] : null;
}

/** Validates a public enquiry body. Returns { errors, value }. */
function validateEnquiry(body) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const errors = {};
  const isBlank = (raw) => raw === undefined || raw === null || raw === '';

  function text(field, label, { required = false, max, multiline = false }) {
    const raw = input[field];
    if (isBlank(raw)) {
      if (required) errors[field] = `${label} is required.`;
      return null;
    }
    if (typeof raw !== 'string') {
      errors[field] = `${label} is not valid.`;
      return null;
    }
    const value = cleanText(raw, { multiline });
    if (!value) {
      if (required) errors[field] = `${label} is required.`;
      return null;
    }
    if (value.length > max) {
      errors[field] = `${label} must be ${max} characters or fewer.`;
      return null;
    }
    return value;
  }

  function choice(field, label, allowed, fallback = null) {
    const raw = input[field];
    if (isBlank(raw)) return fallback;
    if (!allowed.includes(raw)) {
      errors[field] = `Choose a valid ${label}.`;
      return null;
    }
    return raw;
  }

  function count(field, label) {
    const raw = input[field];
    if (isBlank(raw)) return null;
    const value = typeof raw === 'string' && /^\d{1,4}$/.test(raw.trim()) ? Number(raw) : raw;
    if (!Number.isInteger(value) || value < 1 || value > 1000) {
      errors[field] = `${label} must be a whole number from 1 to 1000.`;
      return null;
    }
    return value;
  }

  const value = {
    name: text('name', 'Name', { required: true, max: 100 }),
    mobile: null,
    email: text('email', 'Email', { max: 254 }),
    business_name: text('business_name', 'Business name', { required: true, max: 150 }),
    business_type: choice('business_type', 'business type', BUSINESS_TYPES),
    city: text('city', 'City', { max: 100 }),
    num_locations: count('num_locations', 'Number of locations'),
    num_terminals: count('num_terminals', 'Number of terminals'),
    interest: choice('interest', 'option', INTERESTS, 'demo'),
    plan: choice('plan', 'plan', PLANS),
    message: text('message', 'Message', { max: 2000, multiline: true }),
    consent: input.consent === true,
  };

  if (isBlank(input.mobile)) {
    errors.mobile = 'Mobile number is required.';
  } else {
    value.mobile = normalizeIndianMobile(input.mobile);
    if (!value.mobile) errors.mobile = 'Enter a valid 10-digit Indian mobile number.';
  }
  if (value.email && !EMAIL_PATTERN.test(value.email)) {
    errors.email = 'Enter a valid email address.';
  }
  if (!value.consent) {
    errors.consent = 'Please agree to be contacted so we can reply.';
  }

  return { errors, value };
}

/**
 * Quotes a CSV cell. Text that a spreadsheet would run as a formula gets a
 * leading apostrophe, so it is shown as plain text.
 */
function csvCell(value) {
  if (value === null || value === undefined) return '""';
  let text = String(value);
  if (/^[\s\uFEFF]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/.test(text) || /^[\t\r\n]/.test(text)) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

/** Builds a CSV document. The BOM makes Excel read it as UTF-8. */
function toCsv(headers, rows) {
  return `\uFEFF${[headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

module.exports = {
  BUSINESS_TYPES,
  INTERESTS,
  PLANS,
  STATUSES,
  MAX_NOTES_LENGTH,
  cleanText,
  normalizeIndianMobile,
  validateEnquiry,
  csvCell,
  toCsv,
};
