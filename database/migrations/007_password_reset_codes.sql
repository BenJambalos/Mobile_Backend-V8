-- =====================================================================
-- 007_password_reset_codes.sql
--
-- For an EXISTING database (local or Railway). A brand-new database does
-- not need this: schema.sql already contains it.
--
-- "Forgot password" now emails a 6-digit code (instead of a link nobody
-- could open). The existing table password_resets is reused as it is:
--
--   token       now holds a keyed hash of the code (HMAC with JWT_SECRET),
--               never the code itself
--   expires_at  15 minutes after the code was made
--   used        1 once the code was used or replaced by a newer one
--
-- ONE addition, nothing dropped, renamed or rewritten:
--
--   password_resets.attempts   how many guesses were made against this code;
--                              after 5 the code is dead
--
-- Codes that were created by the old version are 64 random hex characters and
-- can never match, so they simply expire. Safe to run more than once.
--
--     node scripts/run_sql.js database/migrations/007_password_reset_codes.sql
-- =====================================================================

SET @q = IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'password_resets'
      AND column_name = 'attempts') = 0,
  'ALTER TABLE password_resets ADD COLUMN attempts TINYINT UNSIGNED NOT NULL DEFAULT 0 AFTER used',
  'SELECT ''password_resets: attempts already exists'' AS info');
PREPARE stmt FROM @q; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Verification (read-only): present must be 1.
SELECT 'password_resets.attempts' AS object_name, COUNT(*) AS present
  FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'password_resets' AND column_name = 'attempts';
