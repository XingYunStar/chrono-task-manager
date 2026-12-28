import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CronError,
  describeCron,
  nextCronDate,
  parseCron,
  validateCron,
} from '../src/cron.js';

test('parses and describes common cron schedules', () => {
  assert.equal(describeCron('* * * * *'), '每分钟');
  assert.equal(describeCron('*/5 * * * *'), '每 5 分钟');
  assert.equal(describeCron('0 * * * *'), '每小时整点');
  assert.equal(describeCron('0 */2 * * *'), '每 2 小时整点');
  assert.equal(describeCron('0 9 * * *'), '每天 09:00');
  assert.equal(describeCron('0 9 * * 1-5'), '工作日 09:00');
  assert.equal(describeCron('0 9 * * 1'), '每周一 09:00');
  assert.equal(describeCron('0 0 1 * *'), '每月 1 日 00:00');
  assert.equal(describeCron('15,45 8 * * *'), '每天 08:15、08:45');
});

test('supports lists, ranges, steps and names', () => {
  const parsed = parseCron('0 9 * JAN MON-FRI');
  assert.equal(parsed.expression, '0 9 * JAN MON-FRI');
  assert.deepEqual([...parsed.months], [1]);
  assert.deepEqual([...parsed.daysOfWeek].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.equal(describeCron(parseCron('0 9 * JAN *')), '每年 1 月每天 09:00');

  const sunday = parseCron('0 12 * * 7');
  assert.deepEqual([...sunday.daysOfWeek], [0]);
  assert.equal(describeCron(sunday), '每周日 12:00');
});

test('calculates the next occurrence strictly after the reference time', () => {
  const from = new Date(2026, 11, 28, 10, 7, 0);
  const next = nextCronDate('*/15 * * * *', from);
  assert.ok(next);
  assert.equal(next.getFullYear(), 2026);
  assert.equal(next.getMonth(), 11);
  assert.equal(next.getDate(), 28);
  assert.equal(next.getHours(), 10);
  assert.equal(next.getMinutes(), 15);
  assert.equal(next.getSeconds(), 0);

  const exact = nextCronDate('15 10 * * *', new Date(2026, 11, 28, 10, 15, 0));
  assert.ok(exact);
  assert.equal(exact.getDate(), 29);
  assert.equal(exact.getHours(), 10);
  assert.equal(exact.getMinutes(), 15);
});

test('matches day-of-month OR day-of-week when both are restricted', () => {
  // 2027-01-01 is a Friday, so a schedule for "the 1st or any Monday"
  // should fire on the 1st, not wait for the next Monday.
  const from = new Date(2026, 11, 31, 13, 0, 0);
  const next = nextCronDate('0 12 1 * 1', from);
  assert.ok(next);
  assert.equal(next.getFullYear(), 2027);
  assert.equal(next.getMonth(), 0);
  assert.equal(next.getDate(), 1);
  assert.equal(next.getHours(), 12);
});

test('rejects invalid expressions with useful errors', () => {
  assert.throws(() => parseCron('* * *'), CronError);
  assert.throws(() => parseCron('60 * * * *'), CronError);
  assert.throws(() => parseCron('*/0 * * * *'), CronError);
  assert.throws(() => parseCron('5-2 * * * *'), CronError);
  assert.throws(() => parseCron('foo * * * *'), CronError);
  assert.throws(() => parseCron('0 0 * * FOO'), CronError);
});

test('validation reports next runs and impossible schedules', () => {
  const valid = validateCron('0 9 * * 1-5', {
    from: new Date(2026, 11, 28, 8, 0, 0),
    count: 3,
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.description, '工作日 09:00');
  assert.equal(valid.nextRuns.length, 3);
  assert.ok(valid.nextRuns.every((value) => value.endsWith('Z')));

  const impossible = validateCron('0 0 31 2 *');
  assert.equal(impossible.valid, false);
  assert.match(impossible.error, /不会触发/);
});
