/**
 * Reads private/departments.csv and writes PBKDF2 password hashes to private/admin_passwords.sql.
 * Plaintext passwords from the sheet are NEVER written to the SQL file or committed.
 * Run: node scripts/seed-admin-passwords.js
 */
import { readFile, writeFile } from 'node:fs/promises';
import { hashPassword } from '../src/worker/auth.js';

const csv = await readFile('private/departments.csv', 'utf8').then((t) => t.trim().split(/\r?\n/));
const header = csv[0].split(',').map((h) => h.trim());
const esc = (v) => `'${String(v).replace(/'/g, "''")}'`;
const lines = ['-- PBKDF2 hashes seeded from private departments sheet — PRIVATE, do not commit.'];
let count = 0;
for (const line of csv.slice(1)) {
  const cols = line.split(',').map((c) => c.trim());
  const row = Object.fromEntries(header.map((h, i) => [h, cols[i] || '']));
  if (!row.HeadId || !row.password) continue;
  const hash = await hashPassword(row.password);
  lines.push(`UPDATE departments SET password_hash = ${esc(hash)} WHERE HeadId = ${esc(row.HeadId)};`);
  lines.push(`UPDATE employees SET password_hash = ${esc(hash)} WHERE employee_id = ${esc(row.HeadId)};`);
  count++;
}
await writeFile('private/admin_passwords.sql', lines.join('\n') + '\n');
console.log(`Seeded ${count} head password hashes -> private/admin_passwords.sql`);
