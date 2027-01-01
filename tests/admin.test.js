import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDay } from '../src/shared/engine.js';
import { DEFAULT_RULE, effectiveRule, workingDayCount, computePerformance, weekdayOf } from '../src/shared/rules.js';
import { buildOperations } from '../src/worker/sheet-write.js';

const date = '2026-12-06'; // Sunday
const p = (t) => ({ date_time: `${date}T${t}+05:30` });

test('duration tolerance automatically computes late minutes', () => {
  const rule = { ...DEFAULT_RULE, punch_in: '10:00', punch_out: '19:00', tolerance_minutes: 30 };
  const ctx = effectiveRule({ rule, date: '2026-12-01', holidays: new Set() });
  assert.equal(ctx.policy.graceMinutes, 30);
  const day = resolveDay({ date: '2026-12-01', punches: [
    { date_time: '2026-12-01T10:45:00+05:30' }, { date_time: '2026-12-01T19:00:00+05:30' },
  ], policy: ctx.policy });
  assert.equal(day.lateByMinutes, 45);
  assert.equal(day.lateMinutes, 15); // 45 - 30 min tolerance
});

test('time-window mode uses window start/end with zero grace', () => {
  const rule = { ...DEFAULT_RULE, tolerance_mode: 'window', window_start: '09:30', window_end: '10:30', punch_out: '19:00' };
  const ctx = effectiveRule({ rule, date: '2026-12-01', holidays: new Set() });
  assert.equal(ctx.policy.shiftStart, '09:30');
  assert.equal(ctx.policy.graceMinutes, 0);
  assert.equal(ctx.source, 'WINDOW_RULE');
});

test('special timing overrides default rule by weekday and by specific date', () => {
  const specials = [
    { match_type: 'weekday', weekday: 0, punch_in: '09:00', punch_out: '14:00' },
    { match_type: 'date', specific_date: date, punch_in: '11:00', punch_out: '16:00' },
  ];
  const ctx = effectiveRule({ rule: DEFAULT_RULE, specials, date, holidays: new Set() });
  assert.equal(ctx.policy.shiftStart, '11:00');
  assert.equal(ctx.source, 'SPECIAL_DATE');
  const ctx2 = effectiveRule({ rule: DEFAULT_RULE, specials: [specials[0]], date, holidays: new Set() });
  assert.equal(ctx2.policy.shiftStart, '09:00');
  assert.equal(ctx2.source, 'SPECIAL_WEEKDAY');
});

test('holidays and weekly off are excluded from working days and late calc', () => {
  assert.equal(weekdayOf(date), 0);
  const holidays = new Set(['2026-12-25']);
  const ctx = effectiveRule({ rule: DEFAULT_RULE, date: '2026-12-25', holidays });
  assert.equal(ctx.isOffDay, true);
  assert.equal(ctx.offReason, 'HOLIDAY');
  const offDay = resolveDay({ date: '2026-12-25', punches: [
    { date_time: '2026-12-25T15:00:00+05:30' }, { date_time: '2026-12-25T18:00:00+05:30' },
  ], policy: ctx.policy, offDay: true });
  assert.equal(offDay.lateMinutes, 0);
  assert.equal(offDay.status, 'OFF_DAY_WORK');
  // Dec 2026: 31 days - 4 Sundays (6,13,20,27) - 1 holiday = 26 working days
  assert.equal(workingDayCount({ from: '2026-12-01', to: '2026-12-31', rule: DEFAULT_RULE, holidays }), 26);
});

test('performance scores and ranks are computed with weights', () => {
  const days = [
    { status: 'PRESENT', lateMinutes: 0, earlyMinutes: 0, otMinutes: 0 },
    { status: 'LATE', lateMinutes: 20, earlyMinutes: 0, otMinutes: 60 },
  ];
  const s = computePerformance(days, { workingDays: 2, leaveDays: 0 });
  assert.equal(s.presentDays, 2);
  assert.equal(s.lateDays, 1);
  assert.equal(s.attendance, 100);
  assert.equal(s.punctuality, 50);
  assert.ok(s.finalScore > 0 && s.finalScore <= 100);
});

test('buildOperations diffs approved pairs against raw punches', () => {
  const raw = [{ date_time: `${date}T10:00:00+05:30`, event_type: '38' },
               { date_time: `${date}T10:01:00+05:30`, event_type: '38' },
               { date_time: `${date}T19:00:00+05:30`, event_type: '104' }];
  const pairs = [{ in: `${date}T10:00:00+05:30`, out: `${date}T19:00:00+05:30` }];
  const ops = buildOperations({ rawPunches: raw, pairs, employeeId: 'TPC0000AA', name: 'SAMPLE EMPLOYEE', date, nativeMap: { TPC0000AA: '2' } });
  assert.equal(ops.add.length, 0);
  assert.equal(ops.remove.length, 1);
  assert.equal(ops.remove[0].dateTime, `${date}T10:01:00+05:30`);
});

test('half day: ±10% of 270-min half day (243–297 min) is HALF_DAY, outside it is not', async () => {
  const { resolveDay, presentDaysOf } = await import('../src/shared/engine.js');
  const P = (t) => ({ date_time: `2026-12-07T${t}+05:30`, event_type: '38' });
  const D = '2026-12-07';
  const half = resolveDay({ date: D, punches: [P('14:00:00'), P('18:30:00')] }); // 4h30m
  assert.equal(half.status, 'HALF_DAY');
  const low = resolveDay({ date: D, punches: [P('14:00:00'), P('17:30:00')] }); // 3h30m
  assert.notEqual(low.status, 'HALF_DAY');
  const full = resolveDay({ date: D, punches: [P('10:00:00'), P('19:00:00')] }); // 9h
  const over = resolveDay({ date: D, punches: [P('10:00:00'), P('16:00:00')] }); // 6h, above band
  assert.notEqual(over.status, 'HALF_DAY');
  assert.notEqual(full.status, 'HALF_DAY');
  assert.equal(presentDaysOf([half, full]), 1.5);
});
test('half day band is 50% of shift ±10% of that half (243–297 min)', async () => {
  const { halfDayBand, resolveDay } = await import('../src/shared/engine.js');
  assert.deepEqual(halfDayBand('10:00', '19:00'), { total: 540, half: 270, min: 243, max: 297 });
  const P = (t) => ({ date_time: `2026-12-07T${t}+05:30`, event_type: '38' });
  const D = '2026-12-07';
  const st = (a, b) => resolveDay({ date: D, punches: [P(a), P(b)] }).status;
  assert.notEqual(st('14:00:00', '18:02:00'), 'HALF_DAY'); // 4h02m = 242 min
  assert.equal(st('14:00:00', '18:03:00'), 'HALF_DAY');    // 4h03m = 243 min
  assert.equal(st('14:00:00', '18:57:00'), 'HALF_DAY');    // 4h57m = 297 min
  assert.notEqual(st('14:00:00', '18:58:00'), 'HALF_DAY'); // 4h58m = 298 min
});
