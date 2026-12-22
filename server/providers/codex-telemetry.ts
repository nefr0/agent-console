import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { linesWith } from "../history.ts";

export function codexTokenEvent(row: any) {
  if (row?.type === "compacted")
    return {
      observedAt: Date.parse(row.timestamp) || undefined,
      context: { reset: true, source: "codex/last_request" },
    };
  const p = row?.type === "event_msg" ? row.payload : undefined;
  if (p?.type !== "token_count") return undefined;
  const last = p.info?.last_token_usage;
  const used = last?.total_tokens ?? Number(last?.input_tokens) + Number(last?.output_tokens);
  return {
    observedAt: Date.parse(row.timestamp) || undefined,
    ...(Number.isFinite(used) && used >= 0
      ? { context: { used, max: p.info.model_context_window, source: "codex/last_request" } }
      : {}),
    ...(p.rate_limits ? { rateLimits: p.rate_limits } : {}),
  };
}

export interface CodexSpawnPrompt {
  callId: string;
  prompt: string;
}

function spawnPrompt(row: any): CodexSpawnPrompt | undefined {
  const payload = row?.type === "response_item" ? row.payload : undefined;
  if (payload?.type === "function_call" && payload.name === "spawn_agent") {
    let args: any;
    try {
      args = JSON.parse(payload.arguments || "{}");
    } catch {
      return undefined;
    }
    if (typeof payload.call_id !== "string" || typeof args?.message !== "string") return undefined;
    return {
      callId: payload.call_id,
      prompt: args.message,
    };
  }
  return undefined;
}
// One directory walk serves every thread looking up its session at once (boot restores them all); misses retry after 2 s.
let listing: { at: number; root: string; files: string[] } | undefined;
function sessionFile(root: string, session: string) {
  if (!listing || listing.root !== root || Date.now() - listing.at > 2000) {
    listing = { at: Date.now(), root, files: [] };
    try {
      listing.files = [...fs.globSync("**/*.jsonl", { cwd: root })];
    } catch {}
  }
  const match = listing.files.find((f) => f.endsWith(`${session}.jsonl`));
  return match && path.join(root, match);
}
// Tail only new bytes, bounded to 512 KiB. Prompts and completions never leave this reader.
export class CodexTelemetry {
  private file?: string;
  private offset = 0;
  private partial = Buffer.alloc(0);
  private searched = 0;
  constructor(privateSession: string) {
    this.session = privateSession;
  }
  private session: string;
  setFile(file: string): void {
    this.file = file;
  }
  setSession(session: string): void {
    this.session = session;
  }
  private resolveFile(): void {
    if (this.file || !/^[\w-]+$/.test(this.session) || Date.now() - this.searched <= 2000) return;
    this.searched = Date.now();
    const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
    this.file = sessionFile(root, this.session);
  }
  read() {
    this.resolveFile();
    if (!this.file) return [];
    const stat = fs.statSync(this.file, { throwIfNoEntry: false });
    if (!stat || stat.size === this.offset) return [];
    if (stat.size < this.offset) {
      this.offset = 0;
      this.partial = Buffer.alloc(0);
    }
    const start = Math.max(this.offset, stat.size - 512 * 1024);
    const buf = Buffer.alloc(stat.size - start);
    const fd = fs.openSync(this.file, "r");
    try {
      fs.readSync(fd, buf, 0, buf.length, start);
    } finally {
      fs.closeSync(fd);
    }
    let body =
      start === this.offset && this.partial.length ? Buffer.concat([this.partial, buf]) : buf;
    if (start > this.offset) body = body.subarray(body.indexOf(10) + 1);
    const last = body.lastIndexOf(10);
    this.partial = Buffer.from(body.subarray(last + 1));
    this.offset = stat.size;
    // Only token counts and compactions matter; never decode the transcript lines around them.
    return linesWith(body.subarray(0, last + 1), ['"token_count"', '"compacted"']).flatMap((l) => {
      try {
        const ev = codexTokenEvent(JSON.parse(l));
        return ev ? [ev] : [];
      } catch {
        return [];
      }
    });
  }

  readSpawnPrompts(): CodexSpawnPrompt[] {
    this.resolveFile();
    if (!this.file) return [];
    try {
      const stat = fs.statSync(this.file, { throwIfNoEntry: false });
      if (!stat) return [];
      const start = Math.max(0, stat.size - 512 * 1024);
      const buffer = Buffer.alloc(stat.size - start);
      const fd = fs.openSync(this.file, "r");
      try {
        fs.readSync(fd, buffer, 0, buffer.length, start);
      } finally {
        fs.closeSync(fd);
      }
      const body = (start ? buffer.subarray(buffer.indexOf(10) + 1) : buffer).toString();
      const records = body.split("\n").flatMap((line) => {
        try {
          const prompt = spawnPrompt(JSON.parse(line));
          return prompt ? [prompt] : [];
        } catch {
          return [];
        }
      });
      const calls = new Map<string, CodexSpawnPrompt>();
      for (const record of records) calls.set(record.callId, record);
      return [...calls.values()];
    } catch {
      return [];
    }
  }
}
