const fs = require('fs');
const path = require('path');
const db = require('./db');
const { syncLegacyModifiersToProductSet } = require('../utils/modifierHelper');

/**
 * Add a column only when it is missing.
 *
 * `ADD COLUMN IF NOT EXISTS` is MariaDB-only syntax, so the column is looked
 * up in information_schema first — that works on MySQL and MariaDB alike.
 */
async function ensureColumn(table, column, definition) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS cnt
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?
        AND COLUMN_NAME  = ?`,
    [table, column]
  );

  if ((rows[0] && rows[0].cnt) > 0) return false;

  await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
  console.log(`🛠️  Added column ${table}.${column}`);
  return true;
}

/** Widen a string column when existing schemas hold a shorter length. */
async function ensureColumnLength(table, column, targetDefinition, minLength) {
  const [rows] = await db.execute(
    `SELECT CHARACTER_MAXIMUM_LENGTH
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?
        AND COLUMN_NAME  = ?`,
    [table, column]
  );

  if (rows.length === 0) return false;
  const currentLength = Number(rows[0].CHARACTER_MAXIMUM_LENGTH || 0);
  if (currentLength >= minLength) return false;

  await db.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ${targetDefinition}`);
  console.log(`🛠️  Widened column ${table}.${column} (${currentLength} -> ${minLength})`);
  return true;
}

/** Add an index only when it is missing. */
async function ensureIndex(table, indexName, columns) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS cnt
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?
        AND INDEX_NAME   = ?`,
    [table, indexName]
  );

  if ((rows[0] && rows[0].cnt) > 0) return false;

  await db.query(`CREATE INDEX \`${indexName}\` ON \`${table}\` (${columns})`);
  console.log(`🛠️  Added index ${table}.${indexName}`);
  return true;
}

/** Add a unique index only when it is missing. */
async function ensureUniqueIndex(table, indexName, columns) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS cnt
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?
        AND INDEX_NAME   = ?`,
    [table, indexName]
  );

  if ((rows[0] && rows[0].cnt) > 0) return false;

  await db.query(`CREATE UNIQUE INDEX \`${indexName}\` ON \`${table}\` (${columns})`);
  console.log(`🛠️  Added unique index ${table}.${indexName}`);
  return true;
}

/** True when the table already exists in the current database. */
async function tableExists(table) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS cnt
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?`,
    [table]
  );
  return (rows[0] && rows[0].cnt) > 0;
}

/**
 * Drop a single-column UNIQUE index, whatever MySQL happened to name it.
 *
 * A column declared `... UNIQUE` inline gets an index named after the column,
 * but that is a convention rather than a guarantee, so the name is looked up.
 * Multi-column indexes that merely include the column are left alone — only an
 * index whose entire definition is this one column is dropped.
 */
async function dropUniqueIndexOn(table, column) {
  const [rows] = await db.execute(
    `SELECT INDEX_NAME
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?
        AND NON_UNIQUE   = 0
        AND INDEX_NAME  <> 'PRIMARY'
      GROUP BY INDEX_NAME
     HAVING COUNT(*) = 1 AND MAX(COLUMN_NAME) = ?`,
    [table, column]
  );

  for (const row of rows) {
    await db.query(`ALTER TABLE \`${table}\` DROP INDEX \`${row.INDEX_NAME}\``);
    console.log(`🛠️  Dropped unique index ${table}.${row.INDEX_NAME}`);
  }

  return rows.length > 0;
}

/** Make a NOT NULL column nullable, skipping the ALTER when it already is. */
async function ensureNullable(table, column, definition) {
  const [rows] = await db.execute(
    `SELECT IS_NULLABLE
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?
        AND COLUMN_NAME  = ?`,
    [table, column]
  );

  if (rows.length === 0 || rows[0].IS_NULLABLE === 'YES') return false;

  await db.query(
    `ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ${definition} NULL`
  );
  console.log(`🛠️  Made ${table}.${column} nullable`);
  return true;
}

/** Check whether a column exists in a table. */
async function columnExists(table, column) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS cnt
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?
        AND COLUMN_NAME  = ?`,
    [table, column]
  );
  return (rows[0] && rows[0].cnt) > 0;
}

/** Drop a column if it exists. */
async function dropColumn(table, column) {
  if (!(await columnExists(table, column))) return false;
  await db.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
  console.log(`🛠️  Dropped column ${table}.${column}`);
  return true;
}

/** Drop an index by name if it exists. */
async function dropIndex(table, indexName) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS cnt
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?
        AND INDEX_NAME   = ?`,
    [table, indexName]
  );
  if ((rows[0] && rows[0].cnt) === 0) return false;
  await db.query(`ALTER TABLE \`${table}\` DROP INDEX \`${indexName}\``);
  console.log(`🛠️  Dropped index ${table}.${indexName}`);
  return true;
}

/** True when a named index on `table` includes `column`. */
async function indexIncludesColumn(table, indexName, column) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS cnt
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?
        AND INDEX_NAME   = ?
        AND COLUMN_NAME  = ?`,
    [table, indexName, column]
  );
  return (rows[0] && rows[0].cnt) > 0;
}

/** Add a foreign key constraint only when missing. */
async function ensureForeignKey(table, constraintName, definition) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS cnt
       FROM information_schema.TABLE_CONSTRAINTS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME   = ?
        AND CONSTRAINT_NAME = ?
        AND CONSTRAINT_TYPE = 'FOREIGN KEY'`,
    [table, constraintName]
  );
  if ((rows[0] && rows[0].cnt) > 0) return false;
  await db.query(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`${constraintName}\` FOREIGN KEY ${definition}`);
  console.log(`🛠️  Added foreign key ${table}.${constraintName}`);
  return true;
}

/**
 * Everything the Terminal Management Portal needs.
 *
 * Two separate jobs: create the `terminals` table, and widen `users` from the
 * one-row-per-business shape that registration alone required into something
 * that can hold the extra POS users the portal creates.
 */
async function ensureTerminalPortalSchema() {
  try {
    if (!(await tableExists('terminals'))) {
      // `primary_guard` is business_id for Primary rows and NULL for Sub rows,
      // so a UNIQUE index over it permits many Sub terminals but only one
      // Primary per business. The controller checks this too, for the error
      // message; the index is what holds under concurrent writes.
      await db.query(`
        CREATE TABLE terminals (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          business_id   CHAR(3)      NOT NULL,
          terminal_name VARCHAR(100) NOT NULL,
          terminal_code VARCHAR(50)  NOT NULL,
          terminal_type   ENUM('Primary','Sub')     NOT NULL DEFAULT 'Sub',
          status          ENUM('Active','Inactive') NOT NULL DEFAULT 'Active',
          device_id       VARCHAR(191) NULL,
          device_name     VARCHAR(191) NULL,
          pairing_status  ENUM('Unpaired','Paired') NOT NULL DEFAULT 'Unpaired',
          approval_status ENUM('Approved','Pending','Rejected') NOT NULL DEFAULT 'Approved',
          paired_at       DATETIME NULL,
          approved_at     DATETIME NULL,
          approved_by     INT NULL,
          created_by      INT NULL,
          created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                          ON UPDATE CURRENT_TIMESTAMP,
          primary_guard   CHAR(3) GENERATED ALWAYS AS
                          (IF(terminal_type = 'Primary', business_id, NULL)) STORED,
          UNIQUE KEY uq_terminals_business_code (business_id, terminal_code),
          UNIQUE KEY uq_terminals_single_primary (primary_guard),
          KEY idx_terminals_business (business_id),
          KEY idx_terminals_biz_approval (business_id, approval_status),
          KEY idx_terminals_biz_device (business_id, device_id)
        )
      `);
      console.log('🛠️  Created table terminals');
    }

    // A business owns many users now, so business_id can no longer be UNIQUE.
    // The lookup index that replaces it keeps the per-business queries cheap.
    if (await dropUniqueIndexOn('users', 'business_id')) {
      await ensureIndex('users', 'idx_users_business', 'business_id');
    }

    // Portal-created users have no company profile of their own — they inherit
    // the business they were created under. phone keeps its UNIQUE index; MySQL
    // allows any number of NULLs in one, so blank phones do not collide.
    await ensureNullable('users', 'company_name', 'VARCHAR(150)');
    await ensureNullable('users', 'phone', 'VARCHAR(20)');
    await ensureNullable('users', 'industry', 'VARCHAR(100)');

    await ensureColumn(
      'users',
      'updated_at',
      'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'
    );

    // Which terminal and which person rang up each order. Denormalised on
    // purpose: the name and type are copied onto the order rather than joined
    // from `terminals`, so a rename or deletion later cannot rewrite history.
    // Nullable throughout, because orders placed before terminals existed have
    // no answer and reports must still be able to count them.
    await ensureColumn('orders', 'terminal_id', 'INT NULL');
    await ensureColumn('orders', 'terminal_name', 'VARCHAR(100) NULL');
    await ensureColumn('orders', 'terminal_type', "VARCHAR(20) NULL");
    await ensureColumn('orders', 'user_id', 'INT NULL');
    await ensureColumn('orders', 'username', 'VARCHAR(100) NULL');
    await ensureIndex('orders', 'idx_orders_terminal', 'terminal_id');
    await ensureIndex('orders', 'idx_orders_user', 'user_id');

    // Smart Ordering order source attribution
    await ensureColumn('orders', 'order_source', "VARCHAR(50) NOT NULL DEFAULT 'POS'");
    await ensureIndex('orders', 'idx_orders_source', 'order_source');
    await db.execute(
      `UPDATE orders SET order_source = 'Smart Ordering'
       WHERE terminal_name = 'Smart Ordering' OR terminal_type = 'SmartOrdering'`
    );

    // Whether the Primary terminal should auto-print customer receipts for
    // orders completed on this terminal. Defaults to 1 (enabled) so existing
    // terminals keep their current behaviour after the migration; a Primary
    // operator can flip it off per-terminal in the Terminals settings screen.
    await ensureColumn(
      'terminals',
      'print_receipt',
      'TINYINT(1) NOT NULL DEFAULT 1'
    );
  } catch (error) {
    console.error('⚠️  ensureTerminalPortalSchema failed:', error.message);
  }
}

/**
 * Columns the dashboard depends on but that predate it.
 *
 * Runs once at startup so a freshly pulled checkout works without anyone
 * having to remember to run db/dashboard_schema.sql by hand.
 */
async function ensureDashboardSchema() {
  try {
    await ensureColumn('orders', 'payment_method', "VARCHAR(100) NOT NULL DEFAULT 'Cash'");
    await ensureColumnLength('orders', 'payment_method', "VARCHAR(100) NOT NULL DEFAULT 'Cash'", 100);
    await ensureIndex('orders', 'idx_orders_created_at', 'created_at');
  } catch (error) {
    // A migration failure must not stop the API from booting — the dashboard
    // degrades to empty values, everything else keeps working.
    console.error('⚠️  ensureDashboardSchema failed:', error.message);
  }
}

/**
 * What licensing adds to the `users` table.
 *
 * `customer_id` and `owner_name` identify the Admin account linked with
 * Firestore; expiration, renewal, and module flags live in `locations`.
 */
async function ensureLicenseSchema() {
  try {
    // The immutable identity shared with Firestore. Not UNIQUE: every user of a
    // business carries their business's customer_id, so the value repeats.
    await ensureColumn('users', 'customer_id', 'VARCHAR(20) NULL');
    await ensureIndex('users', 'idx_users_customer', 'customer_id');

    await ensureColumn('users', 'owner_name', 'VARCHAR(150) NULL');
  } catch (error) {
    console.error('⚠️  ensureLicenseSchema failed:', error.message);
  }
}

/**
 * The two tables incremental Kitchen In runs on.
 *
 * `order_kitchen_items` is what the kitchen has been told about an order, and
 * `kitchen_print_batches` is a print currently in flight. Together they are why
 * a second Kitchen In press prints only the round that was added, and why a
 * ticket that failed to print leaves the order as pending as it was.
 *
 * Created here as well as in db/kitchen_delta_schema.sql so a freshly pulled
 * checkout works without anyone having to remember to run the file. The .sql
 * additionally backfills open orders from the old one-shot `kitchen_printed_at`
 * stamp — worth running once on an existing installation, or every table on the
 * floor at upgrade time looks like it was never sent and the next press
 * reprints it.
 */
async function ensureKitchenDeltaSchema() {
  try {
    if (!(await tableExists('order_kitchen_items'))) {
      await db.query(`
        CREATE TABLE order_kitchen_items (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          order_id      INT           NOT NULL,
          item_key      CHAR(40)      NOT NULL,
          product_id    INT           NULL,
          product_name  TEXT          NOT NULL,
          notes         TEXT          NULL,
          price         DECIMAL(10,2) NOT NULL DEFAULT 0,
          sent_quantity INT           NOT NULL DEFAULT 0,
          created_at    TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uniq_order_kitchen_item (order_id, item_key),
          KEY idx_order_kitchen_order (order_id)
        )
      `);
      console.log('🛠️  Created table order_kitchen_items');
    }

    if (!(await tableExists('kitchen_print_batches'))) {
      await db.query(`
        CREATE TABLE kitchen_print_batches (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          order_id    INT       NOT NULL,
          terminal_id INT       NULL,
          status      ENUM('Claimed', 'Printed', 'Abandoned')
                                NOT NULL DEFAULT 'Claimed',
          payload     LONGTEXT  NOT NULL,
          created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          settled_at  TIMESTAMP NULL,
          KEY idx_kitchen_batch_order (order_id, status)
        )
      `);
      console.log('🛠️  Created table kitchen_print_batches');
    }
  } catch (error) {
    // Same rule as the other migrations: never stop the API from booting. What
    // degrades here is incremental printing — Kitchen In falls back to
    // reporting nothing pending rather than printing the wrong thing.
    console.error('⚠️  ensureKitchenDeltaSchema failed:', error.message);
  }
}

/**
 * Kitchen-display ticket table.
 *
 * Separate from orders.order_status: a POS-completed order can still
 * have a KitchenIn ticket until kitchen staff close it. Created here
 * as well as in db/kitchen_tickets_schema.sql (idempotent).
 */
async function ensureKitchenTicketsSchema() {
  try {
    if (!(await tableExists('kitchen_tickets'))) {
      await db.query(`
        CREATE TABLE kitchen_tickets (
          id                    INT AUTO_INCREMENT PRIMARY KEY,
          order_id              INT          NULL,
          delivery_order_id     INT          NULL,
          order_number          VARCHAR(50)  NOT NULL,
          order_type            ENUM('QuickSale','DineIn','Delivery') NOT NULL DEFAULT 'QuickSale',
          business_id           VARCHAR(50)  NOT NULL,
          table_id              INT          NULL,
          table_name            VARCHAR(100) NULL,
          customer_name         VARCHAR(150) NULL,
          kitchen_ticket_status ENUM('KitchenIn','Ready','Closed')
                                NOT NULL DEFAULT 'KitchenIn',
          items                 LONGTEXT     NULL,
          void_items            LONGTEXT     NULL,
          created_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                                ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_kitchen_tickets_order          (order_id),
          KEY idx_kitchen_tickets_delivery_order (delivery_order_id),
          KEY idx_kitchen_tickets_business       (business_id),
          KEY idx_kitchen_tickets_status         (kitchen_ticket_status),
          KEY idx_kitchen_tickets_type           (order_type)
        )
      `);
      console.log('🛠️  Created table kitchen_tickets');
    } else {
      await ensureColumnLength('kitchen_tickets', 'business_id', 'VARCHAR(50) NOT NULL', 50);
      await ensureColumn('kitchen_tickets', 'delivery_order_id', 'INT NULL');
      await ensureColumn('kitchen_tickets', 'items', 'LONGTEXT NULL');
      await ensureColumn('kitchen_tickets', 'void_items', 'LONGTEXT NULL');
    }

    // Allow NULL order_id on kitchen_tickets so Food Delivery orders (before
    // promotion to main orders) can maintain their own Kitchen Mode lifecycle
    // without ever colliding with orders.id or violating NOT NULL / FK rules.
    if (await tableExists('kitchen_tickets')) {
      const [ordIdCols] = await db.execute(
        `SELECT IS_NULLABLE
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'kitchen_tickets'
            AND COLUMN_NAME = 'order_id'`
      );
      if (ordIdCols.length > 0 && String(ordIdCols[0].IS_NULLABLE || '').toUpperCase() === 'NO') {
        await db.query('ALTER TABLE kitchen_tickets MODIFY COLUMN order_id INT NULL');
        console.log('🛠️  Updated kitchen_tickets.order_id to allow NULL for Delivery tickets');
      }

      const [ktTypeCols] = await db.execute(
        `SELECT COLUMN_TYPE
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'kitchen_tickets'
            AND COLUMN_NAME = 'order_type'`
      );
      if (ktTypeCols.length > 0 && !String(ktTypeCols[0].COLUMN_TYPE || '').includes("'Delivery'")) {
        await db.query(
          "ALTER TABLE kitchen_tickets MODIFY COLUMN order_type ENUM('QuickSale', 'DineIn', 'Delivery') NOT NULL DEFAULT 'QuickSale'"
        );
        console.log("🛠️  Extended kitchen_tickets.order_type ENUM with 'Delivery'");
      }

      await ensureUniqueIndex('kitchen_tickets', 'uniq_kt_delivery_order_id', 'delivery_order_id');
    }
  } catch (error) {
    console.error('⚠️  ensureKitchenTicketsSchema failed:', error.message);
  }
}

/**
 * Customer and Smart Ordering Schema.
 *
 * Ensures the `customers` table exists for storing dine-in smart ordering customers,
 * with hashed passwords when register-with-password is enabled.
 * Also seeds default settings for Smart Ordering.
 */
async function ensureCustomerSchema() {
  try {
    // Ensure settings table exists first
    if (!(await tableExists('settings'))) {
      await db.query(`
        CREATE TABLE settings (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          setting_key   VARCHAR(100) NOT NULL UNIQUE,
          setting_value VARCHAR(255) NOT NULL,
          updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
      `);
      console.log('🛠️  Created table settings');
    }

    // Seed default settings if missing (only before per-location migration; location seeding handles per-location rows afterwards)
    if (!(await columnExists('settings', 'location_id'))) {
      await db.query(`
        INSERT INTO settings (setting_key, setting_value) 
        VALUES ('register_with_password', 'false') 
        ON DUPLICATE KEY UPDATE setting_key = setting_key
      `);

      await db.query(`
        INSERT INTO settings (setting_key, setting_value) 
        VALUES ('smart_ordering_base_url', 'https://smart-ordering.iqpos.in') 
        ON DUPLICATE KEY UPDATE setting_key = setting_key
      `);

      await db.query(`
        UPDATE settings
           SET setting_value = 'https://smart-ordering.iqpos.in'
         WHERE setting_key = 'smart_ordering_base_url'
           AND (
             TRIM(TRAILING '/' FROM LOWER(TRIM(setting_value))) IN (
               'https://iq-smart-order.vercel.app',
               'http://iq-smart-order.vercel.app',
               'https://iq-smart-ordering.vercel.app',
               'http://iq-smart-ordering.vercel.app',
               'https://admin.iqpos.in',
               'http://admin.iqpos.in',
               'http://localhost:5000',
               'http://127.0.0.1:5000',
               'http://192.168.1.6:5173'
             )
             OR TRIM(COALESCE(setting_value, '')) = ''
           )
      `);

      // Delivery / Smart Ordering module toggle — OFF by default so pure-POS
      // installs never open customer-facing table sockets until an admin
      // explicitly enables the feature in the Management Portal.
      await db.query(`
        INSERT INTO settings (setting_key, setting_value) 
        VALUES ('enable_delivery_module', 'false') 
        ON DUPLICATE KEY UPDATE setting_key = setting_key
      `);

      // Product Grid Image visibility — ON by default ('true')
      await db.query(`
        INSERT INTO settings (setting_key, setting_value) 
        VALUES ('show_product_images', 'true') 
        ON DUPLICATE KEY UPDATE setting_key = setting_key
      `);

      // Customer Credits & Customer Points POS payment toggles — ON by default ('true')
      await db.query(`
        INSERT INTO settings (setting_key, setting_value) 
        VALUES ('customer_credits_enabled', 'true') 
        ON DUPLICATE KEY UPDATE setting_key = setting_key
      `);

      await db.query(`
        INSERT INTO settings (setting_key, setting_value) 
        VALUES ('customer_points_enabled', 'true') 
        ON DUPLICATE KEY UPDATE setting_key = setting_key
      `);

      await db.query(`
        INSERT INTO settings (setting_key, setting_value) 
        VALUES ('smart_order_guest_login_enabled', 'true') 
        ON DUPLICATE KEY UPDATE setting_key = setting_key
      `);
    }

    // Create customers table (business-scoped via (business_id, phone), shared across all locations)
    if (!(await tableExists('customers'))) {
      await db.query(`
        CREATE TABLE customers (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          business_id   VARCHAR(50)  NULL,
          name          VARCHAR(150) NOT NULL,
          phone         VARCHAR(30)  NULL,
          password_hash VARCHAR(255) NULL,
          dob           DATE         NULL,
          email         VARCHAR(255) NULL,
          address       TEXT         NULL,
          credits       DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
          points        INT NOT NULL DEFAULT 0,
          status        ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
          created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_customers_phone (phone),
          KEY idx_customers_created_at (created_at),
          KEY idx_customers_business_id (business_id)
        )
      `);
      console.log('🛠️  Created table customers');
    } else {
      await ensureColumn('customers', 'business_id', 'VARCHAR(50) NULL');
      await ensureColumn('customers', 'name', 'VARCHAR(150) NOT NULL');
      await ensureColumn('customers', 'phone', 'VARCHAR(30) NULL');
      await ensureNullable('customers', 'phone', 'VARCHAR(30)');
      await ensureColumn('customers', 'password_hash', 'VARCHAR(255) NULL');
      await ensureColumn('customers', 'dob', 'DATE NULL');
      await ensureColumn('customers', 'email', 'VARCHAR(255) NULL');
      await ensureColumn('customers', 'address', 'TEXT NULL');
      await ensureColumn('customers', 'latitude', 'DECIMAL(10, 7) NULL');
      await ensureColumn('customers', 'longitude', 'DECIMAL(10, 7) NULL');
      await ensureColumn('customers', 'place_id', 'VARCHAR(255) NULL');
      await ensureColumn('customers', 'formatted_address', 'TEXT NULL');
      await ensureColumn('customers', 'credits', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('customers', 'points', 'INT NOT NULL DEFAULT 0');
      await ensureColumn('customers', 'status', "ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active'");
      await ensureIndex('customers', 'idx_customers_phone', 'phone');
      await ensureIndex('customers', 'idx_customers_business_id', 'business_id');
      await db.query('UPDATE customers SET credits = 0.00 WHERE credits IS NULL');
      await db.query('UPDATE customers SET points = 0 WHERE points IS NULL');
      // Backfill missing business_id with registered admin business ID
      const [adminBiz] = await db.execute(
        "SELECT business_id FROM users WHERE role = 'Admin' AND business_id IS NOT NULL AND business_id != '' ORDER BY id ASC LIMIT 1"
      );
      if (adminBiz.length > 0 && adminBiz[0].business_id) {
        await db.execute(
          'UPDATE customers SET business_id = ? WHERE business_id IS NULL OR business_id = ""',
          [String(adminBiz[0].business_id).trim()]
        );
      }
    }

    // Drop legacy customer_locations table if present (customers are business-scoped, shared across locations)
    await db.query('DROP TABLE IF EXISTS customer_locations');

    // Seed business-specific smart_order_guest_login_enabled (location_id = 0) when missing
    if (
      (await tableExists('businesses')) &&
      (await columnExists('settings', 'business_id')) &&
      (await columnExists('settings', 'location_id'))
    ) {
      await db.query(`
        INSERT IGNORE INTO settings (business_id, location_id, setting_key, setting_value, order_type)
        SELECT DISTINCT b.business_id, 0, 'smart_order_guest_login_enabled', 'true', 0
          FROM businesses b
         WHERE b.business_id IS NOT NULL
           AND TRIM(b.business_id) <> ''
           AND NOT EXISTS (
             SELECT 1 FROM settings s
              WHERE s.business_id = b.business_id
                AND s.setting_key = 'smart_order_guest_login_enabled'
           )
      `);
    }

    // ── Customer Credit Transactions Table (Top-Up transactions only) ──
    if (!(await tableExists('customer_credit_transactions'))) {
      await db.query(`
        CREATE TABLE customer_credit_transactions (
          id                INT AUTO_INCREMENT PRIMARY KEY,
          customer_id       INT NOT NULL,
          amount            DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
          payment_method    VARCHAR(50) NOT NULL,
          created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_cct_customer (customer_id),
          KEY idx_cct_created_at (created_at),
          CONSTRAINT fk_cct_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table customer_credit_transactions');
    } else {
      await ensureColumn('customer_credit_transactions', 'customer_id', 'INT NOT NULL');
      await ensureColumn('customer_credit_transactions', 'amount', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('customer_credit_transactions', 'payment_method', 'VARCHAR(50) NOT NULL');
      if (await columnExists('customer_credit_transactions', 'payment_reference')) {
        await db.query('ALTER TABLE customer_credit_transactions DROP COLUMN payment_reference');
        console.log('🛠️  Dropped payment_reference column from customer_credit_transactions');
      }
      await ensureIndex('customer_credit_transactions', 'idx_cct_customer', 'customer_id');
      await ensureIndex('customer_credit_transactions', 'idx_cct_created_at', 'created_at');
      await ensureForeignKey(
        'customer_credit_transactions',
        'fk_cct_customer',
        '(customer_id) REFERENCES customers(id) ON DELETE CASCADE'
      );
    }

    // ── Centralized Customer Table Integration for Orders ──
    // 1. Ensure customer_id foreign key column exists on orders table
    await ensureColumn('orders', 'customer_id', 'INT NULL');
    await ensureIndex('orders', 'idx_orders_customer_id', 'customer_id');

    // 2. Data Migration: if legacy customer_phone or customer_name columns exist on orders,
    // migrate customer details to the centralized customers table.
    const hasCustomerPhoneCol = await columnExists('orders', 'customer_phone');
    const hasCustomerNameCol = await columnExists('orders', 'customer_name');

    if (hasCustomerPhoneCol || hasCustomerNameCol) {
      const phoneColSql = hasCustomerPhoneCol ? 'customer_phone' : "'' AS customer_phone";
      const nameColSql = hasCustomerNameCol ? 'customer_name' : "'' AS customer_name";

      const [unlinkedOrders] = await db.query(
        `SELECT DISTINCT ${nameColSql}, ${phoneColSql}
           FROM orders
          WHERE customer_id IS NULL
            AND ((${hasCustomerPhoneCol ? "customer_phone IS NOT NULL AND TRIM(customer_phone) != ''" : '0 = 1'})
                 OR (${hasCustomerNameCol ? "customer_name IS NOT NULL AND TRIM(customer_name) != ''" : '0 = 1'}))`
      );

      for (const row of unlinkedOrders) {
        const rawPhone = row.customer_phone ? String(row.customer_phone).trim() : null;
        const rawName = row.customer_name ? String(row.customer_name).trim() : 'Customer';
        let targetCustomerId = null;

        if (rawPhone) {
          const [custRows] = await db.execute(
            'SELECT id FROM customers WHERE phone = ? LIMIT 1',
            [rawPhone]
          );
          if (custRows.length > 0) {
            targetCustomerId = custRows[0].id;
          } else {
            const [ins] = await db.execute(
              'INSERT INTO customers (name, phone, credits, status) VALUES (?, ?, 0.00, ?)',
              [rawName, rawPhone, 'Active']
            );
            targetCustomerId = ins.insertId;
          }
          if (hasCustomerPhoneCol) {
            await db.execute(
              'UPDATE orders SET customer_id = ? WHERE customer_phone = ? AND customer_id IS NULL',
              [targetCustomerId, rawPhone]
            );
          }
        } else if (rawName) {
          const [ins] = await db.execute(
            'INSERT INTO customers (name, phone, credits, status) VALUES (?, NULL, 0.00, ?)',
            [rawName, 'Active']
          );
          targetCustomerId = ins.insertId;
          if (hasCustomerNameCol) {
            await db.execute(
              'UPDATE orders SET customer_id = ? WHERE customer_name = ? AND customer_id IS NULL',
              [targetCustomerId, rawName]
            );
          }
        }
      }

      // 3. Drop legacy index on customer_phone if present
      await dropIndex('orders', 'idx_orders_customer_phone');

      // 4. Drop legacy columns customer_name and customer_phone from orders table
      if (hasCustomerPhoneCol) {
        await dropColumn('orders', 'customer_phone');
      }
      if (hasCustomerNameCol) {
        await dropColumn('orders', 'customer_name');
      }
    }

    // Ensure referential integrity before applying FK constraint
    await db.query(
      'UPDATE orders SET customer_id = NULL WHERE customer_id IS NOT NULL AND customer_id NOT IN (SELECT id FROM customers)'
    );

    // 5. Ensure Foreign Key constraint: orders(customer_id) -> customers(id)
    await ensureForeignKey(
      'orders',
      'fk_orders_customer',
      '(customer_id) REFERENCES customers(id) ON DELETE SET NULL'
    );

    // 6. Ensure composite index on orders for fast customer order history
    await ensureIndex('orders', 'idx_orders_customer_biz_id', 'customer_id, business_id, id');
  } catch (error) {
    console.error('⚠️  ensureCustomerSchema failed:', error.message);
  }
}

/**
 * Payment Methods Schema.
 *
 * Ensures the `payment_methods` table exists for managing restaurant payment options,
 * with enable/disable toggles for customer smart ordering and POS checkout.
 */
async function ensurePaymentMethodsSchema() {
  try {
    if (!(await tableExists('payment_methods'))) {
      await db.query(`
        CREATE TABLE payment_methods (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          business_id   VARCHAR(50)  NULL,
          name          VARCHAR(100) NOT NULL,
          code          VARCHAR(50)  NOT NULL,
          is_permanent  TINYINT(1)   NOT NULL DEFAULT 0,
          created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_pm_biz_name (business_id, name),
          UNIQUE KEY uq_pm_biz_code (business_id, code),
          KEY idx_payment_methods_biz (business_id)
        )
      `);
      console.log('🛠️  Created table payment_methods');
    } else {
      await ensureColumn('payment_methods', 'name', 'VARCHAR(100) NOT NULL');
      await ensureColumn('payment_methods', 'code', 'VARCHAR(50) NOT NULL');
      await ensureColumn('payment_methods', 'is_permanent', 'TINYINT(1) NOT NULL DEFAULT 0');
    }

    // Backfill null/empty/unknown channel visibility on payment_method_locations to 'Both'
    if (await tableExists('payment_method_locations') && await columnExists('payment_method_locations', 'available_in')) {
      await db.execute(
        `UPDATE payment_method_locations
            SET available_in = 'Both'
          WHERE available_in IS NULL
             OR TRIM(available_in) = ''
             OR available_in NOT IN ('POS', 'Smart Ordering', 'Both')`
      );
    }

    // Ensure any Cash method row stays marked permanent (per-business seeding is in ensureDefaultPaymentMethodsForLocation)
    await db.execute(
      "UPDATE payment_methods SET is_permanent = 1 WHERE LOWER(code) = 'cash' OR LOWER(TRIM(name)) = 'cash'"
    );
  } catch (error) {
    console.error('⚠️  ensurePaymentMethodsSchema failed:', error.message);
  }
}

/**
 * Ensures floors and tables tables exist, along with required columns on orders table.
 */
async function ensureFloorTableSchema() {
  try {
    if (!(await tableExists('floors'))) {
      await db.query(`
        CREATE TABLE floors (
          id INT AUTO_INCREMENT PRIMARY KEY,
          name VARCHAR(100) NOT NULL UNIQUE,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
      `);
      console.log('🛠️  Created table floors');
    }

    // Seed default floors if empty
    try {
      const [floorRows] = await db.execute('SELECT COUNT(*) AS cnt FROM floors');
      if ((floorRows[0] && floorRows[0].cnt) === 0) {
        await db.execute("INSERT INTO floors (name) VALUES ('Ground Floor'), ('First Floor'), ('VIP Area')");
        console.log('🛠️  Seeded default floors');
      }
    } catch (_) { }

    if (!(await tableExists('tables'))) {
      await db.query(`
        CREATE TABLE tables (
          id INT AUTO_INCREMENT PRIMARY KEY,
          floor_id INT NOT NULL,
          table_name VARCHAR(100) NOT NULL,
          status ENUM('Available', 'Reserved', 'Completed') NOT NULL DEFAULT 'Available',
          pax INT NOT NULL DEFAULT 0,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_tables_floor (floor_id)
        )
      `);
      console.log('🛠️  Created table tables');
    } else {
      await ensureColumn('tables', 'floor_id', 'INT NOT NULL');
      await ensureColumn('tables', 'table_name', 'VARCHAR(100) NOT NULL');
      await ensureColumn('tables', 'status', "ENUM('Available', 'Reserved', 'Completed') NOT NULL DEFAULT 'Available'");
      try {
        await db.execute("ALTER TABLE tables MODIFY COLUMN status ENUM('Available', 'Reserved', 'Completed') NOT NULL DEFAULT 'Available'");
      } catch (_) { }
      await ensureColumn('tables', 'pax', 'INT NOT NULL DEFAULT 0');
      await ensureColumn('tables', 'business_id', 'VARCHAR(50) NULL');
      await ensureIndex('tables', 'idx_tables_floor', 'floor_id');
      await ensureIndex('tables', 'idx_tables_business', 'business_id');

      // Populate business_id for existing tables if not set
      try {
        await db.execute(`
          UPDATE tables t
          SET t.business_id = COALESCE(
            (SELECT o.business_id FROM orders o WHERE o.table_id = t.id AND o.business_id IS NOT NULL AND o.business_id != '' ORDER BY o.id DESC LIMIT 1),
            (SELECT u.business_id FROM users u WHERE u.role = 'Admin' AND u.business_id IS NOT NULL AND u.business_id != '' ORDER BY u.id ASC LIMIT 1)
          )
          WHERE t.business_id IS NULL OR t.business_id = ''
        `);
      } catch (_) { }
    }

    // Ensure floor & table attributes on orders table
    if (await tableExists('orders')) {
      await ensureColumnLength('orders', 'business_id', 'VARCHAR(50) NULL', 50);
      await ensureColumn('orders', 'floor_id', 'INT NULL');
      await ensureColumn('orders', 'floor_name', 'VARCHAR(100) NULL');
      await ensureColumn('orders', 'table_id', 'INT NULL');
      await ensureColumn('orders', 'table_name', 'VARCHAR(100) NULL');
      await ensureColumn('orders', 'pax', 'INT NOT NULL DEFAULT 1');
      await ensureColumn('orders', 'order_type', "ENUM('QuickSale', 'DineIn', 'Delivery') NOT NULL DEFAULT 'QuickSale'");
    }
  } catch (error) {
    console.error('⚠️  ensureFloorTableSchema failed:', error.message);
  }
}

/**
 * Composite indexes the Analytics Dashboard relies on for fast date-range
 * aggregations.
 *
 * Verified with EXPLAIN: adding (order_status, created_at) turns the full-table
 * scan on `orders` into a range scan that reads only the index
 * (type: range, Extra: Using where; Using index).
 *
 * Each ensureIndex call is a no-op when the index already exists, so this is
 * safe to run on every startup.
 */
async function ensureAnalyticsIndexes() {
  try {
    // Core composite: most analytics queries filter by status + date range
    await ensureIndex('orders', 'idx_orders_status_created', 'order_status, created_at');

    // Business-scoped date filtering
    await ensureIndex('orders', 'idx_orders_business_created', 'business_id, created_at');

    // Payment method breakdown
    await ensureIndex('orders', 'idx_orders_payment_created', 'payment_method, created_at');

    // Order type breakdown (DineIn / QuickSale)
    await ensureIndex('orders', 'idx_orders_type_created', 'order_type, created_at');

    // Faster product join aggregations in order_items
    await ensureIndex('order_items', 'idx_order_items_product', 'product_id');
  } catch (error) {
    console.error('⚠️  ensureAnalyticsIndexes failed:', error.message);
  }
}

/**
 * Background report job table.
 *
 * When a report takes more than a few seconds to generate (large date ranges,
 * PDF rendering), the API creates a row here and returns the job_id
 * immediately. A background worker picks it up, runs the aggregation queries,
 * renders the PDF into IQPOS/Reports, and marks the row COMPLETED.
 *
 * The client can close and reopen — on launch it checks the latest job and
 * shows the result if it is ready.
 */
async function ensureReportJobsSchema() {
  try {
    if (!(await tableExists('report_jobs'))) {
      await db.query(`
        CREATE TABLE report_jobs (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          job_id        VARCHAR(64)  NOT NULL UNIQUE,
          business_id   CHAR(3)      NULL,
          start_date    DATE         NOT NULL,
          end_date      DATE         NOT NULL,
          status        ENUM('PENDING','PROCESSING','COMPLETED','FAILED')
                                     NOT NULL DEFAULT 'PENDING',
          progress      TINYINT      NOT NULL DEFAULT 0,
          file_name     VARCHAR(255) NULL,
          file_path     TEXT         NULL,
          summary_data  LONGTEXT     NULL,
          error_message TEXT         NULL,
          created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
          completed_at  TIMESTAMP    NULL,
          KEY idx_report_jobs_job_id  (job_id),
          KEY idx_report_jobs_status  (status),
          KEY idx_report_jobs_created (created_at)
        )
      `);
      console.log('🛠️  Created table report_jobs');
    }
  } catch (error) {
    console.error('⚠️  ensureReportJobsSchema failed:', error.message);
  }
}

async function ensureSuperAdminSchema() {
  try {
    if (!(await tableExists('admins'))) {
      await db.query(`
        CREATE TABLE admins (
          id INT AUTO_INCREMENT PRIMARY KEY,
          username VARCHAR(100) NOT NULL UNIQUE,
          password_hash VARCHAR(255) NOT NULL,
          role VARCHAR(50) NOT NULL DEFAULT 'superadmin',
          status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_admins_username (username)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      console.log('🛠️  Created table admins for Super Admin');
    }
  } catch (error) {
    console.error('⚠️  ensureSuperAdminSchema failed:', error.message);
  }
}

/** Website demo and quote enquiries. Mirrors migrations/create_enquiries.sql. */
async function ensureEnquiriesSchema() {
  try {
    if (!(await tableExists('enquiries'))) {
      const sql = fs.readFileSync(
        path.join(__dirname, '..', 'migrations', 'create_enquiries.sql'),
        'utf8'
      );
      await db.query(sql);
      console.log('🛠️  Created table enquiries for website enquiries');
    }
  } catch (error) {
    console.error('⚠️  ensureEnquiriesSchema failed:', error.message);
  }
}

async function ensureEmailSendersSchema() {
  try {
    if (!(await tableExists('email_senders'))) {
      await db.query(`
        CREATE TABLE email_senders (
          id INT AUTO_INCREMENT PRIMARY KEY,
          business_id VARCHAR(50) NOT NULL UNIQUE,
          sender_email VARCHAR(255) NOT NULL,
          client_id VARCHAR(500) NOT NULL,
          client_secret_encrypted TEXT NOT NULL,
          refresh_token_encrypted TEXT NULL,
          is_connected TINYINT(1) NOT NULL DEFAULT 0,
          status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
          last_tested_at TIMESTAMP NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_email_senders_biz (business_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      console.log('🛠️  Created table email_senders for Gmail OAuth');
    }
  } catch (error) {
    console.error('⚠️  ensureEmailSendersSchema failed:', error.message);
  }
}

async function ensureRefundSchema() {
  try {
    // 1. Ensure refund tracking columns on orders table
    if (await tableExists('orders')) {
      await ensureColumn(
        'orders',
        'refund_status',
        "ENUM('No Refund', 'Partially Refunded', 'Fully Refunded') NOT NULL DEFAULT 'No Refund'"
      );
      await ensureColumn(
        'orders',
        'total_refunded_amount',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'orders',
        'refunded_subtotal',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'orders',
        'refunded_discount_amount',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'orders',
        'refunded_coupon_amount',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'orders',
        'refunded_tax_amount',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'orders',
        'refunded_round_off_amount',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureIndex('orders', 'idx_orders_refund_status', 'refund_status');
    }

    // 2. Ensure refunded_quantity on order_items table
    if (await tableExists('order_items')) {
      await ensureColumn(
        'order_items',
        'refunded_quantity',
        'INT NOT NULL DEFAULT 0'
      );
    }

    // 3. Ensure order_refunds ledger table exists
    if (!(await tableExists('order_refunds'))) {
      await db.query(`
        CREATE TABLE order_refunds (
          id                     INT AUTO_INCREMENT PRIMARY KEY,
          refund_number          VARCHAR(50)   NOT NULL UNIQUE,
          order_id               INT           NOT NULL,
          business_id            CHAR(3)       NOT NULL DEFAULT '100',
          refund_type            ENUM('Partial', 'Full') NOT NULL DEFAULT 'Partial',
          refund_subtotal        DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          refund_discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          refund_coupon_amount   DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          refund_taxable_subtotal DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          refund_tax_amount      DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          refund_round_off_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          refund_total_incl_gst  DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          refund_total_amount    DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          refund_reason          VARCHAR(255)  NOT NULL,
          refund_payment_method  VARCHAR(100)  NOT NULL DEFAULT 'Cash',
          refund_status          ENUM('Completed', 'Cancelled') NOT NULL DEFAULT 'Completed',
          terminal_id            INT           NULL,
          terminal_name          VARCHAR(100)  NULL,
          terminal_type          VARCHAR(20)   NULL,
          user_id                INT           NULL,
          username               VARCHAR(100)  NULL,
          notes                  TEXT          NULL,
          items                  LONGTEXT      NOT NULL,
          created_at             TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_order_refunds_order (order_id),
          KEY idx_order_refunds_biz_date (business_id, created_at),
          CONSTRAINT fk_order_refunds_order
            FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      console.log('🛠️  Created table order_refunds');
    } else {
      await ensureColumnLength('order_refunds', 'refund_payment_method', "VARCHAR(100) NOT NULL DEFAULT 'Cash'", 100);
      await ensureColumn(
        'order_refunds',
        'refund_coupon_amount',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'order_refunds',
        'refund_taxable_subtotal',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'order_refunds',
        'refund_total_incl_gst',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'order_refunds',
        'refund_round_off_amount',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'order_refunds',
        'customer_id',
        'INT NULL DEFAULT NULL'
      );
      await ensureColumn(
        'order_refunds',
        'refund_breakdown',
        'JSON NULL DEFAULT NULL'
      );
      await ensureIndex(
        'order_refunds',
        'idx_order_refunds_biz_status_created',
        'business_id, refund_status, created_at'
      );
      await ensureIndex(
        'order_refunds',
        'idx_order_refunds_customer',
        'customer_id'
      );
    }

    // 4. Composite covering index on orders for fast Today's Report & shift date-range queries
    if (await tableExists('orders')) {
      await ensureIndex(
        'orders',
        'idx_orders_biz_status_created',
        'business_id, order_status, created_at'
      );
    }

    // 5. Ensure normalized order_refund_payments table exists for fast indexed refund reporting
    //    and exact multi-destination split refund tracking.
    if (await tableExists('order_refunds')) {
      if (!(await tableExists('order_refund_payments'))) {
        await db.query(`
          CREATE TABLE order_refund_payments (
            id                    INT AUTO_INCREMENT PRIMARY KEY,
            refund_id             INT NOT NULL,
            order_id              INT NOT NULL,
            business_id           VARCHAR(50) NOT NULL DEFAULT '100',
            cash_shift_id         INT NULL,
            terminal_id           INT NULL,
            customer_id           INT NULL,
            source_payment_method VARCHAR(100) NOT NULL,
            refund_method         VARCHAR(100) NOT NULL,
            amount                DECIMAL(10,2) NOT NULL DEFAULT 0.00,
            refund_status         ENUM('Completed', 'Cancelled') NOT NULL DEFAULT 'Completed',
            created_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            KEY idx_orp_biz_id (business_id, id),
            KEY idx_orp_biz_status_created (business_id, refund_status, created_at),
            KEY idx_orp_biz_shift_status (business_id, cash_shift_id, refund_status),
            KEY idx_orp_refund (refund_id),
            KEY idx_orp_order (order_id),
            KEY idx_orp_shift (cash_shift_id),
            KEY idx_orp_terminal (terminal_id),
            KEY idx_orp_customer (customer_id),
            KEY idx_orp_method (refund_method),
            CONSTRAINT fk_orp_refund
              FOREIGN KEY (refund_id) REFERENCES order_refunds(id) ON DELETE CASCADE
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);
        console.log('🛠️  Created table order_refund_payments');
      } else {
        await ensureColumn('order_refund_payments', 'refund_id', 'INT NOT NULL');
        await ensureColumn('order_refund_payments', 'order_id', 'INT NOT NULL');
        await ensureColumn('order_refund_payments', 'business_id', "VARCHAR(50) NOT NULL DEFAULT '100'");
        await ensureColumn('order_refund_payments', 'cash_shift_id', 'INT NULL');
        await ensureColumn('order_refund_payments', 'terminal_id', 'INT NULL');
        await ensureColumn('order_refund_payments', 'customer_id', 'INT NULL');
        await ensureColumn('order_refund_payments', 'source_payment_method', 'VARCHAR(100) NOT NULL');
        await ensureColumn('order_refund_payments', 'refund_method', 'VARCHAR(100) NOT NULL');
        await ensureColumn('order_refund_payments', 'amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
        await ensureColumn('order_refund_payments', 'refund_status', "ENUM('Completed', 'Cancelled') NOT NULL DEFAULT 'Completed'");
        await ensureColumn('order_refund_payments', 'created_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP');

        await ensureIndex('order_refund_payments', 'idx_orp_biz_id', 'business_id, id');
        await ensureIndex('order_refund_payments', 'idx_orp_biz_status_created', 'business_id, refund_status, created_at');
        await ensureIndex('order_refund_payments', 'idx_orp_biz_shift_status', 'business_id, cash_shift_id, refund_status');
        await ensureIndex('order_refund_payments', 'idx_orp_refund', 'refund_id');
        await ensureIndex('order_refund_payments', 'idx_orp_order', 'order_id');
        await ensureIndex('order_refund_payments', 'idx_orp_shift', 'cash_shift_id');
        await ensureIndex('order_refund_payments', 'idx_orp_terminal', 'terminal_id');
        await ensureIndex('order_refund_payments', 'idx_orp_customer', 'customer_id');
        await ensureIndex('order_refund_payments', 'idx_orp_method', 'refund_method');
      }

      // Backfill customer_id onto existing order_refunds where missing
      try {
        await db.query(`
          UPDATE order_refunds r
          JOIN orders o ON o.id = r.order_id
             SET r.customer_id = o.customer_id
           WHERE r.customer_id IS NULL
             AND o.customer_id IS NOT NULL
        `);
      } catch (bfCustErr) {
        console.warn('⚠️  Could not backfill order_refunds.customer_id:', bfCustErr.message);
      }

      // Backfill existing legacy order_refunds into order_refund_payments so reports
      // can hit indexed order_refund_payments rows cleanly without repeated fallback scans
      try {
        await db.query(`
          INSERT INTO order_refund_payments
            (refund_id, order_id, business_id, cash_shift_id, terminal_id, customer_id,
             source_payment_method, refund_method, amount, refund_status, created_at)
          SELECT r.id,
                 r.order_id,
                 r.business_id,
                 r.cash_shift_id,
                 r.terminal_id,
                 COALESCE(r.customer_id, o.customer_id),
                 COALESCE(NULLIF(TRIM(r.refund_payment_method), ''), 'Cash'),
                 COALESCE(NULLIF(TRIM(r.refund_payment_method), ''), 'Cash'),
                 r.refund_total_amount,
                 r.refund_status,
                 r.created_at
            FROM order_refunds r
            LEFT JOIN orders o ON o.id = r.order_id
            LEFT JOIN order_refund_payments orp ON orp.refund_id = r.id
           WHERE orp.id IS NULL
             AND r.refund_total_amount > 0
        `);
      } catch (bfOrpErr) {
        console.warn('⚠️  Could not backfill order_refund_payments:', bfOrpErr.message);
      }
    }
  } catch (error) {
    console.error('⚠️  ensureRefundSchema failed:', error.message);
  }
}

async function ensureCashFloatSchema() {
  try {
    // 1. Ensure cash_shifts table exists
    if (!(await tableExists('cash_shifts'))) {
      await db.query(`
        CREATE TABLE cash_shifts (
          id                     INT AUTO_INCREMENT PRIMARY KEY,
          shift_number           VARCHAR(50)   NOT NULL UNIQUE,
          business_id            CHAR(3)       NOT NULL DEFAULT '100',
          terminal_id            INT           NOT NULL,
          terminal_name          VARCHAR(100)  NOT NULL,
          terminal_type          VARCHAR(20)   NOT NULL DEFAULT 'Primary',
          opened_by_user_id      INT           NOT NULL,
          opened_by_username     VARCHAR(100)  NOT NULL,
          closed_by_user_id      INT           NULL,
          closed_by_username     VARCHAR(100)  NULL,
          status                 ENUM('Open', 'Closed') NOT NULL DEFAULT 'Open',
          opened_at              TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
          closed_at              TIMESTAMP     NULL,
          opening_float          DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          total_cash_in          DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          total_cash_out         DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          total_cash_sales       DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          total_cash_refunds     DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          total_card_sales       DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          total_upi_sales        DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          total_other_sales      DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          expected_cash          DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          actual_cash            DECIMAL(10,2) NULL,
          discrepancy            DECIMAL(10,2) NULL,
          denominations_json     LONGTEXT      NULL,
          opening_notes          TEXT          NULL,
          closing_notes          TEXT          NULL,
          created_at             TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at             TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_cash_shifts_biz_status (business_id, status),
          KEY idx_cash_shifts_term_status (terminal_id, status),
          KEY idx_cash_shifts_dates (business_id, opened_at, closed_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table cash_shifts');
    }

    // 2. Ensure cash_float_transactions table exists
    if (!(await tableExists('cash_float_transactions'))) {
      await db.query(`
        CREATE TABLE cash_float_transactions (
          id                     INT AUTO_INCREMENT PRIMARY KEY,
          shift_id               INT           NOT NULL,
          business_id            CHAR(3)       NOT NULL DEFAULT '100',
          terminal_id            INT           NOT NULL,
          transaction_type       ENUM('Opening Float', 'Cash In', 'Cash Out', 'Safe Drop', 'No Sale', 'Closing Count') NOT NULL,
          amount                 DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          reason                 VARCHAR(255)  NOT NULL,
          notes                  TEXT          NULL,
          user_id                INT           NOT NULL,
          username               VARCHAR(100)  NOT NULL,
          created_at             TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_cft_shift (shift_id),
          KEY idx_cft_biz_date (business_id, created_at),
          CONSTRAINT fk_cft_shift FOREIGN KEY (shift_id) REFERENCES cash_shifts(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table cash_float_transactions');
    }

    // 3. Ensure cash_shift_id on orders
    if (await tableExists('orders')) {
      await ensureColumn(
        'orders',
        'cash_shift_id',
        'INT NULL'
      );
      await ensureIndex('orders', 'idx_orders_cash_shift', 'cash_shift_id');
    }

    // 4. Ensure cash_shift_id on order_refunds
    if (await tableExists('order_refunds')) {
      await ensureColumn(
        'order_refunds',
        'cash_shift_id',
        'INT NULL'
      );
      await ensureIndex('order_refunds', 'idx_refunds_cash_shift', 'cash_shift_id');
    }

    // 5. Ensure composite index for fast Open Cash Register lookup
    if (await tableExists('cash_shifts')) {
      await ensureIndex('cash_shifts', 'idx_business_status', 'business_id, status');
    }
  } catch (error) {
    console.error('⚠️  ensureCashFloatSchema failed:', error.message);
  }
}

async function ensureCouponSchema() {
  try {
    // 1. Ensure coupons master table exists
    if (!(await tableExists('coupons'))) {
      await db.query(`
        CREATE TABLE coupons (
          id                  INT AUTO_INCREMENT PRIMARY KEY,
          business_id         VARCHAR(16) NOT NULL DEFAULT '100',
          coupon_name         VARCHAR(150) NOT NULL,
          coupon_code         VARCHAR(64)  NOT NULL,
          coupon_type         ENUM('Discount', 'Promo Code', 'Voucher') NOT NULL,
          created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_business_coupon_code (business_id, coupon_code)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      console.log('🛠️  Created table coupons');
    }

    // 2. Ensure orders carries coupon linkage columns for Pending/KitchenIn/Completed tracking
    if (await tableExists('orders')) {
      await ensureColumn(
        'orders',
        'applied_coupon_id',
        'INT NULL'
      );
      await ensureColumn(
        'orders',
        'applied_coupon_code',
        'VARCHAR(64) NULL'
      );
      await ensureColumn(
        'orders',
        'coupon_discount_amount',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'orders',
        'coupon_before_gst_amount',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'orders',
        'coupon_after_gst_amount',
        'DECIMAL(10,2) NOT NULL DEFAULT 0.00'
      );
      await ensureColumn(
        'orders',
        'coupon_deduction_mode',
        'VARCHAR(32) NULL'
      );
      await ensureColumn(
        'orders',
        'applied_coupons_json',
        'JSON NULL'
      );
      await ensureIndex('orders', 'idx_orders_applied_coupon', 'applied_coupon_id');

      // Widen legacy ENUM('before_gst', 'after_gst') -> VARCHAR(32) to support 'mixed'
      const [modeCols] = await db.execute(
        `SELECT DATA_TYPE
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME   = 'orders'
            AND COLUMN_NAME  = 'coupon_deduction_mode'`
      );
      if (modeCols.length > 0 && String(modeCols[0].DATA_TYPE || '').toLowerCase() === 'enum') {
        await db.query('ALTER TABLE `orders` MODIFY COLUMN `coupon_deduction_mode` VARCHAR(32) NULL');
        console.log('🛠️  Widened orders.coupon_deduction_mode ENUM -> VARCHAR(32)');
      }
    }

    // 3. Ensure sales_coupon_details snapshot table exists (depends on orders & coupons)
    if (
      (await tableExists('orders')) &&
      (await tableExists('coupons')) &&
      !(await tableExists('sales_coupon_details'))
    ) {
      await db.query(`
        CREATE TABLE sales_coupon_details (
          id                     INT AUTO_INCREMENT PRIMARY KEY,
          sale_id                INT NOT NULL,
          coupon_id              INT NULL,
          business_id            VARCHAR(16) NOT NULL DEFAULT '100',
          coupon_name            VARCHAR(150) NOT NULL,
          coupon_code            VARCHAR(64)  NOT NULL,
          coupon_type            ENUM('Discount', 'Promo Code', 'Voucher') NOT NULL,
          discount_type          ENUM('fixed', 'percentage') NOT NULL,
          coupon_value           DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          quantity               INT NOT NULL DEFAULT 1,
          unit_discount_amount   DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          actual_discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          applied_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_scd_sale (sale_id),
          KEY idx_scd_coupon (coupon_id),
          KEY idx_scd_biz_applied (business_id, applied_at),
          CONSTRAINT fk_scd_sale FOREIGN KEY (sale_id) REFERENCES orders(id) ON DELETE CASCADE,
          CONSTRAINT fk_scd_coupon FOREIGN KEY (coupon_id) REFERENCES coupons(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      console.log('🛠️  Created table sales_coupon_details');
    }

    // 4. Multi-coupon migration for existing databases
    if (await tableExists('sales_coupon_details')) {
      // Ensure non-unique idx_scd_sale BEFORE dropping uq_sale_coupon (FK requires an index on sale_id)
      await ensureIndex('sales_coupon_details', 'idx_scd_sale', 'sale_id');
      const [uqRows] = await db.execute(
        `SELECT COUNT(*) AS cnt
           FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME   = 'sales_coupon_details'
            AND INDEX_NAME   = 'uq_sale_coupon'`
      );
      if ((uqRows[0] && uqRows[0].cnt) > 0) {
        await db.query('ALTER TABLE `sales_coupon_details` DROP INDEX `uq_sale_coupon`');
        console.log('🛠️  Dropped unique index uq_sale_coupon on sales_coupon_details');
      }
      await ensureColumn('sales_coupon_details', 'quantity', 'INT NOT NULL DEFAULT 1 AFTER coupon_value');
      await ensureColumn('sales_coupon_details', 'unit_discount_amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00 AFTER quantity');
    }
  } catch (error) {
    console.error('⚠️  ensureCouponSchema failed:', error.message);
  }
}

/**
 * Ensure stock management schema:
 * - Products track_stock column & indexes
 * - stock_movements audit ledger table
 */
async function ensureStockManagementSchema() {
  try {
    if (await tableExists('products')) {
      const [cols] = await db.execute(
        `SELECT COUNT(*) AS cnt
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME   = 'products'
            AND COLUMN_NAME  = 'business_id'`
      );
      if ((cols[0]?.cnt || 0) === 0) {
        const [bizRows] = await db.execute(
          "SELECT business_id FROM terminals WHERE business_id IS NOT NULL AND business_id != '' LIMIT 1"
        );
        const fallbackBiz = (bizRows.length > 0 && bizRows[0].business_id)
          ? String(bizRows[0].business_id).trim()
          : null;
        if (fallbackBiz) {
          await db.query(`ALTER TABLE \`products\` ADD COLUMN \`business_id\` VARCHAR(50) NOT NULL DEFAULT '${fallbackBiz}' AFTER \`id\``);
        } else {
          await db.query('ALTER TABLE `products` ADD COLUMN `business_id` VARCHAR(50) NOT NULL AFTER `id`');
        }
        console.log('🛠️  Added column products.business_id');
      }
      await ensureIndex('products', 'idx_products_business_id', 'business_id');
      await ensureProductServingScheduleSchema();
      await ensureIndex('products', 'idx_products_updated_at', 'updated_at');
    }

    if (await tableExists('products') && !(await tableExists('stock_movements'))) {
      await db.query(`
        CREATE TABLE stock_movements (
          id INT AUTO_INCREMENT PRIMARY KEY,
          business_id VARCHAR(50) NOT NULL DEFAULT '100',
          product_id INT NOT NULL,
          terminal_id INT NULL,
          user_id INT NULL,
          order_id INT NULL,
          change_type ENUM('Sale', 'Restock', 'Adjustment', 'Cancellation', 'Refund', 'Initial') NOT NULL,
          quantity_changed INT NOT NULL,
          previous_stock INT NOT NULL,
          new_stock INT NOT NULL,
          notes VARCHAR(255) NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          KEY idx_sm_prod_date (product_id, created_at),
          KEY idx_sm_biz_date (business_id, created_at),
          CONSTRAINT fk_sm_prod FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      console.log('🛠️  Created table stock_movements');
    }
  } catch (error) {
    console.error('⚠️  ensureStockManagementSchema failed:', error.message);
  }
}

/**
 * Ensures the six nullable Serving Schedule columns exist on `product_locations`.
 */
async function ensureProductServingScheduleSchema() {
  try {
    if (!(await tableExists('product_locations'))) return;
    await ensureColumn('product_locations', 'serving_start_date', 'DATE NULL DEFAULT NULL');
    await ensureColumn('product_locations', 'serving_end_date', 'DATE NULL DEFAULT NULL');
    await ensureColumn('product_locations', 'serving_start_time', 'TIME NULL DEFAULT NULL');
    await ensureColumn('product_locations', 'serving_end_time', 'TIME NULL DEFAULT NULL');
    await ensureColumn('product_locations', 'serving_days', 'VARCHAR(64) NULL DEFAULT NULL');
    await ensureColumn('product_locations', 'serving_sequence', 'INT NULL DEFAULT NULL');
  } catch (error) {
    console.error('⚠️  ensureProductServingScheduleSchema failed:', error.message);
  }
}

/**
 * Ensures Round-Off columns on orders table and default settings in settings table.
 */
async function ensureRoundOffSchema() {
  try {
    if (await tableExists('orders')) {
      await ensureColumn('orders', 'original_amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
      await ensureColumn('orders', 'round_off_amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
      await ensureColumn('orders', 'payable_amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
      await ensureColumn('orders', 'round_off_enabled', 'TINYINT(1) NULL DEFAULT NULL');
      await ensureColumn('orders', 'round_off_type', 'VARCHAR(30) NULL DEFAULT NULL');
      await ensureColumn('orders', 'round_off_value', 'DECIMAL(10,2) NULL DEFAULT NULL');

      try {
        await db.execute(
          'UPDATE orders SET original_amount = grand_total, payable_amount = grand_total WHERE payable_amount = 0.00 AND grand_total > 0'
        );
      } catch (_) { }
    }

    if (await tableExists('settings') && !(await columnExists('settings', 'location_id'))) {
      const defaultSettings = [
        { key: 'round_off_enabled', value: 'false' },
        { key: 'round_off_type', value: 'Round Up' },
        { key: 'round_off_value', value: '0.05' },
      ];
      for (const s of defaultSettings) {
        await db.execute(
          'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = setting_value',
          [s.key, s.value]
        );
      }
    }
  } catch (error) {
    console.error('⚠️  ensureRoundOffSchema failed:', error.message);
  }
}

/**
 * Ensures the `printers` table exists for storing LAN printer configurations per business.
 */
async function ensurePrintersSchema() {
  try {
    if (!(await tableExists('printers'))) {
      await db.query(`
        CREATE TABLE printers (
          id                      INT AUTO_INCREMENT PRIMARY KEY,
          business_id             VARCHAR(50) NOT NULL DEFAULT '100',
          printer_name            VARCHAR(150) NOT NULL,
          connection_type         VARCHAR(30) NOT NULL DEFAULT 'lan',
          ip_address              VARCHAR(100) NOT NULL,
          port                    INT NOT NULL DEFAULT 9100,
          paper_size              VARCHAR(20) NOT NULL DEFAULT 'mm80',
          is_enabled              TINYINT(1) NOT NULL DEFAULT 1,
          is_default              TINYINT(1) NOT NULL DEFAULT 0,
          order_receipt_enabled   TINYINT(1) NOT NULL DEFAULT 1,
          kitchen_receipt_enabled TINYINT(1) NOT NULL DEFAULT 1,
          print_reports           TINYINT(1) NOT NULL DEFAULT 0,
          store_logo_path         TEXT NULL,
          addr_line1              VARCHAR(255) NULL,
          addr_line2              VARCHAR(255) NULL,
          addr_line3              VARCHAR(255) NULL,
          addr_line4              VARCHAR(255) NULL,
          phone_number            VARCHAR(50) NULL,
          business_name           VARCHAR(255) NULL,
          printer_group_id        INT NULL,
          printer_group_ids       JSON NULL,
          created_at              TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at              TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_business_lan_ip_port (business_id, ip_address, port),
          KEY idx_printers_business (business_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table printers');
    } else {
      await ensureColumn('printers', 'business_id', "VARCHAR(50) NOT NULL DEFAULT '100'");
      await ensureColumn('printers', 'printer_name', 'VARCHAR(150) NOT NULL');
      await ensureColumn('printers', 'connection_type', "VARCHAR(30) NOT NULL DEFAULT 'lan'");
      await ensureColumn('printers', 'ip_address', 'VARCHAR(100) NOT NULL');
      await ensureColumn('printers', 'port', 'INT NOT NULL DEFAULT 9100');
      await ensureColumn('printers', 'paper_size', "VARCHAR(20) NOT NULL DEFAULT 'mm80'");
      await ensureColumn('printers', 'is_enabled', 'TINYINT(1) NOT NULL DEFAULT 1');
      await ensureColumn('printers', 'is_default', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('printers', 'order_receipt_enabled', 'TINYINT(1) NOT NULL DEFAULT 1');
      await ensureColumn('printers', 'kitchen_receipt_enabled', 'TINYINT(1) NOT NULL DEFAULT 1');
      await ensureColumn('printers', 'print_reports', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('printers', 'store_logo_path', 'TEXT NULL');
      await ensureColumn('printers', 'addr_line1', 'VARCHAR(255) NULL');
      await ensureColumn('printers', 'addr_line2', 'VARCHAR(255) NULL');
      await ensureColumn('printers', 'addr_line3', 'VARCHAR(255) NULL');
      await ensureColumn('printers', 'addr_line4', 'VARCHAR(255) NULL');
      await ensureColumn('printers', 'phone_number', 'VARCHAR(50) NULL');
      await ensureColumn('printers', 'business_name', 'VARCHAR(255) NULL');
      await ensureColumn('printers', 'printer_group_id', 'INT NULL');
      await ensureColumn('printers', 'printer_group_ids', 'JSON NULL');
      await ensureIndex('printers', 'idx_printers_business', 'business_id');
      if (await columnExists('printers', 'location_id')) {
        await ensureUniqueIndex('printers', 'uq_location_lan_ip_port', 'business_id, location_id, ip_address, port');
      } else {
        try {
          const [idxRows] = await db.execute(
            `SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'printers' AND INDEX_NAME = 'uq_business_lan_ip_port'`
          );
          if (!(idxRows[0] && idxRows[0].cnt > 0)) {
            await db.execute('ALTER TABLE printers ADD UNIQUE KEY uq_business_lan_ip_port (business_id, ip_address, port)');
          }
        } catch (_) { }
      }
    }
  } catch (error) {
    console.error('⚠️  ensurePrintersSchema failed:', error.message);
  }
}

/**
 * Printer Groups schema: stores printer groups for Category/Product assignment.
 */
async function ensurePrinterGroupsSchema() {
  try {
    if (!(await tableExists('printer_groups'))) {
      await db.query(`
        CREATE TABLE printer_groups (
          id              INT AUTO_INCREMENT PRIMARY KEY,
          business_id     VARCHAR(50) NOT NULL DEFAULT '100',
          name            VARCHAR(150) NOT NULL,
          description     VARCHAR(255) NULL,
          created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_printer_groups_biz (business_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table printer_groups');
    } else {
      await ensureColumn('printer_groups', 'business_id', "VARCHAR(50) NOT NULL DEFAULT '100'");
      await ensureColumn('printer_groups', 'name', 'VARCHAR(150) NOT NULL');
      await ensureColumn('printer_groups', 'description', 'VARCHAR(255) NULL');
    }
  } catch (error) {
    console.error('⚠️  ensurePrinterGroupsSchema failed:', error.message);
  }
}

/**
 * Terminal-Based Product Sync Tracking schema: normalized per-(product, terminal)
 * tracking table storing which terminals have not yet synchronized product updates.
 */
async function ensureProductSyncTrackingSchema() {
  try {
    if (!(await tableExists('product_sync_tracking'))) {
      await db.query(`
        CREATE TABLE product_sync_tracking (
          id          BIGINT AUTO_INCREMENT PRIMARY KEY,
          business_id VARCHAR(50) NOT NULL DEFAULT '100',
          entity_type ENUM('product', 'modifier', 'modifier_set') NOT NULL DEFAULT 'product',
          entity_id   INT NOT NULL DEFAULT 0,
          terminal_id INT NOT NULL,
          change_type ENUM('created', 'updated', 'deleted') NOT NULL DEFAULT 'updated',
          sync_status ENUM('pending') NOT NULL DEFAULT 'pending',
          created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_sync_biz_entity_term (business_id, entity_type, entity_id, terminal_id),
          KEY idx_product_sync_biz_term (business_id, terminal_id, sync_status),
          KEY idx_product_sync_entity (entity_type, entity_id),
          KEY idx_product_sync_terminal (terminal_id),
          CONSTRAINT fk_product_sync_terminal
            FOREIGN KEY (terminal_id) REFERENCES terminals(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table product_sync_tracking');
    } else {
      await ensureColumn('product_sync_tracking', 'business_id', "VARCHAR(50) NOT NULL DEFAULT '100'");
      await ensureColumn('product_sync_tracking', 'entity_type', "ENUM('product', 'modifier', 'modifier_set') NOT NULL DEFAULT 'product'");
      await ensureColumn('product_sync_tracking', 'entity_id', 'INT NOT NULL DEFAULT 0');
      await ensureColumn('product_sync_tracking', 'terminal_id', 'INT NOT NULL');
      await ensureColumn('product_sync_tracking', 'change_type', "ENUM('created', 'updated', 'deleted') NOT NULL DEFAULT 'updated'");
      await ensureColumn('product_sync_tracking', 'sync_status', "ENUM('pending') NOT NULL DEFAULT 'pending'");

      // Backfill legacy rows keyed by product_id before removing product_id.
      if (await columnExists('product_sync_tracking', 'product_id')) {
        await db.query(
          `UPDATE product_sync_tracking
              SET entity_type = 'product',
                  entity_id   = product_id
            WHERE entity_id = 0 AND product_id IS NOT NULL`
        );
      }

      // Migrate unique key from (business_id, product_id, terminal_id)
      // to (business_id, entity_type, entity_id, terminal_id).
      const [uqRows] = await db.execute(
        `SELECT COUNT(*) AS cnt
           FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME   = 'product_sync_tracking'
            AND INDEX_NAME   = 'uq_sync_biz_entity_term'`
      );
      if (!uqRows[0] || Number(uqRows[0].cnt) === 0) {
        await dropIndex('product_sync_tracking', 'uq_product_sync_prod_term');
        await db.query(
          `DELETE p1 FROM product_sync_tracking p1
            INNER JOIN product_sync_tracking p2
               ON p1.business_id = p2.business_id
              AND p1.entity_type = p2.entity_type
              AND p1.entity_id   = p2.entity_id
              AND p1.terminal_id = p2.terminal_id
              AND p1.id < p2.id`
        );
        await ensureUniqueIndex(
          'product_sync_tracking',
          'uq_sync_biz_entity_term',
          'business_id, entity_type, entity_id, terminal_id'
        );
      }

      await ensureIndex('product_sync_tracking', 'idx_product_sync_biz_term', 'business_id, terminal_id, sync_status');
      await ensureIndex('product_sync_tracking', 'idx_product_sync_entity', 'entity_type, entity_id');
      await ensureIndex('product_sync_tracking', 'idx_product_sync_terminal', 'terminal_id');
      await dropIndex('product_sync_tracking', 'idx_product_sync_prod');
      await dropColumn('product_sync_tracking', 'product_id');

      // Remove any orphaned tracking rows pointing to already-deleted terminals,
      // then ensure ON DELETE CASCADE foreign key onto terminals(id).
      try {
        await db.execute(
          `DELETE pst FROM product_sync_tracking pst
            LEFT JOIN terminals t ON t.id = pst.terminal_id
           WHERE t.id IS NULL`
        );
        const [fks] = await db.execute(
          `SELECT CONSTRAINT_NAME
             FROM information_schema.TABLE_CONSTRAINTS
            WHERE TABLE_SCHEMA = DATABASE()
              AND TABLE_NAME = 'product_sync_tracking'
              AND CONSTRAINT_TYPE = 'FOREIGN KEY'
              AND CONSTRAINT_NAME = 'fk_product_sync_terminal'`
        );
        if (fks.length === 0) {
          await db.query(
            `ALTER TABLE product_sync_tracking
               ADD CONSTRAINT fk_product_sync_terminal
               FOREIGN KEY (terminal_id) REFERENCES terminals(id) ON DELETE CASCADE`
          );
          console.log('🛠️  Added ON DELETE CASCADE FK product_sync_tracking.fk_product_sync_terminal');
        }
      } catch (fkErr) {
        console.warn('⚠️  Could not add fk_product_sync_terminal:', fkErr.message);
      }
    }
  } catch (error) {
    console.error('⚠️  ensureProductSyncTrackingSchema failed:', error.message);
  }
}

/**
 * Split Payments Architecture:
 *
 * 1. Ensures `orders.split_payments JSON NULL` exists for convenient JSON reads and API responses.
 * 2. Ensures `order_payments` table exists for structured, itemized split payments
 *    and exact SQL aggregation (e.g. cash drawer, shift summaries, and payment reports).
 */
async function ensureSplitPaymentsSchema() {
  try {
    if (await tableExists('orders')) {
      await ensureColumn('orders', 'split_payments', 'JSON NULL');
    }

    if (!(await tableExists('order_payments'))) {
      await db.query(`
        CREATE TABLE order_payments (
          id               INT AUTO_INCREMENT PRIMARY KEY,
          order_id         INT NOT NULL,
          order_number     VARCHAR(50) NOT NULL,
          business_id      VARCHAR(50) NOT NULL DEFAULT '100',
          cash_shift_id    INT NULL,
          terminal_id      INT NULL,
          payment_method   VARCHAR(100) NOT NULL,
          amount           DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          reference_number VARCHAR(100) NULL,
          created_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_order_payments_order (order_id),
          KEY idx_order_payments_ord_num (order_number),
          KEY idx_order_payments_shift (cash_shift_id),
          KEY idx_order_payments_terminal (terminal_id),
          KEY idx_order_payments_method (payment_method),
          KEY idx_order_payments_business_created (business_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);
      console.log('🛠️  Created table order_payments');
    } else {
      await ensureColumn('order_payments', 'order_id', 'INT NOT NULL');
      await ensureColumn('order_payments', 'order_number', 'VARCHAR(50) NOT NULL');
      await ensureColumn('order_payments', 'business_id', "VARCHAR(50) NOT NULL DEFAULT '100'");
      await ensureColumn('order_payments', 'cash_shift_id', 'INT NULL');
      await ensureColumn('order_payments', 'terminal_id', 'INT NULL');
      await ensureColumn('order_payments', 'payment_method', 'VARCHAR(100) NOT NULL');
      await ensureColumn('order_payments', 'amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
      await ensureColumn('order_payments', 'reference_number', 'VARCHAR(100) NULL');
      await ensureColumn('order_payments', 'created_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP');

      await ensureIndex('order_payments', 'idx_order_payments_order', 'order_id');
      await ensureIndex('order_payments', 'idx_order_payments_ord_num', 'order_number');
      await ensureIndex('order_payments', 'idx_order_payments_shift', 'cash_shift_id');
      await ensureIndex('order_payments', 'idx_order_payments_terminal', 'terminal_id');
      await ensureIndex('order_payments', 'idx_order_payments_method', 'payment_method');
      await ensureIndex('order_payments', 'idx_order_payments_business_created', 'business_id, created_at');
    }

    // Ensure foreign key onto orders(id) with CASCADE delete
    try {
      await ensureForeignKey(
        'order_payments',
        'fk_order_payments_order',
        '(order_id) REFERENCES orders(id) ON DELETE CASCADE'
      );
    } catch (fkErr) {
      console.warn('⚠️  Could not add fk_order_payments_order:', fkErr.message);
    }
  } catch (error) {
    console.error('⚠️  ensureSplitPaymentsSchema failed:', error.message);
  }
}

/**
 * Smart Ordering Assets & Configuration Schema.
 *
 * Ensures table `smart_order_images` exists for managing landing, banner, and logo assets,
 * and seeds default headline & color settings in `settings` table.
 */
async function ensureSmartOrderAssetsSchema() {
  try {
    if (!(await tableExists('smart_order_images'))) {
      await db.query(`
        CREATE TABLE smart_order_images (
          id INT AUTO_INCREMENT PRIMARY KEY,
          business_id VARCHAR(50) NULL,
          image_type ENUM('landing', 'banner', 'logo') NOT NULL,
          image_url VARCHAR(500) NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_soi_business (business_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table smart_order_images');
    } else {
      await ensureColumn('smart_order_images', 'business_id', 'VARCHAR(50) NULL');
      await ensureColumn('smart_order_images', 'image_type', "ENUM('landing', 'banner', 'logo') NOT NULL");
      await ensureColumn('smart_order_images', 'image_url', 'VARCHAR(500) NOT NULL');
      await ensureColumn('smart_order_images', 'created_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
      await ensureColumn('smart_order_images', 'updated_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
      await ensureIndex('smart_order_images', 'idx_soi_business', 'business_id');
    }

    // Default Smart Ordering Headline settings in `settings` table
    if (!(await columnExists('settings', 'location_id'))) {
      const defaultSmartOrderSettings = [
        { key: 'smart_order_heading_1', value: 'Good Food,' },
        { key: 'smart_order_color_1', value: '#111827' },
        { key: 'smart_order_heading_2', value: 'Great Mood' },
        { key: 'smart_order_color_2', value: '#16a34a' },
      ];

      for (const s of defaultSmartOrderSettings) {
        await db.execute(
          `INSERT INTO settings (setting_key, setting_value)
           VALUES (?, ?)
           ON DUPLICATE KEY UPDATE setting_key = setting_key`,
          [s.key, s.value]
        );
      }
    }
  } catch (error) {
    console.error('⚠️  ensureSmartOrderAssetsSchema failed:', error.message);
  }
}

/**
 * Ensures the `pos_modules` table for Customer Admin module activations.
 */
async function ensureBusinessModulesSchema() {
  try {
    // Customer Admin module activations table: `pos_modules`
    const exists = await tableExists('pos_modules');
    if (!exists) {
      await db.query(`
        CREATE TABLE pos_modules (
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
          module_sales_commission TINYINT(1) NOT NULL DEFAULT 0,
          module_product_tax TINYINT(1) NOT NULL DEFAULT 0,
          module_location_map TINYINT(1) NOT NULL DEFAULT 0,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_pos_modules_business (business_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table pos_modules');
    } else {
      await ensureColumn('pos_modules', 'business_id', 'CHAR(3) NOT NULL');
      await ensureColumn('pos_modules', 'module_dine_in', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'module_quick_sale', 'TINYINT(1) NOT NULL DEFAULT 1');
      await ensureColumn('pos_modules', 'module_analytics_dashboard', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'module_printers', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'module_barcode', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'module_email_configuration', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'module_stock_management', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'module_smart_ordering', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'module_sales_commission', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'module_product_tax', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'module_location_map', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'updated_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
      await ensureIndex('pos_modules', 'idx_pos_modules_business', 'business_id');
    }

    // 3. Initialize default pos_modules row for all existing businesses if missing
    await db.query(`
      INSERT IGNORE INTO pos_modules (
        business_id,
        module_dine_in,
        module_quick_sale,
        module_analytics_dashboard,
        module_printers,
        module_barcode,
        module_email_configuration,
        module_stock_management,
        module_smart_ordering,
        module_sales_commission,
        module_product_tax,
        module_location_map
      )
      SELECT DISTINCT u.business_id, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0
      FROM users u
      WHERE (u.role = 'Admin' OR u.company_name IS NOT NULL)
        AND u.business_id IS NOT NULL
        AND u.business_id != ''
        AND NOT EXISTS (
          SELECT 1
            FROM pos_modules pm
           WHERE CONVERT(pm.business_id USING utf8mb4) COLLATE utf8mb4_general_ci = u.business_id
        )
    `);

    // Ensure Quick Sale remains 1 in pos_modules
    await db.query(`UPDATE pos_modules SET module_quick_sale = 1 WHERE module_quick_sale != 1`);
  } catch (error) {
    console.error('⚠️  ensureBusinessModulesSchema failed:', error.message);
  }
}

/**
 * Ensures mandatory business_id columns, indexes, and VIEW for complete multi-tenant isolation.
 * 1. categories.business_id + idx_categories_biz
 * 2. floors.business_id + idx_floors_biz
 * 3. settings.business_id + idx_settings_biz (business_id, setting_key)
 * 4. payment_methods.business_id + idx_payment_methods_biz
 * 5. VIEW businesses over users
 */
async function ensureMandatoryBusinessIdSchema() {
  try {
    const [adminRows] = await db.query(
      "SELECT business_id FROM users WHERE role = 'Admin' AND business_id IS NOT NULL AND business_id != '' ORDER BY id ASC LIMIT 1"
    );
    const fallbackBizId = (adminRows.length > 0 && adminRows[0].business_id)
      ? String(adminRows[0].business_id).trim()
      : '100';

    // 1. categories table
    const catAdded = await ensureColumn('categories', 'business_id', `VARCHAR(50) NOT NULL DEFAULT '${fallbackBizId}'`);
    if (catAdded) {
      await db.query(`UPDATE categories SET business_id = ? WHERE business_id IS NULL OR business_id = ''`, [fallbackBizId]);
    }
    await ensureIndex('categories', 'idx_categories_biz', 'business_id');

    // 2. floors table
    const floorAdded = await ensureColumn('floors', 'business_id', `VARCHAR(50) NOT NULL DEFAULT '${fallbackBizId}'`);
    if (floorAdded) {
      await db.query(`UPDATE floors SET business_id = ? WHERE business_id IS NULL OR business_id = ''`, [fallbackBizId]);
    }
    await ensureIndex('floors', 'idx_floors_biz', 'business_id');

    // 3. settings table
    const settingsAdded = await ensureColumn('settings', 'business_id', `VARCHAR(50) NOT NULL DEFAULT '${fallbackBizId}'`);
    if (settingsAdded) {
      await db.query(`UPDATE settings SET business_id = ? WHERE business_id IS NULL OR business_id = ''`, [fallbackBizId]);
    }
    await ensureIndex('settings', 'idx_settings_biz', 'business_id, setting_key');

    // 4. payment_methods table
    const pmAdded = await ensureColumn('payment_methods', 'business_id', `VARCHAR(50) NOT NULL DEFAULT '${fallbackBizId}'`);
    if (pmAdded) {
      await db.query(`UPDATE payment_methods SET business_id = ? WHERE business_id IS NULL OR business_id = ''`, [fallbackBizId]);
    }
    await ensureIndex('payment_methods', 'idx_payment_methods_biz', 'business_id');

    // 5. customer_credit_transactions table
    const cctAdded = await ensureColumn('customer_credit_transactions', 'business_id', `VARCHAR(50) NOT NULL DEFAULT '${fallbackBizId}'`);
    if (cctAdded) {
      await db.query(`
        UPDATE customer_credit_transactions t 
        JOIN customers c ON c.id = t.customer_id 
        SET t.business_id = COALESCE(NULLIF(TRIM(c.business_id), ''), ?)
        WHERE t.business_id IS NULL OR t.business_id = ''
      `, [fallbackBizId]);
    }
    await ensureIndex('customer_credit_transactions', 'idx_cct_biz', 'business_id');

    // 6. Ensure indexes on existing business_id columns across tables
    await ensureIndex('users', 'idx_users_business', 'business_id');
    await ensureIndex('orders', 'idx_orders_business_id', 'business_id');
    await ensureIndex('coupons', 'idx_coupons_business_id', 'business_id');
    await ensureIndex('terminals', 'idx_terminals_business_id', 'business_id');
    await ensureIndex('cash_shifts', 'idx_cash_shifts_business_id', 'business_id');
    await ensureIndex('cash_float_transactions', 'idx_cft_business_id', 'business_id');
    await ensureIndex('order_refunds', 'idx_order_refunds_business_id', 'business_id');
    await ensureIndex('kitchen_tickets', 'idx_kitchen_tickets_business_id', 'business_id');

    // 7. Physical table `businesses` for tenant profile, licensing, and Super Admin module permissions
    const [existingViews] = await db.query(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.VIEWS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'businesses'"
    );
    if (existingViews && existingViews.length > 0) {
      await db.query('DROP VIEW businesses');
      console.log('🛠️  Dropped legacy VIEW businesses in favor of base table');
    }

    await db.query(`
      CREATE TABLE IF NOT EXISTS businesses (
        id INT AUTO_INCREMENT PRIMARY KEY,
        business_id CHAR(3) NOT NULL UNIQUE,
        company_name VARCHAR(255) NULL,
        owner_name VARCHAR(255) NULL,
        email VARCHAR(255) NULL,
        phone VARCHAR(50) NULL,
        industry VARCHAR(100) DEFAULT 'Hospitality',
        status ENUM('Active', 'Inactive', 'Suspended') NOT NULL DEFAULT 'Active',
        customer_id VARCHAR(255) NULL,
        default_location_id INT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_businesses_biz (business_id),
        INDEX idx_businesses_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
    `);

    const [bizColRows] = await db.execute(
      `SELECT TABLE_COLLATION FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'businesses' LIMIT 1`
    );
    if (bizColRows[0]?.TABLE_COLLATION && bizColRows[0].TABLE_COLLATION !== 'utf8mb4_general_ci') {
      await db.query('ALTER TABLE businesses CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    }

    // Ensure profile columns on businesses if table already existed
    await ensureColumn('businesses', 'company_name', 'VARCHAR(255) NULL');
    await ensureColumn('businesses', 'owner_name', 'VARCHAR(255) NULL');
    await ensureColumn('businesses', 'email', 'VARCHAR(255) NULL');
    await ensureColumn('businesses', 'phone', 'VARCHAR(50) NULL');
    await ensureColumn('businesses', 'industry', 'VARCHAR(100) DEFAULT "Hospitality"');
    await ensureColumn('businesses', 'status', "ENUM('Active', 'Inactive', 'Suspended') NOT NULL DEFAULT 'Active'");
    await ensureColumn('businesses', 'customer_id', 'VARCHAR(255) NULL');
    await ensureColumn('businesses', 'default_location_id', 'INT NULL');

    // 8. Safely migrate existing business profile data from users table into businesses base table
    const hasUserStatusCol = await columnExists('users', 'status');
    const userStatusSelect = hasUserStatusCol ? "COALESCE(u.status, 'Active')" : "'Active'";
    const userStatusUpdate = hasUserStatusCol ? 'status = VALUES(status),\n        ' : '';
    await db.query(`
      INSERT INTO businesses (
        business_id, company_name, owner_name, email, phone, industry,
        status, customer_id, created_at
      )
      SELECT 
        u.business_id,
        MAX(COALESCE(NULLIF(u.company_name, ''), u.username)) AS company_name,
        MAX(COALESCE(NULLIF(u.owner_name, ''), u.username)) AS owner_name,
        MAX(u.email) AS email,
        MAX(u.phone) AS phone,
        MAX(COALESCE(NULLIF(u.industry, ''), 'Hospitality')) AS industry,
        MAX(${userStatusSelect}) AS status,
        MAX(u.customer_id) AS customer_id,
        MIN(u.created_at) AS created_at
      FROM users u
      WHERE (u.role = 'Admin' OR u.company_name IS NOT NULL)
        AND u.business_id IS NOT NULL AND u.business_id != ''
      GROUP BY u.business_id
      ON DUPLICATE KEY UPDATE
        company_name = VALUES(company_name),
        owner_name = VALUES(owner_name),
        email = VALUES(email),
        phone = VALUES(phone),
        industry = VALUES(industry),
        ${userStatusUpdate}customer_id = VALUES(customer_id);
    `);
    console.log('🛠️  Ensured base table businesses, columns/indexes, and migrated data from users');
  } catch (error) {
    console.error('⚠️  ensureMandatoryBusinessIdSchema failed:', error.message);
  }
}

async function ensureDynamicQrSchema() {
  try {
    const { ensureDynamicQrTable } = require('../services/dynamicQrService');
    await ensureDynamicQrTable();
    console.log('🛠️  Ensured dynamic_qr_tokens schema');
  } catch (error) {
    console.error('⚠️  ensureDynamicQrSchema failed:', error.message);
  }
}

/**
 * Ensures the `settings` table contains `business_id` and `order_type` columns,
 * and initializes default QR Order Type (0 = Dynamic QR) per business without
 * touching existing settings records.
 */
async function ensureQrOrderTypeSchema() {
  try {
    await ensureColumn('settings', 'business_id', "VARCHAR(50) NOT NULL DEFAULT '988'");
    const orderTypeAdded = await ensureColumn('settings', 'order_type', 'TINYINT(1) NOT NULL DEFAULT 0');
    await ensureIndex('settings', 'idx_settings_biz', 'business_id, setting_key');

    if (orderTypeAdded) {
      await db.execute(
        `UPDATE settings
            SET order_type = CASE WHEN TRIM(setting_value) = '1' THEN 1 ELSE 0 END
          WHERE setting_key = 'qr_order_type'`
      );
    }

    // Seed default Dynamic QR (0) for every business missing a qr_order_type row.
    if (!(await columnExists('settings', 'location_id'))) {
      if (await tableExists('businesses')) {
        await db.execute(
          `INSERT IGNORE INTO settings (business_id, setting_key, setting_value, order_type)
           SELECT DISTINCT business_id, 'qr_order_type', '0', 0
             FROM businesses
            WHERE business_id IS NOT NULL AND business_id != ''`
        );
      }
      if (await tableExists('users')) {
        await db.execute(
          `INSERT IGNORE INTO settings (business_id, setting_key, setting_value, order_type)
           SELECT DISTINCT business_id, 'qr_order_type', '0', 0
             FROM users
            WHERE business_id IS NOT NULL AND business_id != ''`
        );
      }
    }

    console.log('🛠️  Ensured settings.order_type schema & business defaults (0 = Dynamic QR)');
  } catch (error) {
    console.error('⚠️  ensureQrOrderTypeSchema failed:', error.message);
  }
}

async function ensureMultiTaxSchema() {
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS taxes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        business_id VARCHAR(50) NOT NULL,
        name VARCHAR(100) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_taxes_biz_id (business_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS tax_groups (
        id INT AUTO_INCREMENT PRIMARY KEY,
        business_id VARCHAR(50) NOT NULL,
        name VARCHAR(120) NOT NULL,
        description VARCHAR(255) NULL DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_tax_groups_biz_id (business_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS tax_group_taxes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tax_group_id INT NOT NULL,
        tax_id INT NOT NULL,
        display_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_tax_group_tax (tax_group_id, tax_id),
        INDEX idx_tgt_tax (tax_id),
        CONSTRAINT fk_tgt_group FOREIGN KEY (tax_group_id) REFERENCES tax_groups(id) ON DELETE CASCADE,
        CONSTRAINT fk_tgt_tax FOREIGN KEY (tax_id) REFERENCES taxes(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    if (await tableExists('products')) {
      const [colRows] = await db.execute(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'tax_group_id'`
      );
      if (colRows.length > 0) {
        try {
          const [fkRows] = await db.execute(
            `SELECT CONSTRAINT_NAME
             FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = 'products'
               AND CONSTRAINT_NAME = 'fk_products_tax_group'`
          );
          if (fkRows.length > 0) {
            await db.execute('ALTER TABLE products DROP FOREIGN KEY fk_products_tax_group');
          }
          const [idxRows] = await db.execute(
            `SHOW INDEX FROM products WHERE Key_name = 'idx_products_tax_group'`
          );
          if (idxRows.length > 0) {
            await db.execute('ALTER TABLE products DROP INDEX idx_products_tax_group');
          }
          await db.execute('ALTER TABLE products DROP COLUMN tax_group_id');
        } catch (dropErr) {
          console.warn('⚠️  Drop products.tax_group_id skipped:', dropErr.message);
        }
      }
    }

    if (await tableExists('orders')) {
      await ensureColumn('orders', 'tax_group_id', 'INT NULL DEFAULT NULL');
      await ensureColumn('orders', 'tax_group_name', 'VARCHAR(120) NULL DEFAULT NULL');
      await ensureColumn('orders', 'tax_breakdown', 'JSON NULL DEFAULT NULL');
      await ensureColumn('orders', 'refunded_tax_breakdown', 'JSON NULL DEFAULT NULL');
    }

    if (await tableExists('order_items')) {
      for (const obsoleteCol of ['tax_group_id', 'tax_group_name']) {
        try {
          const [oiColRows] = await db.execute(
            `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_items' AND COLUMN_NAME = ?`,
            [obsoleteCol]
          );
          if (oiColRows.length > 0) {
            await db.execute(`ALTER TABLE order_items DROP COLUMN ${obsoleteCol}`);
          }
        } catch (_) { }
      }
      await ensureColumn('order_items', 'tax_breakdown', 'JSON NULL DEFAULT NULL');
      await ensureColumn('order_items', 'refunded_tax_amount', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('order_items', 'refunded_tax_breakdown', 'JSON NULL DEFAULT NULL');
    }

    if (await tableExists('order_refunds')) {
      await ensureColumn('order_refunds', 'refund_tax_breakdown', 'JSON NULL DEFAULT NULL');
    }

    console.log('🛠️  Ensured Multi-Tax, Tax Groups & Order Tax Snapshot schema');
  } catch (error) {
    console.error('⚠️  ensureMultiTaxSchema failed:', error.message);
  }
}

async function ensureProductWiseTaxSchema() {
  try {
    if (await tableExists('locations')) {
      await ensureColumn('locations', 'module_product_tax', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('locations', 'module_location_map', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('locations', 'module_online_mode', 'TINYINT(1) NOT NULL DEFAULT 1');
      await ensureColumn('locations', 'module_food_delivery', 'TINYINT(1) NOT NULL DEFAULT 1');
    }
    if (await tableExists('pos_modules')) {
      await ensureColumn('pos_modules', 'module_product_tax', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('pos_modules', 'module_location_map', 'TINYINT(1) NOT NULL DEFAULT 0');
    }
    if (await tableExists('product_locations')) {
      await ensureColumn('product_locations', 'product_tax_enabled', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('product_locations', 'product_tax_type', 'VARCHAR(32) NULL DEFAULT NULL');
      await ensureColumn('product_locations', 'product_tax_id', 'INT NULL DEFAULT NULL');
      await ensureColumn('product_locations', 'product_tax_group_id', 'INT NULL DEFAULT NULL');
      await ensureColumn('product_locations', 'product_tax_name', 'VARCHAR(100) NULL DEFAULT NULL');
      await ensureColumn('product_locations', 'product_tax_percentage', 'DECIMAL(5, 2) NULL DEFAULT NULL');
      await ensureIndex('product_locations', 'idx_pl_product_tax', 'business_id, location_id, product_tax_enabled');
    }

    console.log('🛠️  Ensured Product-Wise Tax module & product_locations schema');
  } catch (error) {
    console.error('⚠️  ensureProductWiseTaxSchema failed:', error.message);
  }
}

async function ensureProductVariationsSchema() {
  try {
    if (await tableExists('products')) {
      await ensureColumn('products', 'has_variations', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureIndex('products', 'idx_products_biz_var', 'business_id, has_variations');
    }

    await db.execute(`
      CREATE TABLE IF NOT EXISTS variation_attributes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        business_id VARCHAR(50) NOT NULL,
        name VARCHAR(100) NOT NULL,
        display_order INT NOT NULL DEFAULT 0,
        status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
        is_deleted TINYINT(1) NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_va_biz_status (business_id, is_deleted, status, display_order),
        UNIQUE KEY uq_va_biz_name (business_id, name)
      )
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS variation_options (
        id INT AUTO_INCREMENT PRIMARY KEY,
        business_id VARCHAR(50) NOT NULL,
        attribute_id INT NOT NULL,
        name VARCHAR(100) NOT NULL,
        color_hex VARCHAR(16) NULL DEFAULT NULL,
        display_order INT NOT NULL DEFAULT 0,
        status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
        is_deleted TINYINT(1) NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        CONSTRAINT fk_vo_attribute FOREIGN KEY (attribute_id) REFERENCES variation_attributes(id) ON DELETE CASCADE,
        KEY idx_vo_attr_order (attribute_id, is_deleted, display_order),
        UNIQUE KEY uq_vo_attr_name (business_id, attribute_id, name)
      )
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS product_variation_attributes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        business_id VARCHAR(50) NOT NULL,
        product_id INT NOT NULL,
        attribute_id INT NOT NULL,
        display_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT fk_pva_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
        CONSTRAINT fk_pva_attribute FOREIGN KEY (attribute_id) REFERENCES variation_attributes(id) ON DELETE CASCADE,
        UNIQUE KEY uq_pva_prod_attr (product_id, attribute_id),
        KEY idx_pva_biz_prod (business_id, product_id, display_order)
      )
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS product_variations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        business_id VARCHAR(50) NOT NULL,
        product_id INT NOT NULL,
        variation_key VARCHAR(255) NOT NULL,
        combination_label VARCHAR(255) NOT NULL,
        sku VARCHAR(64) NULL DEFAULT NULL,
        barcode VARCHAR(64) NULL DEFAULT NULL,
        image_url VARCHAR(255) NULL DEFAULT NULL,
        is_default TINYINT(1) NOT NULL DEFAULT 0,
        is_deleted TINYINT(1) NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        CONSTRAINT fk_pv_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
        UNIQUE KEY uq_pv_prod_key (product_id, variation_key),
        UNIQUE KEY uq_pv_biz_sku (business_id, sku),
        UNIQUE KEY uq_pv_biz_barcode (business_id, barcode),
        KEY idx_pv_biz_prod (business_id, product_id, is_deleted)
      )
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS product_variation_options (
        id INT AUTO_INCREMENT PRIMARY KEY,
        business_id VARCHAR(50) NOT NULL,
        variation_id INT NOT NULL,
        attribute_id INT NOT NULL,
        option_id INT NOT NULL,
        CONSTRAINT fk_pvo_variation FOREIGN KEY (variation_id) REFERENCES product_variations(id) ON DELETE CASCADE,
        CONSTRAINT fk_pvo_attribute FOREIGN KEY (attribute_id) REFERENCES variation_attributes(id) ON DELETE CASCADE,
        CONSTRAINT fk_pvo_option FOREIGN KEY (option_id) REFERENCES variation_options(id) ON DELETE CASCADE,
        UNIQUE KEY uq_pvo_var_attr (variation_id, attribute_id),
        KEY idx_pvo_option (option_id),
        KEY idx_pvo_attr_opt (business_id, attribute_id, option_id)
      )
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS product_variation_locations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        business_id VARCHAR(50) NOT NULL,
        product_id INT NOT NULL,
        variation_id INT NOT NULL,
        location_id INT NOT NULL,
        price DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
        track_stock TINYINT(1) NOT NULL DEFAULT 0,
        stock_status ENUM('InStock', 'OutOfStock') NOT NULL DEFAULT 'InStock',
        status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        CONSTRAINT fk_pvl_variation FOREIGN KEY (variation_id) REFERENCES product_variations(id) ON DELETE CASCADE,
        CONSTRAINT fk_pvl_location FOREIGN KEY (location_id) REFERENCES locations(id) ON DELETE CASCADE,
        UNIQUE KEY uq_pvl_var_loc (variation_id, location_id),
        KEY idx_pvl_biz_loc_prod (business_id, location_id, product_id),
        KEY idx_pvl_loc_status (business_id, location_id, status, stock_status)
      )
    `);

    if (await tableExists('order_items')) {
      await ensureColumn('order_items', 'variation_id', 'INT NULL DEFAULT NULL');
      await ensureColumn('order_items', 'variation_sku', 'VARCHAR(64) NULL DEFAULT NULL');
      await ensureColumn('order_items', 'variation_barcode', 'VARCHAR(64) NULL DEFAULT NULL');
      await ensureColumn('order_items', 'variation_label', 'VARCHAR(255) NULL DEFAULT NULL');
      await ensureColumn('order_items', 'variation_options_json', 'JSON NULL DEFAULT NULL');
      await ensureIndex('order_items', 'idx_order_items_variation', 'variation_id');
    }

    if (await tableExists('stock_movements')) {
      await ensureColumn('stock_movements', 'variation_id', 'INT NULL DEFAULT NULL');
      await ensureIndex(
        'stock_movements',
        'idx_sm_biz_loc_var_created',
        'business_id, location_id, variation_id, created_at'
      );
    }

    console.log('🛠️  Ensured Product Variations schema');
  } catch (error) {
    console.error('⚠️  ensureProductVariationsSchema failed:', error.message);
  }
}

async function ensureCustomerPointsSchema() {
  try {
    // 1. Add exact three new columns to the existing settings table
    await ensureColumn('settings', 'points_value', 'INT NOT NULL DEFAULT 100');
    await ensureColumn('settings', 'points_min_order_amount', 'DECIMAL(10, 2) NOT NULL DEFAULT 10.00');
    await ensureColumn('settings', 'points_redeem_amount', 'DECIMAL(10, 2) NOT NULL DEFAULT 1.00');

    // 2. Ensure exact one points column on customers table
    await ensureColumn('customers', 'points', 'INT NOT NULL DEFAULT 0');
    await db.query('UPDATE customers SET points = 0 WHERE points IS NULL');

    // 3. Seed & sync default points settings for every business_id cleanly
    const [b1Rows] = await db.query(
      "SELECT DISTINCT business_id FROM businesses WHERE business_id IS NOT NULL AND business_id != ''"
    );
    const [b2Rows] = await db.query(
      "SELECT DISTINCT business_id FROM settings WHERE business_id IS NOT NULL AND business_id != ''"
    );
    const bizSet = new Set();
    for (const r of b1Rows) bizSet.add(String(r.business_id).trim());
    for (const r of b2Rows) bizSet.add(String(r.business_id).trim());

    const { getBusinessPointsConfig, saveBusinessPointsConfig, DEFAULT_POINTS_VALUE, DEFAULT_POINTS_MIN_ORDER_AMOUNT, DEFAULT_POINTS_REDEEM_AMOUNT } = require('../utils/pointsHelper');

    const hasSettingsLoc = await columnExists('settings', 'location_id');
    if (hasSettingsLoc) {
      // Per-location points defaults are seeded by ensureLocationSchema / locationController
      return;
    }

    for (const bizId of bizSet) {
      if (!bizId) continue;

      const [existingKv] = await db.query(
        `SELECT setting_key, setting_value
           FROM settings
          WHERE business_id = ?
            AND setting_key IN ('points_value', 'points_min_order_amount', 'points_redeem_amount')`,
        [bizId]
      );

      if (existingKv.length < 3) {
        const current = await getBusinessPointsConfig(db, bizId);
        await saveBusinessPointsConfig(db, bizId, {
          points_value: current.points_value ?? DEFAULT_POINTS_VALUE,
          points_min_order_amount: current.points_min_order_amount ?? DEFAULT_POINTS_MIN_ORDER_AMOUNT,
          points_redeem_amount: current.points_redeem_amount ?? DEFAULT_POINTS_REDEEM_AMOUNT,
        });
      } else {
        const current = await getBusinessPointsConfig(db, bizId);
        await db.query(
          `UPDATE settings
              SET points_value = ?,
                  points_min_order_amount = ?,
                  points_redeem_amount = ?
            WHERE business_id = ?`,
          [
            current.points_value,
            current.points_min_order_amount.toFixed(2),
            current.points_redeem_amount.toFixed(2),
            bizId,
          ]
        );
      }

      // Ensure Points payment method exists for each business that has payment_methods
      const [pmCountRows] = await db.query(
        'SELECT COUNT(*) AS cnt FROM payment_methods WHERE business_id = ?',
        [bizId]
      );
      if ((pmCountRows[0]?.cnt || 0) > 0) {
        const [ptsPmRows] = await db.query(
          `SELECT id FROM payment_methods
            WHERE business_id = ? AND (LOWER(code) = 'points' OR LOWER(TRIM(name)) = 'points')
            LIMIT 1`,
          [bizId]
        );
        if (ptsPmRows.length === 0) {
          const [insPts] = await db.query(
            `INSERT INTO payment_methods (name, code, is_permanent, business_id)
             VALUES ('Points', 'points', 0, ?)`,
            [bizId]
          );
          if (insPts?.insertId && await tableExists('payment_method_locations') && await tableExists('locations')) {
            const [locRows] = await db.query('SELECT id FROM locations WHERE business_id = ?', [bizId]);
            for (const lr of locRows) {
              await db.query(
                `INSERT IGNORE INTO payment_method_locations
                   (business_id, payment_method_id, location_id, is_enabled, display_order, available_in)
                 VALUES (?, ?, ?, 1, 7, 'POS')`,
                [bizId, insPts.insertId, lr.id]
              );
            }
          }
        }
      }
    }
  } catch (error) {
    console.error('⚠️  ensureCustomerPointsSchema failed:', error.message);
  }
}

async function dropForeignKeysReferencingOrders(tableName) {
  if (!(await tableExists(tableName))) return;
  const [fkRows] = await db.execute(
    `SELECT CONSTRAINT_NAME
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
        AND REFERENCED_TABLE_NAME = 'orders'`,
    [tableName]
  );
  const seen = new Set();
  for (const row of fkRows) {
    const constraintName = row.CONSTRAINT_NAME;
    if (!constraintName || seen.has(constraintName)) continue;
    seen.add(constraintName);
    await db.query(`ALTER TABLE \`${tableName}\` DROP FOREIGN KEY \`${constraintName}\``);
    console.log(`🛠️  Dropped FK ${tableName}.${constraintName} -> orders(id)`);
  }
}

function buildColumnDefinitionFromMeta(col) {
  let def = `${col.COLUMN_TYPE} ${col.IS_NULLABLE === 'NO' ? 'NOT NULL' : 'NULL'}`;
  if (col.COLUMN_DEFAULT !== null && col.COLUMN_DEFAULT !== undefined) {
    const rawDef = String(col.COLUMN_DEFAULT);
    const upperDef = rawDef.toUpperCase();
    const isKeywordDefault =
      upperDef === 'CURRENT_TIMESTAMP' ||
      upperDef.startsWith('CURRENT_TIMESTAMP(') ||
      upperDef === 'NULL';
    if (isKeywordDefault) {
      def += ` DEFAULT ${rawDef}`;
    } else if (/^-?\d+(\.\d+)?$/.test(rawDef) && /int|decimal|float|double|tinyint|bit/i.test(col.COLUMN_TYPE)) {
      def += ` DEFAULT ${rawDef}`;
    } else {
      const escaped = rawDef.replace(/'/g, "''");
      def += ` DEFAULT '${escaped}'`;
    }
  }
  if (col.EXTRA && /on update current_timestamp/i.test(col.EXTRA)) {
    def += ` ${col.EXTRA}`;
  }
  return def;
}

/**
 * Creates and synchronizes the `transactions` table with the exact same
 * columns, data types, defaults, and indexes as `orders`, without modifying `orders`.
 */
async function ensureTransactionsSchema() {
  try {
    if (!(await tableExists('orders'))) return;

    if (!(await tableExists('transactions'))) {
      await db.query('CREATE TABLE IF NOT EXISTS transactions LIKE orders');
      console.log('🛠️  Created table transactions LIKE orders');
    } else {
      // Keep `transactions` column-for-column identical to `orders` if columns evolved.
      const [orderCols] = await db.execute(
        `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'
            AND COALESCE(EXTRA, '') NOT LIKE '%GENERATED%'
          ORDER BY ORDINAL_POSITION ASC`
      );
      const [txCols] = await db.execute(
        `SELECT COLUMN_NAME
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transactions'`
      );
      const txColSet = new Set(txCols.map((c) => c.COLUMN_NAME));
      for (const col of orderCols) {
        if (!txColSet.has(col.COLUMN_NAME)) {
          await db.query(
            `ALTER TABLE \`transactions\` ADD COLUMN \`${col.COLUMN_NAME}\` ${buildColumnDefinitionFromMeta(col)}`
          );
          console.log(`🛠️  Added mirrored column transactions.${col.COLUMN_NAME}`);
        }
      }
    }

    // Pre-completion child tables reference active orders in `transactions`
    // before those rows transfer to `orders`; drop only their orders(id) FK constraints
    // cleanly without touching the `orders` table itself.
    for (const childTable of [
      'order_items',
      'kitchen_tickets',
      'order_kitchen_items',
      'kitchen_print_batches',
    ]) {
      await dropForeignKeysReferencingOrders(childTable);
    }

    // One-time safe migration of any pre-existing Pending / KitchenIn rows out of `orders`
    // into `transactions`, deleting from `orders` only after confirming insertion.
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [openLegacyRows] = await conn.execute(
        `SELECT o.id
           FROM orders o
          WHERE o.order_status IN ('Pending', 'KitchenIn')
            AND NOT EXISTS (SELECT 1 FROM order_payments op WHERE op.order_id = o.id)
            AND NOT EXISTS (SELECT 1 FROM order_refunds r WHERE r.order_id = o.id)
            AND NOT EXISTS (SELECT 1 FROM sales_coupon_details s WHERE s.sale_id = o.id)
          FOR UPDATE`
      );
      if (openLegacyRows.length > 0) {
        const [sharedCols] = await conn.execute(
          `SELECT c1.COLUMN_NAME
             FROM information_schema.COLUMNS c1
             INNER JOIN information_schema.COLUMNS c2
               ON c2.TABLE_SCHEMA = c1.TABLE_SCHEMA
              AND c2.TABLE_NAME = 'transactions'
              AND c2.COLUMN_NAME = c1.COLUMN_NAME
            WHERE c1.TABLE_SCHEMA = DATABASE()
              AND c1.TABLE_NAME = 'orders'
              AND COALESCE(c1.EXTRA, '') NOT LIKE '%GENERATED%'
              AND COALESCE(c2.EXTRA, '') NOT LIKE '%GENERATED%'
            ORDER BY c1.ORDINAL_POSITION ASC`
        );
        const colSql = sharedCols.map((c) => `\`${c.COLUMN_NAME}\``).join(', ');
        const ids = openLegacyRows.map((r) => r.id);
        const placeholders = ids.map(() => '?').join(', ');

        await conn.execute(
          `INSERT IGNORE INTO transactions (${colSql})
           SELECT ${colSql} FROM orders WHERE id IN (${placeholders})`,
          ids
        );
        await conn.execute(
          `DELETE o FROM orders o
           INNER JOIN transactions t ON t.id = o.id
           WHERE o.id IN (${placeholders}) AND o.order_status IN ('Pending', 'KitchenIn')`,
          ids
        );
        console.log(`🛠️  Migrated ${ids.length} active Pending/KitchenIn order(s) to transactions`);
      }
      await conn.commit();
    } catch (migErr) {
      try { await conn.rollback(); } catch (_) { }
      console.error('⚠️  ensureTransactionsSchema active order migration warning:', migErr.message);
    } finally {
      conn.release();
    }

    // Align `transactions` AUTO_INCREMENT above max ID across both tables.
    const [[maxRow]] = await db.execute(
      `SELECT GREATEST(
         COALESCE((SELECT MAX(id) FROM orders), 0),
         COALESCE((SELECT MAX(id) FROM transactions), 0)
       ) + 1 AS next_id`
    );
    const nextAi = Math.max(1, parseInt(maxRow?.next_id, 10) || 1);
    await db.query(`ALTER TABLE transactions AUTO_INCREMENT = ${nextAi}`);
  } catch (error) {
    console.error('⚠️  ensureTransactionsSchema failed:', error.message);
  }
}

/**
 * Centralized Modifiers, Modifier Sets & Immutable Order Modifier Snapshots:
 * - modifiers: independent modifier master items (Reusable across sets)
 * - modifier_sets: min/max rules + active status
 * - modifier_set_products: many-to-many product <-> modifier_set links
 * - modifier_set_modifiers: many-to-many modifier_set <-> modifier links
 * - order_items + order_item_modifiers: immutable order-time snapshots
 *   (order_item_modifiers intentionally holds no FK onto orders(id) so active
 *   `transactions` and settled `orders` transfers remain atomic and lossless).
 */
async function ensureModifierSetsSchema() {
  try {
    if (!(await tableExists('modifiers'))) {
      await db.query(`
        CREATE TABLE modifiers (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          business_id VARCHAR(50) NOT NULL,
          name        VARCHAR(150) NOT NULL,
          is_deleted  TINYINT(1) NOT NULL DEFAULT 0,
          created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_modifiers_biz_del (business_id, is_deleted),
          KEY idx_modifiers_biz_name (business_id, name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table modifiers');
    } else {
      await ensureColumn('modifiers', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureColumn('modifiers', 'name', 'VARCHAR(150) NOT NULL');
      await ensureColumn('modifiers', 'is_deleted', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureIndex('modifiers', 'idx_modifiers_biz_del', 'business_id, is_deleted');
      await ensureIndex('modifiers', 'idx_modifiers_biz_name', 'business_id, name');
    }

    if (!(await tableExists('modifier_sets'))) {
      await db.query(`
        CREATE TABLE modifier_sets (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          business_id   VARCHAR(50) NOT NULL,
          name          VARCHAR(150) NOT NULL,
          is_deleted    TINYINT(1) NOT NULL DEFAULT 0,
          created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_mod_sets_biz_del (business_id, is_deleted)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table modifier_sets');
    } else {
      await ensureColumn('modifier_sets', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureColumn('modifier_sets', 'name', 'VARCHAR(150) NOT NULL');
      await ensureColumn('modifier_sets', 'is_deleted', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureIndex('modifier_sets', 'idx_mod_sets_biz_del', 'business_id, is_deleted');
    }

    if (!(await tableExists('modifier_set_products'))) {
      await db.query(`
        CREATE TABLE modifier_set_products (
          id              INT AUTO_INCREMENT PRIMARY KEY,
          business_id     VARCHAR(50) NOT NULL,
          modifier_set_id INT NOT NULL,
          product_id      INT NOT NULL,
          display_order   INT NOT NULL DEFAULT 0,
          created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_msp_set_product (modifier_set_id, product_id),
          KEY idx_msp_biz_product (business_id, product_id),
          KEY idx_msp_biz_set (business_id, modifier_set_id),
          CONSTRAINT fk_msp_modifier_set FOREIGN KEY (modifier_set_id) REFERENCES modifier_sets(id) ON DELETE CASCADE,
          CONSTRAINT fk_msp_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table modifier_set_products');
    } else {
      await ensureColumn('modifier_set_products', 'display_order', 'INT NOT NULL DEFAULT 0');
      await ensureUniqueIndex('modifier_set_products', 'uq_msp_set_product', 'modifier_set_id, product_id');
      await ensureIndex('modifier_set_products', 'idx_msp_biz_product', 'business_id, product_id');
      await ensureIndex('modifier_set_products', 'idx_msp_biz_set', 'business_id, modifier_set_id');
    }

    if (!(await tableExists('modifier_set_modifiers'))) {
      await db.query(`
        CREATE TABLE modifier_set_modifiers (
          id              INT AUTO_INCREMENT PRIMARY KEY,
          business_id     VARCHAR(50) NOT NULL,
          modifier_set_id INT NOT NULL,
          modifier_id     INT NOT NULL,
          display_order   INT NOT NULL DEFAULT 0,
          created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_msm_set_modifier (modifier_set_id, modifier_id),
          KEY idx_msm_biz_set (business_id, modifier_set_id),
          KEY idx_msm_modifier (modifier_id),
          CONSTRAINT fk_msm_modifier_set FOREIGN KEY (modifier_set_id) REFERENCES modifier_sets(id) ON DELETE CASCADE,
          CONSTRAINT fk_msm_modifier FOREIGN KEY (modifier_id) REFERENCES modifiers(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table modifier_set_modifiers');
    } else {
      await ensureColumn('modifier_set_modifiers', 'display_order', 'INT NOT NULL DEFAULT 0');
      await ensureUniqueIndex('modifier_set_modifiers', 'uq_msm_set_modifier', 'modifier_set_id, modifier_id');
      await ensureIndex('modifier_set_modifiers', 'idx_msm_biz_set', 'business_id, modifier_set_id');
      await ensureIndex('modifier_set_modifiers', 'idx_msm_modifier', 'modifier_id');
    }

    if (await tableExists('order_items')) {
      await ensureColumnLength('order_items', 'product_name', 'TEXT NOT NULL', 5000);
      await ensureColumn('order_items', 'product_type', "ENUM('normal', 'modifier', 'combo') NULL DEFAULT 'normal'");
      await ensureColumn('order_items', 'base_price', 'DECIMAL(10,2) NULL DEFAULT NULL');
      await ensureColumn('order_items', 'modifiers_total', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
      await ensureColumn('order_items', 'combo_items_json', 'LONGTEXT NULL');
    }

    if (!(await tableExists('order_item_modifiers'))) {
      await db.query(`
        CREATE TABLE order_item_modifiers (
          id                     INT AUTO_INCREMENT PRIMARY KEY,
          order_id               INT NOT NULL,
          order_item_id          INT NOT NULL,
          business_id            VARCHAR(50) NOT NULL,
          parent_product_id      INT NULL,
          included_product_id    INT NULL,
          included_product_name  VARCHAR(150) NULL,
          included_product_price DECIMAL(10,2) NULL,
          modifier_set_id        INT NULL,
          modifier_set_name      VARCHAR(150) NULL,
          modifier_id            INT NULL,
          modifier_name          VARCHAR(150) NOT NULL,
          unit_price             DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          quantity               INT NOT NULL DEFAULT 1,
          total_quantity         INT NOT NULL DEFAULT 1,
          total_price            DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          created_at             TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_oim_order (order_id),
          KEY idx_oim_order_item (order_item_id),
          KEY idx_oim_biz_order (business_id, order_id),
          CONSTRAINT fk_oim_order_item FOREIGN KEY (order_item_id) REFERENCES order_items(id) ON DELETE CASCADE,
          CONSTRAINT fk_oim_modifier_set FOREIGN KEY (modifier_set_id) REFERENCES modifier_sets(id) ON DELETE SET NULL,
          CONSTRAINT fk_oim_modifier FOREIGN KEY (modifier_id) REFERENCES modifiers(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      console.log('🛠️  Created table order_item_modifiers');
    } else {
      await ensureColumn('order_item_modifiers', 'parent_product_id', 'INT NULL');
      await ensureColumn('order_item_modifiers', 'included_product_id', 'INT NULL');
      await ensureColumn('order_item_modifiers', 'included_product_name', 'VARCHAR(150) NULL');
      await ensureColumn('order_item_modifiers', 'included_product_price', 'DECIMAL(10,2) NULL');
      await ensureColumn('order_item_modifiers', 'modifier_set_id', 'INT NULL');
      await ensureColumn('order_item_modifiers', 'modifier_set_name', 'VARCHAR(150) NULL');
      await ensureColumn('order_item_modifiers', 'modifier_id', 'INT NULL');
      await ensureColumn('order_item_modifiers', 'total_quantity', 'INT NOT NULL DEFAULT 1');
      await ensureColumn('order_item_modifiers', 'total_price', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
      await ensureIndex('order_item_modifiers', 'idx_oim_order', 'order_id');
      await ensureIndex('order_item_modifiers', 'idx_oim_order_item', 'order_item_id');
      await ensureIndex('order_item_modifiers', 'idx_oim_biz_order', 'business_id, order_id');
    }

    await migrateLegacyProductModifiersAndDropTable();
  } catch (error) {
    console.error('⚠️  ensureModifierSetsSchema failed:', error.message);
  }
}

/**
 * Idempotently migrates any rows from the legacy `product_modifiers` table into
 * centralized `modifiers` + `modifier_sets` inside a transaction before dropping
 * the deprecated `product_modifiers` table.
 */
async function migrateLegacyProductModifiersAndDropTable() {
  if (!(await tableExists('product_modifiers'))) return;

  const [cols] = await db.execute(
    `SELECT COLUMN_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'product_modifiers'
        AND COLUMN_NAME IN ('product_id', 'name', 'price')`
  );
  if (cols.length < 3) return;

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const [legacyRows] = await conn.execute(
      `SELECT pm.id, pm.product_id, pm.name, pm.price,
              p.business_id, p.name AS product_name
         FROM product_modifiers pm
        INNER JOIN products p ON p.id = pm.product_id
        ORDER BY pm.product_id ASC, pm.id ASC`
    );

    if (legacyRows.length > 0) {
      let fallbackBizId = null;
      const getFallbackBizId = async () => {
        if (fallbackBizId) return fallbackBizId;
        const [bizRows] = await conn.execute(
          'SELECT business_id FROM businesses ORDER BY id ASC LIMIT 1'
        );
        fallbackBizId = bizRows[0]?.business_id ? String(bizRows[0].business_id).trim() : '100';
        return fallbackBizId;
      };

      const grouped = new Map();
      for (const row of legacyRows) {
        const pid = Number(row.product_id);
        const biz = row.business_id ? String(row.business_id).trim() : await getFallbackBizId();
        const key = `${biz}::${pid}`;
        if (!grouped.has(key)) {
          grouped.set(key, {
            businessId: biz,
            productId: pid,
            productName: row.product_name || `Product #${pid}`,
            modifiers: [],
          });
        }
        grouped.get(key).modifiers.push({
          name: row.name,
          price: row.price,
        });
      }

      for (const entry of grouped.values()) {
        await syncLegacyModifiersToProductSet(
          conn,
          entry.businessId,
          entry.productId,
          entry.productName,
          entry.modifiers
        );
      }
      console.log(`🛠️  Migrated legacy product_modifiers for ${grouped.size} product(s) into modifier_sets`);
    }

    await conn.commit();
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) { }
    throw err;
  } finally {
    conn.release();
  }

  await db.query('DROP TABLE IF EXISTS product_modifiers');
  console.log('🛠️  Dropped legacy table product_modifiers');
}

/**
 * Ensures the `report_generation_jobs` table and performance composite indexes exist
 * for Sidequest-backed async large date-range PDF report generation.
 */
async function ensureReportGenerationJobsSchema() {
  try {
    if (!(await tableExists('report_generation_jobs'))) {
      await db.query(`
        CREATE TABLE report_generation_jobs (
          id                BIGINT AUTO_INCREMENT PRIMARY KEY,
          sidequest_job_id  BIGINT NULL,
          business_id       VARCHAR(64) NOT NULL,
          user_id           INT NULL,
          generated_by_name VARCHAR(150) NULL,
          report_type       VARCHAR(64) NOT NULL DEFAULT 'today',
          report_name       VARCHAR(255) NOT NULL,
          filters           JSON NOT NULL,
          filter_hash       VARCHAR(64) NOT NULL,
          status            ENUM('Pending', 'Processing', 'Completed', 'Failed') NOT NULL DEFAULT 'Pending',
          progress          TINYINT UNSIGNED NOT NULL DEFAULT 0,
          file_path         VARCHAR(500) NULL,
          error_message     TEXT NULL,
          created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          completed_at      DATETIME NULL,
          INDEX idx_rgj_business_id (business_id),
          INDEX idx_rgj_status (status),
          INDEX idx_rgj_created_at (created_at),
          INDEX idx_rgj_biz_type_created (business_id, report_type, created_at),
          INDEX idx_rgj_filter_hash (filter_hash),
          INDEX idx_rgj_biz_hash_status (business_id, filter_hash, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);
      console.log('🛠️  Created table report_generation_jobs');
    } else {
      await ensureColumn('report_generation_jobs', 'sidequest_job_id', 'BIGINT NULL');
      await ensureColumn('report_generation_jobs', 'generated_by_name', 'VARCHAR(150) NULL');
      // Match existing pos_dbs table collation (utf8mb4_general_ci) to avoid cross-table join errors
      const [colRows] = await db.execute(
        `SELECT TABLE_COLLATION
           FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'report_generation_jobs'
          LIMIT 1`
      );
      if (colRows[0]?.TABLE_COLLATION && colRows[0].TABLE_COLLATION !== 'utf8mb4_general_ci') {
        await db.query(
          `ALTER TABLE report_generation_jobs CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`
        );
      }
      await ensureIndex('report_generation_jobs', 'idx_rgj_business_id', 'business_id');
      await ensureIndex('report_generation_jobs', 'idx_rgj_status', 'status');
      await ensureIndex('report_generation_jobs', 'idx_rgj_created_at', 'created_at');
      await ensureIndex('report_generation_jobs', 'idx_rgj_biz_type_created', 'business_id, report_type, created_at');
      await ensureIndex('report_generation_jobs', 'idx_rgj_filter_hash', 'filter_hash');
      await ensureIndex('report_generation_jobs', 'idx_rgj_biz_hash_status', 'business_id, filter_hash, status');
    }

    if (await tableExists('orders')) {
      await ensureIndex('orders', 'idx_orders_biz_status_created_id', 'business_id, order_status, created_at, id');
    }
    if (await tableExists('order_items')) {
      await ensureIndex('order_items', 'idx_order_items_order_id', 'order_id, id');
    }
    if (await tableExists('order_refunds')) {
      await ensureIndex('order_refunds', 'idx_order_refunds_biz_status_created', 'business_id, refund_status, created_at');
    }
    if (await tableExists('cash_float_transactions')) {
      await ensureIndex('cash_float_transactions', 'idx_cft_biz_created', 'business_id, created_at');
    }
  } catch (error) {
    console.error('⚠️  ensureReportGenerationJobsSchema failed:', error.message);
  }
}

/**
 * Sales Commission configuration, product/category commission groups,
 * user commission percentage, order commission summary columns, and
 * immutable per-order commission ledger (`order_commissions`).
 *
 * Intentionally never modifies `products` or `categories`.
 */
async function ensureSalesCommissionSchema() {
  try {
    for (const ordTable of ['orders', 'transactions']) {
      if (!(await tableExists(ordTable))) continue;
      await ensureColumn(ordTable, 'commission_type', 'VARCHAR(32) NULL DEFAULT NULL');
      await ensureColumn(ordTable, 'commission_percentage', 'DECIMAL(5,2) NULL DEFAULT NULL');
      await ensureColumn(ordTable, 'commission_amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
      await ensureColumn(ordTable, 'commission_calculated_at', 'TIMESTAMP NULL DEFAULT NULL');
      await ensureIndex(ordTable, `idx_${ordTable}_biz_comm_user`, 'business_id, user_id, order_status');
    }

    if (!(await tableExists('sales_commission_configs'))) {
      await db.query(`
        CREATE TABLE sales_commission_configs (
          id                      INT AUTO_INCREMENT PRIMARY KEY,
          business_id             VARCHAR(50) NOT NULL,
          is_commission_enabled   TINYINT(1) NOT NULL DEFAULT 0,
          commission_type         ENUM('None', 'Fixed', 'Percentage') NOT NULL DEFAULT 'None',
          minimum_order_amount    DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          fixed_commission_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          commission_percentage   DECIMAL(5,2) NOT NULL DEFAULT 0.00,
          status                  ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
          created_at              TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at              TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_scc_biz (business_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);
      console.log('🛠️  Created table sales_commission_configs');
    } else {
      await ensureColumn('sales_commission_configs', 'business_id', 'VARCHAR(50) NOT NULL');
      const addedEnabledFlag = await ensureColumn(
        'sales_commission_configs',
        'is_commission_enabled',
        'TINYINT(1) NOT NULL DEFAULT 0 AFTER business_id'
      );
      await ensureColumn('sales_commission_configs', 'commission_type', "ENUM('None', 'Fixed', 'Percentage') NOT NULL DEFAULT 'None'");
      await ensureColumn('sales_commission_configs', 'minimum_order_amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
      await ensureColumn('sales_commission_configs', 'fixed_commission_amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
      await ensureColumn('sales_commission_configs', 'commission_percentage', 'DECIMAL(5,2) NOT NULL DEFAULT 0.00');
      await ensureColumn('sales_commission_configs', 'status', "ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active'");
      if (await columnExists('sales_commission_configs', 'location_id')) {
        await ensureUniqueIndex('sales_commission_configs', 'uq_scc_biz_loc', 'business_id, location_id');
      } else {
        await ensureUniqueIndex('sales_commission_configs', 'uq_scc_biz', 'business_id');
      }

      if (addedEnabledFlag) {
        // Preserve active status for existing businesses that already configured commission rules
        await db.execute(
          `UPDATE sales_commission_configs
              SET is_commission_enabled = 1
            WHERE commission_type <> 'None' AND status = 'Active'`
        );
        if (await tableExists('commission_groups') && await columnExists('commission_groups', 'status')) {
          await db.execute(
            `INSERT IGNORE INTO sales_commission_configs
               (business_id, is_commission_enabled, commission_type, status)
             SELECT DISTINCT business_id, 1, 'None', 'Active'
               FROM commission_groups
              WHERE is_deleted = 0 AND status = 'Active'`
          );
        }
        if (await tableExists('users') && await columnExists('users', 'sales_commission_percentage')) {
          await db.execute(
            `INSERT IGNORE INTO sales_commission_configs
               (business_id, is_commission_enabled, commission_type, status)
             SELECT DISTINCT business_id, 1, 'None', 'Active'
               FROM users
              WHERE sales_commission_percentage IS NOT NULL`
          );
        }
      }
    }

    if (!(await tableExists('commission_groups'))) {
      await db.query(`
        CREATE TABLE commission_groups (
          id                   INT AUTO_INCREMENT PRIMARY KEY,
          business_id          VARCHAR(50) NOT NULL,
          name                 VARCHAR(150) NOT NULL,
          target_type          ENUM('Product', 'Category') NOT NULL,
          is_deleted           TINYINT(1) NOT NULL DEFAULT 0,
          created_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_cg_biz_del (business_id, is_deleted, target_type),
          KEY idx_cg_biz_name (business_id, name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);
      console.log('🛠️  Created table commission_groups');
    } else {
      await ensureColumn('commission_groups', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureColumn('commission_groups', 'name', 'VARCHAR(150) NOT NULL');
      await ensureColumn('commission_groups', 'target_type', "ENUM('Product', 'Category') NOT NULL");
      await ensureColumn('commission_groups', 'is_deleted', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureIndex('commission_groups', 'idx_cg_biz_del', 'business_id, is_deleted, target_type');
      await ensureIndex('commission_groups', 'idx_cg_biz_name', 'business_id, name');
    }

    if (!(await tableExists('commission_group_products'))) {
      await db.query(`
        CREATE TABLE commission_group_products (
          id                  INT AUTO_INCREMENT PRIMARY KEY,
          business_id         VARCHAR(50) NOT NULL,
          commission_group_id INT NOT NULL,
          product_id          INT NOT NULL,
          created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_cgp_group_product (commission_group_id, product_id),
          KEY idx_cgp_biz_prod (business_id, product_id),
          KEY idx_cgp_biz_group (business_id, commission_group_id),
          CONSTRAINT fk_cgp_group FOREIGN KEY (commission_group_id) REFERENCES commission_groups(id) ON DELETE CASCADE,
          CONSTRAINT fk_cgp_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);
      console.log('🛠️  Created table commission_group_products');
    } else {
      await ensureColumn('commission_group_products', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureUniqueIndex('commission_group_products', 'uq_cgp_group_product', 'commission_group_id, product_id');
      await ensureIndex('commission_group_products', 'idx_cgp_biz_prod', 'business_id, product_id');
      await ensureIndex('commission_group_products', 'idx_cgp_biz_group', 'business_id, commission_group_id');
    }

    if (!(await tableExists('commission_group_categories'))) {
      await db.query(`
        CREATE TABLE commission_group_categories (
          id                  INT AUTO_INCREMENT PRIMARY KEY,
          business_id         VARCHAR(50) NOT NULL,
          commission_group_id INT NOT NULL,
          category_id         INT NOT NULL,
          created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_cgc_group_category (commission_group_id, category_id),
          KEY idx_cgc_biz_cat (business_id, category_id),
          KEY idx_cgc_biz_group (business_id, commission_group_id),
          CONSTRAINT fk_cgc_group FOREIGN KEY (commission_group_id) REFERENCES commission_groups(id) ON DELETE CASCADE,
          CONSTRAINT fk_cgc_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);
      console.log('🛠️  Created table commission_group_categories');
    } else {
      await ensureColumn('commission_group_categories', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureUniqueIndex('commission_group_categories', 'uq_cgc_group_category', 'commission_group_id, category_id');
      await ensureIndex('commission_group_categories', 'idx_cgc_biz_cat', 'business_id, category_id');
      await ensureIndex('commission_group_categories', 'idx_cgc_biz_group', 'business_id, commission_group_id');
    }

    if (!(await tableExists('user_commission_groups'))) {
      await db.query(`
        CREATE TABLE user_commission_groups (
          id                  INT AUTO_INCREMENT PRIMARY KEY,
          business_id         VARCHAR(50) NOT NULL,
          user_id             INT NOT NULL,
          commission_group_id INT NOT NULL,
          created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_ucg_user_group (user_id, commission_group_id),
          KEY idx_ucg_biz_user (business_id, user_id),
          KEY idx_ucg_biz_group (business_id, commission_group_id),
          CONSTRAINT fk_ucg_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          CONSTRAINT fk_ucg_group FOREIGN KEY (commission_group_id) REFERENCES commission_groups(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);
      console.log('🛠️  Created table user_commission_groups');
    } else {
      await ensureColumn('user_commission_groups', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureUniqueIndex('user_commission_groups', 'uq_ucg_user_group', 'user_id, commission_group_id');
      await ensureIndex('user_commission_groups', 'idx_ucg_biz_user', 'business_id, user_id');
      await ensureIndex('user_commission_groups', 'idx_ucg_biz_group', 'business_id, commission_group_id');
    }

    if (!(await tableExists('order_commissions'))) {
      await db.query(`
        CREATE TABLE order_commissions (
          id                   INT AUTO_INCREMENT PRIMARY KEY,
          business_id          VARCHAR(50) NOT NULL,
          order_id             INT NOT NULL,
          order_item_id        INT NULL DEFAULT NULL,
          user_id              INT NULL DEFAULT NULL,
          username             VARCHAR(150) NULL DEFAULT NULL,
          product_id           INT NULL DEFAULT NULL,
          product_name         VARCHAR(255) NULL DEFAULT NULL,
          category_id          INT NULL DEFAULT NULL,
          category_name        VARCHAR(150) NULL DEFAULT NULL,
          commission_group_id  INT NULL DEFAULT NULL,
          group_name           VARCHAR(150) NULL DEFAULT NULL,
          rule_source          ENUM('product_group', 'category_group', 'staff_user', 'business_config') NOT NULL,
          commission_type      ENUM('Fixed', 'Percentage') NOT NULL,
          minimum_order_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          minimum_units        INT NOT NULL DEFAULT 0,
          configured_value     DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          eligible_units       INT NOT NULL DEFAULT 0,
          eligible_amount      DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          commission_amount    DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          created_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          KEY idx_oc_biz_user_date (business_id, user_id, created_at),
          KEY idx_oc_biz_order (business_id, order_id),
          KEY idx_oc_biz_source (business_id, rule_source, commission_type)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);
      console.log('🛠️  Created table order_commissions');
    } else {
      await ensureColumn('order_commissions', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureColumn('order_commissions', 'product_name', 'VARCHAR(255) NULL DEFAULT NULL');
      await ensureColumn('order_commissions', 'category_name', 'VARCHAR(150) NULL DEFAULT NULL');
      await ensureColumn('order_commissions', 'group_name', 'VARCHAR(150) NULL DEFAULT NULL');
      await ensureColumn('order_commissions', 'minimum_order_amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0.00');
      await ensureColumn('order_commissions', 'minimum_units', 'INT NOT NULL DEFAULT 0 AFTER minimum_order_amount');
      await ensureColumn('order_commissions', 'eligible_units', 'INT NOT NULL DEFAULT 0 AFTER configured_value');
      await ensureIndex('order_commissions', 'idx_oc_biz_user_date', 'business_id, user_id, created_at');
      await ensureIndex('order_commissions', 'idx_oc_biz_order', 'business_id, order_id');
      await ensureIndex('order_commissions', 'idx_oc_biz_source', 'business_id, rule_source, commission_type');
    }

    // Align collations of all commission tables with core POS tables (utf8mb4_general_ci)
    // so multi-table joins on `business_id` never hit ER_CANT_AGGREGATE_2COLLATIONS.
    for (const commTable of [
      'sales_commission_configs',
      'commission_group_products',
      'commission_group_categories',
      'user_commission_groups',
      'commission_groups',
      'order_commissions',
    ]) {
      const [colRows] = await db.query(
        `SELECT TABLE_COLLATION
           FROM INFORMATION_SCHEMA.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
        [commTable]
      );
      if (colRows[0]?.TABLE_COLLATION && colRows[0].TABLE_COLLATION !== 'utf8mb4_general_ci') {
        await db.query(
          `ALTER TABLE \`${commTable}\` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`
        );
      }
    }
  } catch (error) {
    console.error('⚠️  ensureSalesCommissionSchema failed:', error.message);
  }
}

/**
 * Adds per-location override columns onto the `*_locations` junction tables so each
 * business entity keeps one master record while supporting independent per-location
 * values (price, stock, availability, tax rates, payment settings, printer maps, etc.).
 */
async function ensureJunctionOverrideColumns() {
  const legacyNeedsProdLocStock =
    !(await tableExists('stocks')) && (await columnExists('products', 'stock'));
  const specs = [
    {
      table: 'product_locations',
      parent: 'products',
      parentMarkerCol: 'price',
      markerCol: 'price',
      cols: [
        ['price', 'DECIMAL(10, 2) NULL DEFAULT NULL'],
        ...(legacyNeedsProdLocStock ? [['stock', 'INT NOT NULL DEFAULT 0']] : []),
        ['track_stock', 'TINYINT(1) NULL DEFAULT NULL'],
        ['stock_status', "ENUM('InStock', 'OutOfStock') NULL DEFAULT NULL"],
        ['label_printer_enabled', 'TINYINT(1) NULL DEFAULT 0'],
        ['status', "ENUM('Active', 'Inactive') NULL DEFAULT NULL"],
        ['serving_start_date', 'DATE NULL DEFAULT NULL'],
        ['serving_end_date', 'DATE NULL DEFAULT NULL'],
        ['serving_start_time', 'TIME NULL DEFAULT NULL'],
        ['serving_end_time', 'TIME NULL DEFAULT NULL'],
        ['serving_days', 'VARCHAR(64) NULL DEFAULT NULL'],
        ['serving_sequence', 'INT NULL DEFAULT NULL'],
        ['product_tax_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
        ['product_tax_type', 'VARCHAR(32) NULL DEFAULT NULL'],
        ['product_tax_id', 'INT NULL DEFAULT NULL'],
        ['product_tax_group_id', 'INT NULL DEFAULT NULL'],
        ['product_tax_name', 'VARCHAR(100) NULL DEFAULT NULL'],
        ['product_tax_percentage', 'DECIMAL(5, 2) NULL DEFAULT NULL'],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE product_locations pl
        INNER JOIN products p ON p.id = pl.product_id
           SET pl.price = p.price,
               ${legacyNeedsProdLocStock ? 'pl.stock = COALESCE(p.stock, 0),\n               ' : ''}pl.track_stock = p.track_stock,
               pl.stock_status = p.stock_status,
               pl.label_printer_enabled = COALESCE(p.label_printer_enabled, 0),
               pl.status = p.status,
               pl.serving_start_date = p.serving_start_date,
               pl.serving_end_date = p.serving_end_date,
               pl.serving_start_time = p.serving_start_time,
               pl.serving_end_time = p.serving_end_time,
               pl.serving_days = p.serving_days,
               pl.serving_sequence = p.serving_sequence
      `,
    },
    {
      table: 'category_locations',
      parent: 'categories',
      parentMarkerCol: 'status',
      markerCol: 'status',
      cols: [
        ['status', "ENUM('Active', 'Inactive') NULL DEFAULT NULL"],
        ['display_order', 'INT NULL DEFAULT NULL'],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE category_locations cl
        INNER JOIN categories c ON c.id = cl.category_id
           SET cl.status = c.status,
               cl.display_order = COALESCE(c.display_order, 0)
      `,
    },
    {
      table: 'modifier_locations',
      parent: 'modifiers',
      parentMarkerCol: 'price',
      markerCol: 'price',
      cols: [
        ['price', 'DECIMAL(10, 2) NULL DEFAULT NULL'],
        ['status', "ENUM('Active', 'Inactive') NULL DEFAULT NULL"],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE modifier_locations ml
        INNER JOIN modifiers m ON m.id = ml.modifier_id
           SET ml.price = m.price,
               ml.status = m.status
      `,
    },
    {
      table: 'modifier_set_locations',
      parent: 'modifier_sets',
      parentMarkerCol: 'min_selection',
      markerCol: 'min_selection',
      cols: [
        ['min_selection', 'INT NULL DEFAULT NULL'],
        ['max_selection', 'INT NULL DEFAULT NULL'],
        ['status', "ENUM('Active', 'Inactive') NULL DEFAULT NULL"],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE modifier_set_locations msl
        INNER JOIN modifier_sets ms ON ms.id = msl.modifier_set_id
           SET msl.min_selection = ms.min_selection,
               msl.max_selection = ms.max_selection,
               msl.status = ms.status
      `,
    },
    {
      table: 'payment_method_locations',
      parent: 'payment_methods',
      parentMarkerCol: 'is_enabled',
      markerCol: 'is_enabled',
      cols: [
        ['is_enabled', 'TINYINT(1) NULL DEFAULT NULL'],
        ['display_order', 'INT NULL DEFAULT NULL'],
        ['available_in', 'VARCHAR(30) NULL DEFAULT NULL'],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE payment_method_locations pml
        INNER JOIN payment_methods pm ON pm.id = pml.payment_method_id
           SET pml.is_enabled = pm.is_enabled,
               pml.display_order = pm.display_order,
               pml.available_in = pm.available_in
      `,
    },
    {
      table: 'tax_locations',
      parent: 'taxes',
      parentMarkerCol: 'percentage',
      markerCol: 'percentage',
      cols: [
        ['percentage', 'DECIMAL(8, 4) NULL DEFAULT NULL'],
        ['status', "ENUM('Active', 'Inactive') NULL DEFAULT NULL"],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE tax_locations tl
        INNER JOIN taxes t ON t.id = tl.tax_id
           SET tl.percentage = t.percentage,
               tl.status = t.status
      `,
    },
    {
      table: 'tax_group_locations',
      parent: 'tax_groups',
      parentMarkerCol: 'status',
      markerCol: 'status',
      cols: [
        ['status', "ENUM('Active', 'Inactive') NULL DEFAULT NULL"],
        ['is_default', 'TINYINT(1) NOT NULL DEFAULT 0'],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE tax_group_locations tgl
        INNER JOIN tax_groups tg ON tg.id = tgl.tax_group_id
           SET tgl.status = tg.status
      `,
    },
    {
      table: 'coupon_locations',
      parent: 'coupons',
      parentMarkerCol: 'discount_value',
      markerCol: 'discount_value',
      cols: [
        ['discount_type', "ENUM('fixed', 'percentage') NULL DEFAULT NULL"],
        ['discount_value', 'DECIMAL(10, 2) NULL DEFAULT NULL'],
        ['min_purchase_amount', 'DECIMAL(10, 2) NULL DEFAULT NULL'],
        ['min_quantity', 'INT NULL DEFAULT NULL'],
        ['total_quantity', 'INT NULL DEFAULT NULL'],
        ['redeemed_quantity', 'INT NOT NULL DEFAULT 0'],
        ['start_date', 'DATE NULL DEFAULT NULL'],
        ['end_date', 'DATE NULL DEFAULT NULL'],
        ['start_time', 'TIME NULL DEFAULT NULL'],
        ['end_time', 'TIME NULL DEFAULT NULL'],
        ['status', "ENUM('Active', 'Inactive') NULL DEFAULT NULL"],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE coupon_locations cl
        INNER JOIN coupons c ON c.id = cl.coupon_id
           SET cl.discount_type = c.discount_type,
               cl.discount_value = c.discount_value,
               cl.min_purchase_amount = c.min_purchase_amount,
               cl.min_quantity = c.min_quantity,
               cl.total_quantity = c.total_quantity,
               cl.redeemed_quantity = COALESCE(c.redeemed_quantity, 0),
               cl.start_date = c.start_date,
               cl.end_date = c.end_date,
               cl.start_time = c.start_time,
               cl.end_time = c.end_time,
               cl.status = c.status
      `,
    },
    {
      table: 'commission_group_locations',
      parent: 'commission_groups',
      parentMarkerCol: 'commission_value',
      markerCol: 'commission_value',
      cols: [
        ['commission_type', "ENUM('Fixed', 'Percentage') NULL DEFAULT NULL"],
        ['minimum_units', 'INT NULL DEFAULT NULL'],
        ['minimum_order_amount', 'DECIMAL(10, 2) NULL DEFAULT NULL'],
        ['commission_value', 'DECIMAL(10, 2) NULL DEFAULT NULL'],
        ['status', "ENUM('Active', 'Inactive') NULL DEFAULT NULL"],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE commission_group_locations cgl
        INNER JOIN commission_groups cg ON cg.id = cgl.commission_group_id
           SET cgl.commission_type = cg.commission_type,
               cgl.minimum_units = cg.minimum_units,
               cgl.minimum_order_amount = cg.minimum_order_amount,
               cgl.commission_value = cg.commission_value,
               cgl.status = cg.status
      `,
    },
    {
      table: 'printer_group_locations',
      parent: 'printer_groups',
      parentMarkerCol: 'category_ids',
      markerCol: 'category_ids',
      cols: [
        ['assignment_type', "ENUM('Category', 'Product') NULL DEFAULT NULL"],
        ['category_ids', 'LONGTEXT NULL DEFAULT NULL'],
        ['product_ids', 'LONGTEXT NULL DEFAULT NULL'],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE printer_group_locations pgl
        INNER JOIN printer_groups pg ON pg.id = pgl.printer_group_id
           SET pgl.assignment_type = pg.assignment_type,
               pgl.category_ids = pg.category_ids,
               pgl.product_ids = pg.product_ids
      `,
    },
    {
      table: 'user_locations',
      parent: 'users',
      parentMarkerCol: 'status',
      markerCol: 'status',
      cols: [
        ['status', "ENUM('Active', 'Inactive') NULL DEFAULT NULL"],
        ['commission_mode', "ENUM('none', 'user', 'business', 'both') NULL DEFAULT NULL"],
        ['sales_commission_percentage', 'DECIMAL(5, 2) NULL DEFAULT NULL'],
        ['commission_group_ids_json', 'LONGTEXT NULL DEFAULT NULL'],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE user_locations ul
        INNER JOIN users u ON u.id = ul.user_id
           SET ul.status = u.status,
               ul.commission_mode = u.commission_mode,
               ul.sales_commission_percentage = u.sales_commission_percentage
      `,
    },
    {
      table: 'smart_order_image_locations',
      parent: 'smart_order_images',
      parentMarkerCol: 'is_active',
      markerCol: 'is_active',
      cols: [
        ['title', 'VARCHAR(255) NULL DEFAULT NULL'],
        ['is_active', 'TINYINT(1) NULL DEFAULT NULL'],
        ['display_order', 'INT NULL DEFAULT NULL'],
        ['updated_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ],
      backfillSql: `
        UPDATE smart_order_image_locations soil
        INNER JOIN smart_order_images soi ON soi.id = soil.image_id
           SET soil.title = soi.title,
               soil.is_active = soi.is_active,
               soil.display_order = soi.display_order
      `,
    },
  ];

  for (const spec of specs) {
    if (!(await tableExists(spec.table))) continue;
    let markerAdded = false;
    for (const [col, def] of spec.cols) {
      const added = await ensureColumn(spec.table, col, def);
      if (col === spec.markerCol && added) {
        markerAdded = true;
      }
    }
    if (
      markerAdded &&
      spec.backfillSql &&
      spec.parent &&
      spec.parentMarkerCol &&
      (await tableExists(spec.parent)) &&
      (await columnExists(spec.parent, spec.parentMarkerCol))
    ) {
      await db.query(spec.backfillSql);
      console.log(`🛠️  Backfilled initial location overrides on ${spec.table}`);
    }
  }

  // Sync tax_group_locations.is_default with per-location active_tax_group_id in settings when missing
  if (await tableExists('tax_group_locations') && await tableExists('settings')) {
    await db.query(`
      UPDATE tax_group_locations tgl
      INNER JOIN settings s
         ON s.business_id = tgl.business_id
        AND s.location_id = tgl.location_id
        AND s.setting_key = 'active_tax_group_id'
        AND TRIM(s.setting_value) REGEXP '^[0-9]+$'
        AND tgl.tax_group_id = CAST(TRIM(s.setting_value) AS UNSIGNED)
         SET tgl.is_default = 1
       WHERE tgl.is_default = 0
    `);
  }
}

/**
 * Ensures multi-location schema across the entire database:
 *  1. Creates master `locations` table + adds `businesses.default_location_id`
 *  2. Seeds a default 'Main Location' (`MAIN`) for every business
 *  3. Adds `location_id` + indexes across single-location operational, hardware & report tables
 *  4. Safely refactors legacy global/business-only unique constraints to location-aware keys
 *  5. Creates the 13 `*_locations` multi-location assignment junction tables & backfills mappings
 *  6. Backfills `location_id` across single-location rows and drops duplicate `location_id`
 *     columns on multi-location parent & commission relation tables
 */
async function ensureLocationSchema() {
  try {
    const locLicenseModuleDefs = [
      ['expiration_date', 'DATE NULL'],
      ['renewal_date', 'DATE NULL'],
      ['renewal_status', "ENUM('None', 'Pending', 'Approved', 'Rejected') NOT NULL DEFAULT 'None'"],
      ['module_dine_in', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['module_quick_sale', 'TINYINT(1) NOT NULL DEFAULT 1'],
      ['module_analytics_dashboard', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['module_printers', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['module_barcode', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['module_email_configuration', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['module_stock_management', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['module_smart_ordering', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['module_sales_commission', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['module_product_tax', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['module_location_map', 'TINYINT(1) NOT NULL DEFAULT 0'],
      ['module_online_mode', 'TINYINT(1) NOT NULL DEFAULT 1'],
      ['module_food_delivery', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ];
    const addedLocLicenseCols = new Map();

    // 1. Create `locations` master table
    if (!(await tableExists('locations'))) {
      await db.query(`
        CREATE TABLE locations (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          business_id   VARCHAR(50)  NOT NULL,
          location_code VARCHAR(30)  NOT NULL,
          name          VARCHAR(150) NOT NULL,
          email         VARCHAR(255) NULL,
          phone         VARCHAR(50)  NULL,
          address       VARCHAR(255) NULL,
          addr_line1    VARCHAR(255) NULL,
          addr_line2    VARCHAR(255) NULL,
          city          VARCHAR(100) NULL,
          state         VARCHAR(100) NULL,
          postal_code   VARCHAR(30)  NULL,
          country       VARCHAR(100) NULL,
          timezone      VARCHAR(64)  NOT NULL DEFAULT 'UTC',
          is_default    TINYINT(1)   NOT NULL DEFAULT 0,
          default_guard VARCHAR(64)  GENERATED ALWAYS AS (IF(is_default = 1, business_id, NULL)) STORED,
          status        ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
          expiration_date DATE NULL,
          renewal_date    DATE NULL,
          renewal_status  ENUM('None', 'Pending', 'Approved', 'Rejected') NOT NULL DEFAULT 'None',
          module_dine_in             TINYINT(1) NOT NULL DEFAULT 0,
          module_quick_sale          TINYINT(1) NOT NULL DEFAULT 1,
          module_analytics_dashboard TINYINT(1) NOT NULL DEFAULT 0,
          module_printers            TINYINT(1) NOT NULL DEFAULT 0,
          module_barcode             TINYINT(1) NOT NULL DEFAULT 0,
          module_email_configuration TINYINT(1) NOT NULL DEFAULT 0,
          module_stock_management    TINYINT(1) NOT NULL DEFAULT 0,
          module_smart_ordering      TINYINT(1) NOT NULL DEFAULT 0,
          module_sales_commission    TINYINT(1) NOT NULL DEFAULT 0,
          module_product_tax         TINYINT(1) NOT NULL DEFAULT 0,
          module_location_map        TINYINT(1) NOT NULL DEFAULT 0,
          module_online_mode         TINYINT(1) NOT NULL DEFAULT 1,
          module_food_delivery       TINYINT(1) NOT NULL DEFAULT 1,
          created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_locations_biz_code (business_id, location_code),
          UNIQUE KEY uq_locations_biz_name (business_id, name),
          UNIQUE KEY uq_locations_single_default (default_guard),
          KEY idx_locations_biz_status (business_id, status),
          KEY idx_locations_expiration (expiration_date)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);
      for (const [colName] of locLicenseModuleDefs) {
        addedLocLicenseCols.set(colName, true);
      }
      console.log('🛠️  Created table locations');
    } else {
      await ensureColumn('locations', 'addr_line1', 'VARCHAR(255) NULL');
      await ensureColumn('locations', 'addr_line2', 'VARCHAR(255) NULL');
      await ensureColumn('locations', 'city', 'VARCHAR(100) NULL');
      await ensureColumn('locations', 'state', 'VARCHAR(100) NULL');
      await ensureColumn('locations', 'postal_code', 'VARCHAR(30) NULL');
      await ensureColumn('locations', 'country', 'VARCHAR(100) NULL');
      await ensureColumn('locations', 'latitude', 'DECIMAL(10, 7) NULL');
      await ensureColumn('locations', 'longitude', 'DECIMAL(10, 7) NULL');
      await ensureColumn('locations', 'place_id', 'VARCHAR(255) NULL');
      await ensureColumn('locations', 'formatted_address', 'TEXT NULL');
      await ensureColumn('locations', 'timezone', "VARCHAR(64) NOT NULL DEFAULT 'UTC'");
      await ensureColumn('locations', 'is_default', 'TINYINT(1) NOT NULL DEFAULT 0');
      for (const [colName, colDef] of locLicenseModuleDefs) {
        const added = await ensureColumn('locations', colName, colDef);
        addedLocLicenseCols.set(colName, added);
      }
      await ensureIndex('locations', 'idx_locations_biz_status', 'business_id, status');
      await ensureIndex('locations', 'idx_locations_expiration', 'expiration_date');
      // Avoid MariaDB 10.4 InnoDB ER_AUTOINC_READ_FAILED on indexed VIRTUAL columns
      const [dgCols] = await db.execute(
        `SELECT EXTRA
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'locations'
            AND COLUMN_NAME = 'default_guard'
          LIMIT 1`
      );
      if (dgCols.length > 0 && String(dgCols[0].EXTRA || '').toUpperCase().includes('VIRTUAL')) {
        await dropIndex('locations', 'uq_locations_single_default');
        await dropColumn('locations', 'default_guard');
        await db.query(
          `ALTER TABLE locations
             ADD COLUMN default_guard VARCHAR(64) GENERATED ALWAYS AS (IF(is_default = 1, business_id, NULL)) STORED`
        );
        await ensureUniqueIndex('locations', 'uq_locations_single_default', 'default_guard');
        console.log('🛠️  Upgraded locations.default_guard from VIRTUAL to STORED');
      }
    }

    await db.query('UPDATE locations SET module_quick_sale = 1 WHERE module_quick_sale IS NULL OR module_quick_sale <> 1');

    if (await tableExists('businesses')) {
      await ensureColumn('businesses', 'default_location_id', 'INT NULL');
    }

    // 2. Seed one default 'Main Location' per existing business if none exists
    const defaultLocByBiz = new Map();
    const businessSources = [];
    if (await tableExists('businesses')) {
      const bizAddrExpr = (await columnExists('businesses', 'address')) ? 'address' : 'NULL AS address';
      const bizAddr1Expr = (await columnExists('businesses', 'addr_line1')) ? 'addr_line1' : 'NULL AS addr_line1';
      const bizAddr2Expr = (await columnExists('businesses', 'addr_line2')) ? 'addr_line2' : 'NULL AS addr_line2';
      const [bRows] = await db.execute(
        `SELECT business_id, email, phone, ${bizAddrExpr}, ${bizAddr1Expr}, ${bizAddr2Expr}, status
           FROM businesses
          WHERE business_id IS NOT NULL AND TRIM(business_id) <> ''`
      );
      businessSources.push(...bRows);
    }
    if (await tableExists('users')) {
      const hasUserStatusInLoc = await columnExists('users', 'status');
      const usrAddrExpr = (await columnExists('users', 'address')) ? 'address' : 'NULL AS address';
      const usrAddr1Expr = (await columnExists('users', 'addr_line1')) ? 'addr_line1' : 'NULL AS addr_line1';
      const usrAddr2Expr = (await columnExists('users', 'addr_line2')) ? 'addr_line2' : 'NULL AS addr_line2';
      const [uRows] = await db.execute(
        `SELECT DISTINCT business_id, email, phone, ${usrAddrExpr}, ${usrAddr1Expr}, ${usrAddr2Expr}, ${hasUserStatusInLoc ? 'status' : "'Active' AS status"}
           FROM users
          WHERE business_id IS NOT NULL AND TRIM(business_id) <> '' AND role = 'Admin'`
      );
      for (const u of uRows) {
        if (!businessSources.some((b) => String(b.business_id).trim() === String(u.business_id).trim())) {
          businessSources.push(u);
        }
      }
    }

    for (const biz of businessSources) {
      const bizId = String(biz.business_id).trim();
      if (!bizId) continue;

      const [existingLocs] = await db.execute(
        'SELECT id, is_default, status FROM locations WHERE business_id = ? ORDER BY is_default DESC, id ASC',
        [bizId]
      );

      let defId = null;
      if (existingLocs.length === 0) {
        const locStatus = String(biz.status || 'Active') === 'Inactive' ? 'Inactive' : 'Active';
        const [ins] = await db.execute(
          `INSERT INTO locations
             (business_id, location_code, name, email, phone, address, addr_line1, addr_line2, is_default, status)
           VALUES (?, 'MAIN', 'Main Location', ?, ?, ?, ?, ?, 1, ?)`,
          [
            bizId,
            biz.email || null,
            biz.phone || null,
            biz.address || null,
            biz.addr_line1 || null,
            biz.addr_line2 || null,
            locStatus,
          ]
        );
        defId = ins.insertId;
        console.log(`🛠️  Seeded default Main Location (#${defId}) for business ${bizId}`);
      } else {
        const defRow = existingLocs.find((l) => Number(l.is_default) === 1);
        if (defRow) {
          defId = defRow.id;
        } else {
          const firstActive = existingLocs.find((l) => l.status === 'Active') || existingLocs[0];
          defId = firstActive.id;
          await db.execute('UPDATE locations SET is_default = 1 WHERE id = ?', [defId]);
        }
      }

      defaultLocByBiz.set(bizId, defId);
      if (await tableExists('businesses')) {
        await db.execute(
          'UPDATE businesses SET default_location_id = ? WHERE business_id = ? AND (default_location_id IS NULL OR default_location_id = 0)',
          [defId, bizId]
        );
      }
    }

    // 2b. Repeat-safe migration of license & POS module config from `businesses` -> default `locations` row,
    //     preserving any pre-existing location values, then clean up the 12 moved columns from `businesses`.
    if (await tableExists('businesses')) {
      const bizColsPresent = [];
      for (const [colName] of locLicenseModuleDefs) {
        if (await columnExists('businesses', colName)) {
          bizColsPresent.push(colName);
        }
      }

      if (bizColsPresent.length > 0) {
        // Safety net: guarantee every business in `businesses` has at least one location row mapped to default_location_id
        const bizAddrExpr = (await columnExists('businesses', 'address')) ? 'b.address' : 'NULL AS address';
        const bizAddr1Expr = (await columnExists('businesses', 'addr_line1')) ? 'b.addr_line1' : 'NULL AS addr_line1';
        const bizAddr2Expr = (await columnExists('businesses', 'addr_line2')) ? 'b.addr_line2' : 'NULL AS addr_line2';
        const [unmappedBiz] = await db.query(
          `SELECT b.business_id, b.email, b.phone, ${bizAddrExpr}, ${bizAddr1Expr}, ${bizAddr2Expr}, b.status
             FROM businesses b
            WHERE b.business_id IS NOT NULL AND TRIM(b.business_id) <> ''
              AND (
                b.default_location_id IS NULL
                OR b.default_location_id = 0
                OR NOT EXISTS (
                  SELECT 1 FROM locations l
                   WHERE l.id = b.default_location_id AND l.business_id = b.business_id
                )
              )`
        );
        for (const ub of unmappedBiz) {
          const cleanBiz = String(ub.business_id).trim();
          if (!cleanBiz) continue;
          const [candRows] = await db.execute(
            'SELECT id FROM locations WHERE business_id = ? ORDER BY is_default DESC, id ASC LIMIT 1',
            [cleanBiz]
          );
          let resolvedDefId = candRows[0]?.id || null;
          if (!resolvedDefId) {
            const locStatus = String(ub.status || 'Active') === 'Inactive' ? 'Inactive' : 'Active';
            const [ins] = await db.execute(
              `INSERT INTO locations
                 (business_id, location_code, name, email, phone, address, addr_line1, addr_line2, is_default, status, module_quick_sale)
               VALUES (?, 'MAIN', 'Main Location', ?, ?, ?, ?, ?, 1, ?, 1)`,
              [cleanBiz, ub.email || null, ub.phone || null, ub.address || null, ub.addr_line1 || null, ub.addr_line2 || null, locStatus]
            );
            resolvedDefId = ins.insertId;
            console.log(`🛠️  Created fallback Main Location (#${resolvedDefId}) during license migration for business ${cleanBiz}`);
          } else {
            await db.execute('UPDATE locations SET is_default = 0 WHERE business_id = ? AND id <> ?', [cleanBiz, resolvedDefId]);
            await db.execute('UPDATE locations SET is_default = 1 WHERE id = ?', [resolvedDefId]);
          }
          defaultLocByBiz.set(cleanBiz, resolvedDefId);
          await db.execute('UPDATE businesses SET default_location_id = ? WHERE business_id = ?', [resolvedDefId, cleanBiz]);
        }

        // Copy business-level config into each business's default location only (never overwriting existing location values)
        const setFragments = [];
        if (bizColsPresent.includes('expiration_date')) {
          setFragments.push('l.expiration_date = COALESCE(l.expiration_date, b.expiration_date)');
        }
        if (bizColsPresent.includes('renewal_date')) {
          setFragments.push('l.renewal_date = COALESCE(l.renewal_date, b.renewal_date)');
        }
        if (bizColsPresent.includes('renewal_status')) {
          setFragments.push(
            "l.renewal_status = CASE WHEN l.renewal_status IS NULL OR l.renewal_status = 'None' THEN COALESCE(b.renewal_status, 'None') ELSE l.renewal_status END"
          );
        }
        const moduleBoolCols = [
          'module_dine_in',
          'module_analytics_dashboard',
          'module_printers',
          'module_barcode',
          'module_email_configuration',
          'module_stock_management',
          'module_smart_ordering',
          'module_sales_commission',
          'module_product_tax',
        ];
        for (const mCol of moduleBoolCols) {
          if (!bizColsPresent.includes(mCol)) continue;
          if (addedLocLicenseCols.get(mCol)) {
            setFragments.push(`l.\`${mCol}\` = COALESCE(b.\`${mCol}\`, 0)`);
          } else {
            setFragments.push(
              `l.\`${mCol}\` = CASE WHEN l.\`${mCol}\` = 0 THEN COALESCE(b.\`${mCol}\`, 0) ELSE l.\`${mCol}\` END`
            );
          }
        }
        setFragments.push('l.module_quick_sale = 1');

        if (setFragments.length > 0) {
          await db.query(`
            UPDATE locations l
            INNER JOIN businesses b
               ON b.business_id = l.business_id
              AND l.id = COALESCE(
                    NULLIF(b.default_location_id, 0),
                    (SELECT l2.id FROM locations l2 WHERE l2.business_id = b.business_id ORDER BY l2.is_default DESC, l2.id ASC LIMIT 1)
                  )
               SET ${setFragments.join(',\n                   ')}
          `);
          console.log('🛠️  Migrated license & POS module configurations from businesses -> default locations');
        }

        // Drop the migrated columns and expiration index from `businesses` (keeping default_location_id intact)
        await dropIndex('businesses', 'idx_businesses_expiration');
        for (const colName of bizColsPresent) {
          await dropColumn('businesses', colName);
        }
        console.log('🛠️  Cleaned moved license/module columns from businesses table');
      } else {
        await dropIndex('businesses', 'idx_businesses_expiration');
      }
    }

    // 2c. Backfill any remaining ancient Admin license/module values from `users` -> default `locations`
    //     when those columns were just created, then drop the 13 superseded columns from `users`.
    if (await tableExists('users')) {
      const legacyUserLicenseModuleCols = locLicenseModuleDefs.map(([colName]) => colName);
      const userColsPresent = [];
      for (const colName of legacyUserLicenseModuleCols) {
        if (await columnExists('users', colName)) {
          userColsPresent.push(colName);
        }
      }

      if (userColsPresent.length > 0) {
        const userSetFragments = [];
        if (userColsPresent.includes('expiration_date')) {
          userSetFragments.push('l.expiration_date = COALESCE(l.expiration_date, u.expiration_date)');
        }
        if (userColsPresent.includes('renewal_date')) {
          userSetFragments.push('l.renewal_date = COALESCE(l.renewal_date, u.renewal_date)');
        }
        if (userColsPresent.includes('renewal_status')) {
          userSetFragments.push(
            "l.renewal_status = CASE WHEN l.renewal_status IS NULL OR l.renewal_status = 'None' THEN COALESCE(u.renewal_status, 'None') ELSE l.renewal_status END"
          );
        }
        const userModuleBoolCols = [
          'module_dine_in',
          'module_analytics_dashboard',
          'module_printers',
          'module_barcode',
          'module_email_configuration',
          'module_stock_management',
          'module_smart_ordering',
          'module_sales_commission',
          'module_product_tax',
        ];
        for (const mCol of userModuleBoolCols) {
          if (!userColsPresent.includes(mCol) || !addedLocLicenseCols.get(mCol)) continue;
          userSetFragments.push(
            `l.\`${mCol}\` = CASE WHEN l.\`${mCol}\` = 0 THEN COALESCE(u.\`${mCol}\`, 0) ELSE l.\`${mCol}\` END`
          );
        }

        if (userSetFragments.length > 0) {
          await db.query(`
            UPDATE locations l
            INNER JOIN users u
               ON CONVERT(u.business_id USING utf8mb4) COLLATE utf8mb4_general_ci = l.business_id
              AND u.role = 'Admin'
             LEFT JOIN businesses b
               ON b.business_id = l.business_id
               SET ${userSetFragments.join(',\n                   ')}
             WHERE (b.default_location_id IS NOT NULL AND b.default_location_id > 0 AND l.id = b.default_location_id)
                OR ((b.default_location_id IS NULL OR b.default_location_id = 0) AND l.is_default = 1)
          `);
        }

        for (const colName of userColsPresent) {
          await dropColumn('users', colName);
        }
        console.log('🛠️  Cleaned superseded license/module columns from users table');
      }
    }

    // 3. Add `location_id` column & composite lookup indexes across existing tables
    const singleTables = [
      'terminals',
      'printers',
      'floors',
      'tables',
      'dynamic_qr_tokens',
      'settings',
      'sales_commission_configs',
      'pos_modules',
      'orders',
      'transactions',
      'order_items',
      'order_item_modifiers',
      'order_payments',
      'order_refunds',
      'order_refund_payments',
      'order_commissions',
      'sales_coupon_details',
      'kitchen_print_batches',
      'kitchen_tickets',
      'cash_shifts',
      'cash_float_transactions',
      'stock_movements',
      'customer_credit_transactions',
      'product_sync_tracking',
    ];
    const assignableParentTables = [
      'categories',
      'products',
      'modifiers',
      'modifier_sets',
      'coupons',
      'commission_groups',
      'payment_methods',
      'taxes',
      'tax_groups',
      'printer_groups',
      'users',
      'smart_order_images',
    ];

    // Child/order tables lacking business_id get business_id for direct scoped queries
    if (await tableExists('order_items')) {
      const oiBizAdded = await ensureColumn('order_items', 'business_id', 'VARCHAR(50) NULL');
      if (oiBizAdded) {
        await db.query(
          `UPDATE order_items oi
             LEFT JOIN orders o ON o.id = oi.order_id
             LEFT JOIN transactions t ON t.id = oi.order_id
             SET oi.business_id = COALESCE(o.business_id, t.business_id)
           WHERE oi.business_id IS NULL`
        );
      }
    }
    if (await tableExists('kitchen_print_batches')) {
      const kpbBizAdded = await ensureColumn('kitchen_print_batches', 'business_id', 'VARCHAR(50) NULL');
      if (kpbBizAdded) {
        await db.query(
          `UPDATE kitchen_print_batches kpb
             LEFT JOIN orders o ON o.id = kpb.order_id
             LEFT JOIN transactions t ON t.id = kpb.order_id
             SET kpb.business_id = COALESCE(o.business_id, t.business_id)
           WHERE kpb.business_id IS NULL`
        );
      }
    }

    for (const tbl of singleTables) {
      if (!(await tableExists(tbl))) continue;
      await ensureColumn(tbl, 'location_id', 'INT NULL');
    }

    // Track whether report job tables just received location_id so we backfill legacy jobs ONCE,
    // preserving future 'All Locations' (location_id = NULL) jobs across restarts.
    let legacyReportJobsNewlyAdded = false;
    let legacyAnalyticsJobsNewlyAdded = false;
    if (await tableExists('report_generation_jobs')) {
      legacyReportJobsNewlyAdded = await ensureColumn('report_generation_jobs', 'location_id', 'INT NULL');
      await ensureIndex('report_generation_jobs', 'idx_rgj_biz_loc_created', 'business_id, location_id, created_at');
    }
    if (await tableExists('report_jobs')) {
      legacyAnalyticsJobsNewlyAdded = await ensureColumn('report_jobs', 'location_id', 'INT NULL');
      await ensureIndex('report_jobs', 'idx_rj_biz_loc_created', 'business_id, location_id, created_at');
    }

    // 4. Backfill `location_id` accurately preserving parent relationships
    if (await tableExists('tables') && await tableExists('floors')) {
      for (const [bizId, defId] of defaultLocByBiz.entries()) {
        await db.execute(
          'UPDATE floors SET location_id = ? WHERE business_id = ? AND (location_id IS NULL OR location_id = 0)',
          [defId, bizId]
        );
      }
      await db.execute(
        `UPDATE tables t
           JOIN floors f ON f.id = t.floor_id
            SET t.location_id = f.location_id
          WHERE (t.location_id IS NULL OR t.location_id = 0)
            AND f.location_id IS NOT NULL AND f.location_id > 0`
      );
    }

    if (await tableExists('terminals')) {
      for (const [bizId, defId] of defaultLocByBiz.entries()) {
        await db.execute(
          'UPDATE terminals SET location_id = ? WHERE business_id = ? AND (location_id IS NULL OR location_id = 0)',
          [defId, bizId]
        );
      }
    }

    if (await tableExists('cash_shifts')) {
      await db.execute(
        `UPDATE cash_shifts cs
           JOIN terminals t ON t.id = cs.terminal_id
            SET cs.location_id = t.location_id
          WHERE (cs.location_id IS NULL OR cs.location_id = 0)
            AND t.location_id IS NOT NULL AND t.location_id > 0`
      );
    }
    if (await tableExists('cash_float_transactions') && await tableExists('cash_shifts')) {
      await db.execute(
        `UPDATE cash_float_transactions cft
           JOIN cash_shifts cs ON cs.id = cft.shift_id
            SET cft.location_id = cs.location_id
          WHERE (cft.location_id IS NULL OR cft.location_id = 0)
            AND cs.location_id IS NOT NULL AND cs.location_id > 0`
      );
    }
    if (await tableExists('product_sync_tracking') && await tableExists('terminals')) {
      await db.execute(
        `UPDATE product_sync_tracking pst
           JOIN terminals t ON t.id = pst.terminal_id
            SET pst.location_id = t.location_id
          WHERE (pst.location_id IS NULL OR pst.location_id = 0)
            AND t.location_id IS NOT NULL AND t.location_id > 0`
      );
    }

    // Backfill tables/orders/transactions where linked to terminal or table, then default location
    for (const ordTbl of ['orders', 'transactions']) {
      if (!(await tableExists(ordTbl))) continue;
      if (await tableExists('tables')) {
        await db.execute(
          `UPDATE \`${ordTbl}\` o
             JOIN tables tb ON tb.id = o.table_id
              SET o.location_id = tb.location_id
            WHERE (o.location_id IS NULL OR o.location_id = 0)
              AND o.table_id IS NOT NULL AND tb.location_id IS NOT NULL AND tb.location_id > 0`
        );
      }
      if (await tableExists('terminals')) {
        await db.execute(
          `UPDATE \`${ordTbl}\` o
             JOIN terminals tm ON tm.id = o.terminal_id
              SET o.location_id = tm.location_id
            WHERE (o.location_id IS NULL OR o.location_id = 0)
              AND o.terminal_id IS NOT NULL AND tm.location_id IS NOT NULL AND tm.location_id > 0`
        );
      }
      for (const [bizId, defId] of defaultLocByBiz.entries()) {
        await db.execute(
          `UPDATE \`${ordTbl}\` SET location_id = ? WHERE business_id = ? AND (location_id IS NULL OR location_id = 0)`,
          [defId, bizId]
        );
      }
    }

    // Backfill order child tables directly from orders / transactions
    for (const ordChild of [
      'order_items',
      'order_item_modifiers',
      'order_payments',
      'order_refunds',
      'order_refund_payments',
      'order_commissions',
      'kitchen_print_batches',
      'kitchen_tickets',
    ]) {
      if (!(await tableExists(ordChild))) continue;
      await db.execute(
        `UPDATE \`${ordChild}\` c
           JOIN orders o ON o.id = c.order_id
            SET c.location_id = o.location_id
          WHERE (c.location_id IS NULL OR c.location_id = 0)
            AND o.location_id IS NOT NULL AND o.location_id > 0`
      );
      if (await tableExists('transactions')) {
        await db.execute(
          `UPDATE \`${ordChild}\` c
             JOIN transactions t ON t.id = c.order_id
              SET c.location_id = t.location_id
            WHERE (c.location_id IS NULL OR c.location_id = 0)
              AND t.location_id IS NOT NULL AND t.location_id > 0`
        );
      }
    }

    if (await tableExists('sales_coupon_details')) {
      await db.execute(
        `UPDATE sales_coupon_details scd
           JOIN orders o ON o.id = scd.sale_id
            SET scd.location_id = o.location_id
          WHERE (scd.location_id IS NULL OR scd.location_id = 0)
            AND o.location_id IS NOT NULL AND o.location_id > 0`
      );
    }

    if (await tableExists('dynamic_qr_tokens') && await tableExists('tables')) {
      await db.execute(
        `UPDATE dynamic_qr_tokens dq
           JOIN tables tb ON tb.id = dq.table_id
            SET dq.location_id = tb.location_id
          WHERE (dq.location_id IS NULL OR dq.location_id = 0)
            AND tb.location_id IS NOT NULL AND tb.location_id > 0`
      );
    }

    // Remaining per-business backfill (parameterized per business_id to avoid collation mismatches)
    const remainingToBackfill = [...singleTables];
    if (legacyReportJobsNewlyAdded) remainingToBackfill.push('report_generation_jobs');
    if (legacyAnalyticsJobsNewlyAdded) remainingToBackfill.push('report_jobs');

    for (const tbl of remainingToBackfill) {
      if (!(await tableExists(tbl))) continue;
      if (!(await columnExists(tbl, 'business_id'))) continue;
      for (const [bizId, defId] of defaultLocByBiz.entries()) {
        await db.execute(
          `UPDATE \`${tbl}\` SET location_id = ? WHERE business_id = ? AND (location_id IS NULL OR location_id = 0)`,
          [defId, bizId]
        );
      }
      // Edge case fallback for orphaned rows whose business_id wasn't in `businesses`
      const firstDefId = defaultLocByBiz.values().next().value;
      if (firstDefId && tbl !== 'report_generation_jobs' && tbl !== 'report_jobs') {
        await db.execute(
          `UPDATE \`${tbl}\` SET location_id = ? WHERE location_id IS NULL OR location_id = 0`,
          [firstDefId]
        );
      }
    }

    // 5. Refactor global/business-only unique constraints safely -> location-aware keys
    if (await tableExists('categories')) {
      await dropUniqueIndexOn('categories', 'name');
      await ensureUniqueIndex('categories', 'uq_categories_biz_name', 'business_id, name');
    }

    if (await tableExists('floors')) {
      await dropUniqueIndexOn('floors', 'name');
      await db.query('UPDATE floors SET location_id = 0 WHERE location_id IS NULL');
      await db.query('ALTER TABLE floors MODIFY COLUMN location_id INT NOT NULL DEFAULT 0');
      await ensureUniqueIndex('floors', 'uq_floors_loc_name', 'business_id, location_id, name');
      await ensureIndex('floors', 'idx_floors_biz_loc', 'business_id, location_id');
    }

    if (await tableExists('payment_methods')) {
      await dropUniqueIndexOn('payment_methods', 'name');
      await dropUniqueIndexOn('payment_methods', 'code');
      await ensureUniqueIndex('payment_methods', 'uq_pm_biz_name', 'business_id, name');
      await ensureUniqueIndex('payment_methods', 'uq_pm_biz_code', 'business_id, code');
    }

    if (await tableExists('customers')) {
      await dropUniqueIndexOn('customers', 'phone');
      await ensureUniqueIndex('customers', 'uq_customers_biz_phone', 'business_id, phone');
    }

    if (await tableExists('products')) {
      await dropUniqueIndexOn('products', 'sku');
      await dropUniqueIndexOn('products', 'barcode');
      await ensureUniqueIndex('products', 'uq_products_biz_sku', 'business_id, sku');
      await ensureUniqueIndex('products', 'uq_products_biz_barcode', 'business_id, barcode');
    }

    if (await tableExists('printers')) {
      await db.query('UPDATE printers SET location_id = 0 WHERE location_id IS NULL');
      await db.query('ALTER TABLE printers MODIFY COLUMN location_id INT NOT NULL DEFAULT 0');
      await dropIndex('printers', 'uq_business_lan_ip_port');
      await ensureUniqueIndex('printers', 'uq_location_lan_ip_port', 'business_id, location_id, ip_address, port');
      await ensureIndex('printers', 'idx_printers_biz_loc', 'business_id, location_id');
    }

    if (await tableExists('terminals')) {
      await db.query('UPDATE terminals SET location_id = 0 WHERE location_id IS NULL');
      await db.query('ALTER TABLE terminals MODIFY COLUMN location_id INT NOT NULL DEFAULT 0');
      const [pgCols] = await db.execute(
        `SELECT DATA_TYPE, GENERATION_EXPRESSION, EXTRA
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'terminals'
            AND COLUMN_NAME = 'primary_guard'
          LIMIT 1`
      );
      const expr = String(pgCols[0]?.GENERATION_EXPRESSION || '');
      const isVirtualPg = String(pgCols[0]?.EXTRA || '').toUpperCase().includes('VIRTUAL');
      if (pgCols.length === 0 || !expr.includes('location_id') || isVirtualPg) {
        await dropIndex('terminals', 'uq_terminals_single_primary');
        await dropIndex('terminals', 'uq_terminals_loc_single_primary');
        await dropIndex('terminals', 'uq_terminals_business_code');
        await dropColumn('terminals', 'primary_guard');
        await db.query(
          `ALTER TABLE terminals
             ADD COLUMN primary_guard VARCHAR(80) GENERATED ALWAYS AS
             (IF(terminal_type = 'Primary', CONCAT(business_id, ':', location_id), NULL)) STORED`
        );
        console.log('🛠️  Refactored terminals.primary_guard to per-location STORED Primary uniqueness');
      }
      await ensureUniqueIndex('terminals', 'uq_terminals_loc_single_primary', 'primary_guard');
      await ensureUniqueIndex('terminals', 'uq_terminals_loc_code', 'business_id, location_id, terminal_code');
      await ensureIndex('terminals', 'idx_terminals_biz_loc', 'business_id, location_id');
    }

    if (await tableExists('settings')) {
      await db.query('UPDATE settings SET location_id = 0 WHERE location_id IS NULL');
      await db.query('ALTER TABLE settings MODIFY COLUMN location_id INT NOT NULL DEFAULT 0');
      // Deduplicate before adding unique key (keep newest id)
      await db.query(
        `DELETE s1 FROM settings s1
          INNER JOIN settings s2
             ON s1.business_id = s2.business_id
            AND s1.location_id = s2.location_id
            AND s1.setting_key = s2.setting_key
            AND s1.id < s2.id`
      );
      await dropUniqueIndexOn('settings', 'setting_key');
      await dropIndex('settings', 'uq_settings_biz_key');
      await ensureUniqueIndex('settings', 'uq_settings_biz_loc_key', 'business_id, location_id, setting_key');
    }

    if (await tableExists('sales_commission_configs')) {
      await db.query('UPDATE sales_commission_configs SET location_id = 0 WHERE location_id IS NULL');
      await db.query('ALTER TABLE sales_commission_configs MODIFY COLUMN location_id INT NOT NULL DEFAULT 0');
      await db.query(
        `DELETE c1 FROM sales_commission_configs c1
          INNER JOIN sales_commission_configs c2
             ON c1.business_id = c2.business_id
            AND c1.location_id = c2.location_id
            AND c1.id < c2.id`
      );
      await dropIndex('sales_commission_configs', 'uq_scc_biz');
      await ensureUniqueIndex('sales_commission_configs', 'uq_scc_biz_loc', 'business_id, location_id');
    }

    if (await tableExists('pos_modules')) {
      await db.query('UPDATE pos_modules SET location_id = 0 WHERE location_id IS NULL');
      await db.query('ALTER TABLE pos_modules MODIFY COLUMN location_id INT NOT NULL DEFAULT 0');
      await db.query(
        `DELETE p1 FROM pos_modules p1
          INNER JOIN pos_modules p2
             ON p1.business_id = p2.business_id
            AND p1.location_id = p2.location_id
            AND p1.id < p2.id`
      );
      await dropUniqueIndexOn('pos_modules', 'business_id');
      await ensureUniqueIndex('pos_modules', 'uq_pos_modules_biz_loc', 'business_id, location_id');
    }

    // 6. Create & backfill all 13 `*_locations` multi-location assignment junction tables
    const junctionDefs = [
      { table: 'category_locations', parent: 'categories', fk: 'category_id', short: 'cl' },
      { table: 'product_locations', parent: 'products', fk: 'product_id', short: 'pl' },
      { table: 'modifier_locations', parent: 'modifiers', fk: 'modifier_id', short: 'ml' },
      { table: 'modifier_set_locations', parent: 'modifier_sets', fk: 'modifier_set_id', short: 'msl' },
      { table: 'coupon_locations', parent: 'coupons', fk: 'coupon_id', short: 'cpl' },
      { table: 'commission_group_locations', parent: 'commission_groups', fk: 'commission_group_id', short: 'cgl' },
      { table: 'payment_method_locations', parent: 'payment_methods', fk: 'payment_method_id', short: 'pml' },
      { table: 'tax_locations', parent: 'taxes', fk: 'tax_id', short: 'txl' },
      { table: 'tax_group_locations', parent: 'tax_groups', fk: 'tax_group_id', short: 'txgl' },
      { table: 'printer_group_locations', parent: 'printer_groups', fk: 'printer_group_id', short: 'pgl' },
      { table: 'user_locations', parent: 'users', fk: 'user_id', short: 'ul' },
      { table: 'smart_order_image_locations', parent: 'smart_order_images', fk: 'image_id', short: 'soil' },
    ];

    for (const def of junctionDefs) {
      if (!(await tableExists(def.parent))) continue;
      if (!(await tableExists(def.table))) {
        await db.query(`
          CREATE TABLE \`${def.table}\` (
            id            INT AUTO_INCREMENT PRIMARY KEY,
            business_id   VARCHAR(50) NOT NULL,
            \`${def.fk}\` INT NOT NULL,
            location_id   INT NOT NULL,
            created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY \`uq_${def.short}_loc\` (\`${def.fk}\`, location_id),
            KEY \`idx_${def.short}_biz_loc\` (business_id, location_id, \`${def.fk}\`),
            KEY \`idx_${def.short}_location\` (location_id)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
        `);
        console.log(`🛠️  Created table ${def.table}`);
      }

      // Safely backfill any legacy rows that still have parent.location_id before dropping the duplicate column
      if (await columnExists(def.parent, 'location_id')) {
        await db.query(
          `INSERT IGNORE INTO \`${def.table}\` (business_id, \`${def.fk}\`, location_id)
           SELECT p.business_id, p.id, p.location_id
             FROM \`${def.parent}\` p
            WHERE p.business_id IS NOT NULL
              AND TRIM(p.business_id) <> ''
              AND p.location_id IS NOT NULL AND p.location_id > 0
              AND NOT EXISTS (
                SELECT 1 FROM \`${def.table}\` m WHERE m.\`${def.fk}\` = p.id
              )`
        );
        await db.query(
          `INSERT IGNORE INTO \`${def.table}\` (business_id, \`${def.fk}\`, location_id)
           SELECT l.business_id, p.id, p.location_id
             FROM \`${def.parent}\` p
             INNER JOIN locations l ON l.id = p.location_id
            WHERE (p.business_id IS NULL OR TRIM(p.business_id) = '')
              AND p.location_id IS NOT NULL AND p.location_id > 0
              AND NOT EXISTS (
                SELECT 1 FROM \`${def.table}\` m WHERE m.\`${def.fk}\` = p.id
              )`
        );
      }
    }

    // Drop obsolete customer_locations junction table if it still exists (customers belong to business_id only)
    await db.query('DROP TABLE IF EXISTS customer_locations');

    // 6b. Ensure per-location override columns & one-time initial backfills on *_locations tables
    await ensureJunctionOverrideColumns();

    // 6c. Align *_locations table and JSON column collations with their parent tables so COALESCE()
    // never mixes utf8mb4_general_ci / utf8mb4_unicode_ci / utf8mb4_bin across MariaDB installations.
    const collationPairs = [
      ['products', 'product_locations'],
      ['categories', 'category_locations'],
      ['modifiers', 'modifier_locations'],
      ['modifier_sets', 'modifier_set_locations'],
      ['payment_methods', 'payment_method_locations'],
      ['taxes', 'tax_locations'],
      ['tax_groups', 'tax_group_locations'],
      ['coupons', 'coupon_locations'],
      ['commission_groups', 'commission_group_locations'],
      ['printer_groups', 'printer_group_locations'],
      ['users', 'user_locations'],
      ['smart_order_images', 'smart_order_image_locations'],
    ];
    for (const [parentTbl, junctionTbl] of collationPairs) {
      if (!(await tableExists(parentTbl)) || !(await tableExists(junctionTbl))) continue;
      const [[parentStatus]] = await db.execute(
        `SELECT TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
        [parentTbl]
      );
      const [[junctionStatus]] = await db.execute(
        `SELECT TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
        [junctionTbl]
      );
      const targetCollation = parentStatus?.TABLE_COLLATION;
      if (targetCollation && junctionStatus?.TABLE_COLLATION && junctionStatus.TABLE_COLLATION !== targetCollation) {
        const charset = targetCollation.split('_')[0] || 'utf8mb4';
        await db.execute(
          `ALTER TABLE \`${junctionTbl}\` CONVERT TO CHARACTER SET ${charset} COLLATE \`${targetCollation}\``
        );
        console.log(`🛠️  Aligned collation on ${junctionTbl} -> ${targetCollation}`);
      }
      const [pCols] = await db.execute(`SHOW FULL COLUMNS FROM \`${parentTbl}\``);
      const [jCols] = await db.execute(`SHOW FULL COLUMNS FROM \`${junctionTbl}\``);
      const pMap = new Map(pCols.map((c) => [c.Field, c]));
      for (const jCol of jCols) {
        const pCol = pMap.get(jCol.Field);
        if (!pCol || !pCol.Collation || pCol.Collation === jCol.Collation) continue;
        const nullableSql = jCol.Null === 'NO' ? 'NOT NULL' : 'NULL';
        const charset = pCol.Collation.split('_')[0] || 'utf8mb4';
        await db.execute(
          `ALTER TABLE \`${junctionTbl}\` MODIFY COLUMN \`${jCol.Field}\` ${jCol.Type} CHARACTER SET ${charset} COLLATE \`${pCol.Collation}\` ${nullableSql}`
        );
        console.log(`🛠️  Aligned column collation ${junctionTbl}.${jCol.Field} -> ${pCol.Collation}`);
      }
    }

    // 7. Drop duplicate location_id columns & indexes on multi-location parents & commission relation tables
    const duplicateLocTables = [
      ...assignableParentTables,
      'commission_group_categories',
      'commission_group_products',
      'user_commission_groups',
    ];
    for (const tbl of duplicateLocTables) {
      if (!(await tableExists(tbl))) continue;
      if (!(await columnExists(tbl, 'location_id'))) continue;
      const [idxRows] = await db.execute(
        `SELECT DISTINCT INDEX_NAME
           FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = ?
            AND COLUMN_NAME = 'location_id'
            AND INDEX_NAME <> 'PRIMARY'`,
        [tbl]
      );
      for (const r of idxRows) {
        await dropIndex(tbl, r.INDEX_NAME);
      }
      await dropColumn(tbl, 'location_id');
    }

    // 7b. Migrate any remaining NULL overrides from parent columns, drop duplicate location-scoped columns
    //     and parent indexes, and ensure normalized replacement indexes.
    if (await tableExists('products') && await tableExists('product_locations')) {
      if (await columnExists('products', 'label_printer_enabled')) {
        await db.query(`
          UPDATE product_locations pl
          INNER JOIN products p ON p.id = pl.product_id
             SET pl.label_printer_enabled = COALESCE(pl.label_printer_enabled, p.label_printer_enabled, 0)
        `);
      }
      if (await columnExists('products', 'price')) {
        await db.query(`
          UPDATE product_locations pl
          INNER JOIN products p ON p.id = pl.product_id
             SET pl.price = COALESCE(pl.price, p.price, 0.00),
                 pl.track_stock = COALESCE(pl.track_stock, p.track_stock, 0),
                 pl.stock_status = COALESCE(pl.stock_status, p.stock_status, 'InStock'),
                 pl.status = COALESCE(pl.status, p.status, 'Active')
        `);
      }
      await db.query(`UPDATE product_locations SET label_printer_enabled = COALESCE(label_printer_enabled, 0) WHERE label_printer_enabled IS NULL`);
    }

    if (await tableExists('taxes') && await tableExists('tax_locations')) {
      if (await columnExists('taxes', 'percentage')) {
        // Ensure every tax belongs to all its business locations in tax_locations before dropping parent percentage/status
        await db.query(`
          INSERT IGNORE INTO tax_locations (business_id, tax_id, location_id, percentage, status)
          SELECT t.business_id, t.id, l.id, t.percentage, t.status
            FROM taxes t
            INNER JOIN locations l ON l.business_id = t.business_id
           WHERE NOT EXISTS (
             SELECT 1 FROM tax_locations tl WHERE tl.tax_id = t.id
           )
        `);
        await db.query(`
          UPDATE tax_locations tl
          INNER JOIN taxes t ON t.id = tl.tax_id
             SET tl.percentage = COALESCE(tl.percentage, t.percentage, 0.0000),
                 tl.status = COALESCE(tl.status, t.status, 'Active')
        `);
      }
    }

    if (await tableExists('users') && await tableExists('user_locations')) {
      if (await columnExists('users', 'status')) {
        const hasCommMode = await columnExists('users', 'commission_mode');
        const hasCommPct = await columnExists('users', 'sales_commission_percentage');
        for (const [bizId, defId] of defaultLocByBiz.entries()) {
          await db.execute(
            `INSERT IGNORE INTO user_locations
               (business_id, user_id, location_id, status${hasCommMode ? ', commission_mode' : ''}${hasCommPct ? ', sales_commission_percentage' : ''})
             SELECT u.business_id, u.id, ?, COALESCE(u.status, 'Active')${hasCommMode ? ", COALESCE(u.commission_mode, 'none')" : ''}${hasCommPct ? ', u.sales_commission_percentage' : ''}
               FROM users u
              WHERE u.business_id = ?
                AND NOT EXISTS (SELECT 1 FROM user_locations ul WHERE ul.user_id = u.id)`,
            [defId, bizId]
          );
        }
        await db.query(`
          UPDATE user_locations ul
          INNER JOIN users u ON u.id = ul.user_id
             SET ul.status = COALESCE(ul.status, u.status, 'Active')${hasCommMode ? ",\n                 ul.commission_mode = COALESCE(ul.commission_mode, u.commission_mode, 'none')" : ''}${hasCommPct ? ',\n                 ul.sales_commission_percentage = COALESCE(ul.sales_commission_percentage, u.sales_commission_percentage)' : ''}
        `);
      }
    }

    const parentNormalizationSpecs = [
      {
        table: 'products',
        dropIndexes: ['idx_products_stock_track'],
        dropCols: [
          'price', 'stock', 'track_stock', 'stock_status', 'status', 'label_printer_enabled',
          'serving_start_date', 'serving_end_date', 'serving_start_time', 'serving_end_time',
          'serving_days', 'serving_sequence',
        ],
        junctionTable: 'product_locations',
        junctionIndexes: [
          ['idx_pl_stock_track', 'status, track_stock'],
          ['idx_pl_biz_loc_status', 'business_id, location_id, status'],
        ],
      },
      {
        table: 'categories',
        dropIndexes: [],
        dropCols: ['status', 'display_order'],
        junctionTable: 'category_locations',
        junctionIndexes: [['idx_cl_biz_loc_status', 'business_id, location_id, status, display_order']],
      },
      {
        table: 'modifiers',
        dropIndexes: ['idx_modifiers_biz_status'],
        dropCols: ['price', 'status'],
        createIndexes: [['idx_modifiers_biz_del', 'business_id, is_deleted']],
        junctionTable: 'modifier_locations',
        junctionIndexes: [['idx_ml_biz_loc_status', 'business_id, location_id, status']],
      },
      {
        table: 'modifier_sets',
        dropIndexes: ['idx_mod_sets_biz_status'],
        dropCols: ['min_selection', 'max_selection', 'status'],
        createIndexes: [['idx_mod_sets_biz_del', 'business_id, is_deleted']],
        junctionTable: 'modifier_set_locations',
        junctionIndexes: [['idx_msl_biz_loc_status', 'business_id, location_id, status']],
      },
      {
        table: 'payment_methods',
        dropIndexes: ['idx_payment_methods_available', 'idx_payment_methods_enabled', 'idx_payment_methods_order'],
        dropCols: ['is_enabled', 'display_order', 'available_in'],
        junctionTable: 'payment_method_locations',
        junctionIndexes: [['idx_pml_biz_loc_enabled', 'business_id, location_id, is_enabled, available_in, display_order']],
      },
      {
        table: 'taxes',
        dropIndexes: ['idx_taxes_biz'],
        dropCols: ['percentage', 'status'],
        createIndexes: [['idx_taxes_biz_id', 'business_id']],
        junctionTable: 'tax_locations',
        junctionIndexes: [['idx_txl_biz_loc_status', 'business_id, location_id, status']],
      },
      {
        table: 'tax_groups',
        dropIndexes: ['idx_tax_groups_biz'],
        dropCols: ['status'],
        createIndexes: [['idx_tax_groups_biz_id', 'business_id']],
        junctionTable: 'tax_group_locations',
        junctionIndexes: [['idx_txgl_biz_loc_status', 'business_id, location_id, status']],
      },
      {
        table: 'coupons',
        dropIndexes: ['idx_coupons_biz_status_dates'],
        dropCols: [
          'discount_type', 'discount_value', 'min_purchase_amount', 'min_quantity',
          'total_quantity', 'redeemed_quantity', 'start_date', 'end_date',
          'start_time', 'end_time', 'status',
        ],
        junctionTable: 'coupon_locations',
        junctionIndexes: [['idx_cpl_biz_loc_status_dates', 'business_id, location_id, status, start_date, end_date']],
      },
      {
        table: 'commission_groups',
        dropIndexes: ['idx_cg_biz_status'],
        dropCols: ['commission_type', 'minimum_units', 'minimum_order_amount', 'commission_value', 'status'],
        createIndexes: [['idx_cg_biz_del', 'business_id, is_deleted, target_type']],
        junctionTable: 'commission_group_locations',
        junctionIndexes: [['idx_cgl_biz_loc_status', 'business_id, location_id, status']],
      },
      {
        table: 'printer_groups',
        dropIndexes: [],
        dropCols: ['assignment_type', 'category_ids', 'product_ids'],
      },
      {
        table: 'smart_order_images',
        dropIndexes: ['idx_soi_order', 'idx_soi_type_active'],
        dropCols: ['title', 'is_active', 'display_order'],
        junctionTable: 'smart_order_image_locations',
        junctionIndexes: [['idx_soil_biz_loc_active', 'business_id, location_id, is_active, display_order']],
      },
      {
        table: 'users',
        dropIndexes: [],
        dropCols: ['status', 'sales_commission_percentage', 'commission_mode'],
        junctionTable: 'user_locations',
        junctionIndexes: [['idx_ul_biz_loc_status', 'business_id, location_id, status']],
      },
    ];

    for (const normSpec of parentNormalizationSpecs) {
      if (!(await tableExists(normSpec.table))) continue;
      for (const idxName of normSpec.dropIndexes || []) {
        await dropIndex(normSpec.table, idxName);
      }
      for (const colName of normSpec.dropCols || []) {
        await dropColumn(normSpec.table, colName);
      }
      for (const [idxName, cols] of normSpec.createIndexes || []) {
        await ensureIndex(normSpec.table, idxName, cols);
      }
      if (normSpec.junctionTable && (await tableExists(normSpec.junctionTable))) {
        for (const [idxName, cols] of normSpec.junctionIndexes || []) {
          await ensureIndex(normSpec.junctionTable, idxName, cols);
        }
      }
    }

    // 8. Composite performance indexes for location-isolated queries & reports
    const perfIndexes = [
      ['orders', 'idx_orders_biz_loc_status_created', 'business_id, location_id, order_status, created_at'],
      ['transactions', 'idx_tx_biz_loc_status_created', 'business_id, location_id, order_status, created_at'],
      ['order_items', 'idx_oi_loc_order', 'location_id, order_id'],
      ['order_payments', 'idx_op_biz_loc_created', 'business_id, location_id, created_at'],
      ['order_refunds', 'idx_or_biz_loc_status_created', 'business_id, location_id, refund_status, created_at'],
      ['order_refund_payments', 'idx_orp_biz_loc_status_created', 'business_id, location_id, refund_status, created_at'],
      ['order_commissions', 'idx_oc_biz_loc_user_date', 'business_id, location_id, user_id, created_at'],
      ['cash_shifts', 'idx_cs_biz_loc_status', 'business_id, location_id, status'],
      ['cash_float_transactions', 'idx_cft_biz_loc_created', 'business_id, location_id, created_at'],
      ['kitchen_tickets', 'idx_kt_biz_loc_status', 'business_id, location_id, kitchen_ticket_status'],
      ['stock_movements', 'idx_sm_biz_loc_prod_created', 'business_id, location_id, product_id, created_at'],
      ['customer_credit_transactions', 'idx_cct_biz_loc_created', 'business_id, location_id, created_at'],
      ['product_sync_tracking', 'idx_pst_biz_loc_term', 'business_id, location_id, terminal_id'],
      ['tables', 'idx_tables_biz_loc_floor', 'business_id, location_id, floor_id'],
    ];
    for (const [tbl, idxName, cols] of perfIndexes) {
      if (await tableExists(tbl)) {
        await ensureIndex(tbl, idxName, cols);
      }
    }

    console.log('🛠️  Ensured multi-location schema, unique indexes, and backfills');
  } catch (error) {
    console.error('⚠️  ensureLocationSchema failed:', error.message);
  }
}

/**
 * Seeds essential default `settings`, `sales_commission_configs`, and `pos_modules`
 * rows when creating a new Location for a business.
 */
async function seedDefaultSettingsForLocation(businessId, locationId, runner = db) {
  const bizId = String(businessId || '').trim();
  const locId = parseInt(locationId, 10);
  if (!bizId || !Number.isFinite(locId) || locId <= 0) return;

  const kvDefaults = [
    ['register_with_password', 'false', 0],
    ['smart_ordering_base_url', 'https://smart-ordering.iqpos.in', 0],
    ['enable_delivery_module', 'false', 0],
    ['show_product_images', 'true', 0],
    ['customer_credits_enabled', 'true', 0],
    ['customer_points_enabled', 'true', 0],
    ['round_off_enabled', 'false', 0],
    ['round_off_type', 'Round Up', 0],
    ['round_off_value', '0.05', 0],
    ['qr_order_type', '0', 0],
    ['smart_order_heading_1', 'Good Food,', 0],
    ['smart_order_color_1', '#111827', 0],
    ['smart_order_heading_2', 'Great Mood', 0],
    ['smart_order_color_2', '#16a34a', 0],
    ['points_value', '100', 0],
    ['points_min_order_amount', '10.00', 0],
    ['points_redeem_amount', '1.00', 0],
    ['kds_sync_window_minutes', '15', 0],
    ['direct_close_ticket', 'true', 0],
    ['product_based_tax_enabled', 'false', 0],
    ['tax_percentage', '0', 0],
  ];

  // Preserve any pre-existing location_id=0 settings before filling remaining defaults
  const [legacySettings] = await runner.execute(
    'SELECT setting_key, setting_value, order_type FROM settings WHERE business_id = ? AND location_id = 0',
    [bizId]
  );
  for (const row of legacySettings) {
    // Business-wide Smart Ordering keys remain at location_id = 0 rather than duplicated per branch
    if (row.setting_key === 'smart_order_guest_login_enabled') continue;
    await runner.execute(
      `INSERT IGNORE INTO settings (business_id, location_id, setting_key, setting_value, order_type)
       VALUES (?, ?, ?, ?, ?)`,
      [bizId, locId, row.setting_key, row.setting_value, row.order_type != null ? row.order_type : 0]
    );
  }

  await runner.execute(
    `INSERT IGNORE INTO settings (business_id, location_id, setting_key, setting_value, order_type)
     VALUES (?, 0, 'smart_order_guest_login_enabled', 'true', 0)`,
    [bizId]
  );

  for (const [key, val, orderType] of kvDefaults) {
    await runner.execute(
      `INSERT IGNORE INTO settings (business_id, location_id, setting_key, setting_value, order_type)
       VALUES (?, ?, ?, ?, ?)`,
      [bizId, locId, key, val, orderType]
    );
  }

  // Clone module toggles from business default pos_modules when already configured
  if (await tableExists('pos_modules')) {
    const [existingPm] = await runner.execute(
      `SELECT module_dine_in, module_quick_sale, module_analytics_dashboard,
              module_printers, module_barcode, module_email_configuration,
              module_stock_management, module_smart_ordering, module_sales_commission,
              module_product_tax, module_location_map
         FROM pos_modules
        WHERE business_id = ?
        ORDER BY location_id ASC LIMIT 1`,
      [bizId]
    );
    if (existingPm.length > 0) {
      const pm = existingPm[0];
      await runner.execute(
        `INSERT IGNORE INTO pos_modules (
           business_id, location_id, module_dine_in, module_quick_sale,
           module_analytics_dashboard, module_printers, module_barcode,
           module_email_configuration, module_stock_management,
           module_smart_ordering, module_sales_commission, module_product_tax,
           module_location_map
         ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          bizId,
          locId,
          pm.module_dine_in ? 1 : 0,
          pm.module_analytics_dashboard ? 1 : 0,
          pm.module_printers ? 1 : 0,
          pm.module_barcode ? 1 : 0,
          pm.module_email_configuration ? 1 : 0,
          pm.module_stock_management ? 1 : 0,
          pm.module_smart_ordering ? 1 : 0,
          pm.module_sales_commission ? 1 : 0,
          pm.module_product_tax ? 1 : 0,
          pm.module_location_map ? 1 : 0,
        ]
      );
    }
  }

  if (await tableExists('sales_commission_configs')) {
    await runner.execute(
      `INSERT IGNORE INTO sales_commission_configs
         (business_id, location_id, is_commission_enabled, commission_type, status)
       VALUES (?, ?, 0, 'None', 'Active')`,
      [bizId, locId]
    );
  }

  await ensureDefaultPaymentMethodsForLocation(bizId, locId, runner);
}

/**
 * Ensures columns needed for Offline POS synchronization and KDS recovery
 * exist on `orders` (before `ensureTransactionsSchema` mirrors them onto
 * `transactions`), `order_items`, `kitchen_tickets`, `cash_shifts`, and
 * `cash_float_transactions`.
 */
async function ensureOfflinePosSchema() {
  try {
    if (await tableExists('orders')) {
      await ensureColumn('orders', 'client_order_uuid', 'VARCHAR(64) NULL');
      await ensureColumn('orders', 'offline_order_number', 'VARCHAR(50) NULL');
      await ensureColumn('orders', 'offline_created_at', 'DATETIME NULL');
      await ensureColumn('orders', 'synced_at', 'DATETIME NULL');
      await ensureColumn('orders', 'is_offline_synced', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('orders', 'notes', 'TEXT NULL');
      await ensureColumn('orders', 'revision_number', 'INT NOT NULL DEFAULT 1');
      await ensureColumn('orders', 'last_terminal_id', 'INT NULL');
      await ensureColumn('orders', 'last_terminal_name', 'VARCHAR(100) NULL');
    }

    if (await tableExists('order_items')) {
      await ensureColumn('order_items', 'notes', 'TEXT NULL');
    }

    if (await tableExists('order_kitchen_items')) {
      await ensureColumn('order_kitchen_items', 'notes', 'TEXT NULL');
    }

    if (await tableExists('kitchen_tickets')) {
      await ensureColumnLength('kitchen_tickets', 'order_number', 'VARCHAR(50) NOT NULL', 50);
      await ensureColumn('kitchen_tickets', 'client_order_uuid', 'VARCHAR(64) NULL');
      await ensureColumn('kitchen_tickets', 'client_ticket_uuid', 'VARCHAR(64) NULL');
      await ensureColumn('kitchen_tickets', 'offline_created_at', 'DATETIME NULL');
      await ensureColumn('kitchen_tickets', 'notes', 'TEXT NULL');
    }

    if (await tableExists('cash_shifts')) {
      await ensureColumn('cash_shifts', 'client_shift_uuid', 'VARCHAR(64) NULL');
      await ensureColumn('cash_shifts', 'location_id', 'INT NULL');
      await ensureColumn('cash_shifts', 'is_offline_synced', 'TINYINT(1) NOT NULL DEFAULT 0');
    }

    if (await tableExists('cash_float_transactions')) {
      await ensureColumn('cash_float_transactions', 'client_tx_uuid', 'VARCHAR(64) NULL');
    }
  } catch (error) {
    console.error('⚠️  ensureOfflinePosSchema failed:', error.message);
  }
}

/**
 * Ensures unique idempotency keys, KDS pagination indexes, and default
 * `kds_sync_window_minutes` / `direct_close_ticket` settings rows after
 * `transactions` and multi-location backfills have completed.
 */
async function ensureOfflinePosIndexes() {
  try {
    if (await tableExists('orders')) {
      await ensureUniqueIndex('orders', 'uniq_orders_biz_client_uuid', 'business_id, client_order_uuid');
    }
    if (await tableExists('transactions')) {
      await ensureUniqueIndex('transactions', 'uniq_tx_biz_client_uuid', 'business_id, client_order_uuid');
    }
    if (await tableExists('kitchen_tickets')) {
      try {
        const [dupCheck] = await db.execute(
          'SELECT order_id FROM kitchen_tickets WHERE order_id IS NOT NULL GROUP BY order_id HAVING COUNT(*) > 1 LIMIT 1'
        );
        if (dupCheck.length > 0) {
          await db.query(
            `DELETE kt1
               FROM kitchen_tickets kt1
              INNER JOIN kitchen_tickets kt2
                 ON kt1.order_id = kt2.order_id
                AND kt1.id < kt2.id`
          );
          console.log('🛠️  Deduplicated legacy kitchen_tickets rows before adding unique constraint');
        }
      } catch (dedupErr) {
        console.warn('⚠️  kitchen_tickets dedup check warning:', dedupErr.message);
      }

      await ensureUniqueIndex('kitchen_tickets', 'uniq_kt_order_id', 'order_id');
      await ensureUniqueIndex('kitchen_tickets', 'uniq_kt_delivery_order_id', 'delivery_order_id');
      await ensureUniqueIndex('kitchen_tickets', 'uniq_kt_biz_client_uuid', 'business_id, client_order_uuid');
      await ensureUniqueIndex('kitchen_tickets', 'uniq_kt_biz_ticket_uuid', 'business_id, client_ticket_uuid');
      await ensureIndex(
        'kitchen_tickets',
        'idx_kt_biz_loc_status_created',
        'business_id, location_id, kitchen_ticket_status, created_at'
      );
    }
    if (await tableExists('cash_shifts')) {
      await ensureUniqueIndex('cash_shifts', 'uniq_cs_biz_client_uuid', 'business_id, client_shift_uuid');
    }
    if (await tableExists('cash_float_transactions')) {
      await ensureUniqueIndex('cash_float_transactions', 'uniq_cft_biz_client_uuid', 'business_id, client_tx_uuid');
    }

    if (await tableExists('settings')) {
      const [bizLocRows] = await db.execute(
        'SELECT DISTINCT business_id, location_id FROM settings WHERE business_id IS NOT NULL'
      );
      for (const row of bizLocRows) {
        const bId = String(row.business_id || '').trim();
        const lId = row.location_id != null ? Number(row.location_id) : 0;
        if (!bId) continue;
        await db.execute(
          `INSERT IGNORE INTO settings (business_id, location_id, setting_key, setting_value, order_type)
           VALUES (?, ?, 'kds_sync_window_minutes', '15', 0)`,
          [bId, lId]
        );
        await db.execute(
          `INSERT IGNORE INTO settings (business_id, location_id, setting_key, setting_value, order_type)
           VALUES (?, ?, 'direct_close_ticket', 'true', 0)`,
          [bId, lId]
        );
      }
    }
  } catch (error) {
    console.error('⚠️  ensureOfflinePosIndexes failed:', error.message);
  }
}

/**
 * Ensures permanent Cash (and baseline defaults for brand-new businesses) exist
 * and are linked to `locationId` in `payment_method_locations`.
 */
async function ensureDefaultPaymentMethodsForLocation(businessId, locationId, runner = db) {
  const bizId = String(businessId || '').trim();
  const locId = parseInt(locationId, 10);
  if (!bizId) return;
  if (!(await tableExists('payment_methods'))) return;

  try {
    const [existingMethods] = await runner.execute(
      'SELECT id, is_permanent, LOWER(code) AS code, LOWER(TRIM(name)) AS name FROM payment_methods WHERE business_id = ?',
      [bizId]
    );

    const defaultsByCode = new Map([
      ['cash', { name: 'Cash', is_enabled: 1, display_order: 1, available_in: 'Both', is_permanent: 1 }],
      ['card', { name: 'Card', is_enabled: 1, display_order: 2, available_in: 'Both', is_permanent: 0 }],
      ['credits', { name: 'Credits', is_enabled: 1, display_order: 3, available_in: 'POS', is_permanent: 0 }],
      ['points', { name: 'Points', is_enabled: 1, display_order: 4, available_in: 'POS', is_permanent: 0 }],
    ]);

    const hasPml = await tableExists('payment_method_locations');
    if (existingMethods.length === 0) {
      const targetLoc = Number.isFinite(locId) && locId > 0 ? locId : null;
      for (const [code, d] of defaultsByCode.entries()) {
        await runner.execute(
          `INSERT IGNORE INTO payment_methods (business_id, name, code, is_permanent)
           VALUES (?, ?, ?, ?)`,
          [bizId, d.name, code, d.is_permanent]
        );
      }
      if (hasPml && targetLoc) {
        const [seeded] = await runner.execute(
          'SELECT id, LOWER(code) AS code FROM payment_methods WHERE business_id = ?',
          [bizId]
        );
        for (const m of seeded) {
          const def = defaultsByCode.get(String(m.code || '').toLowerCase()) || {
            is_enabled: 1,
            display_order: 0,
            available_in: 'Both',
          };
          await runner.execute(
            `INSERT IGNORE INTO payment_method_locations
               (business_id, payment_method_id, location_id, is_enabled, display_order, available_in)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [bizId, m.id, targetLoc, def.is_enabled, def.display_order, def.available_in]
          );
        }
      }
      return;
    }

    if (hasPml && Number.isFinite(locId) && locId > 0) {
      const baselineCodes = new Set(['cash', 'card', 'credits', 'points']);
      for (const m of existingMethods) {
        const cKey = String(m.code || m.name || '').toLowerCase();
        if (m.is_permanent === 1 || baselineCodes.has(m.code) || baselineCodes.has(m.name)) {
          const def = defaultsByCode.get(cKey) || {
            is_enabled: 1,
            display_order: 0,
            available_in: 'Both',
          };
          await runner.execute(
            `INSERT IGNORE INTO payment_method_locations
               (business_id, payment_method_id, location_id, is_enabled, display_order, available_in)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [bizId, m.id, locId, def.is_enabled, def.display_order, def.available_in]
          );
        }
      }
    }
  } catch (err) {
    if (!err || (err.code !== 'ER_BAD_FIELD_ERROR' && err.code !== 'ER_NO_SUCH_TABLE')) {
      throw err;
    }
  }
}

/**
 * Ensures all 4 Food Delivery tables (`delivery_partners`, `delivery_configurations`,
 * `delivery_banners`, `delivery_orders`) and extends `orders` (`order_type` ENUM
 * including `'Delivery'`, `delivery_order_id`, `delivery_partner_id`, `delivery_fee`,
 * `delivery_address`) for idempotent promotion of Completed delivery orders.
 */
async function ensureDeliverySchema() {
  try {
    if (!(await tableExists('delivery_partners'))) {
      await db.query(`
        CREATE TABLE delivery_partners (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          business_id   VARCHAR(50) NOT NULL,
          location_id   INT NOT NULL,
          name          VARCHAR(150) NOT NULL,
          phone         VARCHAR(30) NOT NULL,
          password_hash VARCHAR(255) NULL,
          status        ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
          last_login_at DATETIME NULL,
          created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_dp_biz_loc_phone (business_id, location_id, phone),
          KEY idx_dp_biz_loc_status (business_id, location_id, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
      `);
      console.log('🛠️  Created table delivery_partners');
    } else {
      await ensureColumn('delivery_partners', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureColumn('delivery_partners', 'location_id', 'INT NOT NULL');
      await ensureColumn('delivery_partners', 'name', 'VARCHAR(150) NOT NULL');
      await ensureColumn('delivery_partners', 'phone', 'VARCHAR(30) NOT NULL');
      await ensureColumn('delivery_partners', 'password_hash', 'VARCHAR(255) NULL');
      await ensureColumn('delivery_partners', 'status', "ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active'");
      await ensureColumn('delivery_partners', 'last_login_at', 'DATETIME NULL');
      await ensureUniqueIndex('delivery_partners', 'uq_dp_biz_loc_phone', 'business_id, location_id, phone');
      await ensureIndex('delivery_partners', 'idx_dp_biz_loc_status', 'business_id, location_id, status');
    }

    if (!(await tableExists('delivery_configurations'))) {
      await db.query(`
        CREATE TABLE delivery_configurations (
          id             INT AUTO_INCREMENT PRIMARY KEY,
          business_id    VARCHAR(50) NOT NULL,
          location_id    INT NOT NULL,
          logo_url       VARCHAR(500) NULL,
          delivery_fee   DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
          heading_1      VARCHAR(150) NULL DEFAULT 'Fresh Food,',
          color_1        VARCHAR(20)  NULL DEFAULT '#111827',
          heading_2      VARCHAR(150) NULL DEFAULT 'Delivered Fast',
          color_2        VARCHAR(20)  NULL DEFAULT '#16a34a',
          product_layout ENUM('layout_1', 'layout_2') NOT NULL DEFAULT 'layout_1',
          is_active      TINYINT(1) NOT NULL DEFAULT 1,
          created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_dc_biz_loc (business_id, location_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
      `);
      console.log('🛠️  Created table delivery_configurations');
    } else {
      await ensureColumn('delivery_configurations', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureColumn('delivery_configurations', 'location_id', 'INT NOT NULL');
      await ensureColumn('delivery_configurations', 'logo_url', 'VARCHAR(500) NULL');
      await ensureColumn('delivery_configurations', 'delivery_fee', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('delivery_configurations', 'heading_1', "VARCHAR(150) NULL DEFAULT 'Fresh Food,'");
      await ensureColumn('delivery_configurations', 'color_1', "VARCHAR(20) NULL DEFAULT '#111827'");
      await ensureColumn('delivery_configurations', 'heading_2', "VARCHAR(150) NULL DEFAULT 'Delivered Fast'");
      await ensureColumn('delivery_configurations', 'color_2', "VARCHAR(20) NULL DEFAULT '#16a34a'");
      await ensureColumn('delivery_configurations', 'product_layout', "ENUM('layout_1', 'layout_2') NOT NULL DEFAULT 'layout_1'");
      await ensureColumn('delivery_configurations', 'is_active', 'TINYINT(1) NOT NULL DEFAULT 1');
      await ensureUniqueIndex('delivery_configurations', 'uq_dc_biz_loc', 'business_id, location_id');
    }

    if (!(await tableExists('delivery_banners'))) {
      await db.query(`
        CREATE TABLE delivery_banners (
          id            INT AUTO_INCREMENT PRIMARY KEY,
          business_id   VARCHAR(50) NOT NULL,
          location_id   INT NOT NULL,
          image_url     VARCHAR(500) NOT NULL,
          title         VARCHAR(150) NULL DEFAULT '',
          display_order INT NOT NULL DEFAULT 0,
          is_active     TINYINT(1) NOT NULL DEFAULT 1,
          created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_db_biz_loc_active (business_id, location_id, is_active, display_order)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
      `);
      console.log('🛠️  Created table delivery_banners');
    } else {
      await ensureColumn('delivery_banners', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureColumn('delivery_banners', 'location_id', 'INT NOT NULL');
      await ensureColumn('delivery_banners', 'image_url', 'VARCHAR(500) NOT NULL');
      await ensureColumn('delivery_banners', 'title', "VARCHAR(150) NULL DEFAULT ''");
      await ensureColumn('delivery_banners', 'display_order', 'INT NOT NULL DEFAULT 0');
      await ensureColumn('delivery_banners', 'is_active', 'TINYINT(1) NOT NULL DEFAULT 1');
      await ensureIndex('delivery_banners', 'idx_db_biz_loc_active', 'business_id, location_id, is_active, display_order');
    }

    if (!(await tableExists('delivery_orders'))) {
      await db.query(`
        CREATE TABLE delivery_orders (
          id                  INT AUTO_INCREMENT PRIMARY KEY,
          order_number        VARCHAR(50) NOT NULL,
          business_id         VARCHAR(50) NOT NULL,
          location_id         INT NOT NULL,
          customer_id         INT NOT NULL,
          delivery_partner_id INT NULL,
          main_order_id       INT NULL,
          order_items         JSON NOT NULL,
          subtotal            DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
          delivery_fee        DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
          tax_group_id        INT NULL,
          tax_group_name      VARCHAR(100) NULL,
          tax_percentage      DECIMAL(5, 2) NOT NULL DEFAULT 0.00,
          tax_amount          DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
          tax_breakdown       JSON NULL,
          discount_amount     DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
          round_off_amount    DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
          grand_total         DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
          delivery_address    TEXT NOT NULL,
          notes               TEXT NULL,
          payment_method      VARCHAR(100) NOT NULL DEFAULT 'Cash',
          payment_status      ENUM('Pending', 'Paid', 'Failed', 'Refunded') NOT NULL DEFAULT 'Pending',
          delivery_status     ENUM('Pending', 'Accepted', 'Started', 'OutForDelivery', 'Completed', 'Cancelled') NOT NULL DEFAULT 'Pending',
          is_scheduled        TINYINT(1) NOT NULL DEFAULT 0,
          accepted_at         DATETIME NULL,
          started_at          DATETIME NULL,
          out_for_delivery_at DATETIME NULL,
          completed_at        DATETIME NULL,
          cancelled_at        DATETIME NULL,
          created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_do_order_number_biz (business_id, order_number),
          UNIQUE KEY uq_do_main_order (main_order_id),
          KEY idx_do_biz_loc_status (business_id, location_id, delivery_status, is_scheduled, created_at),
          KEY idx_do_customer (customer_id, business_id, created_at),
          KEY idx_do_partner (delivery_partner_id, delivery_status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
      `);
      console.log('🛠️  Created table delivery_orders');
    } else {
      await ensureColumn('delivery_orders', 'order_number', 'VARCHAR(50) NOT NULL');
      await ensureColumn('delivery_orders', 'business_id', 'VARCHAR(50) NOT NULL');
      await ensureColumn('delivery_orders', 'location_id', 'INT NOT NULL');
      await ensureColumn('delivery_orders', 'customer_id', 'INT NOT NULL');
      await ensureColumn('delivery_orders', 'delivery_partner_id', 'INT NULL');
      await ensureColumn('delivery_orders', 'main_order_id', 'INT NULL');
      await ensureColumn('delivery_orders', 'order_items', 'JSON NOT NULL');
      await ensureColumn('delivery_orders', 'subtotal', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('delivery_orders', 'delivery_fee', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('delivery_orders', 'tax_group_id', 'INT NULL');
      await ensureColumn('delivery_orders', 'tax_group_name', 'VARCHAR(100) NULL');
      await ensureColumn('delivery_orders', 'tax_percentage', 'DECIMAL(5, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('delivery_orders', 'tax_amount', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('delivery_orders', 'tax_breakdown', 'JSON NULL');
      await ensureColumn('delivery_orders', 'discount_amount', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('delivery_orders', 'round_off_amount', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('delivery_orders', 'grand_total', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn('delivery_orders', 'delivery_address', 'TEXT NOT NULL');
      await ensureColumn('delivery_orders', 'delivery_latitude', 'DECIMAL(10, 7) NULL');
      await ensureColumn('delivery_orders', 'delivery_longitude', 'DECIMAL(10, 7) NULL');
      await ensureColumn('delivery_orders', 'route_distance_meters', 'INT NULL');
      await ensureColumn('delivery_orders', 'route_duration_seconds', 'INT NULL');
      await ensureColumn('delivery_orders', 'route_polyline', 'TEXT NULL');
      await ensureColumn('delivery_orders', 'route_computed_at', 'DATETIME NULL');
      await ensureColumn('delivery_orders', 'notes', 'TEXT NULL');
      await ensureColumn('delivery_orders', 'payment_method', "VARCHAR(100) NOT NULL DEFAULT 'Cash'");
      await ensureColumn('delivery_orders', 'payment_status', "ENUM('Pending', 'Paid', 'Failed', 'Refunded') NOT NULL DEFAULT 'Pending'");
      await ensureColumn('delivery_orders', 'delivery_status', "ENUM('Pending', 'Accepted', 'Started', 'OutForDelivery', 'Completed', 'Cancelled') NOT NULL DEFAULT 'Pending'");
      await ensureColumn('delivery_orders', 'is_scheduled', 'TINYINT(1) NOT NULL DEFAULT 0');
      await ensureColumn('delivery_orders', 'accepted_at', 'DATETIME NULL');
      await ensureColumn('delivery_orders', 'started_at', 'DATETIME NULL');
      await ensureColumn('delivery_orders', 'out_for_delivery_at', 'DATETIME NULL');
      await ensureColumn('delivery_orders', 'completed_at', 'DATETIME NULL');
      await ensureColumn('delivery_orders', 'cancelled_at', 'DATETIME NULL');
      await ensureUniqueIndex('delivery_orders', 'uq_do_order_number_biz', 'business_id, order_number');
      await ensureUniqueIndex('delivery_orders', 'uq_do_main_order', 'main_order_id');
      await ensureIndex('delivery_orders', 'idx_do_biz_loc_status', 'business_id, location_id, delivery_status, is_scheduled, created_at');
      await ensureIndex('delivery_orders', 'idx_do_customer', 'customer_id, business_id, created_at');
      await ensureIndex('delivery_orders', 'idx_do_partner', 'delivery_partner_id, delivery_status');
    }

    // Extend `orders` (and `transactions`) with Delivery columns & 'Delivery' order_type
    for (const ordTbl of ['orders', 'transactions']) {
      if (!(await tableExists(ordTbl))) continue;
      const [otCols] = await db.execute(
        `SELECT COLUMN_TYPE
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = ?
            AND COLUMN_NAME = 'order_type'`,
        [ordTbl]
      );
      if (otCols.length > 0 && !String(otCols[0].COLUMN_TYPE || '').includes("'Delivery'")) {
        await db.query(
          `ALTER TABLE \`${ordTbl}\` MODIFY COLUMN order_type ENUM('QuickSale', 'DineIn', 'Delivery') NOT NULL DEFAULT 'QuickSale'`
        );
        console.log(`🛠️  Extended ${ordTbl}.order_type ENUM with 'Delivery'`);
      }
      await ensureColumn(ordTbl, 'delivery_order_id', 'INT NULL');
      await ensureColumn(ordTbl, 'delivery_partner_id', 'INT NULL');
      await ensureColumn(ordTbl, 'delivery_fee', 'DECIMAL(10, 2) NOT NULL DEFAULT 0.00');
      await ensureColumn(ordTbl, 'delivery_address', 'TEXT NULL');
      if (ordTbl === 'orders') {
        await ensureUniqueIndex('orders', 'uq_orders_delivery_order_id', 'delivery_order_id');
      }
    }
  } catch (error) {
    console.error('⚠️  ensureDeliverySchema failed:', error.message);
  }
}

/**
 * Ensures the centralized `stocks` table and duplicate-restoration guards on
 * `order_items` / `delivery_orders`, performing a one-time backfill from legacy
 * `product_locations.stock` and `product_variation_locations.stock` on creation.
 */
async function ensureCentralStocksSchema() {
  try {
    const stocksExisted = await tableExists('stocks');
    if (
      !stocksExisted &&
      (await tableExists('locations')) &&
      (await tableExists('products')) &&
      (await tableExists('product_variations'))
    ) {
      await db.query(`
        CREATE TABLE IF NOT EXISTS \`stocks\` (
          \`id\`                 INT AUTO_INCREMENT PRIMARY KEY,
          \`business_id\`        VARCHAR(50) NOT NULL,
          \`location_id\`        INT         NOT NULL,
          \`product_id\`         INT         NOT NULL,
          \`variation_id\`       INT         NULL DEFAULT NULL,
          \`variation_scope_id\` INT GENERATED ALWAYS AS (COALESCE(\`variation_id\`, 0)) VIRTUAL,
          \`stock\`              INT         NOT NULL DEFAULT 0,
          \`created_at\`         TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`updated_at\`         TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY \`uq_stocks_biz_loc_prod_var\` (\`business_id\`, \`location_id\`, \`product_id\`, \`variation_scope_id\`),
          KEY \`idx_stocks_biz_loc\` (\`business_id\`, \`location_id\`),
          KEY \`idx_stocks_prod_loc\` (\`product_id\`, \`location_id\`),
          KEY \`idx_stocks_var_loc\` (\`variation_id\`, \`location_id\`),
          CONSTRAINT \`fk_stocks_location\` FOREIGN KEY (\`location_id\`) REFERENCES \`locations\` (\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_stocks_product\` FOREIGN KEY (\`product_id\`) REFERENCES \`products\` (\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_stocks_variation\` FOREIGN KEY (\`variation_id\`) REFERENCES \`product_variations\` (\`id\`) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
      `);
      console.log('🛠️  Created centralized table stocks');

      if ((await tableExists('product_locations')) && (await columnExists('product_locations', 'stock'))) {
        await db.query(`
          INSERT IGNORE INTO \`stocks\` (\`business_id\`, \`location_id\`, \`product_id\`, \`variation_id\`, \`stock\`)
          SELECT pl.business_id, pl.location_id, pl.product_id, NULL, GREATEST(0, COALESCE(pl.stock, 0))
          FROM \`product_locations\` pl
          INNER JOIN \`products\` p ON p.id = pl.product_id
          WHERE p.has_variations = 0
            AND (COALESCE(pl.track_stock, 0) = 1 OR COALESCE(pl.stock, 0) > 0)
        `);
      }

      if (
        (await tableExists('product_variation_locations')) &&
        (await columnExists('product_variation_locations', 'stock'))
      ) {
        await db.query(`
          INSERT IGNORE INTO \`stocks\` (\`business_id\`, \`location_id\`, \`product_id\`, \`variation_id\`, \`stock\`)
          SELECT pvl.business_id, pvl.location_id, pvl.product_id, pvl.variation_id, GREATEST(0, COALESCE(pvl.stock, 0))
          FROM \`product_variation_locations\` pvl
          INNER JOIN \`product_variations\` pv ON pv.id = pvl.variation_id
          WHERE pv.is_deleted = 0
            AND (COALESCE(pvl.track_stock, 0) = 1 OR COALESCE(pvl.stock, 0) > 0)
        `);
      }
      console.log('🛠️  Backfilled existing product & variation stocks into stocks table');
    }

    if (await tableExists('order_items')) {
      await ensureColumn('order_items', 'restored_quantity', 'INT NOT NULL DEFAULT 0 AFTER `refunded_quantity`');
    }

    if (await tableExists('delivery_orders')) {
      const addedDeducted = await ensureColumn('delivery_orders', 'stock_deducted', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER `delivery_status`');
      await ensureColumn('delivery_orders', 'stock_restored', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER `stock_deducted`');
      if (addedDeducted) {
        await db.query(
          "UPDATE `delivery_orders` SET `stock_deducted` = 1 WHERE `delivery_status` = 'Completed' OR `main_order_id` IS NOT NULL"
        );
      }
    }
  } catch (error) {
    console.error('⚠️  ensureCentralStocksSchema failed:', error.message);
  }
}

/**
 * Idempotently drops obsolete, unused, and superseded columns from tables once
 * data backfills (location normalization & centralized `stocks`) have completed.
 */
async function ensureUnusedColumnsCleanup() {
  try {
    // 1. Legacy per-location stock columns superseded by `stocks.stock`
    if (await tableExists('product_locations')) {
      if (await indexIncludesColumn('product_locations', 'idx_pl_stock_track', 'stock')) {
        await dropIndex('product_locations', 'idx_pl_stock_track');
      }
      await dropColumn('product_locations', 'stock');
      await ensureIndex('product_locations', 'idx_pl_stock_track', 'status, track_stock');
    }
    if (await tableExists('product_variation_locations')) {
      await dropColumn('product_variation_locations', 'stock');
    }

    // 2. Unused profile/address/logo & moved license/module columns on `users` & `businesses`
    if (await tableExists('users')) {
      for (const col of [
        'address',
        'addr_line1',
        'addr_line2',
        'logo_path',
        'expiration_date',
        'renewal_date',
        'renewal_status',
        'module_dine_in',
        'module_quick_sale',
        'module_analytics_dashboard',
        'module_printers',
        'module_barcode',
        'module_email_configuration',
        'module_stock_management',
        'module_smart_ordering',
        'module_sales_commission',
        'module_product_tax',
      ]) {
        await dropColumn('users', col);
      }
    }
    if (await tableExists('businesses')) {
      for (const col of ['address', 'addr_line1', 'addr_line2', 'logo_path']) {
        await dropColumn('businesses', col);
      }
    }

    // 3. Unused columns on `order_kitchen_items`
    if (await tableExists('order_kitchen_items')) {
      await dropColumn('order_kitchen_items', 'location_id');
      await dropColumn('order_kitchen_items', 'updated_at');
    }

    // 4. Unused `scheduled_at` on `delivery_orders`
    if (await tableExists('delivery_orders')) {
      await dropColumn('delivery_orders', 'scheduled_at');
    }

    // 5. Redundant VIRTUAL aliases on `customer_credit_transactions`
    if (await tableExists('customer_credit_transactions')) {
      await dropColumn('customer_credit_transactions', 'transaction_id');
      await dropColumn('customer_credit_transactions', 'topup_amount');
    }

    // 6. Legacy `product_id` superseded by `(entity_type, entity_id)` on `product_sync_tracking`
    if (await tableExists('product_sync_tracking')) {
      if (await columnExists('product_sync_tracking', 'product_id')) {
        await db.query(
          `UPDATE product_sync_tracking
              SET entity_type = 'product',
                  entity_id   = product_id
            WHERE entity_id = 0 AND product_id IS NOT NULL`
        );
      }
      await dropIndex('product_sync_tracking', 'idx_product_sync_prod');
      await dropColumn('product_sync_tracking', 'product_id');
    }

    // 7. Legacy one-shot `kitchen_printed_at` on `orders` and `transactions`
    for (const ordTbl of ['orders', 'transactions']) {
      if (!(await tableExists(ordTbl))) continue;
      await dropColumn(ordTbl, 'kitchen_printed_at');
    }
  } catch (error) {
    console.error('⚠️  ensureUnusedColumnsCleanup failed:', error.message);
  }
}

async function ensureTerminalDevicePairingSchema() {
  try {
    if (!(await tableExists('terminals'))) {
      return;
    }
    await ensureColumn('terminals', 'device_id', 'VARCHAR(191) NULL');
    await ensureColumn('terminals', 'device_name', 'VARCHAR(191) NULL');
    await ensureColumn(
      'terminals',
      'pairing_status',
      "ENUM('Unpaired','Paired') NOT NULL DEFAULT 'Unpaired'"
    );
    await ensureColumn(
      'terminals',
      'approval_status',
      "ENUM('Approved','Pending','Rejected') NOT NULL DEFAULT 'Approved'"
    );
    await ensureColumn('terminals', 'paired_at', 'DATETIME NULL');
    await ensureColumn('terminals', 'approved_at', 'DATETIME NULL');
    await ensureColumn('terminals', 'approved_by', 'INT NULL');
    await ensureIndex('terminals', 'idx_terminals_biz_approval', 'business_id, approval_status');
    await ensureIndex('terminals', 'idx_terminals_biz_device', 'business_id, device_id');
  } catch (error) {
    console.error('⚠️  ensureTerminalDevicePairingSchema failed:', error.message);
  }
}

module.exports = {
  ensureColumn,
  ensureIndex,
  ensureDashboardSchema,
  ensureTerminalPortalSchema,
  ensureTerminalDevicePairingSchema,
  ensureLicenseSchema,
  ensureKitchenDeltaSchema,
  ensureKitchenTicketsSchema,
  ensureCustomerSchema,
  ensurePaymentMethodsSchema,
  ensureFloorTableSchema,
  ensureAnalyticsIndexes,
  ensureReportJobsSchema,
  ensureReportGenerationJobsSchema,
  ensureSuperAdminSchema,
  ensureEmailSendersSchema,
  ensureEnquiriesSchema,
  ensureRefundSchema,
  ensureCashFloatSchema,
  ensureCouponSchema,
  ensureStockManagementSchema,
  ensureRoundOffSchema,
  ensurePrintersSchema,
  ensurePrinterGroupsSchema,
  ensureProductSyncTrackingSchema,
  ensureSplitPaymentsSchema,
  ensureSmartOrderAssetsSchema,
  ensureBusinessModulesSchema,
  ensureMandatoryBusinessIdSchema,
  ensureDynamicQrSchema,
  ensureQrOrderTypeSchema,
  ensureMultiTaxSchema,
  ensureProductWiseTaxSchema,
  ensureProductVariationsSchema,
  ensureCustomerPointsSchema,
  ensureProductServingScheduleSchema,
  ensureTransactionsSchema,
  ensureModifierSetsSchema,
  ensureSalesCommissionSchema,
  ensureLocationSchema,
  ensureDeliverySchema,
  ensureOfflinePosSchema,
  ensureOfflinePosIndexes,
  ensureCentralStocksSchema,
  ensureUnusedColumnsCleanup,
  seedDefaultSettingsForLocation,
  ensureDefaultPaymentMethodsForLocation,
};





