# Architecture & Data Flow — Admin App

This repo is the **Head/Admin panel**. It is a Cloudflare Worker with a static UI. It reads the same D1 database as the employee app, and it owns the calendar: per-employee Attendance Rules, Special Timing, Holiday Calendar, Leave, and the Review & Corrections queue. It also writes approved corrections back to the Sheet, in a gated way.

> GitHub renders the Mermaid diagrams. No real data, IDs or secrets are stored here (see `docs/WRITE_BACK.md` and the `private/` rules).

---

## 1. Components

```mermaid
flowchart LR
  subgraph Google["Google (external)"]
    SHEET[("ATTENDANCE_LOGS tab")]
    ROSTER[("Departments spreadsheet<br/>Departments + Employees (Status)")]
    APPS["Apps Script bridge<br/>(optional write path)"]
  end

  subgraph CF["Cloudflare"]
    subgraph W["Admin Worker (this repo)"]
      API["HTTP API<br/>/api/login, /api/employee, /api/rules,<br/>/api/holidays, /api/special-timings,<br/>/api/leave, /api/reviews, /api/performance,<br/>/api/flush-writeback"]
      AUTH["auth.js<br/>hv_admin cookie, PBKDF2 passwords"]
      ROST["roster.js<br/>active-status check (cached)"]
      ENG["shared/engine.js + shared/rules.js<br/>(same code as employee app)"]
      WRITE["sheet-write.js<br/>queue → Sheets API or bridge"]
      UI["Static UI (src/ui)<br/>tabs, cards, calendar, ranking"]
    end
    D1[("D1 database (shared)<br/>raw_punches, daily_attendance, employees,<br/>attendance_rules, special_timings, holidays,<br/>leave_days, correction_requests,<br/>sheet_write_queue, audit_logs")]
  end

  Head(["Head / Admin browser"])
  Emp(["Employee app (separate repo,<br/>same D1)"])

  Head --> UI --> API
  API --> AUTH
  API --> ROST
  ROST -- "gviz CSV (cached)" --> ROSTER
  API --> ENG
  API -- "read + write calendar,<br/>approvals, audit" --> D1
  API --> WRITE
  WRITE -- "queued rows" --> D1
  WRITE -. "gated: Option A (Sheets API)<br/>or Option B (bridge)" .-> APPS
  APPS -. "append / remove rows" .-> SHEET
  Emp -. "reads rules, holidays,<br/>leave, approved corrections" .-> D1
```

**Key design points**
- The admin and employee apps share the **same engine and rule code**, so they always calculate the same numbers.
- The admin panel does not keep a separate copy of attendance. It **recalculates on read** using the rules, holidays and leave in D1.
- Nothing is written back to the Sheet without an explicit approval and the gate in `docs/WRITE_BACK.md`.

---

## 2. Data flow: Review & Corrections (approve → recompute → write-back)

```mermaid
sequenceDiagram
  autonumber
  participant E as Employee app
  participant D as D1
  participant A as Admin Worker
  participant H as Head / Admin
  participant S as Sheet (via queue)

  E->>D: INSERT correction_requests (pending, type, note, punch times)
  H->>A: GET /api/reviews (Review Queue)
  A->>D: SELECT pending requests
  H->>A: POST approve (request id)
  A->>D: UPDATE request = approved, write audit_logs
  A->>A: recompute that employee-day (rules-aware)
  A->>D: INSERT sheet_write_queue (one row per punch operation)
  Note over A,D: Queue rows need a real correction_id (NOT NULL)
  H->>A: POST /api/flush-writeback (when enabled)
  A->>S: append/remove ATTENDANCE_LOGS rows (6-column format)
  A->>D: mark queue rows done / failed
```

---

## 3. Data flow: calendar changes reach employees instantly

```mermaid
flowchart LR
  R["Rule / holiday / special / leave<br/>saved in admin"] --> D1[("D1")]
  D1 --> EMP["Employee app reads on request<br/>(live.js)"]
  D1 --> ADM["Admin app reads on request<br/>(resolveAdminDay)"]
  EMP --> N1["Same late/early/status"]
  ADM --> N1
```

No re-sync is needed. Saving a rule changes the next dashboard load.

---

## 4. Ranking (Monthly and Yearly)

```mermaid
flowchart TD
  P["Period: month or year"] --> WD["Working days<br/>= days in range − weekly off − holidays"]
  P --> LV["Leave days<br/>= approved leave + working days with no punch"]
  WD --> ATT["Attendance % = present ÷ (working days − excused)"]
  LV --> EXC["Excused = approved leave only"]
  EXC --> ATT
  ATT --> FS["Final score = 40% attendance + 25% punctuality<br/>+ 20% efficiency + 15% KPI"]
  FS --> RK["Rank by final score"]
```

Ranking is computed live on request (about half a second for a month). There is no cache table in use.

---

## 5. Access control

- Login needs an **active** Head or Admin account in D1, and the master roster must also say Active, checked on every request.
- Passwords are PBKDF2 hashes. The password can be turned on or off per admin.
- The admin cookie is `hv_admin` (HttpOnly, Secure, SameSite=Lax, 8 hours).

---

## 6. Folder map

| Path | Purpose |
|---|---|
| `src/worker/index.js` | Router for all admin `/api/*` routes |
| `src/worker/sheet-write.js` | Write-back queue and the two write paths (Sheets API / Apps Script bridge) |
| `src/worker/auth.js` | Cookie auth and password checks |
| `src/worker/roster.js` | Master roster status check (cached) |
| `src/shared/engine.js` | Punch pairing and statuses (same as employee app) |
| `src/shared/rules.js` | Effective rule, working days, performance scoring |
| `src/ui/` | Admin panel (`index.html`, `app.js`, `styles.css`) |
| `scripts/sql/admin_schema.sql` | Admin tables (rules, specials, holidays, leave, queue, audit) |
| `scripts/seed-admin-passwords.js` | Creates admin password hashes (values kept private) |
| `tests/` | Tests (`node --test tests/`) |
| `docs/WRITE_BACK.md` | Write-back design and safety gate |

---

## 7. Setup in short

0. Copy `.env.example` to `.env` (gitignored), fill in the values, then run `scripts/push-secrets.sh` to push the secrets to Cloudflare.
1. Use the same D1 database as the employee app. Apply `scripts/sql/admin_schema.sql`.
2. Seed admin passwords with `scripts/seed-admin-passwords.js` (keep the output in `private/`).
3. Set Worker secrets with `wrangler secret put` (never in git): `JWT_SECRET`, `SHEET_ID`, `SHEET_GID`, `ROSTER_SHEET_ID`, and `SHEET_NATIVE_MAP` (JSON map from employee ID or name to the numeric device ID, e.g. `{"EMPLOYEE_ID":"2"}`). Sheet write credentials (`GOOGLE_SERVICE_ACCOUNT_JSON` or `SHEET_WRITE_URL`) are also secrets.
4. `wrangler deploy`. The cron is paused (`crons = []`) until pending test rows are cleaned, so Sheet writes stay off.
5. Tests: `node --test tests/`.
