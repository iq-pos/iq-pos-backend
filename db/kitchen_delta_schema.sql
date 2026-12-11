-- ============================================================
--  INCREMENTAL KITCHEN IN
--
--  PURPOSE: Lets Kitchen In print only what the kitchen has not
--           already been told about. The first press prints the
--           whole order; every press after it prints the added
--           quantity, and the reduced or deleted quantity as a
--           VOID.
--
--  Two tables, because they answer two different questions:
--
--    order_kitchen_items   what the kitchen has been told so far
--    kitchen_print_batches what a terminal is printing right now
--
--  The second exists so the first is only ever advanced by a
--  print that actually came out of a printer. A terminal claims a
--  batch, prints it, then settles it; a claim that is never
--  settled commits nothing, so a disconnected printer leaves the
--  order exactly as pending as it was before the press.
--
--  SAFE TO RUN MULTIPLE TIMES (idempotent).
-- ============================================================

USE pos_dbs;

-- ── What the kitchen already knows about, per order ───────────
--
-- One row per distinct line — a dish with different extras is a
-- different thing to cook, so `item_key` hashes product, name
-- (which carries the combo / modifier sub-lines) and unit price
-- rather than the product id alone.
CREATE TABLE IF NOT EXISTS order_kitchen_items (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  order_id      INT           NOT NULL,
  item_key      CHAR(40)      NOT NULL,
  product_id    INT           NULL,
  product_name  TEXT          NOT NULL,
  price         DECIMAL(10,2) NOT NULL DEFAULT 0,
  sent_quantity INT           NOT NULL DEFAULT 0,
  created_at    TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP
                              ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_order_kitchen_item (order_id, item_key),
  KEY idx_order_kitchen_order (order_id),
  -- Cascade rather than a cleanup pass: purging cancelled orders already
  -- deletes their rows, and a kitchen state outliving its order would be
  -- invisible rubbish nobody would think to look for.
  CONSTRAINT fk_order_kitchen_items_order
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ── A print currently in flight ───────────────────────────────
--
-- `payload` holds the exact lines handed to the printer, so
-- settling replays what was printed rather than recomputing a
-- delta that may have moved on while the paper was feeding.
CREATE TABLE IF NOT EXISTS kitchen_print_batches (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  order_id    INT          NOT NULL,
  terminal_id INT          NULL,
  status      ENUM('Claimed', 'Printed', 'Abandoned')
                           NOT NULL DEFAULT 'Claimed',
  payload     LONGTEXT     NOT NULL,
  created_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  settled_at  TIMESTAMP    NULL,
  KEY idx_kitchen_batch_order (order_id, status),
  CONSTRAINT fk_kitchen_print_batches_order
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ── Backfill: orders whose kitchen copy already printed ───────
--
-- Without this every open order on the floor at upgrade time
-- would look like it had never been sent, and the next Kitchen In
-- would reprint the whole table. `kitchen_printed_at` is the old
-- one-shot claim, so a stamped order is exactly one whose current
-- items the kitchen has already seen.
INSERT IGNORE INTO order_kitchen_items
  (order_id, item_key, product_id, product_name, price, sent_quantity)
SELECT
  oi.order_id,
  -- Must match `itemKeyFor` in orderController.js exactly, including the
  -- two-decimal price. CAST rather than FORMAT: FORMAT groups thousands, so
  -- a 1,200.00 dish would hash differently here than it does in Node.
  SHA1(CONCAT_WS('|',
    COALESCE(oi.product_id, 0),
    oi.product_name,
    CAST(CAST(oi.price AS DECIMAL(10,2)) AS CHAR)
  )),
  oi.product_id,
  oi.product_name,
  oi.price,
  SUM(oi.quantity)
FROM order_items oi
JOIN orders o ON o.id = oi.order_id
WHERE o.kitchen_printed_at IS NOT NULL
  AND o.order_status = 'KitchenIn'
GROUP BY oi.order_id, oi.product_id, oi.product_name, oi.price;

SELECT 'Kitchen delta migration complete.' AS status;
