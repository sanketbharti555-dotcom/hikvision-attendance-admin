#!/usr/bin/env node
// Recompute stored daily_attendance rows with the current engine (rules, special timings,
// corrections, lunch, half-day quota) and emit UPDATE statements ONLY for rows whose result changed.
// Usage: node scripts/backfill-recompute.mjs <punches.json> <rules.json> <specials.json> <corrections.json> <stored.json> <out.sql>
// Inputs are `wrangler d1 execute --remote --json` outputs (kept in private/, never committed).
import { readFileSync, writeFileSync } from 'node:fs';
import { resolveDay, applyHalfDayQuota } from '../src/shared/engine.js';
import { effectiveRule } from '../src/shared/rules.js';

const [, , fPunches, fRules, fSpecials, fCorr, fStored, fOut] = process.argv;
const rows = (f) => JSON.parse(readFileSync(f, 'utf8'))[0].results;

const punchesByEmp = new Map();
for (const r of rows(fPunches)) {
  if (!punchesByEmp.has(r.employee_id)) punchesByEmp.set(r.employee_id, new Map());
  const m = punchesByEmp.get(r.employee_id);
  if (!m.has(r.ist_date)) m.set(r.ist_date, []);
  m.get(r.ist_date).push({ date_time: r.date_time, event_type: r.event_type });
}
const rules = new Map(rows(fRules).map((r) => [r.employee_id, r]));
const specialsBy = new Map();
for (const s of rows(fSpecials)) {
  if (!specialsBy.has(s.employee_id)) specialsBy.set(s.employee_id, []);
  specialsBy.get(s.employee_id).push(s);
}
const corrections = new Map(); // latest (highest id) per employee+date
for (const c of rows(fCorr)) corrections.set(`${c.employee_id}|${c.work_date}`, c); // rows ordered by id asc
const stored = rows(fStored);

const byEmp = new Map();
for (const s of stored) {
  if (!byEmp.has(s.employee_id)) byEmp.set(s.employee_id, []);
  byEmp.get(s.employee_id).push(s);
}

const updates = [];
const stats = { checked: 0, changed: 0, statusChanged: 0, minutesChanged: 0 };
for (const [emp, srows] of byEmp) {
  const days = srows.map((s) => {
    const date = s.work_date;
    const punches = (punchesByEmp.get(emp)?.get(date)) || [];
    const c = corrections.get(`${emp}|${date}`);
    const rule = rules.get(emp);
    const policy = effectiveRule({
      rule: rule ? { ...rule, weekly_off_json: rule.weekly_off_json || '[0]' } : undefined,
      specials: specialsBy.get(emp) || [], date, holidays: new Set(),
    }).policy;
    const day = resolveDay({ date, punches, policy, correction: c ? { action: c.action, pairs: JSON.parse(c.resolved_pairs_json) } : null });
    return { ...day, work_date: date, stored: s };
  });
  for (const d of applyHalfDayQuota(days)) {
    stats.checked++;
    const s = d.stored;
    const statusChanged = d.status !== s.status;
    const minutesChanged = Number(d.workedMinutes) !== Number(s.worked_minutes) || Number(d.breakMinutes) !== Number(s.break_minutes);
    if (!statusChanged && !minutesChanged) continue;
    stats.changed++;
    if (statusChanged) stats.statusChanged++;
    if (minutesChanged) stats.minutesChanged++;
    const esc = (v) => String(v).replace(/'/g, "''");
    updates.push(`UPDATE daily_attendance SET status='${esc(d.status)}', worked_minutes=${Number(d.workedMinutes)}, break_minutes=${Number(d.breakMinutes)} WHERE employee_id='${esc(emp)}' AND work_date='${esc(d.work_date)}';`);
  }
}
writeFileSync(fOut, updates.join('\n') + '\n');
console.log(JSON.stringify({ ...stats, updateFile: fOut }, null, 2));
