-- Undoes 007_password_reset_codes.sql. The old "Forgot password" never worked without
-- the new code, so only run this if you also go back to the previous backend.
SET @q = IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'password_resets'
      AND column_name = 'attempts') > 0,
  'ALTER TABLE password_resets DROP COLUMN attempts',
  'SELECT ''password_resets: attempts already absent'' AS info');
PREPARE stmt FROM @q; EXECUTE stmt; DEALLOCATE PREPARE stmt;
