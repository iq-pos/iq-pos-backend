const path = require('path');
const XLSX = require('xlsx');
const db = require('../config/db');
const {
  formatProductServingSchedule,
} = require('../utils/servingScheduleHelper');
const { formatProductTaxFields } = require('../utils/taxHelper');
const {
  markEntitiesUpdatedForAllTerminals,
} = require('../utils/productSyncTracker');
const { emitToBusiness } = require('../socket');
const {
  PRODUCT_OVERRIDE_COLS,
  buildDefaultOverrideJoinSql,
  buildEffectiveProductSelectSql,
  getDefaultLocationForBusiness,
  getAuthorizedLocationsForUser,
  parseLocationIds,
  upsertEntityLocationOverrides,
} = require('../utils/locationValidator');

const TEMPLATE_COLUMNS = [
  'Product Name',
  'Price',
  'Category',
  'Subtitle',
  'SKU',
  'Brand',
  'Track Stock',
  'Stock Quantity',
  'Status',
  'Availability',
  'Image',
  'Sequence',
  'Label Printer',
  'Locations',
];

const ERROR_EXPORT_COLUMNS = [...TEMPLATE_COLUMNS, 'Error Message'];

const ALLOWED_TRACK_STOCK = new Set(['enabled', 'disabled']);
const ALLOWED_STATUS = new Set(['active', 'inactive']);
const ALLOWED_AVAILABILITY = new Set(['instock', 'oos']);

const MAX_TEMPLATE_ROWS = 50000;
const BATCH_INSERT_SIZE = 100;

const HEADER_KEY_ALIASES = {
  'product name': 'product_name',
  name: 'product_name',
  price: 'price',
  category: 'category',
  subtitle: 'subtitle',
  sku: 'sku',
  brand: 'brand',
  'track stock': 'track_stock',
  'stock quantity': 'stock_quantity',
  stock: 'stock_quantity',
  status: 'status',
  availability: 'availability',
  image: 'image',
  'image url': 'image',
  sequence: 'sequence',
  'serving sequence': 'sequence',
  'label printer': 'label_printer',
  'label printer enabled': 'label_printer',
  'enable label': 'label_printer',
  label: 'label_printer',
  locations: 'locations',
  location: 'locations',
  'location codes': 'locations',
  branches: 'locations',
};

const TEXT_FIELDS = new Set([
  'product_name',
  'category',
  'subtitle',
  'sku',
  'brand',
  'track_stock',
  'status',
  'availability',
  'image',
  'label_printer',
  'locations',
]);

function normalizeHeaderName(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeImageUrl(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (trimmed === '') return null;
  const match = trimmed.match(/\/uploads\/[^?#\s]+/);
  if (match) {
    return match[0];
  }
  return trimmed;
}

function isValidProductImageValue(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return true;
  if (trimmed.length > 255) return false;
  if (/\s/.test(trimmed)) return false;

  if (/^\/?uploads\/[^\s?#]+$/i.test(trimmed)) {
    return true;
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeSkuValue(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed === '' ? null : trimmed;
}

function isStrictNumericString(raw) {
  const str = String(raw ?? '').trim();
  return /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(str);
}

function isStrictNonNegativeIntString(raw) {
  const str = String(raw ?? '').trim();
  return /^\d+$/.test(str);
}

/**
 * Generates an Excel (.xlsx) template buffer with exact columns and [rowCount]
 * pre-populated default rows.
 */
function generateTemplateWorkbookBuffer(rowCount) {
  const parsedCount = Number(rowCount);
  if (
    !Number.isInteger(parsedCount) ||
    parsedCount < 1 ||
    parsedCount > MAX_TEMPLATE_ROWS
  ) {
    const err = new Error(
      `Row count must be a whole number between 1 and ${MAX_TEMPLATE_ROWS}.`
    );
    err.statusCode = 400;
    throw err;
  }

  const aoa = [TEMPLATE_COLUMNS];
  for (let i = 0; i < parsedCount; i += 1) {
    aoa.push(['', '', '', '', '', '', 'disabled', '', 'active', 'instock', '', '', '', '']);
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [
    { wch: 26 }, // Product Name
    { wch: 12 }, // Price
    { wch: 20 }, // Category
    { wch: 24 }, // Subtitle
    { wch: 18 }, // SKU
    { wch: 18 }, // Brand
    { wch: 14 }, // Track Stock
    { wch: 16 }, // Stock Quantity
    { wch: 12 }, // Status
    { wch: 14 }, // Availability
    { wch: 36 }, // Image
    { wch: 12 }, // Sequence
    { wch: 16 }, // Label Printer
    { wch: 24 }, // Locations
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Products');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/**
 * Generates an Excel (.xlsx) workbook containing failed records with an
 * additional `Error Message` column.
 */
function generateFailedRowsWorkbookBuffer(failedRows = []) {
  const aoa = [ERROR_EXPORT_COLUMNS];
  for (const row of Array.isArray(failedRows) ? failedRows : []) {
    aoa.push([
      row.product_name ?? '',
      row.price ?? '',
      row.category ?? '',
      row.subtitle ?? '',
      row.sku ?? '',
      row.brand ?? '',
      row.track_stock ?? '',
      row.stock_quantity ?? '',
      row.status ?? '',
      row.availability ?? '',
      row.image ?? '',
      row.sequence ?? '',
      row.label_printer ?? '',
      row.locations ?? '',
      row.error_message ?? row.error ?? '',
    ]);
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [
    { wch: 26 },
    { wch: 12 },
    { wch: 20 },
    { wch: 22 },
    { wch: 18 },
    { wch: 18 },
    { wch: 14 },
    { wch: 16 },
    { wch: 12 },
    { wch: 14 },
    { wch: 32 },
    { wch: 12 },
    { wch: 16 },
    { wch: 24 },
    { wch: 48 },
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Failed Products');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function readCellTextValue(cell, fieldKey) {
  if (!cell || cell.v === undefined || cell.v === null) return '';
  if (!TEXT_FIELDS.has(fieldKey)) {
    return typeof cell.v === 'number' ? cell.v : String(cell.v).trim();
  }
  // Preserve leading-zero numeric SKUs when Excel formatted them explicitly.
  if (
    fieldKey === 'sku' &&
    typeof cell.v === 'number' &&
    cell.w &&
    /^0\d+$/.test(String(cell.w).trim())
  ) {
    return String(cell.w).trim();
  }
  return String(cell.v);
}

function isBlankUntouchedTemplateRow(rec) {
  const userTextEmpty =
    String(rec.product_name ?? '').trim() === '' &&
    String(rec.price ?? '').trim() === '' &&
    String(rec.category ?? '').trim() === '' &&
    String(rec.subtitle ?? '').trim() === '' &&
    String(rec.sku ?? '').trim() === '' &&
    String(rec.brand ?? '').trim() === '' &&
    String(rec.stock_quantity ?? '').trim() === '' &&
    String(rec.image ?? '').trim() === '' &&
    String(rec.sequence ?? '').trim() === '' &&
    String(rec.label_printer ?? '').trim() === '';

  if (!userTextEmpty) return false;

  const t = String(rec.track_stock ?? '').trim().toLowerCase();
  const s = String(rec.status ?? '').trim().toLowerCase();
  const a = String(rec.availability ?? '').trim().toLowerCase();

  return (
    (t === '' || t === 'disabled') &&
    (s === '' || s === 'active') &&
    (a === '' || a === 'instock')
  );
}

/**
 * Parses an uploaded .xlsx or .xls Buffer into structured row objects.
 */
function parseExcelBufferToRawRows(buffer, originalFilename = '') {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Please upload a non-empty .xlsx or .xls file.');
    err.statusCode = 400;
    throw err;
  }

  if (originalFilename) {
    const ext = path.extname(String(originalFilename)).toLowerCase();
    if (ext !== '.xlsx' && ext !== '.xls') {
      const err = new Error('Only .xlsx and .xls Excel files are supported.');
      err.statusCode = 400;
      throw err;
    }
  }

  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  } catch (readErr) {
    const err = new Error('Could not read the uploaded Excel file. Ensure it is a valid .xlsx or .xls workbook.');
    err.statusCode = 400;
    throw err;
  }

  const firstSheetName = wb.SheetNames && wb.SheetNames[0];
  if (!firstSheetName || !wb.Sheets[firstSheetName]) {
    const err = new Error('The uploaded Excel file contains no worksheets.');
    err.statusCode = 400;
    throw err;
  }

  const ws = wb.Sheets[firstSheetName];
  const ref = ws['!ref'];
  if (!ref) {
    const err = new Error('The uploaded Excel worksheet is empty.');
    err.statusCode = 400;
    throw err;
  }

  const range = XLSX.utils.decode_range(ref);
  let headerRowIdx = -1;
  const colIndexToField = new Map();

  for (let r = range.s.r; r <= range.e.r; r += 1) {
    const rowCols = [];
    let hasAnyValue = false;
    for (let c = range.s.c; c <= range.e.c; c += 1) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = ws[addr];
      const val = cell && cell.v !== undefined && cell.v !== null ? String(cell.v).trim() : '';
      if (val !== '') hasAnyValue = true;
      rowCols.push({ c, val });
    }
    if (!hasAnyValue) continue;

    headerRowIdx = r;
    for (const col of rowCols) {
      const mapped = HEADER_KEY_ALIASES[normalizeHeaderName(col.val)];
      if (mapped && !Array.from(colIndexToField.values()).includes(mapped)) {
        colIndexToField.set(col.c, mapped);
      }
    }
    break;
  }

  if (headerRowIdx < 0) {
    const err = new Error('The uploaded Excel worksheet is empty.');
    err.statusCode = 400;
    throw err;
  }

  const mappedFields = new Set(colIndexToField.values());
  if (!mappedFields.has('product_name') || !mappedFields.has('price')) {
    const err = new Error(
      'Invalid Excel headers. Please use the Example Template columns: Product Name, Price, Category, Subtitle, SKU, Brand, Track Stock, Stock Quantity, Status, Availability, Image, Sequence, Label Printer.'
    );
    err.statusCode = 400;
    throw err;
  }

  const rawRows = [];
  for (let r = headerRowIdx + 1; r <= range.e.r; r += 1) {
    const rec = {
      row_number: r + 1,
      product_name: '',
      price: '',
      category: '',
      subtitle: '',
      sku: '',
      brand: '',
      track_stock: '',
      stock_quantity: '',
      status: '',
      availability: '',
      image: '',
      sequence: '',
      label_printer: '',
      locations: '',
    };

    for (const [colIdx, fieldKey] of colIndexToField.entries()) {
      const addr = XLSX.utils.encode_cell({ r, c: colIdx });
      rec[fieldKey] = readCellTextValue(ws[addr], fieldKey);
    }

    if (isBlankUntouchedTemplateRow(rec)) {
      continue;
    }

    rawRows.push(rec);
  }

  if (rawRows.length === 0) {
    const err = new Error(
      'No product records found in the uploaded Excel file. Fill in product rows and try again.'
    );
    err.statusCode = 400;
    throw err;
  }

  return rawRows;
}

/**
 * Formats an error reason to consistently include the product name (or row number).
 */
function formatProductError(productName, rowNumber, reason) {
  const cleanName = String(productName || '').trim();
  const cleanReason = String(reason || '').trim();
  if (!cleanName) {
    return `Row ${rowNumber}: ${cleanReason}`;
  }
  if (cleanReason.toLowerCase().includes(cleanName.toLowerCase())) {
    return cleanReason;
  }
  return `${cleanName} (Row ${rowNumber}): ${cleanReason}`;
}

/**
 * Validates parsed rows against strict enums, stock rules, category existence,
 * image rules, and duplicate checks scoped strictly to [businessId].
 */
async function validateExcelRowsForBusiness({
  businessId,
  rawRows,
  defaultLocationIds = null,
  allowedLocationIds = null,
}) {
  const cleanBizId = String(businessId || '').trim();
  if (!cleanBizId) {
    const err = new Error('business_id is required.');
    err.statusCode = 400;
    throw err;
  }

  // Resolve business locations & fallback default locationIds
  const allBizLocs = await getAuthorizedLocationsForUser(cleanBizId, null, db, { includeInactive: false });
  const allowedSet = Array.isArray(allowedLocationIds) && allowedLocationIds.length > 0
    ? new Set(allowedLocationIds.map((n) => Number(n)))
    : null;
  const selectableLocs = allowedSet
    ? allBizLocs.filter((l) => allowedSet.has(Number(l.id)))
    : allBizLocs;

  const locByToken = new Map();
  for (const loc of selectableLocs) {
    locByToken.set(String(loc.id), loc);
    if (loc.location_code) locByToken.set(String(loc.location_code).trim().toLowerCase(), loc);
    if (loc.name) locByToken.set(String(loc.name).trim().toLowerCase(), loc);
  }

  let fallbackLocIds = parseLocationIds(defaultLocationIds).filter((lid) =>
    selectableLocs.some((l) => Number(l.id) === lid)
  );
  if (fallbackLocIds.length === 0) {
    const defLoc = await getDefaultLocationForBusiness(cleanBizId, db);
    if (defLoc && (!allowedSet || allowedSet.has(Number(defLoc.id)))) {
      fallbackLocIds = [Number(defLoc.id)];
    } else if (selectableLocs.length > 0) {
      fallbackLocIds = [Number(selectableLocs[0].id)];
    }
  }
  const fallbackLocNames = fallbackLocIds
    .map((id) => selectableLocs.find((l) => Number(l.id) === id)?.name || String(id))
    .join(', ');

  // Load business categories scoped to business (and accessible locations)
  const [catRows] = await db.execute(
    'SELECT * FROM categories WHERE business_id = ? ORDER BY id ASC',
    [cleanBizId]
  );

  const categoryByNormalizedName = new Map();
  for (const c of catRows) {
    const label = String(c.title ?? c.name ?? '').trim();
    const key = label.toLowerCase();
    if (key && !categoryByNormalizedName.has(key)) {
      categoryByNormalizedName.set(key, {
        id: Number(c.id),
        name: label,
      });
    }
  }
  const generalCategory = categoryByNormalizedName.get('general') || null;

  // Check existing SKUs strictly within this business (multi-tenant safe)
  const candidateSkus = [];
  const seenCandidateSkus = new Set();
  for (const raw of rawRows) {
    const skuVal = normalizeSkuValue(raw?.sku);
    if (skuVal && skuVal.length <= 50) {
      const skuKey = skuVal.toLowerCase();
      if (!seenCandidateSkus.has(skuKey)) {
        seenCandidateSkus.add(skuKey);
        candidateSkus.push(skuVal);
      }
    }
  }

  const existingSkuMap = new Map();
  const SKU_LOOKUP_CHUNK = 500;
  for (let i = 0; i < candidateSkus.length; i += SKU_LOOKUP_CHUNK) {
    const skuChunk = candidateSkus.slice(i, i + SKU_LOOKUP_CHUNK);
    const placeholders = skuChunk.map(() => '?').join(', ');
    const [skuRows] = await db.execute(
      `SELECT id, business_id, name, sku
         FROM products
        WHERE business_id = ? AND sku IN (${placeholders})`,
      [cleanBizId, ...skuChunk]
    );
    for (const row of skuRows) {
      const skuNorm = normalizeSkuValue(row.sku);
      if (!skuNorm) continue;
      const key = skuNorm.toLowerCase();
      existingSkuMap.set(key, {
        id: Number(row.id),
        business_id: row.business_id != null ? String(row.business_id).trim() : '',
        name: String(row.name || '').trim(),
        sku: skuNorm,
      });
    }
  }

  // Preload existing (name, category_id) for repeat-upload duplicate skipping
  const [existingRows] = await db.execute(
    'SELECT id, name, category_id FROM products WHERE business_id = ?',
    [cleanBizId]
  );

  const existingNameCatMap = new Map();
  for (const prod of existingRows) {
    const prodNameNorm = String(prod.name || '').trim().toLowerCase();
    if (prodNameNorm) {
      const catKey = prod.category_id != null ? Number(prod.category_id) : 0;
      const compositeKey = `${prodNameNorm}|${catKey}`;
      if (!existingNameCatMap.has(compositeKey)) {
        existingNameCatMap.set(compositeKey, {
          id: Number(prod.id),
          name: String(prod.name || '').trim(),
        });
      }
    }
  }

  const batchSkuSet = new Map();
  const batchNameCatSet = new Map();

  const evaluatedRows = [];
  const categoryErrors = [];
  let validCount = 0;
  let invalidCount = 0;
  let skippedCount = 0;

  for (let i = 0; i < rawRows.length; i += 1) {
    const raw = rawRows[i] || {};
    const rowNumber = Number(raw.row_number) || i + 2;

    const rawName = raw.product_name !== undefined && raw.product_name !== null ? String(raw.product_name) : '';
    const trimmedName = rawName.trim();

    const rawPriceStr = raw.price !== undefined && raw.price !== null ? String(raw.price).trim() : '';
    const rawCatStr = raw.category !== undefined && raw.category !== null ? String(raw.category).trim() : '';
    const rawSubtitleStr = raw.subtitle !== undefined && raw.subtitle !== null ? String(raw.subtitle).trim() : '';
    const rawSkuStr = raw.sku !== undefined && raw.sku !== null ? String(raw.sku).trim() : '';
    const rawBrandStr = raw.brand !== undefined && raw.brand !== null ? String(raw.brand).trim() : '';

    const rawTrackInput = raw.track_stock !== undefined && raw.track_stock !== null ? String(raw.track_stock) : '';
    const normTrackStock = rawTrackInput.trim().toLowerCase() || 'disabled';

    const rawStockInput = raw.stock_quantity !== undefined && raw.stock_quantity !== null ? String(raw.stock_quantity).trim() : '';

    const rawStatusInput = raw.status !== undefined && raw.status !== null ? String(raw.status) : '';
    const normStatus = rawStatusInput.trim().toLowerCase() || 'active';

    const rawAvailInput = raw.availability !== undefined && raw.availability !== null ? String(raw.availability) : '';
    const normAvail = rawAvailInput.trim().toLowerCase() || 'instock';

    const rawImageStr = raw.image !== undefined && raw.image !== null ? String(raw.image).trim() : '';
    const rawSequenceStr = raw.sequence !== undefined && raw.sequence !== null ? String(raw.sequence).trim() : '';
    const rawLabelInput = raw.label_printer !== undefined && raw.label_printer !== null ? String(raw.label_printer).trim() : '';
    const normLabel = rawLabelInput.toLowerCase();
    const rawLocationsStr = raw.locations !== undefined && raw.locations !== null ? String(raw.locations).trim() : '';

    const rowErrors = [];
    let resolvedRowLocIds = [...fallbackLocIds];
    let resolvedRowLocationsLabel = fallbackLocNames;

    if (rawLocationsStr !== '') {
      if (rawLocationsStr.toLowerCase() === 'all') {
        resolvedRowLocIds = selectableLocs.map((l) => Number(l.id));
        resolvedRowLocationsLabel = selectableLocs.map((l) => l.name).join(', ');
      } else {
        const tokens = rawLocationsStr.split(/[,;|]+/).map((t) => t.trim()).filter(Boolean);
        const matchedLocIds = [];
        const unknownTokens = [];
        for (const t of tokens) {
          const hit = locByToken.get(t.toLowerCase());
          if (hit) {
            const lid = Number(hit.id);
            if (!matchedLocIds.includes(lid)) matchedLocIds.push(lid);
          } else {
            unknownTokens.push(t);
          }
        }
        if (unknownTokens.length > 0) {
          rowErrors.push(
            formatProductError(
              trimmedName,
              rowNumber,
              `Unknown or unauthorized location(s): "${unknownTokens.join(', ')}".`
            )
          );
        } else if (matchedLocIds.length > 0) {
          resolvedRowLocIds = matchedLocIds;
          resolvedRowLocationsLabel = matchedLocIds
            .map((id) => selectableLocs.find((l) => Number(l.id) === id)?.name || String(id))
            .join(', ');
        }
      }
    }
    if (resolvedRowLocIds.length === 0) {
      rowErrors.push(formatProductError(trimmedName, rowNumber, 'No valid location selected for product.'));
    }
    let categoryNotFoundError = null;

    // 1. Product Name
    if (!trimmedName) {
      rowErrors.push(formatProductError('', rowNumber, 'Product Name is required.'));
    } else if (trimmedName.length > 150) {
      rowErrors.push(
        formatProductError(trimmedName, rowNumber, 'Product Name cannot exceed 150 characters.')
      );
    }

    // 2. Price
    let parsedPrice = null;
    if (rawPriceStr === '') {
      rowErrors.push(formatProductError(trimmedName, rowNumber, 'Price is required.'));
    } else if (!isStrictNumericString(rawPriceStr)) {
      rowErrors.push(
        formatProductError(trimmedName, rowNumber, `Price "${rawPriceStr}" must be a valid non-negative number.`)
      );
    } else {
      const n = Number(rawPriceStr);
      if (!Number.isFinite(n) || n < 0) {
        rowErrors.push(
          formatProductError(trimmedName, rowNumber, 'Price cannot be negative.')
        );
      } else {
        parsedPrice = Number(n.toFixed(2));
      }
    }

    // 3. Category matching (trim + lowercase, empty -> General, missing -> error)
    let resolvedCategoryId = null;
    let resolvedCategoryDisplay = 'General';
    if (rawCatStr === '') {
      if (generalCategory) {
        resolvedCategoryId = generalCategory.id;
        resolvedCategoryDisplay = generalCategory.name || 'General';
      } else {
        resolvedCategoryId = null;
        resolvedCategoryDisplay = 'General';
      }
    } else {
      const catKey = rawCatStr.toLowerCase();
      const matched = categoryByNormalizedName.get(catKey);
      if (matched) {
        resolvedCategoryId = matched.id;
        resolvedCategoryDisplay = matched.name;
      } else {
        const displayProduct = trimmedName || `Row ${rowNumber}`;
        categoryNotFoundError = `Category not found for product: ${displayProduct}`;
        rowErrors.push(categoryNotFoundError);
        resolvedCategoryDisplay = rawCatStr;
      }
    }

    // 4. Optional string lengths
    if (rawSubtitleStr.length > 150) {
      rowErrors.push(
        formatProductError(trimmedName, rowNumber, 'Subtitle cannot exceed 150 characters.')
      );
    }
    if (rawSkuStr.length > 50) {
      rowErrors.push(
        formatProductError(trimmedName, rowNumber, 'SKU cannot exceed 50 characters.')
      );
    }
    if (rawBrandStr.length > 100) {
      rowErrors.push(
        formatProductError(trimmedName, rowNumber, 'Brand cannot exceed 100 characters.')
      );
    }

    // 5. Strict Track Stock enum validation (enabled | disabled)
    const trackStockValid = ALLOWED_TRACK_STOCK.has(normTrackStock);
    if (!trackStockValid) {
      rowErrors.push(
        formatProductError(
          trimmedName,
          rowNumber,
          `Invalid Track Stock value "${rawTrackInput.trim()}". Allowed values: enabled, disabled.`
        )
      );
    }

    // 6. Stock Quantity rules
    let resolvedStock = 0;
    if (trackStockValid) {
      if (normTrackStock === 'disabled') {
        // When Track Stock is disabled, empty Stock Quantity must be treated as 0 and stock tracking is not applied.
        if (rawStockInput !== '' && !isStrictNonNegativeIntString(rawStockInput)) {
          rowErrors.push(
            formatProductError(
              trimmedName,
              rowNumber,
              `Invalid Stock Quantity "${rawStockInput}". Stock Quantity must be a non-negative whole number.`
            )
          );
        } else {
          resolvedStock = 0;
        }
      } else {
        // When Track Stock is enabled, Stock Quantity is required and must be a non-negative whole number.
        if (rawStockInput === '') {
          rowErrors.push(
            formatProductError(
              trimmedName,
              rowNumber,
              'Stock Quantity is required when Track Stock is enabled.'
            )
          );
        } else if (!isStrictNonNegativeIntString(rawStockInput)) {
          rowErrors.push(
            formatProductError(
              trimmedName,
              rowNumber,
              `Invalid Stock Quantity "${rawStockInput}". Must be a valid non-negative number.`
            )
          );
        } else {
          resolvedStock = parseInt(rawStockInput, 10);
        }
      }
    }

    // 7. Strict Status validation (active | inactive)
    if (!ALLOWED_STATUS.has(normStatus)) {
      rowErrors.push(
        formatProductError(
          trimmedName,
          rowNumber,
          `Invalid Status value "${rawStatusInput.trim()}". Allowed values: active, inactive.`
        )
      );
    }

    // 8. Strict Availability validation (instock | oos)
    if (!ALLOWED_AVAILABILITY.has(normAvail)) {
      rowErrors.push(
        formatProductError(
          trimmedName,
          rowNumber,
          `Invalid Availability value "${rawAvailInput.trim()}". Allowed values: instock, oos.`
        )
      );
    }

    // 9. Image URL handling
    let normalizedImageUrl = null;
    if (rawImageStr !== '') {
      if (!isValidProductImageValue(rawImageStr)) {
        rowErrors.push(
          formatProductError(
            trimmedName,
            rowNumber,
            'Image must be a valid http(s) URL or /uploads/ path (max 255 characters).'
          )
        );
      } else {
        normalizedImageUrl = normalizeImageUrl(rawImageStr);
      }
    }

    // 10. Optional Sequence validation (empty allowed -> null; numbers only)
    let parsedSequence = null;
    if (rawSequenceStr !== '') {
      if (!isStrictNonNegativeIntString(rawSequenceStr)) {
        rowErrors.push(
          formatProductError(
            trimmedName,
            rowNumber,
            `Sequence "${rawSequenceStr}" must contain numbers only.`
          )
        );
      } else {
        const seqNum = parseInt(rawSequenceStr, 10);
        if (!Number.isSafeInteger(seqNum) || seqNum > 2147483647) {
          rowErrors.push(
            formatProductError(
              trimmedName,
              rowNumber,
              `Sequence "${rawSequenceStr}" is out of range.`
            )
          );
        } else {
          parsedSequence = seqNum;
        }
      }
    }

    // 10b. Optional Label Printer (empty -> 0 disabled; "enable" -> 1 enabled)
    let resolvedLabelPrinter = 0;
    if (normLabel === '') {
      resolvedLabelPrinter = 0;
    } else if (normLabel === 'enable') {
      resolvedLabelPrinter = 1;
    } else {
      rowErrors.push(
        formatProductError(
          trimmedName,
          rowNumber,
          `Invalid Label Printer value "${rawLabelInput}". Leave empty for disabled or type "enable".`
        )
      );
    }

    // 11. Indexed SKU uniqueness check -> treat existing/duplicate SKU as an error as usual
    const normalizedSku = normalizeSkuValue(rawSkuStr);
    if (normalizedSku && rawSkuStr.length <= 50) {
      const skuKey = normalizedSku.toLowerCase();
      if (existingSkuMap.has(skuKey)) {
        const existingMatch = existingSkuMap.get(skuKey);
        const skuReason =
          existingMatch.business_id === cleanBizId && existingMatch.name
            ? `SKU "${normalizedSku}" is already used by "${existingMatch.name}". Each product needs its own SKU — it is the value the barcode carries.`
            : `SKU "${normalizedSku}" already exists. Each product needs its own SKU — it is the value the barcode carries.`;
        rowErrors.push(formatProductError(trimmedName, rowNumber, skuReason));
      } else if (batchSkuSet.has(skuKey)) {
        rowErrors.push(
          formatProductError(
            trimmedName,
            rowNumber,
            `SKU "${normalizedSku}" is duplicated at row ${batchSkuSet.get(skuKey)}. Each product needs its own SKU — it is the value the barcode carries.`
          )
        );
      }
    }

    // 12. Duplicate (name, category) detection for repeat imports (only when core validations pass)
    let skipReason = null;
    if (rowErrors.length === 0) {
      if (trimmedName) {
        const nameCatKey = `${trimmedName.toLowerCase()}|${resolvedCategoryId ?? 0}`;
        if (existingNameCatMap.has(nameCatKey)) {
          skipReason = formatProductError(
            trimmedName,
            rowNumber,
            `Skipped duplicate product (already exists in category "${resolvedCategoryDisplay}").`
          );
        } else if (batchNameCatSet.has(nameCatKey)) {
          skipReason = formatProductError(
            trimmedName,
            rowNumber,
            `Skipped duplicate product (already appears at row ${batchNameCatSet.get(nameCatKey)}).`
          );
        }
      }

      if (!skipReason) {
        if (normalizedSku) {
          batchSkuSet.set(normalizedSku.toLowerCase(), rowNumber);
        }
        if (trimmedName) {
          const nameCatKey = `${trimmedName.toLowerCase()}|${resolvedCategoryId ?? 0}`;
          batchNameCatSet.set(nameCatKey, rowNumber);
        }
      }
    }

    let validationStatus = 'valid';
    let combinedError = '';

    if (rowErrors.length > 0) {
      validationStatus = 'invalid';
      combinedError = rowErrors.join(' | ');
      invalidCount += 1;
      if (categoryNotFoundError) {
        categoryErrors.push(categoryNotFoundError);
      }
    } else if (skipReason) {
      validationStatus = 'skipped';
      combinedError = skipReason;
      skippedCount += 1;
    } else {
      validCount += 1;
    }

    const trackBool = normTrackStock === 'enabled';
    const dbStatus = normStatus === 'inactive' ? 'Inactive' : 'Active';
    const explicitStockStatus = normAvail === 'oos' ? 'OutOfStock' : 'InStock';
    const dbStockStatus = trackBool
      ? (resolvedStock > 0 ? explicitStockStatus : 'OutOfStock')
      : explicitStockStatus;

    evaluatedRows.push({
      row_number: rowNumber,
      product_name: trimmedName || rawName.trim(),
      price: parsedPrice !== null ? parsedPrice : rawPriceStr,
      category: rawCatStr === '' ? resolvedCategoryDisplay : rawCatStr,
      category_id: resolvedCategoryId,
      category_name: resolvedCategoryDisplay,
      subtitle: rawSubtitleStr,
      sku: rawSkuStr,
      brand: rawBrandStr,
      track_stock: rawTrackInput.trim() === '' ? 'disabled' : normTrackStock,
      stock_quantity:
        normTrackStock === 'disabled' && rawStockInput === ''
          ? 0
          : (rawStockInput === '' ? '' : rawStockInput),
      status: rawStatusInput.trim() === '' ? 'active' : normStatus,
      availability: rawAvailInput.trim() === '' ? 'instock' : normAvail,
      image: rawImageStr,
      sequence: parsedSequence !== null ? parsedSequence : rawSequenceStr,
      label_printer: normLabel === 'enable' ? 'enable' : rawLabelInput,
      label_printer_enabled: resolvedLabelPrinter === 1,
      locations: rawLocationsStr !== '' ? rawLocationsStr : resolvedRowLocationsLabel,
      location_ids: resolvedRowLocIds,
      validation_status: validationStatus,
      error_message: combinedError,
      category_not_found: Boolean(categoryNotFoundError),
      db_payload:
        validationStatus === 'valid'
          ? {
              business_id: cleanBizId,
              location_id: resolvedRowLocIds[0] || null,
              location_ids: resolvedRowLocIds,
              name: trimmedName,
              subtitle: rawSubtitleStr || null,
              category_id: resolvedCategoryId,
              sku: normalizeSkuValue(rawSkuStr),
              barcode: null,
              brand: rawBrandStr || null,
              price: parsedPrice,
              stock: trackBool ? resolvedStock : 0,
              track_stock: trackBool ? 1 : 0,
              label_printer_enabled: resolvedLabelPrinter,
              status: dbStatus,
              stock_status: dbStockStatus,
              image_url: normalizedImageUrl,
              serving_sequence: parsedSequence,
              product_type: 'normal',
              product_tax_enabled: 0,
              product_tax_type: null,
              product_tax_id: null,
              product_tax_group_id: null,
              product_tax_name: null,
              product_tax_percentage: null,
            }
          : null,
    });
  }

  return {
    total_records: evaluatedRows.length,
    valid_records: validCount,
    invalid_records: invalidCount,
    skipped_records: skippedCount,
    category_errors: categoryErrors,
    rows: evaluatedRows,
  };
}

function toPublicPreviewRow(r) {
  return {
    row_number: r.row_number,
    product_name: r.product_name,
    price: r.price,
    category: r.category,
    category_id: r.category_id,
    category_name: r.category_name,
    subtitle: r.subtitle,
    sku: r.sku,
    brand: r.brand,
    track_stock: r.track_stock,
    stock_quantity: r.stock_quantity,
    status: r.status,
    availability: r.availability,
    image: r.image,
    sequence: r.sequence,
    label_printer: r.label_printer ?? '',
    label_printer_enabled: Boolean(r.label_printer_enabled),
    locations: r.locations ?? '',
    location_ids: Array.isArray(r.location_ids) ? r.location_ids : [],
    validation_status: r.validation_status,
    error_message: r.error_message,
    category_not_found: r.category_not_found,
  };
}

/**
 * Inserts validated Excel products into MySQL in efficient batches, logs initial
 * stock_movements, records terminal delta sync, and emits business events.
 */
async function importValidatedExcelRows({
  businessId,
  rawRows,
  userId = null,
  originTerminalId = null,
  defaultLocationIds = null,
  allowedLocationIds = null,
}) {
  const validation = await validateExcelRowsForBusiness({
    businessId,
    rawRows,
    defaultLocationIds,
    allowedLocationIds,
  });
  const validRows = validation.rows.filter((r) => r.validation_status === 'valid' && r.db_payload);
  const failedRows = validation.rows.filter((r) => r.validation_status === 'invalid');
  const skippedRows = validation.rows.filter((r) => r.validation_status === 'skipped');

  const insertedIds = [];
  const runtimeStockMovements = [];
  const runtimeCreatedEntries = [];

  for (let i = 0; i < validRows.length; i += BATCH_INSERT_SIZE) {
    const chunk = validRows.slice(i, i + BATCH_INSERT_SIZE);
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      const placeholders = chunk
        .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .join(', ');
      const values = [];
      for (const item of chunk) {
        const p = item.db_payload;
        values.push(
          p.business_id,
          p.name,
          p.subtitle,
          p.category_id,
          p.sku,
          p.barcode,
          p.brand,
          p.image_url,
          p.product_type
        );
      }

      const [insertRes] = await conn.execute(
        `INSERT INTO products
          (business_id, name, subtitle, category_id, sku, barcode, brand, image_url, product_type)
         VALUES ${placeholders}`,
        values
      );

      const firstId = Number(insertRes.insertId);
      const count = Number(insertRes.affectedRows) || chunk.length;
      const [fetchedChunk] = await conn.execute(
        `SELECT id, name
           FROM products
          WHERE business_id = ? AND id >= ?
          ORDER BY id ASC
          LIMIT ${count}`,
        [businessId, firstId]
      );

      for (let idx = 0; idx < chunk.length; idx += 1) {
        const insertedRow = fetchedChunk[idx];
        const pid = insertedRow ? Number(insertedRow.id) : firstId + idx;
        const payload = chunk[idx].db_payload;
        const ovVals = {
          price: payload.price,
          stock: payload.stock,
          track_stock: payload.track_stock,
          label_printer_enabled: payload.label_printer_enabled,
          stock_status: payload.stock_status,
          status: payload.status,
          serving_sequence: payload.serving_sequence,
          product_tax_enabled: payload.product_tax_enabled ?? 0,
          product_tax_type: payload.product_tax_type ?? null,
          product_tax_id: payload.product_tax_id ?? null,
          product_tax_group_id: payload.product_tax_group_id ?? null,
          product_tax_name: payload.product_tax_name ?? null,
          product_tax_percentage: payload.product_tax_percentage ?? null,
        };
        await upsertEntityLocationOverrides(
          conn,
          'product_locations',
          'product_id',
          businessId,
          pid,
          payload.location_ids.map((lid) => ({ location_id: lid, values: ovVals })),
          PRODUCT_OVERRIDE_COLS
        );
        insertedIds.push(pid);
        runtimeCreatedEntries.push({ id: pid, locationIds: payload.location_ids });
        if (payload.track_stock === 1 && payload.stock > 0) {
          for (const lid of payload.location_ids) {
            runtimeStockMovements.push({
              businessId,
              locationId: lid,
              productId: pid,
              userId: userId || null,
              stock: payload.stock,
            });
          }
        }
      }

      await conn.commit();
    } catch (batchErr) {
      try {
        await conn.rollback();
      } catch (_) {}

      // Fallback row-by-row inside this chunk so a concurrent conflict skips or fails only the offending row.
      for (const item of chunk) {
        const p = item.db_payload;
        try {
          const [singleRes] = await conn.execute(
            `INSERT INTO products
              (business_id, name, subtitle, category_id, sku, barcode, brand, image_url, product_type)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              p.business_id,
              p.name,
              p.subtitle,
              p.category_id,
              p.sku,
              p.barcode,
              p.brand,
              p.image_url,
              p.product_type,
            ]
          );
          const pid = Number(singleRes.insertId);
          const ovVals = {
            price: p.price,
            track_stock: p.track_stock,
            label_printer_enabled: p.label_printer_enabled,
            stock_status: p.stock_status,
            status: p.status,
            serving_sequence: p.serving_sequence,
            product_tax_enabled: p.product_tax_enabled ?? 0,
            product_tax_type: p.product_tax_type ?? null,
            product_tax_id: p.product_tax_id ?? null,
            product_tax_group_id: p.product_tax_group_id ?? null,
            product_tax_name: p.product_tax_name ?? null,
            product_tax_percentage: p.product_tax_percentage ?? null,
          };
          await upsertEntityLocationOverrides(
            conn,
            'product_locations',
            'product_id',
            businessId,
            pid,
            p.location_ids.map((lid) => ({ location_id: lid, values: ovVals })),
            PRODUCT_OVERRIDE_COLS
          );
          if (p.track_stock === 1) {
            for (const lid of p.location_ids) {
              await conn.execute(
                `INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock)
                 VALUES (?, ?, ?, NULL, ?)
                 ON DUPLICATE KEY UPDATE stock = VALUES(stock), updated_at = NOW()`,
                [businessId, lid, pid, Math.max(0, parseInt(p.stock, 10) || 0)]
              );
            }
          }
          insertedIds.push(pid);
          runtimeCreatedEntries.push({ id: pid, locationIds: p.location_ids });
          if (p.track_stock === 1 && p.stock > 0) {
            for (const lid of p.location_ids) {
              runtimeStockMovements.push({
                businessId,
                locationId: lid,
                productId: pid,
                userId: userId || null,
                stock: p.stock,
              });
            }
          }
        } catch (rowErr) {
          if (rowErr && rowErr.code === 'ER_DUP_ENTRY') {
            if (p.sku) {
              failedRows.push({
                ...item,
                validation_status: 'invalid',
                error_message: formatProductError(
                  item.product_name,
                  item.row_number,
                  `SKU "${p.sku}" already exists. Each product needs its own SKU — it is the value the barcode carries.`
                ),
              });
            } else {
              skippedRows.push({
                ...item,
                validation_status: 'skipped',
                error_message: formatProductError(
                  item.product_name,
                  item.row_number,
                  'Skipped duplicate entry.'
                ),
              });
            }
          } else {
            failedRows.push({
              ...item,
              validation_status: 'invalid',
              error_message: formatProductError(
                item.product_name,
                item.row_number,
                rowErr?.message || 'Database rejected product record.'
              ),
            });
          }
        }
      }
    } finally {
      conn.release();
    }
  }

  // Batch insert stock_movements ledger for tracked products with initial stock > 0
  for (let i = 0; i < runtimeStockMovements.length; i += BATCH_INSERT_SIZE) {
    const smChunk = runtimeStockMovements.slice(i, i + BATCH_INSERT_SIZE);
    try {
      const smPlaceholders = smChunk
        .map(() => "(?, ?, ?, ?, 'Initial', ?, 0, ?, 'Product created via Excel import')")
        .join(', ');
      const smValues = [];
      for (const sm of smChunk) {
        smValues.push(sm.businessId, sm.locationId || null, sm.productId, sm.userId, sm.stock, sm.stock);
      }
      await db.execute(
        `INSERT INTO stock_movements
          (business_id, location_id, product_id, user_id, change_type, quantity_changed, previous_stock, new_stock, notes)
         VALUES ${smPlaceholders}`,
        smValues
      );
    } catch (smErr) {
      console.error('[ProductExcelImport] stock_movements log error:', smErr.message);
    }
  }

  // Record pending terminal synchronization in one batched call
  if (runtimeCreatedEntries.length > 0) {
    try {
      const runtimeCreatedIds = runtimeCreatedEntries.map((e) => e.id);
      const runtimeLocationMap = new Map();
      const affectedImportLocSet = new Set();
      for (const entry of runtimeCreatedEntries) {
        const cleanIds = Array.isArray(entry.locationIds)
          ? [...new Set(entry.locationIds.map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n > 0))]
          : [];
        runtimeLocationMap.set(Number(entry.id), cleanIds);
        for (const lid of cleanIds) affectedImportLocSet.add(lid);
      }
      const affectedImportLocationIds = [...affectedImportLocSet];

      const syncEntities = runtimeCreatedEntries.map((e) => ({
        entityType: 'product',
        entityId: e.id,
        changeType: 'created',
        locationIds: e.locationIds,
      }));
      const syncTrack = await markEntitiesUpdatedForAllTerminals(
        syncEntities,
        businessId,
        { excludeTerminalId: originTerminalId }
      );
      const effectiveBizId = syncTrack.businessId || businessId;

      if (runtimeCreatedIds.length <= 25) {
        const placeholders = runtimeCreatedIds.map(() => '?').join(', ');
        const ovJoin = buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', {});
        const [newProds] = await db.execute(
          `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
             FROM products p
             ${ovJoin.joinSql}
             LEFT JOIN categories c ON p.category_id = c.id
            WHERE p.id IN (${placeholders})`,
          [...ovJoin.params, ...runtimeCreatedIds]
        );
        for (const row of newProds) {
          const rowLocIds = runtimeLocationMap.get(Number(row.id)) || [];
          if (rowLocIds.length === 0) {
            console.warn(`[ProductExcelImport] Skipping product.created emit for product ${row.id}: no valid location_ids.`);
            continue;
          }
          emitToBusiness(effectiveBizId, 'product.created', {
            ...row,
            ...formatProductServingSchedule(row),
            business_id: effectiveBizId,
            location_id: rowLocIds[0],
            location_ids: rowLocIds,
            price: parseFloat(row.price) || 0,
            track_stock: Boolean(row.track_stock),
            label_printer_enabled: Boolean(row.label_printer_enabled),
            ...formatProductTaxFields(row),
            ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
          });
        }
      } else if (affectedImportLocationIds.length > 0) {
        emitToBusiness(effectiveBizId, 'products.bulk_imported', {
          business_id: effectiveBizId,
          location_id: affectedImportLocationIds[0],
          location_ids: affectedImportLocationIds,
          imported_count: runtimeCreatedIds.length,
          ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
        });
      } else {
        console.warn('[ProductExcelImport] Skipping products.bulk_imported emit: no affected locations found.');
      }
    } catch (syncErr) {
      console.error('[ProductExcelImport] sync/socket notification notice:', syncErr.message);
    }
  }

  return {
    total_records: validation.total_records,
    imported_count: insertedIds.length,
    failed_count: failedRows.length,
    skipped_count: skippedRows.length,
    imported_ids: insertedIds,
    category_errors: validation.category_errors,
    failed_rows: failedRows.map(toPublicPreviewRow),
    skipped_rows: skippedRows.map(toPublicPreviewRow),
  };
}

module.exports = {
  TEMPLATE_COLUMNS,
  ERROR_EXPORT_COLUMNS,
  MAX_TEMPLATE_ROWS,
  generateTemplateWorkbookBuffer,
  generateFailedRowsWorkbookBuffer,
  parseExcelBufferToRawRows,
  validateExcelRowsForBusiness,
  importValidatedExcelRows,
  toPublicPreviewRow,
};
