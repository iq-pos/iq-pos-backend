/**
 * License date handling.
 *
 * An expiration date is a calendar day, not an instant: a license that expires
 * on 31-12-2027 runs out *on* that day, in the restaurant's own timezone — the
 * 31st is the first day nobody can sign in, not the last day they can.
 * Everything here therefore works on `YYYY-MM-DD` strings and compares days,
 * never timestamps — which also keeps MySQL's DATE column, the Firestore string
 * and the JSON the POS receives all the same shape.
 */

/** `YYYY-MM-DD` for a Date, a MySQL DATE, or a date-ish string. Null if unset. */
function toDateString(value) {
  if (value === null || value === undefined || value === '') return null;

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    // Local parts, not toISOString(): the driver hands back a Date at local
    // midnight, and converting to UTC would move it to the previous day for
    // any timezone east of Greenwich.
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${value.getFullYear()}-${month}-${day}`;
  }

  const text = String(value).trim();

  // Already `YYYY-MM-DD`, possibly with a time part to drop.
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  // `DD-MM-YYYY` / `DD/MM/YYYY`, the form the spec writes dates in.
  const dmy = text.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;

  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : toDateString(parsed);
}

/** Today as `YYYY-MM-DD`. */
function today() {
  return toDateString(new Date());
}

/**
 * True once `expiration` has been reached — the expiration day itself counts as
 * expired, so a license dated today sends the customer to the renewal screen
 * this morning rather than tomorrow morning.
 *
 * A missing expiration is *not* expired. Accounts that predate licensing have
 * no date, and locking them out would break running installations for a rule
 * that was never applied to them.
 */
function isExpired(expiration) {
  const date = toDateString(expiration);
  if (!date) return false;
  // Zero-padded ISO dates sort chronologically as plain strings.
  return date <= today();
}

/** Whole days until `expiration`; negative once past, null when there is none. */
function daysRemaining(expiration) {
  const date = toDateString(expiration);
  if (!date) return null;
  const [y, m, d] = date.split('-').map(Number);
  const end = Date.UTC(y, m - 1, d);
  const now = new Date();
  const start = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((end - start) / 86400000);
}

module.exports = { toDateString, today, isExpired, daysRemaining };
