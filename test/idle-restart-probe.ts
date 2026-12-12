// probeHello (scripts/idle-restart.mjs) on a fake WebSocket server: an open socket waits for a slow hello (#347), a wrong build fails,
// and a server that is not up yet is retried.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ac-probe-"));
const port = await new Promise<number>((resolve) => {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1", () => {
    const { port: free } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(free));
  });
});
Object.assign(process.env, {
  PORT: String(port),
  AGENT_CONSOLE_DATA: scratch,
  AGENT_CONSOLE_PASSWORD: "probe-test",
});
const { HELLO_WAIT_MS, probeHello } = await import("../scripts/idle-restart.mjs");

const logWrite = console.log;
console.log = () => {};

function fakeServer(build: string, helloAfterMs: number | null): Promise<WebSocketServer> {
  return new Promise((resolve) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port }, () => resolve(server));
    server.on("connection", (socket) => {
      if (helloAfterMs === null) return;
      const timer = setTimeout(
        () => socket.send(JSON.stringify({ t: "hello", build })),
        helloAfterMs,
      );
      socket.once("close", () => clearTimeout(timer));
    });
  });
}
const stop = (server: WebSocketServer) => {
  for (const client of server.clients) client.terminate();
  return new Promise((resolve) => server.close(resolve));
};

async function fakeQueuedUpgrade() {
  const server = http.createServer();
  const webSockets = new WebSocketServer({ noServer: true });
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request, socket, head) => {
    const timer = setTimeout(() => {
      webSockets.handleUpgrade(request, socket, head, (client) => {
        client.send(JSON.stringify({ t: "hello", build: "want" }));
      });
    }, 150);
    socket.once("close", () => clearTimeout(timer));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return async () => {
    for (const client of webSockets.clients) client.terminate();
    for (const socket of sockets) socket.destroy();
    await Promise.all([
      new Promise<void>((resolve) => webSockets.close(() => resolve())),
      new Promise<void>((resolve) => server.close(() => resolve())),
    ]);
  };
}

try {
  assert.equal(HELLO_WAIT_MS, 60_000);
  const stopQueuedUpgrade = await fakeQueuedUpgrade();
  try {
    assert.deepEqual(await probeHello("want", 600), { ok: true, build: "want" });
  } finally {
    await stopQueuedUpgrade();
  }

  // Slower than the old fixed 1500 ms attempt, and the server comes up 300 ms after the probe starts.
  const late = delay(300).then(() => fakeServer("want", 2000));
  const slow = await probeHello("want", 8000);
  assert.deepEqual(slow, { ok: true, build: "want" });
  await stop(await late);

  const wrong = await fakeServer("other", 0);
  assert.deepEqual(await probeHello("want", 3000), { ok: false, build: "other" });
  await stop(wrong);

  const silent = await fakeServer("want", null);
  const started = Date.now();
  assert.deepEqual(await probeHello("want", 600), { ok: false, build: null });
  assert.ok(Date.now() - started >= 550, "waits for hello until the deadline");
  await stop(silent);
} finally {
  console.log = logWrite;
  fs.rmSync(scratch, { recursive: true, force: true });
}
console.log("idle-restart probe ok");
process.exit(0);
