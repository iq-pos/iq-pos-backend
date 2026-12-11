-- =============================================================================
-- Centralized Modifiers, Modifier Sets & Immutable Order Modifier Snapshots
-- Note: order_item_modifiers intentionally holds NO FK onto orders(id) so that
-- active orders (transactions) and settled orders (orders) can transfer cleanly.
-- =============================================================================

CREATE TABLE IF NOT EXISTS modifiers (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  business_id VARCHAR(50) NOT NULL,
  name        VARCHAR(150) NOT NULL,
  price       DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  status      ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  is_deleted  TINYINT(1) NOT NULL DEFAULT 0,
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_modifiers_biz_status (business_id, is_deleted, status),
  KEY idx_modifiers_biz_name (business_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS modifier_sets (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  business_id   VARCHAR(50) NOT NULL,
  name          VARCHAR(150) NOT NULL,
  min_selection INT NOT NULL DEFAULT 0,
  max_selection INT NOT NULL DEFAULT 1,
  status        ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  is_deleted    TINYINT(1) NOT NULL DEFAULT 0,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_mod_sets_biz_status (business_id, is_deleted, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS modifier_set_products (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  business_id     VARCHAR(50) NOT NULL,
  modifier_set_id INT NOT NULL,
  product_id      INT NOT NULL,
  display_order   INT NOT NULL DEFAULT 0,
  created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_msp_set_product (modifier_set_id, product_id),
  KEY idx_msp_biz_product (business_id, product_id),
  KEY idx_msp_biz_set (business_id, modifier_set_id),
  CONSTRAINT fk_msp_modifier_set FOREIGN KEY (modifier_set_id) REFERENCES modifier_sets(id) ON DELETE CASCADE,
  CONSTRAINT fk_msp_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS modifier_set_modifiers (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  business_id     VARCHAR(50) NOT NULL,
  modifier_set_id INT NOT NULL,
  modifier_id     INT NOT NULL,
  display_order   INT NOT NULL DEFAULT 0,
  created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_msm_set_modifier (modifier_set_id, modifier_id),
  KEY idx_msm_biz_set (business_id, modifier_set_id),
  KEY idx_msm_modifier (modifier_id),
  CONSTRAINT fk_msm_modifier_set FOREIGN KEY (modifier_set_id) REFERENCES modifier_sets(id) ON DELETE CASCADE,
  CONSTRAINT fk_msm_modifier FOREIGN KEY (modifier_id) REFERENCES modifiers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS order_item_modifiers (
  id                     INT AUTO_INCREMENT PRIMARY KEY,
  order_id               INT NOT NULL,
  order_item_id          INT NOT NULL,
  business_id            VARCHAR(50) NOT NULL,
  parent_product_id      INT NULL,
  included_product_id    INT NULL,
  included_product_name  VARCHAR(150) NULL,
  included_product_price DECIMAL(10,2) NULL,
  modifier_set_id        INT NULL,
  modifier_set_name      VARCHAR(150) NULL,
  modifier_id            INT NULL,
  modifier_name          VARCHAR(150) NOT NULL,
  unit_price             DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  quantity               INT NOT NULL DEFAULT 1,
  total_quantity         INT NOT NULL DEFAULT 1,
  total_price            DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  created_at             TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_oim_order (order_id),
  KEY idx_oim_order_item (order_item_id),
  KEY idx_oim_biz_order (business_id, order_id),
  CONSTRAINT fk_oim_order_item FOREIGN KEY (order_item_id) REFERENCES order_items(id) ON DELETE CASCADE,
  CONSTRAINT fk_oim_modifier_set FOREIGN KEY (modifier_set_id) REFERENCES modifier_sets(id) ON DELETE SET NULL,
  CONSTRAINT fk_oim_modifier FOREIGN KEY (modifier_id) REFERENCES modifiers(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
