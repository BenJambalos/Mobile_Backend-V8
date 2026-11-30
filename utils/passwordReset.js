// The pieces of "Forgot password": making and checking the 6-digit code, and the two emails.
//
// How it works
//   1. The person types their email in the app. POST /api/auth/forgot-password makes a random
//      6-digit code and emails it to the address on their profile.
//   2. They type the code and a new password. POST /api/auth/reset-password checks the code and
//      changes the password.
//
// The code is never stored as it is: the database holds an HMAC of (account id + code) made with
// the server's JWT_SECRET, so a copy of the table alone does not reveal usable codes. A code
// works once, for PASSWORD_RESET_CODE_MINUTES (default 15, between 5 and 60) and for at most
// MAX_ATTEMPTS wrong guesses; only the newest code of an account works.
const crypto = require('crypto');
const { sendMail } = require('./mailer');

const MAX_ATTEMPTS = 5;        // wrong guesses before a code is dead
const COOLDOWN_SECONDS = 60;   // minimum time between two codes for the same account
const MAX_CODES_PER_HOUR = 5;  // codes one account can be sent in an hour
const CODE_LENGTH = 6;

function codeMinutes() {
  const n = Number(process.env.PASSWORD_RESET_CODE_MINUTES);
  return Number.isFinite(n) && n >= 5 ? Math.min(60, Math.floor(n)) : 15;
}

function generateCode() {
  return String(crypto.randomInt(0, 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, '0');
}

function hashCode(accountId, code) {
  const secret = process.env.JWT_SECRET || '';
  return crypto.createHmac('sha256', secret).update(`${accountId}:${code}`).digest('hex');
}

function sameHash(a, b) {
  const x = Buffer.from(String(a), 'utf8'), y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// "123456", " 123 456 " -> "123456"; anything that is not exactly 6 digits -> null
function cleanCode(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = String(raw).replace(/\s+/g, '');
  return /^\d{6}$/.test(text) ? text : null;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function shell(title, bodyHtml) {
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f6f8f7;font-family:Arial,Helvetica,sans-serif;color:#1b1f1e">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f8f7;padding:24px 0"><tr><td align="center">
<table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="background:#148a6b;padding:18px 24px;color:#ffffff;font-size:20px;font-weight:bold">HyQual</td></tr>
<tr><td style="padding:24px"><div style="font-size:17px;font-weight:bold;margin-bottom:12px">${escapeHtml(title)}</div>${bodyHtml}</td></tr>
<tr><td style="padding:14px 24px;background:#f4f6f5;color:#8a9490;font-size:11px">This is an automated message from HyQual. Please do not reply to it.</td></tr>
</table></td></tr></table></body></html>`;
}

function buildResetEmail({ firstName, code, minutes }) {
  const name = firstName ? ` ${firstName}` : '';
  const subject = `Your HyQual password reset code: ${code}`;
  const text =
`Hello${name},

Use this code in the HyQual app to choose a new password:

    ${code}

The code works once and expires in ${minutes} minutes.

If you did not ask to reset your password, you can ignore this email. Your password has not been changed, and nobody can change it without this code. Never share the code with anyone.

HyQual`;
  const html = shell('Reset your password',
`<p style="margin:0 0 14px;font-size:14px;line-height:1.5">Hello${escapeHtml(name)},<br>use this code in the HyQual app to choose a new password:</p>
<div style="text-align:center;margin:18px 0"><span style="display:inline-block;background:#f4f6f5;border:1px solid #e1e5e3;border-radius:10px;padding:14px 22px;font-size:32px;letter-spacing:8px;font-weight:bold;color:#0f6b52">${code}</span></div>
<p style="margin:0 0 10px;font-size:13px;line-height:1.5">The code works once and expires in <b>${minutes} minutes</b>.</p>
<p style="margin:0;font-size:12px;line-height:1.5;color:#8a9490">If you did not ask to reset your password, ignore this email: your password has not been changed. Never share this code with anyone.</p>`);
  return { subject, text, html };
}

function buildPasswordChangedEmail({ firstName }) {
  const name = firstName ? ` ${firstName}` : '';
  const subject = 'Your HyQual password was changed';
  const text =
`Hello${name},

The password of your HyQual account was just changed.

If this was you, there is nothing more to do. If it was not you, ask for a new password reset code in the app right away and contact your HyQual administrator.

HyQual`;
  const html = shell('Your password was changed',
`<p style="margin:0 0 12px;font-size:14px;line-height:1.5">Hello${escapeHtml(name)},<br>the password of your HyQual account was just changed.</p>
<p style="margin:0;font-size:13px;line-height:1.5">If this was you, there is nothing more to do. If it was <b>not</b> you, request a new reset code in the app right away and contact your HyQual administrator.</p>`);
  return { subject, text, html };
}

// Sends one of the emails WITHOUT making the request wait for it (and so without making an
// unknown address answer faster than a known one). Failures are written to the log with a hint,
// never with the code, except in development when no provider is set up yet.
function sendInBackground(to, email, { devCode } = {}) {
  sendMail({ to, ...email })
    .then((r) => console.log(`[mail] "${email.subject.replace(/\d{6}/, '******')}" sent via ${r.provider}`))
    .catch((err) => {
      console.error(`[mail] NOT sent (${err.code || 'ERROR'}): ${err.hint || err.message}`);
      if (devCode && err.code === 'MAIL_NOT_CONFIGURED' && process.env.NODE_ENV !== 'production') {
        console.log(`[DEV ONLY] No email provider yet. Reset code for ${to}: ${devCode}`);
      }
    });
}

module.exports = {
  MAX_ATTEMPTS, COOLDOWN_SECONDS, MAX_CODES_PER_HOUR, CODE_LENGTH,
  codeMinutes, generateCode, hashCode, sameHash, cleanCode,
  buildResetEmail, buildPasswordChangedEmail, sendInBackground,
};
