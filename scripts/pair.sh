#!/usr/bin/env bash
# Pair WhatsApp with the Evolution instance, from inside the container (Evolution is never exposed).
# Usage: scripts/pair.sh [phone_number_with_country_code]   e.g. 5511999999999
#   with number -> pairing code (WhatsApp > Linked devices > Link with phone number)
#   without     -> QR code in terminal (needs `qrencode` on the host)
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
export NUMBER="${1:-}"
[[ -z "$NUMBER" || "$NUMBER" =~ ^[0-9]{8,15}$ ]] || { echo "number must be digits only" >&2; exit 1; }
# -e NAME (no value) copies from this env, so secrets never appear in argv.
docker compose exec -T -e EVOLUTION_INSTANCE -e EVOLUTION_INSTANCE_TOKEN -e NUMBER evolution node --input-type=module - < scripts/pair.mjs |
while IFS= read -r line; do
  if [[ "$line" == QR:* ]]; then
    command -v qrencode >/dev/null || { echo "install qrencode or pass a phone number" >&2; exit 1; }
    qrencode -t ANSIUTF8 "${line#QR:}"
  else
    echo "$line"
  fi
done
