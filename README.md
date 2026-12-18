# whatsapp-mcp

Self-hosted Evolution API (WhatsApp) + an MCP server that gives AI agents access **only to whitelisted chats**.

```
Internet ──443──> central caddy (TLS) ──> mcp (bearer auth + policy) ──> evolution-api ──> postgres
                                [caddy-net]    [api, internal]           [db, internal]
```

- This stack publishes no ports. Your central Caddy reaches only `mcp`, via the external `caddy-net` network (alias `whatsapp-mcp`). Evolution and Postgres are never reachable from outside, and not from Caddy either.
- The MCP server uses the Evolution **instance token**, not the global key. It cannot create or delete instances.
- Agents address chats by **alias**. They never pass a phone number or JID, so they cannot message anyone outside the whitelist.

## Tools

| tool | permission | what it does |
|---|---|---|
| `list_chats` | none | aliases + permissions visible to this agent, plus `unread` per readable chat (messages from others since this agent last read it) |
| `read_messages` | `read` | newest messages, paginated, wrapped in an "untrusted content" notice; flags `unread` and marks the chat read up to the newest one returned |
| `get_media` | `read` | downloads media of a message (only if the message belongs to that chat) |
| `send_text` | `send_text` | sends text (length cap, per-chat rate limit, user confirmation) |
| `send_media` | `send_media` | sends base64 media (mime allowlist, magic bytes, size cap, user confirmation; no URLs, so no SSRF) |

**Send confirmation**: by default every send asks you first, through MCP elicitation. Your MCP client shows the chat and the text (or file name, size and caption), and nothing goes out unless you accept. A client without elicitation support cannot send at all. For an agent with no human at the client, set `confirm_sends: false` on that agent in `policy.yaml`.

## Setup (VPS)

1. DNS: point `DOMAIN` (A/AAAA) at the VPS running the central Caddy. That Caddy must be attached to `caddy-net`:
   ```sh
   docker network create caddy-net   # once, if it does not exist yet
   ```
   Add the site block from `Caddyfile` to the central Caddyfile (set the domain), then reload Caddy.
2. Secrets:
   ```sh
   cp .env.example .env && chmod 600 .env
   # fill EVOLUTION_GLOBAL_KEY, EVOLUTION_INSTANCE_TOKEN, POSTGRES_PASSWORD with: openssl rand -hex 32
   ```
3. Policy:
   ```sh
   cp policy.example.yaml policy.yaml && chmod 644 policy.yaml
   scripts/new-token.sh        # token goes to the agent, sha256 goes in policy.yaml
   ```
4. Start and pair:
   ```sh
   docker compose up -d --build
   scripts/pair.sh 5511999999999   # pairing code. Or no argument for a terminal QR (needs qrencode)
   ```
5. Find JIDs for the whitelist: `scripts/find-chats.sh [name]` lists the chats Evolution has seen. Contacts look like `<country><number>@s.whatsapp.net` and groups like `<id>@g.us`. If a contact also shows up as `<digits>@lid`, add that as `lid:`. Recent history WhatsApp sends on pairing is saved (`DATABASE_SAVE_DATA_HISTORIC`), so chats with recent activity are listed; older or quiet chats appear only after a message is sent or received in them.
6. Connect an agent:
   ```sh
   claude mcp add --transport http whatsapp https://$DOMAIN/mcp --header "Authorization: Bearer <token>"
   ```

## Operating

- **Whole communities**: a `community:` entry in `policy.yaml` covers all groups of a community. The server fetches your group list from WhatsApp at boot, on HUP and every `GROUPS_REFRESH_MIN` minutes (30 by default) and caches it in `/state/groups.json`. On a first boot with no cache, community groups appear only after that fetch ends, which can take minutes. Anyone who can add groups to the community can widen what the agent sees, so give such entries `read` only unless you trust the community admins.
- **Change the whitelist**: edit `policy.yaml`, then `docker compose kill -s HUP mcp`. If the file is invalid, the old policy stays and the error is logged. At boot, an invalid policy stops the server.
- **Kill switch**: `sends_enabled: false`, then send HUP.
- **Revoke an agent**: remove it from `policy.yaml`, then send HUP.
- **Audit**: `docker compose logs mcp` has one JSON line per tool call (agent, tool, chat, result) and every auth failure. Message content is never logged.
- **Restrict by IP**: edit the `remote_ip` matcher in the site block on the central Caddy, then reload it.
- **Update images**: bump tag + digest in `docker-compose.yml` and `mcp/Dockerfile`.

## Security model

| threat | mitigation |
|---|---|
| Agent reads/sends outside its scope | default deny; alias -> JID resolved server-side; agent ∩ chat perms checked on every call; unknown and forbidden chats get the same error |
| Evolution returns rows from other chats | results re-filtered by `remoteJid`; `get_media` first checks that the message id belongs to the chat |
| Token theft/brute force | 256+ bit random tokens; only sha256 stored; constant-time compare; 10 failures per IP in 15 min, then 429 |
| Prompt injection from contacts | read results carry an explicit "untrusted content" notice. **This only reduces the risk.** Give send permissions only where you accept that a contact's message could steer the agent. |
| Spam / runaway agent | per-chat send rate limit, text and media caps, global kill switch |
| Agent sends on its own (prompt injection, mistakes) | every send waits for your confirmation through MCP elicitation (`confirm_sends`, on by default). The server trusts the client's answer: this stops the agent, not someone holding its token. |
| SSRF via media URLs | URLs not accepted, base64 only |
| DNS rebinding | Host header checked against `DOMAIN` |
| Container breakout / lateral movement | `cap_drop: ALL`, `no-new-privileges`, non-root + read-only rootfs (mcp), memory/pids limits, isolated internal networks, images pinned by digest |
| Evolution exposure | no published port, manager UI and docs disabled, telemetry and webhooks off, pairing via `docker compose exec` |

Residual risks you accept:
- Send confirmation relies on the MCP client. A stolen agent token, or a client that auto-accepts elicitation, sends without asking you.
- Evolution stores **all** your messages (not only whitelisted ones) in Postgres on the VPS. Protect VPS access and backups.
- Evolution and Baileys are unofficial WhatsApp clients. WhatsApp can ban numbers that use them. Use them sparingly.
- Evolution needs internet egress, so it is not network-isolated outbound.
- Anyone with root on the VPS has everything.

## Development

```sh
cd mcp && npm ci && npm test   # unit tests + e2e (real MCP client against a fake Evolution)
```
