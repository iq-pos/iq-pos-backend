-- Google Maps & View Location Schema Migration
-- Compatible with MySQL 8+ and MariaDB 10.4+ (also applied idempotently by config/ensureSchema.js)

-- 1. Business / Branch coordinates on locations
ALTER TABLE `locations`
  ADD COLUMN `latitude`          DECIMAL(10, 7) NULL AFTER `country`,
  ADD COLUMN `longitude`         DECIMAL(10, 7) NULL AFTER `latitude`,
  ADD COLUMN `place_id`          VARCHAR(255)   NULL AFTER `longitude`,
  ADD COLUMN `formatted_address` TEXT           NULL AFTER `place_id`;

-- 2. Optional saved customer coordinates on existing customers table
ALTER TABLE `customers`
  ADD COLUMN `latitude`          DECIMAL(10, 7) NULL AFTER `address`,
  ADD COLUMN `longitude`         DECIMAL(10, 7) NULL AFTER `latitude`,
  ADD COLUMN `place_id`          VARCHAR(255)   NULL AFTER `longitude`,
  ADD COLUMN `formatted_address` TEXT           NULL AFTER `place_id`;

-- 3. Coordinate snapshot + cached route metadata on delivery_orders
ALTER TABLE `delivery_orders`
  ADD COLUMN `delivery_latitude`      DECIMAL(10, 7) NULL AFTER `delivery_address`,
  ADD COLUMN `delivery_longitude`     DECIMAL(10, 7) NULL AFTER `delivery_latitude`,
  ADD COLUMN `route_distance_meters`  INT            NULL AFTER `delivery_longitude`,
  ADD COLUMN `route_duration_seconds` INT            NULL AFTER `route_distance_meters`,
  ADD COLUMN `route_polyline`         TEXT           NULL AFTER `route_duration_seconds`,
  ADD COLUMN `route_computed_at`      DATETIME       NULL AFTER `route_polyline`;

-- 4. Delivery partner credentials scoped by (business_id, location_id, phone)
ALTER TABLE `delivery_partners`
  ADD COLUMN `password_hash` VARCHAR(255) NULL AFTER `phone`,
  ADD COLUMN `last_login_at` DATETIME     NULL AFTER `status`;
