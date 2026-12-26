import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import ipaddr from "ipaddr.js";
import { cookieFrom, DATA_DIR, keyTokenValid } from "./auth.ts";

// The way in that does not pass Coder (#571): the reverse proxy on the VPS connects here over the container bridge.
// Unlike the loopback port, nothing in front of it authenticates, so only the sign-in page is open. Every other
// request needs a session opened with a sign-in key: the password and Coder's proxy header count for nothing here.
export type GatewayConfig = {
  /** Browser origin of the console; sign-in keys are bound to it. */
  origin: string;
  /** The only address allowed to connect: the reverse proxy, as seen from this machine. */
  peer: string;
  port: number;
  /** Loopback port of the server this belongs to: a scratch server on a copied data directory must not open it. */
  mainPort: number;
};

const OPEN_ROUTES = new Set(["GET /login", "POST /login/options", "POST /login/verify"]);
const PROXY_HEADER = "x-agent-console-proxy";
const BIND_TRIES = 20;

const isPort = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) > 0 && Number(value) < 65536;
const isOrigin = (value: unknown): value is string => {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.origin === value && (url.protocol === "https:" || url.hostname === "localhost");
};

/** login-gateway.json in the data directory; without it the gateway and key sign-in are off. */
export function loadGatewayConfig(ownPort: number): GatewayConfig | null {
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "login-gateway.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      console.error("login-gateway.json is not readable JSON; key sign-in is off.");
    return null;
  }
  const { origin, peer, port, mainPort } = raw ?? {};
  if (isOrigin(origin) && net.isIPv4(peer) && isPort(port) && isPort(mainPort))
    return mainPort === ownPort ? { origin, peer, port, mainPort } : null;
  console.error("login-gateway.json needs origin, peer, port and mainPort; key sign-in is off.");
  return null;
}

/** Our own address on the peer's network, so the port is never bound on any other interface. */
export function addressFacing(peer: string): string | null {
  const target = ipaddr.IPv4.parse(peer);
  const local = Object.values(os.networkInterfaces())
    .flat()
    .find((entry) => {
      if (entry?.family !== "IPv4" || !entry.cidr) return false;
      return target.match(ipaddr.IPv4.parseCIDR(entry.cidr));
    });
  return local?.address ?? null;
}

const arrivals = new WeakSet<http.IncomingMessage>();
export const viaGateway = (req: http.IncomingMessage) => arrivals.has(req);

const keySession = (req: http.IncomingMessage) => keyTokenValid(cookieFrom(req.headers.cookie));

function openRoute(req: http.IncomingMessage): boolean {
  const route = String(req.url).split("?")[0];
  return (
    OPEN_ROUTES.has(`${req.method} ${route}`) ||
    (req.method === "GET" && route.startsWith("/login/static/"))
  );
}

function refuse(req: http.IncomingMessage, res: http.ServerResponse) {
  const page = req.method === "GET" && String(req.headers.accept || "").includes("text/html");
  if (!page) return void res.writeHead(401).end();
  const url = String(req.url);
  // Keep the Android share-target query so a share survives signing in.
  const query = url.startsWith("/?") ? url.slice(1) : "";
  res.writeHead(302, { Location: `/login${query}`, "Cache-Control": "no-store" }).end();
}

type Inner = {
  request: http.RequestListener;
  upgrade: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void;
};

export function createGateway(config: GatewayConfig, inner: Inner): http.Server {
  const host = new URL(config.origin).host;
  const arrive = (req: http.IncomingMessage) => {
    delete req.headers[PROXY_HEADER];
    arrivals.add(req);
    return req.headers.host === host;
  };
  const server = http.createServer((req, res) => {
    if (!arrive(req)) return void res.writeHead(421).end();
    if (openRoute(req) || keySession(req)) return inner.request(req, res);
    refuse(req, res);
  });
  server.on("connection", (socket) => {
    if (socket.remoteAddress !== config.peer) socket.destroy();
  });
  server.on("upgrade", (req, socket, head) => {
    if (arrive(req) && keySession(req)) return inner.upgrade(req, socket, head);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  return server;
}

/** Binds next to the main port. A failure is logged, never fatal: the loopback way in keeps working. */
export function listenGateway(server: http.Server, config: GatewayConfig) {
  const address = addressFacing(config.peer);
  if (!address) {
    console.error(
      `login gateway: no interface on the network of ${config.peer}; key sign-in is off.`,
    );
    return;
  }
  let tries = 0;
  server.on("error", (error: NodeJS.ErrnoException) => {
    // The previous server may still hold the port for a moment during a restart handoff.
    if (error.code === "EADDRINUSE" && (tries += 1) < BIND_TRIES)
      return void setTimeout(() => server.listen(config.port, address), 500).unref();
    console.error(`login gateway: ${error.message}`);
  });
  server.on("listening", () =>
    console.log(`login gateway: ${address}:${config.port} for ${config.origin}`),
  );
  server.listen(config.port, address);
}
