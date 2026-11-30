// API + database test for (1) mobile-number / email validation at signup and on the profile and
// (2) "Forgot password": a 6-digit code is emailed, then used with a new password.
//
// The server must run with the email OUTBOX so the test can read the emails instead of sending them:
//
//   MAIL_PROVIDER=outbox node server.js          (a local database with schema.sql, or migration 007, loaded)
//   SUPERADMIN_EMAIL=you@example.com SUPERADMIN_PASSWORD=... node tests/password_reset_flow.js
//
// It talks to the database directly (same .env as the server) to look at and age the reset rows,
// and it removes the accounts it creates.
const pool = require('../db');
const fs = require('fs');
const { outboxFile } = require('../utils/mailer');

const BASE = process.env.API_BASE || 'http://localhost:4000/api';
const SA_EMAIL = process.env.SUPERADMIN_EMAIL || 'superadmin@hyquai.test';
const SA_PASSWORD = process.env.SUPERADMIN_PASSWORD || 'SuperAdmin123!';

let pass = 0, fail = 0;
const createdAccountIds = [];
const check = (name, cond, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra !== undefined ? JSON.stringify(extra) : ''); } };
const allResponses = [];
async function call(method, p, { token, body } = {}) {
  const res = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); allResponses.push(text);
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, text };
}
const q = async (sql, params) => (await pool.query(sql, params))[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the outbox ----
const readOutbox = () => { try { return fs.readFileSync(outboxFile(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const outboxCount = () => readOutbox().length;
// new emails for `to` that arrived after the first `since` lines of the outbox
async function waitMail(to, since, { timeout = 4000, expect = 1 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const mine = readOutbox().slice(since).filter((m) => m.to.toLowerCase() === to.toLowerCase());
    if (mine.length >= expect) return mine;
    if (Date.now() > end) return mine;
    await sleep(100);
  }
}
const codeOf = (mail) => (/(\d{6})\s*$/.exec(mail.subject) || [])[1];

(async () => {
  const stamp = Date.now();
  let r = await call('POST', '/auth/login', { body: { email: SA_EMAIL, password: SA_PASSWORD } });
  const adminToken = r.body.token;

  const emailOf = (label) => `pr_${label}_${stamp}@gmail.com`;
  async function makeAccount(label, { approve = true, phone } = {}) {
    const email = emailOf(label), password = 'Password123!';
    const res = await call('POST', '/auth/signup', { body: { firstName: label, lastName: 'Tester', email, password, ...(phone !== undefined ? { phone } : {}) } });
    if (res.status !== 201) throw new Error(`setup signup failed: ${res.text}`);
    createdAccountIds.push(res.body.accountId);
    if (approve) await call('PUT', `/admin/accounts/${res.body.accountId}/approve`, { token: adminToken });
    const login = approve ? await call('POST', '/auth/login', { body: { email, password } }) : null;
    return { id: res.body.accountId, email, password, token: login && login.body.token };
  }
  const login = (email, password) => call('POST', '/auth/login', { body: { email, password } });
  const phoneOf = async (id) => (await q('SELECT phone FROM user_profiles WHERE account_id = ?', [id]))[0].phone;
  const accountsWith = async (email) => (await q('SELECT COUNT(*) n FROM accounts WHERE username = ?', [email]))[0].n;
  const resetRows = (id) => q('SELECT * FROM password_resets WHERE account_id = ? ORDER BY reset_id', [id]);
  const ageCodes = (id, seconds) => q('UPDATE password_resets SET created_at = created_at - INTERVAL ? SECOND WHERE account_id = ?', [seconds, id]);

  // =============== A. signup: mobile number and email ===============
  const base = { firstName: 'Val', lastName: 'Idate', password: 'Password123!' };
  const signup = (over) => call('POST', '/auth/signup', { body: { ...base, email: emailOf('v' + Math.random().toString(36).slice(2, 8)), ...over } });

  for (const bad of ['abc', '0917abc4567', '0917123456', '08171234567', '+63 817 123 4567', '02 8123 4567', '12345678']) {
    const email = emailOf('badphone' + Math.random().toString(36).slice(2, 7));
    r = await signup({ email, phone: bad });
    check(`signup refuses the mobile number ${JSON.stringify(bad)} (400 INVALID_PHONE) and creates no account`, r.status === 400 && r.body.code === 'INVALID_PHONE' && (await accountsWith(email)) === 0, r);
  }
  const phoneCases = [['0917 123 4567', '+639171234567'], ['09171234567', '+639171234567'], ['+63 917 123 4567', '+639171234567'], ['639171234567', '+639171234567'], ['9171234567', '+639171234567'], ['+1 202 555 0123', '+12025550123']];
  for (const [typed, stored] of phoneCases) {
    const email = emailOf('okphone' + Math.random().toString(36).slice(2, 7));
    r = await signup({ email, phone: typed });
    if (r.status === 201) createdAccountIds.push(r.body.accountId);
    check(`signup accepts ${JSON.stringify(typed)} and stores ${stored}`, r.status === 201 && (await phoneOf(r.body.accountId)) === stored, r);
  }
  r = await signup({});
  if (r.status === 201) createdAccountIds.push(r.body.accountId);
  check('signup without a phone still works (older app builds): phone is NULL', r.status === 201 && (await phoneOf(r.body.accountId)) === null, r);
  r = await signup({ phone: '' });
  if (r.status === 201) createdAccountIds.push(r.body.accountId);
  check('signup with an empty phone: NULL, not an empty string', r.status === 201 && (await phoneOf(r.body.accountId)) === null, r);

  for (const bad of ['juan', 'juan@', '@gmail.com', 'juan@gmail', 'juan@@gmail.com', 'juan@gmial.com', 'juan@gmail.con', 'juan @gmail.com']) {
    r = await signup({ email: bad });
    check(`signup refuses the email ${JSON.stringify(bad)} (400 INVALID_EMAIL)`, r.status === 400 && r.body.code === 'INVALID_EMAIL', r);
  }
  r = await signup({ email: 'juan@gmial.com' });
  check('...a gmail typo says what was probably meant', /juan@gmail\.com/.test(r.body.error), r.body);
  r = await signup({ email: `${'a'.repeat(45)}@gmail.com` });
  check('signup refuses an email longer than the 50-character login name column (400, not a 500)', r.status === 400 && r.body.code === 'INVALID_EMAIL', r);
  r = await call('POST', '/auth/signup', { body: { firstName: 'A', lastName: 'B', email: emailOf('x') } });
  check('signup still answers 400 "Missing required fields" when the password is missing', r.status === 400 && r.body.error === 'Missing required fields', r);
  r = await signup({ firstName: 'x'.repeat(51) });
  check('signup refuses a name longer than the 50-character column (400, not a 500)', r.status === 400 && r.body.code === 'INVALID_NAME', r);

  const dupe = await makeAccount('dupe');
  r = await signup({ email: dupe.email });
  check('signup with an email that is already registered -> 409', r.status === 409, r);

  // =============== B. the profile ===============
  const P = await makeAccount('profile');
  const put = (body) => call('PUT', '/profile', { token: P.token, body });
  r = await put({ firstName: 'Pro', lastName: 'File', email: P.email, phone: '0917 123 4567' });
  check('profile: a valid mobile number is saved normalized', r.status === 200 && r.body.phone === '+639171234567' && (await phoneOf(P.id)) === '+639171234567', r);
  r = await call('GET', '/profile', { token: P.token });
  check('profile: GET shows the normalized number', r.body.phone === '+639171234567', r.body);
  r = await put({ phone: 'not a number' });
  check('profile: an invalid number is refused (400 INVALID_PHONE) and the saved one is untouched', r.status === 400 && r.body.code === 'INVALID_PHONE' && (await phoneOf(P.id)) === '+639171234567', r);
  r = await put({ firstName: 'Changed' });
  check('profile: leaving phone out keeps the saved number', r.status === 200 && (await phoneOf(P.id)) === '+639171234567', r);
  r = await put({ phone: '+44 7911 123456' });
  check('profile: an international number with + is accepted', r.status === 200 && (await phoneOf(P.id)) === '+447911123456', r);
  r = await put({ phone: '' });
  check('profile: an empty phone clears it (NULL)', r.status === 200 && (await phoneOf(P.id)) === null, r);
  r = await put({ email: 'nope' });
  check('profile: an invalid email is refused (400 INVALID_EMAIL)', r.status === 400 && r.body.code === 'INVALID_EMAIL', r);
  r = await put({ email: dupe.email });
  check('profile: an email used by another account is refused (409 EMAIL_TAKEN), not a database error', r.status === 409 && r.body.code === 'EMAIL_TAKEN', r);
  r = await put({ firstName: '   ' });
  check('profile: a blank first name is refused (400)', r.status === 400 && r.body.code === 'INVALID_NAME', r);
  const newContact = emailOf('profile_contact');
  r = await put({ email: newContact });
  check('profile: a valid new contact email is saved', r.status === 200 && (await q('SELECT email FROM user_profiles WHERE account_id = ?', [P.id]))[0].email === newContact, r);
  r = await signup({ email: newContact });
  check('signup with an email that is another account\'s contact email -> 409', r.status === 409, r);

  // =============== C. forgot password: the email ===============
  r = await call('POST', '/auth/forgot-password', { body: {} });
  check('forgot: no email -> 400', r.status === 400 && r.body.code === 'EMAIL_REQUIRED', r);
  r = await call('POST', '/auth/forgot-password', { body: { email: 'not-an-email' } });
  check('forgot: a malformed email -> 400 INVALID_EMAIL (typo feedback, reveals nothing)', r.status === 400 && r.body.code === 'INVALID_EMAIL', r);

  const U = await makeAccount('forgot');
  let n0 = outboxCount();
  const ghost = await call('POST', '/auth/forgot-password', { body: { email: emailOf('nobody_has_this') } });
  r = await call('POST', '/auth/forgot-password', { body: { email: U.email } });
  check('forgot: an unknown email and a real one get the SAME answer (nobody can probe who is registered)', ghost.status === 200 && r.status === 200 && ghost.text === r.text, { ghost: ghost.text, real: r.text });
  const mails = await waitMail(U.email, n0);
  check('forgot: exactly one email arrives for the real account', mails.length === 1, mails.length);
  check('forgot: nothing was sent for the unknown address', readOutbox().slice(n0).every((m) => m.to !== emailOf('nobody_has_this')));
  const mail1 = mails[0] || { subject: '', text: '', html: '' };
  const code1 = codeOf(mail1);
  if (!mails.length) { console.log('\nNo email reached the outbox. Start the server with MAIL_PROVIDER=outbox (and run migration 007 on an older database).'); }
  check('forgot: the subject carries a 6-digit code and the email says how long it lasts', /^\d{6}$/.test(code1 || '') && /minutes/.test(mail1.text) && mail1.text.includes(code1) && mail1.html.includes(code1), mail1.subject);
  check('forgot: the HTTP answer does not contain the code', !!code1 && !r.text.includes(code1));
  let rows = await resetRows(U.id);
  check('forgot: one reset row, hashed (64 hex, not the code), unused, 0 attempts', rows.length === 1 && /^[0-9a-f]{64}$/.test(rows[0].token) && !rows[0].token.includes(code1) && rows[0].used === 0 && rows[0].attempts === 0, rows[0]);
  const [{ mins }] = await q('SELECT TIMESTAMPDIFF(MINUTE, NOW(), expires_at) AS mins FROM password_resets WHERE account_id = ?', [U.id]);
  check('forgot: the code expires in the future, within an hour (15 minutes by default)', mins >= 4 && mins <= 60, mins);
  check('forgot: activity log records the request without the code', (await q("SELECT action_description d FROM activity_logs WHERE account_id = ? AND action_type = 'password_reset_requested'", [U.id])).every((x) => !x.d.includes(code1)));

  n0 = outboxCount();
  r = await call('POST', '/auth/forgot-password', { body: { email: U.email } });
  await sleep(1200);
  check('forgot: asking again at once (cooldown) answers 200 but sends nothing new and makes no new row', r.status === 200 && outboxCount() === n0 && (await resetRows(U.id)).length === 1);

  await ageCodes(U.id, 120);
  n0 = outboxCount();
  r = await call('POST', '/auth/forgot-password', { body: { email: U.email } });
  const mails2 = await waitMail(U.email, n0);
  const code2 = mails2[0] && codeOf(mails2[0]);
  check('forgot: after the cooldown a NEW code is emailed and the old one is retired', mails2.length === 1 && code2 !== code1 && (await resetRows(U.id)).filter((x) => x.used === 0).length === 1, { code1, code2 });
  r = await call('POST', '/auth/reset-password', { body: { email: U.email, code: code1, newPassword: 'BrandNew123!' } });
  check('reset: the OLD code no longer works (400 RESET_CODE_INVALID)', r.status === 400 && r.body.code === 'RESET_CODE_INVALID', r);

  // contact email vs login email
  const C = await makeAccount('contact');
  const contactEmail = emailOf('contact_real_inbox');
  await call('PUT', '/profile', { token: C.token, body: { email: contactEmail } });
  n0 = outboxCount();
  await call('POST', '/auth/forgot-password', { body: { email: C.email } });
  let m = await waitMail(contactEmail, n0);
  check('forgot: typing the LOGIN email sends the code to the address on the PROFILE', m.length === 1, m.length);
  await ageCodes(C.id, 120); n0 = outboxCount();
  await call('POST', '/auth/forgot-password', { body: { email: contactEmail } });
  m = await waitMail(contactEmail, n0);
  check('forgot: typing the profile (contact) email works too', m.length === 1, m.length);
  check('forgot: nothing went to the login email while a different contact email is on file', readOutbox().every((x) => x.to !== C.email));

  // hourly cap: 5 codes in an hour, then silence
  const H = await makeAccount('hourly');
  let sentCount = 0;
  for (let i = 0; i < 7; i++) {
    n0 = outboxCount();
    await call('POST', '/auth/forgot-password', { body: { email: H.email } });
    const got = await waitMail(H.email, n0, { timeout: i < 5 ? 3000 : 1200 });
    sentCount += got.length;
    await ageCodes(H.id, 120);
  }
  check('forgot: an account is sent at most 5 codes an hour (7 requests -> 5 emails)', sentCount === 5 && (await resetRows(H.id)).length === 5, { sentCount });

  // =============== D. reset password ===============
  const R = await makeAccount('reset');
  n0 = outboxCount();
  await call('POST', '/auth/forgot-password', { body: { email: R.email } });
  const rm = (await waitMail(R.email, n0))[0];
  const good = rm && codeOf(rm);
  const reset = (over) => call('POST', '/auth/reset-password', { body: { email: R.email, code: good, newPassword: 'BrandNew123!', ...over } });
  const wrongCode = good === '000000' ? '111111' : '000000';

  r = await reset({ code: '12345' });
  check('reset: a code that is not 6 digits -> 400 INVALID_CODE_FORMAT', r.status === 400 && r.body.code === 'INVALID_CODE_FORMAT', r);
  r = await reset({ code: undefined });
  check('reset: no code -> 400 INVALID_CODE_FORMAT', r.status === 400 && r.body.code === 'INVALID_CODE_FORMAT', r);
  r = await reset({ newPassword: 'short' });
  check('reset: a password under 8 characters -> 400 PASSWORD_TOO_SHORT', r.status === 400 && r.body.code === 'PASSWORD_TOO_SHORT', r);
  r = await reset({ newPassword: undefined });
  check('reset: no password -> 400 PASSWORD_REQUIRED', r.status === 400 && r.body.code === 'PASSWORD_REQUIRED', r);
  rows = await resetRows(R.id);
  check('reset: those validation errors did not use up the code (0 attempts)', rows[rows.length - 1].attempts === 0 && rows[rows.length - 1].used === 0, rows[rows.length - 1]);

  const wrong = await reset({ code: wrongCode });
  const ghostReset = await call('POST', '/auth/reset-password', { body: { email: emailOf('nobody_has_this'), code: wrongCode, newPassword: 'BrandNew123!' } });
  check('reset: a wrong code -> 400 RESET_CODE_INVALID', wrong.status === 400 && wrong.body.code === 'RESET_CODE_INVALID', wrong);
  check('reset: an unknown email gets exactly the same answer as a wrong code', ghostReset.status === wrong.status && ghostReset.text === wrong.text, { a: ghostReset.text, b: wrong.text });
  r = await reset({ email: emailOf('nobody_has_this') });
  check('reset: the right code with the wrong email does not work', r.status === 400 && r.body.code === 'RESET_CODE_INVALID', r);
  rows = await resetRows(R.id);
  check('reset: the wrong guess was counted (attempts = 1)', rows[rows.length - 1].attempts === 1, rows[rows.length - 1]);

  // 10 guesses at the same moment may use at most 5 attempts in total
  const burst = await Promise.all(Array.from({ length: 10 }, () => reset({ code: wrongCode })));
  rows = await resetRows(R.id);
  check('reset: ten simultaneous wrong guesses use up at most 5 attempts in total', rows[rows.length - 1].attempts === 5 && burst.every((x) => x.status === 400), { attempts: rows[rows.length - 1].attempts });
  r = await reset({});
  check('reset: after 5 wrong guesses even the RIGHT code is refused (the code is locked)', r.status === 400 && r.body.code === 'RESET_CODE_INVALID', r);
  check('reset: the password was not changed by any of that', (await login(R.email, R.password)).status === 200);

  // a fresh code works, exactly once
  await ageCodes(R.id, 120); n0 = outboxCount();
  await call('POST', '/auth/forgot-password', { body: { email: R.email } });
  const fresh = codeOf((await waitMail(R.email, n0))[0]);
  const both = await Promise.all([reset({ code: fresh }), reset({ code: fresh })]);
  check('reset: the same correct code used twice at the same moment succeeds exactly once', both.filter((x) => x.status === 200).length === 1 && both.filter((x) => x.status === 400).length === 1, both.map((x) => x.status));
  check('reset: the success message', both.some((x) => x.body && /Password updated/.test(x.body.message)), both.map((x) => x.text));
  check('reset: the NEW password signs in', (await login(R.email, 'BrandNew123!')).status === 200);
  check('reset: the OLD password no longer signs in', (await login(R.email, R.password)).status === 401);
  r = await reset({ code: fresh, newPassword: 'AnotherOne123!' });
  check('reset: a used code cannot be used again', r.status === 400 && r.body.code === 'RESET_CODE_INVALID' && (await login(R.email, 'AnotherOne123!')).status === 401, r);
  check('reset: no other code of this account is left usable', (await resetRows(R.id)).every((x) => x.used === 1));
  const note = (await waitMail(R.email, n0, { expect: 2 })).filter((x) => /password was changed/i.test(x.subject));
  check('reset: a "your password was changed" email is sent, without any code in it', note.length === 1 && !/\d{6}/.test(note[0].text), note.map((x) => x.subject));
  check('reset: activity log records the change', (await q("SELECT COUNT(*) n FROM activity_logs WHERE account_id = ? AND action_type = 'password_reset_completed'", [R.id]))[0].n === 1);

  // an expired code
  await ageCodes(R.id, 120); n0 = outboxCount();
  await call('POST', '/auth/forgot-password', { body: { email: R.email } });
  const expiring = codeOf((await waitMail(R.email, n0))[0]);
  await q('UPDATE password_resets SET expires_at = NOW() - INTERVAL 1 MINUTE WHERE account_id = ? AND used = 0', [R.id]);
  r = await reset({ code: expiring, newPassword: 'TooLate12345!' });
  check('reset: an expired code is refused', r.status === 400 && r.body.code === 'RESET_CODE_INVALID' && (await login(R.email, 'TooLate12345!')).status === 401, r);

  // a pending account can set a password, but is still pending
  const PEND = await makeAccount('pending', { approve: false });
  n0 = outboxCount();
  await call('POST', '/auth/forgot-password', { body: { email: PEND.email } });
  const pc = codeOf((await waitMail(PEND.email, n0))[0]);
  r = await call('POST', '/auth/reset-password', { body: { email: PEND.email, code: pc, newPassword: 'PendingNew123!' } });
  const pl = await login(PEND.email, 'PendingNew123!');
  check('reset: a pending account can choose a new password but still cannot sign in until approved', r.status === 200 && pl.status === 403 && pl.body.code === 'ACCOUNT_PENDING', { r: r.status, login: pl.status });

  // =============== E. nothing secret ever left the API ===============
  const secrets = readOutbox().map(codeOf).filter(Boolean);
  const leaked = allResponses.filter((t) => secrets.some((c) => t.includes(`"${c}"`) || t.includes(`:${c}`)) || /"token"\s*:\s*"[0-9a-f]{64}"/.test(t));
  check('across every response of this test, no reset code or stored hash was ever returned', leaked.length === 0, leaked.slice(0, 2));
  check('no password hash or reset hash in any response', allResponses.every((t) => !/\$2[aby]\$/.test(t)));

  for (const id of createdAccountIds) await q('DELETE FROM accounts WHERE account_id = ?', [id]);
  console.log(`\n${pass} passed, ${fail} failed`);
  await pool.end();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  try { for (const id of createdAccountIds) await q('DELETE FROM accounts WHERE account_id = ?', [id]); await pool.end(); } catch {}
  process.exit(1);
});
