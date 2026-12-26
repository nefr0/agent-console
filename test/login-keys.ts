// Key sign-in (#571): a real browser with a virtual PRF authenticator enrolls and signs in through a fixture that routes
// like docs/console-url.caddy, and the gateway refuses everything else. Run: node test/login-keys.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { WebSocket } from "ws";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ac-login-keys-"));
const data = path.join(scratch, "data");
for (const dir of ["home", "data", "run"]) fs.mkdirSync(path.join(scratch, dir), { mode: 0o700 });

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
const [mainPort, gatePort, edgePort, headroomPort] = [
  await freePort(),
  await freePort(),
  await freePort(),
  await freePort(),
];
const edgeHost = `localhost:${edgePort}`;
const origin = `http://${edgeHost}`;
const secret = "fixture-proxy-secret";
fs.writeFileSync(
  path.join(data, "login-gateway.json"),
  JSON.stringify({ origin, peer: "127.0.0.1", port: gatePort, mainPort }),
);
process.env.AGENT_CONSOLE_DATA = data;
const { keyTokenValid, makeToken, tokenValid } = await import("../server/auth.ts");
const { addressFacing, loadGatewayConfig } = await import("../server/login-gateway.ts");
assert.equal(loadGatewayConfig(mainPort)?.port, gatePort);
assert.equal(loadGatewayConfig(mainPort + 1), null, "a scratch server leaves the gateway alone");
assert.equal(addressFacing("127.0.0.9"), "127.0.0.1");
assert.equal(addressFacing("203.0.113.9"), null);
const passwordCookie = `__Host-ac_session=${makeToken()}`;
assert.equal(tokenValid(makeToken()), true);
assert.equal(keyTokenValid(makeToken()), false, "a password session is not a key session");
assert.equal(tokenValid(makeToken("unknown-key")), false, "a session dies with its key");

// Stands in for the proxy. Until the first key exists, requests without a key session go to the signed-in loopback
// port, as in recovery; after that everything goes to the gateway.
let gateOnly = false;
const edge = http.createServer((req, res) => {
  const toGate =
    gateOnly ||
    /^\/login(?:\/|\?|$)/.test(req.url!) ||
    /__Host-ac_session=/.test(req.headers.cookie || "");
  const coder = {
    host: `127.0.0.1:${mainPort}`,
    cookie: passwordCookie,
    ...(req.headers.origin === origin ? { origin: `http://127.0.0.1:${mainPort}` } : {}),
  };
  const upstream = http.request(
    {
      host: "127.0.0.1",
      port: toGate ? gatePort : mainPort,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, ...(toGate ? {} : coder) },
    },
    (reply) => {
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    },
  );
  upstream.on("error", () => res.writeHead(502).end());
  req.pipe(upstream);
});
await new Promise<void>((resolve) => edge.listen(edgePort, "127.0.0.1", resolve));

let output = "";
const child = spawn(process.execPath, [path.join(root, "server/index.ts")], {
  cwd: root,
  env: {
    ...process.env,
    HOME: path.join(scratch, "home"),
    PORT: String(mainPort),
    AGENT_CONSOLE_RUN: path.join(scratch, "run"),
    AGENT_CONSOLE_MOCK: "1",
    AGENT_CONSOLE_HEADROOM: "0",
    AGENT_CONSOLE_HEADROOM_PORT: String(headroomPort),
    AGENT_CONSOLE_PUBLIC_HOST: edgeHost,
    AGENT_CONSOLE_PROXY_SECRET_SHA256: (await import("node:crypto"))
      .createHash("sha256")
      .update(secret)
      .digest("hex"),
  },
});
const bound = new Promise<void>((resolve, reject) => {
  const keep = (chunk: Buffer) => {
    output += String(chunk);
    if (output.includes("login gateway: 127.0.0.1")) resolve();
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  child.once("exit", () => reject(new Error(`server stopped early:\n${output}`)));
});

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };
function gate(method: string, url: string, headers: object = {}, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: gatePort,
        path: url,
        method,
        headers: { host: edgeHost, origin, "content-type": "application/json", ...headers },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      },
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const socketOutcome = (cookie: string) =>
  new Promise<string>((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${gatePort}/ws`, {
      headers: { host: edgeHost, origin, cookie },
    });
    socket.once("message", () => {
      socket.close();
      resolve("open");
    });
    socket.once("error", (error) => resolve(error.message));
  });

const browser = await chromium.launch();
try {
  await bound;

  // ---- nothing but the sign-in page is open, and the other sign-ins count for nothing here
  const html = { accept: "text/html" };
  const home = await gate("GET", "/?share_text=hi", html);
  assert.equal(home.status, 302);
  assert.equal(home.headers.location, "/login?share_text=hi");
  assert.match((await gate("GET", "/login")).body, /Sign in with passkey/);
  for (const sheet of ["style.css", "host-card.css"])
    assert.equal((await gate("GET", `/login/static/${sheet}`)).status, 200, sheet);
  assert.equal((await gate("GET", "/login/static/app.js")).status, 404);
  const { PASSWORD } = await import("../server/auth.ts");
  for (const [method, url, headers, body] of [
    ["GET", "/api/login-keys", {}],
    ["GET", "/api/login-keys", { cookie: passwordCookie }],
    ["GET", "/api/login-keys", { "x-agent-console-proxy": secret }],
    ["GET", "/login/../api/login-keys", {}],
    ["GET", "/login-keys", {}],
    ["POST", "/login", {}, { password: PASSWORD }],
    ["POST", "/api/login-keys/options", {}],
    ["POST", "/api/agent-tools/anything", {}, {}],
    ["POST", "/api/model-request", {}, {}],
    ["POST", "/v1/metrics", {}, {}],
  ] as [string, string, object, unknown?][])
    assert.equal((await gate(method, url, headers, body)).status, 401, `${method} ${url}`);
  assert.equal((await gate("GET", "/login", { host: "evil.test" })).status, 421);
  assert.match(await socketOutcome(passwordCookie), /403/);
  assert.equal((await gate("POST", "/login/options")).status, 409, "no key enrolled yet");
  assert.equal((await gate("POST", "/login/options", { origin: "https://evil.test" })).status, 403);

  // ---- enroll behind the existing sign-in, then sign in with the key
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const devtools = await context.newCDPSession(page);
  await devtools.send("WebAuthn.enable");
  const authenticator = {
    protocol: "ctap2",
    ctap2Version: "ctap2_1",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    hasPrf: true,
    isUserVerified: true,
    automaticPresenceSimulation: true,
  } as const;
  const { authenticatorId } = await devtools.send("WebAuthn.addVirtualAuthenticator", {
    options: authenticator,
  });
  await page.goto(`${origin}/login-keys`);
  if (process.env.OUT) await page.screenshot({ path: `${process.env.OUT}/login-keys-empty.png` });
  await page.getByRole("button", { name: "Set up this device" }).click();
  await page.getByText("Key added.").waitFor();
  if (process.env.OUT) await page.screenshot({ path: `${process.env.OUT}/login-keys-added.png` });
  gateOnly = true;
  const saved = JSON.parse(fs.readFileSync(path.join(data, "login-keys.json"), "utf8"));
  assert.equal(saved.keys.length, 1);
  assert.equal(Buffer.from(saved.keys[0].mldsaPublicKey, "base64url").length, 1952);
  assert.equal(fs.statSync(path.join(data, "login-keys.json")).mode & 0o777, 0o600);

  // hold the browser's proof back and try forged variants of it first
  let proof: any;
  await page.route("**/login/verify", async (route) => {
    proof = route.request().postDataJSON();
    await route.abort();
  });
  await page.getByRole("link", { name: "Try it" }).click();
  if (process.env.OUT) await page.screenshot({ path: `${process.env.OUT}/login-key.png` });
  await page.getByRole("button", { name: "Sign in with passkey" }).click();
  await page.locator("#err:not(:empty)").waitFor();
  assert.deepEqual(
    proof.response.clientExtensionResults,
    {},
    "the PRF output stays in the browser",
  );
  const flip = (encoded: string) => {
    const bytes = Buffer.from(encoded, "base64url");
    bytes[bytes.length - 20] ^= 1;
    return bytes.toString("base64url");
  };
  const { response, mldsaSignature } = proof;
  const signature = flip(response.response.signature);
  for (const [name, forged] of Object.entries({
    "no ML-DSA signature": { response },
    "wrong ML-DSA signature": { response, mldsaSignature: flip(mldsaSignature) },
    "wrong passkey signature": {
      response: { ...response, response: { ...response.response, signature } },
      mldsaSignature,
    },
    "unknown key": { response: { ...response, id: "AAAA" }, mldsaSignature },
    "empty body": {},
  }))
    assert.equal((await gate("POST", "/login/verify", {}, forged)).status, 401, name);
  const accepted = await gate("POST", "/login/verify", {}, proof);
  assert.equal(accepted.status, 200, accepted.body);
  assert.equal((await gate("POST", "/login/verify", {}, proof)).status, 401, "a replay is refused");
  const session = accepted.headers["set-cookie"]![0].split(";")[0];
  assert.equal((await gate("GET", "/api/login-keys", { cookie: session })).status, 200);
  assert.equal(await socketOutcome(session), "open");

  // the same through the page
  await page.unroute("**/login/verify");
  await page.getByRole("button", { name: "Sign in with passkey" }).click();
  await page.waitForURL(`${origin}/`);
  const cookies = await context.cookies(origin);
  const issued = cookies.find((cookie) => cookie.name === "__Host-ac_session");
  assert.ok(issued?.httpOnly && issued.secure && issued.sameSite === "Strict");

  // a link from another site comes without the Strict cookie; it still ends signed in, where it was going
  await page.route("https://elsewhere.test/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<a href="${origin}/?share_text=hi#thread=none">open</a>`,
    }),
  );
  await page.goto("https://elsewhere.test/");
  const landed = page.waitForRequest((req) => new URL(req.url()).pathname === "/login");
  await page.getByRole("link", { name: "open" }).click();
  await landed;
  await page.waitForURL((url) => url.origin === origin && url.pathname === "/");

  // ---- the only key stays; removing a key ends its sessions
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto(`${origin}/login-keys`);
  const removeButtons = page.getByRole("button", { name: /^Remove key/ });
  await removeButtons.click();
  await page.getByText("This is the only key.").waitFor();
  assert.equal((await gate("GET", "/api/login-keys", { cookie: session })).status, 200);
  await devtools.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
  await devtools.send("WebAuthn.addVirtualAuthenticator", { options: authenticator });
  await page.getByRole("button", { name: "Set up this device" }).click();
  await page.getByText("Key added.").waitFor();
  assert.equal(await removeButtons.count(), 2);
  await removeButtons.first().click();
  await page.getByText("Key removed.").waitFor();
  assert.equal(await removeButtons.count(), 1);
  assert.equal((await gate("GET", "/api/login-keys", { cookie: session })).status, 401);
  console.log("login-keys ok");
} catch (error) {
  console.error(output.slice(-3000));
  throw error;
} finally {
  await browser.close();
  child.removeAllListeners("exit");
  child.kill("SIGTERM");
  edge.close();
  edge.closeAllConnections();
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}
