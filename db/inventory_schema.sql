-- Database Schema for Categories and Products

USE pos_dbs;

-- 1. Categories Table
CREATE TABLE IF NOT EXISTS categories (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(100) NOT NULL UNIQUE,
  description TEXT NULL,
  status      ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 2. Products Table
CREATE TABLE IF NOT EXISTS products (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(150) NOT NULL,
  subtitle    VARCHAR(150) NULL,
  category_id INT NULL,
  sku         VARCHAR(50) NULL,
  brand       VARCHAR(100) NULL,
  price       DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  stock       INT NOT NULL DEFAULT 0,
  status      ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  -- Availability, distinct from the `stock` count above: a dish is marked
  -- sold out during service without anyone counting units, and the dashboard's
  -- low-stock figure reads `stock`.
  stock_status ENUM('InStock', 'OutOfStock') NOT NULL DEFAULT 'InStock',
  image_url   VARCHAR(255) NULL,
  created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL
);
