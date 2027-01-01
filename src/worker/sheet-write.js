/**
 * Two-way Google Sheet write-back for approved punch corrections.
 * Supports either:
 *   1) GOOGLE_SERVICE_ACCOUNT_JSON (Sheets API v4, recommended), or
 *   2) SHEET_WRITE_URL (+ optional SHEET_WRITE_TOKEN) Apps Script doPost bridge.
 * Operations are queued in sheet_write_queue and retried by the hourly Cron Trigger.
 */
// Sheet ID, gid and the numeric device-ID map come from Worker secrets (SHEET_ID, SHEET_GID, SHEET_NATIVE_MAP).
export const SHEET_TAB = 'ATTENDANCE_LOGS';
// Sheet stores these three people under numeric IDs (id_map). Write back the ID the sheet uses.
/** Parse the SHEET_NATIVE_MAP secret (JSON object: employee ID or name -> numeric device ID). */
export function parseNativeMap(env) {
  try { return JSON.parse(env.SHEET_NATIVE_MAP || '{}'); } catch { return {}; }
}

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));

/** Pure diff: turns approved IN/OUT pairs into concrete add/delete punch operations. */
export function buildOperations({ rawPunches = [], pairs = [], employeeId: empKey, name, date, toleranceSec = 120, nativeMap = {} }) {
  const employeeId = nativeMap[empKey] || empKey;
  const desired = [];
  for (const pr of pairs) {
    if (pr.in) desired.push({ time: String(pr.in).slice(11, 19), kind: 'IN', eventType: '38' });
    if (pr.out) desired.push({ time: String(pr.out).slice(11, 19), kind: 'OUT', eventType: '104' });
  }
  const secs = (t) => {
    const [h, m, s] = String(t || '00:00:00').split(':').map(Number);
    return h * 3600 + m * 60 + (s || 0);
  };
  const used = new Set();
  const add = [];
  for (const d of desired) {
    const match = rawPunches.find((p, i) => !used.has(i) && Math.abs(secs(String(p.date_time).slice(11, 19)) - secs(d.time)) <= toleranceSec);
    if (match) used.add(rawPunches.indexOf(match));
    else add.push({ employeeId, name, dateTime: `${date}T${d.time}+05:30`, verifyMode: 'MANUAL', deviceName: 'ADMIN_PANEL', eventType: d.eventType });
  }
  const remove = rawPunches.filter((p, i) => !used.has(i)).map((p) => ({ dateTime: p.date_time, eventType: p.event_type }));
  return { add, remove };
}

async function googleAccessToken(serviceJson) {
  const sa = JSON.parse(serviceJson);
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = b64url(enc.encode(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  })));
  const pem = sa.private_key.replace(/\\n/g, '\n');
  const key = await crypto.subtle.importKey('pkcs8', unb64(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = b64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${header}.${claim}`))));
  const assertion = `${header}.${claim}.${sig}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${assertion}`,
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error(`Google OAuth: ${data.error_description || data.error || res.status}`);
  return data.access_token;
}

async function writeViaSheetsApi(env, ops) {
  const SHEET_ID = env.SHEET_ID, SHEET_NUMERIC_ID = Number(env.SHEET_GID);
  if (!SHEET_ID || !env.SHEET_GID) throw new Error('SHEET_ID / SHEET_GID secrets are not set');
  const token = await googleAccessToken(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const h = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}`;
  const get = await fetch(`${base}/values/${encodeURIComponent(SHEET_TAB)}`, { headers: h });
  if (!get.ok) throw new Error(`Sheets read failed: ${get.status}`);
  const values = (await get.json()).values || [];

  const deleteIndices = [];
  for (const rem of ops.remove) {
    const idx = values.findIndex((r, i) => i > 0 && r[0] === ops.employeeId && r[2] === rem.dateTime);
    if (idx >= 0 && !deleteIndices.includes(idx)) deleteIndices.push(idx);
  }
  if (deleteIndices.length) {
    // Descending order so earlier indices stay valid
    const requests = deleteIndices.sort((a, b) => b - a).map((r) => ({
      deleteDimension: { range: { sheetId: SHEET_NUMERIC_ID, dimension: 'ROWS', startIndex: r, endIndex: r + 1 } },
    }));
    const del = await fetch(`${base}:batchUpdate`, { method: 'POST', headers: h, body: JSON.stringify({ requests }) });
    if (!del.ok) throw new Error(`Sheets delete failed: ${del.status} ${await del.text()}`);
  }
  if (ops.add.length) {
    const cellNum = (v) => (/^\d+$/.test(String(v ?? '')) ? Number(v) : (v ?? ''));
    const rows = ops.add.map((r) => [r.employeeId, r.name, r.dateTime, r.verifyMode, r.deviceName, cellNum(r.eventType)]);
    const app = await fetch(`${base}/values/${encodeURIComponent(SHEET_TAB)}:append?valueInputOption=RAW`, {
      method: 'POST', headers: h, body: JSON.stringify({ values: rows }),
    });
    if (!app.ok) throw new Error(`Sheets append failed: ${app.status} ${await app.text()}`);
  }
  return { deletedRows: deleteIndices.length, appendedRows: ops.add.length };
}

async function writeViaBridge(env, ops) {
  const h = { 'content-type': 'application/json' };
  if (env.SHEET_WRITE_TOKEN) h['x-write-token'] = env.SHEET_WRITE_TOKEN;
  const res = await fetch(env.SHEET_WRITE_URL, {
    method: 'POST', headers: h,
    body: JSON.stringify({ action: 'applyCorrection', ...ops }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Bridge failed: ${res.status} ${text.slice(0, 200)}`);
  return { bridge: true, response: text.slice(0, 200) };
}

export function hasWriteCredentials(env) {
  return !!(env.GOOGLE_SERVICE_ACCOUNT_JSON || env.SHEET_WRITE_URL);
}

export async function applySheetOperations(env, ops) {
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON) return writeViaSheetsApi(env, ops);
  if (env.SHEET_WRITE_URL) return writeViaBridge(env, ops);
  throw new Error('No Sheet write credentials configured (GOOGLE_SERVICE_ACCOUNT_JSON or SHEET_WRITE_URL)');
}

/** Flush pending write-back queue items. Returns summary for cron/admin status. */
export async function flushWriteQueue(env, limit = 20) {
  if (!hasWriteCredentials(env)) return { attempted: 0, done: 0, configured: false };
  const pending = await env.DB.prepare('SELECT * FROM sheet_write_queue WHERE status = ? ORDER BY id LIMIT ?').bind('pending', limit).all();
  let done = 0, failed = 0;
  for (const item of pending.results || []) {
    try {
      await applySheetOperations(env, JSON.parse(item.operations_json));
      await env.DB.prepare("UPDATE sheet_write_queue SET status='done', done_at=CURRENT_TIMESTAMP WHERE id=?").bind(item.id).run();
      await env.DB.prepare('UPDATE correction_requests SET sheet_synced=1, sheet_error=NULL WHERE id=?').bind(item.correction_id).run();
      done++;
    } catch (err) {
      await env.DB.prepare("UPDATE sheet_write_queue SET attempts=attempts+1, last_error=? WHERE id=?").bind(String(err?.message || err).slice(0, 400), item.id).run();
      await env.DB.prepare('UPDATE correction_requests SET sheet_error=? WHERE id=?').bind(String(err?.message || err).slice(0, 400), item.correction_id).run();
      failed++;
    }
  }
  return { attempted: (pending.results || []).length, done, failed, configured: true };
}


