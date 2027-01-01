# Google Sheet write-back setup

Approved corrections are queued in `sheet_write_queue` and written to `ATTENDANCE_LOGS`
in the same 6-column format: `EMPLOYEE_ID, NAME, DATE_TIME, VERIFY_MODE, DEVICE_NAME, EVENT_TYPE`.

Enable **one** of these two options (both are supported by `src/worker/sheet-write.js`):

## Option A — Google Service Account (recommended)

1. Google Cloud Console → enable **Google Sheets API** for your project.
2. IAM → Service Accounts → Create → generate a **JSON key**.
3. Share the attendance Google Sheet with the service account email as **Editor**.
4. Set the secret (entire JSON string, never committed):
   ```bash
   cat /path/to/service-account.json | wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON
   ```
5. The Worker signs a short-lived RS256 JWT, gets an OAuth access token, deletes accidental
   punch rows via `batchUpdate` and appends missing punch rows via `values.append`.

## Option B — Apps Script bridge

Deploy a `doPost(e)` Web App that receives:
```json
{ "action": "applyCorrection", "employeeId": "...", "name": "...", "date": "...",
  "add": [{ "dateTime": "...", "eventType": "38", "verifyMode": "MANUAL", "deviceName": "ADMIN_PANEL" }],
  "remove": [{ "dateTime": "...", "eventType": "..." }] }
```
Then set:
```bash
wrangler secret put SHEET_WRITE_URL
wrangler secret put SHEET_WRITE_TOKEN   # optional shared secret checked as x-write-token
```

## Status & retry

- `GET /api/status` shows pending reviews, write-queue counts and whether write-back is configured.
- `POST /api/flush-writeback` (admin session) retries immediately.
- Cron `0 * * * *` retries pending queue items automatically; failures are logged in
  `sheet_write_queue.last_error` and `correction_requests.sheet_error`.
