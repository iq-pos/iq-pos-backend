-- Database Schema for Settings, Orders, and Order Items

USE pos_dbs;

-- 1. Settings Table
CREATE TABLE IF NOT EXISTS settings (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  setting_key   VARCHAR(100) NOT NULL UNIQUE,
  setting_value VARCHAR(255) NOT NULL,
  updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- Seed default tax percentage (5.0%)
INSERT INTO settings (setting_key, setting_value) 
VALUES ('tax_percentage', '5.0')
ON DUPLICATE KEY UPDATE setting_value = setting_value;

-- 2. Orders Table
CREATE TABLE IF NOT EXISTS orders (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  order_number    VARCHAR(50) NOT NULL UNIQUE,
  business_id     CHAR(3) DEFAULT '100',
  subtotal        DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  discount_type   ENUM('none', 'fixed', 'percentage') DEFAULT 'none',
  discount_value  DECIMAL(10, 2) DEFAULT 0.00,
  discount_amount DECIMAL(10, 2) DEFAULT 0.00,
  tax_percentage  DECIMAL(5, 2) DEFAULT 5.00,
  tax_amount      DECIMAL(10, 2) DEFAULT 0.00,
  grand_total     DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  payment_status  ENUM('Paid', 'Pending', 'Cancelled') DEFAULT 'Paid',
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 3. Order Items Table
CREATE TABLE IF NOT EXISTS order_items (
  id           INT AUTO_INCREMENT PRIMARY KEY,
  order_id     INT NOT NULL,
  product_id   INT NULL,
  product_name VARCHAR(150) NOT NULL,
  quantity     INT NOT NULL DEFAULT 1,
  price        DECIMAL(10, 2) NOT NULL,
  total        DECIMAL(10, 2) NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);
