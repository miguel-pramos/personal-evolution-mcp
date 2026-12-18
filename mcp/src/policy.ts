import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

export const PERMS = ["read", "send_text", "send_media"] as const;
export type Perm = (typeof PERMS)[number];

const JID_RE = /^(\d{6,20}@s\.whatsapp\.net|\d{6,40}(-\d{6,20})?@g\.us)$/;
const LID_RE = /^\d{6,30}@lid$/;
const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const GROUP_RE = /^\d{6,40}(-\d{6,20})?@g\.us$/;

const SingleChatSchema = z.strictObject({
  jid: z.string().regex(JID_RE, "jid must be <digits>@s.whatsapp.net or <id>@g.us"),
  lid: z.string().regex(LID_RE).optional(),
  perms: z.array(z.enum(PERMS)).min(1),
});

/** Every group of a WhatsApp community (announcements included), resolved at runtime. */
const CommunitySchema = z.strictObject({
  community: z.string().regex(GROUP_RE, "community must be <id>@g.us"),
  perms: z.array(z.enum(PERMS)).min(1),
  exclude: z.array(z.string().regex(GROUP_RE)).default([]),
});

const ChatSchema = z.union([SingleChatSchema, CommunitySchema]);

const AgentSchema = z.strictObject({
  token_sha256: z.string().regex(/^[0-9a-f]{64}$/, "token_sha256 must be 64 lowercase hex chars"),
  chats: z.array(z.string()).min(1),
  /** Ask the human (MCP elicitation) before every send. Off only for agents with no human at the client. */
  confirm_sends: z.boolean().default(true),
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
export type Chat = z.infer<typeof SingleChatSchema> & { alias: string; name?: string };

/** A group as reported by Evolution's fetchAllGroups. */
export interface GroupInfo {
  id: string;
  subject?: string;
  linkedParent?: string;
  isCommunity?: boolean;
  isCommunityAnnounce?: boolean;
}

const MAX_ALIAS = 40;

function slugify(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Concrete chats for a community entry: "<alias>.<slug of group subject>", announcements as "<alias>.avisos".
 * A leading "<alias>-" in the slug is dropped ("[GER] Quack!" in community "ger" becomes "ger.quack").
 */
export function expandCommunity(alias: string, c: z.infer<typeof CommunitySchema>, groups: GroupInfo[], taken: Set<string>): Chat[] {
  const out: Chat[] = [];
  const members = groups
    .filter((g) => g.linkedParent === c.community && !g.isCommunity && GROUP_RE.test(g.id) && !c.exclude.includes(g.id))
    .sort((a, b) => Number(!!b.isCommunityAnnounce) - Number(!!a.isCommunityAnnounce) || a.id.localeCompare(b.id));
  for (const g of members) {
    let slug = g.isCommunityAnnounce ? "avisos" : slugify(g.subject ?? "");
    if (slug.startsWith(`${alias}-`)) slug = slug.slice(alias.length + 1);
    if (!slug) slug = g.id.replace(/@g\.us$/, "").slice(-6);
    const base = `${alias}.${slug}`.slice(0, MAX_ALIAS - 3).replace(/-+$/, "");
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
    taken.add(name);
    out.push({ alias: name, name: g.subject, jid: g.id, perms: c.perms });
  }
  return out;
}

/** Error whose message is safe to show to the agent. */
export class Denied extends Error {}

export const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest();

export class Policy {
  private readonly agents: { name: string; hash: Buffer; chats: Set<string> }[];
  /** Effective chats by alias: single chats plus community groups expanded from `groups`. */
  private readonly chats = new Map<string, Chat>();

  /** `groups` null = community groups not fetched yet: community entries expand to nothing. */
  constructor(readonly data: PolicyData, readonly groups: GroupInfo[] | null = null) {
    const expanded = new Map<string, string[]>(); // policy alias -> effective aliases
    const taken = new Set(Object.keys(data.chats));
    for (const [alias, c] of Object.entries(data.chats)) {
      if ("jid" in c) {
        this.chats.set(alias, { alias, ...c });
        expanded.set(alias, [alias]);
      } else {
        const members = expandCommunity(alias, c, groups ?? [], taken);
        for (const m of members) this.chats.set(m.alias, m);
        expanded.set(alias, members.map((m) => m.alias));
      }
    }
    this.agents = Object.entries(data.agents).map(([name, a]) => ({
      name,
      hash: Buffer.from(a.token_sha256, "hex"),
      chats: new Set(a.chats.flatMap((c) => expanded.get(c) ?? [])),
    }));
  }

  static parse(raw: unknown, groups: GroupInfo[] | null = null): Policy {
    return new Policy(PolicySchema.parse(raw), groups);
  }

  static load(path: string, groups: GroupInfo[] | null = null): Policy {
    return Policy.parse(parse(readFileSync(path, "utf8")), groups);
  }

  /** Same policy with community groups re-expanded from a fresh group list. */
  withGroups(groups: GroupInfo[]): Policy {
    return new Policy(this.data, groups);
  }

  /** True when some chat entry is a community (groups must be fetched). */
  get hasCommunities(): boolean {
    return Object.values(this.data.chats).some((c) => "community" in c);
  }

  get chatCount(): number {
    return this.chats.size;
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

  /** Whether sends by this agent need human confirmation. Unknown agents: true (fail closed). */
  confirmSends(agent: string): boolean {
    return Object.hasOwn(this.data.agents, agent) ? this.data.agents[agent]!.confirm_sends : true;
  }

  /** Chats visible to an agent, with effective perms. */
  chatsFor(agent: string): { alias: string; name?: string; perms: Perm[] }[] {
    const a = this.agents.find((x) => x.name === agent);
    if (!a) return [];
    return [...a.chats].map((alias) => {
      const c = this.chats.get(alias)!;
      return c.name === undefined ? { alias, perms: c.perms } : { alias, name: c.name, perms: c.perms };
    });
  }

  /** Resolve alias to chat if agent holds perm on it. Throws Denied otherwise (same message for every case). */
  authorize(agent: string, alias: string, perm: Perm): Chat {
    const a = this.agents.find((x) => x.name === agent);
    const chat = this.chats.get(alias);
    if (!a || !chat || !a.chats.has(alias) || !chat.perms.includes(perm)) {
      throw new Denied(`chat "${alias}" not found or "${perm}" not permitted`);
    }
    if (perm !== "read" && !this.data.sends_enabled) throw new Denied("sending is disabled");
    return { ...chat };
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
