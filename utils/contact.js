// Validation for the two contact details a HyQual account has: the EMAIL (also where the
// password-reset code is sent) and the MOBILE NUMBER. Pure functions, no database and no
// Express. The Flutter app repeats the same rules in lib/data/contact_validators.dart so a
// typing slip is caught before anything is sent; the backend is what really enforces them.

// ---------------------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------------------
// A practical check, not the full RFC: one @, a sensible name part, a dotted domain whose last
// part is letters. It cannot know the mailbox exists (only an email can prove that), but it
// stops the typos that would make "Forgot password" send nowhere.
const EMAIL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;

// Typed-by-mistake versions of gmail.com. A reset code sent to one of these is lost, so the
// person is asked to fix it instead of being accepted.
const GMAIL_TYPOS = new Set([
  'gmial.com', 'gmai.com', 'gmaill.com', 'gmal.com', 'gmil.com', 'gamil.com', 'gnail.com', 'gmeil.com',
  'gmail.co', 'gmail.con', 'gmail.cm', 'gmail.om', 'gmail.vom', 'gmail.ocm', 'gmail.comm', 'gmail.cmo',
  'gmail.coom', 'gmailcom', 'gmail.gmail.com',
]);

// Returns { ok: true, value } with the trimmed address, or { ok: false, code, error }.
// maxLength: the column it will be stored in (accounts.username is 50, user_profiles.email 100).
function validateEmail(raw, { maxLength = 100 } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, code: 'EMAIL_REQUIRED', error: 'Enter your email address.' };
  }
  const value = raw.trim();
  if (value.length > maxLength) {
    return { ok: false, code: 'INVALID_EMAIL', error: `The email address can be at most ${maxLength} characters.` };
  }
  if (value.length > 254 || value.split('@')[0].length > 64 || !EMAIL_RE.test(value)) {
    return { ok: false, code: 'INVALID_EMAIL', error: 'Enter a valid email address, for example name@gmail.com.' };
  }
  const domain = value.split('@')[1].toLowerCase();
  if (GMAIL_TYPOS.has(domain)) {
    return { ok: false, code: 'INVALID_EMAIL', error: `Did you mean ${value.split('@')[0]}@gmail.com? Check the spelling of your email address.` };
  }
  return { ok: true, value };
}

// ---------------------------------------------------------------------------------------
// Mobile number
// ---------------------------------------------------------------------------------------
// Philippine mobile numbers are the normal case (HyQual is used in the Philippines) and are
// accepted in every way people write them:
//     09171234567   0917 123 4567   0917-123-4567   (0917) 123 4567
//     +639171234567   +63 917 123 4567   639171234567   9171234567
// and all of them are stored the same way: +639171234567 (international format, 13 characters).
// A number from another country is accepted only with its country code ("+1 202 555 0123"),
// stored as + and the digits. Letters, other symbols, too few or too many digits are refused.
// An empty value means "no number" (the field is optional on the API) and gives null.
const PH_MESSAGE = 'Enter a valid Philippine mobile number, for example 0917 123 4567 or +63 917 123 4567.';
const INTL_MESSAGE = 'Enter the number with its country code, for example +1 202 555 0123.';

// Returns { ok: true, value } (value is the normalized number, or null when empty) or
// { ok: false, code: 'INVALID_PHONE', error }.
function normalizePhone(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return { ok: false, code: 'INVALID_PHONE', error: PH_MESSAGE };
  }
  const text = String(raw).trim();
  if (!text) return { ok: true, value: null };

  // Only digits, spaces, dashes, dots and brackets, with an optional leading +.
  if (!/^\+?[\d\s().-]+$/.test(text)) {
    return { ok: false, code: 'INVALID_PHONE', error: 'The mobile number can only contain digits, spaces and + - ( ). ' + PH_MESSAGE };
  }
  const digits = text.replace(/\D/g, '');

  if (text.startsWith('+')) {
    if (digits.startsWith('63')) {
      return /^639\d{9}$/.test(digits) ? { ok: true, value: `+${digits}` } : { ok: false, code: 'INVALID_PHONE', error: PH_MESSAGE };
    }
    // Any other country: E.164 allows up to 15 digits and never starts with 0.
    return /^[1-9]\d{7,14}$/.test(digits) ? { ok: true, value: `+${digits}` } : { ok: false, code: 'INVALID_PHONE', error: INTL_MESSAGE };
  }

  if (/^09\d{9}$/.test(digits)) return { ok: true, value: `+63${digits.slice(1)}` };   // 09171234567
  if (/^639\d{9}$/.test(digits)) return { ok: true, value: `+${digits}` };              // 639171234567
  if (/^9\d{9}$/.test(digits)) return { ok: true, value: `+63${digits}` };              // 9171234567
  return { ok: false, code: 'INVALID_PHONE', error: PH_MESSAGE };
}

module.exports = { validateEmail, normalizePhone, EMAIL_RE, GMAIL_TYPOS };
