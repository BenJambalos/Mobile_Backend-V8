// Sends the emails HyQual needs (password-reset code, "your password was changed"). One
// function, sendMail(), and a choice of how the message leaves the server:
//
//   brevo   HTTPS call to Brevo's email API (free plan: 300 emails a day, no domain needed:
//           you only verify ONE sender address, for example your Gmail, by clicking a link).
//           Works on EVERY Railway plan, because it only uses port 443.
//   smtp    Any SMTP server through nodemailer. For Gmail: smtp.gmail.com + an App Password.
//           Works on your own computer. On Railway it works only on the Pro plan: Free, Trial
//           and Hobby plans block outbound SMTP (ports 25, 465, 587), the connection just times out.
//   outbox  Development/testing only: appends each email to a file instead of sending it
//           (tmp/mail_outbox.jsonl). Refused when NODE_ENV=production.
//   none    Nothing configured: sendMail() fails with MAIL_NOT_CONFIGURED.
//
// MAIL_PROVIDER picks one; when it is not set, BREVO_API_KEY means brevo and SMTP_HOST means smtp.
// Settings are read when an email is sent, never cached, so changing .env and restarting is enough.
// Nothing here ever puts an API key or password in an error message or a log line.
const fs = require('fs');
const path = require('path');

class MailError extends Error {
  // code: MAIL_NOT_CONFIGURED | MAIL_NOT_INSTALLED | MAIL_AUTH | MAIL_NETWORK | MAIL_TIMEOUT |
  //       MAIL_REJECTED | MAIL_FAILED.  hint: what to do about it, safe to show in a log.
  constructor(code, message, hint) {
    super(message);
    this.name = 'MailError';
    this.code = code;
    this.hint = hint || message;
  }
}

const PROVIDERS = ['brevo', 'smtp', 'outbox', 'none'];
const timeoutMs = () => Math.max(200, Number(process.env.MAIL_TIMEOUT_MS) || 15000);

// "HyQual <me@gmail.com>"  ->  { name: 'HyQual', email: 'me@gmail.com' };  "me@gmail.com" -> name 'HyQual'
function parseFrom(value) {
  const text = String(value || '').trim();
  const m = /^(?:"?([^"<]*?)"?\s*)?<([^>]+)>$/.exec(text);
  if (m) return { name: (m[1] || '').trim() || 'HyQual', email: m[2].trim() };
  return { name: 'HyQual', email: text };
}

function getConfig() {
  const requested = String(process.env.MAIL_PROVIDER || '').trim().toLowerCase();
  let provider = requested;
  if (!provider) provider = process.env.BREVO_API_KEY ? 'brevo' : process.env.SMTP_HOST ? 'smtp' : 'none';
  if (!PROVIDERS.includes(provider)) {
    throw new MailError('MAIL_NOT_CONFIGURED', `Unknown MAIL_PROVIDER "${requested}"`, `MAIL_PROVIDER must be one of: ${PROVIDERS.join(', ')}.`);
  }
  const from = parseFrom(process.env.MAIL_FROM || (provider === 'smtp' ? process.env.SMTP_USER : '') || '');
  return { provider, from };
}

// One line for the server log at start-up (and scripts/test_email.js): what will happen.
function describeMailSetup() {
  try {
    const { provider, from } = getConfig();
    if (provider === 'none') return 'Email: NOT configured. "Forgot password" cannot send codes (see README: Password reset email).';
    if (provider === 'outbox') return process.env.NODE_ENV === 'production'
      ? 'Email: MAIL_PROVIDER=outbox is not allowed in production. No emails will be sent.'
      : 'Email: outbox mode (development): emails are written to a file, not sent.';
    if (!from.email) return `Email: ${provider} selected but MAIL_FROM is empty. Set MAIL_FROM to your sender address.`;
    return `Email: ${provider}, sending as ${from.email}`;
  } catch (err) {
    return `Email: ${err.hint || err.message}`;
  }
}

function outboxFile() {
  return process.env.MAIL_OUTBOX_FILE || path.join(__dirname, '..', 'tmp', 'mail_outbox.jsonl');
}

async function sendOutbox(message) {
  if (process.env.NODE_ENV === 'production') {
    throw new MailError('MAIL_NOT_CONFIGURED', 'outbox mode is for development only', 'MAIL_PROVIDER=outbox is not allowed in production.');
  }
  const file = outboxFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...message }) + '\n');
  return { provider: 'outbox' };
}

async function sendBrevo(message, from) {
  const key = process.env.BREVO_API_KEY;
  if (!key) throw new MailError('MAIL_NOT_CONFIGURED', 'BREVO_API_KEY is empty', 'Set BREVO_API_KEY (Brevo > SMTP & API > API keys).');
  if (!from.email) throw new MailError('MAIL_NOT_CONFIGURED', 'MAIL_FROM is empty', 'Set MAIL_FROM to the sender address you verified in Brevo.');
  const url = process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email';
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'api-key': key, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: from.name, email: from.email },
        to: [{ email: message.to }],
        subject: message.subject,
        htmlContent: message.html,
        textContent: message.text,
      }),
      signal: AbortSignal.timeout(timeoutMs()),
    });
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new MailError('MAIL_TIMEOUT', 'Brevo did not answer in time', 'Brevo did not answer in time. Check the internet connection of the server.');
    }
    throw new MailError('MAIL_NETWORK', 'Could not reach Brevo', 'Could not reach api.brevo.com. Check the internet connection of the server.');
  }
  if (res.status >= 200 && res.status < 300) return { provider: 'brevo' };

  let detail = '';
  try { const j = await res.json(); detail = String(j.message || j.code || '').slice(0, 200); } catch { /* not JSON */ }
  if (res.status === 401 || res.status === 403) {
    throw new MailError('MAIL_AUTH', `Brevo refused the API key (${res.status})`, 'Brevo refused the API key. Create a new one in Brevo > SMTP & API > API keys and set BREVO_API_KEY.');
  }
  if (res.status === 400 && /sender/i.test(detail)) {
    throw new MailError('MAIL_REJECTED', `Brevo rejected the sender: ${detail}`, 'MAIL_FROM must be a sender you have VERIFIED in Brevo (Senders, domains & dedicated IPs > Senders).');
  }
  if (res.status === 429) throw new MailError('MAIL_REJECTED', 'Brevo daily limit reached', 'Brevo says the sending limit was reached. The free plan allows 300 emails a day.');
  throw new MailError('MAIL_FAILED', `Brevo answered ${res.status}${detail ? `: ${detail}` : ''}`, `Brevo answered ${res.status}${detail ? `: ${detail}` : ''}`);
}

let smtpCache = { key: null, transport: null };
function smtpTransport() {
  let nodemailer;
  try { nodemailer = require('nodemailer'); } catch {
    throw new MailError('MAIL_NOT_INSTALLED', 'nodemailer is not installed', 'Run "npm install" inside hyqual_backend (nodemailer is missing).');
  }
  const host = process.env.SMTP_HOST;
  if (!host) throw new MailError('MAIL_NOT_CONFIGURED', 'SMTP_HOST is empty', 'Set SMTP_HOST (for Gmail: smtp.gmail.com).');
  const port = Number(process.env.SMTP_PORT) || 465;
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465;
  const user = process.env.SMTP_USER || '';
  // Google shows an App Password as four groups of four letters with spaces; the spaces are not part of it.
  const pass = /gmail\.com$/i.test(host) ? String(process.env.SMTP_PASS || '').replace(/\s+/g, '') : String(process.env.SMTP_PASS || '');
  const key = JSON.stringify([host, port, secure, user, pass]);
  if (smtpCache.key !== key) {
    const t = timeoutMs();
    smtpCache = {
      key,
      transport: nodemailer.createTransport({
        host, port, secure,
        auth: user ? { user, pass } : undefined,
        connectionTimeout: t, greetingTimeout: t, socketTimeout: t,
      }),
    };
  }
  return smtpCache.transport;
}

async function sendSmtp(message, from) {
  if (!from.email) throw new MailError('MAIL_NOT_CONFIGURED', 'MAIL_FROM / SMTP_USER is empty', 'Set SMTP_USER (and MAIL_FROM) to the sending address.');
  const transport = smtpTransport();
  try {
    await transport.sendMail({
      from: { name: from.name, address: from.email },
      to: message.to, subject: message.subject, text: message.text, html: message.html,
    });
    return { provider: 'smtp' };
  } catch (err) {
    const code = err && err.code;
    if (code === 'EAUTH') {
      throw new MailError('MAIL_AUTH', 'The SMTP server refused the login',
        'The SMTP server refused the login. For Gmail use a 16-character App Password (Google Account > Security > 2-Step Verification > App passwords), not your normal password.');
    }
    if (code === 'ETIMEDOUT' || code === 'ESOCKET' && /timeout/i.test(String(err.message))) {
      throw new MailError('MAIL_TIMEOUT', 'The SMTP connection timed out',
        'The SMTP connection timed out. Railway Free/Trial/Hobby plans block SMTP: use Brevo (BREVO_API_KEY) there, or the Pro plan.');
    }
    if (code === 'ECONNECTION' || code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ESOCKET' || code === 'EDNS') {
      throw new MailError('MAIL_NETWORK', 'Could not reach the SMTP server',
        'Could not reach the SMTP server. Check SMTP_HOST / SMTP_PORT. Railway Free/Trial/Hobby plans block SMTP: use Brevo (BREVO_API_KEY) there, or the Pro plan.');
    }
    if (code === 'EENVELOPE' || code === 'EMESSAGE') {
      throw new MailError('MAIL_REJECTED', 'The SMTP server rejected the message', 'The SMTP server rejected the sender or the recipient address.');
    }
    throw new MailError('MAIL_FAILED', `SMTP error ${code || ''}`.trim(), `SMTP error ${code || 'unknown'}.`);
  }
}

// message: { to, subject, text, html }. Resolves { provider } when the provider accepted the
// message (that is not the same as "it reached the inbox"). Rejects with a MailError.
async function sendMail(message) {
  const { provider, from } = getConfig();
  if (provider === 'outbox') return sendOutbox({ from: from.email, ...message });
  if (provider === 'brevo') return sendBrevo(message, from);
  if (provider === 'smtp') return sendSmtp(message, from);
  throw new MailError('MAIL_NOT_CONFIGURED', 'No email provider is configured',
    'No email provider is configured. Set BREVO_API_KEY + MAIL_FROM (works on every Railway plan) or SMTP_* (Gmail App Password).');
}

module.exports = { sendMail, describeMailSetup, getConfig, parseFrom, outboxFile, MailError };
