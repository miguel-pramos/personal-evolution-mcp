#!/usr/bin/env bash
# List every group you are in, live from WhatsApp (no message history needed), grouped by community.
# Optional filter on group or community name: scripts/find-groups.sh "minha comunidade"
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
export FILTER="${1:-}"
docker compose exec -T -e EVOLUTION_INSTANCE -e FILTER evolution node -e '
fetch(`http://127.0.0.1:8080/group/fetchAllGroups/${process.env.EVOLUTION_INSTANCE}?getParticipants=false`, {
  headers: { apikey: process.env.AUTHENTICATION_API_KEY },
}).then(async r => {
  const groups = await r.json().catch(() => null);
  if (!r.ok || !Array.isArray(groups)) {
    console.error(`Evolution returned HTTP ${r.status}:`, JSON.stringify(groups));
    process.exit(1);
  }
  if (!groups.some(g => "linkedParent" in g || "isCommunity" in g))
    console.error("warning: no community fields in the response; communities cannot be grouped.");
  const byId = new Map(groups.map(g => [g.id, g]));
  const buckets = new Map(); // community id ("" = none) -> groups
  for (const g of groups) {
    const key = g.isCommunity ? g.id : (g.linkedParent ?? "");
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(g);
  }
  const f = process.env.FILTER.toLowerCase();
  for (const [key, list] of buckets) {
    const title = key ? `community: ${byId.get(key)?.subject ?? "(unknown name)"} ${key}` : "groups outside any community";
    const match = !f || title.toLowerCase().includes(f) ? list : list.filter(g => (g.subject ?? "").toLowerCase().includes(f));
    if (!match.length) continue;
    console.log(`# ${title}`);
    for (const g of match) {
      const tag = g.isCommunity ? "  [community itself, no messages]" : g.isCommunityAnnounce ? "  [announcements]" : "";
      console.log(`${g.id}\t${g.subject ?? ""}${tag}`);
    }
    console.log();
  }
});'
