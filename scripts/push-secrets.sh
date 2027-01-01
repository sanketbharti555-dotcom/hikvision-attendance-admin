#!/usr/bin/env bash
# Push the SECRET variables from .env to Cloudflare Worker secrets.
# Usage: scripts/push-secrets.sh [.env]   (needs wrangler login or CLOUDFLARE_API_TOKEN)
set -euo pipefail
ENV_FILE="${1:-.env}"
[ -f "$ENV_FILE" ] || { echo "No $ENV_FILE found. Copy .env.example to .env first." >&2; exit 1; }
SECRETS="JWT_SECRET ADMIN_KEY SHEET_ID SHEET_GID ROSTER_SHEET_ID SHEET_NATIVE_MAP GOOGLE_SERVICE_ACCOUNT_JSON SHEET_WRITE_URL SHEET_WRITE_TOKEN"   # only keys that are set are pushed
set -a; . "$ENV_FILE"; set +a
for key in $SECRETS; do
  val="${!key:-}"
  if [ -z "$val" ]; then echo "skip $key (empty)"; continue; fi
  printf '%s' "$val" | npx wrangler secret put "$key" >/dev/null && echo "set $key"
done
