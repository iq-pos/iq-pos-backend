/**
 * Unit tests verifying removal of the 13 superseded license & module columns from `users`:
 *   expiration_date, renewal_date, renewal_status,
 *   module_dine_in, module_quick_sale, module_analytics_dashboard,
 *   module_printers, module_barcode, module_email_configuration,
 *   module_stock_management, module_smart_ordering, module_sales_commission,
 *   module_product_tax
 *
 * Run: node scripts/test_ensure_schema_users_cleanup_unit.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const db = require('../config/db');

const SUPERSEDED_USER_COLS = [
  'expiration_date',
  'renewal_date',
  'renewal_status',
  'module_dine_in',
  'module_quick_sale',
  'module_analytics_dashboard',
  'module_printers',
  'module_barcode',
  'module_email_configuration',
  'module_stock_management',
  'module_smart_ordering',
  'module_sales_commission',
  'module_product_tax',
];

function createMockDb(initialUserCols) {
  const state = {
    tables: {
      users: new Set(initialUserCols),
      businesses: new Set(['id', 'business_id', 'company_name', 'owner_name', 'email', 'phone', 'status', 'default_location_id']),
      locations: new Set([
        'id', 'business_id', 'location_code', 'name', 'email', 'phone', 'address', 'addr_line1', 'addr_line2',
        'city', 'state', 'postal_code', 'country', 'timezone', 'is_default', 'default_guard', 'status',
        'expiration_date', 'renewal_date', 'renewal_status',
        'module_dine_in', 'module_quick_sale', 'module_analytics_dashboard', 'module_printers',
        'module_barcode', 'module_email_configuration', 'module_stock_management',
        'module_smart_ordering', 'module_sales_commission', 'module_product_tax',
      ]),
      pos_modules: new Set([
        'id', 'business_id', 'location_id',
        'module_dine_in', 'module_quick_sale', 'module_analytics_dashboard', 'module_printers',
        'module_barcode', 'module_email_configuration', 'module_stock_management',
        'module_smart_ordering', 'module_sales_commission', 'module_product_tax', 'updated_at',
      ]),
      user_locations: new Set(['id', 'business_id', 'user_id', 'location_id', 'status', 'commission_mode', 'sales_commission_percentage', 'commission_group_ids_json', 'updated_at']),
    },
    queries: [],
  };

  async function handleQuery(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    state.queries.push(s);

    if (/FROM information_schema\.TABLES/i.test(s) && !/TABLE_COLLATION/i.test(s)) {
      const tbl = String(params[0] || '');
      return [[{ cnt: state.tables[tbl] ? 1 : 0 }]];
    }

    if (/FROM information_schema\.COLUMNS/i.test(s)) {
      if (/COUNT\(\*\) AS cnt/i.test(s)) {
        const [tbl, col] = params;
        const exists = Boolean(state.tables[tbl] && state.tables[tbl].has(col));
        return [[{ cnt: exists ? 1 : 0 }]];
      }
      if (/EXTRA/i.test(s)) return [[]];
      if (/IS_NULLABLE/i.test(s)) return [[{ IS_NULLABLE: 'YES' }]];
      return [[]];
    }

    if (/FROM information_schema\.STATISTICS/i.test(s)) {
      if (/SELECT DISTINCT INDEX_NAME/i.test(s)) return [[]];
      return [[{ cnt: 1 }]];
    }

    if (/FROM information_schema\.TABLE_CONSTRAINTS/i.test(s)) return [[]];
    if (/SHOW INDEX/i.test(s)) return [[]];
    if (/SHOW FULL COLUMNS/i.test(s)) return [[]];

    const addMatch = s.match(/^ALTER TABLE `([^`]+)` ADD COLUMN `([^`]+)`/i);
    if (addMatch) {
      const [, tbl, col] = addMatch;
      if (!state.tables[tbl]) state.tables[tbl] = new Set();
      state.tables[tbl].add(col);
      return [{ affectedRows: 0 }];
    }

    const dropMatch = s.match(/^ALTER TABLE `([^`]+)` DROP COLUMN `([^`]+)`/i);
    if (dropMatch) {
      const [, tbl, col] = dropMatch;
      if (state.tables[tbl]) state.tables[tbl].delete(col);
      return [{ affectedRows: 0 }];
    }

    if (/SELECT business_id, email, phone, address, addr_line1, addr_line2, status FROM businesses/i.test(s)) {
      return [[{ business_id: '100', email: 'a@test.com', phone: '123', address: null, addr_line1: null, addr_line2: null, status: 'Active' }]];
    }
    if (/SELECT id, is_default, status FROM locations/i.test(s)) {
      return [[{ id: 1, is_default: 1, status: 'Active' }]];
    }
    return [[]];
  }

  return { state, handleQuery };
}

async function run() {
  const origExecute = db.execute;
  const origQuery = db.query;

  try {
    // 1. Fresh DB without the 13 legacy columns on `users`: ensure* must NOT add any of them.
    const baseUserCols = ['id', 'business_id', 'customer_id', 'company_name', 'owner_name', 'username', 'email', 'phone', 'password', 'industry', 'address', 'addr_line1', 'addr_line2', 'logo_path', 'role', 'created_at', 'updated_at'];
    const freshMock = createMockDb(baseUserCols);
    db.execute = freshMock.handleQuery;
    db.query = freshMock.handleQuery;

    const ensureSchema = require('../config/ensureSchema');
    await ensureSchema.ensureLicenseSchema();
    await ensureSchema.ensureBusinessModulesSchema();
    await ensureSchema.ensureProductWiseTaxSchema();

    for (const col of SUPERSEDED_USER_COLS) {
      assert(!freshMock.state.tables.users.has(col), `Fresh schema should NOT add users.${col}`);
    }
    assert(freshMock.state.tables.users.has('customer_id'), 'users.customer_id preserved');
    assert(freshMock.state.tables.users.has('owner_name'), 'users.owner_name preserved');
    assert(freshMock.state.queries.every((q) => !/^UPDATE users SET module_quick_sale/i.test(q)), 'No UPDATE users SET module_quick_sale emitted');

    // 2. Legacy DB having all 13 columns on `users`: ensureLocationSchema() backfills & drops all 13 cleanly.
    const legacyMock = createMockDb([...baseUserCols, ...SUPERSEDED_USER_COLS]);
    db.execute = legacyMock.handleQuery;
    db.query = legacyMock.handleQuery;

    await ensureSchema.ensureLocationSchema();

    for (const col of SUPERSEDED_USER_COLS) {
      assert(!legacyMock.state.tables.users.has(col), `ensureLocationSchema should drop legacy users.${col}`);
    }
    assert(
      legacyMock.state.queries.some((q) => /UPDATE locations l INNER JOIN users u/i.test(q)),
      'Legacy Admin expiration/renewal/module backfill from users -> locations ran before dropping'
    );
    for (const keepCol of baseUserCols) {
      assert(legacyMock.state.tables.users.has(keepCol), `users.${keepCol} must remain untouched`);
    }

    // 3. Idempotent second pass: zero DROP COLUMN statements executed on `users`.
    const beforeLen = legacyMock.state.queries.length;
    await ensureSchema.ensureLocationSchema();
    const secondPassDrops = legacyMock.state.queries
      .slice(beforeLen)
      .filter((q) => /^ALTER TABLE `users` DROP COLUMN/i.test(q));
    assert.strictEqual(secondPassDrops.length, 0, 'Idempotent second run should execute 0 DROP COLUMN on users');

    // 4. Static DDL verification on db/full_database_schema.sql and db/business_modules_schema.sql
    const fullSql = fs.readFileSync(path.join(__dirname, '../db/full_database_schema.sql'), 'utf8');
    const usersBlock = fullSql.match(/CREATE TABLE IF NOT EXISTS `users`\s*\(([\s\S]*?)\)\s*ENGINE=/i);
    assert(usersBlock, 'CREATE TABLE users block exists in full_database_schema.sql');
    for (const col of SUPERSEDED_USER_COLS) {
      assert(!new RegExp(`\\b${col}\\b`).test(usersBlock[1]), `full_database_schema.sql users must omit ${col}`);
    }
    const locBlock = fullSql.match(/CREATE TABLE IF NOT EXISTS `locations`\s*\(([\s\S]*?)\)\s*ENGINE=/i);
    assert(locBlock, 'CREATE TABLE locations block exists in full_database_schema.sql');
    for (const col of SUPERSEDED_USER_COLS) {
      assert(new RegExp(`\\b${col}\\b`).test(locBlock[1]), `locations in full_database_schema.sql must keep ${col}`);
    }

    const bmSql = fs.readFileSync(path.join(__dirname, '../db/business_modules_schema.sql'), 'utf8');
    assert(!/ALTER TABLE\s+users\b/i.test(bmSql), 'db/business_modules_schema.sql must not alter users table');

    console.log('✅ All users schema cleanup unit & DDL checks passed!');
  } finally {
    db.execute = origExecute;
    db.query = origQuery;
    if (typeof db.end === 'function') {
      await db.end().catch(() => {});
    }
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
