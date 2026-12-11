/**
 * Shared field-format validators.
 *
 * Kept separate from the middleware so the presence check ("was it sent?") and
 * the format check ("is it usable?") can be applied independently.
 */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Digits with the usual separators — permissive enough for international
// formats, strict enough to reject free text.
const PHONE_PATTERN = /^\+?[0-9][0-9\s\-()]{6,19}$/;

function isValidEmail(value) {
  return EMAIL_PATTERN.test(String(value).trim());
}

function isValidPhone(value) {
  return PHONE_PATTERN.test(String(value).trim());
}

/**
 * The password policy, in one place. Returns an error message describing the
 * first rule broken, or null when the password is acceptable.
 */
function passwordPolicyError(password) {
  const value = String(password);

  if (value.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (!/[A-Za-z]/.test(value)) {
    return 'Password must contain at least one letter.';
  }
  if (!/[0-9]/.test(value)) {
    return 'Password must contain at least one number.';
  }
  return null;
}

module.exports = { isValidEmail, isValidPhone, passwordPolicyError };
