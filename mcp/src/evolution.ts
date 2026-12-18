/** Minimal Evolution API v2 client. Uses the per-instance token, never the global key. */
import type { GroupInfo } from "./policy.js";

export class EvolutionError extends Error {}

export interface MessageKey {
  id: string;
  remoteJid: string;
  fromMe: boolean;
  participant?: string;
}

export interface MessageRecord {
  key: MessageKey;
  pushName?: string | null;
  messageType?: string;
  messageTimestamp?: number | string;
  message?: Record<string, any> | null;
}

export class Evolution {
  constructor(
    private readonly baseUrl: string,
    private readonly instance: string,
    private readonly token: string,
    private readonly timeoutMs = 20_000,
  ) {}

  private post<T>(route: string, body: unknown): Promise<T> {
    return this.request<T>("POST", route, body);
  }

  private async request<T>(method: "GET" | "POST", route: string, body?: unknown, query = "", timeoutMs = this.timeoutMs): Promise<T> {
    const url = `${this.baseUrl}/${route}/${encodeURIComponent(this.instance)}${query}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: body === undefined ? { apikey: this.token } : { "content-type": "application/json", apikey: this.token },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch (e) {
      throw new EvolutionError(`evolution ${route}: ${(e as Error).name}`);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new EvolutionError(`evolution ${route}: HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  async findMessages(remoteJid: string, take: number, page = 1, id?: string): Promise<MessageRecord[]> {
    const r = await this.post<{ messages?: { records?: MessageRecord[] } }>("chat/findMessages", {
      where: { key: id ? { remoteJid, id } : { remoteJid } },
      offset: take,
      page,
    });
    // Defense in depth: never trust the filter alone.
    return (r.messages?.records ?? []).filter((m) => m.key?.remoteJid === remoteJid && (!id || m.key.id === id));
  }

  /** Every group the account is in, with community links. Slow with many groups (asks WhatsApp live). */
  async fetchAllGroups(timeoutMs = 600_000): Promise<GroupInfo[]> {
    const r = await this.request<unknown>("GET", "group/fetchAllGroups", undefined, "?getParticipants=false", timeoutMs);
    if (!Array.isArray(r)) throw new EvolutionError("evolution group/fetchAllGroups: unexpected response");
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    return r
      .filter((g) => g && typeof g === "object" && typeof g.id === "string")
      .map((g) => ({
        id: g.id,
        subject: str(g.subject),
        linkedParent: str(g.linkedParent),
        isCommunity: g.isCommunity === true,
        isCommunityAnnounce: g.isCommunityAnnounce === true,
      }));
  }

  getMedia(key: MessageKey) {
    return this.post<{ mimetype?: string; fileName?: string; base64?: string; mediaType?: string }>(
      "chat/getBase64FromMediaMessage",
      { message: { key } },
    );
  }

  sendText(jid: string, text: string) {
    return this.post<{ key?: MessageKey }>("message/sendText", { number: jid, text, linkPreview: false });
  }

  sendMedia(jid: string, m: { mediatype: string; mimetype: string; media: string; fileName?: string; caption?: string }) {
    return this.post<{ key?: MessageKey }>("message/sendMedia", { number: jid, ...m });
  }
}

const MEDIA_KEYS = ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage", "documentWithCaptionMessage"];

/** Reduce a raw record to the fields an agent needs. */
export function simplify(m: MessageRecord) {
  const msg = m.message ?? {};
  const doc = msg.documentWithCaptionMessage?.message?.documentMessage ?? msg.documentMessage;
  const text: string | undefined =
    msg.conversation ??
    msg.extendedTextMessage?.text ??
    msg.imageMessage?.caption ??
    msg.videoMessage?.caption ??
    doc?.caption ??
    undefined;
  const mediaKey = MEDIA_KEYS.find((k) => k in msg);
  return {
    id: m.key.id,
    from_me: m.key.fromMe,
    sender: m.key.fromMe ? "me" : (m.pushName ?? null),
    timestamp: m.messageTimestamp ? new Date(Number(m.messageTimestamp) * 1000).toISOString() : null,
    type: m.messageType ?? null,
    text: text ?? null,
    media: mediaKey ? { kind: mediaKey.replace("Message", "").replace("WithCaption", ""), file_name: doc?.fileName ?? null } : null,
  };
}
