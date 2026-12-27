import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
  access,
  lstat,
  open,
  opendir,
  readdir,
  readlink,
  realpath,
  stat as statPath,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { RequestHandler } from "express";
import { contextDirs } from "./cwd-hints.ts";

export const MAX_VIEW_BYTES = 1 << 20;
export const TREE_PAGE_SIZE = 200;
const TREE_SCAN_SIZE = 1000;
const MAX_TREE_OFFSET = 100_000;

export class ViewError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

// Credential stores and secrets. Editing, checkpoints and diffs refuse these; the read-only viewer does not.
// Check both the requested name and the real target so a friendly symlink cannot expose a hidden secret.
export function sensitive(file: string): boolean {
  const parts = file.split(path.sep).map((part) => part.toLowerCase());
  if (
    parts.some((part) =>
      [".git", ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker"].includes(part),
    )
  )
    return true;
  const name = parts.at(-1) || "";
  if (
    /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pgpass|\.pypirc|\.git-credentials|\.?credentials(?:\..*)?|\.claude\.json|\.mcp\.json|mcp-auth\.json|auth\.json|password|secret|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|\.\w*_history)$/.test(
      name,
    )
  )
    return true;
  if (/\.(?:pem|key|p12|pfx|keystore)$/.test(name)) return true;
  const home = os.homedir();
  return [".config", ".local/share/keyrings"].some((dir) => inside(path.join(home, dir), file));
}

// Paths that may be opened for editing: the thread folder, the rest of home and temp, minus secrets.
export function reachable(root: string, file: string): boolean {
  return (
    !sensitive(file) && [root, os.homedir(), os.tmpdir(), "/tmp"].some((dir) => inside(dir, file))
  );
}

const DENIED = "This file is outside your home folder or contains private credentials.";

function pathExists(file: string) {
  return access(file).then(
    () => true,
    () => false,
  );
}

// Folders the thread's tool calls worked in (cd targets, edited files), newest first.
async function contextMatch(cwd: string, requested: string, threadId?: string, any = false) {
  if (!threadId) return undefined;
  for (const dir of contextDirs(threadId, cwd)) {
    const child = path.join(dir, requested);
    if ((any || !sensitive(child)) && (await pathExists(child))) return child;
  }
  return undefined;
}

async function subfolderHits(cwd: string, requested: string, any = false) {
  const hits: string[] = [];
  for (const entry of await readdir(cwd, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules")
      continue;
    const child = path.join(cwd, entry.name, requested);
    if ((any || !sensitive(child)) && (await pathExists(child))) hits.push(child);
  }
  return hits;
}

// Agents often cite paths relative to a subproject they cd'd into (public/render.js while the thread cwd is ~/repos).
// When a relative path is missing under cwd, accept it if exactly one immediate subfolder holds it.
async function resolveRelative(cwd: string, requested: string, threadId?: string, any = false) {
  const direct = path.resolve(cwd, requested);
  if (await pathExists(direct)) return direct;
  const fromContext = await contextMatch(cwd, requested, threadId, any);
  if (fromContext) return fromContext;
  const hits = await subfolderHits(cwd, requested, any);
  return hits.length === 1 ? hits[0] : direct;
}

async function resolveCandidate(cwd: string, requested: string, threadId?: string, any = false) {
  const expanded = requested.startsWith("~/")
    ? path.join(os.homedir(), requested.slice(2))
    : requested;
  return path.isAbsolute(expanded) || expanded.split("/").includes("..")
    ? path.resolve(cwd, expanded)
    : await resolveRelative(cwd, expanded, threadId, any);
}

export async function scopedPath(cwd: string, requested: string, threadId?: string) {
  const root = await realpath(cwd);
  const candidate = await resolveCandidate(cwd, requested, threadId);
  if (!reachable(path.resolve(cwd), candidate) && !reachable(root, candidate))
    throw new ViewError(403, DENIED);
  const target = await realpath(candidate);
  if (!reachable(root, target)) throw new ViewError(403, DENIED);
  return { root, target, candidate };
}

// The signed-in owner may view any file the server user can read. Read-only routes only; edits use scopedPath.
async function viewPath(cwd: string, requested: string, threadId?: string) {
  const root = await realpath(cwd);
  const candidate = await resolveCandidate(cwd, requested, threadId, true);
  return { root, target: await realpath(candidate), candidate };
}

// Link chain for a requested path (max 8 hops) so the viewer can show what a symlink points to.
async function linkChain(root: string, candidate: string) {
  const chain: { path: string; to: string; inside: boolean }[] = [];
  let current = candidate;
  for (let hop = 0; hop < 8; hop++) {
    const info = await lstat(current).catch(() => undefined);
    if (!info?.isSymbolicLink()) break;
    const to = path.resolve(path.dirname(current), await readlink(current));
    chain.push({ path: current, to, inside: inside(root, to) });
    current = to;
  }
  return chain;
}

function fileMeta(
  stat: { mode: number; uid: number; mtimeMs: number; size: number; nlink: number },
  chain: { path: string; to: string; inside: boolean }[],
) {
  return {
    size: stat.size,
    mode: (stat.mode & 0o777).toString(8).padStart(3, "0"),
    uid: stat.uid,
    mtime: Math.round(stat.mtimeMs),
    nlink: stat.nlink,
    symlink: chain.length ? chain : undefined,
  };
}

function openTarget(target: string, directory = false): Promise<FileHandle> {
  // Nonblocking avoids waiting on pipes; no-follow prevents a swapped final symlink.
  return open(
    target,
    fs.constants.O_RDONLY |
      fs.constants.O_NOFOLLOW |
      fs.constants.O_NONBLOCK |
      (directory ? fs.constants.O_DIRECTORY : 0),
  );
}

function imageType(bytes: Buffer): string | null {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp";
  return null;
}

const MEDIA_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
};
const ISO_BOXES = ["ftyp", "moov", "mdat", "wide", "free", "skip"];

// Extension picks the type; magic bytes must agree so a renamed text file is never served as media.
function mediaMagic(ext: string, head: Buffer): boolean {
  const ascii = (from: number, to: number) => head.subarray(from, to).toString("latin1");
  switch (ext) {
    case ".webm":
      return head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3;
    case ".wav":
      return head.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE";
    case ".mp3":
      return (
        ascii(0, 3) === "ID3" || (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0)
      );
    case ".aac":
      return (
        ascii(0, 3) === "ID3" || (head.length >= 2 && head[0] === 0xff && (head[1] & 0xf6) === 0xf0)
      );
    case ".ogg":
    case ".oga":
    case ".opus":
      return ascii(0, 4) === "OggS";
    case ".flac":
      return ascii(0, 4) === "fLaC";
    default:
      return head.length >= 12 && ISO_BOXES.includes(ascii(4, 8));
  }
}

function mediaType(file: string, head: Buffer): string | null {
  const ext = path.extname(file).toLowerCase();
  const type = MEDIA_TYPES[ext];
  return type && mediaMagic(ext, head) ? type : null;
}

const identity = (root: string, target: string) => ({
  root,
  path: target,
  name: path.basename(target),
});

/** Read up to `limit` bytes; a longer file is cut there. */
async function readStart(handle: FileHandle, statSize: number, limit: number) {
  const buffer = Buffer.alloc(Math.min(statSize + 1, limit));
  let size = 0;
  while (size < buffer.length) {
    const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
    if (!bytesRead) break;
    size += bytesRead;
  }
  if (size > statSize) throw new ViewError(409, "This file changed while opening. Open it again.");
  return buffer.subarray(0, size);
}

function decodeText(bytes: Buffer, truncated: boolean): string {
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
      stream: truncated, // the cut may split a character: drop it instead of failing
    });
  } catch {
    throw new ViewError(415, "Only UTF-8 text files can be viewed.");
  }
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(content))
    throw new ViewError(415, "Only text files can be viewed.");
  return content;
}

async function sniffFile(handle: FileHandle, target: string) {
  const head = Buffer.alloc(16);
  const peek = await handle.read(head, 0, head.length, 0);
  const media_type = imageType(head.subarray(0, peek.bytesRead));
  // Audio and video stream from /api/file-media with Range, so they have no preview size limit.
  const stream_type = media_type ? null : mediaType(target, head.subarray(0, peek.bytesRead));
  return { media_type, stream_type };
}

async function readProjectFile(cwd: string, requested: string, binary = false, threadId?: string) {
  const { root, target, candidate } = await viewPath(cwd, requested, threadId);
  const handle = await openTarget(target);
  let streaming = false;
  try {
    const stat = await handle.stat();
    const meta = fileMeta(stat, await linkChain(root, candidate));
    if (!stat.isFile())
      throw new ViewError(415, "Only regular text and image files can be viewed.");
    const { media_type, stream_type } = await sniffFile(handle, target);
    if (stream_type && !binary)
      return {
        kind: "media" as const,
        ...identity(root, target),
        media_type: stream_type,
        bytes: stat.size,
        meta,
      };
    if (binary && !media_type)
      throw new ViewError(415, "Only PNG, JPEG, GIF and WebP images can be previewed.");
    // Metadata does not read the whole image; the authenticated image request does.
    if (media_type) {
      streaming = binary;
      return {
        kind: "image" as const,
        ...identity(root, target),
        media_type,
        bytes: stat.size,
        meta,
        handle: binary ? handle : undefined, // the caller streams and closes it
      };
    }
    const truncated = stat.size > MAX_VIEW_BYTES;
    const content = decodeText(await readStart(handle, stat.size, MAX_VIEW_BYTES), truncated);
    return {
      kind: "text" as const,
      ...identity(root, target),
      content,
      truncated,
      bytes: stat.size,
      meta,
    };
  } finally {
    if (!streaming) await handle.close();
  }
}

function requestPath(requested: unknown): string {
  if (
    typeof requested !== "string" ||
    !requested ||
    requested.length > 8192 ||
    requested.includes("\0")
  )
    throw new ViewError(400, "Choose a valid file path.");
  return requested;
}

function failure(error: any) {
  if (error instanceof ViewError) return { status: error.status, error: error.message };
  if (["ENOENT", "ENOTDIR"].includes(error?.code))
    return { status: 404, error: "The file or folder no longer exists." };
  if (["EACCES", "EPERM", "ELOOP"].includes(error?.code))
    return { status: 403, error: "This file or folder cannot be previewed." };
  return { status: 415, error: "This file or folder cannot be previewed." };
}

function timing(res: Parameters<RequestHandler>[1], start: number, kind: "file" | "tree") {
  const ms = Math.round((performance.now() - start) * 100) / 100;
  res.setHeader("Server-Timing", `${kind};dur=${ms}`);
  return ms;
}

export type Lookup = (id: string) => { cwd: string; id?: string } | undefined;

// These routes mount after authentication. Every request resolves scope afresh;
// relative paths start from the selected thread's real cwd or the fixed repos root.
export function viewerScope(query: Record<string, unknown>, lookup: Lookup) {
  if (query.scope !== undefined) {
    if (query.scope !== "repos" || query.thread !== undefined)
      throw new ViewError(400, "Choose a valid file scope.");
    return {
      cwd: path.join(os.homedir(), "repos"),
      threadId: undefined as string | undefined,
      params: { scope: "repos" },
    };
  }
  const thread = typeof query.thread === "string" ? lookup(query.thread) : undefined;
  if (!thread) throw new ViewError(404, "Unknown thread.");
  return { cwd: thread.cwd, threadId: thread.id, params: { thread: String(query.thread) } };
}

/** Send bytes start..end; the stream owns the descriptor and closes it. */
function streamFile(
  res: Parameters<RequestHandler>[1],
  handle: FileHandle,
  start: number,
  end: number,
) {
  const stream = handle.createReadStream({ start, end });
  res.on("close", () => stream.destroy());
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

export function fileViewer(lookup: Lookup, binary = false): RequestHandler {
  return async (req, res) => {
    const start = performance.now();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const scope = viewerScope(req.query, lookup);
      const file = await readProjectFile(
        scope.cwd,
        requestPath(req.query.path),
        binary,
        scope.threadId,
      );
      const read_ms = timing(res, start, "file");
      if (binary && file.kind === "image" && file.handle) {
        res.setHeader("Content-Type", file.media_type!);
        res.setHeader("Content-Disposition", "inline");
        res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
        res.setHeader("Content-Length", file.bytes);
        return streamFile(res, file.handle, 0, file.bytes - 1);
      }
      const route =
        file.kind === "image" ? "file-image" : file.kind === "media" ? "file-media" : undefined;
      const url = route
        ? `/api/${route}?${new URLSearchParams({ ...scope.params, path: file.path })}`
        : undefined;
      res.json({ ...file, url, read_ms });
    } catch (error) {
      timing(res, start, "file");
      const result = failure(error);
      res.status(result.status).json({ error: result.error });
    }
  };
}

/** Parse a single `Range: bytes=` spec against `size`. null = ignore the header (serve 200), "bad" = 416. */
export function parseRange(
  header: unknown,
  size: number,
): { start: number; end: number } | null | "bad" {
  if (typeof header !== "string" || !header.startsWith("bytes=")) return null;
  const spec = header.slice(6).trim();
  if (spec.includes(",")) return null;
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m || (m[1] === "" && m[2] === "")) return "bad";
  let start: number, end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (!n) return "bad";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || start >= size || end < start) return "bad";
  return { start, end };
}

function assertMediaExtension(target: string) {
  if (!MEDIA_TYPES[path.extname(target).toLowerCase()])
    throw new ViewError(
      415,
      "Only MP4, WebM and MOV video or MP3, WAV, M4A, AAC, Ogg and FLAC audio can be played.",
    );
}

async function sniffMedia(handle: FileHandle, target: string): Promise<string> {
  const head = Buffer.alloc(16);
  const peek = await handle.read(head, 0, head.length, 0);
  const type = mediaType(target, head.subarray(0, peek.bytesRead));
  if (!type) throw new ViewError(415, "This file is not playable media.");
  return type;
}

function applyMediaHeaders(
  res: Parameters<RequestHandler>[1],
  type: string,
  range: { start: number; end: number } | null,
  size: number,
) {
  const [start, end] = range ? [range.start, range.end] : [0, size - 1];
  res.status(range ? 206 : 200);
  if (range) res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  return { start, end };
}

// Audio and video for inline players. Same path rules as the viewer; streamed from the opened descriptor with HTTP Range
// so phones can seek. Only known media containers (extension + magic bytes) are served, always inline under a locked-down CSP.
export function fileMedia(lookup: Lookup): RequestHandler {
  return async (req, res) => {
    res.setHeader("Cache-Control", "private, no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    let handle: FileHandle | undefined;
    try {
      const scope = viewerScope(req.query, lookup);
      const { root, target } = await viewPath(
        scope.cwd,
        requestPath(req.query.path),
        scope.threadId,
      );
      assertMediaExtension(target);
      handle = await openTarget(target);
      const stat = await handle.stat();
      if (!stat.isFile()) throw new ViewError(415, "Only regular media files can be played.");
      const type = await sniffMedia(handle, target);
      const range = parseRange(req.headers.range, stat.size);
      if (range === "bad") {
        res.setHeader("Content-Range", `bytes */${stat.size}`);
        throw new ViewError(416, "Invalid byte range.");
      }
      const { start, end } = applyMediaHeaders(res, type, range, stat.size);
      if (stat.size === 0 || req.method === "HEAD") {
        res.setHeader("Content-Length", stat.size === 0 ? 0 : end - start + 1);
        await handle.close();
        return void res.end();
      }
      res.setHeader("Content-Length", end - start + 1);
      streamFile(res, handle, start, end);
      handle = undefined;
    } catch (error) {
      await handle?.close().catch(() => {});
      const result = failure(error);
      res.status(result.status).json({ error: result.error });
    }
  };
}

type TreeEntry = { name: string; path: string; kind: "directory" | "file"; link?: string };

function treeOffset(rawCursor: unknown): number {
  const offset =
    rawCursor === undefined
      ? 0
      : typeof rawCursor === "string" && /^\d{1,6}$/.test(rawCursor)
        ? Number(rawCursor)
        : -1;
  if (offset < 0 || offset > MAX_TREE_OFFSET) throw new ViewError(400, "Invalid folder cursor.");
  return offset;
}

async function entryKind(entry: fs.Dirent, child: string) {
  let kind: "directory" | "file" | undefined = entry.isDirectory()
    ? "directory"
    : entry.isFile()
      ? "file"
      : undefined;
  // Symlinks (CLAUDE.md and AGENTS.md in ~/repos) list as their target kind; broken links are omitted.
  if (!kind && entry.isSymbolicLink()) {
    const real = await realpath(child).catch(() => undefined);
    if (real) {
      const info = await statPath(real).catch(() => undefined);
      kind = info?.isDirectory() ? "directory" : info?.isFile() ? "file" : undefined;
    }
  }
  return kind;
}

async function treeEntry(entry: fs.Dirent, child: string, kind: "directory" | "file") {
  return {
    name: entry.name,
    path: child,
    kind,
    ...(entry.isSymbolicLink() ? { link: await readlink(child).catch(() => undefined) } : {}),
  } as TreeEntry;
}

async function scanTree(dir: fs.Dir, target: string, offset: number) {
  const entries: TreeEntry[] = [];
  let index = 0,
    done = false;
  while (index < offset) {
    if (!(await dir.read())) {
      done = true;
      break;
    }
    index++;
  }
  while (
    !done &&
    index < offset + TREE_SCAN_SIZE &&
    index < MAX_TREE_OFFSET &&
    entries.length < TREE_PAGE_SIZE
  ) {
    const entry = await dir.read();
    if (!entry) {
      done = true;
      break;
    }
    index++;
    const child = path.join(target, entry.name);
    const kind = await entryKind(entry, child);
    if (kind) entries.push(await treeEntry(entry, child, kind));
  }
  return { entries, index, done };
}

async function listTree(target: string, offset: number) {
  const handle = await openTarget(target, true);
  try {
    const dir = await opendir(
      process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : target,
      {
        bufferSize: 64,
      },
    );
    try {
      return await scanTree(dir, target, offset);
    } finally {
      await dir.close();
    }
  } finally {
    await handle.close();
  }
}

// Include the complete decoded JSON payload size (including this field).
function encodeSized(result: { bytes: number }) {
  let encoded = JSON.stringify(result);
  while (result.bytes !== Buffer.byteLength(encoded)) {
    result.bytes = Buffer.byteLength(encoded);
    encoded = JSON.stringify(result);
  }
  return encoded;
}

// One level only, using Dirent types (stat only for symlinks). Special files
// are omitted.
// The cursor counts raw directory entries so filtered entries cannot stall paging.
export function fileTree(lookup: Lookup): RequestHandler {
  return async (req, res) => {
    const start = performance.now();
    res.setHeader("Cache-Control", "no-store");
    try {
      const scope = viewerScope(req.query, lookup);
      const { root, target } = await viewPath(
        scope.cwd,
        requestPath(req.query.path ?? "."),
        scope.threadId,
      );
      const offset = treeOffset(req.query.cursor);
      const { entries, index, done } = await listTree(target, offset);
      const read_ms = timing(res, start, "tree");
      const result = {
        root,
        path: target,
        parent: target === root ? null : path.dirname(target),
        entries,
        cursor: done || index >= MAX_TREE_OFFSET ? null : String(index),
        truncated: !done,
        limit_reached: !done && index >= MAX_TREE_OFFSET,
        bytes: 0,
        read_ms,
      };
      res.type("json").send(encodeSized(result));
    } catch (error) {
      timing(res, start, "tree");
      const result = failure(error);
      res.status(result.status).json({ error: result.error });
    }
  };
}
