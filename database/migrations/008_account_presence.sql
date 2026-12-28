-- Add account presence tracking to an EXISTING database.
-- Safe to run more than once.
--
--     node scripts/run_sql.js database/migrations/008_account_presence.sql

SET @q = IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'accounts'
      AND column_name = 'last_seen_at') = 0,
  'ALTER TABLE accounts ADD COLUMN last_seen_at TIMESTAMP NULL DEFAULT NULL AFTER updated_at',
  'SELECT ''accounts: last_seen_at already exists'' AS info');
PREPARE stmt FROM @q; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SELECT 'accounts.last_seen_at' AS object_name, COUNT(*) AS present
  FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'accounts' AND column_name = 'last_seen_at';
