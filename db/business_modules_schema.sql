-- Business Module Configuration & Customer Admin Module Activations
-- Super Admin permissions & license fields live in `locations`; Customer Admin toggles live in `pos_modules`.

-- 1. Create pos_modules table for Customer Admin Module Activations
CREATE TABLE IF NOT EXISTS pos_modules (
  id INT AUTO_INCREMENT PRIMARY KEY,
  business_id CHAR(3) NOT NULL UNIQUE,
  module_dine_in TINYINT(1) NOT NULL DEFAULT 0,
  module_quick_sale TINYINT(1) NOT NULL DEFAULT 1,
  module_analytics_dashboard TINYINT(1) NOT NULL DEFAULT 0,
  module_printers TINYINT(1) NOT NULL DEFAULT 0,
  module_barcode TINYINT(1) NOT NULL DEFAULT 0,
  module_email_configuration TINYINT(1) NOT NULL DEFAULT 0,
  module_stock_management TINYINT(1) NOT NULL DEFAULT 0,
  module_smart_ordering TINYINT(1) NOT NULL DEFAULT 0,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pos_modules_business (business_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Default seed: initialize pos_modules for existing businesses
INSERT IGNORE INTO pos_modules (
  business_id,
  module_dine_in,
  module_quick_sale,
  module_analytics_dashboard,
  module_printers,
  module_barcode,
  module_email_configuration,
  module_stock_management,
  module_smart_ordering
)
SELECT business_id, 0, 1, 0, 0, 0, 0, 0, 0
FROM users
WHERE role = 'Admin' AND business_id IS NOT NULL AND business_id != '';
