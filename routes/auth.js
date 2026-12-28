const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const pool = require('../db');
const { signToken, requireAuth } = require('../middleware/auth');
const { statusLabel, getSetupState } = require('../utils/accountState');
const { validateEmail, normalizePhone } = require('../utils/contact');
const { hasColumn } = require('../utils/schemaFeatures');
const reset = require('../utils/passwordReset');

const router = express.Router();

// POST /api/auth/login  { email, password }
// NOTE: the app's login screen collects an "email", but this schema's
// accounts table (per your ERD) authenticates by `username`. We treat
// the login screen's email field as the username — that's what the demo
// seed data uses ('farmer@hyquai.demo' as the username). If you want a
// visually different login-vs-contact email, keep user_profiles.email
// as the separate "contact email" shown on the Profile screen (the seed
// data already does this: login is farmer@hyquai.demo, profile contact
// email is jdelacruz@qumon.ph).
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password are required' });

  const [rows] = await pool.query('SELECT * FROM accounts WHERE username = ?', [email.trim()]);
  const account = rows[0];
  if (!account) return res.status(401).json({ error: 'Invalid email or password' });

  // Password is checked BEFORE the approval status on purpose: otherwise
  // anyone could type an email and learn whether it belongs to a pending
  // or rejected account without knowing the password.
  const ok = await bcrypt.compare(password, account.password_hash);
  if (!ok) return res.status(401).json({ error: 'Invalid email or password' });

  if (account.status === 'pending') {
    return res.status(403).json({
      error: 'Your account is still pending Super Admin approval.',
      code: 'ACCOUNT_PENDING',
      accountStatus: 'PENDING',
    });
  }
  if (account.status === 'rejected') {
    return res.status(403).json({
      error: 'Your account registration was not approved. Please contact the HyQual administrator.',
      code: 'ACCOUNT_REJECTED',
      accountStatus: 'REJECTED',
    });
  }
  if (account.status !== 'active') return res.status(403).json({ error: `Account is ${account.status}` });

  const setup = await getSetupState(account.account_id);
  const farmId = setup.farmId;

  const token = signToken({ accountId: account.account_id, farmId });
  await pool.query(
    `INSERT INTO activity_logs (account_id, action_type, action_description) VALUES (?, 'login', 'Signed in from mobile app.')`,
    [account.account_id]
  );
  await pool.query(
    'UPDATE accounts SET last_seen_at = CURRENT_TIMESTAMP WHERE account_id = ?',
    [account.account_id]
  );

  res.json({
    token,
    accountId: account.account_id,
    farmId,
    role: account.role,
    accountStatus: statusLabel(account.status),
    setup,
  });
});

// GET /api/auth/me  [auth] — account + setup state, so the app can decide
// which screen to show (Farm Setup / Pond Setup / Device Setup / Dashboard).
router.get('/me', requireAuth, async (req, res) => {
  const [rows] = await pool.query('SELECT account_id, role, status FROM accounts WHERE account_id = ?', [req.accountId]);
  const account = rows[0];
  if (!account) return res.status(401).json({ error: 'Invalid or expired token' });
  const setup = await getSetupState(account.account_id);
  res.json({
    accountId: account.account_id,
    farmId: setup.farmId,
    role: account.role,
    accountStatus: statusLabel(account.status),
    setup,
  });
});

// POST /api/auth/presence/heartbeat [auth]
// An active app reports every 10 seconds. Admin status expires 30 seconds
// after its last heartbeat, so a killed/backgrounded app goes offline too.
router.post('/presence/heartbeat', requireAuth, async (req, res) => {
  await pool.query(
    `UPDATE accounts SET last_seen_at = CURRENT_TIMESTAMP
     WHERE account_id = ? AND status = 'active'`,
    [req.accountId]
  );
  res.json({ online: true });
});

// POST /api/auth/logout [auth]
router.post('/logout', requireAuth, async (req, res) => {
  await pool.query(
    'UPDATE accounts SET last_seen_at = NULL WHERE account_id = ?',
    [req.accountId]
  );
  res.json({ online: false });
});

// POST /api/auth/signup
// Creates account + user_profile with status 'pending' and NO token — the
// person cannot use the app until a Super Admin approves the account. The
// farm is created afterwards (POST /api/farm), once the account is
// approved and the person has signed in.
router.post('/signup', async (req, res) => {
  const { firstName, middleName, lastName, email, password } = req.body;

  if (!firstName || !lastName || !email || !password) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Contact details are checked BEFORE an account is made: the email is where the password-reset
  // code is sent, so a mistyped one would lock the person out for good. The login name
  // (accounts.username) holds the email too, which is why it is limited to 50 characters.
  const nameOk = (v, required) => (v === undefined || v === null || v === '' ? !required : typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 50);
  if (!nameOk(firstName, true) || !nameOk(lastName, true) || !nameOk(middleName, false)) {
    return res.status(400).json({ error: 'Names can be at most 50 characters.', code: 'INVALID_NAME' });
  }
  if (typeof password !== 'string') return res.status(400).json({ error: 'Missing required fields' });
  const emailCheck = validateEmail(email, { maxLength: 50 });
  if (!emailCheck.ok) return res.status(400).json({ error: emailCheck.error, code: emailCheck.code });
  const phoneCheck = normalizePhone(req.body.phone);
  if (!phoneCheck.ok) return res.status(400).json({ error: phoneCheck.error, code: phoneCheck.code });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // The login name AND the contact email must both be free (user_profiles.email is unique too).
    const [existing] = await conn.query(
      'SELECT account_id FROM accounts WHERE username = ? UNION SELECT account_id FROM user_profiles WHERE email = ?',
      [emailCheck.value, emailCheck.value]
    );
    if (existing.length) {
      await conn.rollback();
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const [accRes] = await conn.query(
      `INSERT INTO accounts (username, password_hash, role, status) VALUES (?, ?, 'farm_owner', 'pending')`,
      [emailCheck.value, passwordHash]
    );
    const accountId = accRes.insertId;

    await conn.query(
      `INSERT INTO user_profiles (account_id, first_name, middle_name, last_name, email, phone)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [accountId, firstName.trim(), middleName ? String(middleName).trim() : null, lastName.trim(), emailCheck.value, phoneCheck.value]
    );

    await conn.query(
      `INSERT INTO activity_logs (account_id, action_type, action_description) VALUES (?, 'account_created', 'Registration submitted, awaiting Super Admin approval.')`,
      [accountId]
    );

    await conn.commit();
    res.status(201).json({
      accountId,
      accountStatus: 'PENDING',
      message: 'Your account is pending Super Admin approval.',
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// ---------------------------------------------------------------------
// Forgot password: a 6-digit code is EMAILED, then the person types it with a new password.
//
//   POST /api/auth/forgot-password { email }
//        Always answers 200 with the same text, whether or not the email belongs to an account,
//        so nobody can use it to find out who is registered. The email goes to the address on the
//        account's profile (the login email can be typed too). Sending happens in the background.
//        Limits per account: one code a minute, five an hour; a new code replaces the old one.
//   POST /api/auth/reset-password { email, code, newPassword }
//        The code works once, for 15 minutes (PASSWORD_RESET_CODE_MINUTES) and 5 wrong guesses.
//        Every failure gives the same answer (RESET_CODE_INVALID).
//
// Needs migrations/007_password_reset_codes.sql on older databases (schema.sql already has it) and an
// email provider (see utils/mailer.js and the README: "Password reset email").
// ---------------------------------------------------------------------
const RESET_SENT = 'If an account exists for that email, a 6-digit code has been sent to it. Check your inbox and your spam folder.';
const RESET_BAD = {
  error: 'That code is incorrect or has expired. Check the latest email, or request a new code.',
  code: 'RESET_CODE_INVALID',
};

// The person may type their login email or the contact email on their profile.
async function findAccountForReset(email) {
  const [rows] = await pool.query(
    `SELECT a.account_id, a.username, up.email AS contact_email, up.first_name
       FROM accounts a LEFT JOIN user_profiles up ON up.account_id = a.account_id
      WHERE a.username = ? OR up.email = ?
      ORDER BY (a.username = ?) DESC
      LIMIT 1`,
    [email, email, email]
  );
  return rows[0] || null;
}

async function resetIsReady(res) {
  if (await hasColumn('password_resets', 'attempts')) return true;
  console.error('Password reset is not ready: run database/migrations/007_password_reset_codes.sql on this database.');
  res.status(503).json({ error: 'Password reset is not set up on the server yet. Please contact your administrator.', code: 'RESET_NOT_READY' });
  return false;
}

async function logActivity(accountId, type, text) {
  try {
    await pool.query('INSERT INTO activity_logs (account_id, action_type, action_description) VALUES (?, ?, ?)', [accountId, type, text]);
  } catch (err) {
    console.error('Could not write activity log:', err.code || err.message);
  }
}

router.post('/forgot-password', async (req, res) => {
  const check = validateEmail(req.body && req.body.email);
  if (!check.ok) return res.status(400).json({ error: check.error, code: check.code });
  if (!(await resetIsReady(res))) return;

  const account = await findAccountForReset(check.value);
  if (!account) return res.json({ message: RESET_SENT });

  const to = account.contact_email || account.username;
  if (!validateEmail(to).ok) {
    console.error(`Password reset: account #${account.account_id} has no usable email address.`);
    return res.json({ message: RESET_SENT });
  }

  const [[stats]] = await pool.query(
    `SELECT COUNT(*) AS n, MIN(TIMESTAMPDIFF(SECOND, created_at, NOW())) AS since_last
       FROM password_resets
      WHERE account_id = ? AND created_at > (NOW() - INTERVAL 1 HOUR)`,
    [account.account_id]
  );
  const sinceLast = stats.since_last === null ? null : Number(stats.since_last);
  if (Number(stats.n) >= reset.MAX_CODES_PER_HOUR || (sinceLast !== null && sinceLast < reset.COOLDOWN_SECONDS)) {
    return res.json({ message: RESET_SENT }); // too soon / too many: the code already sent still works
  }

  const minutes = reset.codeMinutes();
  let code = null;
  for (let tries = 0; tries < 4 && !code; tries++) {
    const candidate = reset.generateCode();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('UPDATE password_resets SET used = 1 WHERE account_id = ? AND used = 0', [account.account_id]); // only the newest code works
      await conn.query(
        'INSERT INTO password_resets (account_id, token, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE))',
        [account.account_id, reset.hashCode(account.account_id, candidate), minutes]
      );
      await conn.commit();
      code = candidate;
    } catch (err) {
      await conn.rollback();
      if (err.code !== 'ER_DUP_ENTRY') throw err; // the same code was made before for this account: pick another
    } finally {
      conn.release();
    }
  }
  if (!code) throw new Error('Could not create a password reset code');
  pool.query('DELETE FROM password_resets WHERE account_id = ? AND created_at < (NOW() - INTERVAL 7 DAY)', [account.account_id]).catch(() => {});

  reset.sendInBackground(to, reset.buildResetEmail({ firstName: account.first_name, code, minutes }), { devCode: code });
  await logActivity(account.account_id, 'password_reset_requested', 'A password reset code was requested.');
  res.json({ message: RESET_SENT });
});

router.post('/reset-password', async (req, res) => {
  const body = req.body || {};
  const emailCheck = validateEmail(body.email);
  if (!emailCheck.ok) return res.status(400).json({ error: emailCheck.error, code: emailCheck.code });
  const code = reset.cleanCode(body.code);
  if (!code) return res.status(400).json({ error: 'Enter the 6-digit code from the email.', code: 'INVALID_CODE_FORMAT' });
  const newPassword = body.newPassword;
  if (typeof newPassword !== 'string' || !newPassword) return res.status(400).json({ error: 'Enter your new password.', code: 'PASSWORD_REQUIRED' });
  if (newPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters', code: 'PASSWORD_TOO_SHORT' });
  if (!(await resetIsReady(res))) return;

  const account = await findAccountForReset(emailCheck.value);
  if (!account) return res.status(400).json(RESET_BAD);

  const [rows] = await pool.query(
    `SELECT reset_id, token FROM password_resets
      WHERE account_id = ? AND used = 0 AND attempts < ? AND expires_at > NOW()
      ORDER BY reset_id DESC LIMIT 1`,
    [account.account_id, reset.MAX_ATTEMPTS]
  );
  if (!rows.length) return res.status(400).json(RESET_BAD);
  const row = rows[0];

  // Every guess uses up an attempt BEFORE it is compared, in one atomic step, so many guesses at
  // the same moment still cannot get more than MAX_ATTEMPTS tries.
  const [burn] = await pool.query(
    'UPDATE password_resets SET attempts = attempts + 1 WHERE reset_id = ? AND used = 0 AND attempts < ?',
    [row.reset_id, reset.MAX_ATTEMPTS]
  );
  if (!burn.affectedRows) return res.status(400).json(RESET_BAD);
  if (!reset.sameHash(row.token, reset.hashCode(account.account_id, code))) return res.status(400).json(RESET_BAD);

  const passwordHash = await bcrypt.hash(newPassword, 10);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [claimed] = await conn.query('UPDATE password_resets SET used = 1 WHERE reset_id = ? AND used = 0', [row.reset_id]);
    if (!claimed.affectedRows) { // someone used this very code a moment ago
      await conn.rollback();
      return res.status(400).json(RESET_BAD);
    }
    await conn.query('UPDATE accounts SET password_hash = ? WHERE account_id = ?', [passwordHash, account.account_id]);
    await conn.query('UPDATE password_resets SET used = 1 WHERE account_id = ? AND used = 0', [account.account_id]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  await logActivity(account.account_id, 'password_reset_completed', 'Password changed with an emailed reset code.');
  const to = account.contact_email || account.username;
  if (validateEmail(to).ok) reset.sendInBackground(to, reset.buildPasswordChangedEmail({ firstName: account.first_name }));
  res.json({ message: 'Password updated. You can now sign in.' });
});

// PUT /api/auth/change-password  [auth]  { currentPassword, newPassword }
router.put('/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'currentPassword and newPassword are required' });
  }
  if (newPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

  const [rows] = await pool.query('SELECT * FROM accounts WHERE account_id = ?', [req.accountId]);
  const account = rows[0];
  const ok = await bcrypt.compare(currentPassword, account.password_hash);
  if (!ok) return res.status(401).json({ error: 'Current password is incorrect' });

  const passwordHash = await bcrypt.hash(newPassword, 10);
  await pool.query('UPDATE accounts SET password_hash = ? WHERE account_id = ?', [passwordHash, req.accountId]);
  res.json({ message: 'Password updated.' });
});

module.exports = router;
