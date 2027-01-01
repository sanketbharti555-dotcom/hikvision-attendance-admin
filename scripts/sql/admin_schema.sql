-- Hidden Vision Admin additions (applied to the shared attendance-db)
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS attendance_rules (
  employee_id TEXT PRIMARY KEY,
  punch_in TEXT NOT NULL DEFAULT '10:00',
  punch_out TEXT NOT NULL DEFAULT '19:00',
  tolerance_mode TEXT NOT NULL DEFAULT 'duration' CHECK (tolerance_mode IN ('duration','window')),
  tolerance_minutes INTEGER NOT NULL DEFAULT 15,
  window_start TEXT,
  window_end TEXT,
  weekly_off_json TEXT NOT NULL DEFAULT '[0]', -- JS weekday: 0=Sun ... 6=Sat
  lunch_minutes INTEGER,   -- NULL = auto (60 if shift >= 9 h, else 0)
  lunch_start TEXT,        -- NULL = 14:00
  effective_from TEXT,
  updated_by TEXT,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS special_timings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id TEXT NOT NULL,
  match_type TEXT NOT NULL CHECK (match_type IN ('weekday','date')),
  weekday INTEGER,
  specific_date TEXT,
  punch_in TEXT NOT NULL,
  punch_out TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_special_emp ON special_timings(employee_id, match_type, weekday);

CREATE TABLE IF NOT EXISTS holidays (
  date TEXT PRIMARY KEY,
  name TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS leave_days (
  employee_id TEXT NOT NULL,
  work_date TEXT NOT NULL,
  leave_type TEXT NOT NULL DEFAULT 'LEAVE',
  status TEXT NOT NULL DEFAULT 'approved',
  marked_by TEXT,
  reason TEXT,
  PRIMARY KEY (employee_id, work_date)
);

CREATE TABLE IF NOT EXISTS correction_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id TEXT NOT NULL,
  work_date TEXT NOT NULL,
  requested_pairs_json TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reviewed_by TEXT,
  review_note TEXT,
  sheet_synced INTEGER NOT NULL DEFAULT 0,
  sheet_error TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_corrections_status ON correction_requests(status, created_at);

CREATE TABLE IF NOT EXISTS sheet_write_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  correction_id INTEGER NOT NULL,
  employee_id TEXT NOT NULL,
  work_date TEXT NOT NULL,
  operations_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  done_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_write_queue_status ON sheet_write_queue(status);

CREATE TABLE IF NOT EXISTS performance_cache (
  period_type TEXT NOT NULL,
  period TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  score_json TEXT NOT NULL,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (period_type, period, employee_id)
);
