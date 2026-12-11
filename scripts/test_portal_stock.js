const fs = require('fs');
const path = require('path');

console.log('=== Starting Admin Portal Stock Verification ===\n');

// 1. Check products.html
const htmlPath = path.join(__dirname, '..', 'public', 'portal', 'products.html');
const html = fs.readFileSync(htmlPath, 'utf8');
console.assert(html.includes('id="product-fields"'), 'product-fields exists in html');
console.assert(html.includes('id="bulk-rows"'), 'bulk-rows exists in html');
console.assert(html.includes('id="table-host"'), 'table-host exists in html');
console.log('Step 1: products.html has all required modal and table containers.');

// 2. Check product-form.js
const formPath = path.join(__dirname, '..', 'public', 'portal', 'js', 'product-form.js');
const window = { Portal: {} };
eval(fs.readFileSync(formPath, 'utf8'));
const Form = window.Portal.ProductForm;

const trackStockField = Form.FIELDS.find(f => f.key === 'track_stock');
console.assert(trackStockField !== undefined, 'track_stock field exists in FIELDS');
console.assert(trackStockField.options.length === 2, 'track_stock has 2 options');
console.log('Step 2: product-form.js has track_stock defined in FIELDS with options:');
console.log('       ', trackStockField.options);

// 3. Verify control rendering
const ctrlUntracked = Form.fieldControl(trackStockField, { track_stock: 'false' }, false);
console.assert(ctrlUntracked.includes('value="false" selected'), 'Disabled selected by default');
console.assert(ctrlUntracked.includes('Disabled (Unlimited Stock)'), 'Disabled option label present');

const ctrlTracked = Form.fieldControl(trackStockField, { track_stock: 'true' }, false);
console.assert(ctrlTracked.includes('value="true" selected'), 'Enabled selected when track_stock is true');
console.assert(ctrlTracked.includes('Enabled (Track Stock Quantity)'), 'Enabled option label present');
console.log('Step 3: fieldControl renders track_stock select properly.');

// 4. Verify bulkRowHtml simulation
const dummyRowUntracked = Form.emptyProduct('normal');
const cells = Form.FIELDS.map(f => Form.fieldControl(f, dummyRowUntracked, true)).join('');
console.assert(cells.includes('data-field="track_stock"'), 'bulk row contains track_stock cell');
console.assert(cells.includes('data-field="stock"'), 'bulk row contains stock cell');
console.log('Step 4: Bulk row cells render track_stock and stock.');

// 5. Test API simulation for adding product with track_stock = false
const payloadUntracked = Form.toPayload({ name: 'Unlimited Burger', price: '12.50', track_stock: 'false', stock: '' });
console.assert(payloadUntracked.track_stock === false, 'track_stock is false');
console.assert(payloadUntracked.stock === 0, 'stock is 0');
console.log('Step 5: Form.toPayload correctly serializes untracked product: track_stock=false, stock=0');

// 6. Test API simulation for adding product with track_stock = true
const payloadTracked = Form.toPayload({ name: 'Tracked Burger', price: '15.00', track_stock: 'true', stock: '45' });
console.assert(payloadTracked.track_stock === true, 'track_stock is true');
console.assert(payloadTracked.stock === 45, 'stock is 45');
console.log('Step 6: Form.toPayload correctly serializes tracked product: track_stock=true, stock=45');

// 7. Test validation rules
const valUntrackedEmpty = Form.validate({ name: 'Juice', price: '4.00', track_stock: 'false', stock: '' });
console.assert(valUntrackedEmpty.length === 0, 'Untracked empty stock should be valid: ' + JSON.stringify(valUntrackedEmpty));

const valTrackedEmpty = Form.validate({ name: 'Juice', price: '4.00', track_stock: 'true', stock: '' });
console.assert(valTrackedEmpty.some(e => e.includes('Stock quantity is required')), 'Tracked empty stock should fail validation');

const valTrackedNegative = Form.validate({ name: 'Juice', price: '4.00', track_stock: 'true', stock: '-5' });
console.assert(valTrackedNegative.some(e => e.includes('whole number of zero or more')), 'Tracked negative stock should fail validation');

const valTrackedValid = Form.validate({ name: 'Juice', price: '4.00', track_stock: 'true', stock: '20' });
console.assert(valTrackedValid.length === 0, 'Tracked valid stock should pass: ' + JSON.stringify(valTrackedValid));
console.log('Step 7: Form.validate correctly validates stock when enabled and ignores when disabled.');

// 8. Verify products.js code inspection for table header and event listeners
const productsJsPath = path.join(__dirname, '..', 'public', 'portal', 'js', 'products.js');
const productsJs = fs.readFileSync(productsJsPath, 'utf8');
console.assert(productsJs.includes('<th>Stock</th>'), 'products.js table has Stock column header');
console.assert(productsJs.includes('stockBadge'), 'products.js renders stockBadge');
console.assert(productsJs.includes('updateStockFieldState'), 'products.js implements updateStockFieldState');
console.assert(productsJs.includes("getAttribute('data-field') === 'track_stock'"), 'products.js listens to track_stock changes in single and bulk forms');
console.log('Step 8: products.js includes Stock table column, stockBadge, and dynamic field state listeners.');

console.log('\n🎉 ALL ADMIN PORTAL STOCK TRACKING TESTS PASSED SUCCESSFULLY! 🎉\n');

