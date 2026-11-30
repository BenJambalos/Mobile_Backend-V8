// Sends ONE test email with the settings in .env, so you can see that "Forgot password" will
// be able to send before anybody needs it.
//
//   node scripts/test_email.js you@gmail.com
//
// It prints which provider is used and, when sending fails, what to change. It does not touch the
// database and never prints keys or passwords.
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const { sendMail, describeMailSetup } = require('../utils/mailer');
const { validateEmail } = require('../utils/contact');
const { buildResetEmail } = require('../utils/passwordReset');

(async () => {
  const to = process.argv[2];
  const check = validateEmail(to);
  if (!check.ok) {
    console.error('Usage: node scripts/test_email.js you@gmail.com');
    console.error(check.error);
    process.exit(2);
  }
  console.log(describeMailSetup());
  const mail = buildResetEmail({ firstName: '', code: '123456', minutes: 15 });
  try {
    const r = await sendMail({ to: check.value, ...mail, subject: 'HyQual test email (the code in it is fake)' });
    console.log(`OK: the provider (${r.provider}) accepted the message for ${check.value}. Check the inbox, and the Spam folder.`);
  } catch (err) {
    console.error(`FAILED (${err.code || 'ERROR'}): ${err.hint || err.message}`);
    process.exit(1);
  }
})();
