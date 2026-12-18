#!/usr/bin/env bash
# List chats known to Evolution (JID + name) to build the whitelist. Optional filter: scripts/find-chats.sh joao
# Names come from, in order: the chat record, the stored contact, the group subject (live), the last message sender.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
export FILTER="${1:-}"
docker compose exec -T -e EVOLUTION_INSTANCE -e FILTER evolution node -e '
const base = "http://127.0.0.1:8080";
const inst = process.env.EVOLUTION_INSTANCE;
const headers = { "content-type": "application/json", apikey: process.env.AUTHENTICATION_API_KEY };
const call = async (method, path, body, timeoutMs) => {
  const r = await fetch(`${base}/${path}/${inst}`, { method, headers, body, signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined });
  return { r, data: await r.json().catch(() => null) };
};
(async () => {
  const [chats, contacts, groups] = await Promise.all([
    call("POST", "chat/findChats", "{}"),
    call("POST", "chat/findContacts", JSON.stringify({ where: {} })).catch(() => null),
    // Group subjects are a nice-to-have: give up after 30s instead of hanging.
    call("GET", "group/fetchAllGroups", undefined, 30_000).catch(() => {
      console.error("Group names unavailable (WhatsApp did not answer in 30s); groups may show without names.");
      return null;
    }),
  ]);
  if (!chats.r.ok || !Array.isArray(chats.data)) {
    console.error(`Evolution returned HTTP ${chats.r.status}:`, JSON.stringify(chats.data));
    process.exit(1);
  }
  if (!chats.data.length) console.error("0 chats stored. Is the instance connected? Send or receive a message in the chat, then retry.");
  const names = new Map();
  for (const c of Array.isArray(contacts?.data) ? contacts.data : []) if (c.pushName) names.set(c.remoteJid, c.pushName);
  for (const g of Array.isArray(groups?.data) ? groups.data : []) if (g.subject) names.set(g.id, g.subject);
  const f = process.env.FILTER.toLowerCase();
  for (const c of chats.data) {
    const last = c.lastMessage;
    const lastSender = last && !last.key?.fromMe && !c.remoteJid.endsWith("@g.us") ? last.pushName : undefined;
    const name = c.pushName || c.name || names.get(c.remoteJid) || lastSender || "(no name known)";
    if (!f || name.toLowerCase().includes(f) || c.remoteJid.includes(f)) console.log(`${c.remoteJid}\t${name}`);
  }
})();'
