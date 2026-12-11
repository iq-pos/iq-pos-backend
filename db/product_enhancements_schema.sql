-- Database Schema for Product Enhancements (Modifiers and Combo Products)

USE pos_dbs;

-- 1. Add product_type column to products table if not existing
ALTER TABLE products 
ADD COLUMN IF NOT EXISTS product_type ENUM('normal', 'modifier', 'combo') NOT NULL DEFAULT 'normal';

-- Modifiers now live in centralized tables defined in modifier_sets_schema.sql
-- (modifiers, modifier_sets, modifier_set_products, modifier_set_modifiers, order_item_modifiers).

-- 2. Combo Items Table
CREATE TABLE IF NOT EXISTS combo_items (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  combo_id        INT NOT NULL,
  item_product_id INT NOT NULL,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (combo_id) REFERENCES products(id) ON DELETE CASCADE,
  FOREIGN KEY (item_product_id) REFERENCES products(id) ON DELETE CASCADE
);
