# whatsapp-mcp

Self-hosted Evolution API (WhatsApp) + an MCP server that gives AI agents access **only to whitelisted chats**.

```
Internet ──443──> caddy (TLS) ──> mcp (bearer auth + policy) ──> evolution-api ──> postgres
                   [edge]          [app, internal]   [api, internal]   [db, internal]
```

- Only Caddy publishes ports. Evolution and Postgres are never reachable from outside, and not from Caddy either.
- The MCP server uses the Evolution **instance token**, not the global key. It cannot create or delete instances.
- Agents address chats by **alias**. They never pass a phone number or JID, so they cannot message anyone outside the whitelist.

## Tools

| tool | permission | what it does |
|---|---|---|
| `list_chats` | none | aliases + permissions visible to this agent |
| `read_messages` | `read` | newest messages, paginated, wrapped in an "untrusted content" notice |
| `get_media` | `read` | downloads media of a message (only if the message belongs to that chat) |
| `send_text` | `send_text` | sends text (length cap, per-chat rate limit) |
| `send_media` | `send_media` | sends base64 media (mime allowlist, magic bytes, size cap; no URLs, so no SSRF) |

## Setup (VPS)

1. DNS: point `DOMAIN` (A/AAAA) at the VPS. Firewall: allow only 22, 80, 443.
   ```sh
   ufw default deny incoming && ufw allow 22/tcp && ufw allow 80,443/tcp && ufw allow 443/udp && ufw enable
   ```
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
5. Find JIDs for the whitelist: `scripts/find-chats.sh [name]` lists the chats Evolution has seen. Contacts look like `<country><number>@s.whatsapp.net` and groups like `<id>@g.us`. If a contact also shows up as `<digits>@lid`, add that as `lid:`.
6. Connect an agent:
   ```sh
   claude mcp add --transport http whatsapp https://$DOMAIN/mcp --header "Authorization: Bearer <token>"
   ```

## Operating

- **Change the whitelist**: edit `policy.yaml`, then `docker compose kill -s HUP mcp`. If the file is invalid, the old policy stays and the error is logged. At boot, an invalid policy stops the server.
- **Kill switch**: `sends_enabled: false`, then send HUP.
- **Revoke an agent**: remove it from `policy.yaml`, then send HUP.
- **Audit**: `docker compose logs mcp` has one JSON line per tool call (agent, tool, chat, result) and every auth failure. Message content is never logged.
- **Restrict by IP**: set `MCP_IP_ALLOWLIST="203.0.113.4/32"` in `.env`, then `docker compose up -d caddy`.
- **Update images**: bump tag + digest in `docker-compose.yml` and `mcp/Dockerfile`.

## Security model

| threat | mitigation |
|---|---|
| Agent reads/sends outside its scope | default deny; alias -> JID resolved server-side; agent ∩ chat perms checked on every call; unknown and forbidden chats get the same error |
| Evolution returns rows from other chats | results re-filtered by `remoteJid`; `get_media` first checks that the message id belongs to the chat |
| Token theft/brute force | 256+ bit random tokens; only sha256 stored; constant-time compare; 10 failures per IP in 15 min, then 429 |
| Prompt injection from contacts | read results carry an explicit "untrusted content" notice. **This only reduces the risk.** Give send permissions only where you accept that a contact's message could steer the agent. |
| Spam / runaway agent | per-chat send rate limit, text and media caps, global kill switch |
| SSRF via media URLs | URLs not accepted, base64 only |
| DNS rebinding | Host header checked against `DOMAIN` |
| Container breakout / lateral movement | `cap_drop: ALL`, `no-new-privileges`, non-root + read-only rootfs (mcp, caddy), memory/pids limits, 4 isolated networks, images pinned by digest |
| Evolution exposure | no published port, manager UI and docs disabled, telemetry and webhooks off, pairing via `docker compose exec` |

Residual risks you accept:
- Evolution stores **all** your messages (not only whitelisted ones) in Postgres on the VPS. Protect VPS access and backups.
- Evolution and Baileys are unofficial WhatsApp clients. WhatsApp can ban numbers that use them. Use them sparingly.
- Evolution needs internet egress, so it is not network-isolated outbound.
- Anyone with root on the VPS has everything.

## Development

```sh
cd mcp && npm ci && npm test   # unit tests + e2e (real MCP client against a fake Evolution)
```
