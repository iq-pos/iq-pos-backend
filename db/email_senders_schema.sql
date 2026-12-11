-- ==========================================================
-- Table: email_senders
-- Stores Gmail OAuth 2.0 configuration per business
-- Client secret and refresh tokens are AES-256-GCM encrypted
-- ==========================================================

CREATE TABLE IF NOT EXISTS `email_senders` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50) NOT NULL UNIQUE,
  `sender_email` VARCHAR(255) NOT NULL,
  `client_id` VARCHAR(500) NOT NULL,
  `client_secret_encrypted` TEXT NOT NULL,
  `refresh_token_encrypted` TEXT NULL,
  `is_connected` TINYINT(1) NOT NULL DEFAULT 0,
  `status` ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  `last_tested_at` TIMESTAMP NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_email_senders_biz` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
