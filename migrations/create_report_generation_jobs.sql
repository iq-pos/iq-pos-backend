-- Migration: Create report_generation_jobs table for Sidequest-backed async report PDF generation
-- Note: business_id uses VARCHAR(64) to match multi-tenant business codes (e.g. '001', '988').

CREATE TABLE IF NOT EXISTS report_generation_jobs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  sidequest_job_id BIGINT NULL,
  business_id VARCHAR(64) NOT NULL,
  user_id INT NULL,
  generated_by_name VARCHAR(150) NULL,
  report_type VARCHAR(64) NOT NULL DEFAULT 'today',
  report_name VARCHAR(255) NOT NULL,
  filters JSON NOT NULL,
  filter_hash VARCHAR(64) NOT NULL,
  status ENUM('Pending', 'Processing', 'Completed', 'Failed') NOT NULL DEFAULT 'Pending',
  progress TINYINT UNSIGNED NOT NULL DEFAULT 0,
  file_path VARCHAR(500) NULL,
  error_message TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  completed_at DATETIME NULL,
  INDEX idx_rgj_business_id (business_id),
  INDEX idx_rgj_status (status),
  INDEX idx_rgj_created_at (created_at),
  INDEX idx_rgj_biz_type_created (business_id, report_type, created_at),
  INDEX idx_rgj_filter_hash (filter_hash),
  INDEX idx_rgj_biz_hash_status (business_id, filter_hash, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
