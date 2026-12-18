import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

export const PERMS = ["read", "send_text", "send_media"] as const;
export type Perm = (typeof PERMS)[number];

const JID_RE = /^(\d{6,20}@s\.whatsapp\.net|\d{6,40}(-\d{6,20})?@g\.us)$/;
const LID_RE = /^\d{6,30}@lid$/;
const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const ChatSchema = z.strictObject({
  jid: z.string().regex(JID_RE, "jid must be <digits>@s.whatsapp.net or <id>@g.us"),
  lid: z.string().regex(LID_RE).optional(),
  perms: z.array(z.enum(PERMS)).min(1),
});

const AgentSchema = z.strictObject({
  token_sha256: z.string().regex(/^[0-9a-f]{64}$/, "token_sha256 must be 64 lowercase hex chars"),
  chats: z.array(z.string()).min(1),
});

const LimitsSchema = z.strictObject({
  send_per_chat_per_min: z.number().int().min(1).max(60).default(6),
  max_text_chars: z.number().int().min(1).max(65536).default(4000),
  max_media_bytes: z.number().int().min(1024).max(16 * 1024 * 1024).default(8 * 1024 * 1024),
  media_mime: z.array(z.string()).default(["image/jpeg", "image/png", "application/pdf"]),
  max_read_messages: z.number().int().min(1).max(100).default(50),
});

const PolicySchema = z
  .strictObject({
    chats: z.record(z.string().regex(ALIAS_RE, "alias: lowercase, digits, _ or -"), ChatSchema),
    agents: z.record(z.string().regex(ALIAS_RE, "agent name: lowercase, digits, _ or -"), AgentSchema),
    limits: LimitsSchema.prefault({}),
    sends_enabled: z.boolean().default(true),
  })
  .superRefine((p, ctx) => {
    const hashes = new Set<string>();
    for (const [name, a] of Object.entries(p.agents)) {
      if (hashes.has(a.token_sha256)) ctx.addIssue({ code: "custom", message: `agent ${name}: duplicate token` });
      hashes.add(a.token_sha256);
      for (const c of a.chats) {
        if (!(c in p.chats)) ctx.addIssue({ code: "custom", message: `agent ${name}: unknown chat "${c}"` });
      }
    }
    for (const m of p.limits.media_mime) {
      if (!(m in MAGIC)) ctx.addIssue({ code: "custom", message: `media_mime "${m}" not supported` });
    }
  });

export type PolicyData = z.infer<typeof PolicySchema>;
export type Chat = z.infer<typeof ChatSchema> & { alias: string };

/** Error whose message is safe to show to the agent. */
export class Denied extends Error {}

export const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest();

export class Policy {
  private readonly agents: { name: string; hash: Buffer; chats: Set<string> }[];

  constructor(readonly data: PolicyData) {
    this.agents = Object.entries(data.agents).map(([name, a]) => ({
      name,
      hash: Buffer.from(a.token_sha256, "hex"),
      chats: new Set(a.chats),
    }));
  }

  static parse(raw: unknown): Policy {
    return new Policy(PolicySchema.parse(raw));
  }

  static load(path: string): Policy {
    return Policy.parse(parse(readFileSync(path, "utf8")));
  }

  get limits() {
    return this.data.limits;
  }

  /** Returns agent name for a bearer token, or null. Checks every agent (no early exit). */
  authenticate(token: string): string | null {
    if (token.length < 32 || token.length > 256) return null;
    const h = sha256(token);
    let found: string | null = null;
    for (const a of this.agents) if (timingSafeEqual(h, a.hash)) found = a.name;
    return found;
  }

  /** Chats visible to an agent, with effective perms. */
  chatsFor(agent: string): { alias: string; perms: Perm[] }[] {
    const a = this.agents.find((x) => x.name === agent);
    if (!a) return [];
    return [...a.chats].map((alias) => ({ alias, perms: this.data.chats[alias]!.perms }));
  }

  /** Resolve alias to chat if agent holds perm on it. Throws Denied otherwise (same message for every case). */
  authorize(agent: string, alias: string, perm: Perm): Chat {
    const a = this.agents.find((x) => x.name === agent);
    const chat = Object.hasOwn(this.data.chats, alias) ? this.data.chats[alias] : undefined;
    if (!a || !chat || !a.chats.has(alias) || !chat.perms.includes(perm)) {
      throw new Denied(`chat "${alias}" not found or "${perm}" not permitted`);
    }
    if (perm !== "read" && !this.data.sends_enabled) throw new Denied("sending is disabled");
    return { alias, ...chat };
  }
}

/** Sliding-window limiter per key. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private windowMs = 60_000) {}

  take(key: string, max: number, now = Date.now()): boolean {
    const arr = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (arr.length >= max) {
      this.hits.set(key, arr);
      return false;
    }
    arr.push(now);
    this.hits.set(key, arr);
    return true;
  }
}

/** Magic-byte signatures for allowed media types. */
const MAGIC: Record<string, { type: "image" | "document" | "audio" | "video"; sig: (b: Buffer) => boolean }> = {
  "image/jpeg": { type: "image", sig: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/png": { type: "image", sig: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/webp": { type: "image", sig: (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP" },
  "application/pdf": { type: "document", sig: (b) => b.toString("latin1", 0, 5) === "%PDF-" },
  "audio/ogg": { type: "audio", sig: (b) => b.toString("latin1", 0, 4) === "OggS" },
  "audio/mpeg": { type: "audio", sig: (b) => b.toString("latin1", 0, 3) === "ID3" || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) },
  "video/mp4": { type: "video", sig: (b) => b.toString("latin1", 4, 8) === "ftyp" },
};

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Validate base64 media against allowlist, size cap and magic bytes. Returns Evolution mediatype. */
export function checkMedia(base64: string, mimetype: string, limits: PolicyData["limits"]) {
  if (!limits.media_mime.includes(mimetype)) throw new Denied(`mimetype ${mimetype} not allowed`);
  if (base64.length % 4 !== 0 || !B64_RE.test(base64)) throw new Denied("media must be plain base64 (no data: prefix)");
  const approxBytes = (base64.length * 3) / 4;
  if (approxBytes > limits.max_media_bytes) throw new Denied(`media exceeds ${limits.max_media_bytes} bytes`);
  const head = Buffer.from(base64.slice(0, 64), "base64");
  const m = MAGIC[mimetype]!;
  if (!m.sig(head)) throw new Denied(`content does not match ${mimetype}`);
  return m.type;
}

export const SAFE_FILENAME = /^[\w][\w .()-]{0,99}$/;
