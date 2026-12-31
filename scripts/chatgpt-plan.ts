import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  accessToken,
  directory,
  issuer,
  permission,
  readPlan,
  resource,
  storePlan,
  tokenRequest,
  updateModels,
} from "../server/providers/plan-account.ts";

const host = "127.0.0.1:18476";
const redirect = "http://" + host + "/auth/callback";
const random = () => randomBytes(32).toString("base64url");

function attempt() {
  const state = random(),
    nonce = random(),
    verifier = random();
  const registration = readPlan("registration");
  if (!readPlan("host")) storePlan("host", "urn:uuid:" + randomUUID());
  const params = new URLSearchParams({
    client_id: registration?.client || "dynamic_agent_client",
    ...(!registration ? { agent_name_hint: "agent_console" } : {}),
    ext_agent_host_id: readPlan("host"),
    response_type: "code",
    redirect_uri: redirect,
    scope: "openid profile email offline_access resource.invoke " + permission,
    resource,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  return {
    state,
    nonce,
    verifier,
    registration,
    location: issuer + "/api/accounts/authorize?" + params,
  };
}

async function authorize(query: URLSearchParams, pending: ReturnType<typeof attempt>) {
  const client = pending.registration?.client || query.get("client_id");
  const code = query.get("code");
  if (query.has("error") || !client || client === "dynamic_agent_client" || !code)
    throw new Error("Sign-in declined.");
  const tokens = await tokenRequest({
    grant_type: "authorization_code",
    client_id: client,
    code,
    code_verifier: pending.verifier,
    redirect_uri: redirect,
  });
  const keys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
  const { payload } = await jwtVerify(tokens.id_token, keys, {
    issuer,
    audience: client,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "sub", "nonce"],
  });
  if (
    payload.nonce !== pending.nonce ||
    !tokens.scope?.split(" ").includes(permission) ||
    !tokens.refresh_token
  )
    throw new Error("Missing permission.");
  if (pending.registration && pending.registration.subject !== payload.sub)
    throw new Error("Account mismatch.");
  storePlan("registration", { client, subject: payload.sub });
  storePlan("session", { ...tokens, client_id: client });
  return await updateModels(tokens.access_token);
}

function login() {
  const pending = attempt();
  let used = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'");
    if (req.headers.host !== host || req.method !== "GET" || used) return res.writeHead(403).end();
    if (req.url === "/")
      return res
        .writeHead(200, { "Content-Type": "text/html" })
        .end(
          '<meta name="viewport" content="width=device-width"><title>Agent Console</title><h1>Agent Console</h1><p>Connect your ChatGPT plan for optional Codex models. This server saves credentials for future turns.</p><a href="/signin">Continue with ChatGPT</a>',
        );
    if (req.url === "/signin") return res.writeHead(302, { Location: pending.location }).end();
    const url = new URL("http://" + host + req.url);
    if (url.pathname !== "/auth/callback" || url.searchParams.get("state") !== pending.state)
      return res.writeHead(400).end();
    used = true;
    try {
      const count = await authorize(url.searchParams, pending);
      console.log("Connected", count, "models.");
      res.end("Connected. Close this tab and reload Agent Console.");
    } catch {
      process.exitCode = 1;
      console.error("ChatGPT sign-in or model discovery failed.");
      res.end("Could not connect. Retry agent-console-plan login.");
    } finally {
      server.close();
    }
  });
  server.listen(18476, "127.0.0.1", () => console.log("Open http://" + host + "/"));
  setTimeout(() => server.close(), 600000).unref();
}

async function logout() {
  const saved = readPlan("session");
  if (!saved) return;
  const body = new URLSearchParams({
    token: saved.refresh_token,
    token_type_hint: "refresh_token",
    client_id: saved.client_id,
  });
  try {
    const result = await fetch(issuer + "/api/accounts/oauth/revoke", {
      method: "POST",
      body,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!result.ok) throw new Error();
  } catch {
    console.error("Remote revocation unconfirmed. Disconnect in ChatGPT settings.");
  }
  for (const name of ["session", "models"]) fs.rmSync(path.join(directory, name), { force: true });
}

async function main() {
  switch (process.argv[2]) {
    case "only":
      storePlan("plan-only", true);
      return;
    case "optional":
      fs.rmSync(path.join(directory, "plan-only"), { force: true });
      return;
    case "login":
      return login();
    case "logout":
      return logout();
    case "refresh":
      return updateModels(await accessToken());
    case "credential":
      if (!fs.fstatSync(1).isFIFO() && !fs.fstatSync(1).isSocket()) throw new Error();
      process.stdout.write(await accessToken());
      return;
    default:
      console.error("Usage: agent-console-plan login|refresh|logout|only|optional");
      process.exitCode = 1;
  }
}
main().catch(() => {
  console.error("ChatGPT plan unavailable. Run agent-console-plan login.");
  process.exitCode = 1;
});
