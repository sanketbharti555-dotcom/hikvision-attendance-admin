/**
 * Hidden Vision Admin Worker — shares private D1 `attendance-db` with the employee app.
 * Admin-side features: rules, holidays, special timings, leave, two-way review -> Sheet
 * write-back, and monthly/yearly performance ranking. Public code only; private data in D1.
 */
import { resolveDay, summarizeDays, presentDaysOf, applyHalfDayQuota, toIST, timeToMinutes } from '../shared/engine.js';
import { DEFAULT_RULE, WEIGHTS, rankingFormula, effectiveRule, weekdayOf, datesBetween, workingDayCount, computePerformance } from '../shared/rules.js';
import { signToken, verifyToken, verifyPassword, getCookie, sessionCookie, clearCookie, json } from './auth.js';
import { buildOperations, flushWriteQueue, hasWriteCredentials, parseNativeMap } from './sheet-write.js';
import { activeRoster, isRosterActive } from './roster.js';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS', 'access-control-allow-headers': 'content-type, x-admin-key' };

async function authAdmin(request, env) {
  const token = getCookie(request, 'hv_admin');
  const payload = await verifyToken(token, env.JWT_SECRET || 'dev-secret');
  if (!payload) return null;
  const emp = await env.DB.prepare('SELECT employee_id, name, status, role, department_id FROM employees WHERE employee_id = ?').bind(payload.sub).first();
  if (!emp || emp.status !== 'active') return null;
  if (!(await isRosterActive(env, emp.employee_id))) return null; // master sheet: resigned/unknown
  const head = await env.DB.prepare('SELECT 1 FROM departments WHERE HeadId = ? LIMIT 1').bind(emp.employee_id).first();
  if (!head && !['admin', 'head'].includes(emp.role)) return null;
  return emp;
}

/** Policy (shift, tolerance, lunch) for one employee-day: special timing > employee rule > default. */
async function policyFor(env, employeeId, date) {
  const rule = await env.DB.prepare('SELECT * FROM attendance_rules WHERE employee_id = ?').bind(employeeId).first();
  const sp = await env.DB.prepare('SELECT * FROM special_timings WHERE employee_id = ?').bind(employeeId).all();
  return effectiveRule({
    rule: rule ? { ...rule, weekly_off_json: rule.weekly_off_json || '[0]' } : undefined,
    specials: sp.results || [], date, holidays: new Set(),
  }).policy;
}

async function getRule(env, employeeId) {
  return (await env.DB.prepare('SELECT * FROM attendance_rules WHERE employee_id = ?').bind(employeeId).first()) || DEFAULT_RULE;
}

async function getHolidays(env, from, to) {
  const rows = await env.DB.prepare('SELECT date, name FROM holidays WHERE date >= ? AND date <= ?').bind(from, to).all();
  return new Set((rows.results || []).map((r) => r.date));
}

async function getSpecials(env, employeeId) {
  const rows = await env.DB.prepare('SELECT * FROM special_timings WHERE employee_id = ?').bind(employeeId).all();
  return rows.results || [];
}

/** Rule-aware, on-the-fly resolution for an employee's day (does not overwrite base daily_attendance). */
async function resolveAdminDay(env, employeeId, date, punches, rule, specials, holidays) {
  const ctx = effectiveRule({ rule, specials, date, holidays });
  const corr = await env.DB.prepare('SELECT action, resolved_pairs_json FROM punch_corrections WHERE employee_id = ? AND work_date = ? ORDER BY id DESC LIMIT 1')
    .bind(employeeId, date).first();
  const correction = corr ? { action: corr.action, pairs: JSON.parse(corr.resolved_pairs_json) } : null;
  const leave = await env.DB.prepare('SELECT leave_type FROM leave_days WHERE employee_id = ? AND work_date = ? AND status = ?')
    .bind(employeeId, date, 'approved').first();
  const day = resolveDay({ date, punches, policy: ctx.policy, correction, offDay: ctx.isOffDay });
  // Calendar rules: holiday / weekly-off with no punch are not absences; any other unpunched working day counts as LEAVE
  if (day.status === 'ABSENT' || day.status === 'OFF_DAY') {
    day.status = ctx.offReason === 'HOLIDAY' ? 'HOLIDAY' : ctx.offReason === 'WEEKLY_OFF' ? 'WEEKLY_OFF' : 'LEAVE';
    if (day.status === 'LEAVE') day.leaveType = leave?.leave_type || 'Not punched';
  } else if (day.pairs?.length && ctx.offReason) {
    day.flags = [...(day.flags || []), ctx.offReason === 'HOLIDAY' ? 'WORKED_ON_HOLIDAY' : 'WORKED_ON_WEEKLY_OFF'];
  }
  if (leave && day.status === 'LEAVE') day.leaveType = leave.leave_type || 'Approved';
  day.ruleSource = ctx.source;
  day.offReason = ctx.offReason;
  day.lateByMinutes = day.firstIn ? Math.max(0, toIST(`${date}T${day.firstIn}+05:30`).minuteOfDay - timeToMinutes(ctx.policy.shiftStart)) : 0;
  day.lateMinutes = ctx.isOffDay ? 0 : Math.max(0, day.lateByMinutes - ctx.policy.graceMinutes);
  day.earlyMinutes = (!ctx.isOffDay && day.lastOut) ? Math.max(0, timeToMinutes(ctx.policy.shiftEnd) - toIST(`${date}T${day.lastOut}+05:30`).minuteOfDay) : 0;
  return day;
}

async function periodRange(params) {
  const month = params.get('month');
  const year = params.get('year');
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    const [y, m] = month.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { type: 'month', period: month, from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
  }
  if (year && /^\d{4}$/.test(year)) return { type: 'year', period: year, from: `${year}-01-01`, to: `${year}-12-31` };
  const now = new Date();
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return { type: 'month', period: ym, from: `${ym}-01`, to: `${ym}-31` };
}

async function computeRanking(env, range, force = false) {
  const emps = await env.DB.prepare('SELECT employee_id, name, department_id FROM employees WHERE status = ? ORDER BY name').bind('active').all();
  const roster = await activeRoster();
  const active = (emps.results || []).filter((e) => roster.has(e.employee_id));
  const holidays = await getHolidays(env, range.from, range.to);
  const [ruleRows, specialRows, leaveRows, attRows] = await Promise.all([
    env.DB.prepare('SELECT * FROM attendance_rules').all(),
    env.DB.prepare('SELECT * FROM special_timings').all(),
    env.DB.prepare('SELECT employee_id, work_date FROM leave_days WHERE work_date >= ? AND work_date <= ? AND status = ?').bind(range.from, range.to, 'approved').all(),
    env.DB.prepare('SELECT * FROM daily_attendance WHERE work_date >= ? AND work_date <= ?').bind(range.from, range.to).all(),
  ]);
  const rules = Object.fromEntries((ruleRows.results || []).map((r) => [r.employee_id, r]));
  const specialsByEmp = {};
  for (const s of specialRows.results || []) (specialsByEmp[s.employee_id] ||= []).push(s);
  const leaveByEmp = {};
  for (const l of leaveRows.results || []) (leaveByEmp[l.employee_id] ||= new Set()).add(l.work_date);
  const todayIST = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  const cappedTo = range.to < todayIST ? range.to : todayIST; // never count future days
  const attByEmp = {};
  for (const a of attRows.results || []) (attByEmp[a.employee_id] ||= []).push(a);

  const scores = [];
  for (const emp of active) {
    const rule = rules[emp.employee_id] || DEFAULT_RULE;
    const wd = workingDayCount({ from: range.from, to: cappedTo, rule, holidays });
    const specials = specialsByEmp[emp.employee_id] || [];
    const weeklyOff = JSON.parse(rule.weekly_off_json || '[0]');
    const policy = rule.tolerance_mode === 'window' && rule.window_start && rule.window_end
      ? { shiftStart: rule.window_start, shiftEnd: rule.window_end, graceMinutes: 0 }
      : { shiftStart: rule.punch_in, shiftEnd: rule.punch_out, graceMinutes: Number(rule.tolerance_minutes ?? 15) };
    const adjDays = (attByEmp[emp.employee_id] || []).map((r) => {
      const wdNum = weekdayOf(r.work_date);
      const offDay = holidays.has(r.work_date) || weeklyOff.includes(wdNum);
      const sp = specials.find((s) => s.match_type === 'date' && s.specific_date === r.work_date)
        || specials.find((s) => s.match_type === 'weekday' && Number(s.weekday) === wdNum);
      const p = sp ? { shiftStart: sp.punch_in, shiftEnd: sp.punch_out, graceMinutes: 0 } : policy;
      const startMin = timeToMinutes(p.shiftStart);
      const endMin = timeToMinutes(p.shiftEnd);
      const firstMin = r.first_in ? toIST(`${r.work_date}T${r.first_in}+05:30`).minuteOfDay : null;
      const lastMin = r.last_out ? toIST(`${r.work_date}T${r.last_out}+05:30`).minuteOfDay : null;
      const lateBy = offDay || firstMin === null ? 0 : Math.max(0, firstMin - startMin);
      return {
        status: offDay ? 'OFF_DAY' : r.status,
        lateMinutes: offDay ? 0 : Math.max(0, lateBy - p.graceMinutes),
        earlyMinutes: offDay || lastMin === null ? 0 : Math.max(0, endMin - lastMin),
        otMinutes: r.ot_eligible ? r.ot_minutes : 0,
      };
    });
    // Leave = approved leave + working days (not weekly off / holiday) with no punch, up to today
    const approvedSet = leaveByEmp[emp.employee_id] || new Set();
    const punchedDates = new Set((attByEmp[emp.employee_id] || []).filter((r) => r.status !== 'ABSENT').map((r) => r.work_date));
    let unpunched = 0;
    for (const d of datesBetween(range.from, cappedTo)) {
      const off = holidays.has(d) || weeklyOff.includes(weekdayOf(d));
      if (!off && !punchedDates.has(d) && !approvedSet.has(d)) unpunched++;
    }
    const score = computePerformance(adjDays, { workingDays: wd, leaveDays: approvedSet.size + unpunched, excusedDays: approvedSet.size, weights: WEIGHTS });
    scores.push({ employee_id: emp.employee_id, name: emp.name, department_id: emp.department_id, ...score });
  }
  return rankRows(scores);
}

function rankRows(rows) {
  return rows.sort((a, b) => b.finalScore - a.finalScore).map((r, i) => ({ ...r, rank: i + 1 }));
}

export default {
  async scheduled(controller, env) {
    try { await flushWriteQueue(env); } catch (e) { console.error('Write-back cron failed:', e); }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      if (path === '/api/health') return json({ ok: true, writeBackConfigured: hasWriteCredentials(env) }, 200, CORS);

      // ---- Admin login ( Departments HeadId + user_id/password; bypass supported ) ----
      if (path === '/api/login' && request.method === 'POST') {
        const { employeeId, password } = await request.json();
        const id = String(employeeId || '').trim().toUpperCase();
        const emp = await env.DB.prepare('SELECT employee_id, name, status, role, department_id, password_hash FROM employees WHERE employee_id = ?').bind(id).first();
        if (!emp || emp.status !== 'active' || !(await isRosterActive(env, emp.employee_id))) return json({ error: 'Admin account not found or not active' }, 403, CORS);
        const head = await env.DB.prepare('SELECT DepartmentID, DepartmentName, user_id, password_hash FROM departments WHERE HeadId = ? LIMIT 1').bind(id).first();
        if (!head && !['admin', 'head'].includes(emp.role)) return json({ error: 'Not an admin/head account' }, 403, CORS);
        const requirePw = String(env.ADMIN_PASSWORD_REQUIRED || 'false').toLowerCase() === 'true';
        const storedHash = head?.password_hash || emp.password_hash;
        if (requirePw && storedHash) {
          if (!password || !(await verifyPassword(password, storedHash))) return json({ error: 'Invalid password' }, 401, CORS);
        }
        const role = 'admin';
        const token = await signToken({ sub: emp.employee_id, role }, env.JWT_SECRET || 'dev-secret');
        return json({ ok: true, passwordBypass: !requirePw, user: { employeeId: emp.employee_id, name: emp.name, role, department: head?.DepartmentName || null } },
          200, { ...CORS, 'set-cookie': sessionCookie(token) });
      }
      if (path === '/api/logout' && request.method === 'POST') return json({ ok: true }, 200, { ...CORS, 'set-cookie': clearCookie() });

      const admin = await authAdmin(request, env);
      if (!admin) return json({ error: 'Unauthorized' }, 401, CORS);

      if (path === '/api/me') {
        const head = await env.DB.prepare('SELECT DepartmentID, DepartmentName FROM departments WHERE HeadId = ? LIMIT 1').bind(admin.employee_id).first();
        return json({ user: { ...admin, role: 'admin', department: head?.DepartmentName || null }, passwordRequired: String(env.ADMIN_PASSWORD_REQUIRED || 'false') === 'true' }, 200, CORS);
      }

      // ---- Active employees only ----
      if (path === '/api/employees') {
        const rows = await env.DB.prepare(`SELECT e.employee_id, e.name, e.department_id, d.DepartmentName,
          CASE WHEN d.HeadId IS NOT NULL THEN 1 ELSE 0 END AS is_head,
          (SELECT COUNT(*) FROM attendance_rules r WHERE r.employee_id = e.employee_id) AS has_rule
          FROM employees e LEFT JOIN departments d ON d.DepartmentID = e.department_id
          WHERE e.status = 'active' ORDER BY e.name`).all();
        const roster = await activeRoster();
        return json({ employees: (rows.results || []).filter((e) => roster.has(e.employee_id)) }, 200, CORS);
      }

      // ---- Employee overview (rule-aware) ----
      if (path === '/api/employee') {
        const id = url.searchParams.get('employeeId');
        const range = await periodRange(url.searchParams);
        const emp = await env.DB.prepare('SELECT employee_id, name, department_id, status FROM employees WHERE employee_id = ?').bind(id).first();
        if (!emp || emp.status !== 'active' || !(await isRosterActive(env, emp.employee_id))) return json({ error: 'Active employee not found' }, 404, CORS);
        const rule = await getRule(env, id);
        const specials = await getSpecials(env, id);
        const holidays = await getHolidays(env, range.from, range.to);
        const punches = await env.DB.prepare('SELECT date_time, event_type FROM raw_punches WHERE employee_id = ? AND ist_date >= ? AND ist_date <= ? ORDER BY date_time')
          .bind(id, range.from, range.to).all();
        const byDate = new Map();
        for (const p of punches.results || []) {
          const d = toIST(p.date_time)?.date;
          if (!byDate.has(d)) byDate.set(d, []);
          byDate.get(d).push(p);
        }
        const days = [];
        for (const date of datesBetween(range.from, range.to)) {
          days.push(await resolveAdminDay(env, id, date, byDate.get(date) || [], rule, specials, holidays));
        }
        const approved = await env.DB.prepare("SELECT COALESCE(SUM(ot_minutes),0) AS mins FROM overtime_requests WHERE employee_id = ? AND status = 'approved'").bind(id).first();
        const quotaDays = applyHalfDayQuota(days);
        const summary = summarizeDays(quotaDays);
        summary.presentDays = presentDaysOf(quotaDays);
        summary.halfDays = quotaDays.filter((d) => d.status === 'HALF_DAY').length;
        summary.leaveDays = quotaDays.filter((d) => d.status === 'LEAVE').length;
        summary.holidayDays = quotaDays.filter((d) => d.status === 'HOLIDAY').length;
        summary.weeklyOffDays = quotaDays.filter((d) => d.status === 'WEEKLY_OFF').length;
        summary.absentDays = 0;
        summary.approvedOtHours = Math.round(((approved?.mins || 0) / 60) * 10) / 10;
        summary.workingDays = workingDayCount({ from: range.from, to: range.to, rule, holidays });
        return json({ employee: emp, rule, specials, holidays: [...holidays], range, summary, days: quotaDays }, 200, CORS);
      }

      // ---- Attendance Rules ----
      if (path === '/api/rules' && request.method === 'GET') {
        const rows = await env.DB.prepare('SELECT * FROM attendance_rules ORDER BY employee_id').all();
        const roster = await activeRoster();
        return json({ rules: (rows.results || []).filter((r) => roster.has(r.employee_id)) }, 200, CORS);
      }
      if (path === '/api/rules' && request.method === 'POST') {
        const { employeeId, punchIn, punchOut, toleranceMode, toleranceMinutes, windowStart, windowEnd, weeklyOff, lunchMinutes, lunchStart } = await request.json();
        const lunchVal = lunchMinutes === null || lunchMinutes === undefined || lunchMinutes === '' ? null : Number(lunchMinutes);
        if (lunchVal !== null && (!Number.isFinite(lunchVal) || lunchVal < 0 || lunchVal > 240)) return json({ error: 'lunchMinutes must be 0–240 or null (auto)' }, 400, CORS);
        const lunchStartVal = lunchStart || null;
        if (lunchStartVal && !/^\d{2}:\d{2}$/.test(lunchStartVal)) return json({ error: 'lunchStart must be HH:MM' }, 400, CORS);
        if (!employeeId) return json({ error: 'employeeId required' }, 400, CORS);
        if (toleranceMode === 'window' && (!windowStart || !windowEnd)) return json({ error: 'windowStart and windowEnd required' }, 400, CORS);
        const off = Array.isArray(weeklyOff) ? weeklyOff.map(Number) : [0];
        await env.DB.prepare(`INSERT INTO attendance_rules (employee_id, punch_in, punch_out, tolerance_mode, tolerance_minutes, window_start, window_end, weekly_off_json, lunch_minutes, lunch_start, updated_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(employee_id) DO UPDATE SET punch_in=excluded.punch_in, punch_out=excluded.punch_out,
          tolerance_mode=excluded.tolerance_mode, tolerance_minutes=excluded.tolerance_minutes,
          window_start=excluded.window_start, window_end=excluded.window_end,
          weekly_off_json=excluded.weekly_off_json, lunch_minutes=excluded.lunch_minutes, lunch_start=excluded.lunch_start,
          updated_by=excluded.updated_by, updated_at=CURRENT_TIMESTAMP`)
          .bind(employeeId, punchIn || '10:00', punchOut || '19:00', toleranceMode || 'duration',
            Number(toleranceMinutes ?? 15), windowStart || null, windowEnd || null, JSON.stringify(off), lunchVal, lunchStartVal, admin.employee_id).run();
        await env.DB.prepare('INSERT INTO audit_logs (actor, action, target, details_json) VALUES (?, ?, ?, ?)')
          .bind(admin.employee_id, 'SAVE_RULE', employeeId, JSON.stringify({ punchIn, punchOut, toleranceMode, toleranceMinutes, weeklyOff: off, lunchMinutes: lunchVal, lunchStart: lunchStartVal })).run();
        await env.DB.prepare("DELETE FROM performance_cache").run();
        return json({ ok: true }, 200, CORS);
      }
      if (path === '/api/rules' && request.method === 'DELETE') {
        const id = url.searchParams.get('employeeId');
        await env.DB.prepare('DELETE FROM attendance_rules WHERE employee_id = ?').bind(id).run();
        await env.DB.prepare("DELETE FROM performance_cache").run();
        return json({ ok: true }, 200, CORS);
      }

      // ---- Holidays ----
      if (path === '/api/holidays' && request.method === 'GET') {
        const rows = await env.DB.prepare('SELECT date, name FROM holidays ORDER BY date').all();
        return json({ holidays: rows.results || [] }, 200, CORS);
      }
      if (path === '/api/holidays' && request.method === 'POST') {
        const { dates = [], name = 'Holiday' } = await request.json();
        for (const date of dates) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
          await env.DB.prepare('INSERT OR REPLACE INTO holidays (date, name) VALUES (?, ?)').bind(date, name).run();
        }
        await env.DB.prepare('INSERT INTO audit_logs (actor, action, target, details_json) VALUES (?, ?, ?, ?)')
          .bind(admin.employee_id, 'SAVE_HOLIDAYS', 'calendar', JSON.stringify(dates)).run();
        await env.DB.prepare("DELETE FROM performance_cache").run();
        return json({ ok: true, saved: dates.length }, 200, CORS);
      }
      if (path === '/api/holidays' && request.method === 'DELETE') {
        const date = url.searchParams.get('date');
        if (date) await env.DB.prepare('DELETE FROM holidays WHERE date = ?').bind(date).run();
        else await env.DB.prepare('DELETE FROM holidays').run();
        await env.DB.prepare("DELETE FROM performance_cache").run();
        return json({ ok: true }, 200, CORS);
      }

      // ---- Holiday ranges (bulk: festival name + start/end date, e.g. Holi 3–6 Mar) ----
      if (path === '/api/holidays/ranges' && request.method === 'POST') {
        const body = await request.json();
        const ranges = Array.isArray(body.ranges) ? body.ranges : [];
        const isoOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z'));
        let days = 0; const bad = [];
        for (const r of ranges) {
          const start = r.start; const end = r.end || r.start;
          if (!isoOk(start) || !isoOk(end) || end < start || !r.name) { bad.push(r); continue; }
          for (const d of datesBetween(start, end)) {
            await env.DB.prepare('INSERT OR REPLACE INTO holidays (date, name) VALUES (?, ?)').bind(d, String(r.name).slice(0, 120)).run();
            days++;
          }
        }
        await env.DB.prepare('INSERT INTO audit_logs (actor, action, target, details_json) VALUES (?, ?, ?, ?)')
          .bind(admin.employee_id, 'SAVE_HOLIDAY_RANGES', 'calendar', JSON.stringify({ ranges: ranges.length, days, bad: bad.length })).run();
        return json({ ok: true, ranges: ranges.length - bad.length, days, rejected: bad }, 200, CORS);
      }

      // ---- Special Timings ----
      if (path === '/api/special-timings' && request.method === 'GET') {
        const id = url.searchParams.get('employeeId');
        const rows = id
          ? await env.DB.prepare('SELECT * FROM special_timings WHERE employee_id = ? ORDER BY match_type, weekday, specific_date').bind(id).all()
          : await env.DB.prepare('SELECT * FROM special_timings ORDER BY employee_id, weekday').all();
        return json({ specials: rows.results || [] }, 200, CORS);
      }
      if (path === '/api/special-timings' && request.method === 'POST') {
        const { employeeId, matchType, weekday, specificDate, punchIn, punchOut } = await request.json();
        await env.DB.prepare('INSERT INTO special_timings (employee_id, match_type, weekday, specific_date, punch_in, punch_out, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(employeeId, matchType || 'weekday', weekday === undefined ? null : Number(weekday), specificDate || null, punchIn, punchOut, admin.employee_id).run();
        await env.DB.prepare("DELETE FROM performance_cache").run();
        return json({ ok: true }, 200, CORS);
      }
      if (path === '/api/special-timings' && request.method === 'DELETE') {
        await env.DB.prepare('DELETE FROM special_timings WHERE id = ?').bind(Number(url.searchParams.get('id'))).run();
        await env.DB.prepare("DELETE FROM performance_cache").run();
        return json({ ok: true }, 200, CORS);
      }

      // ---- Leave ----
      if (path === '/api/leave' && request.method === 'GET') {
        const id = url.searchParams.get('employeeId');
        const range = await periodRange(url.searchParams);
        const rows = id
          ? await env.DB.prepare('SELECT * FROM leave_days WHERE employee_id = ? AND work_date >= ? AND work_date <= ? ORDER BY work_date').bind(id, range.from, range.to).all()
          : await env.DB.prepare('SELECT * FROM leave_days WHERE work_date >= ? AND work_date <= ? ORDER BY work_date').bind(range.from, range.to).all();
        return json({ leaves: rows.results || [] }, 200, CORS);
      }
      if (path === '/api/leave' && request.method === 'POST') {
        const { employeeId, date, leaveType = 'LEAVE', reason } = await request.json();
        await env.DB.prepare('INSERT OR REPLACE INTO leave_days (employee_id, work_date, leave_type, status, marked_by, reason) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(employeeId, date, leaveType, 'approved', admin.employee_id, reason || null).run();
        await env.DB.prepare("DELETE FROM performance_cache").run();
        return json({ ok: true }, 200, CORS);
      }
      if (path === '/api/leave' && request.method === 'DELETE') {
        await env.DB.prepare('DELETE FROM leave_days WHERE employee_id = ? AND work_date = ?')
          .bind(url.searchParams.get('employeeId'), url.searchParams.get('date')).run();
        await env.DB.prepare("DELETE FROM performance_cache").run();
        return json({ ok: true }, 200, CORS);
      }

      // ---- Review / Correction queue (employee -> admin -> Google Sheet) ----
      if (path === '/api/reviews' && request.method === 'GET') {
        const status = url.searchParams.get('status');
        const rows = status && status !== 'all'
          ? await env.DB.prepare('SELECT c.*, e.name AS employee_name FROM correction_requests c JOIN employees e ON e.employee_id = c.employee_id WHERE c.status = ? ORDER BY c.created_at DESC LIMIT 200').bind(status).all()
          : await env.DB.prepare('SELECT c.*, e.name AS employee_name FROM correction_requests c JOIN employees e ON e.employee_id = c.employee_id ORDER BY c.created_at DESC LIMIT 200').all();
        return json({ reviews: (rows.results || []).map((r) => ({ ...r, requestedPairs: JSON.parse(r.requested_pairs_json || '[]') })) }, 200, CORS);
      }
      if (/^\/api\/reviews\/\d+\/(approve|reject)$/.test(path) && request.method === 'POST') {
        const [, , , idStr, decision] = path.split('/');
        const id = Number(idStr);
        const req = await env.DB.prepare('SELECT * FROM correction_requests WHERE id = ?').bind(id).first();
        if (!req) return json({ error: 'Review not found' }, 404, CORS);
        const body = await request.json().catch(() => ({}));
        if (decision === 'reject') {
          await env.DB.prepare("UPDATE correction_requests SET status='rejected', reviewed_by=?, review_note=?, reviewed_at=CURRENT_TIMESTAMP WHERE id=?")
            .bind(admin.employee_id, body.reviewNote || null, id).run();
          return json({ ok: true }, 200, CORS);
        }
        const pairs = Array.isArray(body.pairs) && body.pairs.length ? body.pairs : JSON.parse(req.requested_pairs_json || '[]');
        if (!pairs.length) return json({ error: 'No correction pairs supplied' }, 400, CORS);
        const raw = await env.DB.prepare('SELECT id, date_time, event_type FROM raw_punches WHERE employee_id = ? AND ist_date = ? ORDER BY date_time')
          .bind(req.employee_id, req.work_date).all();
        const emp = await env.DB.prepare('SELECT name FROM employees WHERE employee_id = ?').bind(req.employee_id).first();
        const ops = buildOperations({ nativeMap: parseNativeMap(env), rawPunches: raw.results || [], pairs, employeeId: req.employee_id, name: emp?.name || req.employee_id, date: req.work_date });
        // Persist approved decision for the employee dashboard
        await env.DB.prepare('INSERT INTO punch_corrections (employee_id, work_date, action, resolved_pairs_json, reason, resolved_by) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(req.employee_id, req.work_date, 'APPROVED_BY_ADMIN', JSON.stringify(pairs), body.reviewNote || req.reason || null, admin.employee_id).run();
        // Sync D1 raw_punches to the approved punch set
        const keepTimes = new Set();
        for (const p of pairs) {
          for (const v of [p.in, p.out]) if (v) keepTimes.add(String(v).slice(11, 19));
        }
        for (const r of raw.results || []) {
          const t = String(r.date_time).slice(11, 19);
          const near = [...keepTimes].some((k) => Math.abs(timeToMinutes(k) * 60 - timeToMinutes(t) * 60) <= 120);
          if (!near) await env.DB.prepare('DELETE FROM raw_punches WHERE id = ?').bind(r.id).run();
        }
        for (const a of ops.add) {
          await env.DB.prepare('INSERT OR IGNORE INTO raw_punches (employee_id, name, date_time, ist_date, event_type, verify_mode, device_name) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .bind(a.employeeId, a.name, a.dateTime, req.work_date, a.eventType, a.verifyMode, a.deviceName).run();
        }
        // Recompute daily_attendance + OT draft using employee-compatible engine
        const after = await env.DB.prepare('SELECT date_time, event_type FROM raw_punches WHERE employee_id = ? AND ist_date = ? ORDER BY date_time')
          .bind(req.employee_id, req.work_date).all();
        const policy = await policyFor(env, req.employee_id, req.work_date);
        const day = resolveDay({ date: req.work_date, punches: after.results || [], policy, correction: { action: 'APPROVED_BY_ADMIN', pairs } });
        await env.DB.prepare(`INSERT INTO daily_attendance (employee_id, work_date, first_in, last_out, worked_minutes, break_minutes, status, late_by_minutes, late_minutes, early_minutes, ot_minutes, ot_eligible, flags_json, confidence, needs_review, is_confirmed, pairs_json, suggestion_json, raw_punch_count)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(employee_id, work_date) DO UPDATE SET first_in=excluded.first_in, last_out=excluded.last_out, worked_minutes=excluded.worked_minutes, status=excluded.status, late_minutes=excluded.late_minutes, early_minutes=excluded.early_minutes, ot_minutes=excluded.ot_minutes, ot_eligible=excluded.ot_eligible, needs_review=excluded.needs_review, is_confirmed=1, pairs_json=excluded.pairs_json, raw_punch_count=excluded.raw_punch_count`)
          .bind(req.employee_id, req.work_date, day.firstIn, day.lastOut, day.workedMinutes, day.breakMinutes, day.status,
            day.lateByMinutes, day.lateMinutes, day.earlyMinutes, day.otMinutes, day.otEligible ? 1 : 0,
            JSON.stringify(day.flags), day.confidence, 0, 1, JSON.stringify(day.pairs), null, day.rawPunchCount).run();
        await env.DB.prepare("UPDATE correction_requests SET status='approved', reviewed_by=?, review_note=?, reviewed_at=CURRENT_TIMESTAMP WHERE id=?")
          .bind(admin.employee_id, body.reviewNote || null, id).run();
        await env.DB.prepare('INSERT INTO audit_logs (actor, action, target, details_json) VALUES (?, ?, ?, ?)')
          .bind(admin.employee_id, 'APPROVE_CORRECTION', `${req.employee_id}/${req.work_date}`, JSON.stringify({ pairs, ops })).run();
        let writeBack = { queued: false, configured: hasWriteCredentials(env) };
        if (ops.add.length || ops.remove.length) {
          await env.DB.prepare('INSERT INTO sheet_write_queue (correction_id, employee_id, work_date, operations_json) VALUES (?, ?, ?, ?)')
            .bind(id, req.employee_id, req.work_date, JSON.stringify({ ...ops, employeeId: req.employee_id, name: emp?.name || req.employee_id, date: req.work_date })).run();
          writeBack.queued = true;
          if (hasWriteCredentials(env)) writeBack.flush = await flushWriteQueue(env, 5);
        } else {
          await env.DB.prepare('UPDATE correction_requests SET sheet_synced=1 WHERE id=?').bind(id).run();
        }
        return json({ ok: true, day, writeBack }, 200, CORS);
      }

      // ---- Performance ranking ----
      if (path === '/api/performance') {
        const range = await periodRange(url.searchParams);
        const force = url.searchParams.get('refresh') === '1';
        const rows = await computeRanking(env, range, force);
        return json({ range, rows, weights: WEIGHTS, formula: rankingFormula() }, 200, CORS);
      }

      // ---- Sync & write-back status / manual flush ----
      if (path === '/api/status') {
        const state = await env.DB.prepare('SELECT key, value FROM sync_state').all();
        const q = await env.DB.prepare('SELECT status, COUNT(*) AS n FROM sheet_write_queue GROUP BY status').all();
        const pending = await env.DB.prepare('SELECT COUNT(*) AS n FROM correction_requests WHERE status = ?').bind('pending').first();
        return json({ sync: Object.fromEntries((state.results || []).map((r) => [r.key, r.value])),
          writeQueue: Object.fromEntries((q.results || []).map((r) => [r.status, r.n])),
          pendingReviews: pending?.n || 0, writeBackConfigured: hasWriteCredentials(env) }, 200, CORS);
      }
      if (path === '/api/flush-writeback' && request.method === 'POST') return json({ ok: true, ...(await flushWriteQueue(env)) }, 200, CORS);

      return json({ error: 'Not found' }, 404, CORS);
    } catch (err) {
      return json({ error: 'Internal error', detail: String(err?.message || err) }, 500, CORS);
    }
  },
};
