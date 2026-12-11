const assert = require('node:assert/strict');
const path = require('node:path');

const backendRoot = path.resolve(__dirname, '..');

function runHelperTests() {
  const helper = require(path.join(backendRoot, 'utils', 'servingScheduleHelper'));

  // 1. Date formatting & validation
  assert.equal(helper.formatDateYmd('2026-06-15'), '2026-06-15');
  assert.equal(helper.formatDateYmd('15/06/2026'), '2026-06-15');
  assert.equal(helper.formatDateYmd(new Date(2026, 5, 5)), '2026-06-05');
  assert.equal(helper.formatDateYmd(''), null);
  assert.equal(helper.formatDateYmd(null), null);
  assert.equal(helper.formatDateYmd('2026-02-30'), null);
  assert.ok(helper.normalizeDateInput('2026-02-30', 'Start Date').error);
  assert.deepEqual(helper.normalizeDateInput(undefined, 'Start Date'), {
    provided: false,
    value: undefined,
  });

  // 2. Time formatting & validation
  assert.equal(helper.formatTimeHms('08:30'), '08:30:00');
  assert.equal(helper.formatTimeHms('23:45:12'), '23:45:12');
  assert.equal(helper.formatTimeHms('1:15 PM'), '13:15:00');
  assert.equal(helper.formatTimeHms('12:00 AM'), '00:00:00');
  assert.equal(helper.formatTimeHms(''), null);
  assert.ok(helper.normalizeTimeInput('25:10', 'Start Time').error);

  // 3. Weekday normalization (canonical Mon..Sun order)
  assert.deepEqual(helper.normalizeDaysValue(['Friday', 'mon', 'WED']), {
    provided: true,
    value: 'Mon,Wed,Fri',
  });
  assert.deepEqual(helper.normalizeDaysValue('sun, sat, Mon'), {
    provided: true,
    value: 'Mon,Sat,Sun',
  });
  assert.deepEqual(helper.normalizeDaysValue(''), { provided: true, value: null });
  assert.ok(helper.normalizeDaysValue('Funday').error);

  // 4. Sequence normalization
  assert.deepEqual(helper.normalizeSequenceInput(0), { provided: true, value: 0 });
  assert.deepEqual(helper.normalizeSequenceInput('12'), { provided: true, value: 12 });
  assert.deepEqual(helper.normalizeSequenceInput(''), { provided: true, value: null });
  assert.ok(helper.normalizeSequenceInput(-3).error);
  assert.ok(helper.normalizeSequenceInput('abc').error);

  // 5. Payload parsing & validation
  const createEmpty = helper.parseServingScheduleInput({});
  assert.equal(createEmpty.ok, true);
  assert.deepEqual(createEmpty.schedule, {
    serving_start_date: null,
    serving_end_date: null,
    serving_start_time: null,
    serving_end_time: null,
    serving_days: null,
    serving_sequence: null,
  });

  const badRange = helper.parseServingScheduleInput({
    serving_start_date: '2026-06-20',
    serving_end_date: '2026-06-10',
  });
  assert.equal(badRange.ok, false);
  assert.match(badRange.message, /start date/i);

  // Partial update preserves existing unprovided columns while honoring explicit nulls
  const partialUpdate = helper.parseServingScheduleInput(
    { serving_start_time: '09:00', serving_end_time: null },
    {
      serving_start_date: '2026-06-01',
      serving_end_date: '2026-06-30',
      serving_start_time: '08:00:00',
      serving_end_time: '11:00:00',
      serving_days: 'Mon,Wed',
      serving_sequence: 4,
    },
  );
  assert.equal(partialUpdate.ok, true);
  assert.deepEqual(partialUpdate.schedule, {
    serving_start_date: '2026-06-01',
    serving_end_date: '2026-06-30',
    serving_start_time: '09:00:00',
    serving_end_time: null,
    serving_days: 'Mon,Wed',
    serving_sequence: 4,
  });

  // 6. Availability windows (daytime, overnight, weekdays, dates)
  const monMorning = new Date(2026, 5, 1, 9, 30, 0); // Mon 2026-06-01 09:30
  assert.equal(
    helper.isProductAvailableBySchedule(
      {
        serving_start_date: '2026-06-01',
        serving_end_date: '2026-06-30',
        serving_start_time: '08:00:00',
        serving_end_time: '11:00:00',
        serving_days: 'Mon,Wed,Fri',
      },
      monMorning,
    ),
    true,
  );
  assert.equal(
    helper.isProductAvailableBySchedule(
      {
        serving_start_time: '22:00:00',
        serving_end_time: '02:00:00',
      },
      new Date(2026, 5, 1, 23, 15, 0),
    ),
    true,
  );
  assert.equal(
    helper.isProductAvailableBySchedule(
      {
        serving_start_time: '22:00:00',
        serving_end_time: '02:00:00',
      },
      new Date(2026, 5, 1, 14, 0, 0),
    ),
    false,
  );
  assert.equal(
    helper.isProductAvailableBySchedule(
      { serving_days: 'Tue,Thu' },
      monMorning,
    ),
    false,
  );

  // 7. Sequence sorting (sequenced ascending before null, preserving tie order)
  const sorted = helper.sortProductsByServingSequence([
    { id: 1, name: 'Unscheduled A', serving_sequence: null },
    { id: 2, name: 'Seq 10', serving_sequence: 10 },
    { id: 3, name: 'Seq 2', serving_sequence: 2 },
    { id: 4, name: 'Unscheduled B', serving_sequence: null },
    { id: 5, name: 'Seq 0', serving_sequence: 0 },
  ]);
  assert.deepEqual(
    sorted.map((p) => p.id),
    [5, 3, 2, 1, 4],
  );
}

async function runSchemaAndControllerTests() {
  const dbPath = require.resolve(path.join(backendRoot, 'config', 'db'));
  const recordedQueries = [];
  const storedProducts = new Map();
  let nextId = 100;

  // Deterministic in-memory mock for config/db
  const mockPool = {
    async query(sql, params = []) {
      const normalizedSql = String(sql)
        .replace(/`/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      recordedQueries.push({ sql: normalizedSql, params });

      const upperSql = normalizedSql.toUpperCase();
      if (upperSql.includes('INFORMATION_SCHEMA.COLUMNS') && upperSql.includes('COUNT(*)')) {
        return [[{ cnt: 0 }]];
      }
      if (upperSql.includes('INFORMATION_SCHEMA.TABLES') && upperSql.includes('COUNT(*)')) {
        return [[{ cnt: 1 }]];
      }
      if (
        upperSql.startsWith('SHOW COLUMNS FROM PRODUCTS') ||
        upperSql.includes('FROM INFORMATION_SCHEMA.COLUMNS')
      ) {
        return [[]];
      }
      if (upperSql.startsWith('SHOW TABLES')) {
        return [[{ Tables_in_db: 'products' }]];
      }
      if (upperSql.startsWith('SHOW INDEX')) {
        return [[]];
      }
      if (
        normalizedSql.startsWith('CREATE TABLE') ||
        normalizedSql.startsWith('ALTER TABLE')
      ) {
        return [{ affectedRows: 0 }];
      }
      if (normalizedSql.includes('FROM locations')) {
        return [[{ id: 1, business_id: 1, name: 'Main Branch', status: 'Active', is_default: 1 }]];
      }
      if (normalizedSql.startsWith('SELECT id FROM business_profiles')) {
        return [[{ id: 1 }]];
      }
      if (normalizedSql.startsWith('INSERT INTO products')) {
        const id = ++nextId;
        const colsMatch = normalizedSql.match(/INSERT INTO products\s*\(([^)]+)\)/i);
        const colNames = colsMatch ? colsMatch[1].split(',').map((c) => c.trim().replace(/`/g, '')) : [];
        const record = { id, modifiers: [], combo_items: [] };
        colNames.forEach((col, idx) => {
          record[col] = params[idx];
        });
        storedProducts.set(id, record);
        return [{ insertId: id, affectedRows: 1 }];
      }
      if (normalizedSql.startsWith('INSERT INTO product_locations')) {
        const colsMatch = normalizedSql.match(/INSERT INTO product_locations\s*\(([^)]+)\)/i);
        const colNames = colsMatch ? colsMatch[1].split(',').map((c) => c.trim().replace(/`/g, '')) : [];
        const ov = {};
        colNames.forEach((col, idx) => {
          ov[col] = params[idx];
        });
        const pid = Number(ov.product_id);
        const prev = storedProducts.get(pid) || { id: pid, modifiers: [], combo_items: [] };
        storedProducts.set(pid, { ...prev, ...ov });
        return [{ affectedRows: 1 }];
      }
      if (normalizedSql.includes('FROM product_locations') && !normalizedSql.includes('FROM products')) {
        if (normalizedSql.includes('IN (')) {
          const pids = (Array.isArray(params[0]) ? params[0] : params).map(Number);
          return [pids.map((pid) => storedProducts.get(pid)).filter(Boolean).map((r) => ({ ...r, product_id: r.id, location_id: r.location_id || 1 }))];
        }
        const pid = Number(params[0]);
        const row = storedProducts.get(pid);
        return [row ? [{ ...row, product_id: row.id, location_id: row.location_id || 1 }] : []];
      }
      if (normalizedSql.startsWith('UPDATE products SET')) {
        const id = Number(params[params.length - 1]);
        const existing = storedProducts.get(id) || {
          id,
          business_id: 1,
          modifiers: [],
          combo_items: [],
        };
        const setMatch = normalizedSql.match(/UPDATE products SET\s+(.+?)\s+WHERE/i);
        if (setMatch) {
          const assignments = setMatch[1].split(',').map((s) => s.trim());
          let pIdx = 0;
          for (const a of assignments) {
            const [col, rhs] = a.split('=').map((s) => s.trim().replace(/`/g, ''));
            if (rhs === '?') {
              existing[col] = params[pIdx++];
            }
          }
        }
        storedProducts.set(id, existing);
        return [{ affectedRows: 1 }];
      }
      if (normalizedSql.includes('FROM products') && normalizedSql.includes('WHERE p.id = ?')) {
        const id = Number(params[params.length - 1]);
        const row = storedProducts.get(id);
        return [
          row ? [{ ...row, category_name: 'Mains', status: row.status || 'Active' }] : [],
        ];
      }
      if (normalizedSql.startsWith('SELECT COUNT(*) AS TOTAL FROM PRODUCTS') || (normalizedSql.includes('COUNT(*)') && normalizedSql.includes('FROM products'))) {
        return [[{ total: storedProducts.size }]];
      }
      if (normalizedSql.includes('FROM products')) {
        return [
          Array.from(storedProducts.values()).map((r) => ({
            ...r,
            category_name: 'Mains',
            status: r.status || 'Active',
          })),
        ];
      }
      return [[]];
    },
    execute(sql, params = []) {
      return mockPool.query(sql, params);
    },
    async getConnection() {
      return {
        async query(sql, params) {
          return mockPool.query(sql, params);
        },
        execute(sql, params) {
          return mockPool.query(sql, params);
        },
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        release() {},
      };
    },
    async end() {},
  };

  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: mockPool,
  };

  const ensureSchema = require(path.join(backendRoot, 'config', 'ensureSchema'));
  await ensureSchema.ensureProductServingScheduleSchema();

  const alterProductQueries = recordedQueries.filter((q) =>
    q.sql.includes('ALTER TABLE product_locations ADD COLUMN'),
  );
  assert.equal(alterProductQueries.length, 6, 'Must add exact 6 nullable columns');
  const expectedCols = [
    'serving_start_date',
    'serving_end_date',
    'serving_start_time',
    'serving_end_time',
    'serving_days',
    'serving_sequence',
  ];
  for (const col of expectedCols) {
    assert.ok(
      alterProductQueries.some(
        (q) => q.sql.includes(`ADD COLUMN ${col} `) && q.sql.includes('NULL DEFAULT NULL'),
      ),
      `Expected nullable column ${col} to be added`,
    );
  }

  const productController = require(path.join(backendRoot, 'controllers', 'productController'));
  const catFilterController = require(
    path.join(backendRoot, 'controllers', 'categoryProductFilterController'),
  );

  function mockRes() {
    return {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    };
  }

  // Test addProduct with full Serving Schedule
  const addReq = {
    headers: {},
    user: { business_id: 1, role: 'admin' },
    body: {
      business_id: 1,
      name: 'Weekend Brunch Bowl',
      price: 18.5,
      serving_start_date: '2026-06-01',
      serving_end_date: '2026-08-31',
      serving_start_time: '08:00',
      serving_end_time: '11:30 AM',
      serving_days: 'sat, sun',
      serving_sequence: 3,
    },
  };
  const addRes = mockRes();
  await productController.addProduct(addReq, addRes);
  assert.equal(addRes.statusCode, 201);
  assert.equal(addRes.body.success, true);
  assert.equal(addRes.body.product.serving_start_date, '2026-06-01');
  assert.equal(addRes.body.product.serving_end_date, '2026-08-31');
  assert.equal(addRes.body.product.serving_start_time, '08:00:00');
  assert.equal(addRes.body.product.serving_end_time, '11:30:00');
  assert.equal(addRes.body.product.serving_days, 'Sat,Sun');
  assert.equal(addRes.body.product.serving_sequence, 3);

  const createdId = addRes.body.product.id;

  // Test updateProduct clearing all 6 fields via null
  const clearReq = {
    headers: {},
    params: { id: String(createdId) },
    user: { business_id: 1, role: 'admin' },
    body: {
      business_id: 1,
      name: 'Weekend Brunch Bowl',
      price: 19.0,
      serving_start_date: null,
      serving_end_date: null,
      serving_start_time: null,
      serving_end_time: null,
      serving_days: null,
      serving_sequence: null,
    },
  };
  const clearRes = mockRes();
  await productController.updateProduct(clearReq, clearRes);
  assert.equal(clearRes.statusCode, 200);
  assert.equal(clearRes.body.success, true);
  assert.equal(clearRes.body.product.serving_start_date, null);
  assert.equal(clearRes.body.product.serving_end_date, null);
  assert.equal(clearRes.body.product.serving_start_time, null);
  assert.equal(clearRes.body.product.serving_end_time, null);
  assert.equal(clearRes.body.product.serving_days, null);
  assert.equal(clearRes.body.product.serving_sequence, null);

  // Test bulkAddProducts (mixed optional & omitted fields stored as NULL)
  const bulkReq = {
    headers: {},
    user: { business_id: 1, role: 'admin' },
    body: {
      business_id: 1,
      products: [
        {
          name: 'Early Bird Coffee',
          price: 4.5,
          serving_start_time: '06:00 AM',
          serving_end_time: '09:00 AM',
          serving_days: 'mon,tue,wed,thu,fri',
          serving_sequence: 1,
        },
        {
          name: 'Plain Croissant',
          price: 3.5,
        },
      ],
    },
  };
  const bulkRes = mockRes();
  await productController.bulkAddProducts(bulkReq, bulkRes);
  assert.equal(bulkRes.statusCode, 201);
  assert.equal(bulkRes.body.success, true);
  assert.equal(bulkRes.body.created_count, 2);
  const [coffee, croissant] = bulkRes.body.products;
  assert.equal(coffee.serving_start_time, '06:00:00');
  assert.equal(coffee.serving_end_time, '09:00:00');
  assert.equal(coffee.serving_days, 'Mon,Tue,Wed,Thu,Fri');
  assert.equal(coffee.serving_sequence, 1);
  assert.equal(coffee.serving_start_date, null);
  assert.equal(croissant.serving_start_date, null);
  assert.equal(croissant.serving_end_date, null);
  assert.equal(croissant.serving_start_time, null);
  assert.equal(croissant.serving_end_time, null);
  assert.equal(croissant.serving_days, null);
  assert.equal(croissant.serving_sequence, null);

  // Test getProducts returns all 6 fields formatted cleanly
  const listReq = { headers: {}, query: { all: 'true', business_id: '1' }, user: { business_id: 1 } };
  const listRes = mockRes();
  await productController.getProducts(listReq, listRes);
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.body.success, true);
  assert.ok(listRes.body.products.length >= 3);
  const fetchedCoffee = listRes.body.products.find((p) => p.name === 'Early Bird Coffee');
  assert.equal(fetchedCoffee.serving_days, 'Mon,Tue,Wed,Thu,Fri');
  assert.equal(fetchedCoffee.serving_sequence, 1);

  assert.ok(typeof catFilterController.getProductsByCategory === 'function');
}

(async () => {
  runHelperTests();
  await runSchemaAndControllerTests();
  console.log('ALL BACKEND SERVING SCHEDULE UNIT TESTS PASSED');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
