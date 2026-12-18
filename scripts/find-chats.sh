#!/usr/bin/env bash
# List chats known to Evolution (JID + name) to build the whitelist. Optional filter: scripts/find-chats.sh joao
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
export FILTER="${1:-}"
docker compose exec -T -e EVOLUTION_INSTANCE -e FILTER evolution node -e '
fetch(`http://127.0.0.1:8080/chat/findChats/${process.env.EVOLUTION_INSTANCE}`, {
  method: "POST", headers: { "content-type": "application/json", apikey: process.env.AUTHENTICATION_API_KEY }, body: "{}",
}).then(async r => {
  const chats = await r.json().catch(() => null);
  if (!r.ok || !Array.isArray(chats)) {
    console.error(`Evolution returned HTTP ${r.status}:`, JSON.stringify(chats));
    process.exit(1);
  }
  if (!chats.length) console.error("0 chats stored. Is the instance connected? Send or receive a message in the chat, then retry.");
  const f = process.env.FILTER.toLowerCase();
  for (const c of chats) {
    const name = c.pushName ?? c.name ?? "";
    if (!f || name.toLowerCase().includes(f) || c.remoteJid.includes(f)) console.log(`${c.remoteJid}\t${name}`);
  }
});'
