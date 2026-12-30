// Answers on Headroom's port once its breaker stopped it. Agents keep the address they started with, so without
// this every running turn fails with ECONNREFUSED. Requests go straight to the provider, uncompressed.
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { pipeline } from "node:stream";
import { diagnostic } from "./headroom-diagnostics.ts";

/** Judged by headers only that provider's client sends: a credential must never reach another provider. */
export function directTarget(req: Pick<IncomingMessage, "url" | "headers">) {
  const path = req.url ?? "";
  if (!path.startsWith("/v1/")) return;
  if (req.headers["anthropic-version"]) return { host: "api.anthropic.com", path };
  if (req.headers["chatgpt-account-id"])
    return { host: "chatgpt.com", path: `/backend-api/codex${path.slice("/v1".length)}` };
  if (path.startsWith("/v1/responses")) return { host: "api.openai.com", path };
}

export function serveDirect(port: number, request: typeof http.request = https.request) {
  let closed = false;
  const server = http.createServer((req, res) => {
    const target = directTarget(req);
    if (!target) return void res.writeHead(404).end();
    if (req.headers.upgrade) return void res.writeHead(426).end(); // Codex then uses plain HTTP instead of a WebSocket
    const { connection: _, ...headers } = req.headers;
    const upstream = request(
      { ...target, method: req.method, headers: { ...headers, host: target.host }, agent: false },
      (reply) => {
        res.writeHead(reply.statusCode!, reply.headers);
        pipeline(reply, res, () => {});
      },
    );
    // A connection that breaks on one side breaks on the other, so the agent retries as it would without a proxy.
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    pipeline(req, upstream, () => {});
  });
  const listen = () => {
    if (!closed) server.listen(port, "127.0.0.1");
  };
  server.on("listening", () => diagnostic("direct"));
  server.on("error", () => setTimeout(listen, 250).unref()); // the stopping proxy can hold the port for a few seconds
  listen();
  return {
    listening: () => server.listening,
    close() {
      closed = true;
      server.close();
      server.closeAllConnections();
    },
  };
}
