/**
 * Real-MySQL E2E integration test for Multi-Attribute Product Variations:
 *   - Attributes & Options CRUD (`Size`: Small/Medium/Large, `Colour`: Black/Blue/Red)
 *   - 3x3 = 9 combinations creation with unique SKU & Barcode per variation
 *   - Cross-table uniqueness checks (409 across products + variations, allowed across businesses)
 *   - Barcode & SKU scanning (`/api/products/barcode/:barcode` returning `match_type: 'variation'`)
 *   - Multi-location branch overrides (`product_variation_locations`)
 *   - Order placement (snapshot columns on `order_items`, Product-Wise Tax, `stock_movements.variation_id`)
 *   - Partial refund restocking ONLY the refunded variation + delta sync verification
 */
const assert = require('node:assert/strict');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const {
  ensureCouponSchema,
  ensureRefundSchema,
  ensureMultiTaxSchema,
  ensureCashFloatSchema,
  ensureProductSyncTrackingSchema,
  ensureRoundOffSchema,
  ensureSplitPaymentsSchema,
  ensureLocationSchema,
  ensureBusinessModulesSchema,
  ensureProductWiseTaxSchema,
  ensureModifierSetsSchema,
  ensureProductVariationsSchema,
} = require('../config/ensureSchema');
const variationController = require('../controllers/variationController');
const productController = require('../controllers/productController');
const smartOrderController = require('../controllers/smartOrderController');
const { createOrder, getOrderById, processRefund, updateOrderStatus } = require('../controllers/orderController');

const BIZ_A = 'PV1';
const BIZ_B = 'PV2';

function approxEq(a, b, msg) {
  assert(Math.abs(Number(a) - Number(b)) <= 0.015, `${msg || 'Mismatch'}: ${a} != ${b}`);
}

async function runCall(handler, options = {}) {
  const biz = options.businessId || options.user?.business_id || BIZ_A;
  const locId = options.locationId ?? null;
  const req = {
    user: {
      id: 998001,
      business_id: biz,
      username: 'pv_tester',
      role: 'Admin',
      ...options.user,
    },
    businessId: biz,
    locationId: locId,
    locationIds: options.locationIds || (locId ? [locId] : []),
    locationScope: options.locationScope || (locId ? 'single' : 'all'),
    allowedLocationIds: options.allowedLocationIds || (locId ? [locId] : []),
    _paymentChannel: options._paymentChannel || 'pos',
    query: options.query || {},
    params: options.params || {},
    body: options.body || {},
    headers: options.headers || {},
    protocol: 'http',
    get: () => 'localhost:5000',
  };
  const res = {
    statusCode: 200,
    data: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.data = p; return this; },
  };
  await handler(req, res);
  return res;
}

async function cleanup() {
  for (const biz of [BIZ_A, BIZ_B]) {
    const [orderRows] = await db.execute('SELECT id FROM orders WHERE business_id = ?', [biz]).catch(() => [[]]);
    const [txRows] = await db.execute('SELECT id FROM transactions WHERE business_id = ?', [biz]).catch(() => [[]]);
    const oIds = [...orderRows.map((r) => r.id), ...txRows.map((r) => r.id)];
    if (oIds.length > 0) {
      const ph = oIds.map(() => '?').join(',');
      await db.execute(`DELETE FROM order_payments WHERE order_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM order_refund_payments WHERE order_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM order_refunds WHERE order_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM kitchen_tickets WHERE order_id IN (${ph})`, oIds).catch(() => {});
      await db.execute(`DELETE FROM order_items WHERE order_id IN (${ph})`, oIds).catch(() => {});
    }
    await db.execute('DELETE FROM stock_movements WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM product_sync_tracking WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM product_variation_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM product_variation_options WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM product_variations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM product_variation_attributes WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM variation_options WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM variation_attributes WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM product_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM products WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM category_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM categories WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM payment_method_locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM payment_methods WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute("DELETE FROM cash_shifts WHERE business_id = ? OR shift_number LIKE 'SHIFT-PV%'", [biz]).catch(() => {});
    await db.execute('DELETE FROM terminals WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM pos_modules WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM settings WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM locations WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM users WHERE business_id = ?', [biz]).catch(() => {});
    await db.execute('DELETE FROM businesses WHERE business_id = ?', [biz]).catch(() => {});
  }
}

async function seedTenant(biz, name) {
  await db.execute(
    `INSERT INTO businesses (business_id, company_name, status) VALUES (?, ?, 'Active')
     ON DUPLICATE KEY UPDATE company_name = VALUES(company_name), status = 'Active'`,
    [biz, name]
  );
  await db.execute(
    `INSERT INTO users (business_id, username, email, password, role, company_name)
     VALUES (?, ?, ?, 'hash', 'Admin', ?)
     ON DUPLICATE KEY UPDATE business_id = VALUES(business_id)`,
    [biz, `${biz.toLowerCase()}_admin`, `${biz.toLowerCase()}@test.local`, name]
  );
  const [l1] = await db.execute(
    `INSERT INTO locations (business_id, name, location_code, is_default, status, module_quick_sale, module_smart_ordering, module_product_tax)
     VALUES (?, ?, ?, 1, 'Active', 1, 1, 1)`,
    [biz, `${name} Main`, `${biz}-MAIN`]
  );
  const [l2] = await db.execute(
    `INSERT INTO locations (business_id, name, location_code, is_default, status, module_quick_sale, module_smart_ordering, module_product_tax)
     VALUES (?, ?, ?, 0, 'Active', 1, 1, 1)`,
    [biz, `${name} Branch 2`, `${biz}-B2`]
  );
  const loc1 = l1.insertId;
  const loc2 = l2.insertId;
  await db.execute('UPDATE businesses SET default_location_id = ? WHERE business_id = ?', [loc1, biz]);

  for (const lid of [loc1, loc2]) {
    await db.execute(
      `INSERT INTO pos_modules (business_id, location_id, module_dine_in, module_quick_sale, module_smart_ordering, module_product_tax)
       VALUES (?, ?, 1, 1, 1, 1)`,
      [biz, lid]
    );
    await db.execute(
      `INSERT INTO settings (business_id, location_id, setting_key, setting_value)
       VALUES (?, ?, 'product_based_tax_enabled', 'true'), (?, ?, 'tax_percentage', '5')
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [biz, lid, biz, lid]
    );
  }

  const [pmIns] = await db.execute(
    'INSERT INTO payment_methods (business_id, name, code, is_permanent) VALUES (?, ?, ?, 1)',
    [biz, 'Cash', 'CASH']
  );
  for (const lid of [loc1, loc2]) {
    await db.execute(
      `INSERT INTO payment_method_locations (business_id, payment_method_id, location_id, is_enabled, display_order, available_in)
       VALUES (?, ?, ?, 1, 1, 'Both')`,
      [biz, pmIns.insertId, lid]
    );
  }

  const [catIns] = await db.execute(
    'INSERT INTO categories (business_id, name) VALUES (?, ?)',
    [biz, 'Apparel']
  );
  for (const lid of [loc1, loc2]) {
    await db.execute(
      `INSERT INTO category_locations (business_id, category_id, location_id, status, display_order)
       VALUES (?, ?, ?, 'Active', 0)`,
      [biz, catIns.insertId, lid]
    );
  }

  const [termIns] = await db.execute(
    `INSERT INTO terminals (business_id, location_id, terminal_code, terminal_name, terminal_type, status)
     VALUES (?, ?, ?, ?, 'Primary', 'Active')`,
    [biz, loc1, `${biz}-T1`, `${biz} Terminal 1`]
  );
  const terminalId = termIns.insertId;
  const runTag = `${Date.now()}`.slice(-5);
  const [shiftIns] = await db.execute(
    `INSERT INTO cash_shifts (shift_number, business_id, location_id, terminal_id, terminal_name, terminal_type, opened_by_user_id, opened_by_username, opening_float, status)
     VALUES (?, ?, ?, ?, ?, 'Primary', 998001, 'pv_tester', 1000, 'Open')`,
    [`SHIFT-${biz}-${runTag}`, biz, loc1, terminalId, `${biz} Terminal 1`]
  );

  return { loc1, loc2, categoryId: catIns.insertId, terminalId, shiftId: shiftIns.insertId };
}

async function runTests() {
  console.log('Setting up schemas...');
  await ensureCouponSchema();
  await ensureRefundSchema();
  await ensureMultiTaxSchema();
  await ensureCashFloatSchema();
  await ensureProductSyncTrackingSchema();
  await ensureRoundOffSchema();
  await ensureSplitPaymentsSchema();
  await ensureBusinessModulesSchema();
  await ensureProductWiseTaxSchema();
  await ensureModifierSetsSchema();
  await ensureLocationSchema();
  await ensureProductVariationsSchema();

  await cleanup();
  const { loc1, loc2, categoryId, terminalId, shiftId } = await seedTenant(BIZ_A, 'Fashion Hub');
  const { loc1: biz2Loc1, categoryId: biz2Cat } = await seedTenant(BIZ_B, 'Tenant Two');

  console.log('1. Creating Size (Small, Medium, Large) & Colour (Black, Blue, Red)...');
  const sizeRes = await runCall(variationController.createVariationAttribute, {
    businessId: BIZ_A,
    locationId: loc1,
    body: {
      name: 'Size',
      display_order: 0,
      options: [{ name: 'Small' }, { name: 'Medium' }, { name: 'Large' }],
    },
  });
  assert.equal(sizeRes.statusCode, 201);
  const sizeAttr = sizeRes.data.attribute;
  assert.equal(sizeAttr.options.length, 3);

  const colourRes = await runCall(variationController.createVariationAttribute, {
    businessId: BIZ_A,
    locationId: loc1,
    body: {
      name: 'Colour',
      display_order: 1,
      options: [
        { name: 'Black', color_hex: '#111827' },
        { name: 'Blue', color_hex: '#2563EB' },
        { name: 'Red', color_hex: '#DC2626' },
      ],
    },
  });
  assert.equal(colourRes.statusCode, 201);
  const colourAttr = colourRes.data.attribute;
  assert.equal(colourAttr.options.length, 3);

  console.log('2. Creating base Product + Attaching 3x3 = 9 Variation Combinations...');
  const addProdRes = await runCall(productController.addProduct, {
    businessId: BIZ_A,
    locationId: loc1,
    body: {
      name: 'Classic T-Shirt',
      price: 499,
      category_id: categoryId,
      location_ids: [loc1, loc2],
      product_type: 'normal',
      product_tax_enabled: true,
      product_tax_type: 'custom',
      product_tax_name: 'Apparel GST',
      product_tax_percentage: 10,
    },
  });
  assert.equal(addProdRes.statusCode, 201);
  const productId = addProdRes.data.product.id;

  const combos = [];
  let seq = 1;
  for (const sOpt of sizeAttr.options) {
    for (const cOpt of colourAttr.options) {
      const sTok = sOpt.name[0].toUpperCase();
      const cTok = cOpt.name.slice(0, 3).toUpperCase();
      const isOut = sOpt.name === 'Large' && cOpt.name === 'Red';
      const stockVal = isOut ? 0 : (sOpt.name === 'Medium' && cOpt.name === 'Blue' ? 5 : 10);
      const priceVal = sOpt.name === 'Small' ? 499 : (sOpt.name === 'Medium' ? 549 : 599);
      combos.push({
        sku: `TS-${sTok}-${cTok}`,
        barcode: `8909100${seq}`,
        price: priceVal,
        track_stock: true,
        stock: stockVal,
        stock_status: isOut ? 'OutOfStock' : 'InStock',
        status: 'Active',
        is_default: seq === 1,
        options: [
          { attribute_id: sizeAttr.id, option_id: sOpt.id },
          { attribute_id: colourAttr.id, option_id: cOpt.id },
        ],
      });
      seq += 1;
    }
  }

  const saveVarsRes = await runCall(variationController.saveProductVariations, {
    businessId: BIZ_A,
    locationId: loc1,
    params: { productId },
    body: {
      location_ids: [loc1, loc2],
      attributes: [
        { attribute_id: sizeAttr.id, display_order: 0 },
        { attribute_id: colourAttr.id, display_order: 1 },
      ],
      variations: combos,
      apply_to_all_locations: true,
    },
  });
  assert.equal(saveVarsRes.statusCode, 200);
  assert.equal(saveVarsRes.data.has_variations, true);
  assert.equal(saveVarsRes.data.variations.length, 9);

  const smallBlack = saveVarsRes.data.variations.find((v) => v.combination_label === 'Small - Black');
  const medBlue = saveVarsRes.data.variations.find((v) => v.combination_label === 'Medium - Blue');
  const largeRed = saveVarsRes.data.variations.find((v) => v.combination_label === 'Large - Red');
  assert(smallBlack && smallBlack.barcode === '89091001' && smallBlack.sku === 'TS-S-BLA');
  assert(medBlue && medBlue.barcode === '89091005' && medBlue.sku === 'TS-M-BLU');
  assert(largeRed && largeRed.stock === 0 && largeRed.stock_status === 'OutOfStock');

  console.log('3. Testing Cross-Table Uniqueness & Multi-Tenant Isolation...');
  const dupProdRes = await runCall(productController.addProduct, {
    businessId: BIZ_A,
    locationId: loc1,
    body: {
      name: 'Duplicate Code Item',
      price: 100,
      category_id: categoryId,
      sku: '89091001',
      location_ids: [loc1],
    },
  });
  assert.equal(dupProdRes.statusCode, 409, 'Product cannot reuse variation barcode within same business');

  const tenant2Ok = await runCall(productController.addProduct, {
    businessId: BIZ_B,
    locationId: biz2Loc1,
    body: {
      name: 'Tenant2 Tee',
      price: 200,
      category_id: biz2Cat,
      sku: 'TS-S-BLA',
      barcode: '89091001',
      location_ids: [biz2Loc1],
    },
  });
  assert.equal(tenant2Ok.statusCode, 201, 'Different business can reuse same code');

  console.log('4. Testing Exact Barcode Scan & Location Price Override...');
  const scanSmallBlack = await runCall(productController.getProductByBarcode, {
    businessId: BIZ_A,
    locationId: loc1,
    params: { barcode: smallBlack.barcode },
  });
  assert.equal(scanSmallBlack.statusCode, 200);
  assert.equal(scanSmallBlack.data.found, true);
  assert.equal(scanSmallBlack.data.match_type, 'variation');
  assert.equal(scanSmallBlack.data.matched_variation.id, smallBlack.id);
  assert.equal(scanSmallBlack.data.matched_variation.combination_label, 'Small - Black');
  assert.equal(scanSmallBlack.data.product.id, productId);
  assert.equal(scanSmallBlack.data.product.variations.length, 9);

  // Override Small - Black price at loc2 cleanly
  const loc2EditRes = await runCall(productController.updateProduct, {
    businessId: BIZ_A,
    locationId: loc2,
    params: { id: productId },
    body: {
      edit_scope: 'location',
      location_id: loc2,
      price: 499,
      variation_locations: [
        { variation_id: smallBlack.id, price: 699, track_stock: true, stock: 3 },
      ],
    },
  });
  assert.equal(loc2EditRes.statusCode, 200);
  const scanLoc2 = await runCall(productController.getProductByBarcode, {
    businessId: BIZ_A,
    locationId: loc2,
    params: { barcode: 'TS-S-BLA' }, // Also verifies scan by SKU!
  });
  assert.equal(scanLoc2.data.matched_variation.price, 699);
  assert.equal(scanLoc2.data.matched_variation.stock, 3);

  // Confirm loc1 remained untouched
  const checkLoc1 = await runCall(variationController.getProductVariations, {
    businessId: BIZ_A,
    locationId: loc1,
    params: { productId },
  });
  const loc1Sb = checkLoc1.data.variations.find((v) => v.id === smallBlack.id);
  assert.equal(loc1Sb.price, 499);
  assert.equal(loc1Sb.stock, 10);

  console.log('5. Testing Delta Sync Hydration & Smart Ordering Search...');
  const deltaRes = await runCall(productController.getProductSyncDelta, {
    businessId: BIZ_A,
    locationId: loc1,
    query: { terminal_id: terminalId },
  });
  assert.equal(deltaRes.statusCode, 200);
  const deltaProd = deltaRes.data.upserted_products.find((p) => Number(p.id) === productId);
  assert(deltaProd && deltaProd.variations.length === 9 && deltaProd.variation_attributes.length === 2);

  await runCall(productController.acknowledgeProductSync, {
    businessId: BIZ_A,
    locationId: loc1,
    body: { terminal_id: terminalId },
  });

  const smartSearch = await runCall(smartOrderController.searchSmartOrderProducts, {
    businessId: BIZ_A,
    locationId: loc1,
    query: { q: '89091005', business_id: BIZ_A },
  });
  assert.equal(smartSearch.statusCode, 200);
  assert.equal(smartSearch.data.products.length, 1);
  assert.equal(smartSearch.data.products[0].variations.length, 9);

  console.log('6. Testing Order Checkout, Stock Deduction, Snapshots & Partial Refund...');
  const orderRes = await runCall(createOrder, {
    businessId: BIZ_A,
    locationId: loc1,
    body: {
      business_id: BIZ_A,
      location_id: loc1,
      terminal_id: terminalId,
      shift_id: shiftId,
      order_type: 'QuickSale',
      order_status: 'Completed',
      payment_method: 'Cash',
      items: [
        {
          product_id: productId,
          variation_id: smallBlack.id,
          quantity: 2,
          price: 499,
          product_name: 'Classic T-Shirt (Small - Black)',
        },
        {
          product_id: productId,
          variation_id: medBlue.id,
          quantity: 1,
          price: 549,
          product_name: 'Classic T-Shirt (Medium - Blue)',
        },
      ],
    },
  });
  assert.equal(orderRes.statusCode, 201, `Order failed: ${JSON.stringify(orderRes.data)}`);
  const order = orderRes.data.order;
  assert.equal(order.items.length, 2);
  // Subtotal = 2*499 + 549 = 1547, 10% Apparel GST = 154.70, total = 1701.70
  approxEq(order.subtotal, 1547);
  approxEq(order.tax_amount, 154.7);
  approxEq(order.grand_total, 1701.7);

  const oiSb = order.items.find((it) => Number(it.variation_id) === smallBlack.id);
  const oiMb = order.items.find((it) => Number(it.variation_id) === medBlue.id);
  assert(oiSb && oiSb.variation_sku === 'TS-S-BLA' && oiSb.variation_barcode === '89091001');
  assert(oiMb && oiMb.variation_sku === 'TS-M-BLU' && oiMb.variation_barcode === '89091005');

  // Verify stock deducted independently
  const afterSaleVars = await runCall(variationController.getProductVariations, {
    businessId: BIZ_A,
    locationId: loc1,
    params: { productId },
  });
  assert.equal(afterSaleVars.data.variations.find((v) => v.id === smallBlack.id).stock, 8);
  assert.equal(afterSaleVars.data.variations.find((v) => v.id === medBlue.id).stock, 4);

  // Partial refund ONLY Medium - Blue -> restocks ONLY Medium - Blue (4 -> 5), leaves Small - Black at 8!
  const refRes = await runCall(processRefund, {
    businessId: BIZ_A,
    locationId: loc1,
    params: { id: order.id },
    body: {
      refund_type: 'Partial',
      refund_payment_method: 'Cash',
      refund_reason: 'Wrong colour picked',
      items: [{ order_item_id: oiMb.id, refund_quantity: 1 }],
      restock: true,
    },
  });
  assert.equal(refRes.statusCode, 201, `Refund failed: ${JSON.stringify(refRes.data)}`);

  const afterRefundVars = await runCall(variationController.getProductVariations, {
    businessId: BIZ_A,
    locationId: loc1,
    params: { productId },
  });
  assert.equal(afterRefundVars.data.variations.find((v) => v.id === smallBlack.id).stock, 8);
  assert.equal(afterRefundVars.data.variations.find((v) => v.id === medBlue.id).stock, 5);

  const [smRows] = await db.execute(
    'SELECT variation_id, change_type, quantity_changed FROM stock_movements WHERE order_id = ? ORDER BY id ASC',
    [order.id]
  );
  assert(smRows.some((r) => Number(r.variation_id) === smallBlack.id && r.change_type === 'Sale' && r.quantity_changed === -2));
  assert(smRows.some((r) => Number(r.variation_id) === medBlue.id && r.change_type === 'Refund' && r.quantity_changed === 1));

  console.log('\nALL PRODUCT VARIATIONS REAL-DB E2E TESTS PASSED!');
}

runTests()
  .catch((err) => {
    console.error('Test failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup();
    process.exit(process.exitCode || 0);
  });
