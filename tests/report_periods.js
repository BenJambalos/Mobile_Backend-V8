const assert = require('node:assert/strict');

process.env.DISPLAY_TIMEZONE = 'Asia/Manila';
const { reportPeriodRange, dayKey } = require('../utils/time');

const now = new Date('2026-11-30T02:24:00.000Z');
const daily = reportPeriodRange('daily', now);
const weekly = reportPeriodRange('weekly', now);
const monthly = reportPeriodRange('monthly', now);

assert.equal(daily.start.toISOString(), '2026-11-29T16:00:00.000Z');
assert.equal(daily.end.toISOString(), now.toISOString());
assert.equal(dayKey(daily.start), dayKey(daily.end));

assert.equal(weekly.start.toISOString(), '2026-11-23T02:24:00.000Z');
assert.equal(weekly.end.getTime() - weekly.start.getTime(), 7 * 86400000);

assert.equal(monthly.start.toISOString(), '2026-10-31T02:24:00.000Z');
assert.equal(monthly.end.getTime() - monthly.start.getTime(), 30 * 86400000);

console.log('Report period windows are accurate for daily, weekly, and monthly reports.');
