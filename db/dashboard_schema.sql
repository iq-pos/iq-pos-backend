-- ============================================================
--  Dashboard Schema Additions
--  PURPOSE: The dashboard's Recent Orders table shows a customer
--           name and a payment method per order. Neither column
--           existed on `orders`, so they are added here.
--
--  SAFE TO RUN MULTIPLE TIMES (idempotent).
--
--  NOTE: index.js also applies these columns automatically at
--        startup (see config/ensureSchema.js) — this file is kept
--        for manual/one-off migration alongside the other schema
--        scripts.
-- ============================================================

USE pos_dbs;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS customer_name  VARCHAR(150) NULL,
  ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(30)  NULL,
  ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50)  NOT NULL DEFAULT 'Cash';

-- Index the timestamp: every dashboard query filters/sorts on it.
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders (created_at);
CREATE INDEX IF NOT EXISTS idx_orders_customer_phone ON orders (customer_phone);

SELECT 'Dashboard migration complete.' AS status;
