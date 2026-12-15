const assert = require('node:assert/strict');
const {
  normalizeCode,
  sanitizeCode39Token,
  buildVariationKeyAndLabel,
  assertUniqueProductAndVariationCodes,
} = require('../utils/variationHelper');

async function testKeyBuilder() {
  console.log('1. Testing buildVariationKeyAndLabel determinism...');
  const orderMap = new Map([
    [1, 0], // Size
    [2, 1], // Colour
  ]);

  const fwd = buildVariationKeyAndLabel(
    [
      { attribute_id: 1, attribute_name: 'Size', option_id: 11, option_name: 'Small' },
      { attribute_id: 2, attribute_name: 'Colour', option_id: 21, option_name: 'Black' },
    ],
    orderMap
  );
  const rev = buildVariationKeyAndLabel(
    [
      { attribute_id: 2, attribute_name: 'Colour', option_id: 21, option_name: 'Black' },
      { attribute_id: 1, attribute_name: 'Size', option_id: 11, option_name: 'Small' },
    ],
    orderMap
  );

  assert.equal(fwd.variationKey, '1:11|2:21');
  assert.equal(rev.variationKey, '1:11|2:21');
  assert.equal(fwd.combinationLabel, 'Small - Black');
  assert.equal(rev.combinationLabel, 'Small - Black');
  assert.equal(sanitizeCode39Token('Classic T-Shirt!', 4), 'CLAS');
  assert.equal(normalizeCode('  8901-A  '), '8901-A');
  assert.equal(normalizeCode('   '), null);
  console.log('   OK Canonical keys, labels & Code-39 sanitization verified.');
}

async function testCrossTableCodeUniqueness() {
  console.log('2. Testing cross-table SKU/Barcode uniqueness & batch conflict checks...');
  const mockProducts = [
    { id: 10, business_id: 'B1', name: 'Normal Espresso', sku: 'ESP-01', barcode: '890001' },
  ];
  const mockVars = [
    { id: 101, business_id: 'B1', product_id: 20, combination_label: 'Small - Black', sku: 'TS-S-BLK', barcode: '8909001', is_deleted: 0 },
  ];

  const mockConn = {
    async execute(sql, params) {
      if (sql.includes('FROM products')) {
        const [biz, code] = params;
        const excludeId = sql.includes('AND id <> ?') ? params[3] : null;
        const found = mockProducts.filter(
          (p) =>
            p.business_id === biz &&
            p.id !== excludeId &&
            ((p.sku && p.sku.toLowerCase() === code.toLowerCase()) ||
              (p.barcode && p.barcode.toLowerCase() === code.toLowerCase()))
        );
        return [found];
      }
      if (sql.includes('FROM product_variations')) {
        const [biz, code] = params;
        const excludeVarId = sql.includes('AND pv.id <> ?') ? params[3] : null;
        const found = mockVars
          .filter(
            (v) =>
              v.business_id === biz &&
              v.is_deleted === 0 &&
              v.id !== excludeVarId &&
              ((v.sku && v.sku.toLowerCase() === code.toLowerCase()) ||
                (v.barcode && v.barcode.toLowerCase() === code.toLowerCase()))
          )
          .map((v) => ({ ...v, product_name: 'Classic T-Shirt' }));
        return [found];
      }
      return [[]];
    },
  };

  // Variation colliding with normal product SKU -> 409
  const c1 = await assertUniqueProductAndVariationCodes(mockConn, 'B1', {
    sku: 'VAR-1',
    barcode: 'esp-01',
  });
  assert.equal(c1.ok, false);
  assert.equal(c1.status, 409);

  // Variation colliding with existing variation barcode -> 409
  const c2 = await assertUniqueProductAndVariationCodes(mockConn, 'B1', {
    sku: '8909001',
    barcode: 'NEW-BARCODE',
  });
  assert.equal(c2.ok, false);
  assert.equal(c2.status, 409);

  // Batch duplicate across two generated rows -> 409
  const batchSkus = new Set();
  const batchBarcodes = new Set();
  const b1 = await assertUniqueProductAndVariationCodes(mockConn, 'B1', {
    sku: 'TS-M-BLU',
    barcode: 'TS-M-BLU',
    batchSkus,
    batchBarcodes,
  });
  assert.equal(b1.ok, true);
  const b2 = await assertUniqueProductAndVariationCodes(mockConn, 'B1', {
    sku: 'OTHER-SKU',
    barcode: 'ts-m-blu',
    batchSkus,
    batchBarcodes,
  });
  assert.equal(b2.ok, false);
  assert.equal(b2.status, 409);

  // Cross-tenant code reuse allowed
  const bOther = await assertUniqueProductAndVariationCodes(mockConn, 'B2', {
    sku: 'TS-S-BLK',
    barcode: '8909001',
  });
  assert.equal(bOther.ok, true);

  console.log('   OK Cross-table & intra-batch SKU/Barcode uniqueness checks passed.');
}

(async () => {
  await testKeyBuilder();
  await testCrossTableCodeUniqueness();
  console.log('\nALL PRODUCT VARIATIONS UNIT TESTS PASSED!');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
