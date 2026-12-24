/**
 * Tests for website enquiries and Super Admin registration.
 *
 * Creates a temporary database, uses only that, and drops it at the end.
 * Refuses to run unless DB_HOST is this machine. Run: npm run test:enquiries
 */
require('dotenv').config({ quiet: true });
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const TEST_DB = `iqpos_enquiry_test_${process.pid}`;
const REGISTRATION_KEY = 'test-registration-key-0123456789';
const RATE_LIMIT = 1000;

if (!LOCAL_HOSTS.includes(process.env.DB_HOST || 'localhost')) {
  console.error('Refusing to run: DB_HOST is not this machine.');
  process.exit(1);
}

// Set before any project module loads. dotenv never overrides existing values.
process.env.DB_NAME = TEST_DB;
process.env.JWT_SECRET = 'enquiry-test-jwt-secret';
process.env.SUPERADMIN_REGISTRATION_KEY = REGISTRATION_KEY;
process.env.ENQUIRY_PREVIEW_ORIGINS = 'https://preview.example.com/';
process.env.ENQUIRY_RATE_LIMIT_MAX = String(RATE_LIMIT);

const SITE = 'https://iqpos.in';
const VALID = {
  name: 'Asha Kumar',
  mobile: '+91 98765 43210',
  email: 'asha@example.com',
  business_name: 'Fresh Juice Corner',
  business_type: 'juice_shop',
  city: 'Chennai',
  num_locations: 1,
  num_terminals: '2',
  interest: 'demo',
  plan: 'starter',
  message: 'Please call after 5 pm.',
  consent: true,
};

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

async function main() {
  const { DB_HOST, DB_PORT, DB_USER, DB_PASSWORD } = process.env;
  const root = await mysql.createConnection({
    host: DB_HOST || 'localhost',
    port: Number(DB_PORT) || 3306,
    user: DB_USER || 'root',
    password: DB_PASSWORD || '',
  });
  await root.query(`CREATE DATABASE \`${TEST_DB}\``);

  let server;
  let db;
  let failed = 0;
  try {
    const express = require('express');
    const cors = require('cors');
    const jwt = require('jsonwebtoken');
    db = require('../config/db');
    const { ensureEnquiriesSchema, ensureSuperAdminSchema } = require('../config/ensureSchema');
    const security = require('../utils/securityConfig');
    const { csvCell, normalizeIndianMobile } = require('../utils/enquiryValidation');

    await ensureSuperAdminSchema();
    await ensureEnquiriesSchema();
    await ensureEnquiriesSchema(); // Must be safe to run on every startup.

    // Same order as index.js: public endpoint, then global CORS and body parser.
    const app = express();
    app.use('/api/public/enquiries', require('../routes/publicEnquiryRoutes'));
    app.use(cors({ origin: true, credentials: true }));
    app.use(express.json({ limit: '50mb' }));
    app.use('/api/superadmin', require('../routes/superAdminRoutes'));
    server = await new Promise((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    const base = `http://127.0.0.1:${server.address().port}`;
    const token = jwt.sign({ id: 1, username: 'tester', role: 'superadmin' }, process.env.JWT_SECRET);
    const send = (url, options = {}) => fetch(base + url, options);
    const post = (body, headers = {}) =>
      send('/api/public/enquiries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: SITE, ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    const admin = (url, options = {}) =>
      send(`/api/superadmin/enquiries${url}`, {
        ...options,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      });
    const patch = (id, body) => admin(`/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
    const countRows = async () => (await db.query('SELECT COUNT(*) AS n FROM enquiries'))[0][0].n;
    const clear = () => db.query('DELETE FROM enquiries');
    const allowOrigin = (res) => res.headers.get('access-control-allow-origin');

    // ── Public endpoint ──
    test('stores a valid enquiry and does not echo personal details', async () => {
      const res = await post(VALID);
      assert.strictEqual(res.status, 201);
      assert.deepStrictEqual(Object.keys(await res.json()).sort(), ['message', 'success']);
      const [[row]] = await db.query('SELECT * FROM enquiries');
      assert.strictEqual(row.mobile, '9876543210');
      assert.strictEqual(row.num_terminals, 2);
      assert.strictEqual(row.status, 'new');
      assert.strictEqual(row.consent, 1);
    });

    test('accepts only the required fields', async () => {
      const { name, mobile, business_name, consent } = VALID;
      assert.strictEqual((await post({ name, mobile, business_name, consent, email: '' })).status, 201);
    });

    test('rejects invalid input field by field', async () => {
      const before = await countRows();
      const cases = {
        name: ['', '   ', 'x'.repeat(101), { $ne: 1 }, ['a']],
        mobile: ['', '12345', '5876543210', '98765432101', '+1 9876543210', {}],
        email: ['nope', 'a@b', 'a b@example.com'],
        business_name: ['', 'x'.repeat(151)],
        business_type: ['bank', 5],
        num_locations: [0, -1, 1.5, 'two', 1001],
        num_terminals: [0, '1e3'],
        interest: ['buy'],
        plan: ['free'],
        message: ['x'.repeat(2001)],
        consent: [false, 'true', undefined],
      };
      for (const [field, values] of Object.entries(cases)) {
        for (const value of values) {
          const res = await post({ ...VALID, [field]: value });
          const label = `${field}=${JSON.stringify(value)}`;
          assert.strictEqual(res.status, 400, label);
          assert.deepStrictEqual(Object.keys((await res.json()).errors), [field], label);
        }
      }
      assert.strictEqual(await countRows(), before);
    });

    test('handles missing, malformed, wrong-type and oversized bodies', async () => {
      assert.strictEqual((await post('')).status, 400);
      assert.strictEqual((await post('{"name":')).status, 400);
      assert.strictEqual((await post('[]')).status, 400);
      assert.strictEqual((await post('null')).status, 400);
      assert.strictEqual((await post(VALID, { 'Content-Type': 'text/plain' })).status, 400);
      const large = await post({ ...VALID, message: 'x'.repeat(20000) });
      assert.strictEqual(large.status, 413);
      assert.strictEqual(allowOrigin(large), SITE);
    });

    test('silently drops honeypot submissions', async () => {
      const before = await countRows();
      assert.strictEqual((await post({ ...VALID, iq_ref_code: 'spam' })).status, 201);
      assert.strictEqual(await countRows(), before);
    });

    test('stores SQL and HTML as plain text', async () => {
      const name = `Robert'); DROP TABLE enquiries;-- <img src=x onerror=alert(1)>`;
      assert.strictEqual((await post({ ...VALID, name })).status, 201);
      const [[row]] = await db.query('SELECT name FROM enquiries ORDER BY id DESC LIMIT 1');
      assert.strictEqual(row.name, name);
    });

    test('allows only the listed origins', async () => {
      const allowed = [SITE, 'https://www.iqpos.in', 'http://localhost:5173', 'https://preview.example.com'];
      for (const origin of allowed) {
        const preflight = await send('/api/public/enquiries', { method: 'OPTIONS', headers: { Origin: origin } });
        assert.strictEqual(preflight.status, 204, origin);
        assert.strictEqual(allowOrigin(preflight), origin);
        assert.strictEqual(allowOrigin(await post({}, { Origin: origin })), origin);
      }
      const blocked = ['https://evil.example', 'http://iqpos.in', 'https://iqpos.in.evil.example',
        'https://xiqpos.in', 'http://localhost.evil.example', 'null'];
      const before = await countRows();
      for (const origin of blocked) {
        const preflight = await send('/api/public/enquiries', { method: 'OPTIONS', headers: { Origin: origin } });
        const res = await post(VALID, { Origin: origin });
        for (const reply of [preflight, res]) {
          assert.strictEqual(reply.status, 403, origin);
          assert.strictEqual(allowOrigin(reply), null, origin);
        }
      }
      assert.strictEqual(await countRows(), before);
    });

    test('does not expose enquiries publicly', async () => {
      assert.strictEqual((await send('/api/public/enquiries')).status, 405);
      assert.strictEqual((await send('/api/public/enquiries/1')).status, 404);
    });

    test('index.js mounts the public endpoint before global CORS and body parsing', async () => {
      const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
      const mount = source.indexOf("app.use('/api/public/enquiries'");
      assert(mount > 0);
      assert(mount < source.indexOf('  cors({'));
      assert(mount < source.indexOf('app.use(express.json('));
    });

    // ── Super Admin endpoints ──
    test('requires a super admin token on every admin route', async () => {
      const sign = (payload, secret = process.env.JWT_SECRET) => jwt.sign(payload, secret);
      const routes = [['GET', ''], ['GET', '/export'], ['GET', '/1'], ['PATCH', '/1']];
      const tokens = [
        [null, 401],
        ['garbage', 401],
        [sign({ id: 1, role: 'superadmin' }, 'wrong-secret'), 401],
        [sign({ id: 1, role: 'superadmin' }, 'super_secret_pos_key_2024'), 401],
        [jwt.sign({ id: 1, role: 'superadmin' }, process.env.JWT_SECRET, { expiresIn: -10 }), 401],
        [sign({ id: 1, role: 'Admin', business_id: '001' }), 403],
      ];
      for (const [method, route] of routes) {
        for (const [value, expected] of tokens) {
          const res = await send(`/api/superadmin/enquiries${route}`, {
            method,
            headers: value ? { Authorization: `Bearer ${value}` } : {},
          });
          assert.strictEqual(res.status, expected, `${method} ${route} ${value}`);
          assert.strictEqual((await res.json()).data, undefined);
        }
      }
    });

    test('lists with pagination, search and status counts', async () => {
      await clear();
      for (let i = 1; i <= 25; i += 1) {
        await db.query(
          `INSERT INTO enquiries (name, mobile, business_name, city, consent, status, created_at)
           VALUES (?, ?, ?, ?, 1, ?, FROM_UNIXTIME(?))`,
          [`Person ${i}`, `98765432${String(i).padStart(2, '0')}`, i === 7 ? '100%_Juice' : `Shop ${i}`,
            i % 2 ? 'Madurai' : 'Chennai', i <= 5 ? 'won' : 'new', 1790000000 + i]
        );
      }
      const get = async (query) => (await admin(query)).json();

      const first = await get('?limit=10');
      assert.strictEqual(first.data.length, 10);
      assert.strictEqual(first.data[0].name, 'Person 25');
      assert.deepStrictEqual(first.pagination, { page: 1, limit: 10, total: 25, total_pages: 3 });
      assert.strictEqual(first.counts.new, 20);
      assert.strictEqual(first.counts.won, 5);
      assert.strictEqual((await get('?limit=10&page=3')).data.length, 5);
      assert.strictEqual((await get('?limit=99999')).pagination.limit, 100);
      assert.strictEqual((await get('?page=-4&limit=abc')).pagination.page, 1);

      assert.strictEqual((await get('?status=won')).pagination.total, 5);
      assert.strictEqual((await get('?search=madurai')).pagination.total, 13);
      assert.strictEqual((await get(`?search=${encodeURIComponent('+91 98765 43207')}`)).pagination.total, 1);
      assert.strictEqual((await get('?search=%25_')).pagination.total, 1, 'wildcards are literal');
      assert.strictEqual((await admin('?status=hacked')).status, 400);
      assert.strictEqual((await admin('?search[]=a&search[]=b')).status, 200);
    });

    test('filters by Indian calendar day', async () => {
      await clear();
      const insert = (name, iso) =>
        db.query(
          'INSERT INTO enquiries (name, mobile, business_name, consent, created_at) VALUES (?, ?, ?, 1, FROM_UNIXTIME(?))',
          [name, '9876543210', 'Shop', Date.parse(iso) / 1000]
        );
      await insert('before', '2026-12-23T23:59:59+05:30');
      await insert('start', '2026-12-24T00:00:00+05:30');
      await insert('end', '2026-12-24T23:59:59+05:30');
      await insert('after', '2026-12-25T00:00:00+05:30');
      const result = await (await admin('?from=2026-12-24&to=2026-12-24')).json();
      assert.deepStrictEqual(result.data.map((row) => row.name), ['end', 'start']);
      assert.strictEqual(result.data[1].created_at, '2026-12-23T18:30:00.000Z');
      assert.strictEqual((await admin('?from=24-12-2026')).status, 400);
      assert.strictEqual((await admin('?to=2026-02-31')).status, 400);
    });

    test('reads and updates one enquiry', async () => {
      await clear();
      await post(VALID);
      const [[{ id }]] = await db.query('SELECT id FROM enquiries');
      assert.strictEqual((await (await admin(`/${id}`)).json()).data.business_name, VALID.business_name);
      assert.strictEqual((await admin('/999999')).status, 404);
      assert.strictEqual((await admin('/1%20OR%201=1')).status, 400);

      const updated = await (await patch(id, { status: 'demo_scheduled', notes: ' Friday 4 pm ' })).json();
      assert.strictEqual(updated.data.status, 'demo_scheduled');
      assert.strictEqual(updated.data.notes, 'Friday 4 pm');
      assert.strictEqual((await (await patch(id, { notes: '' })).json()).data.notes, null);

      assert.strictEqual((await patch(id, { status: 'deleted' })).status, 400);
      assert.strictEqual((await patch(id, { notes: { a: 1 } })).status, 400);
      assert.strictEqual((await patch(id, { notes: 'x'.repeat(5001) })).status, 400);
      assert.strictEqual((await patch(id, { name: 'Changed' })).status, 400);
      assert.strictEqual((await patch(999999, { status: 'won' })).status, 404);
      const [[row]] = await db.query('SELECT name FROM enquiries');
      assert.strictEqual(row.name, VALID.name);
    });

    test('exports CSV that a spreadsheet will not run as formulas', async () => {
      await clear();
      await post({ ...VALID, name: '=HYPERLINK("http://evil.example")', city: '@SUM(1)', message: 'Line 1\nSay "hi", ok' });
      await post({ ...VALID, name: 'தமிழ் கடை', mobile: '9123456789' });
      const res = await admin('/export');
      assert.strictEqual(res.status, 200);
      assert.match(res.headers.get('content-type'), /text\/csv/);
      assert.match(res.headers.get('content-disposition'), /attachment; filename="iqpos-enquiries-\d{4}-\d{2}-\d{2}\.csv"/);
      const bytes = Buffer.from(await res.arrayBuffer());
      assert.deepStrictEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM');
      const csv = bytes.toString('utf8');
      assert(csv.includes(`"'=HYPERLINK(""http://evil.example"")"`));
      assert(csv.includes(`"'@SUM(1)"`));
      assert(csv.includes('"Line 1\nSay ""hi"", ok"'));
      assert(csv.includes('தமிழ் கடை'));

      const filtered = await (await admin('/export?search=9123456789')).text();
      assert(!filtered.includes('HYPERLINK'));
      for (const value of ['+1', '-1', '\t=1', ' =1', '＝1']) assert(csvCell(value).startsWith(`"'`), value);
      assert.strictEqual(csvCell('Juice = life'), '"Juice = life"');
    });

    test('normalises Indian mobile numbers', async () => {
      for (const value of ['9876543210', '09876543210', '919876543210', '+91-98765-43210', '0091 9876543210']) {
        assert.strictEqual(normalizeIndianMobile(value), '9876543210', value);
      }
    });

    // ── Security configuration ──
    test('registration needs the key from the environment', async () => {
      const register = (secret_key, username) =>
        send('/api/superadmin/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secret_key, username, password: 'Password@123' }),
        });
      assert.strictEqual((await register('wrong-key-wrong-key', 'one')).status, 403);
      assert.strictEqual((await register(undefined, 'one')).status, 403);
      assert.strictEqual((await register(REGISTRATION_KEY, 'one')).status, 201);

      try {
        for (const value of ['', '1234567890']) {
          process.env.SUPERADMIN_REGISTRATION_KEY = value;
          assert.strictEqual((await register(value, 'two')).status, 403, 'unset or short key');
        }
      } finally {
        process.env.SUPERADMIN_REGISTRATION_KEY = REGISTRATION_KEY;
      }
    });

    test('startup fails without JWT_SECRET', async () => {
      const original = process.env.JWT_SECRET;
      try {
        process.env.JWT_SECRET = '';
        assert.throws(() => security.validateJwtSecret(), /JWT_SECRET/);
      } finally {
        process.env.JWT_SECRET = original;
      }
      assert.strictEqual(security.validateJwtSecret(), true);
    });

    // Last, because it uses up this process's allowance for one address.
    test('limits each visitor separately behind nginx', async () => {
      const from = (ip) => post({}, { 'X-Forwarded-For': ip });
      for (let i = 0; i < RATE_LIMIT; i += 50) {
        await Promise.all(Array.from({ length: 50 }, () => from('203.0.113.7')));
      }
      const limited = await from('203.0.113.7');
      assert.strictEqual(limited.status, 429);
      assert.strictEqual(allowOrigin(limited), SITE);
      assert(limited.headers.get('retry-after'));
      assert.strictEqual((await limited.json()).success, false);
      assert.strictEqual((await from('198.51.100.9')).status, 400);
    });

    for (const { name, fn } of tests) {
      try {
        await fn();
        console.log(`✅ ${name}`);
      } catch (error) {
        failed += 1;
        console.error(`❌ ${name}\n`, error);
      }
    }
    console.log(`\n${tests.length - failed} of ${tests.length} tests passed.`);
  } finally {
    if (server) server.close();
    await root.query(`DROP DATABASE \`${TEST_DB}\``);
    await root.end();
    if (db) await db.end();
  }
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error('Test run failed:', error.message);
  process.exit(1);
});
