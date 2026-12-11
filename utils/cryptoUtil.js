/**
 * AES-256-GCM Encryption Utility for Sensitive OAuth Credentials
 */

const crypto = require('crypto');
require('dotenv').config();

const SALT = 'iq_pos_oauth_salt_2026';
let cachedKey = null;

function getEncryptionKey() {
  const secret = process.env.ENCRYPTION_SECRET;
  if (!secret || typeof secret !== 'string' || secret.trim().length < 16) {
    throw new Error(
      'FATAL: ENCRYPTION_SECRET environment variable is missing or insecure. Server startup aborted for security.'
    );
  }

  if (!cachedKey) {
    cachedKey = crypto.scryptSync(secret.trim(), SALT, 32);
  }
  return cachedKey;
}

/**
 * Validates that ENCRYPTION_SECRET is present and strong.
 * Throws fatal error if not configured.
 */
function validateEncryptionSecret() {
  getEncryptionKey();
  return true;
}

/**
 * Encrypts plain text using AES-256-GCM.
 * Output format: <iv_hex>:<auth_tag_hex>:<cipher_hex>
 */
function encrypt(plainText) {
  if (plainText === undefined || plainText === null || plainText === '') {
    return '';
  }

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  let encrypted = cipher.update(String(plainText), 'utf8', 'hex');
  encrypted += cipher.final('hex');

  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

/**
 * Decrypts ciphertext formatted as <iv_hex>:<auth_tag_hex>:<cipher_hex>.
 */
function decrypt(cipherText) {
  if (!cipherText || typeof cipherText !== 'string') {
    return '';
  }

  const parts = cipherText.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid ciphertext format.');
  }

  const [ivHex, authTagHex, encryptedHex] = parts;
  const key = getEncryptionKey();
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
  decrypted += decipher.final('utf8');

  return decrypted;
}

module.exports = {
  validateEncryptionSecret,
  encrypt,
  decrypt,
};
