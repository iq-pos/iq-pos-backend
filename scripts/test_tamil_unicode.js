const assert = require('assert');
const {
  validateModifierPayload,
  validateModifierSetPayload,
  rewriteOrderItemNameModifierPrices,
} = require('../utils/modifierHelper');

// 1. Modifier validation accepts pure Tamil and mixed English + Tamil names
{
  const pureTamil = validateModifierPayload({
    name: 'கூடுதல் சால்னா',
    price: 20,
    status: 'Active',
  });
  assert.strictEqual(pureTamil.error, undefined, 'Pure Tamil modifier should pass validation');
  assert.strictEqual(pureTamil.value.name, 'கூடுதல் சால்னா');

  const mixed = validateModifierPayload({
    name: 'Extra சால்னா',
    price: 25.5,
    status: 'Active',
  });
  assert.strictEqual(mixed.error, undefined, 'Mixed English + Tamil modifier should pass validation');
  assert.strictEqual(mixed.value.name, 'Extra சால்னா');
  assert.strictEqual(mixed.value.price, 25.5);
}

// 2. Modifier set validation accepts mixed English + Tamil names
{
  const modSet = validateModifierSetPayload({
    name: 'சால்னா வகைகள் (Salna Types)',
    min_selection: 0,
    max_selection: 2,
    product_ids: [1],
    modifier_ids: [10],
    status: 'Active',
  });
  assert.strictEqual(modSet.error, undefined, 'Mixed modifier set should pass validation');
  assert.strictEqual(modSet.value.name, 'சால்னா வகைகள் (Salna Types)');
}

// 3. Multiline order item name price rewriting preserves Tamil characters intact
{
  const rawName = [
    'Parotta பரோட்டா',
    '  * Extra சால்னா (+₹20.00)',
    '  * கூடுதல் முட்டை (x2) (+₹30.00)',
  ].join('\n');

  const rewritten = rewriteOrderItemNameModifierPrices(rawName, [
    { modifier_name: 'Extra சால்னா', quantity: 1, unit_price: 15 },
    { modifier_name: 'கூடுதல் முட்டை', quantity: 2, unit_price: 12 },
  ]);

  assert.strictEqual(
    rewritten,
    [
      'Parotta பரோட்டா',
      '  * Extra சால்னா (+₹15.00)',
      '  * கூடுதல் முட்டை (x2) (+₹24.00)',
    ].join('\n')
  );
}

// 4. Case-insensitive matching handles mixed English + Tamil cleanly
{
  const hay = 'Parotta பரோட்டா'.toLowerCase();
  assert.ok(hay.includes('parotta'), 'Matches English substring');
  assert.ok(hay.includes('பரோட்டா'), 'Matches Tamil substring');
  assert.ok(hay.includes('parotta பரோட்டா'), 'Matches mixed substring');
}

// 5. Length guard handles multi-codepoint Tamil strings properly
{
  const longName = 'பரோட்டா '.repeat(30).trim();
  const res = validateModifierPayload({ name: longName, price: 10, status: 'Active' });
  assert.ok(res.error && res.error.includes('150'), 'Rejects names over 150 characters');
}

console.log('✅ All Tamil & mixed English+Tamil backend unit tests passed!');
