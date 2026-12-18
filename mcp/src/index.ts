import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { ReadCursors } from "./cursors.js";
import { Evolution } from "./evolution.js";
import { Policy, RateLimiter, type GroupInfo } from "./policy.js";
import { buildServer } from "./tools.js";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (!v) {
    console.error(`missing env ${name}`);
    process.exit(1);
  }
  return v;
}

const POLICY_PATH = env("POLICY_PATH", "/config/policy.yaml");
const PORT = Number(env("PORT", "3000"));
const ALLOWED_HOSTS = env("MCP_ALLOWED_HOSTS").split(",").map((h) => h.trim()).filter(Boolean);
const MAX_BODY = 16 * 1024 * 1024;

const evo = new Evolution(env("EVOLUTION_URL", "http://evolution:8080"), env("EVOLUTION_INSTANCE"), env("EVOLUTION_INSTANCE_TOKEN"));

// Community groups: fetched from WhatsApp in the background, cached on disk so a restart keeps access.
const GROUPS_CACHE_PATH = process.env.GROUPS_CACHE_PATH || undefined;
const GROUPS_REFRESH_MS = Number(env("GROUPS_REFRESH_MIN", "30")) * 60_000;
const GROUPS_RETRY_MS = 2 * 60_000;

function loadGroupsCache(): GroupInfo[] | null {
  if (!GROUPS_CACHE_PATH) return null;
  try {
    const g = JSON.parse(readFileSync(GROUPS_CACHE_PATH, "utf8"));
    return Array.isArray(g) ? g : null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(JSON.stringify({ evt: "groups_cache_load_failed", reason: String(e) }));
    return null;
  }
}

function saveGroupsCache(groups: GroupInfo[]) {
  if (!GROUPS_CACHE_PATH) return;
  try {
    mkdirSync(dirname(GROUPS_CACHE_PATH), { recursive: true });
    writeFileSync(`${GROUPS_CACHE_PATH}.tmp`, JSON.stringify(groups), { mode: 0o600 });
    renameSync(`${GROUPS_CACHE_PATH}.tmp`, GROUPS_CACHE_PATH);
  } catch (e) {
    console.error(JSON.stringify({ evt: "groups_cache_save_failed", reason: String(e) }));
  }
}

// Fail closed: invalid policy at boot = exit.
let policy = Policy.load(POLICY_PATH, loadGroupsCache());
const logLoaded = (evt: string) =>
  console.log(JSON.stringify({ evt, agents: Object.keys(policy.data.agents).length, chats: policy.chatCount, groups_known: policy.groups !== null }));
logLoaded("policy_loaded");

let refreshTimer: NodeJS.Timeout | undefined;
let refreshing = false;
async function refreshGroups() {
  clearTimeout(refreshTimer);
  if (!policy.hasCommunities || refreshing) return;
  refreshing = true;
  let next = GROUPS_REFRESH_MS;
  try {
    const groups = await evo.fetchAllGroups();
    policy = policy.withGroups(groups);
    saveGroupsCache(groups);
    logLoaded("groups_refreshed");
  } catch (e) {
    next = GROUPS_RETRY_MS;
    console.error(JSON.stringify({ evt: "groups_refresh_failed", reason: String(e) }));
  } finally {
    refreshing = false;
  }
  refreshTimer = setTimeout(() => void refreshGroups(), next).unref();
}
void refreshGroups();

process.on("SIGHUP", () => {
  try {
    policy = Policy.load(POLICY_PATH, policy.groups);
    logLoaded("policy_reloaded");
    void refreshGroups();
  } catch (e) {
    console.error(JSON.stringify({ evt: "policy_reload_failed", reason: String(e) }));
  }
});

const sendLimiter = new RateLimiter();
// Unset STATE_PATH keeps read markers in memory only (every chat looks unread after a restart).
const cursors = new ReadCursors(process.env.STATE_PATH || undefined);
const authFailures = new RateLimiter(15 * 60_000); // per IP, 15 min window
const MAX_AUTH_FAILURES = 10;

function deny(res: ServerResponse, status: number, msg: string, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify({ error: msg }));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Central Caddy overwrites X-Forwarded-For with the real client IP (keep trusted_proxies unset there).
const clientIp = (req: IncomingMessage) => (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() ?? req.socket.remoteAddress ?? "?";

// Sessions: elicitation (send confirmation) is a server-to-client request answered by a later POST,
// so that POST must reach the same server instance. Each session is bound to the agent that opened it.
interface Session {
  agent: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastSeen: number;
}
const sessions = new Map<string, Session>();
const SESSION_IDLE_MS = Number(env("SESSION_IDLE_MIN", "60")) * 60_000;
const MAX_SESSIONS_PER_AGENT = 20;

function closeSession(id: string) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  void s.transport.close();
  void s.server.close();
}

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.lastSeen > SESSION_IDLE_MS) closeSession(id);
}, 60_000).unref();

/** Drop the least recently used sessions of an agent beyond the cap (clients that never send DELETE). */
function capSessions(agent: string) {
  const mine = [...sessions].filter(([, s]) => s.agent === agent).sort((a, b) => a[1].lastSeen - b[1].lastSeen);
  for (const [id] of mine.slice(0, Math.max(0, mine.length - MAX_SESSIONS_PER_AGENT + 1))) closeSession(id);
}

const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/healthz" && req.method === "GET") return void res.writeHead(200).end("ok");
  if (url.pathname !== "/mcp") return deny(res, 404, "not found");
  if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
    return deny(res, 405, "method not allowed", { allow: "GET, POST, DELETE" });
  }

  const ip = clientIp(req);
  const auth = req.headers.authorization ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const agent = token ? policy.authenticate(token) : null;
  if (!agent) {
    // Every failure counts; when budget is spent, block that IP for the window.
    const allowed = authFailures.take(ip, MAX_AUTH_FAILURES);
    console.log(JSON.stringify({ ts: new Date().toISOString(), evt: "auth_fail", ip, blocked: !allowed }));
    return allowed ? deny(res, 401, "unauthorized", { "www-authenticate": "Bearer" }) : deny(res, 429, "too many attempts");
  }

  let body: unknown;
  if (req.method === "POST") {
    try {
      body = await readJson(req);
    } catch {
      return deny(res, 400, "invalid body");
    }
  }

  const sid = req.headers["mcp-session-id"];
  try {
    if (typeof sid === "string") {
      const s = sessions.get(sid);
      // Another agent's session looks the same as a missing one.
      if (!s || s.agent !== agent) return deny(res, 404, "session not found");
      s.lastSeen = Date.now();
      return void (await s.transport.handleRequest(req, res, body));
    }
    if (req.method !== "POST" || !isInitializeRequest(body)) return deny(res, 400, "missing mcp-session-id");

    const server = buildServer({ agent, policy: () => policy, evo, sendLimiter, cursors });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: true,
      allowedHosts: ALLOWED_HOSTS,
      onsessioninitialized: (id) => {
        capSessions(agent);
        sessions.set(id, { agent, server, transport, lastSeen: Date.now() });
      },
      onsessionclosed: (id) => closeSession(id),
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) deny(res, 500, "internal error");
  }
});

http.requestTimeout = 60_000;
http.headersTimeout = 15_000;
http.listen(PORT, "0.0.0.0", () => console.log(JSON.stringify({ evt: "listening", port: PORT })));

for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => http.close(() => process.exit(0)));
