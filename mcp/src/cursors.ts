import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Per agent and chat "read up to" marker: unix seconds of the newest message the agent has read.
 * Persisted as JSON when a path is given; otherwise kept in memory (lost on restart).
 */
export class ReadCursors {
  private data: Record<string, number> = {};

  constructor(private readonly path?: string) {
    if (!path) return;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) if (typeof v === "number" && Number.isFinite(v)) this.data[k] = v;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(JSON.stringify({ evt: "cursors_load_failed", reason: String(e) }));
    }
  }

  private static key = (agent: string, alias: string) => `${agent}\u0000${alias}`;

  get(agent: string, alias: string): number {
    return this.data[ReadCursors.key(agent, alias)] ?? 0;
  }

  /** Move the marker forward only; reading older pages never marks newer messages unread again. */
  advance(agent: string, alias: string, ts: number) {
    const k = ReadCursors.key(agent, alias);
    if (!(ts > (this.data[k] ?? 0))) return;
    this.data[k] = ts;
    this.save();
  }

  private save() {
    if (!this.path) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (e) {
      console.error(JSON.stringify({ evt: "cursors_save_failed", reason: String(e) }));
    }
  }
}
