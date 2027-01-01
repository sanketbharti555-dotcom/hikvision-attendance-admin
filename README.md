# Hidden Vision — Admin Web Application

New admin-side application for Hidden Vision attendance. Public code, private data.

- **New Worker:** `hidden-vision-admin` (Cloudflare Pages/Workers + static edge UI).
- **Same private D1:** `attendance-db` — shared with the employee app, single source of truth.
- **Live auto-sync:** the employee app's hourly Cron keeps `raw_punches` / `daily_attendance`
  fresh from Google Sheet `ATTENDANCE_LOGS`. This app adds rule-aware views and
  **two-way correction write-back** to the Sheet.

## Features (English UI)

- **Admin login** via Departments `HeadId` + `user_id`/`password`; password bypass is ON
  by default (`ADMIN_PASSWORD_REQUIRED=false`), toggle to `true` to enforce passwords.
- **Active employees only** — resigned accounts are blocked from both apps.
- **Attendance Rules:** per-employee Punch In / Punch Out, Weekly Off, and tolerance set
  either as a **duration** (30 min / 1 hour) or a **time window** (e.g. 09:30–10:30).
  Late/early minutes auto-calculate against the effective rule.
- **Holiday Calendar:** click dates; holidays are excluded from working days and carry no
  late/early penalty.
- **Special Timing:** weekday or specific-date overrides (e.g. Sunday 09:00–14:00, or
  3 days one schedule / 4 days another); higher priority than default rules.
- **Review Queue:** employee-submitted punch corrections; admin edits/approves/rejects.
  Approval updates D1 immediately and queues a **same-format write-back** to
  `ATTENDANCE_LOGS` (add missing punch / remove accidental punch), retried hourly by Cron.
- **Performance & Ranking:** Monthly + Yearly ranking of all active employees
  (Working Days, Present, Leave, Attendance %, Punctuality %, Efficiency %, KPI, Final Score, Rank).
- **Leave:** approved leave days excluded from absence and counted in performance.

Intentionally omitted: *Update Attendance* and *Update Register* — replaced by hourly auto-sync.

## Setup

```bash
npm test
npm i -g wrangler
wrangler d1 execute attendance-db --remote --file=scripts/sql/admin_schema.sql
wrangler secret put JWT_SECRET
wrangler secret put ADMIN_KEY
wrangler secret put ADMIN_PASSWORD_REQUIRED   # "false" now, "true" to enforce passwords
wrangler deploy
```

See `docs/WRITE_BACK.md` for enabling Sheet write-back.
