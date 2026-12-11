-- ============================================================
--  KITCHEN TICKETS TABLE
--
--  PURPOSE: Stores kitchen-display tickets that are independent
--           of POS order_status. Kitchen staff control:
--
--    KitchenIn → Ready → Closed
--
--  while the POS order lifecycle (Pending → KitchenIn →
--  Completed → Cancelled) remains completely unchanged.
--
--  One ticket is created per order at the moment the order is
--  placed. The ticket lives until kitchen staff close it —
--  regardless of whether the POS cashier has completed, voided,
--  or paid out the order.
--
--  SAFE TO RUN MULTIPLE TIMES (idempotent — uses CREATE TABLE IF
--  NOT EXISTS and is also managed by ensureKitchenTicketsSchema
--  in config/ensureSchema.js on every server start).
-- ============================================================

USE pos_dbs;

CREATE TABLE IF NOT EXISTS kitchen_tickets (
  id                    INT AUTO_INCREMENT PRIMARY KEY,

  -- The order this ticket belongs to. Cascade-delete keeps the
  -- table clean: when an order is purged (cancelled orders
  -- cleanup) its ticket disappears with it.
  order_id              INT         NOT NULL,

  -- Denormalised snapshot of the order's key display fields so
  -- the KDS/ODS never has to join orders for every render.
  order_number          VARCHAR(20)  NOT NULL,
  order_type            ENUM('QuickSale','DineIn') NOT NULL DEFAULT 'QuickSale',
  business_id           CHAR(3)      NOT NULL,
  table_id              INT          NULL,
  table_name            VARCHAR(100) NULL,
  customer_name         VARCHAR(150) NULL,

  -- The kitchen-display lifecycle — entirely separate from
  -- orders.order_status.
  kitchen_ticket_status ENUM('KitchenIn','Ready','Closed')
                        NOT NULL DEFAULT 'KitchenIn',

  created_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                        ON UPDATE CURRENT_TIMESTAMP,

  KEY idx_kitchen_tickets_order      (order_id),
  KEY idx_kitchen_tickets_business   (business_id),
  KEY idx_kitchen_tickets_status     (kitchen_ticket_status),
  KEY idx_kitchen_tickets_type       (order_type),

  CONSTRAINT fk_kitchen_tickets_order
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SELECT 'kitchen_tickets migration complete.' AS status;
