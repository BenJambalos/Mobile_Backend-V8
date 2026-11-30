// Unit test (no HyQual server, no database) for utils/mailer.js. The Brevo path talks to a small
// local HTTP server that plays Brevo's API; the SMTP path (nodemailer) talks to a fake SMTP server
// written with net. So what is checked is the real request / conversation, not a stub of sendMail().
//   node tests/mailer_unit.js
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sendMail, getConfig, parseFrom, describeMailSetup, MailError } = require('../utils/mailer');
const { buildResetEmail, buildPasswordChangedEmail, cleanCode, generateCode, hashCode, sameHash, codeMinutes } = require('../utils/passwordReset');

let pass = 0, fail = 0;
const check = (name, cond, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra !== undefined ? JSON.stringify(extra) : ''); } };
const ENV_KEYS = ['MAIL_PROVIDER', 'MAIL_FROM', 'BREVO_API_KEY', 'BREVO_API_URL', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'MAIL_OUTBOX_FILE', 'MAIL_TIMEOUT_MS', 'NODE_ENV', 'PASSWORD_RESET_CODE_MINUTES', 'JWT_SECRET'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
function env(vars) { for (const k of ENV_KEYS) delete process.env[k]; Object.assign(process.env, vars); }
const fails = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

function startBrevo(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body }); handler(req, res, body, seen.length); });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/v3/smtp/email` })));
}

function startFakeSmtp({ user, pass: password }) {
  const received = [];
  const server = net.createServer((sock) => {
    sock.write('220 fake.smtp ESMTP\r\n');
    let buf = '', inData = false, msg = '', stage = null;
    const s = { user: null, pass: null, authed: false, from: null, rcpt: [] };
    const finishAuth = () => { if (s.user === user && s.pass === password) { s.authed = true; sock.write('235 2.7.0 OK\r\n'); } else sock.write('535 5.7.8 Bad credentials\r\n'); };
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') { inData = false; received.push({ ...s, data: msg }); msg = ''; sock.write('250 OK queued\r\n'); }
          else msg += (line.startsWith('..') ? line.slice(1) : line) + '\n';
          continue;
        }
        if (stage === 'user') { s.user = Buffer.from(line, 'base64').toString(); stage = 'pass'; sock.write('334 UGFzc3dvcmQ6\r\n'); continue; }
        if (stage === 'pass') { s.pass = Buffer.from(line, 'base64').toString(); stage = null; finishAuth(); continue; }
        const up = line.toUpperCase();
        if (up.startsWith('EHLO') || up.startsWith('HELO')) sock.write('250-fake.smtp\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n');
        else if (up.startsWith('AUTH PLAIN')) { const p = Buffer.from(line.split(' ')[2] || '', 'base64').toString().split('\0'); s.user = p[1]; s.pass = p[2]; finishAuth(); }
        else if (up.startsWith('AUTH LOGIN')) { stage = 'user'; sock.write('334 VXNlcm5hbWU6\r\n'); }
        else if (up.startsWith('MAIL FROM')) { s.from = line.slice(10); sock.write('250 OK\r\n'); }
        else if (up.startsWith('RCPT TO')) { s.rcpt.push(line.slice(8)); sock.write('250 OK\r\n'); }
        else if (up === 'DATA') { inData = true; sock.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
        else if (up === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 OK\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, received, port: server.address().port })));
}

const MSG = { to: 'farmer@gmail.com', subject: 'Your HyQual password reset code: 482913', text: 'Use code 482913', html: '<b>482913</b>' };

(async () => {
  // ---------- configuration ----------
  check('parseFrom: "Name <a@b.c>"', JSON.stringify(parseFrom('HyQual <me@gmail.com>')) === '{"name":"HyQual","email":"me@gmail.com"}');
  check('parseFrom: quoted name', parseFrom('"HyQual Farm" <me@gmail.com>').name === 'HyQual Farm');
  check('parseFrom: bare address gets the default name', JSON.stringify(parseFrom('me@gmail.com')) === '{"name":"HyQual","email":"me@gmail.com"}');
  env({}); check('nothing configured -> provider none', getConfig().provider === 'none' && /NOT configured/.test(describeMailSetup()));
  env({ BREVO_API_KEY: 'k' }); check('BREVO_API_KEY alone -> brevo', getConfig().provider === 'brevo');
  env({ SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'me@gmail.com' }); check('SMTP_HOST -> smtp, MAIL_FROM defaults to SMTP_USER', getConfig().provider === 'smtp' && getConfig().from.email === 'me@gmail.com');
  env({ BREVO_API_KEY: 'k', SMTP_HOST: 'h', MAIL_PROVIDER: 'smtp' }); check('MAIL_PROVIDER wins over guessing', getConfig().provider === 'smtp');
  env({ MAIL_PROVIDER: 'carrier-pigeon' }); const bad = await fails(() => sendMail(MSG));
  check('unknown MAIL_PROVIDER is an error that names the choices', bad instanceof MailError && /brevo, smtp, outbox, none/.test(bad.hint), bad && bad.hint);
  env({}); const none = await fails(() => sendMail(MSG));
  check('no provider -> MAIL_NOT_CONFIGURED with a hint about Brevo / SMTP', none instanceof MailError && none.code === 'MAIL_NOT_CONFIGURED' && /BREVO_API_KEY/.test(none.hint), none && none.hint);

  // ---------- outbox ----------
  const outbox = path.join(os.tmpdir(), `hyqual_outbox_${Date.now()}.jsonl`);
  env({ MAIL_PROVIDER: 'outbox', MAIL_OUTBOX_FILE: outbox, MAIL_FROM: 'HyQual <hq@gmail.com>' });
  let r = await sendMail(MSG);
  const line = JSON.parse(fs.readFileSync(outbox, 'utf8').trim());
  check('outbox: message is written to the file, nothing is sent', r.provider === 'outbox' && line.to === MSG.to && line.subject === MSG.subject && line.text === MSG.text && line.from === 'hq@gmail.com', line);
  env({ MAIL_PROVIDER: 'outbox', MAIL_OUTBOX_FILE: outbox, NODE_ENV: 'production' });
  const prod = await fails(() => sendMail(MSG));
  check('outbox is refused in production', prod instanceof MailError && prod.code === 'MAIL_NOT_CONFIGURED', prod && prod.message);
  fs.rmSync(outbox, { force: true });

  // ---------- Brevo (HTTPS API) ----------
  let brevo = await startBrevo((req, res) => { res.writeHead(201, { 'content-type': 'application/json' }); res.end('{"messageId":"<1@brevo>"}'); });
  env({ BREVO_API_KEY: 'xkeysib-SECRET-KEY-123', BREVO_API_URL: brevo.url, MAIL_FROM: 'HyQual <verified@gmail.com>' });
  r = await sendMail(MSG);
  const req1 = brevo.seen[0], sent = JSON.parse(req1.body);
  check('brevo: POSTs to the API and is accepted', r.provider === 'brevo' && req1.method === 'POST' && req1.url === '/v3/smtp/email', req1);
  check('brevo: api-key header carries the key, JSON content type', req1.headers['api-key'] === 'xkeysib-SECRET-KEY-123' && /application\/json/.test(req1.headers['content-type']));
  check('brevo: payload has sender, recipient, subject, html and text', sent.sender.email === 'verified@gmail.com' && sent.sender.name === 'HyQual' && sent.to[0].email === 'farmer@gmail.com' && sent.subject === MSG.subject && sent.htmlContent === MSG.html && sent.textContent === MSG.text, sent);
  check('brevo: the key is not in the body', !req1.body.includes('SECRET-KEY'));
  brevo.server.close();

  const brevoFail = async (status, body) => {
    const b = await startBrevo((req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); });
    env({ BREVO_API_KEY: 'xkeysib-SECRET-KEY-123', BREVO_API_URL: b.url, MAIL_FROM: 'v@gmail.com' });
    const e = await fails(() => sendMail(MSG)); b.server.close(); return e;
  };
  let e = await brevoFail(401, { code: 'unauthorized', message: 'Key not found' });
  check('brevo 401 -> MAIL_AUTH, hint says how to make a key, key never shown', e && e.code === 'MAIL_AUTH' && /API keys/.test(e.hint) && !/SECRET-KEY/.test(e.message + e.hint), e && e.hint);
  e = await brevoFail(400, { code: 'invalid_parameter', message: 'sender is not valid' });
  check('brevo 400 sender -> MAIL_REJECTED, hint says verify the sender', e && e.code === 'MAIL_REJECTED' && /VERIFIED/.test(e.hint), e && e.hint);
  e = await brevoFail(429, { message: 'too many' });
  check('brevo 429 -> MAIL_REJECTED mentioning the daily limit', e && e.code === 'MAIL_REJECTED' && /300/.test(e.hint), e && e.hint);
  e = await brevoFail(500, 'oops');
  check('brevo 500 -> MAIL_FAILED', e && e.code === 'MAIL_FAILED', e && e.code);
  const hang = await startBrevo(() => { /* never answers */ });
  env({ BREVO_API_KEY: 'k', BREVO_API_URL: hang.url, MAIL_FROM: 'v@gmail.com', MAIL_TIMEOUT_MS: '400' });
  const t0 = Date.now(); e = await fails(() => sendMail(MSG));
  check('brevo that never answers -> MAIL_TIMEOUT after the timeout, not forever', e && e.code === 'MAIL_TIMEOUT' && Date.now() - t0 < 3000, e && e.code);
  hang.server.closeAllConnections && hang.server.closeAllConnections(); hang.server.close();
  env({ BREVO_API_KEY: 'k', BREVO_API_URL: 'http://127.0.0.1:1/x', MAIL_FROM: 'v@gmail.com' });
  e = await fails(() => sendMail(MSG));
  check('brevo unreachable -> MAIL_NETWORK', e && e.code === 'MAIL_NETWORK', e && e.code);
  env({ BREVO_API_KEY: 'k' });
  e = await fails(() => sendMail(MSG));
  check('brevo without MAIL_FROM -> MAIL_NOT_CONFIGURED naming MAIL_FROM', e && e.code === 'MAIL_NOT_CONFIGURED' && /MAIL_FROM/.test(e.hint), e && e.hint);

  // ---------- SMTP (nodemailer) against a fake SMTP server ----------
  const smtp = await startFakeSmtp({ user: 'me@gmail.com', pass: 'abcdefghijklmnop' });
  env({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false', SMTP_USER: 'me@gmail.com', SMTP_PASS: 'abcdefghijklmnop', MAIL_FROM: 'HyQual <me@gmail.com>' });
  r = await sendMail(MSG);
  const got = smtp.received[0];
  check('smtp: logs in and the server accepts the message', r.provider === 'smtp' && got && got.authed === true, got);
  check('smtp: envelope has the right sender and recipient', /me@gmail\.com/.test(got.from) && got.rcpt.length === 1 && /farmer@gmail\.com/.test(got.rcpt[0]), got);
  check('smtp: the message carries the subject (with the code), both text and html parts', /Subject: Your HyQual password reset code: 482913/.test(got.data) && /text\/plain/.test(got.data) && /text\/html/.test(got.data), got.data.slice(0, 400));
  check('smtp: From header shows the display name', /From: "?HyQual"? <me@gmail\.com>/.test(got.data), got.data.slice(0, 300));
  const wrong = await startFakeSmtp({ user: 'me@gmail.com', pass: 'rightpassword1234' });
  env({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(wrong.port), SMTP_SECURE: 'false', SMTP_USER: 'me@gmail.com', SMTP_PASS: 'wrongpassword1234', MAIL_FROM: 'me@gmail.com' });
  e = await fails(() => sendMail(MSG));
  check('smtp wrong password -> MAIL_AUTH with the App Password hint, password never shown', e && e.code === 'MAIL_AUTH' && /App Password/.test(e.hint) && !/wrongpassword/.test(e.message + e.hint), e && e.hint);
  env({ SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_SECURE: 'false', SMTP_USER: 'me@gmail.com', SMTP_PASS: 'x', MAIL_FROM: 'me@gmail.com' });
  e = await fails(() => sendMail(MSG));
  check('smtp unreachable -> MAIL_NETWORK mentioning that Railway Hobby blocks SMTP', e && e.code === 'MAIL_NETWORK' && /Railway/.test(e.hint) && /Brevo/.test(e.hint), e && e.hint);
  smtp.server.close(); wrong.server.close();

  // ---------- reset code helpers + the emails ----------
  env({ JWT_SECRET: 'unit-test-secret' });
  const codes = new Set(Array.from({ length: 300 }, generateCode));
  check('generated codes are always 6 digits (leading zeros kept)', [...codes].every((c) => /^\d{6}$/.test(c)) && codes.size > 250);
  check('cleanCode: accepts 6 digits, with spaces or as a number; refuses everything else',
    cleanCode('482913') === '482913' && cleanCode(' 482 913 ') === '482913' && cleanCode(482913) === '482913' && cleanCode('48291') === null && cleanCode('4829133') === null && cleanCode('48291a') === null && cleanCode(null) === null && cleanCode({}) === null);
  check('hashCode: keyed, per account, and does not contain the code', hashCode(7, '482913') !== hashCode(8, '482913') && sameHash(hashCode(7, '482913'), hashCode(7, '482913')) && !sameHash(hashCode(7, '482913'), hashCode(7, '482914')) && !hashCode(7, '482913').includes('482913') && hashCode(7, '482913').length === 64);
  env({ JWT_SECRET: 'another-secret' });
  check('hashCode depends on the server secret', hashCode(7, '482913') !== (env({ JWT_SECRET: 'unit-test-secret' }), hashCode(7, '482913')));
  env({}); check('code lifetime defaults to 15 minutes', codeMinutes() === 15);
  env({ PASSWORD_RESET_CODE_MINUTES: '30' }); check('code lifetime can be set (30)', codeMinutes() === 30);
  env({ PASSWORD_RESET_CODE_MINUTES: '1' }); check('code lifetime below 5 falls back to 15', codeMinutes() === 15);
  env({ PASSWORD_RESET_CODE_MINUTES: '999' }); check('code lifetime is capped at 60', codeMinutes() === 60);
  const mail = buildResetEmail({ firstName: 'Juan <b>', code: '048213', minutes: 15 });
  check('reset email: code is in subject, text and html; says how long it lasts', mail.subject.includes('048213') && mail.text.includes('048213') && mail.html.includes('048213') && /15 minutes/.test(mail.text), mail.subject);
  check('reset email: the name is HTML-escaped (no injection)', !mail.html.includes('Juan <b>') && mail.html.includes('Juan &lt;b&gt;'));
  const changed = buildPasswordChangedEmail({ firstName: 'Juan' });
  check('password-changed email: no code in it, tells what to do if it was not you', !/\d{6}/.test(changed.text) && /not you/i.test(changed.text), changed.text);

  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
