-- ============================================================
--  POS Complete Orders Table Fix
--  PURPOSE: Ensures the orders table has ALL required columns
--           including order_status with KitchenIn support.
--
--  SAFE TO RUN MULTIPLE TIMES (idempotent).
--  Run this script once in MySQL to fix the Kitchen In flow.
-- ============================================================

USE pos_dbs;

-- ── STEP 1: Add order_status column if it doesn't exist ──────
-- (The original enhancements_schema.sql did NOT include this column)
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS order_status
    ENUM('Pending', 'KitchenIn', 'Completed', 'Cancelled')
    NOT NULL DEFAULT 'Pending';

-- ── STEP 2: If order_status already existed with old ENUM values,
--    update it to include KitchenIn.
--    We use a MODIFY which is safe even if column already exists.
ALTER TABLE orders
  MODIFY COLUMN order_status
    ENUM('Pending', 'KitchenIn', 'Completed', 'Cancelled')
    NOT NULL DEFAULT 'Pending';

-- ── STEP 3: Add order_type column if missing ──────────────────
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS order_type
    ENUM('QuickSale', 'DineIn')
    NOT NULL DEFAULT 'QuickSale';

-- ── STEP 4: Add floor/table columns if missing ────────────────
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS floor_id   INT          NULL,
  ADD COLUMN IF NOT EXISTS floor_name VARCHAR(100) NULL,
  ADD COLUMN IF NOT EXISTS table_id   INT          NULL,
  ADD COLUMN IF NOT EXISTS table_name VARCHAR(100) NULL;

-- ── STEP 5: Backfill existing rows ───────────────────────────
UPDATE orders SET order_status = 'Pending'   WHERE order_status IS NULL;
UPDATE orders SET order_type   = 'QuickSale' WHERE order_type   IS NULL;

-- ── STEP 6: Verify the final column structure ─────────────────
SELECT
  COLUMN_NAME,
  COLUMN_TYPE,
  IS_NULLABLE,
  COLUMN_DEFAULT
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = 'pos_dbs'
  AND TABLE_NAME   = 'orders'
ORDER BY ORDINAL_POSITION;

-- Expected columns include:
--   order_status  enum('Pending','KitchenIn','Completed','Cancelled')
--   order_type    enum('QuickSale','DineIn')
--   floor_id      int
--   floor_name    varchar(100)
--   table_id      int
--   table_name    varchar(100)

SELECT 'Migration complete! Check columns above.' AS status;
