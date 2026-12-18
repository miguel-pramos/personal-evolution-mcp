import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkMedia, Denied, Policy, RateLimiter } from "../src/policy.js";

const TOKEN_A = "a".repeat(43);
const TOKEN_B = "b".repeat(43);
const h = (t: string) => createHash("sha256").update(t).digest("hex");

const base = () => ({
  chats: {
    joao: { jid: "5511999999999@s.whatsapp.net", perms: ["read", "send_text", "send_media"] },
    familia: { jid: "120363012345678901@g.us", perms: ["read"] },
    trabalho: { jid: "5511888888888@s.whatsapp.net", perms: ["read", "send_text"] },
  },
  agents: {
    claude: { token_sha256: h(TOKEN_A), chats: ["joao", "familia"] },
    bot: { token_sha256: h(TOKEN_B), chats: ["trabalho"] },
  },
  limits: { media_mime: ["image/png", "application/pdf"] },
});

describe("policy validation", () => {
  it("applies defaults", () => {
    const p = Policy.parse(base());
    expect(p.limits.send_per_chat_per_min).toBe(6);
    expect(p.data.sends_enabled).toBe(true);
    expect(p.confirmSends("claude")).toBe(true);
  });
  it("confirm_sends can be turned off per agent; unknown agents must confirm", () => {
    const raw = base();
    (raw.agents.bot as any).confirm_sends = false;
    const p = Policy.parse(raw);
    expect(p.confirmSends("bot")).toBe(false);
    expect(p.confirmSends("claude")).toBe(true);
    expect(p.confirmSends("nobody")).toBe(true);
  });
  it("rejects unknown keys (strict)", () => {
    expect(() => Policy.parse({ ...base(), extra: 1 })).toThrow();
  });
  it("rejects agent referencing unknown chat", () => {
    const b = base();
    b.agents.claude.chats.push("ghost");
    expect(() => Policy.parse(b)).toThrow(/unknown chat/);
  });
  it("rejects malformed jid and duplicate tokens", () => {
    const b = base();
    b.chats.joao.jid = "5511999999999";
    expect(() => Policy.parse(b)).toThrow();
    const c = base();
    c.agents.bot.token_sha256 = c.agents.claude.token_sha256;
    expect(() => Policy.parse(c)).toThrow(/duplicate/);
  });
  it("rejects unsupported mime in allowlist", () => {
    expect(() => Policy.parse({ ...base(), limits: { media_mime: ["text/html"] } })).toThrow();
  });
});

describe("authentication", () => {
  const p = Policy.parse(base());
  it("maps token to agent", () => {
    expect(p.authenticate(TOKEN_A)).toBe("claude");
    expect(p.authenticate(TOKEN_B)).toBe("bot");
  });
  it("rejects wrong, short and empty tokens", () => {
    expect(p.authenticate("c".repeat(43))).toBeNull();
    expect(p.authenticate("short")).toBeNull();
    expect(p.authenticate("")).toBeNull();
  });
});

describe("authorization (default deny)", () => {
  const p = Policy.parse(base());
  it("allows chat in agent scope with perm", () => {
    expect(p.authorize("claude", "joao", "send_text").jid).toBe("5511999999999@s.whatsapp.net");
  });
  it("denies chat outside agent scope", () => {
    expect(() => p.authorize("claude", "trabalho", "read")).toThrow(Denied);
  });
  it("denies missing perm", () => {
    expect(() => p.authorize("claude", "familia", "send_text")).toThrow(Denied);
  });
  it("denies unknown alias, prototype keys and unknown agent", () => {
    expect(() => p.authorize("claude", "nobody", "read")).toThrow(Denied);
    expect(() => p.authorize("claude", "__proto__", "read")).toThrow(Denied);
    expect(() => p.authorize("claude", "constructor", "read")).toThrow(Denied);
    expect(() => p.authorize("ghost", "joao", "read")).toThrow(Denied);
  });
  it("uses the same message for unknown and forbidden chats", () => {
    const msg = (alias: string) => {
      try {
        p.authorize("claude", alias, "read");
      } catch (e) {
        return (e as Error).message.replace(alias, "X");
      }
    };
    expect(msg("trabalho")).toBe(msg("nobody"));
  });
  it("kill switch blocks sends but not reads", () => {
    const k = Policy.parse({ ...base(), sends_enabled: false });
    expect(() => k.authorize("claude", "joao", "send_text")).toThrow(/disabled/);
    expect(k.authorize("claude", "joao", "read").alias).toBe("joao");
  });
  it("lists only agent chats", () => {
    expect(p.chatsFor("bot").map((c) => c.alias)).toEqual(["trabalho"]);
    expect(p.chatsFor("ghost")).toEqual([]);
  });
});

describe("rate limiter", () => {
  it("enforces per-key window", () => {
    const r = new RateLimiter(60_000);
    expect(r.take("a", 2, 0)).toBe(true);
    expect(r.take("a", 2, 1)).toBe(true);
    expect(r.take("a", 2, 2)).toBe(false);
    expect(r.take("b", 2, 2)).toBe(true);
    expect(r.take("a", 2, 60_001)).toBe(true);
  });
});

describe("media validation", () => {
  const limits = Policy.parse(base()).limits;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]).toString("base64");
  const pdf = Buffer.from("%PDF-1.7\n" + "x".repeat(40)).toString("base64");
  it("accepts matching content", () => {
    expect(checkMedia(png, "image/png", limits)).toBe("image");
    expect(checkMedia(pdf, "application/pdf", limits)).toBe("document");
  });
  it("rejects mime not in allowlist", () => {
    expect(() => checkMedia(png, "image/jpeg", limits)).toThrow(/not allowed/);
  });
  it("rejects spoofed content", () => {
    expect(() => checkMedia(pdf, "image/png", limits)).toThrow(/does not match/);
  });
  it("rejects data: prefix and junk", () => {
    expect(() => checkMedia(`data:image/png;base64,${png}`, "image/png", limits)).toThrow(/plain base64/);
    expect(() => checkMedia("not base64!!", "image/png", limits)).toThrow(/plain base64/);
  });
  it("rejects oversized media", () => {
    const small = { ...limits, max_media_bytes: 1024 };
    const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(4096)]).toString("base64");
    expect(() => checkMedia(big, "image/png", small)).toThrow(/exceeds/);
  });
});

describe("communities", () => {
  const COMM = "120363046098907169@g.us";
  const raw = () => ({
    chats: {
      ger: { community: COMM, perms: ["read"], exclude: ["120363000000000003@g.us"] },
      joao: { jid: "5511999999999@s.whatsapp.net", perms: ["read", "send_text"] },
    },
    agents: { claude: { token_sha256: h(TOKEN_A), chats: ["ger", "joao"] } },
  });
  const groups = [
    { id: COMM, subject: "GER Unicamp", isCommunity: true },
    { id: "120363000000000001@g.us", subject: "GER Unicamp", linkedParent: COMM, isCommunityAnnounce: true },
    { id: "120363000000000002@g.us", subject: "[GER] Recursos Robóticos 🦆💰", linkedParent: COMM },
    { id: "120363000000000003@g.us", subject: "Excluído", linkedParent: COMM },
    { id: "120363000000000004@g.us", subject: "[GER] RH", linkedParent: COMM },
    { id: "120363000000000005@g.us", subject: "[GER] RH", linkedParent: COMM },
    { id: "120363000000000006@g.us", subject: "🦆🦆", linkedParent: COMM },
    { id: "120363000000000007@g.us", subject: "Outra comunidade", linkedParent: "120363999999999999@g.us" },
  ];

  it("expands to subgroups with readable aliases, skipping parent, excluded and foreign groups", () => {
    const p = Policy.parse(raw(), groups);
    const list = p.chatsFor("claude");
    expect(list.map((c) => c.alias).sort()).toEqual(
      ["ger.000006", "ger.avisos", "ger.recursos-roboticos", "ger.rh", "ger.rh-2", "joao"].sort(),
    );
    expect(list.find((c) => c.alias === "ger.recursos-roboticos")!.name).toBe("[GER] Recursos Robóticos 🦆💰");
    expect(p.authorize("claude", "ger.avisos", "read").jid).toBe("120363000000000001@g.us");
    expect(() => p.authorize("claude", "ger.avisos", "send_text")).toThrow(Denied);
    expect(() => p.authorize("claude", "ger", "read")).toThrow(Denied);
  });
  it("expands to nothing until groups are known, then refreshes", () => {
    const p = Policy.parse(raw());
    expect(p.hasCommunities).toBe(true);
    expect(p.chatsFor("claude").map((c) => c.alias)).toEqual(["joao"]);
    expect(p.withGroups(groups).chatsFor("claude")).toHaveLength(6);
  });
  it("rejects community entries with a jid or bad id", () => {
    const b: any = raw();
    b.chats.ger.jid = COMM;
    expect(() => Policy.parse(b)).toThrow();
    const c: any = raw();
    c.chats.ger.community = "5511999999999@s.whatsapp.net";
    expect(() => Policy.parse(c)).toThrow();
  });
});
