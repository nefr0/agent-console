// The port keeps answering after Headroom's breaker stopped it: requests reach the right provider and a break never crashes the server.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ac-headroom-fallback-"));
process.env.AGENT_CONSOLE_RUN = scratch;
const { directTarget, serveDirect } = await import("../server/headroom-fallback.ts");
const target = (url: string, headers: http.IncomingHttpHeaders = {}) =>
  directTarget({ url, headers });
const claude = { "anthropic-version": "2023-06-01" };

assert.deepEqual(target("/v1/messages?beta=true", claude), {
  host: "api.anthropic.com",
  path: "/v1/messages?beta=true",
});
assert.deepEqual(target("/v1/responses", { "chatgpt-account-id": "a" }), {
  host: "chatgpt.com",
  path: "/backend-api/codex/responses",
});
assert.deepEqual(target("/v1/responses", { authorization: "Bearer k" }), {
  host: "api.openai.com",
  path: "/v1/responses",
});
assert.equal(target("/v1/models", { authorization: "Bearer k" }), undefined, "never guess");
assert.equal(target("//evil.example/v1/messages", claude), undefined);
assert.equal(target("http://evil.example/v1/messages", claude), undefined);
assert.equal(target("/livez"), undefined, "the health check must not see a proxy here");

const seen: { path?: string; host?: string; bytes: number }[] = [];
let aborted = 0;
let finish: (() => void) | undefined;
const provider = http.createServer((req, res) => {
  let bytes = 0;
  req.on("data", (chunk) => {
    bytes += chunk.length;
  });
  req.on("end", () => {
    seen.push({ path: req.url, host: req.headers.host, bytes });
    if (req.url === "/v1/messages/reset") return void req.socket.destroy();
    res.on("close", () => {
      if (!res.writableEnded) aborted++;
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("first");
    finish = () => res.end("last");
  });
});
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = (provider.address() as net.AddressInfo).port;

// The dying proxy still holds the port when the fallback starts.
const dying = net.createServer();
await new Promise<void>((resolve) => dying.listen(0, "127.0.0.1", resolve));
const port = (dying.address() as net.AddressInfo).port;
const direct = serveDirect(port, ((options: http.RequestOptions, reply: any) =>
  http.request({ ...options, host: "127.0.0.1", port: providerPort }, reply)) as any);
const until = async (done: () => unknown, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(what);
};
const send = (url: string, options: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${port}${url}`, {
    method: "POST",
    body: "x".repeat(3_000_000),
    ...options,
    headers: { ...claude, ...options.headers },
  });

try {
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(direct.listening(), false);
  dying.close();
  await until(direct.listening, "takes the port as soon as it is free");

  const reply = await send("/v1/messages?beta=true");
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("content-type"), "text/event-stream");
  const reader = reply.body!.getReader();
  const text = async () => new TextDecoder().decode((await reader.read()).value);
  assert.equal(await text(), "first", "streams before the reply is complete");
  finish!();
  assert.equal(await text(), "last");
  assert.deepEqual(seen, [
    { path: "/v1/messages?beta=true", host: "api.anthropic.com", bytes: 3_000_000 },
  ]);

  await assert.rejects(
    send("/v1/messages/reset"),
    "a broken provider connection breaks the client",
  );
  const stop = new AbortController();
  await send("/v1/messages", { signal: stop.signal });
  stop.abort();
  await until(() => aborted === 1, "a client that leaves ends the provider request");

  assert.equal((await fetch(`http://127.0.0.1:${port}/livez`)).status, 404);
  const upgrade = http.get({
    port,
    host: "127.0.0.1",
    path: "/v1/responses",
    headers: { "chatgpt-account-id": "a", connection: "Upgrade", upgrade: "websocket" },
  });
  const refused = await new Promise<http.IncomingMessage>((resolve) =>
    upgrade.on("response", resolve),
  );
  assert.equal(refused.statusCode, 426, "Codex falls back to HTTP on this status");
  assert.equal(seen.length, 3, "neither reached a provider");

  direct.close();
  await assert.rejects(send("/v1/messages"));
  console.log("PASS a stopped Headroom proxy is replaced by direct provider connections");
} finally {
  direct.close();
  provider.close();
  provider.closeAllConnections();
  fs.rmSync(scratch, { recursive: true, force: true });
}
