const assert = require('assert');
const db = require('../config/db');
const printerController = require('../controllers/printerController');
const printerGroupController = require('../controllers/printerGroupController');

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

async function runTests() {
  console.log('--- Running Backend Multi-Printer Group Unit Tests ---');

  const groupsTable = [
    {
      id: 1,
      business_id: '100',
      name: 'Hot Kitchen',
      assignment_type: 'Category',
      category_ids: JSON.stringify([10]),
      product_ids: JSON.stringify([]),
      description: 'Mains',
    },
    {
      id: 2,
      business_id: '100',
      name: 'Bar Station',
      assignment_type: 'Product',
      category_ids: JSON.stringify([]),
      product_ids: JSON.stringify([201]),
      description: 'Drinks',
    },
    {
      id: 3,
      business_id: '100',
      name: 'Dessert Pass',
      assignment_type: 'Category',
      category_ids: JSON.stringify([30]),
      product_ids: JSON.stringify([]),
      description: 'Sweets',
    },
    {
      id: 99,
      business_id: 'other_biz',
      name: 'Other Tenant Group',
      assignment_type: 'Category',
      category_ids: JSON.stringify([99]),
      product_ids: JSON.stringify([]),
      description: null,
    },
  ];

  const printersTable = [];
  let nextPrinterId = 10;

  db.execute = async (sql, params = []) => {
    const cleanSql = sql.replace(/\s+/g, ' ').trim();

    if (cleanSql.startsWith('SELECT id, business_id, name, assignment_type')) {
      const biz = params[0];
      return [groupsTable.filter((g) => g.business_id === biz), []];
    }

    if (cleanSql.startsWith('SELECT id FROM printer_groups WHERE business_id = ? AND id IN')) {
      const biz = params[0];
      const requested = params.slice(1).map((x) => parseInt(x, 10));
      const matched = groupsTable.filter((g) => g.business_id === biz && requested.includes(g.id));
      return [matched.map((g) => ({ id: g.id })), []];
    }

    if (cleanSql.startsWith('INSERT INTO printers')) {
      const [
        business_id,
        printer_name,
        connection_type,
        ip_address,
        port,
        paper_size,
        is_enabled,
        is_default,
        order_receipt_enabled,
        kitchen_receipt_enabled,
        print_reports,
        store_logo_path,
        addr_line1,
        addr_line2,
        addr_line3,
        addr_line4,
        phone_number,
        business_name,
        printer_group_id,
        printer_group_ids,
      ] = params;
      const existing = printersTable.find(
        (p) => p.business_id === business_id && p.ip_address === ip_address && p.port === port
      );
      if (existing) {
        Object.assign(existing, {
          printer_name,
          connection_type,
          paper_size,
          is_enabled,
          is_default,
          order_receipt_enabled,
          kitchen_receipt_enabled,
          print_reports,
          store_logo_path,
          addr_line1,
          addr_line2,
          addr_line3,
          addr_line4,
          phone_number,
          business_name,
          printer_group_id,
          printer_group_ids,
        });
        return [{ insertId: existing.id, affectedRows: 1 }, []];
      }
      const id = nextPrinterId++;
      printersTable.push({
        id,
        business_id,
        printer_name,
        connection_type,
        ip_address,
        port,
        paper_size,
        is_enabled,
        is_default,
        order_receipt_enabled,
        kitchen_receipt_enabled,
        print_reports,
        store_logo_path,
        addr_line1,
        addr_line2,
        addr_line3,
        addr_line4,
        phone_number,
        business_name,
        printer_group_id,
        printer_group_ids,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      return [{ insertId: id, affectedRows: 1 }, []];
    }

    if (cleanSql.startsWith('SELECT * FROM printers WHERE id = ? AND business_id = ?')) {
      const [id, biz] = params;
      return [printersTable.filter((p) => p.id === parseInt(id, 10) && p.business_id === biz), []];
    }

    if (cleanSql.startsWith('SELECT id FROM printers WHERE business_id = ? AND ip_address = ?')) {
      const [biz, ip, port, excludeId] = params;
      return [
        printersTable.filter(
          (p) =>
            p.business_id === biz &&
            p.ip_address === ip &&
            p.port === port &&
            (excludeId === undefined || p.id !== parseInt(excludeId, 10))
        ),
        [],
      ];
    }

    if (cleanSql.startsWith('SELECT p.*')) {
      const hasIdFilter = cleanSql.includes('WHERE p.id = ?');
      const rows = printersTable
        .filter((p) =>
          hasIdFilter
            ? p.id === parseInt(params[0], 10) && p.business_id === params[1]
            : p.business_id === params[0]
        )
        .map((p) => {
          const pg = groupsTable.find((g) => g.id === p.printer_group_id);
          return {
            ...p,
            printer_group_name: pg ? pg.name : null,
            assignment_type: pg ? pg.assignment_type : null,
            category_ids: pg ? pg.category_ids : null,
            product_ids: pg ? pg.product_ids : null,
          };
        });
      return [rows, []];
    }

    if (cleanSql.startsWith('UPDATE printers SET')) {
      if (cleanSql.includes('is_default = 0')) return [{ affectedRows: 1 }, []];
      if (cleanSql.includes('printer_group_id = ?, printer_group_ids = ? WHERE id = ?')) {
        const [pgId, pgIds, pid, biz] = params;
        const p = printersTable.find((x) => x.id === parseInt(pid, 10) && x.business_id === biz);
        if (p) {
          p.printer_group_id = pgId;
          p.printer_group_ids = pgIds;
        }
        return [{ affectedRows: p ? 1 : 0 }, []];
      }
      const id = parseInt(params[params.length - 2], 10);
      const biz = params[params.length - 1];
      const p = printersTable.find((x) => x.id === id && x.business_id === biz);
      if (p) {
        p.printer_name = params[0];
        p.connection_type = params[1];
        p.ip_address = params[2];
        p.port = params[3];
        p.paper_size = params[4];
        p.is_enabled = params[5];
        p.is_default = params[6];
        p.order_receipt_enabled = params[7];
        p.kitchen_receipt_enabled = params[8];
        p.print_reports = params[9];
        p.printer_group_id = params[17];
        p.printer_group_ids = params[18];
      }
      return [{ affectedRows: p ? 1 : 0 }, []];
    }

    if (cleanSql.startsWith('SELECT id, printer_group_id, printer_group_ids FROM printers WHERE business_id = ?')) {
      const biz = params[0];
      return [
        printersTable
          .filter((p) => p.business_id === biz)
          .map((p) => ({
            id: p.id,
            printer_group_id: p.printer_group_id,
            printer_group_ids: p.printer_group_ids,
          })),
        [],
      ];
    }

    if (cleanSql.startsWith('DELETE FROM printer_groups')) {
      const [gid, biz] = params;
      const idx = groupsTable.findIndex((g) => g.id === parseInt(gid, 10) && g.business_id === biz);
      if (idx >= 0) {
        groupsTable.splice(idx, 1);
        return [{ affectedRows: 1 }, []];
      }
      return [{ affectedRows: 0 }, []];
    }

    return [[], []];
  };

  // 1. Create printer with 3 printer_group_ids
  const addRes = createMockRes();
  await printerController.addPrinter(
    {
      query: { business_id: '100' },
      body: {
        business_id: '100',
        printer_name: 'Multi-Group Pass',
        connection_type: 'lan',
        ip_address: '192.168.1.201',
        port: 9100,
        printer_group_ids: [1, 2, 3],
      },
    },
    addRes
  );
  assert.strictEqual(addRes.statusCode, 201);
  assert.deepStrictEqual(addRes.body.printer.printer_group_ids, [1, 2, 3]);
  assert.strictEqual(addRes.body.printer.printer_groups.length, 3);
  assert.strictEqual(addRes.body.printer.printer_group_id, 1);
  assert.strictEqual(addRes.body.printer.printer_group_name, 'Hot Kitchen');
  console.log('✅ addPrinter stores & formats multiple printer_group_ids cleanly');

  const printerId = addRes.body.printer.id;

  // 2. Reject cross-tenant group inside multi-group selection
  const badRes = createMockRes();
  await printerController.updatePrinter(
    {
      params: { id: String(printerId) },
      query: { business_id: '100' },
      body: {
        business_id: '100',
        printer_name: 'Multi-Group Pass',
        ip_address: '192.168.1.201',
        port: 9100,
        printer_group_ids: [1, 99],
      },
    },
    badRes
  );
  assert.strictEqual(badRes.statusCode, 400);
  assert.ok(badRes.body.message.includes('do not belong to your business'));
  console.log('✅ updatePrinter blocks cross-tenant group IDs in multi-group selection');

  // 3. Preserves printer_group_ids on status toggle when group fields are omitted
  const toggleRes = createMockRes();
  await printerController.updatePrinter(
    {
      params: { id: String(printerId) },
      query: { business_id: '100' },
      body: {
        business_id: '100',
        printer_name: 'Multi-Group Pass',
        ip_address: '192.168.1.201',
        port: 9100,
        is_enabled: 0,
      },
    },
    toggleRes
  );
  assert.strictEqual(toggleRes.statusCode, 200);
  assert.deepStrictEqual(toggleRes.body.printer.printer_group_ids, [1, 2, 3]);
  console.log('✅ updatePrinter preserves existing multi-group IDs when omitted');

  // 4. Backward compatibility: creating a printer with only single printer_group_id
  const singleRes = createMockRes();
  await printerController.addPrinter(
    {
      query: { business_id: '100' },
      body: {
        business_id: '100',
        printer_name: 'Legacy Single Group',
        connection_type: 'lan',
        ip_address: '192.168.1.202',
        port: 9100,
        printer_group_id: 2,
      },
    },
    singleRes
  );
  assert.strictEqual(singleRes.statusCode, 201);
  assert.deepStrictEqual(singleRes.body.printer.printer_group_ids, [2]);
  assert.strictEqual(singleRes.body.printer.printer_group_id, 2);
  assert.strictEqual(singleRes.body.printer.printer_group_name, 'Bar Station');
  console.log('✅ Single printer_group_id fallback works without changes');

  // 5. Deleting a group removes it from multi-group printers while keeping remaining groups
  const delGroupRes = createMockRes();
  await printerGroupController.deletePrinterGroup(
    { params: { id: '2' }, query: { business_id: '100' } },
    delGroupRes
  );
  assert.strictEqual(delGroupRes.statusCode, 200);

  const listRes = createMockRes();
  await printerController.getPrinters({ query: { business_id: '100' } }, listRes);
  const updatedMulti = listRes.body.printers.find((p) => p.id === printerId);
  assert.deepStrictEqual(updatedMulti.printer_group_ids, [1, 3]);
  const updatedLegacy = listRes.body.printers.find((p) => p.printer_name === 'Legacy Single Group');
  assert.deepStrictEqual(updatedLegacy.printer_group_ids, []);
  assert.strictEqual(updatedLegacy.printer_group_id, null);
  console.log('✅ deletePrinterGroup prunes deleted group from both multi-group and single-group printers');

  console.log('🎉 ALL BACKEND MULTI-PRINTER GROUP TESTS PASSED!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
