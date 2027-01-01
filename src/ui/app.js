const $ = (id) => document.getElementById(id);
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const DAYS = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const pad = (n) => String(n).padStart(2, '0');
// ---------- Loading feedback: animated bar + expected time (learned from past runs) ----------
// Accepts 'HH:MM', 'HH:MM:SS' or a full ISO timestamp
const hmOf = (v) => { const s = String(v || ''); return /^\d{2}:\d{2}/.test(s) && s.length <= 8 ? s.slice(0, 5) : s.slice(11, 16); };
const DEFAULT_EST = { '/api/performance': 6000, '/api/employee': 2000, '/api/dashboard': 1500, '/api/day': 800, '/api/review-request': 1500 };
const LOAD_LABEL = { '/api/performance': 'Calculating ranking', '/api/employee': 'Calculating attendance', '/api/dashboard': 'Loading dashboard', '/api/day': 'Loading day', '/api/login': 'Signing in', '/api/review-request': 'Sending request', '/api/corrections': 'Saving', '/api/flush-writeback': 'Writing to Sheet' };
const estKey = (p) => `hv_est:${p.split('?')[0]}`;
const estFor = (p) => Number(localStorage.getItem(estKey(p))) || DEFAULT_EST[p.split('?')[0]] || 2000;
const learn = (p, ms) => { const k = estKey(p); const old = Number(localStorage.getItem(k)) || ms; localStorage.setItem(k, String(Math.round(old * 0.6 + ms * 0.4))); };
let loadingCount = 0, loadTimer = null, loadTick = null;
function ensureLoader() {
  let el = document.getElementById('loadBar');
  if (!el) {
    el = document.createElement('div');
    el.id = 'loadBar'; el.className = 'load-bar'; el.hidden = true;
    el.innerHTML = '<div class="load-track"><div class="load-fill"></div></div><div class="load-text"><span class="spinner"></span><span id="loadLabel"></span></div>';
    document.body.appendChild(el);
  }
  return el;
}
function startLoading(path) {
  loadingCount++;
  const el = ensureLoader();
  const label = LOAD_LABEL[path.split('?')[0]] || 'Loading';
  const est = estFor(path), t0 = performance.now();
  clearTimeout(loadTimer);
  loadTimer = setTimeout(() => {
    el.hidden = false;
    clearInterval(loadTick);
    loadTick = setInterval(() => {
      const el2 = (performance.now() - t0) / 1000, rem = Math.max(0, est / 1000 - el2);
      document.getElementById('loadLabel').textContent = `${label}… ${rem > 0.2 ? `about ${rem.toFixed(0) || 1}s left` : 'almost done'} (${el2.toFixed(1)}s)`;
    }, 200);
  }, 250);
  return { t0, path };
}
function endLoading({ t0, path }) {
  learn(path, performance.now() - t0);
  loadingCount = Math.max(0, loadingCount - 1);
  if (loadingCount === 0) { clearTimeout(loadTimer); clearInterval(loadTick); const el = document.getElementById('loadBar'); if (el) el.hidden = true; }
}
const api = async (path, opts = {}) => {
  const h = startLoading(path);
  try {
    const res = await fetch(path.replace(/^\//, ''), { headers: { 'content-type': 'application/json' }, ...opts });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  } finally { endLoading(h); }
};
const fmtMin = (m) => `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
const badgeClass = (s) => (['PRESENT','OVERTIME'].includes(s) ? 'good' : s === 'ABSENT' ? 'bad' : 'warn');

let employees = [];
let selectedEmp = '';
let year = 2026, month = 12;
let activeTab = 'overview';
let activeFilter = null;
let currentDays = [], currentSummary = null;
let selectedHolidays = new Set();
let calYear = 2026, calMonth = 12;
let dragMoved = false;

const CARDS = [
  { key: 'present', label: 'Working Days', tone: '#34d399', glow: 'rgba(52,211,153,.22)', value: (s) => s.workingDays, hint: (s) => `${s.presentDays} present`, match: (d) => !['ABSENT','REVIEW'].includes(d.status) },
  { key: 'late', label: 'Late Days', tone: '#f87171', glow: 'rgba(248,113,113,.22)', value: (s) => s.lateDays, hint: (s) => `${s.presentPercent}% present`, match: (d) => d.lateMinutes > 0 },
  { key: 'early', label: 'Early Days', tone: '#fbbf24', glow: 'rgba(251,191,36,.22)', value: (s) => s.earlyDays, hint: () => 'Left before rule', match: (d) => d.earlyMinutes > 0 },
  { key: 'ot', label: 'Overtime Days', tone: '#38bdf8', glow: 'rgba(56,189,248,.22)', value: (s) => s.overtimeDays, hint: (s) => `${s.approvedOtHours}h approved`, match: (d) => d.otEligible },
  { key: 'review', label: 'Needs Review', tone: '#fb923c', glow: 'rgba(251,146,60,.22)', value: (s) => s.reviewDays, hint: () => 'Unclear punches', match: (d) => d.needsReview },
  { key: 'leave', label: 'Leave Days', tone: '#a78bfa', glow: 'rgba(167,139,250,.22)', value: (s) => s.leaveDays || 0, hint: () => 'Approved leave', match: (d) => d.status === 'LEAVE' },
  { key: 'absent', label: 'Absent', tone: '#f87171', glow: 'rgba(248,113,113,.18)', value: (s) => s.absentDays, hint: () => 'No punches', match: (d) => d.status === 'ABSENT' },
  { key: 'halfDays', label: 'Half Days', tone: '#34d399', glow: 'rgba(52,211,153,.18)', value: (s) => s.halfDays || 0, hint: (s) => `Tolerance used ${s.halfDayToleranceUsed || 0}/2 this month`, match: (d) => d.status === 'HALF_DAY' },
  { key: 'hoursDays', label: 'Hours-Based Days', tone: '#38bdf8', glow: 'rgba(56,189,248,.18)', value: (s) => Number(s.hoursDays || 0).toFixed(2), hint: () => 'Actual hours ÷ net working hours', match: (d) => (d.workedMinutes || 0) > 0 },
  { key: 'dutyDays', label: 'Proper Duty Days', tone: '#a78bfa', glow: 'rgba(167,139,250,.18)', value: (s) => s.dutyDays || 0, hint: () => 'Working days in this period', match: (d) => !String(d.status).startsWith('OFF_DAY') && d.status !== 'LEAVE' },
  { key: 'avg', label: 'Avg Worked', tone: '#38bdf8', glow: 'rgba(56,189,248,.18)', value: (s) => s.avgWorkedHours, suffix: 'h/d', hint: () => 'Per present day', match: () => true },
];

function animateNumber(el, target, suffix = '') {
  const from = Number(el.dataset.val || 0);
  el.dataset.val = target;
  const dec = Number.isInteger(target) ? 0 : 1;
  const t0 = performance.now();
  const tick = (now) => {
    const t = Math.min(1, (now - t0) / 480);
    el.textContent = `${(from + (target - from) * (1 - Math.pow(1 - t, 3))).toFixed(dec)}${suffix || ''}`;
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function periodQuery() {
  return $('perfModeSelect').value === 'year' ? `year=${year}` : `month=${year}-${pad(month)}`;
}

// Which global controls are meaningful on each tab
const TAB_SCOPE = {
  overview: { emp: true, period: true },
  performance: { emp: false, period: true },
  leave: { emp: false, period: true },
  rules: { emp: false, period: false },
  holidays: { emp: false, period: false },
  special: { emp: false, period: false },
  reviews: { emp: false, period: false },
};
function syncPeriodVisibility() {
  const scope = TAB_SCOPE[activeTab] || { emp: false, period: false };
  $('empLabel').hidden = !scope.emp;
  $('periodLabel').hidden = !scope.period;
  $('yearLabel').hidden = !scope.period;
  $('monthLabel').hidden = !scope.period || $('perfModeSelect').value === 'year';
}

// ---------- Theme ----------
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('hv_theme', t);
  $('themeBtn').textContent = t === 'light' ? '🌙 Dark' : '☀️ Light';
}
$('themeBtn').onclick = () => applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
applyTheme(localStorage.getItem('hv_theme') === 'light' ? 'light' : 'dark');

async function login(e) {
  e.preventDefault();
  $('loginError').hidden = true;
  try {
    await api('/api/login', { method: 'POST', body: JSON.stringify({ employeeId: $('employeeId').value, password: $('password').value || undefined }) });
    await boot();
  } catch (err) { $('loginError').textContent = err.message; $('loginError').hidden = false; }
}

async function boot() {
  const me = await api('/api/me');
  $('loginView').hidden = true; $('appView').hidden = false;
  $('adminName').textContent = me.user.name;
  $('adminMeta').textContent = `${me.user.employee_id} · ${me.user.department || 'Admin'} · ${me.user.role}`;
  $('adminAvatar').textContent = me.user.name.split(' ').map((x) => x[0]).slice(0, 2).join('').toUpperCase();
  $('pwLabel').hidden = !me.passwordRequired;
  const status = await api('/api/status');
  const maxDate = status.sync?.last_sync_at ? null : null;
  const emps = await api('/api/employees');
  employees = emps.employees;
  const opts = employees.map((e) => `<option value="${e.employee_id}">${e.name} (${e.employee_id})</option>`).join('');
  ['employeeSelect','ruleEmployee','specialEmployee','leaveEmployee'].forEach((id) => { $(id).innerHTML = opts; });
  selectedEmp = employees[0]?.employee_id || '';
  $('employeeSelect').value = selectedEmp;
  // Default to latest data month from D1 via overview probe
  const probe = await api('/api/employee?employeeId=' + encodeURIComponent(selectedEmp));
  if (probe.range?.period) {
    if (probe.range.type === 'year') { year = Number(probe.range.period); month = 12; }
    else { [year, month] = probe.range.period.split('-').map(Number); }
  }
  $('yearSelect').innerHTML = Array.from({ length: 2024 }, (_, i) => 2024 + i).map((y) => `<option value="${y}">${y}</option>`).join('');
  $('monthSelect').innerHTML = MONTHS.map((m, i) => `<option value="${i + 1}">${m}</option>`).join('');
  $('yearSelect').value = String(year);
  $('monthSelect').value = String(month);
  calYear = year; calMonth = month;
  $('specialWeekday').innerHTML = DAYS.map((d, i) => `<option value="${i}">${d}</option>`).join('');
  // Weekly off checkboxes
  $('weeklyOffBoxes').innerHTML = DAYS.map((d, i) =>
    `<label><input type="checkbox" class="off-day" value="${i}" ${i === 0 ? 'checked' : ''}/> ${d}</label>`).join('');
  syncPeriodVisibility();
  await refreshStatus();
  await loadTab(activeTab);
}

async function refreshStatus() {
  const s = await api('/api/status');
  $('reviewBadge').textContent = s.pendingReviews || 0;
  $('reviewBadge').hidden = !(s.pendingReviews > 0);
  $('statusLine').textContent = `Sync: ${s.sync?.last_sync_at ? new Date(s.sync.last_sync_at).toLocaleString() : '—'} · Sheet write-back: ${s.writeBackConfigured ? 'ON' : 'pending credentials'}`;
}

function renderCards(s) {
  $('cards').innerHTML = CARDS.map((def, i) =>
    `<div class="stat" data-key="${def.key}" style="--i:${i};--tone:${def.tone};--glow:${def.glow}">
      <div class="lbl">${def.label}</div><div class="num">0</div>
      <div class="sub">${def.hint(s)}</div>
    </div>`).join('');
  $('cards').querySelectorAll('.stat').forEach((el, i) => {
    const def = CARDS[i];
    animateNumber(el.querySelector('.num'), def.value(s), def.suffix);
    const toggle = () => { activeFilter = activeFilter === def.key ? null : def.key; renderCards(s); renderReport(); };
    el.addEventListener('click', () => { if (!dragMoved) toggle(); });
  });
  $('filterChip').hidden = !activeFilter;
  if (activeFilter) {
    const def = CARDS.find((c) => c.key === activeFilter);
    $('filterChip').innerHTML = `Showing: <strong>${def.label}</strong> <button type="button" id="clearF">Clear ×</button>`;
    $('clearF').onclick = () => { activeFilter = null; renderCards(s); renderReport(); };
  }
}

function renderReport() {
  const def = CARDS.find((c) => c.key === activeFilter);
  const days = def ? currentDays.filter(def.match) : currentDays;
  $('reportMeta').textContent = `(${days.length} days · ${selectedEmp})`;
  $('reportBody').innerHTML = days.map((d) => `
    <tr><td>${d.date}</td><td><span class="badge ${badgeClass(d.status)}">${d.status}</span></td>
      <td>${d.firstIn || '—'}</td><td>${d.lastOut || '—'}</td><td>${fmtMin(d.workedMinutes)}</td>
      <td>${d.lateMinutes ? `${d.lateMinutes}m` : '—'}</td><td>${d.earlyMinutes ? `${d.earlyMinutes}m` : '—'}</td>
      <td>${d.otMinutes ? fmtMin(d.otMinutes) : '—'}</td><td class="muted small">${d.ruleSource || ''}</td>
      <td><button type="button" data-date="${d.date}">View</button></td></tr>`).join('') || '<tr><td colspan="10" class="muted">No records.</td></tr>';
  $('reportBody').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => showDay(b.dataset.date)));
}

async function showDay(date) {
  const day = currentDays.find((d) => d.date === date);
  if (!day) return;
  $('dayDetail').hidden = false;
  $('detailDate').textContent = date;
  $('timeline').innerHTML = (day.pairs || []).map((p, i) => `<div class="punch">Pair ${i + 1}: ${String(p.in).slice(11, 19)} → ${String(p.out).slice(11, 19)} (${p.minutes}m)</div>`).join('')
    + `<div class="punch muted">Flags: ${(day.flags || []).join(', ') || 'none'} · Rule: ${day.ruleSource}</div>`;
  $('dayDetail').scrollIntoView({ behavior: 'smooth' });
}

async function loadOverview() {
  const data = await api(`/api/employee?employeeId=${encodeURIComponent(selectedEmp)}&${periodQuery()}`);
  currentDays = data.days; currentSummary = data.summary;
  renderCards(data.summary);
  renderReport();
}

async function loadRules() {
  const [rules, emps] = await Promise.all([api('/api/rules'), api('/api/employees')]);
  const nameById = Object.fromEntries(emps.employees.map((e) => [e.employee_id, e.name]));
  const DAYS_SHORT = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  $('rulesBody').innerHTML = rules.rules.map((r) => `<tr>
    <td>${r.employee_id}</td><td>${nameById[r.employee_id] || ''}</td><td>${r.punch_in}</td><td>${r.punch_out}</td>
    <td>${r.tolerance_mode === 'window' ? `${r.window_start}–${r.window_end}` : `${r.tolerance_minutes} min`}</td>
    <td>${r.lunch_minutes == null ? 'Auto' : `${r.lunch_minutes} min`} @ ${r.lunch_start || '13:00'}</td>
    <td>${JSON.parse(r.weekly_off_json || '[0]').map((d) => DAYS_SHORT[d]).join(', ')}</td>
    <td><button data-edit="${r.employee_id}">Edit</button> <button data-del="${r.employee_id}">Remove</button></td></tr>`).join('')
    || '<tr><td colspan="7" class="muted">No custom rules — default 10:00–19:00, 15 min grace, Sunday off.</td></tr>';
  $('rulesBody').querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => fillRule(rules.rules.find((r) => r.employee_id === b.dataset.edit)));
  $('rulesBody').querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
    await api(`/api/rules?employeeId=${encodeURIComponent(b.dataset.del)}`, { method: 'DELETE' }); await loadRules();
  });
}

function fillRule(r) {
  $('ruleEmployee').value = r.employee_id;
  $('ruleIn').value = r.punch_in; $('ruleOut').value = r.punch_out;
  $('ruleMode').value = r.tolerance_mode;
  $('ruleTolerance').value = r.tolerance_minutes; $('ruleUnit').value = 'min';
  $('ruleWinStart').value = r.window_start || '09:45'; $('ruleWinEnd').value = r.window_end || '10:15';
  if (r.lunch_minutes == null) $('ruleLunch').value = 'auto';
  else if ([0, 30, 60].includes(Number(r.lunch_minutes))) $('ruleLunch').value = String(r.lunch_minutes);
  else { $('ruleLunch').value = 'custom'; $('ruleLunchMin').value = r.lunch_minutes; }
  $('ruleLunchStart').value = r.lunch_start || '14:00'; $('ruleLunchTo').value = '';
  syncLunch();
  const off = JSON.parse(r.weekly_off_json || '[0]');
  document.querySelectorAll('.off-day').forEach((cb) => { cb.checked = off.includes(Number(cb.value)); });
  syncRuleMode();
}

function syncRuleMode() {
  const win = $('ruleMode').value === 'window';
  $('durLabel').hidden = win; $('winStartLabel').hidden = !win; $('winEndLabel').hidden = !win;
}

async function loadHolidays() {
  const data = await api('/api/holidays');
  const map = Object.fromEntries(data.holidays.map((h) => [h.date, h.name]));
  $('calTitle').textContent = `${MONTHS[calMonth - 1]} ${calYear}`;
  const firstDay = new Date(Date.UTC(calYear, calMonth - 1, 1)).getUTCDay();
  const last = new Date(Date.UTC(calYear, calMonth, 0)).getUTCDate();
  let html = DAYS.map((d) => `<div class="cal-head">${d}</div>`).join('');
  for (let i = 0; i < firstDay; i++) html += '<div class="cal-day empty"></div>';
  for (let d = 1; d <= last; d++) {
    const iso = `${calYear}-${pad(calMonth)}-${pad(d)}`;
    const cls = ['cal-day', map[iso] ? 'holiday' : '', selectedHolidays.has(iso) ? 'selected' : ''].join(' ');
    html += `<div class="${cls}" data-date="${iso}">${d}${map[iso] ? `<small>${map[iso]}</small>` : ''}</div>`;
  }
  $('calendar').innerHTML = html;
  $('calendar').querySelectorAll('[data-date]').forEach((el) => el.onclick = () => {
    const d = el.dataset.date;
    if (selectedHolidays.has(d)) selectedHolidays.delete(d); else selectedHolidays.add(d);
    loadHolidays();
  });
  $('selectedDates').textContent = selectedHolidays.size ? `Selected: ${[...selectedHolidays].sort().join(', ')}` : 'Click dates to select holidays.';
  await renderHolidayList();
}

async function renderHolidayList() {
  const data = await api('/api/holidays');
  const yr = String(calYear);
  $('hYear').textContent = yr;
  const rows = data.holidays.filter((h) => h.date.startsWith(yr));
  $('holidayListBody').innerHTML = rows.map((h) => {
    const dow = DAYS[new Date(h.date + 'T00:00:00Z').getUTCDay()];
    return `<tr><td>${h.date}</td><td>${dow}</td><td>${h.name}</td><td><button data-hdel="${h.date}">Remove</button></td></tr>`;
  }).join('') || `<tr><td colspan="4" class="muted">No holidays saved for ${yr}.</td></tr>`;
  $('holidayListBody').querySelectorAll('[data-hdel]').forEach((b) => b.onclick = async () => {
    await api(`/api/holidays?date=${b.dataset.hdel}`, { method: 'DELETE' }); await loadHolidays();
  });
}

// ---- Bulk add by range ----
async function addRange(ranges) {
  const res = await api('/api/holidays/ranges', { method: 'POST', body: JSON.stringify({ ranges }) });
  await loadHolidays();
  return res;
}
$('addRangeBtn').onclick = async () => {
  if (!$('rangeName').value || !$('rangeStart').value) { alert('Festival name aur start date bharo.'); return; }
  const res = await addRange([{ name: $('rangeName').value, start: $('rangeStart').value, end: $('rangeEnd').value || $('rangeStart').value }]);
  alert(`Saved ${res.days} day(s).`);
  $('rangeName').value = ''; $('rangeStart').value = ''; $('rangeEnd').value = '';
};

// ---- Excel / CSV upload ----
const HEAD = {
  name: ['festival', 'name', 'holiday', 'त्योहार', 'त्योहार (festival)'],
  start: ['start date', 'start', 'from', 'शुरू होने की तारीख (दिन)', 'शुरू होने की तारीख'],
  end: ['end date', 'end', 'to', 'समाप्त होने की तारीख (दिन)', 'समाप्त होने की तारीख'],
};
const MONTHS_EN = { jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12,
  january:1,february:2,march:3,april:4,june:6,july:7,august:8,september:9,october:10,november:11,december:12 };
function toIso(v) {
  if (v === null || v === undefined || v === '') return '';
  if (v instanceof Date && !isNaN(v)) return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  if (typeof v === 'number') { const d = new Date(Math.round((v - 25569) * 86400 * 1000)); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
  const str = String(v).trim();
  let m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/); if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  m = str.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/); if (m) return `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`;
  m = str.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/); if (m && MONTHS_EN[m[2].toLowerCase()]) return `${m[3]}-${pad(MONTHS_EN[m[2].toLowerCase()])}-${pad(+m[1])}`;
  return '';
}
function findCol(headers, keys) {
  const h = headers.map((x) => String(x || '').trim().toLowerCase());
  for (const k of keys) { const i = h.findIndex((x) => x === k.toLowerCase() || x.startsWith(k.toLowerCase())); if (i >= 0) return i; }
  return -1;
}
$('uploadHolidayBtn').onclick = async () => {
  const file = $('holidayFile').files[0];
  if (!file) { alert('Pehle Excel/CSV file choose karo.'); return; }
  if (typeof XLSX === 'undefined') { alert('Excel library load nahi hui (internet check karo). CSV upload try karo.'); return; }
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' });
  const headers = rows[0] || [];
  const ci = { name: findCol(headers, HEAD.name), start: findCol(headers, HEAD.start), end: findCol(headers, HEAD.end) };
  if (ci.name < 0 || ci.start < 0) { alert('Columns nahi mile. Header me Festival, Start Date, End Date hona chahiye.'); return; }
  const ranges = [], rejected = [];
  for (const r of rows.slice(1)) {
    const name = String(r[ci.name] || '').trim();
    if (!name && !r[ci.start]) continue;
    const start = toIso(r[ci.start]);
    const end = ci.end >= 0 ? toIso(r[ci.end]) : '';
    if (!name || !start) { rejected.push(name || '(no name)'); continue; }
    ranges.push({ name, start, end: end || start });
  }
  if (!ranges.length) { alert('Koi valid row nahi mili.'); return; }
  if (!confirm(`${ranges.length} holiday range(s) save karne hain. Aage badhein?`)) return;
  const res = await addRange(ranges);
  alert(`Saved ${res.days} day(s) from ${res.ranges} row(s).` + (rejected.length ? `\nSkipped: ${rejected.join(', ')}` : ''));
  $('holidayFile').value = '';
};

$('sampleHolidayBtn').onclick = () => {
  const csv = 'Festival,Start Date,End Date\n' +
    'Republic Day,2027-01-26,2027-01-26\n' +
    'Holi Holidays,2027-03-03,2027-03-06\n' +
    'Diwali Holidays,2027-11-07,2027-11-10\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = 'holidays_sample.csv';
  a.click();
};

async function loadSpecials() {
  const [data, emps] = await Promise.all([api('/api/special-timings'), api('/api/employees')]);
  const nameById = Object.fromEntries(emps.employees.map((e) => [e.employee_id, e.name]));
  $('specialsBody').innerHTML = data.specials.map((s) => `<tr>
    <td>${s.employee_id}</td><td>${nameById[s.employee_id] || ''}</td>
    <td>${s.match_type === 'weekday' ? DAYS[s.weekday] : s.specific_date}</td>
    <td>${s.punch_in}</td><td>${s.punch_out}</td>
    <td><button data-del="${s.id}">Delete</button></td></tr>`).join('')
    || '<tr><td colspan="6" class="muted">No special timings.</td></tr>';
  $('specialsBody').querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
    await api(`/api/special-timings?id=${b.dataset.del}`, { method: 'DELETE' }); await loadSpecials();
  });
}

async function loadReviews() {
  const data = await api(`/api/reviews?status=${$('reviewFilter').value}`);
  $('reviewsList').innerHTML = data.reviews.map((r) => `
    <div class="review-item">
      <h3>${r.employee_name} (${r.employee_id}) · ${r.work_date} <span class="badge ${r.status === 'approved' ? 'good' : r.status === 'rejected' ? 'bad' : 'warn'}">${r.status}</span>
      ${r.sheet_synced ? '<span class="badge good">Sheet synced</span>' : ''}</h3>
      <p class="muted small">Reason: ${r.reason || '—'} ${r.sheet_error ? `<br>Sheet error: ${r.sheet_error}` : ''}</p>
      <div id="pairs-${r.id}">
        ${(r.requestedPairs || []).map((p, i) => `<div class="pair-row">Pair ${i + 1}
          <input data-r="${r.id}" data-i="${i}" data-k="in" value="${String(p.in || '').slice(11, 16)}" />
          → <input data-r="${r.id}" data-i="${i}" data-k="out" value="${String(p.out || '').slice(11, 16)}" /></div>`).join('')}
      </div>
      ${r.status === 'pending' ? `<div class="inline"><button class="primary" data-approve="${r.id}">Approve &amp; Sync Sheet</button><button data-reject="${r.id}">Reject</button></div>` : ''}
    </div>`).join('') || '<p class="muted">No review requests in this view.</p>';
  $('reviewsList').querySelectorAll('[data-approve]').forEach((b) => b.onclick = async () => {
    const id = b.dataset.approve;
    const inputs = [...$('reviewsList').querySelectorAll(`input[data-r="${id}"]`)];
    const grouped = {};
    for (const inp of inputs) {
      const i = inp.dataset.i;
      grouped[i] = grouped[i] || {};
      grouped[i][inp.dataset.k] = `${rDate(id)}T${inp.value}:00+05:30`;
    }
    const pairs = Object.keys(grouped).sort().map((k) => grouped[k]);
    const res = await api(`/api/reviews/${id}/approve`, { method: 'POST', body: JSON.stringify({ pairs }) });
    alert(res.writeBack?.queued ? (res.writeBack.configured ? 'Approved & Sheet write-back attempted.' : 'Approved in D1. Sheet write-back queued (add credentials to sync).') : 'Approved.');
    await loadReviews(); await refreshStatus();
  });
  $('reviewsList').querySelectorAll('[data-reject]').forEach((b) => b.onclick = async () => {
    await api(`/api/reviews/${b.dataset.reject}/reject`, { method: 'POST', body: '{}' }); await loadReviews(); await refreshStatus();
  });
}
function rDate(id) {
  const el = $('reviewsList').querySelector(`[data-approve="${id}"]`);
  const item = el?.closest('.review-item')?.querySelector('h3')?.textContent || '';
  const m = item.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  return m ? m[1] : '2026-01-01';
}

async function loadPerformance(force = false) {
  const data = await api(`/api/performance?${periodQuery()}${force ? '&refresh=1' : ''}`);
  $('perfMeta').textContent = `(${data.range.period})`;
  if (data.formula) $('formulaSteps').innerHTML = data.formula.steps.map((t) => `<li>${t}</li>`).join('');
  $('perfBody').innerHTML = data.rows.map((r) => `<tr class="perf-row" data-emp="${r.employee_id}" title="Open full personal dashboard">
    <td><strong>#${r.rank}</strong></td><td>${r.employee_id}</td><td>${r.name}</td><td>${r.department_id || '—'}</td>
    <td>${r.workingDays}</td><td>${r.presentDays}</td><td>${r.leaveDays}</td>
    <td>${r.attendance}%</td><td>${r.punctuality}%</td><td>${r.efficiency}%</td>
    <td>${r.kpi}</td><td><strong>${r.finalScore}</strong></td></tr>`).join('');
  $('perfBody').querySelectorAll('.perf-row').forEach((tr) => tr.onclick = () => openPersonal(tr.dataset.emp));
}

// Open the full personal dashboard (same cards/report as Overview) for one employee
async function openPersonal(empId) {
  selectedEmp = empId;
  $('employeeSelect').value = empId;
  await loadTab('overview');
  $('tab-overview').scrollIntoView({ behavior: 'smooth' });
}

async function loadLeave() {
  const data = await api(`/api/leave?${periodQuery()}`);
  const nameById = Object.fromEntries(employees.map((e) => [e.employee_id, e.name]));
  $('leaveBody').innerHTML = data.leaves.map((l) => `<tr>
    <td>${l.employee_id} · ${nameById[l.employee_id] || ''}</td><td>${l.work_date}</td>
    <td>${l.leave_type}</td><td>${l.marked_by || '—'}</td><td>${l.reason || '—'}</td>
    <td><button data-del="${l.employee_id}|${l.work_date}">Remove</button></td></tr>`).join('')
    || '<tr><td colspan="6" class="muted">No leave days in this period.</td></tr>';
  $('leaveBody').querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
    const [employeeId, date] = b.dataset.del.split('|');
    await api(`/api/leave?employeeId=${employeeId}&date=${date}`, { method: 'DELETE' }); await loadLeave();
  });
}

async function loadTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach((p) => { p.hidden = p.id !== `tab-${tab}`; });
  syncPeriodVisibility();
  if (tab === 'overview') await loadOverview();
  else if (tab === 'rules') await loadRules();
  else if (tab === 'holidays') await loadHolidays();
  else if (tab === 'special') await loadSpecials();
  else if (tab === 'reviews') { await loadReviews(); await refreshStatus(); }
  else if (tab === 'performance') await loadPerformance();
  else if (tab === 'leave') await loadLeave();
}

// ---------- Wiring ----------
$('loginForm').addEventListener('submit', login);
$('logoutBtn').onclick = async () => { await api('/api/logout', { method: 'POST' }); location.reload(); };
$('refreshBtn').onclick = async () => { await refreshStatus(); await loadTab(activeTab); };
$('tabs').querySelectorAll('button').forEach((b) => b.onclick = () => loadTab(b.dataset.tab));
$('employeeSelect').onchange = (e) => { selectedEmp = e.target.value; if (activeTab === 'overview') loadOverview(); };
$('yearSelect').onchange = (e) => { year = Number(e.target.value); calYear = year; loadTab(activeTab); };
$('monthSelect').onchange = (e) => { month = Number(e.target.value); calMonth = month; loadTab(activeTab); };
$('perfModeSelect').onchange = () => { syncPeriodVisibility(); loadTab(activeTab); };

$('ruleMode').onchange = syncRuleMode;
$('ruleLunch').onchange = syncLunch;
function syncLunch() {
  const custom = $('ruleLunch').value === 'custom';
  $('lunchCustomLabel').hidden = !custom; $('lunchToLabel').hidden = !custom;
}
/** Custom: a 'Lunch To' time gives the length (To − From); otherwise the minutes box is used. */
function lunchMinutesFromForm() {
  const mode = $('ruleLunch').value;
  if (mode === 'auto') return null;
  if (mode !== 'custom') return Number(mode);
  const from = $('ruleLunchStart').value, to = $('ruleLunchTo').value;
  if (from && to) {
    const [fh, fm] = from.split(':').map(Number), [th, tm] = to.split(':').map(Number);
    const diff = (th * 60 + tm) - (fh * 60 + fm);
    if (diff <= 0) throw new Error('Lunch To must be after Lunch From');
    return diff;
  }
  return Number($('ruleLunchMin').value);
}
$('saveRuleBtn').onclick = async () => {
  const toleranceMinutes = $('ruleUnit').value === 'hour' ? Number($('ruleTolerance').value) * 60 : Number($('ruleTolerance').value);
  let lunchMin;
  try { lunchMin = lunchMinutesFromForm(); } catch (e) { alert(e.message); return; }
  await api('/api/rules', { method: 'POST', body: JSON.stringify({
    employeeId: $('ruleEmployee').value, punchIn: $('ruleIn').value, punchOut: $('ruleOut').value,
    toleranceMode: $('ruleMode').value, toleranceMinutes,
    windowStart: $('ruleWinStart').value, windowEnd: $('ruleWinEnd').value,
    lunchMinutes: lunchMin,
    lunchStart: $('ruleLunchStart').value || '14:00',
    weeklyOff: [...document.querySelectorAll('.off-day:checked')].map((c) => Number(c.value)),
  }) });
  alert('Rule saved.'); await loadRules();
};
$('deleteRuleBtn').onclick = async () => {
  await api(`/api/rules?employeeId=${encodeURIComponent($('ruleEmployee').value)}`, { method: 'DELETE' });
  alert('Rule removed.'); await loadRules();
};

$('calPrev').onclick = () => { calMonth--; if (calMonth < 1) { calMonth = 12; calYear--; } loadHolidays(); };
$('calNext').onclick = () => { calMonth++; if (calMonth > 12) { calMonth = 1; calYear++; } loadHolidays(); };
$('saveHolidaysBtn').onclick = async () => {
  if (!selectedHolidays.size) { alert('Select at least one date.'); return; }
  await api('/api/holidays', { method: 'POST', body: JSON.stringify({ dates: [...selectedHolidays], name: $('holidayName').value || 'Holiday' }) });
  selectedHolidays.clear(); $('holidayName').value = ''; await loadHolidays();
};
$('clearHolidaysBtn').onclick = async () => { if (!confirm('Clear all holidays?')) return; await api('/api/holidays', { method: 'DELETE' }); await loadHolidays(); };

$('specialType').onchange = () => {
  const date = $('specialType').value === 'date';
  $('specialWeekdayLabel').hidden = date; $('specialDateLabel').hidden = !date;
};
$('saveSpecialBtn').onclick = async () => {
  await api('/api/special-timings', { method: 'POST', body: JSON.stringify({
    employeeId: $('specialEmployee').value, matchType: $('specialType').value,
    weekday: $('specialWeekday').value, specificDate: $('specialDate').value,
    punchIn: $('specialIn').value, punchOut: $('specialOut').value,
  }) });
  alert('Special timing added.'); await loadSpecials();
};
$('reviewFilter').onchange = loadReviews;
$('flushBtn').onclick = async () => { alert(JSON.stringify(await api('/api/flush-writeback', { method: 'POST', body: '{}' }))); await loadReviews(); };
$('perfRefreshBtn').onclick = () => loadPerformance(true);
$('saveLeaveBtn').onclick = async () => {
  if (!$('leaveDate').value) { alert('Pick a date.'); return; }
  await api('/api/leave', { method: 'POST', body: JSON.stringify({
    employeeId: $('leaveEmployee').value, date: $('leaveDate').value,
    leaveType: $('leaveType').value, reason: $('leaveReason').value,
  }) });
  $('leaveReason').value = ''; await loadLeave(); await loadPerformance(true);
};

// Carousel drag
const cardsEl = $('cards');
cardsEl.addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch') return; dragStart = e.clientX; dragLeft = cardsEl.scrollLeft; dragMoved = false; cardsEl.classList.add('dragging'); });
let dragStart = 0, dragLeft = 0;
window.addEventListener('pointermove', (e) => { if (!cardsEl.classList.contains('dragging')) return; const dx = e.clientX - dragStart; if (Math.abs(dx) > 6) dragMoved = true; cardsEl.scrollLeft = dragLeft - dx; });
window.addEventListener('pointerup', () => { if (!cardsEl.classList.contains('dragging')) return; cardsEl.classList.remove('dragging'); setTimeout(() => { dragMoved = false; }, 60); });
$('cardsPrev').onclick = () => cardsEl.scrollBy({ left: -450, behavior: 'smooth' });
$('cardsNext').onclick = () => cardsEl.scrollBy({ left: 450, behavior: 'smooth' });
