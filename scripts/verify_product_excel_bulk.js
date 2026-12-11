/**
 * End-to-end verification script for Bulk Product Upload using Excel:
 *   1. Template download (exact 13 columns incl. Sequence & empty Label Printer, exact requested row count, defaults, invalid counts rejected)
 *   2. Strict backend validation on .xlsx AND .xls uploads:
 *      - Track Stock (enabled/disabled), Status (active/inactive), Availability (instock/oos)
 *      - Stock Quantity when enabled vs disabled
 *      - Optional Sequence column: numbers only, empty allowed -> null, text/negative/decimal -> validation error
 *      - Indexed SKU lookup in `products` table: existing/duplicate SKU fails with error as usual
 *      - Case/whitespace category matching, empty -> General, missing -> "Category not found for product: [Product Name]"
 *      - Image URL / empty image / invalid image validation
 *      - Untouched blank template rows ignored cleanly
 *   3. Preview step inserts zero rows in DB
 *   4. Batch Confirm Import inserts 250+ valid products in chunks while leaving invalid rows out
 *   5. Repeated import prevents accidental duplicates cleanly (Skipped Records when no SKU, Error when SKU exists)
 *   6. Failed records Excel export contains all 13 columns + Error Message column
 *   7. Existing addProduct & bulkAddProducts continue working cleanly
 *
 * Uses isolated business_id = '995' and cleans up all test DB rows afterwards.
 */
require('dotenv').config();
const assert = require('assert');
const XLSX = require('xlsx');
const db = require('../config/db');
const {
  TEMPLATE_COLUMNS,
  ERROR_EXPORT_COLUMNS,
  parseExcelBufferToRawRows,
} = require('../services/productExcelService');
const {
  addProduct,
  bulkAddProducts,
  updateProduct,
  downloadExcelTemplate,
  validateExcelUpload,
  importExcelProducts,
  exportFailedExcelRows,
} = require('../controllers/productController');

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
}

async function main() {
  const BIZ = '995';
  let seededCatIds = [];

  async function cleanup() {
    await db.execute('DELETE FROM product_sync_tracking WHERE business_id = ?', [BIZ]).catch(() => {});
    await db.execute('DELETE FROM stock_movements WHERE business_id = ?', [BIZ]).catch(() => {});
    await db.execute('DELETE FROM products WHERE business_id = ?', [BIZ]).catch(() => {});
    await db.execute('DELETE FROM categories WHERE business_id = ?', [BIZ]).catch(() => {});
    await db.execute('DELETE FROM businesses WHERE business_id = ?', [BIZ]).catch(() => {});
  }

  await cleanup();

  try {
    // Seed isolated business + categories ('Snacks', 'Beverages')
    await db.execute(
      `INSERT INTO businesses (business_id, company_name, owner_name, email, phone, status)
       VALUES (?, 'Excel Test Cafe', 'Tester', 'excel@test.local', '9999999999', 'Active')`,
      [BIZ]
    );
    const { getDefaultLocationForBusiness } = require('../utils/locationValidator');
    const defLoc = await getDefaultLocationForBusiness(BIZ, db);
    const [c1] = await db.execute(
      "INSERT INTO categories (business_id, name) VALUES (?, 'ExcelSnacks995')",
      [BIZ]
    );
    const [c2] = await db.execute(
      "INSERT INTO categories (business_id, name) VALUES (?, 'ExcelBeverages995')",
      [BIZ]
    );
    const snacksId = c1.insertId;
    const beveragesId = c2.insertId;
    await db.execute(
      "INSERT INTO category_locations (business_id, category_id, location_id, status, display_order) VALUES (?, ?, ?, 'Active', 0), (?, ?, ?, 'Active', 0)",
      [BIZ, snacksId, defLoc.id, BIZ, beveragesId, defLoc.id]
    );
    seededCatIds = [snacksId, beveragesId];

    // 1. Download template validation (reject non-numeric / 0, accept 100 rows)
    for (const bad of ['abc', '0', '-5', '12.5', '']) {
      const rBad = mockRes();
      await downloadExcelTemplate({ query: { rows: bad } }, rBad);
      assert.strictEqual(rBad.statusCode, 400, `Expected 400 for rows=${bad}`);
    }

    const rTpl = mockRes();
    await downloadExcelTemplate({ query: { rows: '100' } }, rTpl);
    assert.strictEqual(rTpl.statusCode, 200);
    assert(Buffer.isBuffer(rTpl.body), 'Template response should be Buffer');

    const wbTpl = XLSX.read(rTpl.body, { type: 'buffer' });
    const wsTpl = wbTpl.Sheets[wbTpl.SheetNames[0]];
    const aoaTpl = XLSX.utils.sheet_to_json(wsTpl, { header: 1, defval: '' });
    assert.strictEqual(aoaTpl.length, 101, '1 header + 100 default rows');
    assert.deepStrictEqual(aoaTpl[0], TEMPLATE_COLUMNS);
    assert.strictEqual(aoaTpl[1][6], 'disabled');
    assert.strictEqual(aoaTpl[1][8], 'active');
    assert.strictEqual(aoaTpl[1][9], 'instock');
    assert.strictEqual(aoaTpl[1][12], ''); // Label Printer starts empty
    assert.strictEqual(aoaTpl[100][6], 'disabled');
    assert.strictEqual(aoaTpl[100][12], '');
    assert.strictEqual(aoaTpl[100][0], '');

    // 2. Build a mixed valid + invalid Excel (.xlsx) workbook with untouched rows preserved
    const mixedAoa = [
      TEMPLATE_COLUMNS,
      // Valid: mixed-case padded category " excelsnacks995 ", tracked stock enabled = 25, oos uppercase, Sequence=10, Label Printer="enable"
      ['Veg Puff', 35.5, ' excelsnacks995 ', 'Crispy puff', 'SKU-VP-1', 'House', ' Enabled ', 25, ' ACTIVE ', ' OOS ', 'https://example.com/puff.jpg', 10, 'enable'],
      // Valid: empty category -> General, disabled stock + empty qty -> 0, no image, empty Sequence -> null, empty Label Printer -> 0
      ['Plain Bun', 15, '   ', '', '', '', 'disabled', '', 'active', 'instock', '', '', ''],
      // Valid: beverages match, uploads path preserved, Sequence=0, Label Printer=" ENABLE "
      ['Cold Coffee', 90, 'excelbeverages995', 'Chilled', 'SKU-CC-1', 'Cafe', 'disabled', '', 'inactive', 'instock', '/uploads/product-sample.png', 0, ' ENABLE '],
      // Invalid: missing category -> Category not found for product: Ghost Cake
      ['Ghost Cake', 200, 'BakeryNotHere', '', 'SKU-GC-1', '', 'disabled', '', 'active', 'instock', '', 5, ''],
      // Invalid: Track Stock not allowed ('true') + invalid Label Printer ('yes')
      ['Bad Enum Item', 50, 'ExcelSnacks995', '', 'SKU-BE-1', '', 'true', '', 'active', 'instock', '', '', 'yes'],
      // Invalid: Enabled Track Stock missing qty + invalid Status/Availability + invalid price + text Sequence
      ['Broken Item', -10, 'ExcelSnacks995', '', 'SKU-BR-1', '', 'enabled', '', 'enabled', 'outofstock', 'not a url', 'first', ''],
      // Untouched blank template rows (should be ignored cleanly)
      ['', '', '', '', '', '', 'disabled', '', 'active', 'instock', '', '', ''],
      ['', '', '', '', '', '', 'disabled', '', 'active', 'instock', '', '', ''],
    ];

    const wbMixed = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbMixed, XLSX.utils.aoa_to_sheet(mixedAoa), 'Products');
    const xlsxBuffer = XLSX.write(wbMixed, { type: 'buffer', bookType: 'xlsx' });
    const xlsBuffer = XLSX.write(wbMixed, { type: 'buffer', bookType: 'biff8' }); // legacy .xls

    // Verify parsing BOTH .xlsx and .xls
    assert.strictEqual(parseExcelBufferToRawRows(xlsxBuffer, 'test.xlsx').length, 6);
    assert.strictEqual(parseExcelBufferToRawRows(xlsBuffer, 'legacy.xls').length, 6);

    // 3. Preview endpoint must validate strictly and NOT insert any DB rows
    const rVal = mockRes();
    await validateExcelUpload(
      { businessId: BIZ, file: { originalname: 'legacy.xls', buffer: xlsBuffer } },
      rVal
    );
    assert.strictEqual(rVal.statusCode, 200);
    assert.strictEqual(rVal.body.total_records, 6);
    assert.strictEqual(rVal.body.valid_records, 3);
    assert.strictEqual(rVal.body.invalid_records, 3);
    assert.deepStrictEqual(rVal.body.category_errors, [
      'Category not found for product: Ghost Cake',
    ]);

    const [beforeImportCount] = await db.execute(
      'SELECT COUNT(*) AS cnt FROM products WHERE business_id = ?',
      [BIZ]
    );
    assert.strictEqual(beforeImportCount[0].cnt, 0, 'Preview must not insert into DB');

    // Verify no 'General' category was auto-created
    const [catsAfterVal] = await db.execute(
      'SELECT COUNT(*) AS cnt FROM categories WHERE business_id = ?',
      [BIZ]
    );
    assert.strictEqual(catsAfterVal[0].cnt, 2, 'Must not auto-create categories');

    // 4. Confirm Import -> inserts ONLY 3 valid records, leaves 3 failed records out
    const rImp = mockRes();
    await importExcelProducts(
      { businessId: BIZ, user: { id: 1 }, file: { originalname: 'test.xlsx', buffer: xlsxBuffer } },
      rImp
    );
    assert.strictEqual(rImp.statusCode, 200);
    assert.strictEqual(rImp.body.total_records, 6);
    assert.strictEqual(rImp.body.imported_count, 3);
    assert.strictEqual(rImp.body.failed_count, 3);
    assert.strictEqual(rImp.body.skipped_count, 0);

    const [insertedProds] = await db.execute(
      `SELECT p.name, p.category_id, pl.track_stock, pl.label_printer_enabled, pl.stock, pl.status, pl.stock_status, p.image_url, pl.serving_sequence
         FROM products p
         LEFT JOIN product_locations pl ON pl.product_id = p.id AND pl.location_id = ?
        WHERE p.business_id = ?
        ORDER BY p.id ASC`,
      [defLoc.id, BIZ]
    );
    assert.strictEqual(insertedProds.length, 3);
    assert.strictEqual(insertedProds[0].name, 'Veg Puff');
    assert.strictEqual(insertedProds[0].category_id, snacksId);
    assert.strictEqual(insertedProds[0].track_stock, 1);
    assert.strictEqual(insertedProds[0].label_printer_enabled, 1);
    assert.strictEqual(insertedProds[0].stock, 25);
    assert.strictEqual(insertedProds[0].stock_status, 'OutOfStock');
    assert.strictEqual(insertedProds[0].image_url, 'https://example.com/puff.jpg');
    assert.strictEqual(insertedProds[0].serving_sequence, 10);

    assert.strictEqual(insertedProds[1].name, 'Plain Bun');
    assert.strictEqual(insertedProds[1].category_id, null); // General fallback without auto-creating category row
    assert.strictEqual(insertedProds[1].track_stock, 0);
    assert.strictEqual(insertedProds[1].label_printer_enabled, 0);
    assert.strictEqual(insertedProds[1].stock, 0);
    assert.strictEqual(insertedProds[1].image_url, null);
    assert.strictEqual(insertedProds[1].serving_sequence, null);

    assert.strictEqual(insertedProds[2].name, 'Cold Coffee');
    assert.strictEqual(insertedProds[2].category_id, beveragesId);
    assert.strictEqual(insertedProds[2].label_printer_enabled, 1);
    assert.strictEqual(insertedProds[2].status, 'Inactive');
    assert.strictEqual(insertedProds[2].image_url, '/uploads/product-sample.png');
    assert.strictEqual(insertedProds[2].serving_sequence, 0);

    // Verify initial stock movement recorded for tracked Veg Puff
    const [smRows] = await db.execute(
      'SELECT new_stock FROM stock_movements WHERE business_id = ?',
      [BIZ]
    );
    assert.strictEqual(smRows.length, 1);
    assert.strictEqual(smRows[0].new_stock, 25);

    // Verify Broken Item captured text Sequence error too, and Bad Enum Item captured invalid Label Printer error
    const brokenRow = rVal.body.rows.find((r) => r.product_name === 'Broken Item');
    assert(brokenRow && String(brokenRow.error_message).includes('Sequence "first" must contain numbers only.'));
    const badEnumRow = rVal.body.rows.find((r) => r.product_name === 'Bad Enum Item');
    assert(badEnumRow && String(badEnumRow.error_message).includes('Invalid Label Printer value "yes"'));

    // 5. Re-importing the SAME file:
    //    - Veg Puff & Cold Coffee already have existing SKUs -> fail with SKU error (3 original invalid + 2 existing SKU = 5 failed)
    //    - Plain Bun has empty SKU -> skipped as duplicate (name + General category)
    const rImpRepeat = mockRes();
    await importExcelProducts(
      { businessId: BIZ, user: { id: 1 }, file: { originalname: 'test.xlsx', buffer: xlsxBuffer } },
      rImpRepeat
    );
    assert.strictEqual(rImpRepeat.statusCode, 200);
    assert.strictEqual(rImpRepeat.body.imported_count, 0);
    assert.strictEqual(rImpRepeat.body.failed_count, 5);
    assert.strictEqual(rImpRepeat.body.skipped_count, 1);
    const repeatVegErr = rImpRepeat.body.failed_rows.find((r) => r.product_name === 'Veg Puff');
    assert(repeatVegErr && String(repeatVegErr.error_message).includes('SKU "SKU-VP-1" is already used by "Veg Puff"'));

    // 6. Export failed rows Excel -> verify Error Message column & content (index 14)
    const rErrExport = mockRes();
    await exportFailedExcelRows(
      { body: { failed_rows: rImp.body.failed_rows } },
      rErrExport
    );
    assert.strictEqual(rErrExport.statusCode, 200);
    assert(Buffer.isBuffer(rErrExport.body));
    const wbErr = XLSX.read(rErrExport.body, { type: 'buffer' });
    const aoaErr = XLSX.utils.sheet_to_json(wbErr.Sheets[wbErr.SheetNames[0]], { header: 1, defval: '' });
    assert.deepStrictEqual(aoaErr[0], ERROR_EXPORT_COLUMNS);
    assert.strictEqual(aoaErr.length, 4); // header + 3 failed
    assert(String(aoaErr[1][14]).includes('Category not found for product: Ghost Cake'));
    assert(String(aoaErr[2][14]).includes('Bad Enum Item'));
    assert(String(aoaErr[3][14]).includes('Broken Item'));

    // 7. Large batch test (250 valid rows > BATCH_INSERT_SIZE=100) + indexed duplicate SKU detection
    const batchAoa = [TEMPLATE_COLUMNS];
    for (let k = 1; k <= 250; k += 1) {
      batchAoa.push([
        `Batch Item ${k}`,
        20 + (k % 10),
        k % 2 === 0 ? 'excelsnacks995' : 'ExcelBeverages995',
        '',
        `BATCH-995-${k}`,
        '',
        'disabled',
        '',
        'active',
        'instock',
        '',
        k,
        k % 10 === 0 ? 'enable' : '',
      ]);
    }
    // Add a 251st row colliding with an existing DB SKU (`SKU-VP-1`), a 252nd colliding in-sheet (`BATCH-995-1`), and a 253rd with bad decimal Sequence
    batchAoa.push(['Clash DB SKU', 30, 'ExcelSnacks995', '', 'SKU-VP-1', '', 'disabled', '', 'active', 'instock', '', 251, '']);
    batchAoa.push(['Clash Sheet SKU', 30, 'ExcelSnacks995', '', 'BATCH-995-1', '', 'disabled', '', 'active', 'instock', '', 252, '']);
    batchAoa.push(['Decimal Seq', 30, 'ExcelSnacks995', '', 'BATCH-DEC-SEQ', '', 'disabled', '', 'active', 'instock', '', '12.5', '']);

    const wbBatch = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbBatch, XLSX.utils.aoa_to_sheet(batchAoa), 'Products');
    const batchBuf = XLSX.write(wbBatch, { type: 'buffer', bookType: 'xlsx' });

    const rBatch = mockRes();
    await importExcelProducts(
      { businessId: BIZ, user: { id: 1 }, file: { originalname: 'batch250.xlsx', buffer: batchBuf } },
      rBatch
    );
    assert.strictEqual(rBatch.statusCode, 200);
    assert.strictEqual(rBatch.body.imported_count, 250);
    assert.strictEqual(rBatch.body.failed_count, 3);
    assert(rBatch.body.failed_rows.some((r) => String(r.error_message).includes('SKU "SKU-VP-1" is already used by "Veg Puff"')));
    assert(rBatch.body.failed_rows.some((r) => String(r.error_message).includes('SKU "BATCH-995-1" is duplicated at row')));
    assert(rBatch.body.failed_rows.some((r) => String(r.error_message).includes('Sequence "12.5" must contain numbers only.')));

    // 8. Existing addProduct, updateProduct & bulkAddProducts label_printer_enabled regression check
    const rSingle = mockRes();
    await addProduct(
      {
        businessId: BIZ,
        headers: {},
        query: {},
        body: { name: 'Single Item', price: 45, category_id: snacksId },
      },
      rSingle
    );
    assert.strictEqual(rSingle.statusCode, 201);
    assert.strictEqual(rSingle.body.product.label_printer_enabled, false);

    const rUpdateSingle = mockRes();
    await updateProduct(
      {
        params: { id: rSingle.body.product.id },
        businessId: BIZ,
        headers: {},
        query: {},
        body: { name: 'Single Item', price: 45, category_id: snacksId, label_printer_enabled: 1 },
      },
      rUpdateSingle
    );
    assert.strictEqual(rUpdateSingle.statusCode, 200);
    assert.strictEqual(rUpdateSingle.body.product.label_printer_enabled, true);

    const rBulkLegacy = mockRes();
    await bulkAddProducts(
      {
        businessId: BIZ,
        headers: {},
        query: {},
        body: {
          products: [
            { name: 'Legacy Bulk Item', price: 55, category_id: beveragesId, label_printer_enabled: 1 },
            { name: 'Combo Label Item', price: 99, product_type: 'combo', combo_item_ids: [rSingle.body.product.id], label_printer_enabled: 1 },
          ],
        },
      },
      rBulkLegacy
    );
    assert.strictEqual(rBulkLegacy.statusCode, 201);
    assert.strictEqual(rBulkLegacy.body.products[0].label_printer_enabled, true);
    assert.strictEqual(rBulkLegacy.body.products[1].label_printer_enabled, true);

    // 9. Live Express router HTTP round-trip check (multer + requireBusinessId + largeJsonParser)
    const express = require('express');
    const http = require('http');
    const { requireBusinessId } = require('../middleware/requireBusinessId');
    const productRoutes = require('../routes/productRoutes');

    const app = express();
    app.use(express.json());
    app.use('/api/products', requireBusinessId, productRoutes);

    const httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const tplRes = await fetch(`${baseUrl}/api/products/excel/template?rows=5`, {
        headers: { 'X-Business-Id': BIZ },
      });
      assert.strictEqual(tplRes.status, 200);
      assert(tplRes.headers.get('content-disposition').includes('product_upload_template_5_rows.xlsx'));
      const tplBuf = Buffer.from(await tplRes.arrayBuffer());
      const tplRows = XLSX.utils.sheet_to_json(
        XLSX.read(tplBuf, { type: 'buffer' }).Sheets.Products,
        { header: 1, defval: '' }
      );
      assert.strictEqual(tplRows.length, 6);

      const httpWb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(
        httpWb,
        XLSX.utils.aoa_to_sheet([
          TEMPLATE_COLUMNS,
          ['HTTP Latte', 75, 'ExcelBeverages995', 'Hot', 'HTTP-LAT-1', 'House', 'enabled', 12, 'active', 'instock', '', 7, 'enable'],
          ['HTTP Bad Cat', 99, 'NoSuchCat', '', 'HTTP-BAD-1', '', 'disabled', '', 'active', 'instock', '', 'abc', ''],
        ]),
        'Products'
      );
      const httpXlsx = XLSX.write(httpWb, { type: 'buffer', bookType: 'xlsx' });

      const fdVal = new FormData();
      fdVal.append('file', new Blob([httpXlsx]), 'http_test.xlsx');
      const valRes = await fetch(`${baseUrl}/api/products/excel/validate`, {
        method: 'POST',
        headers: { 'X-Business-Id': BIZ },
        body: fdVal,
      });
      const valJson = await valRes.json();
      assert.strictEqual(valRes.status, 200);
      assert.strictEqual(valJson.valid_records, 1);
      assert.strictEqual(valJson.invalid_records, 1);

      const fdImp = new FormData();
      fdImp.append('file', new Blob([httpXlsx]), 'http_test.xlsx');
      const impRes = await fetch(`${baseUrl}/api/products/excel/import`, {
        method: 'POST',
        headers: { 'X-Business-Id': BIZ },
        body: fdImp,
      });
      const impJson = await impRes.json();
      assert.strictEqual(impRes.status, 200);
      assert.strictEqual(impJson.imported_count, 1);
      assert.strictEqual(impJson.failed_count, 1);

      const errRes = await fetch(`${baseUrl}/api/products/excel/errors-export`, {
        method: 'POST',
        headers: { 'X-Business-Id': BIZ, 'Content-Type': 'application/json' },
        body: JSON.stringify({ failed_rows: impJson.failed_rows }),
      });
      assert.strictEqual(errRes.status, 200);
      const errBuf = Buffer.from(await errRes.arrayBuffer());
      const errRows = XLSX.utils.sheet_to_json(
        XLSX.read(errBuf, { type: 'buffer' }).Sheets['Failed Products'],
        { header: 1, defval: '' }
      );
      assert.strictEqual(errRows.length, 2);
      assert(String(errRows[1][14]).includes('Category not found for product: HTTP Bad Cat'));
      assert(String(errRows[1][14]).includes('Sequence "abc" must contain numbers only.'));
    } finally {
      await new Promise((resolve) => httpServer.close(resolve));
    }

    console.log('✅ All Excel bulk product upload & existing product regression checks passed!');
  } finally {
    await cleanup();
    await db.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
