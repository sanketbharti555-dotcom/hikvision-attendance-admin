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
test('lunch: 10–19 continuous punches = 8h net (1h lunch deducted)', async () => {
  const { resolveDay } = await import('../src/shared/engine.js');
  const P = (t) => ({ date_time: `2026-12-07T${t}+05:30`, event_type: '38' });
  const D = '2026-12-07';
  const full = resolveDay({ date: D, punches: [P('10:00:00'), P('19:00:00')] });
  assert.equal(full.workedMinutes, 480);
  assert.equal(full.status, 'PRESENT');
});

test('half day band: 9h shift with 1h lunch → net 480 → 216–264 min (3h36m–4h24m)', async () => {
  const { halfDayBand, resolveDay } = await import('../src/shared/engine.js');
  assert.deepEqual(halfDayBand('10:00', '19:00'), { net: 480, half: 240, min: 216, max: 264 });
  const P = (t) => ({ date_time: `2026-12-07T${t}+05:30`, event_type: '38' });
  const D = '2026-12-07';
  const st = (a, b) => resolveDay({ date: D, punches: [P(a), P(b)] }).status;
});
test('half day: 4h after lunch window is HALF_DAY, band edges hold', async () => {
  const { resolveDay } = await import('../src/shared/engine.js');
  const P = (t) => ({ date_time: `2026-12-07T${t}+05:30`, event_type: '38' });
  const D = '2026-12-07';
  const st = (a, b) => resolveDay({ date: D, punches: [P(a), P(b)] }).status;
  assert.equal(st('15:00:00', '19:00:00'), 'HALF_DAY');     // 4h, does not cover lunch 14–15
  assert.notEqual(st('15:00:00', '18:35:00'), 'HALF_DAY');  // 3h35m
  assert.equal(st('15:00:00', '18:36:00'), 'HALF_DAY');     // 3h36m
  assert.equal(st('15:00:00', '19:24:00'), 'HALF_DAY');     // 4h24m
  assert.notEqual(st('15:00:00', '19:25:00'), 'HALF_DAY');  // 4h25m
});
test('lunch: 10–19 continuous punches = 8h net (1h lunch deducted)', async () => {
  const { resolveDay } = await import('../src/shared/engine.js');
  const P = (t) => ({ date_time: `2026-12-07T${t}+05:30`, event_type: '38' });
  const full = resolveDay({ date: '2026-12-07', punches: [P('10:00:00'), P('19:00:00')] });
  assert.equal(full.workedMinutes, 480);
  assert.equal(full.status, 'PRESENT');
});
test('lunch: punch-out for lunch (13:30–14:30) is not deducted twice', async () => {
  const { resolveDay } = await import('../src/shared/engine.js');
  const P = (t) => ({ date_time: `2026-12-07T${t}+05:30`, event_type: '38' });
  const d = resolveDay({ date: '2026-12-07', punches: [P('10:00:00'), P('13:30:00'), P('14:30:00'), P('19:00:00')] });
  assert.equal(d.workedMinutes, 480);
});
test('lunch: custom lunch start (13:00) and lunch 0 are honoured', async () => {
  const { resolveDay } = await import('../src/shared/engine.js');
  const P = (t) => ({ date_time: `2026-12-07T${t}+05:30`, event_type: '38' });
  const D = '2026-12-07';
  assert.equal(resolveDay({ date: D, policy: { lunchMinutes: 0 }, punches: [P('10:00:00'), P('19:00:00')] }).workedMinutes, 540);
  assert.equal(resolveDay({ date: D, policy: { lunchMinutes: 30, lunchStart: '13:00' }, punches: [P('10:00:00'), P('19:00:00')] }).workedMinutes, 510);
});
test('half-day tolerance: only 2 half days per month, later ones count actual hours', async () => {
  const { applyHalfDayQuota, presentDaysOf, summarizeDays, dayValueOf } = await import('../src/shared/engine.js');
  const mk = (date, worked) => ({ date, status: 'HALF_DAY', workedMinutes: worked, netMinutes: 480, halfCandidate: true, baseStatus: 'PRESENT' });
  const days = [mk('2026-12-03', 240), mk('2026-12-01', 240), mk('2026-12-05', 240), mk('2027-01-02', 240)];
  const q = applyHalfDayQuota(days);
  const byDate = Object.fromEntries(q.map((d) => [d.date, d.status]));
  assert.equal(byDate['2026-12-01'], 'HALF_DAY');
  assert.equal(byDate['2026-12-03'], 'HALF_DAY');
  assert.equal(byDate['2026-12-05'], 'PRESENT');   // third in December: no tolerance
  assert.equal(byDate['2027-01-02'], 'HALF_DAY');  // new month resets
  assert.equal(applyHalfDayQuota(q).map((d) => d.status).join(), q.map((d) => d.status).join()); // idempotent
  const late = { ...mk('2026-12-06', 210), status: 'PRESENT', quotaUsed: true };
  assert.ok(Math.abs(dayValueOf(late) - 210 / 480) < 1e-9);  // past quota → actual hours ÷ net
  const s = summarizeDays(days);
  assert.equal(s.halfDays, 3);
  assert.equal(s.halfDayToleranceUsed, 3);
  assert.ok(s.hoursDays > 0);
});
