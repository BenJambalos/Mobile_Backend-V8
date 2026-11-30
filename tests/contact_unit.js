// Unit test (no server, no database) for utils/contact.js: email and mobile-number validation.
//   node tests/contact_unit.js
// The same cases are repeated in the app's test/contact_validators_test.dart.
const { validateEmail, normalizePhone } = require('../utils/contact');

let pass = 0, fail = 0;
const check = (name, cond, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra !== undefined ? JSON.stringify(extra) : ''); } };

// ---- phone: [input, expected normalized value | null (empty) | 'INVALID'] ----
const PHONE_CASES = [
  ['09171234567', '+639171234567'], ['0917 123 4567', '+639171234567'], ['0917-123-4567', '+639171234567'],
  ['(0917) 123 4567', '+639171234567'], ['0917.123.4567', '+639171234567'], ['  09171234567  ', '+639171234567'],
  ['+639171234567', '+639171234567'], ['+63 917 123 4567', '+639171234567'], ['+63-917-123-4567', '+639171234567'],
  ['639171234567', '+639171234567'], ['63 917 123 4567', '+639171234567'],
  ['9171234567', '+639171234567'], ['917 123 4567', '+639171234567'], [9171234567, '+639171234567'],
  ['09999999999', '+639999999999'], ['09051234567', '+639051234567'],
  ['+1 202 555 0123', '+12025550123'], ['+44 7911 123456', '+447911123456'], ['+81 90 1234 5678', '+819012345678'],
  ['', null], ['   ', null], [null, null], [undefined, null],
  ['abc', 'INVALID'], ['0917abc4567', 'INVALID'], ['09171234567x', 'INVALID'], ['09171234567; DROP TABLE x', 'INVALID'],
  ['0917123456', 'INVALID'], ['091712345678', 'INVALID'], ['9171234', 'INVALID'],
  ['08171234567', 'INVALID'], ['02 8123 4567', 'INVALID'], ['043 288 1234', 'INVALID'],
  ['+63 817 123 4567', 'INVALID'], ['+63917123456', 'INVALID'], ['+6391712345678', 'INVALID'], ['+63 2 8123 4567', 'INVALID'],
  ['+1234', 'INVALID'], ['+0 1234 5678 90', 'INVALID'], ['+1234567890123456', 'INVALID'],
  ['12345678', 'INVALID'], ['0917+1234567', 'INVALID'], ['++639171234567', 'INVALID'],
  [true, 'INVALID'], [{}, 'INVALID'], [[], 'INVALID'],
];
for (const [input, expected] of PHONE_CASES) {
  const r = normalizePhone(input);
  const label = `phone ${JSON.stringify(input)} -> ${expected === 'INVALID' ? 'refused' : JSON.stringify(expected)}`;
  if (expected === 'INVALID') check(label, r.ok === false && r.code === 'INVALID_PHONE' && typeof r.error === 'string' && r.error.length > 10, r);
  else check(label, r.ok === true && r.value === expected, r);
}
check('phone result never exceeds the column (VARCHAR 20)', PHONE_CASES.every(([i]) => { const r = normalizePhone(i); return !r.ok || r.value === null || r.value.length <= 20; }));

// ---- email ----
const EMAIL_OK = ['juan@gmail.com', 'juan.dela.cruz@gmail.com', 'juan+hyqual@gmail.com', 'a_b-c@sub.domain.ph', 'JUAN@GMAIL.COM', '  juan@gmail.com  ', 'j@qumon.ph', "o'neil@mail.com"];
for (const e of EMAIL_OK) { const r = validateEmail(e); check(`email ok: ${JSON.stringify(e)}`, r.ok && r.value === e.trim(), r); }
const EMAIL_BAD = ['', '   ', 'juan', 'juan@', '@gmail.com', 'juan@gmail', 'juan@@gmail.com', 'juan@gmail..com', '.juan@gmail.com',
  'juan.@gmail.com', 'juan..d@gmail.com', 'juan@-gmail.com', 'juan @gmail.com', 'juan@gmail.c', 'juan@gmail.com.', 'juan@gm ail.com', 'juan@123.456.789.0'];
for (const e of EMAIL_BAD) { const r = validateEmail(e); check(`email refused: ${JSON.stringify(e)}`, r.ok === false && typeof r.code === 'string', r); }
for (const e of [null, undefined, 42, {}, []]) check(`email refused (not text): ${JSON.stringify(e)}`, validateEmail(e).ok === false);
for (const t of ['juan@gmial.com', 'juan@gmail.con', 'juan@gmail.co', 'juan@gamil.com', 'juan@gmai.com']) {
  const r = validateEmail(t);
  check(`gmail typo refused with a suggestion: ${t}`, !r.ok && /juan@gmail\.com/.test(r.error), r);
}
check('a real company domain that merely resembles one is not blocked', validateEmail('juan@gmail-farms.ph').ok);
check('login-name limit (50) is enforced when asked', validateEmail(`${'a'.repeat(45)}@gmail.com`, { maxLength: 50 }).ok === false && validateEmail(`${'a'.repeat(30)}@gmail.com`, { maxLength: 50 }).ok === true);
check('name part longer than 64 is refused', validateEmail(`${'a'.repeat(65)}@gmail.com`).ok === false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
