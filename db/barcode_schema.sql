-- Database Schema for Barcode Scanning
--
-- The product's SKU is the barcode. A label carries the SKU and nothing else,
-- so a scan comes back as the same string stored in `products.sku` and the
-- lookup is an exact match on that column:
--
--     SKU  ──▶  barcode value  ──▶  scan  ──▶  find product by SKU
--
-- Nothing generates a separate barcode number, and nothing rewrites the SKU.

USE pos_dbs;

-- 1. The SKU has to identify exactly one product now that a scan resolves
--    against it: two products sharing one would make the answer depend on
--    which row the database returned first, which is a wrong item rung up at
--    the till. NULL is exempt from a MySQL unique index, so any number of
--    products may have no SKU at all — ordinary for a restaurant's own dishes,
--    which are never scanned.
--
--    On a catalogue that already contains duplicate SKUs this statement fails.
--    That is deliberate: the duplicates have to be resolved by hand. The
--    application falls back to a plain index and keeps rejecting new
--    duplicates in the meantime (see ensureSkuIndex in productController.js).
CREATE UNIQUE INDEX uniq_products_sku ON products (sku);

-- 2. Legacy column, kept for products given a manufacturer's number before the
--    SKU became the barcode. Nothing writes it any more; the scan lookup tries
--    it only after the SKU misses, so those items keep scanning.
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS barcode VARCHAR(64) NULL AFTER sku;

CREATE UNIQUE INDEX idx_products_barcode ON products (barcode);
