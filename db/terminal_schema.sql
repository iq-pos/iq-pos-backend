-- Terminal Management Portal schema
--
-- Applied automatically at boot by config/ensureSchema.js (ensureTerminalPortalSchema).
-- Kept here as the readable reference / for setting up a database by hand.

USE pos_dbs;

-- ─────────────────────────────────────────────────────────────
-- terminals
-- ─────────────────────────────────────────────────────────────
-- `primary_guard` holds the business_id for Primary terminals and NULL for Sub
-- terminals. A UNIQUE index over it therefore lets a business have any number
-- of Sub terminals but only ever one Primary — MySQL does not count NULLs as
-- duplicates. The controller checks the same rule first so the user gets a
-- readable message; this index is what makes the rule true under a race.
CREATE TABLE IF NOT EXISTS terminals (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  business_id   CHAR(3)      NOT NULL,
  terminal_name VARCHAR(100) NOT NULL,
  terminal_code VARCHAR(50)  NOT NULL,
  terminal_type ENUM('Primary','Sub')     NOT NULL DEFAULT 'Sub',
  status        ENUM('Active','Inactive') NOT NULL DEFAULT 'Active',
  created_by    INT NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  primary_guard CHAR(3) GENERATED ALWAYS AS
                  (IF(terminal_type = 'Primary', business_id, NULL)) VIRTUAL,
  UNIQUE KEY uq_terminals_business_code (business_id, terminal_code),
  UNIQUE KEY uq_terminals_single_primary (primary_guard),
  KEY idx_terminals_business (business_id)
);

-- ─────────────────────────────────────────────────────────────
-- users — widened from "one owner row per business" to "many users per business"
-- ─────────────────────────────────────────────────────────────
-- The original table was written for registration only, so business_id was
-- UNIQUE and the company profile columns were NOT NULL. POS users created from
-- the portal share their owner's business_id and have no company profile of
-- their own, so both of those have to relax.
ALTER TABLE users DROP INDEX business_id;
CREATE INDEX idx_users_business ON users (business_id);

ALTER TABLE users MODIFY COLUMN company_name VARCHAR(150) NULL;
ALTER TABLE users MODIFY COLUMN phone        VARCHAR(20)  NULL;
ALTER TABLE users MODIFY COLUMN industry     VARCHAR(100) NULL;

ALTER TABLE users
  ADD COLUMN status ENUM('Active','Inactive') NOT NULL DEFAULT 'Active',
  ADD COLUMN updated_at TIMESTAMP NOT NULL
    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP;
