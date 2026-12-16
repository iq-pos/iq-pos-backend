-- ============================================================================
-- IQ-POS Backend Complete MySQL / MariaDB Database Schema
-- ============================================================================
-- Consolidated, production-ready DDL derived from:
--   - config/ensureSchema.js (all startup migrations & normalizations)
--   - db/*.sql & migrations/*.sql
--   - services/dynamicQrService.js
--   - controllers/, services/, and utils/
--
-- Target Engine  : MySQL 8.0+ / MariaDB 10.4+ (InnoDB, utf8mb4_general_ci)
-- Default Schema : pos_dbs (override DB_NAME in .env if different)
--
-- Notes:
--   1. Active (Pending / KitchenIn) orders live in `transactions`, while
--      settled (Completed / Cancelled) orders live in `orders`. Both tables
--      share identical columns and globally unique IDs (`order_items`,
--      `order_item_modifiers`, `order_kitchen_items`, `kitchen_print_batches`,
--      and `kitchen_tickets` intentionally omit FKs to `orders(id)` so active
--      `transactions` -> `orders` transfers remain atomic).
--   2. Multi-location entities (`categories`, `products`, `modifiers`,
--      `modifier_sets`, `coupons`, `commission_groups`, `payment_methods`,
--      `taxes`, `tax_groups`, `printer_groups`, `users`, `smart_order_images`)
--      store per-location overrides in their respective `*_locations` tables.
--   3. Background Sidequest tables (`sidequest_migrations`, `sidequest_queues`,
--      `sidequest_jobs`) are auto-created and migrated by `@sidequest/mysql-backend`
--      when the embedded worker starts.
-- ============================================================================

CREATE DATABASE IF NOT EXISTS `pos_dbs`
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_general_ci;

USE `pos_dbs`;

SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

-- ============================================================================
-- 1. PLATFORM, BUSINESSES, LOCATIONS & AUTHENTICATION
-- ============================================================================

CREATE TABLE IF NOT EXISTS `admins` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `username`      VARCHAR(100) NOT NULL,
  `password_hash` VARCHAR(255) NOT NULL,
  `role`          VARCHAR(50)  NOT NULL DEFAULT 'superadmin',
  `status`        VARCHAR(50)  NOT NULL DEFAULT 'active',
  `created_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_admins_username` (`username`),
  KEY `idx_admins_username` (`username`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `businesses` (
  `id`                  INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`         CHAR(3)      NOT NULL,
  `company_name`        VARCHAR(255) NULL,
  `owner_name`          VARCHAR(255) NULL,
  `email`               VARCHAR(255) NULL,
  `phone`               VARCHAR(50)  NULL,
  `industry`            VARCHAR(100) NULL DEFAULT 'Hospitality',
  `address`             VARCHAR(255) NULL,
  `addr_line1`          VARCHAR(255) NULL,
  `addr_line2`          VARCHAR(255) NULL,
  `logo_path`           TEXT         NULL,
  `status`              ENUM('Active', 'Inactive', 'Suspended') NOT NULL DEFAULT 'Active',
  `customer_id`         VARCHAR(255) NULL,
  `default_location_id` INT          NULL,
  `created_at`          TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`          TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_businesses_biz` (`business_id`),
  KEY `idx_businesses_biz` (`business_id`),
  KEY `idx_businesses_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `locations` (
  `id`                         INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`                VARCHAR(50)  NOT NULL,
  `location_code`              VARCHAR(30)  NOT NULL,
  `name`                       VARCHAR(150) NOT NULL,
  `email`                      VARCHAR(255) NULL,
  `phone`                      VARCHAR(50)  NULL,
  `address`                    VARCHAR(255) NULL,
  `addr_line1`                 VARCHAR(255) NULL,
  `addr_line2`                 VARCHAR(255) NULL,
  `city`                       VARCHAR(100) NULL,
  `state`                      VARCHAR(100) NULL,
  `postal_code`                VARCHAR(30)  NULL,
  `country`                    VARCHAR(100) NULL,
  `latitude`                   DECIMAL(10, 7) NULL,
  `longitude`                  DECIMAL(10, 7) NULL,
  `timezone`                   VARCHAR(64)  NOT NULL DEFAULT 'UTC',
  `is_default`                 TINYINT(1)   NOT NULL DEFAULT 0,
  `default_guard`              VARCHAR(64)  GENERATED ALWAYS AS (IF(`is_default` = 1, `business_id`, NULL)) STORED,
  `status`                     ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  `expiration_date`            DATE         NULL,
  `renewal_date`               DATE         NULL,
  `renewal_status`             ENUM('None', 'Pending', 'Approved', 'Rejected') NOT NULL DEFAULT 'None',
  `module_dine_in`             TINYINT(1)   NOT NULL DEFAULT 0,
  `module_quick_sale`          TINYINT(1)   NOT NULL DEFAULT 1,
  `module_analytics_dashboard` TINYINT(1)   NOT NULL DEFAULT 0,
  `module_printers`            TINYINT(1)   NOT NULL DEFAULT 0,
  `module_barcode`             TINYINT(1)   NOT NULL DEFAULT 0,
  `module_email_configuration` TINYINT(1)   NOT NULL DEFAULT 0,
  `module_stock_management`    TINYINT(1)   NOT NULL DEFAULT 0,
  `module_smart_ordering`      TINYINT(1)   NOT NULL DEFAULT 0,
  `module_sales_commission`    TINYINT(1)   NOT NULL DEFAULT 0,
  `module_product_tax`         TINYINT(1)   NOT NULL DEFAULT 0,
  `created_at`                 TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`                 TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_locations_biz_code` (`business_id`, `location_code`),
  UNIQUE KEY `uq_locations_biz_name` (`business_id`, `name`),
  UNIQUE KEY `uq_locations_single_default` (`default_guard`),
  KEY `idx_locations_biz_status` (`business_id`, `status`),
  KEY `idx_locations_expiration` (`expiration_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `users` (
  `id`                         INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`                CHAR(3)      NOT NULL,
  `customer_id`                VARCHAR(20)  NULL,
  `company_name`               VARCHAR(150) NULL,
  `owner_name`                 VARCHAR(150) NULL,
  `username`                   VARCHAR(100) NOT NULL,
  `email`                      VARCHAR(150) NOT NULL,
  `phone`                      VARCHAR(20)  NULL,
  `password`                   VARCHAR(255) NOT NULL,
  `industry`                   VARCHAR(100) NULL,
  `address`                    VARCHAR(255) NULL,
  `addr_line1`                 VARCHAR(255) NULL,
  `addr_line2`                 VARCHAR(255) NULL,
  `logo_path`                  TEXT         NULL,
  `role`                       ENUM('Admin', 'Staff') NOT NULL DEFAULT 'Admin',
  `expiration_date`            DATE         NULL,
  `renewal_date`               DATE         NULL,
  `renewal_status`             ENUM('None', 'Pending', 'Approved', 'Rejected') NOT NULL DEFAULT 'None',
  `module_dine_in`             TINYINT(1)   NOT NULL DEFAULT 0,
  `module_quick_sale`          TINYINT(1)   NOT NULL DEFAULT 1,
  `module_analytics_dashboard` TINYINT(1)   NOT NULL DEFAULT 0,
  `module_printers`            TINYINT(1)   NOT NULL DEFAULT 0,
  `module_barcode`             TINYINT(1)   NOT NULL DEFAULT 0,
  `module_email_configuration` TINYINT(1)   NOT NULL DEFAULT 0,
  `module_stock_management`    TINYINT(1)   NOT NULL DEFAULT 0,
  `module_smart_ordering`      TINYINT(1)   NOT NULL DEFAULT 0,
  `module_sales_commission`    TINYINT(1)   NOT NULL DEFAULT 0,
  `module_product_tax`         TINYINT(1)   NOT NULL DEFAULT 0,
  `created_at`                 TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`                 TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_users_username` (`username`),
  UNIQUE KEY `uq_users_email` (`email`),
  UNIQUE KEY `uq_users_phone` (`phone`),
  KEY `idx_users_business` (`business_id`),
  KEY `idx_users_customer` (`customer_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `user_locations` (
  `id`                          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`                 VARCHAR(50)  NOT NULL,
  `user_id`                     INT          NOT NULL,
  `location_id`                 INT          NOT NULL,
  `status`                      ENUM('Active', 'Inactive') NULL DEFAULT NULL,
  `commission_mode`             ENUM('none', 'user', 'business', 'both') NULL DEFAULT NULL,
  `sales_commission_percentage` DECIMAL(5, 2) NULL DEFAULT NULL,
  `commission_group_ids_json`   LONGTEXT     NULL DEFAULT NULL,
  `created_at`                  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`                  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_ul_loc` (`user_id`, `location_id`),
  KEY `idx_ul_biz_loc` (`business_id`, `location_id`, `user_id`),
  KEY `idx_ul_location` (`location_id`),
  KEY `idx_ul_biz_loc_status` (`business_id`, `location_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `pos_modules` (
  `id`                         INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`                CHAR(3)    NOT NULL,
  `location_id`                INT        NOT NULL DEFAULT 0,
  `module_dine_in`             TINYINT(1) NOT NULL DEFAULT 0,
  `module_quick_sale`          TINYINT(1) NOT NULL DEFAULT 1,
  `module_analytics_dashboard` TINYINT(1) NOT NULL DEFAULT 0,
  `module_printers`            TINYINT(1) NOT NULL DEFAULT 0,
  `module_barcode`             TINYINT(1) NOT NULL DEFAULT 0,
  `module_email_configuration` TINYINT(1) NOT NULL DEFAULT 0,
  `module_stock_management`    TINYINT(1) NOT NULL DEFAULT 0,
  `module_smart_ordering`      TINYINT(1) NOT NULL DEFAULT 0,
  `module_sales_commission`    TINYINT(1) NOT NULL DEFAULT 0,
  `module_product_tax`         TINYINT(1) NOT NULL DEFAULT 0,
  `updated_at`                 TIMESTAMP  NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_pos_modules_biz_loc` (`business_id`, `location_id`),
  KEY `idx_pos_modules_business` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `terminals` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`   CHAR(3)      NOT NULL,
  `location_id`   INT          NOT NULL DEFAULT 0,
  `terminal_name` VARCHAR(100) NOT NULL,
  `terminal_code` VARCHAR(50)  NOT NULL,
  `terminal_type` ENUM('Primary', 'Sub') NOT NULL DEFAULT 'Sub',
  `status`        ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  `print_receipt` TINYINT(1)   NOT NULL DEFAULT 1,
  `created_by`    INT          NULL,
  `created_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `primary_guard` VARCHAR(80)  GENERATED ALWAYS AS (IF(`terminal_type` = 'Primary', CONCAT(`business_id`, ':', `location_id`), NULL)) STORED,
  UNIQUE KEY `uq_terminals_loc_code` (`business_id`, `location_id`, `terminal_code`),
  UNIQUE KEY `uq_terminals_loc_single_primary` (`primary_guard`),
  KEY `idx_terminals_business` (`business_id`),
  KEY `idx_terminals_business_id` (`business_id`),
  KEY `idx_terminals_biz_loc` (`business_id`, `location_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `email_senders` (
  `id`                      INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`             VARCHAR(50)  NOT NULL,
  `sender_email`            VARCHAR(255) NOT NULL,
  `client_id`               VARCHAR(500) NOT NULL,
  `client_secret_encrypted` TEXT         NOT NULL,
  `refresh_token_encrypted` TEXT         NULL,
  `is_connected`            TINYINT(1)   NOT NULL DEFAULT 0,
  `status`                  ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  `last_tested_at`          TIMESTAMP    NULL,
  `created_at`              TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`              TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_email_senders_biz` (`business_id`),
  KEY `idx_email_senders_biz` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `settings` (
  `id`                      INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`             VARCHAR(50)    NOT NULL DEFAULT '100',
  `location_id`             INT            NOT NULL DEFAULT 0,
  `setting_key`             VARCHAR(100)   NOT NULL,
  `setting_value`           VARCHAR(255)   NOT NULL,
  `order_type`              TINYINT(1)     NOT NULL DEFAULT 0,
  `points_value`            INT            NOT NULL DEFAULT 100,
  `points_min_order_amount` DECIMAL(10, 2) NOT NULL DEFAULT 10.00,
  `points_redeem_amount`    DECIMAL(10, 2) NOT NULL DEFAULT 1.00,
  `updated_at`              TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_settings_biz_loc_key` (`business_id`, `location_id`, `setting_key`),
  KEY `idx_settings_biz` (`business_id`, `setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- ============================================================================
-- 2. CUSTOMERS & CREDITS
-- ============================================================================

CREATE TABLE IF NOT EXISTS `customers` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`   VARCHAR(50)    NULL,
  `name`          VARCHAR(150)   NOT NULL,
  `phone`         VARCHAR(30)    NULL,
  `password_hash` VARCHAR(255)   NULL,
  `dob`           DATE           NULL,
  `email`         VARCHAR(255)   NULL,
  `address`       TEXT           NULL,
  `latitude`      DECIMAL(10, 7) NULL,
  `longitude`     DECIMAL(10, 7) NULL,
  `credits`       DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `points`        INT            NOT NULL DEFAULT 0,
  `status`        ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  `created_at`    TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_customers_biz_phone` (`business_id`, `phone`),
  KEY `idx_customers_phone` (`phone`),
  KEY `idx_customers_created_at` (`created_at`),
  KEY `idx_customers_business_id` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `customer_credit_transactions` (
  `id`             INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`    VARCHAR(50)    NOT NULL DEFAULT '100',
  `location_id`    INT            NULL,
  `customer_id`    INT            NOT NULL,
  `amount`         DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `payment_method` VARCHAR(50)    NOT NULL,
  `created_at`     TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `transaction_id` INT            AS (`id`) VIRTUAL,
  `topup_amount`   DECIMAL(10, 2) AS (`amount`) VIRTUAL,
  KEY `idx_cct_customer` (`customer_id`),
  KEY `idx_cct_created_at` (`created_at`),
  KEY `idx_cct_biz` (`business_id`),
  KEY `idx_cct_biz_loc_created` (`business_id`, `location_id`, `created_at`),
  CONSTRAINT `fk_cct_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- ============================================================================
-- 3. CATEGORIES, PRODUCTS, COMBOS, VARIATIONS, MODIFIERS & STOCK
-- ============================================================================

CREATE TABLE IF NOT EXISTS `categories` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)  NOT NULL DEFAULT '100',
  `name`        VARCHAR(100) NOT NULL,
  `description` TEXT         NULL,
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_categories_biz_name` (`business_id`, `name`),
  KEY `idx_categories_biz` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `category_locations` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`   VARCHAR(50) NOT NULL,
  `category_id`   INT         NOT NULL,
  `location_id`   INT         NOT NULL,
  `status`        ENUM('Active', 'Inactive') NULL DEFAULT NULL,
  `display_order` INT         NULL DEFAULT NULL,
  `created_at`    TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_cl_loc` (`category_id`, `location_id`),
  KEY `idx_cl_biz_loc` (`business_id`, `location_id`, `category_id`),
  KEY `idx_cl_location` (`location_id`),
  KEY `idx_cl_biz_loc_status` (`business_id`, `location_id`, `status`, `display_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `products` (
  `id`             INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`    VARCHAR(50)  NOT NULL,
  `name`           VARCHAR(150) NOT NULL,
  `subtitle`       VARCHAR(150) NULL,
  `category_id`    INT          NULL,
  `sku`            VARCHAR(50)  NULL,
  `barcode`        VARCHAR(64)  NULL,
  `brand`          VARCHAR(100) NULL,
  `image_url`      VARCHAR(255) NULL,
  `product_type`   ENUM('normal', 'modifier', 'combo') NOT NULL DEFAULT 'normal',
  `has_variations` TINYINT(1)   NOT NULL DEFAULT 0,
  `created_at`     TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`     TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_products_biz_sku` (`business_id`, `sku`),
  UNIQUE KEY `uq_products_biz_barcode` (`business_id`, `barcode`),
  KEY `category_id` (`category_id`),
  KEY `idx_products_business_id` (`business_id`),
  KEY `idx_products_updated_at` (`updated_at`),
  KEY `idx_products_biz_var` (`business_id`, `has_variations`),
  CONSTRAINT `fk_products_category` FOREIGN KEY (`category_id`) REFERENCES `categories` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `product_locations` (
  `id`                     INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`            VARCHAR(50)    NOT NULL,
  `product_id`             INT            NOT NULL,
  `location_id`            INT            NOT NULL,
  `price`                  DECIMAL(10, 2) NULL DEFAULT NULL,
  `stock`                  INT            NOT NULL DEFAULT 0,
  `track_stock`            TINYINT(1)     NULL DEFAULT NULL,
  `stock_status`           ENUM('InStock', 'OutOfStock') NULL DEFAULT NULL,
  `label_printer_enabled`  TINYINT(1)     NULL DEFAULT 0,
  `status`                 ENUM('Active', 'Inactive') NULL DEFAULT NULL,
  `serving_start_date`     DATE           NULL DEFAULT NULL,
  `serving_end_date`       DATE           NULL DEFAULT NULL,
  `serving_start_time`     TIME           NULL DEFAULT NULL,
  `serving_end_time`       TIME           NULL DEFAULT NULL,
  `serving_days`           VARCHAR(64)    NULL DEFAULT NULL,
  `serving_sequence`       INT            NULL DEFAULT NULL,
  `product_tax_enabled`    TINYINT(1)     NOT NULL DEFAULT 0,
  `product_tax_type`       VARCHAR(32)    NULL DEFAULT NULL,
  `product_tax_id`         INT            NULL DEFAULT NULL,
  `product_tax_group_id`   INT            NULL DEFAULT NULL,
  `product_tax_name`       VARCHAR(100)   NULL DEFAULT NULL,
  `product_tax_percentage` DECIMAL(5, 2)  NULL DEFAULT NULL,
  `created_at`             TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`             TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_pl_loc` (`product_id`, `location_id`),
  KEY `idx_pl_biz_loc` (`business_id`, `location_id`, `product_id`),
  KEY `idx_pl_location` (`location_id`),
  KEY `idx_pl_stock_track` (`status`, `track_stock`, `stock`),
  KEY `idx_pl_biz_loc_status` (`business_id`, `location_id`, `status`),
  KEY `idx_pl_product_tax` (`business_id`, `location_id`, `product_tax_enabled`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `combo_items` (
  `id`              INT AUTO_INCREMENT PRIMARY KEY,
  `combo_id`        INT       NOT NULL,
  `item_product_id` INT       NOT NULL,
  `created_at`      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_combo_items_combo` (`combo_id`),
  KEY `idx_combo_items_item` (`item_product_id`),
  CONSTRAINT `fk_combo_items_combo` FOREIGN KEY (`combo_id`) REFERENCES `products` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_combo_items_item` FOREIGN KEY (`item_product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `variation_attributes` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`   VARCHAR(50)  NOT NULL,
  `name`          VARCHAR(100) NOT NULL,
  `display_order` INT          NOT NULL DEFAULT 0,
  `status`        ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  `is_deleted`    TINYINT(1)   NOT NULL DEFAULT 0,
  `created_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_va_biz_name` (`business_id`, `name`),
  KEY `idx_va_biz_status` (`business_id`, `is_deleted`, `status`, `display_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `variation_options` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`   VARCHAR(50)  NOT NULL,
  `attribute_id`  INT          NOT NULL,
  `name`          VARCHAR(100) NOT NULL,
  `color_hex`     VARCHAR(16)  NULL DEFAULT NULL,
  `display_order` INT          NOT NULL DEFAULT 0,
  `status`        ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  `is_deleted`    TINYINT(1)   NOT NULL DEFAULT 0,
  `created_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_vo_attr_name` (`business_id`, `attribute_id`, `name`),
  KEY `idx_vo_attr_order` (`attribute_id`, `is_deleted`, `display_order`),
  CONSTRAINT `fk_vo_attribute` FOREIGN KEY (`attribute_id`) REFERENCES `variation_attributes` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `product_variation_attributes` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`   VARCHAR(50) NOT NULL,
  `product_id`    INT         NOT NULL,
  `attribute_id`  INT         NOT NULL,
  `display_order` INT         NOT NULL DEFAULT 0,
  `created_at`    TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_pva_prod_attr` (`product_id`, `attribute_id`),
  KEY `idx_pva_biz_prod` (`business_id`, `product_id`, `display_order`),
  CONSTRAINT `fk_pva_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_pva_attribute` FOREIGN KEY (`attribute_id`) REFERENCES `variation_attributes` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `product_variations` (
  `id`                INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`       VARCHAR(50)  NOT NULL,
  `product_id`        INT          NOT NULL,
  `variation_key`     VARCHAR(255) NOT NULL,
  `combination_label` VARCHAR(255) NOT NULL,
  `sku`               VARCHAR(64)  NULL DEFAULT NULL,
  `barcode`           VARCHAR(64)  NULL DEFAULT NULL,
  `image_url`         VARCHAR(255) NULL DEFAULT NULL,
  `is_default`        TINYINT(1)   NOT NULL DEFAULT 0,
  `is_deleted`        TINYINT(1)   NOT NULL DEFAULT 0,
  `created_at`        TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`        TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_pv_prod_key` (`product_id`, `variation_key`),
  UNIQUE KEY `uq_pv_biz_sku` (`business_id`, `sku`),
  UNIQUE KEY `uq_pv_biz_barcode` (`business_id`, `barcode`),
  KEY `idx_pv_biz_prod` (`business_id`, `product_id`, `is_deleted`),
  CONSTRAINT `fk_pv_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `product_variation_options` (
  `id`           INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`  VARCHAR(50) NOT NULL,
  `variation_id` INT         NOT NULL,
  `attribute_id` INT         NOT NULL,
  `option_id`    INT         NOT NULL,
  UNIQUE KEY `uq_pvo_var_attr` (`variation_id`, `attribute_id`),
  KEY `idx_pvo_option` (`option_id`),
  KEY `idx_pvo_attr_opt` (`business_id`, `attribute_id`, `option_id`),
  CONSTRAINT `fk_pvo_variation` FOREIGN KEY (`variation_id`) REFERENCES `product_variations` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_pvo_attribute` FOREIGN KEY (`attribute_id`) REFERENCES `variation_attributes` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_pvo_option` FOREIGN KEY (`option_id`) REFERENCES `variation_options` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `product_variation_locations` (
  `id`           INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`  VARCHAR(50)    NOT NULL,
  `product_id`   INT            NOT NULL,
  `variation_id` INT            NOT NULL,
  `location_id`  INT            NOT NULL,
  `price`        DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `stock`        INT            NOT NULL DEFAULT 0,
  `track_stock`  TINYINT(1)     NOT NULL DEFAULT 0,
  `stock_status` ENUM('InStock', 'OutOfStock') NOT NULL DEFAULT 'InStock',
  `status`       ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  `created_at`   TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`   TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_pvl_var_loc` (`variation_id`, `location_id`),
  KEY `idx_pvl_biz_loc_prod` (`business_id`, `location_id`, `product_id`),
  KEY `idx_pvl_loc_status` (`business_id`, `location_id`, `status`, `stock_status`),
  CONSTRAINT `fk_pvl_variation` FOREIGN KEY (`variation_id`) REFERENCES `product_variations` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_pvl_location` FOREIGN KEY (`location_id`) REFERENCES `locations` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `modifiers` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)  NOT NULL,
  `name`        VARCHAR(150) NOT NULL,
  `is_deleted`  TINYINT(1)   NOT NULL DEFAULT 0,
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_modifiers_biz_del` (`business_id`, `is_deleted`),
  KEY `idx_modifiers_biz_name` (`business_id`, `name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `modifier_locations` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)    NOT NULL,
  `modifier_id` INT            NOT NULL,
  `location_id` INT            NOT NULL,
  `price`       DECIMAL(10, 2) NULL DEFAULT NULL,
  `status`      ENUM('Active', 'Inactive') NULL DEFAULT NULL,
  `created_at`  TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_ml_loc` (`modifier_id`, `location_id`),
  KEY `idx_ml_biz_loc` (`business_id`, `location_id`, `modifier_id`),
  KEY `idx_ml_location` (`location_id`),
  KEY `idx_ml_biz_loc_status` (`business_id`, `location_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `modifier_sets` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)  NOT NULL,
  `name`        VARCHAR(150) NOT NULL,
  `is_deleted`  TINYINT(1)   NOT NULL DEFAULT 0,
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_mod_sets_biz_del` (`business_id`, `is_deleted`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `modifier_set_locations` (
  `id`              INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`     VARCHAR(50) NOT NULL,
  `modifier_set_id` INT         NOT NULL,
  `location_id`     INT         NOT NULL,
  `min_selection`   INT         NULL DEFAULT NULL,
  `max_selection`   INT         NULL DEFAULT NULL,
  `status`          ENUM('Active', 'Inactive') NULL DEFAULT NULL,
  `created_at`      TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`      TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_msl_loc` (`modifier_set_id`, `location_id`),
  KEY `idx_msl_biz_loc` (`business_id`, `location_id`, `modifier_set_id`),
  KEY `idx_msl_location` (`location_id`),
  KEY `idx_msl_biz_loc_status` (`business_id`, `location_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `modifier_set_products` (
  `id`              INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`     VARCHAR(50) NOT NULL,
  `modifier_set_id` INT         NOT NULL,
  `product_id`      INT         NOT NULL,
  `display_order`   INT         NOT NULL DEFAULT 0,
  `created_at`      TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_msp_set_product` (`modifier_set_id`, `product_id`),
  KEY `idx_msp_biz_product` (`business_id`, `product_id`),
  KEY `idx_msp_biz_set` (`business_id`, `modifier_set_id`),
  CONSTRAINT `fk_msp_modifier_set` FOREIGN KEY (`modifier_set_id`) REFERENCES `modifier_sets` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_msp_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `modifier_set_modifiers` (
  `id`              INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`     VARCHAR(50) NOT NULL,
  `modifier_set_id` INT         NOT NULL,
  `modifier_id`     INT         NOT NULL,
  `display_order`   INT         NOT NULL DEFAULT 0,
  `created_at`      TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_msm_set_modifier` (`modifier_set_id`, `modifier_id`),
  KEY `idx_msm_biz_set` (`business_id`, `modifier_set_id`),
  KEY `idx_msm_modifier` (`modifier_id`),
  CONSTRAINT `fk_msm_modifier_set` FOREIGN KEY (`modifier_set_id`) REFERENCES `modifier_sets` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_msm_modifier` FOREIGN KEY (`modifier_id`) REFERENCES `modifiers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `stocks` (
  `id`                 INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`        VARCHAR(50) NOT NULL,
  `location_id`        INT         NOT NULL,
  `product_id`         INT         NOT NULL,
  `variation_id`       INT         NULL DEFAULT NULL,
  `variation_scope_id` INT GENERATED ALWAYS AS (COALESCE(`variation_id`, 0)) STORED,
  `stock`              INT         NOT NULL DEFAULT 0,
  `created_at`         TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`         TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_stocks_biz_loc_prod_var` (`business_id`, `location_id`, `product_id`, `variation_scope_id`),
  KEY `idx_stocks_biz_loc` (`business_id`, `location_id`),
  KEY `idx_stocks_prod_loc` (`product_id`, `location_id`),
  KEY `idx_stocks_var_loc` (`variation_id`, `location_id`),
  CONSTRAINT `fk_stocks_location` FOREIGN KEY (`location_id`) REFERENCES `locations` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_stocks_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_stocks_variation` FOREIGN KEY (`variation_id`) REFERENCES `product_variations` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `stock_movements` (
  `id`               INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`      VARCHAR(50)  NOT NULL DEFAULT '100',
  `location_id`      INT          NULL,
  `product_id`       INT          NOT NULL,
  `variation_id`     INT          NULL DEFAULT NULL,
  `terminal_id`      INT          NULL,
  `user_id`          INT          NULL,
  `order_id`         INT          NULL,
  `change_type`      ENUM('Sale', 'Restock', 'Adjustment', 'Cancellation', 'Refund', 'Initial') NOT NULL,
  `quantity_changed` INT          NOT NULL,
  `previous_stock`   INT          NOT NULL,
  `new_stock`        INT          NOT NULL,
  `notes`            VARCHAR(255) NULL,
  `created_at`       TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_sm_prod_date` (`product_id`, `created_at`),
  KEY `idx_sm_biz_date` (`business_id`, `created_at`),
  KEY `idx_sm_biz_loc_prod_created` (`business_id`, `location_id`, `product_id`, `created_at`),
  KEY `idx_sm_biz_loc_var_created` (`business_id`, `location_id`, `variation_id`, `created_at`),
  CONSTRAINT `fk_sm_prod` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `product_sync_tracking` (
  `id`          BIGINT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50) NOT NULL DEFAULT '100',
  `location_id` INT         NULL,
  `entity_type` ENUM('product', 'modifier', 'modifier_set') NOT NULL DEFAULT 'product',
  `entity_id`   INT         NOT NULL DEFAULT 0,
  `product_id`  INT         NULL DEFAULT NULL,
  `terminal_id` INT         NOT NULL,
  `change_type` ENUM('created', 'updated', 'deleted') NOT NULL DEFAULT 'updated',
  `sync_status` ENUM('pending') NOT NULL DEFAULT 'pending',
  `created_at`  TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_sync_biz_entity_term` (`business_id`, `entity_type`, `entity_id`, `terminal_id`),
  KEY `idx_product_sync_biz_term` (`business_id`, `terminal_id`, `sync_status`),
  KEY `idx_product_sync_entity` (`entity_type`, `entity_id`),
  KEY `idx_product_sync_prod` (`product_id`),
  KEY `idx_product_sync_terminal` (`terminal_id`),
  KEY `idx_pst_biz_loc_term` (`business_id`, `location_id`, `terminal_id`),
  CONSTRAINT `fk_product_sync_terminal` FOREIGN KEY (`terminal_id`) REFERENCES `terminals` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- ============================================================================
-- 4. TAXES, PAYMENT METHODS, COUPONS, COMMISSIONS, PRINTERS, SMART ORDERING & FLOOR PLAN
-- ============================================================================

CREATE TABLE IF NOT EXISTS `taxes` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)  NOT NULL,
  `name`        VARCHAR(100) NOT NULL,
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_taxes_biz_id` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `tax_locations` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)   NOT NULL,
  `tax_id`      INT           NOT NULL,
  `location_id` INT           NOT NULL,
  `percentage`  DECIMAL(8, 4) NULL DEFAULT NULL,
  `status`      ENUM('Active', 'Inactive') NULL DEFAULT NULL,
  `created_at`  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_txl_loc` (`tax_id`, `location_id`),
  KEY `idx_txl_biz_loc` (`business_id`, `location_id`, `tax_id`),
  KEY `idx_txl_location` (`location_id`),
  KEY `idx_txl_biz_loc_status` (`business_id`, `location_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `tax_groups` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)  NOT NULL,
  `name`        VARCHAR(120) NOT NULL,
  `description` VARCHAR(255) NULL DEFAULT NULL,
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_tax_groups_biz_id` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `tax_group_locations` (
  `id`           INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`  VARCHAR(50) NOT NULL,
  `tax_group_id` INT         NOT NULL,
  `location_id`  INT         NOT NULL,
  `status`       ENUM('Active', 'Inactive') NULL DEFAULT NULL,
  `is_default`   TINYINT(1)  NOT NULL DEFAULT 0,
  `created_at`   TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`   TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_txgl_loc` (`tax_group_id`, `location_id`),
  KEY `idx_txgl_biz_loc` (`business_id`, `location_id`, `tax_group_id`),
  KEY `idx_txgl_location` (`location_id`),
  KEY `idx_txgl_biz_loc_status` (`business_id`, `location_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `tax_group_taxes` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `tax_group_id`  INT       NOT NULL,
  `tax_id`        INT       NOT NULL,
  `display_order` INT       NOT NULL DEFAULT 0,
  `created_at`    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_tax_group_tax` (`tax_group_id`, `tax_id`),
  KEY `idx_tgt_tax` (`tax_id`),
  CONSTRAINT `fk_tgt_group` FOREIGN KEY (`tax_group_id`) REFERENCES `tax_groups` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_tgt_tax` FOREIGN KEY (`tax_id`) REFERENCES `taxes` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `payment_methods` (
  `id`           INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`  VARCHAR(50)  NOT NULL DEFAULT '100',
  `name`         VARCHAR(100) NOT NULL,
  `code`         VARCHAR(50)  NOT NULL,
  `is_permanent` TINYINT(1)   NOT NULL DEFAULT 0,
  `created_at`   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_pm_biz_name` (`business_id`, `name`),
  UNIQUE KEY `uq_pm_biz_code` (`business_id`, `code`),
  KEY `idx_payment_methods_biz` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `payment_method_locations` (
  `id`                INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`       VARCHAR(50) NOT NULL,
  `payment_method_id` INT         NOT NULL,
  `location_id`       INT         NOT NULL,
  `is_enabled`        TINYINT(1)  NULL DEFAULT NULL,
  `display_order`     INT         NULL DEFAULT NULL,
  `available_in`      VARCHAR(30) NULL DEFAULT NULL,
  `created_at`        TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`        TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_pml_loc` (`payment_method_id`, `location_id`),
  KEY `idx_pml_biz_loc` (`business_id`, `location_id`, `payment_method_id`),
  KEY `idx_pml_location` (`location_id`),
  KEY `idx_pml_biz_loc_enabled` (`business_id`, `location_id`, `is_enabled`, `available_in`, `display_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `coupons` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(16)  NOT NULL DEFAULT '100',
  `coupon_name` VARCHAR(150) NOT NULL,
  `coupon_code` VARCHAR(64)  NOT NULL,
  `coupon_type` ENUM('Discount', 'Promo Code', 'Voucher') NOT NULL,
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_business_coupon_code` (`business_id`, `coupon_code`),
  KEY `idx_coupons_business_id` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `coupon_locations` (
  `id`                  INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`         VARCHAR(50)    NOT NULL,
  `coupon_id`           INT            NOT NULL,
  `location_id`         INT            NOT NULL,
  `discount_type`       ENUM('fixed', 'percentage') NULL DEFAULT NULL,
  `discount_value`      DECIMAL(10, 2) NULL DEFAULT NULL,
  `min_purchase_amount` DECIMAL(10, 2) NULL DEFAULT NULL,
  `min_quantity`        INT            NULL DEFAULT NULL,
  `total_quantity`      INT            NULL DEFAULT NULL,
  `redeemed_quantity`   INT            NOT NULL DEFAULT 0,
  `start_date`          DATE           NULL DEFAULT NULL,
  `end_date`            DATE           NULL DEFAULT NULL,
  `start_time`          TIME           NULL DEFAULT NULL,
  `end_time`            TIME           NULL DEFAULT NULL,
  `status`              ENUM('Active', 'Inactive') NULL DEFAULT NULL,
  `created_at`          TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`          TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_cpl_loc` (`coupon_id`, `location_id`),
  KEY `idx_cpl_biz_loc` (`business_id`, `location_id`, `coupon_id`),
  KEY `idx_cpl_location` (`location_id`),
  KEY `idx_cpl_biz_loc_status_dates` (`business_id`, `location_id`, `status`, `start_date`, `end_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `sales_commission_configs` (
  `id`                      INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`             VARCHAR(50)    NOT NULL,
  `location_id`             INT            NOT NULL DEFAULT 0,
  `is_commission_enabled`   TINYINT(1)     NOT NULL DEFAULT 0,
  `commission_type`         ENUM('None', 'Fixed', 'Percentage') NOT NULL DEFAULT 'None',
  `minimum_order_amount`    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `fixed_commission_amount` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `commission_percentage`   DECIMAL(5, 2)  NOT NULL DEFAULT 0.00,
  `status`                  ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  `created_at`              TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`              TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_scc_biz_loc` (`business_id`, `location_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `commission_groups` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)  NOT NULL,
  `name`        VARCHAR(150) NOT NULL,
  `target_type` ENUM('Product', 'Category') NOT NULL,
  `is_deleted`  TINYINT(1)   NOT NULL DEFAULT 0,
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_cg_biz_del` (`business_id`, `is_deleted`, `target_type`),
  KEY `idx_cg_biz_name` (`business_id`, `name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `commission_group_locations` (
  `id`                   INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`          VARCHAR(50)    NOT NULL,
  `commission_group_id`  INT            NOT NULL,
  `location_id`          INT            NOT NULL,
  `commission_type`      ENUM('Fixed', 'Percentage') NULL DEFAULT NULL,
  `minimum_units`        INT            NULL DEFAULT NULL,
  `minimum_order_amount` DECIMAL(10, 2) NULL DEFAULT NULL,
  `commission_value`     DECIMAL(10, 2) NULL DEFAULT NULL,
  `status`               ENUM('Active', 'Inactive') NULL DEFAULT NULL,
  `created_at`           TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`           TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_cgl_loc` (`commission_group_id`, `location_id`),
  KEY `idx_cgl_biz_loc` (`business_id`, `location_id`, `commission_group_id`),
  KEY `idx_cgl_location` (`location_id`),
  KEY `idx_cgl_biz_loc_status` (`business_id`, `location_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `commission_group_products` (
  `id`                  INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`         VARCHAR(50) NOT NULL,
  `commission_group_id` INT         NOT NULL,
  `product_id`          INT         NOT NULL,
  `created_at`          TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_cgp_group_product` (`commission_group_id`, `product_id`),
  KEY `idx_cgp_biz_prod` (`business_id`, `product_id`),
  KEY `idx_cgp_biz_group` (`business_id`, `commission_group_id`),
  CONSTRAINT `fk_cgp_group` FOREIGN KEY (`commission_group_id`) REFERENCES `commission_groups` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_cgp_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `commission_group_categories` (
  `id`                  INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`         VARCHAR(50) NOT NULL,
  `commission_group_id` INT         NOT NULL,
  `category_id`         INT         NOT NULL,
  `created_at`          TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_cgc_group_category` (`commission_group_id`, `category_id`),
  KEY `idx_cgc_biz_cat` (`business_id`, `category_id`),
  KEY `idx_cgc_biz_group` (`business_id`, `commission_group_id`),
  CONSTRAINT `fk_cgc_group` FOREIGN KEY (`commission_group_id`) REFERENCES `commission_groups` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_cgc_category` FOREIGN KEY (`category_id`) REFERENCES `categories` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `user_commission_groups` (
  `id`                  INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`         VARCHAR(50) NOT NULL,
  `user_id`             INT         NOT NULL,
  `commission_group_id` INT         NOT NULL,
  `created_at`          TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_ucg_user_group` (`user_id`, `commission_group_id`),
  KEY `idx_ucg_biz_user` (`business_id`, `user_id`),
  KEY `idx_ucg_biz_group` (`business_id`, `commission_group_id`),
  CONSTRAINT `fk_ucg_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_ucg_group` FOREIGN KEY (`commission_group_id`) REFERENCES `commission_groups` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `printer_groups` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)  NOT NULL DEFAULT '100',
  `name`        VARCHAR(150) NOT NULL,
  `description` VARCHAR(255) NULL,
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_printer_groups_biz` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `printer_group_locations` (
  `id`               INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`      VARCHAR(50) NOT NULL,
  `printer_group_id` INT         NOT NULL,
  `location_id`      INT         NOT NULL,
  `assignment_type`  ENUM('Category', 'Product') NULL DEFAULT NULL,
  `category_ids`     LONGTEXT    NULL DEFAULT NULL,
  `product_ids`      LONGTEXT    NULL DEFAULT NULL,
  `created_at`       TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`       TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_pgl_loc` (`printer_group_id`, `location_id`),
  KEY `idx_pgl_biz_loc` (`business_id`, `location_id`, `printer_group_id`),
  KEY `idx_pgl_location` (`location_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `printers` (
  `id`                      INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`             VARCHAR(50)  NOT NULL DEFAULT '100',
  `location_id`             INT          NOT NULL DEFAULT 0,
  `printer_name`            VARCHAR(150) NOT NULL,
  `connection_type`         VARCHAR(30)  NOT NULL DEFAULT 'lan',
  `ip_address`              VARCHAR(100) NOT NULL,
  `port`                    INT          NOT NULL DEFAULT 9100,
  `paper_size`              VARCHAR(20)  NOT NULL DEFAULT 'mm80',
  `is_enabled`              TINYINT(1)   NOT NULL DEFAULT 1,
  `is_default`              TINYINT(1)   NOT NULL DEFAULT 0,
  `order_receipt_enabled`   TINYINT(1)   NOT NULL DEFAULT 1,
  `kitchen_receipt_enabled` TINYINT(1)   NOT NULL DEFAULT 1,
  `print_reports`           TINYINT(1)   NOT NULL DEFAULT 0,
  `store_logo_path`         TEXT         NULL,
  `addr_line1`              VARCHAR(255) NULL,
  `addr_line2`              VARCHAR(255) NULL,
  `addr_line3`              VARCHAR(255) NULL,
  `addr_line4`              VARCHAR(255) NULL,
  `phone_number`            VARCHAR(50)  NULL,
  `business_name`           VARCHAR(255) NULL,
  `printer_group_id`        INT          NULL,
  `printer_group_ids`       JSON         NULL,
  `created_at`              TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`              TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_location_lan_ip_port` (`business_id`, `location_id`, `ip_address`, `port`),
  KEY `idx_printers_business` (`business_id`),
  KEY `idx_printers_biz_loc` (`business_id`, `location_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `smart_order_images` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)  NULL,
  `image_type`  ENUM('landing', 'banner', 'logo') NOT NULL,
  `image_url`   VARCHAR(500) NOT NULL,
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_soi_business` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `smart_order_image_locations` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`   VARCHAR(50)  NOT NULL,
  `image_id`      INT          NOT NULL,
  `location_id`   INT          NOT NULL,
  `title`         VARCHAR(255) NULL DEFAULT NULL,
  `is_active`     TINYINT(1)   NULL DEFAULT NULL,
  `display_order` INT          NULL DEFAULT NULL,
  `created_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_soil_loc` (`image_id`, `location_id`),
  KEY `idx_soil_biz_loc` (`business_id`, `location_id`, `image_id`),
  KEY `idx_soil_location` (`location_id`),
  KEY `idx_soil_biz_loc_active` (`business_id`, `location_id`, `is_active`, `display_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `floors` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`   VARCHAR(50)  NOT NULL DEFAULT '100',
  `location_id`   INT          NOT NULL DEFAULT 0,
  `name`          VARCHAR(100) NOT NULL,
  `canvas_width`  INT          NOT NULL DEFAULT 1200,
  `canvas_height` INT          NOT NULL DEFAULT 800,
  `created_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_floors_loc_name` (`business_id`, `location_id`, `name`),
  KEY `idx_floors_biz` (`business_id`),
  KEY `idx_floors_biz_loc` (`business_id`, `location_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `tables` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)  NULL,
  `location_id` INT          NULL,
  `floor_id`    INT          NOT NULL,
  `table_name`  VARCHAR(100) NOT NULL,
  `shape`       ENUM('Square', 'Rectangle', 'Circle') NOT NULL DEFAULT 'Square',
  `status`      ENUM('Available', 'Reserved') NOT NULL DEFAULT 'Available',
  `pax`         INT          NOT NULL DEFAULT 0,
  `position_x`  DOUBLE       NOT NULL DEFAULT 0.0,
  `position_y`  DOUBLE       NOT NULL DEFAULT 0.0,
  `width`       DOUBLE       NOT NULL DEFAULT 100.0,
  `height`      DOUBLE       NOT NULL DEFAULT 100.0,
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_tables_floor` (`floor_id`),
  KEY `idx_tables_business` (`business_id`),
  KEY `idx_tables_biz_loc_floor` (`business_id`, `location_id`, `floor_id`),
  CONSTRAINT `fk_tables_floor` FOREIGN KEY (`floor_id`) REFERENCES `floors` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `dynamic_qr_tokens` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `token`       VARCHAR(128) NOT NULL,
  `business_id` VARCHAR(50)  NOT NULL,
  `location_id` INT          NULL,
  `table_id`    INT          NOT NULL,
  `order_id`    INT          NULL,
  `status`      ENUM('Active', 'Expired') NOT NULL DEFAULT 'Active',
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expired_at`  DATETIME     NULL,
  UNIQUE KEY `uq_dqr_token` (`token`),
  KEY `idx_dqr_token` (`token`),
  KEY `idx_dqr_biz_table` (`business_id`, `table_id`, `status`),
  KEY `idx_dqr_order` (`order_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- ============================================================================
-- 5. CASH REGISTER SHIFTS, ORDERS, TRANSACTIONS, PAYMENTS, REFUNDS & KITCHEN
-- ============================================================================

CREATE TABLE IF NOT EXISTS `cash_shifts` (
  `id`                 INT AUTO_INCREMENT PRIMARY KEY,
  `shift_number`       VARCHAR(50)    NOT NULL,
  `client_shift_uuid`  VARCHAR(64)    NULL,
  `business_id`        CHAR(3)        NOT NULL DEFAULT '100',
  `location_id`        INT            NULL,
  `terminal_id`        INT            NOT NULL,
  `terminal_name`      VARCHAR(100)   NOT NULL,
  `terminal_type`      VARCHAR(20)    NOT NULL DEFAULT 'Primary',
  `opened_by_user_id`  INT            NOT NULL,
  `opened_by_username` VARCHAR(100)   NOT NULL,
  `closed_by_user_id`  INT            NULL,
  `closed_by_username` VARCHAR(100)   NULL,
  `status`             ENUM('Open', 'Closed') NOT NULL DEFAULT 'Open',
  `opened_at`          TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `closed_at`          TIMESTAMP      NULL,
  `opening_float`      DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `total_cash_in`      DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `total_cash_out`     DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `total_cash_sales`   DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `total_cash_refunds` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `total_card_sales`   DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `total_upi_sales`    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `total_other_sales`  DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `expected_cash`      DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `actual_cash`        DECIMAL(10, 2) NULL,
  `discrepancy`        DECIMAL(10, 2) NULL,
  `denominations_json` LONGTEXT       NULL,
  `opening_notes`      TEXT           NULL,
  `closing_notes`      TEXT           NULL,
  `is_offline_synced`  TINYINT(1)     NOT NULL DEFAULT 0,
  `created_at`         TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`         TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_cash_shifts_number` (`shift_number`),
  UNIQUE KEY `uniq_cs_biz_client_uuid` (`business_id`, `client_shift_uuid`),
  KEY `idx_cash_shifts_biz_status` (`business_id`, `status`),
  KEY `idx_cash_shifts_term_status` (`terminal_id`, `status`),
  KEY `idx_cash_shifts_dates` (`business_id`, `opened_at`, `closed_at`),
  KEY `idx_business_status` (`business_id`, `status`),
  KEY `idx_cash_shifts_business_id` (`business_id`),
  KEY `idx_cs_biz_loc_status` (`business_id`, `location_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `cash_float_transactions` (
  `id`               INT AUTO_INCREMENT PRIMARY KEY,
  `shift_id`         INT            NOT NULL,
  `client_tx_uuid`   VARCHAR(64)    NULL,
  `business_id`      CHAR(3)        NOT NULL DEFAULT '100',
  `location_id`      INT            NULL,
  `terminal_id`      INT            NOT NULL,
  `transaction_type` ENUM('Opening Float', 'Cash In', 'Cash Out', 'Safe Drop', 'No Sale', 'Closing Count') NOT NULL,
  `amount`           DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `reason`           VARCHAR(255)   NOT NULL,
  `notes`            TEXT           NULL,
  `user_id`          INT            NOT NULL,
  `username`         VARCHAR(100)   NOT NULL,
  `created_at`       TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uniq_cft_biz_client_uuid` (`business_id`, `client_tx_uuid`),
  KEY `idx_cft_shift` (`shift_id`),
  KEY `idx_cft_biz_date` (`business_id`, `created_at`),
  KEY `idx_cft_business_id` (`business_id`),
  KEY `idx_cft_biz_created` (`business_id`, `created_at`),
  KEY `idx_cft_biz_loc_created` (`business_id`, `location_id`, `created_at`),
  CONSTRAINT `fk_cft_shift` FOREIGN KEY (`shift_id`) REFERENCES `cash_shifts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `orders` (
  `id`                        INT AUTO_INCREMENT PRIMARY KEY,
  `order_number`              VARCHAR(50)    NOT NULL,
  `business_id`               VARCHAR(50)    NULL DEFAULT '100',
  `location_id`               INT            NULL,
  `subtotal`                  DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `discount_type`             ENUM('none', 'fixed', 'percentage') NULL DEFAULT 'none',
  `discount_value`            DECIMAL(10, 2) NULL DEFAULT 0.00,
  `discount_amount`           DECIMAL(10, 2) NULL DEFAULT 0.00,
  `tax_group_id`              INT            NULL DEFAULT NULL,
  `tax_group_name`            VARCHAR(120)   NULL DEFAULT NULL,
  `tax_percentage`            DECIMAL(5, 2)  NULL DEFAULT 5.00,
  `tax_amount`                DECIMAL(10, 2) NULL DEFAULT 0.00,
  `tax_breakdown`             JSON           NULL DEFAULT NULL,
  `grand_total`               DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `original_amount`           DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `round_off_amount`          DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `payable_amount`            DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `round_off_enabled`         TINYINT(1)     NULL DEFAULT NULL,
  `round_off_type`            VARCHAR(30)    NULL DEFAULT NULL,
  `round_off_value`           DECIMAL(10, 2) NULL DEFAULT NULL,
  `applied_coupon_id`         INT            NULL,
  `applied_coupon_code`       VARCHAR(64)    NULL,
  `coupon_discount_amount`    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `coupon_before_gst_amount`  DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `coupon_after_gst_amount`   DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `coupon_deduction_mode`     VARCHAR(32)    NULL,
  `applied_coupons_json`      JSON           NULL,
  `payment_status`            ENUM('Paid', 'Pending', 'Cancelled') NULL DEFAULT 'Paid',
  `order_status`              ENUM('Pending', 'KitchenIn', 'Completed', 'Cancelled') NOT NULL DEFAULT 'Pending',
  `floor_id`                  INT            NULL,
  `floor_name`                VARCHAR(100)   NULL,
  `table_id`                  INT            NULL,
  `table_name`                VARCHAR(100)   NULL,
  `pax`                       INT            NOT NULL DEFAULT 1,
  `order_type`                ENUM('QuickSale', 'DineIn', 'Delivery') NOT NULL DEFAULT 'QuickSale',
  `order_source`              VARCHAR(50)    NOT NULL DEFAULT 'POS',
  `customer_id`               INT            NULL,
  `payment_method`            VARCHAR(100)   NOT NULL DEFAULT 'Cash',
  `split_payments`            JSON           NULL,
  `terminal_id`               INT            NULL,
  `terminal_name`             VARCHAR(100)   NULL,
  `terminal_type`             VARCHAR(20)    NULL,
  `user_id`                   INT            NULL,
  `username`                  VARCHAR(100)   NULL,
  `cash_shift_id`             INT            NULL,
  `kitchen_printed_at`        DATETIME       NULL,
  `refund_status`             ENUM('No Refund', 'Partially Refunded', 'Fully Refunded') NOT NULL DEFAULT 'No Refund',
  `total_refunded_amount`     DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_subtotal`         DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_discount_amount`  DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_coupon_amount`    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_tax_amount`       DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_tax_breakdown`    JSON           NULL DEFAULT NULL,
  `refunded_round_off_amount` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `commission_type`           VARCHAR(32)    NULL DEFAULT NULL,
  `commission_percentage`     DECIMAL(5, 2)  NULL DEFAULT NULL,
  `commission_amount`         DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `commission_calculated_at`  TIMESTAMP      NULL DEFAULT NULL,
  `delivery_order_id`         INT            NULL,
  `delivery_partner_id`       INT            NULL,
  `delivery_fee`              DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `delivery_address`          TEXT           NULL,
  `client_order_uuid`         VARCHAR(64)    NULL,
  `offline_order_number`      VARCHAR(50)    NULL,
  `offline_created_at`        DATETIME       NULL,
  `synced_at`                 DATETIME       NULL,
  `is_offline_synced`         TINYINT(1)     NOT NULL DEFAULT 0,
  `notes`                     TEXT           NULL,
  `revision_number`           INT            NOT NULL DEFAULT 1,
  `last_terminal_id`          INT            NULL,
  `last_terminal_name`        VARCHAR(100)   NULL,
  `created_at`                TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_orders_order_number` (`order_number`),
  UNIQUE KEY `uq_orders_delivery_order_id` (`delivery_order_id`),
  UNIQUE KEY `uniq_orders_biz_client_uuid` (`business_id`, `client_order_uuid`),
  KEY `idx_orders_created_at` (`created_at`),
  KEY `idx_orders_terminal` (`terminal_id`),
  KEY `idx_orders_user` (`user_id`),
  KEY `idx_orders_source` (`order_source`),
  KEY `idx_orders_customer_id` (`customer_id`),
  KEY `idx_orders_customer_biz_id` (`customer_id`, `business_id`, `id`),
  KEY `idx_orders_status_created` (`order_status`, `created_at`),
  KEY `idx_orders_business_created` (`business_id`, `created_at`),
  KEY `idx_orders_payment_created` (`payment_method`, `created_at`),
  KEY `idx_orders_type_created` (`order_type`, `created_at`),
  KEY `idx_orders_refund_status` (`refund_status`),
  KEY `idx_orders_biz_status_created` (`business_id`, `order_status`, `created_at`),
  KEY `idx_orders_biz_status_created_id` (`business_id`, `order_status`, `created_at`, `id`),
  KEY `idx_orders_cash_shift` (`cash_shift_id`),
  KEY `idx_orders_applied_coupon` (`applied_coupon_id`),
  KEY `idx_orders_business_id` (`business_id`),
  KEY `idx_orders_biz_comm_user` (`business_id`, `user_id`, `order_status`),
  KEY `idx_orders_biz_loc_status_created` (`business_id`, `location_id`, `order_status`, `created_at`),
  CONSTRAINT `fk_orders_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- Active/in-progress orders table (column-for-column mirror of `orders`)
CREATE TABLE IF NOT EXISTS `transactions` (
  `id`                        INT AUTO_INCREMENT PRIMARY KEY,
  `order_number`              VARCHAR(50)    NOT NULL,
  `business_id`               VARCHAR(50)    NULL DEFAULT '100',
  `location_id`               INT            NULL,
  `subtotal`                  DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `discount_type`             ENUM('none', 'fixed', 'percentage') NULL DEFAULT 'none',
  `discount_value`            DECIMAL(10, 2) NULL DEFAULT 0.00,
  `discount_amount`           DECIMAL(10, 2) NULL DEFAULT 0.00,
  `tax_group_id`              INT            NULL DEFAULT NULL,
  `tax_group_name`            VARCHAR(120)   NULL DEFAULT NULL,
  `tax_percentage`            DECIMAL(5, 2)  NULL DEFAULT 5.00,
  `tax_amount`                DECIMAL(10, 2) NULL DEFAULT 0.00,
  `tax_breakdown`             JSON           NULL DEFAULT NULL,
  `grand_total`               DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `original_amount`           DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `round_off_amount`          DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `payable_amount`            DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `round_off_enabled`         TINYINT(1)     NULL DEFAULT NULL,
  `round_off_type`            VARCHAR(30)    NULL DEFAULT NULL,
  `round_off_value`           DECIMAL(10, 2) NULL DEFAULT NULL,
  `applied_coupon_id`         INT            NULL,
  `applied_coupon_code`       VARCHAR(64)    NULL,
  `coupon_discount_amount`    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `coupon_before_gst_amount`  DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `coupon_after_gst_amount`   DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `coupon_deduction_mode`     VARCHAR(32)    NULL,
  `applied_coupons_json`      JSON           NULL,
  `payment_status`            ENUM('Paid', 'Pending', 'Cancelled') NULL DEFAULT 'Paid',
  `order_status`              ENUM('Pending', 'KitchenIn', 'Completed', 'Cancelled') NOT NULL DEFAULT 'Pending',
  `floor_id`                  INT            NULL,
  `floor_name`                VARCHAR(100)   NULL,
  `table_id`                  INT            NULL,
  `table_name`                VARCHAR(100)   NULL,
  `pax`                       INT            NOT NULL DEFAULT 1,
  `order_type`                ENUM('QuickSale', 'DineIn', 'Delivery') NOT NULL DEFAULT 'QuickSale',
  `order_source`              VARCHAR(50)    NOT NULL DEFAULT 'POS',
  `customer_id`               INT            NULL,
  `payment_method`            VARCHAR(100)   NOT NULL DEFAULT 'Cash',
  `split_payments`            JSON           NULL,
  `terminal_id`               INT            NULL,
  `terminal_name`             VARCHAR(100)   NULL,
  `terminal_type`             VARCHAR(20)    NULL,
  `user_id`                   INT            NULL,
  `username`                  VARCHAR(100)   NULL,
  `cash_shift_id`             INT            NULL,
  `kitchen_printed_at`        DATETIME       NULL,
  `refund_status`             ENUM('No Refund', 'Partially Refunded', 'Fully Refunded') NOT NULL DEFAULT 'No Refund',
  `total_refunded_amount`     DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_subtotal`         DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_discount_amount`  DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_coupon_amount`    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_tax_amount`       DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_tax_breakdown`    JSON           NULL DEFAULT NULL,
  `refunded_round_off_amount` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `commission_type`           VARCHAR(32)    NULL DEFAULT NULL,
  `commission_percentage`     DECIMAL(5, 2)  NULL DEFAULT NULL,
  `commission_amount`         DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `commission_calculated_at`  TIMESTAMP      NULL DEFAULT NULL,
  `delivery_order_id`         INT            NULL,
  `delivery_partner_id`       INT            NULL,
  `delivery_fee`              DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `delivery_address`          TEXT           NULL,
  `client_order_uuid`         VARCHAR(64)    NULL,
  `offline_order_number`      VARCHAR(50)    NULL,
  `offline_created_at`        DATETIME       NULL,
  `synced_at`                 DATETIME       NULL,
  `is_offline_synced`         TINYINT(1)     NOT NULL DEFAULT 0,
  `notes`                     TEXT           NULL,
  `revision_number`           INT            NOT NULL DEFAULT 1,
  `last_terminal_id`          INT            NULL,
  `last_terminal_name`        VARCHAR(100)   NULL,
  `created_at`                TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_tx_order_number` (`order_number`),
  UNIQUE KEY `uniq_tx_biz_client_uuid` (`business_id`, `client_order_uuid`),
  KEY `idx_tx_created_at` (`created_at`),
  KEY `idx_tx_terminal` (`terminal_id`),
  KEY `idx_tx_user` (`user_id`),
  KEY `idx_tx_customer_id` (`customer_id`),
  KEY `idx_tx_business_id` (`business_id`),
  KEY `idx_transactions_biz_comm_user` (`business_id`, `user_id`, `order_status`),
  KEY `idx_tx_biz_loc_status_created` (`business_id`, `location_id`, `order_status`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `order_items` (
  `id`                     INT AUTO_INCREMENT PRIMARY KEY,
  `order_id`               INT            NOT NULL,
  `business_id`            VARCHAR(50)    NULL,
  `location_id`            INT            NULL,
  `product_id`             INT            NULL,
  `variation_id`           INT            NULL DEFAULT NULL,
  `variation_sku`          VARCHAR(64)    NULL DEFAULT NULL,
  `variation_barcode`      VARCHAR(64)    NULL DEFAULT NULL,
  `variation_label`        VARCHAR(255)   NULL DEFAULT NULL,
  `variation_options_json` JSON           NULL DEFAULT NULL,
  `product_name`           TEXT           NOT NULL,
  `product_type`           ENUM('normal', 'modifier', 'combo') NULL DEFAULT 'normal',
  `base_price`             DECIMAL(10, 2) NULL DEFAULT NULL,
  `modifiers_total`        DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `combo_items_json`       LONGTEXT       NULL,
  `quantity`               INT            NOT NULL DEFAULT 1,
  `refunded_quantity`      INT            NOT NULL DEFAULT 0,
  `restored_quantity`      INT            NOT NULL DEFAULT 0,
  `price`                  DECIMAL(10, 2) NOT NULL,
  `total`                  DECIMAL(10, 2) NOT NULL,
  `tax_breakdown`          JSON           NULL DEFAULT NULL,
  `refunded_tax_amount`    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refunded_tax_breakdown` JSON           NULL DEFAULT NULL,
  `notes`                  TEXT           NULL,
  KEY `idx_order_items_order` (`order_id`),
  KEY `idx_order_items_order_id` (`order_id`, `id`),
  KEY `idx_oi_loc_order` (`location_id`, `order_id`),
  KEY `idx_order_items_product` (`product_id`),
  KEY `idx_order_items_variation` (`variation_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `order_item_modifiers` (
  `id`                     INT AUTO_INCREMENT PRIMARY KEY,
  `order_id`               INT            NOT NULL,
  `order_item_id`          INT            NOT NULL,
  `business_id`            VARCHAR(50)    NOT NULL,
  `location_id`            INT            NULL,
  `parent_product_id`      INT            NULL,
  `included_product_id`    INT            NULL,
  `included_product_name`  VARCHAR(150)   NULL,
  `included_product_price` DECIMAL(10, 2) NULL,
  `modifier_set_id`        INT            NULL,
  `modifier_set_name`      VARCHAR(150)   NULL,
  `modifier_id`            INT            NULL,
  `modifier_name`          VARCHAR(150)   NOT NULL,
  `unit_price`             DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `quantity`               INT            NOT NULL DEFAULT 1,
  `total_quantity`         INT            NOT NULL DEFAULT 1,
  `total_price`            DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `created_at`             TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_oim_order` (`order_id`),
  KEY `idx_oim_order_item` (`order_item_id`),
  KEY `idx_oim_biz_order` (`business_id`, `order_id`),
  CONSTRAINT `fk_oim_order_item` FOREIGN KEY (`order_item_id`) REFERENCES `order_items` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_oim_modifier_set` FOREIGN KEY (`modifier_set_id`) REFERENCES `modifier_sets` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_oim_modifier` FOREIGN KEY (`modifier_id`) REFERENCES `modifiers` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `order_payments` (
  `id`               INT AUTO_INCREMENT PRIMARY KEY,
  `order_id`         INT            NOT NULL,
  `order_number`     VARCHAR(50)    NOT NULL,
  `business_id`      VARCHAR(50)    NOT NULL DEFAULT '100',
  `location_id`      INT            NULL,
  `cash_shift_id`    INT            NULL,
  `terminal_id`      INT            NULL,
  `payment_method`   VARCHAR(100)   NOT NULL,
  `amount`           DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `reference_number` VARCHAR(100)   NULL,
  `created_at`       TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_order_payments_order` (`order_id`),
  KEY `idx_order_payments_ord_num` (`order_number`),
  KEY `idx_order_payments_shift` (`cash_shift_id`),
  KEY `idx_order_payments_terminal` (`terminal_id`),
  KEY `idx_order_payments_method` (`payment_method`),
  KEY `idx_order_payments_business_created` (`business_id`, `created_at`),
  KEY `idx_op_biz_loc_created` (`business_id`, `location_id`, `created_at`),
  CONSTRAINT `fk_order_payments_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `sales_coupon_details` (
  `id`                     INT AUTO_INCREMENT PRIMARY KEY,
  `sale_id`                INT            NOT NULL,
  `coupon_id`              INT            NULL,
  `business_id`            VARCHAR(16)    NOT NULL DEFAULT '100',
  `location_id`            INT            NULL,
  `coupon_name`            VARCHAR(150)   NOT NULL,
  `coupon_code`            VARCHAR(64)    NOT NULL,
  `coupon_type`            ENUM('Discount', 'Promo Code', 'Voucher') NOT NULL,
  `discount_type`          ENUM('fixed', 'percentage') NOT NULL,
  `coupon_value`           DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `quantity`               INT            NOT NULL DEFAULT 1,
  `unit_discount_amount`   DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `actual_discount_amount` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `applied_at`             DATETIME       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_scd_sale` (`sale_id`),
  KEY `idx_scd_coupon` (`coupon_id`),
  KEY `idx_scd_biz_applied` (`business_id`, `applied_at`),
  CONSTRAINT `fk_scd_sale` FOREIGN KEY (`sale_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_scd_coupon` FOREIGN KEY (`coupon_id`) REFERENCES `coupons` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `order_commissions` (
  `id`                   INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`          VARCHAR(50)    NOT NULL,
  `location_id`          INT            NULL,
  `order_id`             INT            NOT NULL,
  `order_item_id`        INT            NULL DEFAULT NULL,
  `user_id`              INT            NULL DEFAULT NULL,
  `username`             VARCHAR(150)   NULL DEFAULT NULL,
  `product_id`           INT            NULL DEFAULT NULL,
  `product_name`         VARCHAR(255)   NULL DEFAULT NULL,
  `category_id`          INT            NULL DEFAULT NULL,
  `category_name`        VARCHAR(150)   NULL DEFAULT NULL,
  `commission_group_id`  INT            NULL DEFAULT NULL,
  `group_name`           VARCHAR(150)   NULL DEFAULT NULL,
  `rule_source`          ENUM('product_group', 'category_group', 'staff_user', 'business_config') NOT NULL,
  `commission_type`      ENUM('Fixed', 'Percentage') NOT NULL,
  `minimum_order_amount` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `minimum_units`        INT            NOT NULL DEFAULT 0,
  `configured_value`     DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `eligible_units`       INT            NOT NULL DEFAULT 0,
  `eligible_amount`      DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `commission_amount`    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `created_at`           TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_oc_biz_user_date` (`business_id`, `user_id`, `created_at`),
  KEY `idx_oc_biz_order` (`business_id`, `order_id`),
  KEY `idx_oc_biz_source` (`business_id`, `rule_source`, `commission_type`),
  KEY `idx_oc_biz_loc_user_date` (`business_id`, `location_id`, `user_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `order_refunds` (
  `id`                      INT AUTO_INCREMENT PRIMARY KEY,
  `refund_number`           VARCHAR(50)    NOT NULL,
  `order_id`                INT            NOT NULL,
  `business_id`             CHAR(3)        NOT NULL DEFAULT '100',
  `location_id`             INT            NULL,
  `customer_id`             INT            NULL DEFAULT NULL,
  `cash_shift_id`           INT            NULL,
  `refund_type`             ENUM('Partial', 'Full') NOT NULL DEFAULT 'Partial',
  `refund_subtotal`         DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refund_discount_amount`  DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refund_coupon_amount`    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refund_taxable_subtotal` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refund_tax_amount`       DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refund_tax_breakdown`    JSON           NULL DEFAULT NULL,
  `refund_round_off_amount` DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refund_total_incl_gst`   DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refund_total_amount`     DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refund_reason`           VARCHAR(255)   NOT NULL,
  `refund_payment_method`   VARCHAR(100)   NOT NULL DEFAULT 'Cash',
  `refund_breakdown`        JSON           NULL DEFAULT NULL,
  `refund_status`           ENUM('Completed', 'Cancelled') NOT NULL DEFAULT 'Completed',
  `terminal_id`             INT            NULL,
  `terminal_name`           VARCHAR(100)   NULL,
  `terminal_type`           VARCHAR(20)    NULL,
  `user_id`                 INT            NULL,
  `username`                VARCHAR(100)   NULL,
  `notes`                   TEXT           NULL,
  `items`                   LONGTEXT       NOT NULL,
  `created_at`              TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_order_refunds_number` (`refund_number`),
  KEY `idx_order_refunds_order` (`order_id`),
  KEY `idx_order_refunds_biz_date` (`business_id`, `created_at`),
  KEY `idx_order_refunds_biz_status_created` (`business_id`, `refund_status`, `created_at`),
  KEY `idx_order_refunds_customer` (`customer_id`),
  KEY `idx_refunds_cash_shift` (`cash_shift_id`),
  KEY `idx_order_refunds_business_id` (`business_id`),
  KEY `idx_or_biz_loc_status_created` (`business_id`, `location_id`, `refund_status`, `created_at`),
  CONSTRAINT `fk_order_refunds_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `order_refund_payments` (
  `id`                    INT AUTO_INCREMENT PRIMARY KEY,
  `refund_id`             INT            NOT NULL,
  `order_id`              INT            NOT NULL,
  `business_id`           VARCHAR(50)    NOT NULL DEFAULT '100',
  `location_id`           INT            NULL,
  `cash_shift_id`         INT            NULL,
  `terminal_id`           INT            NULL,
  `customer_id`           INT            NULL,
  `source_payment_method` VARCHAR(100)   NOT NULL,
  `refund_method`         VARCHAR(100)   NOT NULL,
  `amount`                DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `refund_status`         ENUM('Completed', 'Cancelled') NOT NULL DEFAULT 'Completed',
  `created_at`            TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_orp_biz_id` (`business_id`, `id`),
  KEY `idx_orp_biz_status_created` (`business_id`, `refund_status`, `created_at`),
  KEY `idx_orp_biz_shift_status` (`business_id`, `cash_shift_id`, `refund_status`),
  KEY `idx_orp_biz_loc_status_created` (`business_id`, `location_id`, `refund_status`, `created_at`),
  KEY `idx_orp_refund` (`refund_id`),
  KEY `idx_orp_order` (`order_id`),
  KEY `idx_orp_shift` (`cash_shift_id`),
  KEY `idx_orp_terminal` (`terminal_id`),
  KEY `idx_orp_customer` (`customer_id`),
  KEY `idx_orp_method` (`refund_method`),
  CONSTRAINT `fk_orp_refund` FOREIGN KEY (`refund_id`) REFERENCES `order_refunds` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `order_kitchen_items` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `order_id`      INT            NOT NULL,
  `location_id`   INT            NULL,
  `item_key`      CHAR(40)       NOT NULL,
  `product_id`    INT            NULL,
  `product_name`  TEXT           NOT NULL,
  `price`         DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `sent_quantity` INT            NOT NULL DEFAULT 0,
  `created_at`    TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uniq_order_kitchen_item` (`order_id`, `item_key`),
  KEY `idx_order_kitchen_order` (`order_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `kitchen_print_batches` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `order_id`    INT         NOT NULL,
  `business_id` VARCHAR(50) NULL,
  `location_id` INT         NULL,
  `terminal_id` INT         NULL,
  `status`      ENUM('Claimed', 'Printed', 'Abandoned') NOT NULL DEFAULT 'Claimed',
  `payload`     LONGTEXT    NOT NULL,
  `created_at`  TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `settled_at`  TIMESTAMP   NULL,
  KEY `idx_kitchen_batch_order` (`order_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `kitchen_tickets` (
  `id`                    INT AUTO_INCREMENT PRIMARY KEY,
  `order_id`              INT          NULL,
  `delivery_order_id`     INT          NULL,
  `order_number`          VARCHAR(50)  NOT NULL,
  `order_type`            ENUM('QuickSale', 'DineIn', 'Delivery') NOT NULL DEFAULT 'QuickSale',
  `business_id`           VARCHAR(50)  NOT NULL,
  `location_id`           INT          NULL,
  `table_id`              INT          NULL,
  `table_name`            VARCHAR(100) NULL,
  `customer_name`         VARCHAR(150) NULL,
  `kitchen_ticket_status` ENUM('KitchenIn', 'Ready', 'Closed') NOT NULL DEFAULT 'KitchenIn',
  `items`                 LONGTEXT     NULL,
  `void_items`            LONGTEXT     NULL,
  `client_order_uuid`     VARCHAR(64)  NULL,
  `client_ticket_uuid`    VARCHAR(64)  NULL,
  `offline_created_at`    DATETIME     NULL,
  `notes`                 TEXT         NULL,
  `created_at`            TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`            TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uniq_kt_order_id` (`order_id`),
  UNIQUE KEY `uniq_kt_delivery_order_id` (`delivery_order_id`),
  UNIQUE KEY `uniq_kt_biz_client_uuid` (`business_id`, `client_order_uuid`),
  UNIQUE KEY `uniq_kt_biz_ticket_uuid` (`business_id`, `client_ticket_uuid`),
  KEY `idx_kitchen_tickets_order` (`order_id`),
  KEY `idx_kitchen_tickets_delivery_order` (`delivery_order_id`),
  KEY `idx_kitchen_tickets_business` (`business_id`),
  KEY `idx_kitchen_tickets_business_id` (`business_id`),
  KEY `idx_kitchen_tickets_status` (`kitchen_ticket_status`),
  KEY `idx_kitchen_tickets_type` (`order_type`),
  KEY `idx_kt_biz_loc_status` (`business_id`, `location_id`, `kitchen_ticket_status`),
  KEY `idx_kt_biz_loc_status_created` (`business_id`, `location_id`, `kitchen_ticket_status`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- ============================================================================
-- 6. FOOD DELIVERY MODULE
-- ============================================================================

CREATE TABLE IF NOT EXISTS `delivery_partners` (
  `id`          INT AUTO_INCREMENT PRIMARY KEY,
  `business_id` VARCHAR(50)  NOT NULL,
  `location_id` INT          NOT NULL,
  `name`        VARCHAR(150) NOT NULL,
  `phone`       VARCHAR(30)  NOT NULL,
  `status`      ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
  `created_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_dp_biz_loc_phone` (`business_id`, `location_id`, `phone`),
  KEY `idx_dp_biz_loc_status` (`business_id`, `location_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `delivery_configurations` (
  `id`             INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`    VARCHAR(50)    NOT NULL,
  `location_id`    INT            NOT NULL,
  `logo_url`       VARCHAR(500)   NULL,
  `delivery_fee`   DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `heading_1`      VARCHAR(150)   NULL DEFAULT 'Fresh Food,',
  `color_1`        VARCHAR(20)    NULL DEFAULT '#111827',
  `heading_2`      VARCHAR(150)   NULL DEFAULT 'Delivered Fast',
  `color_2`        VARCHAR(20)    NULL DEFAULT '#16a34a',
  `product_layout` ENUM('layout_1', 'layout_2') NOT NULL DEFAULT 'layout_1',
  `is_active`      TINYINT(1)     NOT NULL DEFAULT 1,
  `created_at`     TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`     TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_dc_biz_loc` (`business_id`, `location_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `delivery_banners` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `business_id`   VARCHAR(50)  NOT NULL,
  `location_id`   INT          NOT NULL,
  `image_url`     VARCHAR(500) NOT NULL,
  `title`         VARCHAR(150) NULL DEFAULT '',
  `display_order` INT          NOT NULL DEFAULT 0,
  `is_active`     TINYINT(1)   NOT NULL DEFAULT 1,
  `created_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_db_biz_loc_active` (`business_id`, `location_id`, `is_active`, `display_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `delivery_orders` (
  `id`                  INT AUTO_INCREMENT PRIMARY KEY,
  `order_number`        VARCHAR(50)    NOT NULL,
  `business_id`         VARCHAR(50)    NOT NULL,
  `location_id`         INT            NOT NULL,
  `customer_id`         INT            NOT NULL,
  `delivery_partner_id` INT            NULL,
  `main_order_id`       INT            NULL,
  `order_items`         JSON           NOT NULL,
  `subtotal`            DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `delivery_fee`        DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `tax_group_id`        INT            NULL,
  `tax_group_name`      VARCHAR(100)   NULL,
  `tax_percentage`      DECIMAL(5, 2)  NOT NULL DEFAULT 0.00,
  `tax_amount`          DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `tax_breakdown`       JSON           NULL,
  `discount_amount`     DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `round_off_amount`    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `grand_total`         DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  `delivery_address`    TEXT           NOT NULL,
  `customer_latitude`   DECIMAL(10, 7) NULL,
  `customer_longitude`  DECIMAL(10, 7) NULL,
  `notes`               TEXT           NULL,
  `payment_method`      VARCHAR(100)   NOT NULL DEFAULT 'Cash',
  `payment_status`      ENUM('Pending', 'Paid', 'Failed', 'Refunded') NOT NULL DEFAULT 'Pending',
  `delivery_status`     ENUM('Pending', 'Accepted', 'Started', 'OutForDelivery', 'Completed', 'Cancelled') NOT NULL DEFAULT 'Pending',
  `stock_deducted`      TINYINT(1)     NOT NULL DEFAULT 0,
  `stock_restored`      TINYINT(1)     NOT NULL DEFAULT 0,
  `is_scheduled`        TINYINT(1)     NOT NULL DEFAULT 0,
  `scheduled_at`        DATETIME       NULL,
  `assigned_at`         DATETIME       NULL,
  `accepted_at`         DATETIME       NULL,
  `started_at`          DATETIME       NULL,
  `out_for_delivery_at` DATETIME       NULL,
  `completed_at`        DATETIME       NULL,
  `cancelled_at`        DATETIME       NULL,
  `created_at`          TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`          TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_do_order_number_biz` (`business_id`, `order_number`),
  UNIQUE KEY `uq_do_main_order` (`main_order_id`),
  KEY `idx_do_biz_loc_status` (`business_id`, `location_id`, `delivery_status`, `is_scheduled`, `created_at`),
  KEY `idx_do_customer` (`customer_id`, `business_id`, `created_at`),
  KEY `idx_do_partner` (`delivery_partner_id`, `delivery_status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- ============================================================================
-- 7. BACKGROUND REPORT JOBS
-- ============================================================================

CREATE TABLE IF NOT EXISTS `report_jobs` (
  `id`            INT AUTO_INCREMENT PRIMARY KEY,
  `job_id`        VARCHAR(64)  NOT NULL,
  `business_id`   CHAR(3)      NULL,
  `location_id`   INT          NULL,
  `start_date`    DATE         NOT NULL,
  `end_date`      DATE         NOT NULL,
  `status`        ENUM('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED') NOT NULL DEFAULT 'PENDING',
  `progress`      TINYINT      NOT NULL DEFAULT 0,
  `file_name`     VARCHAR(255) NULL,
  `file_path`     TEXT         NULL,
  `summary_data`  LONGTEXT     NULL,
  `error_message` TEXT         NULL,
  `created_at`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `completed_at`  TIMESTAMP    NULL,
  UNIQUE KEY `uq_report_jobs_job_id` (`job_id`),
  KEY `idx_report_jobs_job_id` (`job_id`),
  KEY `idx_report_jobs_status` (`status`),
  KEY `idx_report_jobs_created` (`created_at`),
  KEY `idx_rj_biz_loc_created` (`business_id`, `location_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `report_generation_jobs` (
  `id`                BIGINT AUTO_INCREMENT PRIMARY KEY,
  `sidequest_job_id`  BIGINT           NULL,
  `business_id`       VARCHAR(64)      NOT NULL,
  `location_id`       INT              NULL,
  `user_id`           INT              NULL,
  `generated_by_name` VARCHAR(150)     NULL,
  `report_type`       VARCHAR(64)      NOT NULL DEFAULT 'today',
  `report_name`       VARCHAR(255)     NOT NULL,
  `filters`           JSON             NOT NULL,
  `filter_hash`       VARCHAR(64)      NOT NULL,
  `status`            ENUM('Pending', 'Processing', 'Completed', 'Failed') NOT NULL DEFAULT 'Pending',
  `progress`          TINYINT UNSIGNED NOT NULL DEFAULT 0,
  `file_path`         VARCHAR(500)     NULL,
  `error_message`     TEXT             NULL,
  `created_at`        DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`        DATETIME         NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `completed_at`      DATETIME         NULL,
  KEY `idx_rgj_business_id` (`business_id`),
  KEY `idx_rgj_status` (`status`),
  KEY `idx_rgj_created_at` (`created_at`),
  KEY `idx_rgj_biz_type_created` (`business_id`, `report_type`, `created_at`),
  KEY `idx_rgj_filter_hash` (`filter_hash`),
  KEY `idx_rgj_biz_hash_status` (`business_id`, `filter_hash`, `status`),
  KEY `idx_rgj_biz_loc_created` (`business_id`, `location_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

SET FOREIGN_KEY_CHECKS = 1;
