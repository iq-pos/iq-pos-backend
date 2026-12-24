const crypto = require('crypto');
require('dotenv').config();

const MIN_REGISTRATION_KEY_LENGTH = 16;

// Fallback values that earlier versions of this repository shipped in source.
// Anyone can read them, so a server signing tokens with one is not protected.
const PUBLISHED_JWT_SECRETS = new Set([
  'secret',
  'super_secret_pos_key_2024',
  'pos_flutter_jwt_super_secret_key_2024',
  'iq_pos_smart_ordering_jwt_secret_key_2026',
  'iq_pos_secret_key',
  'your_fallback_secret_here',
]);

/**
 * Validates that JWT_SECRET is present. Throws so startup aborts rather than
 * falling back to a value that is readable in source control.
 */
function validateJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || !secret.trim()) {
    throw new Error(
      'FATAL: JWT_SECRET environment variable is missing. Server startup aborted for security.'
    );
  }
  if (PUBLISHED_JWT_SECRETS.has(secret.trim())) {
    console.error(
      '🚨 JWT_SECRET is set to a value published in this repository. Anyone can forge login tokens. Replace it now.'
    );
  }
  return true;
}

/** True when a usable Super Admin registration key is configured. */
function isRegistrationEnabled() {
  const key = String(process.env.SUPERADMIN_REGISTRATION_KEY || '').trim();
  return key.length >= MIN_REGISTRATION_KEY_LENGTH;
}

/**
 * Compares a submitted key with SUPERADMIN_REGISTRATION_KEY in constant time.
 * Always false while the key is unset or too short, which disables registration.
 */
function isValidRegistrationKey(candidate) {
  if (!isRegistrationEnabled() || typeof candidate !== 'string') return false;
  const digest = (value) => crypto.createHash('sha256').update(value.trim()).digest();
  return crypto.timingSafeEqual(
    digest(candidate),
    digest(process.env.SUPERADMIN_REGISTRATION_KEY)
  );
}

module.exports = {
  MIN_REGISTRATION_KEY_LENGTH,
  validateJwtSecret,
  isRegistrationEnabled,
  isValidRegistrationKey,
};
