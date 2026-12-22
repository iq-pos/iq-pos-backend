const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const VERSION_PREFIX = 'v1';

function getEncryptionKey() {
  const secret = String(
    process.env.DELIVERY_PARTNER_PASSWORD_KEY ||
      process.env.JWT_SECRET ||
      ''
  ).trim();
  if (!secret) {
    throw new Error(
      'DELIVERY_PARTNER_PASSWORD_KEY or JWT_SECRET must be set to encrypt/decrypt delivery partner passwords.'
    );
  }
  return crypto.createHash('sha256').update(secret).digest();
}

function isBcryptHash(stored) {
  return typeof stored === 'string' && /^\$2[aby]\$\d{2}\$/.test(stored);
}

function isEncryptedPassword(stored) {
  return typeof stored === 'string' && stored.startsWith(`${VERSION_PREFIX}:`);
}

/**
 * Encrypts a delivery partner password with AES-256-GCM into a single compact
 * string that fits inside `delivery_partners.password_hash` (`VARCHAR(255)`),
 * allowing both login checks and verified admin viewing without a second column.
 */
function encryptPartnerPassword(plainPassword) {
  const value = String(plainPassword ?? '');
  if (!value) return null;
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [
    VERSION_PREFIX,
    iv.toString('base64'),
    authTag.toString('base64'),
    encrypted.toString('base64'),
  ].join(':');
}

/**
 * Decrypts a `v1:...` value previously produced by encryptPartnerPassword.
 * Returns null if input is empty or not in `v1:` format.
 */
function decryptPartnerPassword(payload) {
  if (!isEncryptedPassword(payload)) return null;
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION_PREFIX) return null;
  const [, ivB64, tagB64, dataB64] = parts;
  const key = getEncryptionKey();
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(dataB64, 'base64');
  if (iv.length !== 12 || authTag.length !== 16) return null;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Verifies a partner login password against the single `password_hash` column.
 * Supports both AES-256-GCM `v1:...` values and legacy bcrypt `$2b$...` hashes.
 */
async function verifyPartnerPassword(plainPassword, storedValue) {
  const candidate = String(plainPassword ?? '');
  if (!candidate || !storedValue) return false;
  if (isBcryptHash(storedValue)) {
    return bcrypt.compare(candidate, storedValue);
  }
  if (isEncryptedPassword(storedValue)) {
    try {
      const actual = decryptPartnerPassword(storedValue);
      if (actual === null) return false;
      const a = Buffer.from(candidate, 'utf8');
      const b = Buffer.from(actual, 'utf8');
      if (a.length !== b.length) return false;
      return crypto.timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }
  return false;
}

module.exports = {
  isBcryptHash,
  isEncryptedPassword,
  encryptPartnerPassword,
  decryptPartnerPassword,
  verifyPartnerPassword,
};
