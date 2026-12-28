-- Migration: Create enquiries table for website demo and quote requests.
-- Additive only. The server also creates it at startup (ensureEnquiriesSchema).

CREATE TABLE IF NOT EXISTS enquiries (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  mobile CHAR(10) NOT NULL,
  email VARCHAR(254) NULL,
  business_name VARCHAR(150) NOT NULL,
  business_type VARCHAR(30) NULL,
  city VARCHAR(100) NULL,
  num_locations SMALLINT UNSIGNED NULL,
  num_terminals SMALLINT UNSIGNED NULL,
  interest VARCHAR(20) NOT NULL DEFAULT 'demo',
  plan VARCHAR(30) NULL,
  message TEXT NULL,
  consent TINYINT(1) NOT NULL DEFAULT 0,
  status ENUM('new', 'contacted', 'demo_scheduled', 'won', 'lost') NOT NULL DEFAULT 'new',
  notes TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_enquiries_status_created (status, created_at),
  INDEX idx_enquiries_created_at (created_at),
  INDEX idx_enquiries_mobile (mobile)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
