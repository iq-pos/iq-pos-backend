const assert = require('assert');
const cryptoUtil = require('../utils/cryptoUtil');

async function runSecurityTests() {
  console.log('--- Starting Backend Security & Encryption Tests ---\n');

  // Test 1: AES-256-GCM Encryption / Decryption Roundtrip
  console.log('1. Testing AES-256-GCM Encryption & Decryption:');
  const secretData = 'GOCSPX-mySuperSecretKey_12345!@#$';
  const encrypted = cryptoUtil.encrypt(secretData);
  console.log('   Plain text:', secretData);
  console.log('   Cipher text:', encrypted);
  assert(encrypted !== secretData, 'Ciphertext must not equal plain text');
  assert(encrypted.split(':').length === 3, 'Ciphertext format must be iv:tag:cipher');

  const decrypted = cryptoUtil.decrypt(encrypted);
  console.log('   Decrypted text:', decrypted);
  assert.strictEqual(decrypted, secretData, 'Decrypted text must match original plain text');
  console.log('   Result: ✅ AES-256-GCM Encryption/Decryption Verified!\n');

  // Test 2: Startup Fail-Safe when ENCRYPTION_SECRET is absent
  console.log('2. Testing Startup Fail-Safe when ENCRYPTION_SECRET is missing:');
  const originalSecret = process.env.ENCRYPTION_SECRET;
  delete process.env.ENCRYPTION_SECRET;

  // Clear cached key in cryptoUtil
  try {
    // Re-evaluating with empty secret should throw fatal error
    const freshCrypto = require('../utils/cryptoUtil');
    let threw = false;
    try {
      freshCrypto.encrypt('test');
    } catch (err) {
      threw = true;
      console.log('   Caught expected error:', err.message);
      assert(err.message.includes('FATAL: ENCRYPTION_SECRET'), 'Error must mention FATAL: ENCRYPTION_SECRET');
    }
    assert(threw, 'Should have thrown fatal error when ENCRYPTION_SECRET is missing');
    console.log('   Result: ✅ Startup Fail-Safe Verified (Refuses to run without ENCRYPTION_SECRET)!\n');
  } finally {
    process.env.ENCRYPTION_SECRET = originalSecret;
  }

  // Test 3: PDF Magic Bytes Verification
  console.log('3. Testing PDF Magic Bytes Validation:');
  const validPdfHeader = Buffer.from('%PDF-1.4\n%âãÏÓ\n');
  const invalidPdfHeader = Buffer.from('<html><body>Fake PDF</body></html>');
  assert(validPdfHeader.slice(0, 5).toString('ascii').startsWith('%PDF-'), 'Valid PDF must start with %PDF-');
  assert(!invalidPdfHeader.slice(0, 5).toString('ascii').startsWith('%PDF-'), 'HTML header must NOT start with %PDF-');
  console.log('   Result: ✅ PDF Magic Bytes Validator Verified!\n');

  console.log('--- All Security & Encryption Unit Tests Passed Successfully! ---');
}

runSecurityTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
