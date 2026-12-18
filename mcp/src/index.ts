import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ReadCursors } from "./cursors.js";
import { Evolution } from "./evolution.js";
import { Policy, RateLimiter } from "./policy.js";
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

// Fail closed: invalid policy at boot = exit.
let policy = Policy.load(POLICY_PATH);
console.log(JSON.stringify({ evt: "policy_loaded", agents: Object.keys(policy.data.agents).length, chats: Object.keys(policy.data.chats).length }));
process.on("SIGHUP", () => {
  try {
    policy = Policy.load(POLICY_PATH);
    console.log(JSON.stringify({ evt: "policy_reloaded" }));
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

const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/healthz" && req.method === "GET") return void res.writeHead(200).end("ok");
  if (url.pathname !== "/mcp") return deny(res, 404, "not found");
  // Stateless server: no SSE stream / session deletion.
  if (req.method !== "POST") return deny(res, 405, "method not allowed", { allow: "POST" });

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
  try {
    body = await readJson(req);
  } catch {
    return deny(res, 400, "invalid body");
  }

  const server = buildServer({ agent, policy: () => policy, evo, sendLimiter, cursors });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    enableDnsRebindingProtection: true,
    allowedHosts: ALLOWED_HOSTS,
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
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
