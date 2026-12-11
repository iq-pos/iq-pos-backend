/**
 * Targeted Verification Suite for Add/Edit Modifier Set On-Demand Search Filters:
 *  1. Real MySQL + Express Controller tests for product search (name / SKU / category, excluding combos),
 *     modifier search, and modifier-set create / getById (category_name + sku) / update.
 *  2. Executed VM + DOM verification of Backend Admin Panel (`public/portal/js/modifier-sets.js` & `.html`):
 *     - Does NOT load all products or modifiers on page load or modal open (`all=true` never called).
 *     - Displays empty search guidance when search inputs are blank.
 *     - Triggers separate independent product and modifier searches when typing.
 *     - Displays ONLY matching products/modifiers during search and preserves selections across searches & edits.
 *  3. Contract verification on Smart Ordering Admin Panel (`ModifierSetsPage.jsx`).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../config/db');
const {
  ensureDashboardSchema,
  ensureProductSyncTrackingSchema,
  ensureModifierSetsSchema,
} = require('../config/ensureSchema');
const productController = require('../controllers/productController');
const modifierController = require('../controllers/modifierController');

const BIZ = '997';

function mockReqRes(options = {}) {
  const req = {
    user: { id: 99701, business_id: BIZ, username: 'search_tester', role: 'Admin' },
    businessId: BIZ,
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
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.data = payload;
      return this;
    },
  };
  return { req, res };
}

async function runCall(handler, options = {}) {
  const { req, res } = mockReqRes(options);
  await handler(req, res);
  return res;
}

async function cleanup() {
  await db.execute('DELETE FROM product_sync_tracking WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM modifier_set_products WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM modifier_set_modifiers WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM modifier_sets WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM modifiers WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM combo_items WHERE combo_id IN (SELECT id FROM products WHERE business_id = ?)', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM products WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM categories WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM terminals WHERE business_id = ?', [BIZ]).catch(() => {});
  await db.execute('DELETE FROM businesses WHERE business_id = ?', [BIZ]).catch(() => {});
}

/**
 * Minimal DOM Element mock sufficient to run `public/portal/js/modifier-sets.js` cleanly in Node `vm`.
 */
function createMockElement(id, tagName = 'DIV') {
  const listeners = {};
  const classSet = new Set();
  const el = {
    id,
    tagName,
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
    style: {},
    attributes: {},
    _innerHTML: '',
    children: [],
    classList: {
      add: (...cls) => {
        cls.forEach((c) => classSet.add(c));
        el.className = Array.from(classSet).join(' ');
      },
      remove: (...cls) => {
        cls.forEach((c) => classSet.delete(c));
        el.className = Array.from(classSet).join(' ');
      },
      contains: (c) => classSet.has(c),
    },
    className: '',
    addEventListener(type, fn) {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
    },
    dispatchEvent(event) {
      const evt = {
        preventDefault: () => {},
        target: event.target || el,
        ...event,
      };
      for (const fn of listeners[evt.type] || []) fn(evt);
    },
    focus() {},
    getAttribute(name) {
      return el.attributes[name] !== undefined ? String(el.attributes[name]) : null;
    },
    setAttribute(name, val) {
      el.attributes[name] = String(val);
    },
    closest(selector) {
      const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)\]$/);
      if (attrMatch && el.getAttribute(attrMatch[1]) != null) return el;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    set innerHTML(html) {
      el._innerHTML = String(html || '');
    },
    get innerHTML() {
      return el._innerHTML;
    },
  };
  return el;
}

async function testBackendControllers() {
  console.log('1️⃣  Testing backend product & modifier search endpoints...');

  await db.execute(
    `INSERT INTO businesses (business_id, company_name, status)
     VALUES (?, 'Search Test Kitchen', 'Active')`,
    [BIZ]
  );
  const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
  const defLoc = await getDefaultLocationForBusiness(BIZ, db);

  const [catBurgers] = await db.execute(
    `INSERT INTO categories (business_id, name) VALUES (?, 'Burgers')`,
    [BIZ]
  );
  const [catBev] = await db.execute(
    `INSERT INTO categories (business_id, name) VALUES (?, 'Beverages')`,
    [BIZ]
  );
  await db.execute(
    `INSERT INTO category_locations (business_id, category_id, location_id, status, display_order)
     VALUES (?, ?, ?, 'Active', 0), (?, ?, ?, 'Active', 0)`,
    [BIZ, catBurgers.insertId, defLoc.id, BIZ, catBev.insertId, defLoc.id]
  );

  const [pClassic] = await db.execute(
    `INSERT INTO products (business_id, name, sku, category_id, product_type)
     VALUES (?, 'Classic Smash Burger', 'SKU-BRG-01', ?, 'normal')`,
    [BIZ, catBurgers.insertId]
  );
  const [pVeggie] = await db.execute(
    `INSERT INTO products (business_id, name, sku, category_id, product_type)
     VALUES (?, 'Crispy Veggie Burger', 'SKU-VEG-02', ?, 'normal')`,
    [BIZ, catBurgers.insertId]
  );
  const [pCola] = await db.execute(
    `INSERT INTO products (business_id, name, sku, category_id, product_type)
     VALUES (?, 'Sparkling Cola', 'SKU-DRK-03', ?, 'normal')`,
    [BIZ, catBev.insertId]
  );
  const [pCombo] = await db.execute(
    `INSERT INTO products (business_id, name, sku, category_id, product_type)
     VALUES (?, 'Burger Combo Meal', 'SKU-CMB-99', ?, 'combo')`,
    [BIZ, catBurgers.insertId]
  );
  await db.execute(
    `INSERT INTO product_locations (business_id, product_id, location_id, price, status)
     VALUES (?, ?, ?, 120.00, 'Active'),
            (?, ?, ?, 110.00, 'Active'),
            (?, ?, ?, 45.00, 'Active'),
            (?, ?, ?, 199.00, 'Active')`,
    [BIZ, pClassic.insertId, defLoc.id, BIZ, pVeggie.insertId, defLoc.id, BIZ, pCola.insertId, defLoc.id, BIZ, pCombo.insertId, defLoc.id]
  );

  // Name search excluding combo
  const prodByName = await runCall(productController.getProducts, {
    query: { search: 'Burger', product_type_not: 'combo', limit: '100' },
  });
  assert.strictEqual(prodByName.statusCode, 200);
  const byNameNames = prodByName.data.products.map((p) => p.name);
  assert.deepStrictEqual(byNameNames, ['Classic Smash Burger', 'Crispy Veggie Burger']);
  assert.strictEqual(prodByName.data.pagination.total, 2);

  // Category search ("Beverages")
  const prodByCategory = await runCall(productController.getProducts, {
    query: { search: 'Beverages', product_type_not: 'combo', limit: '100' },
  });
  assert.strictEqual(prodByCategory.statusCode, 200);
  assert.deepStrictEqual(prodByCategory.data.products.map((p) => p.name), ['Sparkling Cola']);

  // SKU search ("SKU-VEG")
  const prodBySku = await runCall(productController.getProducts, {
    query: { search: 'SKU-VEG', product_type_not: 'combo', limit: '100' },
  });
  assert.strictEqual(prodBySku.statusCode, 200);
  assert.deepStrictEqual(prodBySku.data.products.map((p) => p.name), ['Crispy Veggie Burger']);

  // Seed Modifiers
  const mod1 = await runCall(modifierController.createModifier, {
    body: { name: 'Extra Cheddar Cheese', price: 25, status: 'Active' },
  });
  const mod2 = await runCall(modifierController.createModifier, {
    body: { name: 'Pickled Jalapenos', price: 15, status: 'Active' },
  });
  const mod3 = await runCall(modifierController.createModifier, {
    body: { name: 'Spicy Chipotle Mayo', price: 20, status: 'Active' },
  });
  assert.strictEqual(mod1.statusCode, 201);
  assert.strictEqual(mod2.statusCode, 201);
  assert.strictEqual(mod3.statusCode, 201);

  const m1Id = mod1.data.modifier.id;
  const m2Id = mod2.data.modifier.id;
  const m3Id = mod3.data.modifier.id;

  // Modifier search
  const modSearchRes = await runCall(modifierController.getModifiers, {
    query: { search: 'Chipotle', limit: '100' },
  });
  assert.strictEqual(modSearchRes.statusCode, 200);
  assert.deepStrictEqual(modSearchRes.data.modifiers.map((m) => m.name), ['Spicy Chipotle Mayo']);

  // Create Modifier Set & verify getModifierSetById returns linked products with category_name & sku
  const createdSet = await runCall(modifierController.createModifierSet, {
    body: {
      name: 'Burger Upgrades',
      min_selection: 0,
      max_selection: 3,
      status: 'Active',
      product_ids: [pClassic.insertId],
      modifier_ids: [m1Id],
    },
  });
  assert.strictEqual(createdSet.statusCode, 201);
  const setId = createdSet.data.modifier_set.id;

  const getByIdRes = await runCall(modifierController.getModifierSetById, {
    params: { id: String(setId) },
  });
  assert.strictEqual(getByIdRes.statusCode, 200);
  assert.strictEqual(getByIdRes.data.modifier_set.products[0].category_name, 'Burgers');
  assert.strictEqual(getByIdRes.data.modifier_set.products[0].sku, 'SKU-BRG-01');

  // Update Modifier Set (add second product & second modifier)
  const updatedSet = await runCall(modifierController.updateModifierSet, {
    params: { id: String(setId) },
    body: {
      name: 'Burger Upgrades Pro',
      min_selection: 1,
      max_selection: 4,
      status: 'Active',
      product_ids: [pClassic.insertId, pVeggie.insertId, pCola.insertId],
      modifier_ids: [m1Id, m2Id, m3Id],
    },
  });
  assert.strictEqual(updatedSet.statusCode, 200);
  assert.deepStrictEqual(updatedSet.data.modifier_set.product_ids.length, 3);
  assert.deepStrictEqual(updatedSet.data.modifier_set.modifier_ids.length, 3);

  console.log('   ✅ Backend product/modifier searches and Add/Edit Modifier Set passed.');
}

async function testPortalModifierSetsScript() {
  console.log('2️⃣  Testing Backend Admin Panel (portal/js/modifier-sets.js) on-demand behavior...');

  const portalHtml = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'portal', 'modifier-sets.html'),
    'utf8'
  );
  const portalJs = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'portal', 'js', 'modifier-sets.js'),
    'utf8'
  );

  // Verify HTML exposes required controls
  assert(portalHtml.includes('id="product-picker-search"'));
  assert(portalHtml.includes('id="modifier-picker-search"'));
  assert(portalHtml.includes('id="btn-clear-product-search"'));
  assert(portalHtml.includes('id="btn-clear-modifier-search"'));
  assert(portalHtml.includes('id="btn-select-filtered-modifiers"'));
  assert(portalHtml.includes('id="btn-clear-modifiers"'));

  const elementIds = [
    'table-host',
    'pagination-host',
    'modal-alert',
    'stat-total',
    'stat-active',
    'stat-inactive',
    'modal-title',
    'modal-save',
    'set_name',
    'set_status',
    'set_min',
    'set_max',
    'selected-products-heading',
    'selected-product-chips',
    'product-picker-search',
    'btn-clear-product-search',
    'product-picker-list',
    'btn-select-filtered-products',
    'btn-clear-products',
    'selected-modifiers-heading',
    'selected-modifier-chips',
    'modifier-picker-search',
    'btn-clear-modifier-search',
    'modifier-picker-list',
    'btn-select-filtered-modifiers',
    'btn-clear-modifiers',
    'add-btn',
    'modal-close',
    'modal-cancel',
    'modifier-set-form',
    'status-filter',
    'search',
    'set_update_master',
  ];
  const elements = {};
  for (const id of elementIds) elements[id] = createMockElement(id);

  const apiCalls = [];
  const sampleProducts = [
    { id: 11, name: 'Margherita Pizza', category_name: 'Pizza', sku: 'PIZ-11', price: 240, product_type: 'normal' },
    { id: 12, name: 'Farmhouse Pizza', category_name: 'Pizza', sku: 'PIZ-12', price: 320, product_type: 'normal' },
    { id: 13, name: 'Cold Coffee', category_name: 'Beverages', sku: 'BEV-13', price: 90, product_type: 'normal' },
  ];
  const sampleModifiers = [
    { id: 21, name: 'Extra Mozzarella', price: 45, status: 'Active' },
    { id: 22, name: 'Black Olives', price: 30, status: 'Active' },
    { id: 23, name: 'Garlic Dip', price: 20, status: 'Active' },
  ];
  let savedSets = [
    {
      id: 501,
      name: 'Pizza Toppings',
      min_selection: 0,
      max_selection: 2,
      status: 'Active',
      product_ids: [11],
      products: [sampleProducts[0]],
      modifier_ids: [21],
      modifiers: [sampleModifiers[0]],
    },
  ];

  const PortalMock = {
    initPage: () => true,
    escapeHtml: (s) =>
      String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    toast: () => {},
    openModal: () => {},
    closeModal: () => {},
    bindModalDismiss: () => {},
    confirmAction: async () => true,
    renderLocationBadges: () => '',
    renderEditingLocationBanner: () => '',
    getEffectiveValuesForLocation: (rec) => rec || {},
    LocationPicker: {
      mount: () => ({
        getSelectedIds: () => [1],
        setSelectedIds: () => {},
        validate: () => null,
      }),
    },
    LocationEditSelector: {
      open: (opts) => {
        if (opts && typeof opts.onSelectLocation === 'function') {
          opts.onSelectLocation({ id: 1, name: 'Main Branch' });
        }
      },
    },
    Api: {
      get: async (url) => {
        apiCalls.push({ method: 'GET', url });
        if (url.startsWith('/api/modifier-sets/')) {
          const id = Number(url.split('/').pop());
          return { success: true, modifier_set: savedSets.find((s) => s.id === id) };
        }
        if (url.startsWith('/api/modifier-sets')) {
          return {
            success: true,
            modifier_sets: savedSets,
            total: savedSets.length,
            totalPages: 1,
            stats: { total: savedSets.length, active: savedSets.length, inactive: 0 },
          };
        }
        if (url.startsWith('/api/products')) {
          const qs = new URLSearchParams(url.split('?')[1] || '');
          const q = (qs.get('search') || '').toLowerCase();
          return {
            success: true,
            products: sampleProducts.filter(
              (p) =>
                p.name.toLowerCase().includes(q) ||
                p.category_name.toLowerCase().includes(q) ||
                p.sku.toLowerCase().includes(q)
            ),
          };
        }
        if (url.startsWith('/api/modifiers')) {
          const qs = new URLSearchParams(url.split('?')[1] || '');
          const q = (qs.get('search') || '').toLowerCase();
          return {
            success: true,
            modifiers: sampleModifiers.filter((m) => m.name.toLowerCase().includes(q)),
          };
        }
        throw new Error(`Unexpected GET ${url}`);
      },
      post: async (url, body) => {
        apiCalls.push({ method: 'POST', url, body });
        return { success: true, modifier_set: { id: 502, ...body } };
      },
      put: async (url, body) => {
        apiCalls.push({ method: 'PUT', url, body });
        return { success: true, modifier_set: { id: 501, ...body } };
      },
      del: async (url) => {
        apiCalls.push({ method: 'DELETE', url });
        return { success: true };
      },
    },
  };

  const sandbox = {
    Portal: PortalMock,
    URLSearchParams,
    window: {
      addEventListener: () => {},
    },
    document: {
      getElementById: (id) => elements[id] || null,
    },
    setTimeout,
    clearTimeout,
    console,
  };
  vm.runInNewContext(portalJs, sandbox);
  await new Promise((r) => setTimeout(r, 20));

  // Initial page load MUST ONLY call /api/modifier-sets, NEVER /api/products or /api/modifiers
  assert.strictEqual(apiCalls.filter((c) => c.url.includes('/api/products')).length, 0);
  assert.strictEqual(apiCalls.filter((c) => c.url.includes('/api/modifiers')).length, 0);
  assert(apiCalls.every((c) => !c.url.includes('all=true')));

  // Open Add Modifier Set -> STILL ZERO product/modifier API calls, and lists show search prompts
  elements['add-btn'].dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(apiCalls.filter((c) => c.url.includes('/api/products')).length, 0);
  assert.strictEqual(apiCalls.filter((c) => c.url.includes('/api/modifiers')).length, 0);
  assert(elements['product-picker-list'].innerHTML.includes('Type a product name'));
  assert(elements['modifier-picker-list'].innerHTML.includes('Type a modifier name'));
  assert.strictEqual(elements['btn-select-filtered-products'].style.display, 'none');
  assert.strictEqual(elements['btn-select-filtered-modifiers'].style.display, 'none');

  // Search ONLY products ("Pizza") -> loads matching products only, NEVER calls /api/modifiers
  elements['product-picker-search'].value = 'Pizza';
  elements['product-picker-search'].dispatchEvent({ type: 'input', target: elements['product-picker-search'] });
  await new Promise((r) => setTimeout(r, 320));

  const prodGets = apiCalls.filter((c) => c.url.startsWith('/api/products'));
  assert.strictEqual(prodGets.length, 1);
  assert(prodGets[0].url.includes('search=Pizza'));
  assert(prodGets[0].url.includes('product_type_not=combo'));
  assert(!prodGets[0].url.includes('all=true'));
  assert.strictEqual(apiCalls.filter((c) => c.url.startsWith('/api/modifiers')).length, 0);
  assert(elements['product-picker-list'].innerHTML.includes('Margherita Pizza'));
  assert(elements['product-picker-list'].innerHTML.includes('Farmhouse Pizza'));
  assert(!elements['product-picker-list'].innerHTML.includes('Cold Coffee'));
  assert.strictEqual(elements['btn-select-filtered-products'].style.display, 'inline-block');

  // Check Margherita (id=11) -> clear product search -> search list clears to prompt while chip persists!
  elements['product-picker-list'].dispatchEvent({
    type: 'change',
    target: { checked: true, getAttribute: (k) => (k === 'data-toggle-pid' ? '11' : null) },
  });
  elements['btn-clear-product-search'].dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 20));
  assert(elements['product-picker-list'].innerHTML.includes('Type a product name'));
  assert(elements['selected-product-chips'].innerHTML.includes('Margherita Pizza'));
  assert.strictEqual(elements['selected-products-heading'].textContent, 'Assign Products (1 selected)');

  // Now search ONLY modifiers ("Olives") -> NEVER touches products API or product selections!
  elements['modifier-picker-search'].value = 'Olives';
  elements['modifier-picker-search'].dispatchEvent({ type: 'input', target: elements['modifier-picker-search'] });
  await new Promise((r) => setTimeout(r, 320));

  const modGets = apiCalls.filter((c) => c.url.startsWith('/api/modifiers'));
  assert.strictEqual(modGets.length, 1);
  assert(modGets[0].url.includes('search=Olives'));
  assert(elements['modifier-picker-list'].innerHTML.includes('Black Olives'));
  assert(!elements['modifier-picker-list'].innerHTML.includes('Extra Mozzarella'));
  assert(!elements['modifier-picker-list'].innerHTML.includes('Garlic Dip'));

  // Select Black Olives (id=22) and submit Create Modifier Set
  elements['modifier-picker-list'].dispatchEvent({
    type: 'change',
    target: { checked: true, getAttribute: (k) => (k === 'data-toggle-mid' ? '22' : null) },
  });
  elements['set_name'].value = 'Custom Toppings';
  elements['set_min'].value = '0';
  elements['set_max'].value = '2';
  elements['modifier-set-form'].dispatchEvent({ type: 'submit' });
  await new Promise((r) => setTimeout(r, 30));

  const createCall = apiCalls.find((c) => c.method === 'POST' && c.url === '/api/modifier-sets');
  assert(createCall, 'Expected POST /api/modifier-sets');
  assert.deepStrictEqual(Array.from(createCall.body.product_ids), [11]);
  assert.deepStrictEqual(Array.from(createCall.body.modifier_ids), [22]);

  // Open Edit Modal for existing set #501 -> fetches ONLY /api/modifier-sets/501 (NO all products/modifiers),
  // shows selected items in chips immediately while both lists wait for user search!
  apiCalls.length = 0;
  elements['table-host'].dispatchEvent({
    type: 'click',
    target: {
      closest: () => ({
        getAttribute: (k) => (k === 'data-act' ? 'edit' : k === 'data-id' ? '501' : null),
      }),
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  elements['set_update_master'].checked = true;
  elements['set_update_master'].dispatchEvent({ type: 'change' });

  assert.strictEqual(apiCalls.filter((c) => c.url.startsWith('/api/products')).length, 0);
  assert.strictEqual(apiCalls.filter((c) => c.url.startsWith('/api/modifiers')).length, 0);
  assert(elements['selected-product-chips'].innerHTML.includes('Margherita Pizza'));
  assert(elements['selected-modifier-chips'].innerHTML.includes('Extra Mozzarella'));
  assert(elements['product-picker-list'].innerHTML.includes('Type a product name'));
  assert(elements['modifier-picker-list'].innerHTML.includes('Type a modifier name'));

  // Search beverages & garlic dip while editing, add Cold Coffee (13) & Garlic Dip (23), save update
  elements['product-picker-search'].value = 'Beverages';
  elements['product-picker-search'].dispatchEvent({ type: 'input', target: elements['product-picker-search'] });
  elements['modifier-picker-search'].value = 'Garlic';
  elements['modifier-picker-search'].dispatchEvent({ type: 'input', target: elements['modifier-picker-search'] });
  await new Promise((r) => setTimeout(r, 320));

  assert(elements['product-picker-list'].innerHTML.includes('Cold Coffee'));
  assert(!elements['product-picker-list'].innerHTML.includes('Margherita Pizza'));
  assert(elements['modifier-picker-list'].innerHTML.includes('Garlic Dip'));
  assert(!elements['modifier-picker-list'].innerHTML.includes('Black Olives'));

  elements['product-picker-list'].dispatchEvent({
    type: 'change',
    target: { checked: true, getAttribute: (k) => (k === 'data-toggle-pid' ? '13' : null) },
  });
  elements['modifier-picker-list'].dispatchEvent({
    type: 'change',
    target: { checked: true, getAttribute: (k) => (k === 'data-toggle-mid' ? '23' : null) },
  });

  elements['modifier-set-form'].dispatchEvent({ type: 'submit' });
  await new Promise((r) => setTimeout(r, 30));

  const updateCall = apiCalls.find((c) => c.method === 'PUT' && c.url === '/api/modifier-sets/501');
  assert(updateCall, 'Expected PUT /api/modifier-sets/501');
  assert.deepStrictEqual(Array.from(updateCall.body.product_ids), [11, 13]);
  assert.deepStrictEqual(Array.from(updateCall.body.modifier_ids), [21, 23]);

  console.log('   ✅ Backend Admin Panel (portal) Add/Edit on-demand search & selection passed.');
}

function testSmartOrderingContract() {
  console.log('3️⃣  Verifying Smart Ordering Admin Panel (ModifierSetsPage.jsx) search contracts...');
  const src = fs.readFileSync(
    path.join(__dirname, '..', '..', 'smart_ordering', 'src', 'admin', 'pages', 'ModifierSetsPage.jsx'),
    'utf8'
  );
  assert(!src.includes('?all=true'), 'ModifierSetsPage.jsx must never fetch ?all=true');
  assert(!src.includes('loadPickersCatalog'), 'loadPickersCatalog must be removed');
  assert(src.includes("product_type_not: 'combo'"), 'Product search must exclude combo products');
  assert(src.includes('/api/products?'), 'Product search must query /api/products on demand');
  assert(src.includes('/api/modifiers?'), 'Modifier search must query /api/modifiers on demand');
  assert(src.includes('Assign Products'), 'Assign Products section expected');
  assert(src.includes('Select Modifiers'), 'Select Modifiers section expected');
  console.log('   ✅ Smart Ordering Admin Panel source contracts passed.');
}

async function main() {
  await ensureDashboardSchema();
  await ensureProductSyncTrackingSchema();
  await ensureModifierSetsSchema();
  await cleanup();

  try {
    await testBackendControllers();
    await testPortalModifierSetsScript();
    testSmartOrderingContract();
    console.log('\n🎉 ALL MODIFIER SET ON-DEMAND SEARCH & ADD/EDIT VERIFICATION TESTS PASSED!');
  } finally {
    await cleanup();
    await db.end();
  }
}

main().catch((err) => {
  console.error('❌ Verification test failed:', err);
  process.exitCode = 1;
});
