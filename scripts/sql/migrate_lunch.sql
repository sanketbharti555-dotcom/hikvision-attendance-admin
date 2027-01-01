-- Lunch break per employee (run once on the shared attendance-db)
-- lunch_minutes NULL = auto (60 min if shift >= 9 h, else 0); lunch_start NULL = 14:00
ALTER TABLE attendance_rules ADD COLUMN lunch_minutes INTEGER;
ALTER TABLE attendance_rules ADD COLUMN lunch_start TEXT;
