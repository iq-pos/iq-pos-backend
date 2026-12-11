-- Database Schema for Floors, Tables, and Dine-In Orders

USE pos_dbs;

-- 1. Floors Table
CREATE TABLE IF NOT EXISTS floors (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  name          VARCHAR(100) NOT NULL UNIQUE,
  canvas_width  INT NOT NULL DEFAULT 1200,
  canvas_height INT NOT NULL DEFAULT 800,
  created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 2. Tables Table
CREATE TABLE IF NOT EXISTS tables (
  id         INT AUTO_INCREMENT PRIMARY KEY,
  floor_id   INT NOT NULL,
  table_name VARCHAR(100) NOT NULL,
  shape      ENUM('Square', 'Rectangle', 'Circle') NOT NULL DEFAULT 'Square',
  status     ENUM('Available', 'Reserved') NOT NULL DEFAULT 'Available',
  pax        INT NOT NULL DEFAULT 0,
  position_x DOUBLE NOT NULL DEFAULT 0.0,
  position_y DOUBLE NOT NULL DEFAULT 0.0,
  width      DOUBLE NOT NULL DEFAULT 100.0,
  height     DOUBLE NOT NULL DEFAULT 100.0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (floor_id) REFERENCES floors(id) ON DELETE CASCADE
);

-- 3. Update Orders Table for Floor & Table Attributes
ALTER TABLE orders 
ADD COLUMN IF NOT EXISTS floor_id INT NULL,
ADD COLUMN IF NOT EXISTS floor_name VARCHAR(100) NULL,
ADD COLUMN IF NOT EXISTS table_id INT NULL,
ADD COLUMN IF NOT EXISTS table_name VARCHAR(100) NULL,
ADD COLUMN IF NOT EXISTS pax INT NOT NULL DEFAULT 1,
ADD COLUMN IF NOT EXISTS order_type ENUM('QuickSale', 'DineIn') NOT NULL DEFAULT 'QuickSale';

-- Seed default floors if empty
INSERT INTO floors (name) VALUES ('Ground Floor'), ('First Floor'), ('VIP Area')
ON DUPLICATE KEY UPDATE name = name;

-- Seed default tables if empty
INSERT INTO tables (floor_id, table_name, status) VALUES 
(1, 'Table 1', 'Available'),
(1, 'Table 2', 'Available'),
(1, 'Table 3', 'Reserved'),
(1, 'Table 4', 'Available'),
(2, 'Table 101', 'Available'),
(2, 'Table 102', 'Reserved'),
(3, 'VIP Table 1', 'Available')
ON DUPLICATE KEY UPDATE table_name = table_name;
