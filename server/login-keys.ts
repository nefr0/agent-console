import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import express from "express";
import { DATA_DIR, makeToken, setCookie, setKeyLookup } from "./auth.ts";

// Post-quantum sign-in (#571). One passkey prompt produces two signatures, and both must verify:
//   1. the passkey's own signature: bound to the console's origin, with user verification;
//   2. an ML-DSA-65 (FIPS 204) signature over the first one. The browser derives that private key from the passkey's
//      PRF output (public/pq-key.js), so only its public half ever reaches this server.
// Breaking elliptic curves therefore does not open a session. Sessions themselves are HMAC-SHA256 cookies (auth.ts).
const CHALLENGE_TTL = 2 * 60_000;
const MLDSA_SIGNATURE_BYTES = 3309;
const MLDSA_PUBLIC_BYTES = 1952;
const LOGIN_LABEL = "agent-console/login/v1";
const ENROLL_LABEL = "agent-console/enroll/v1";
const STORE_FILE = path.join(DATA_DIR, "login-keys.json");

type LoginKey = {
  id: string;
  keyId: string;
  publicKey: string;
  mldsaPublicKey: string;
  counter: number;
  transports?: string[];
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
};
type Store = { userID: string; keys: LoginKey[] };
type Purpose = "login" | "enroll";
type Handler = (req: express.Request, res: express.Response) => Promise<unknown> | unknown;

class LoginKeyError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/* ---------- store ---------- */
function loadStore(): Store {
  try {
    const saved = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
    if (Array.isArray(saved?.keys) && typeof saved.userID === "string") return saved;
    console.error("login-keys.json has an unknown shape; no sign-in key is active.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      console.error("login-keys.json is not readable; no sign-in key is active.");
  }
  return { userID: crypto.randomBytes(32).toString("base64url"), keys: [] };
}
let store = loadStore();
function saveStore(next: Store) {
  const temporary = `${STORE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, STORE_FILE);
  store = next;
}
setKeyLookup((keyId) => store.keys.some((key) => key.keyId === keyId));

const publicList = () =>
  store.keys.map((key) => ({
    id: key.id,
    name: key.name,
    createdAt: key.createdAt,
    lastUsedAt: key.lastUsedAt,
  }));

/* ---------- challenges ---------- */
// Challenges are signed instead of stored: /login/options is public, so a table would let anyone fill memory.
// Only a challenge that opened a session or added a key is remembered, until it expires, to refuse a replay.
const challengeSecret = crypto.randomBytes(32);
const spent = new Map<string, number>();
const challengeMac = (purpose: Purpose, body: Buffer) =>
  crypto.createHmac("sha256", challengeSecret).update(`${purpose}\0`).update(body).digest();

function newChallenge(purpose: Purpose): Uint8Array<ArrayBuffer> {
  const body = Buffer.alloc(32);
  body.writeUIntBE(Date.now() + CHALLENGE_TTL, 0, 6);
  crypto.randomFillSync(body, 6);
  return new Uint8Array(Buffer.concat([body, challengeMac(purpose, body)]));
}
function challengeValid(purpose: Purpose, challenge: string): boolean {
  const bytes = Buffer.from(challenge, "base64url");
  if (bytes.length !== 64) return false;
  const body = bytes.subarray(0, 32);
  return (
    crypto.timingSafeEqual(bytes.subarray(32), challengeMac(purpose, body)) &&
    body.readUIntBE(0, 6) > Date.now()
  );
}
function spend(clientDataJSON: string) {
  const now = Date.now();
  for (const [seen, expires] of spent) if (expires <= now) spent.delete(seen);
  const { challenge } = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8"));
  const nonce = Buffer.from(challenge, "base64url").toString("hex");
  if (spent.has(nonce)) throw new LoginKeyError(401, "That request was already used. Try again.");
  spent.set(nonce, now + CHALLENGE_TTL);
}

/* ---------- ML-DSA-65 ---------- */
const digest = (encoded: unknown) =>
  crypto
    .createHash("sha256")
    .update(Buffer.from(String(encoded), "base64url"))
    .digest();
/** What the ML-DSA key signs: a label, then the SHA-256 of each part of the passkey's reply (pq-key.js builds the same). */
const boundMessage = (label: string, parts: unknown[]) =>
  Buffer.concat([Buffer.from(`${label}\0`), ...parts.map(digest)]);

function mldsaValid(publicKey: unknown, message: Buffer, signature: unknown): boolean {
  if (typeof publicKey !== "string" || typeof signature !== "string") return false;
  const signed = Buffer.from(signature, "base64url");
  if (signed.length !== MLDSA_SIGNATURE_BYTES) return false;
  if (Buffer.from(publicKey, "base64url").length !== MLDSA_PUBLIC_BYTES) return false;
  try {
    const key = crypto.createPublicKey({
      key: { kty: "AKP", alg: "ML-DSA-65", pub: publicKey } as crypto.JsonWebKey,
      format: "jwk",
    });
    return crypto.verify(null, message, key, signed);
  } catch {
    return false;
  }
}

/* ---------- enrollment (behind the console's sign-in) ---------- */
const keyRefs = () => store.keys.map((key) => ({ id: key.id, transports: key.transports as any }));
const keyName = (value: unknown) =>
  String(value || "")
    .replace(/[\r\n\0]+/g, " ")
    .trim()
    .slice(0, 40) || `Device ${store.keys.length + 1}`;

const enrollOptions = (rpID: string) =>
  generateRegistrationOptions({
    rpName: "Agent Console",
    rpID,
    userName: "console sign-in",
    userDisplayName: "Agent Console sign-in",
    userID: isoBase64URL.toBuffer(store.userID),
    challenge: newChallenge("enroll"),
    attestationType: "none",
    excludeCredentials: keyRefs(),
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
  });

async function enrollVerify(origin: string, req: express.Request) {
  const { response, mldsaPublicKey, mldsaSignature, name } = req.body ?? {};
  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge: (challenge) => challengeValid("enroll", challenge),
    expectedOrigin: origin,
    expectedRPID: new URL(origin).hostname,
    requireUserVerification: true,
  }).catch(() => null);
  const message = boundMessage(ENROLL_LABEL, [
    response?.response?.clientDataJSON,
    response?.response?.attestationObject,
  ]);
  if (!verification?.verified || !mldsaValid(mldsaPublicKey, message, mldsaSignature))
    throw new LoginKeyError(400, "The key could not be verified. Try again.");
  spend(response.response.clientDataJSON);
  const { credential } = verification.registrationInfo;
  if (store.keys.some((key) => key.id === credential.id))
    throw new LoginKeyError(409, "This device already has a key.");
  const added: LoginKey = {
    id: credential.id,
    keyId: digest(mldsaPublicKey).toString("base64url").slice(0, 22),
    publicKey: isoBase64URL.fromBuffer(credential.publicKey),
    mldsaPublicKey,
    counter: credential.counter,
    transports: credential.transports,
    name: keyName(name),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };
  saveStore({ ...store, keys: [...store.keys, added] });
  console.log(`sign-in key added: ${added.name}`);
  return { ok: true, keys: publicList() };
}

function removeKey(req: express.Request) {
  const gone = store.keys.find((key) => key.id === req.params.id);
  if (!gone) throw new LoginKeyError(404, "No such key.");
  // Keys are the only way in from outside, so an empty store would lock everyone out.
  if (store.keys.length === 1)
    throw new LoginKeyError(409, "This is the only key. Set up another device first.");
  saveStore({ ...store, keys: store.keys.filter((key) => key !== gone) });
  console.log(`sign-in key removed: ${gone.name}`);
  return { ok: true, keys: publicList() };
}

/* ---------- sign-in (public) ---------- */
function loginOptions(rpID: string) {
  if (!store.keys.length) throw new LoginKeyError(409, "No key yet. Set up this device first.");
  return generateAuthenticationOptions({
    rpID,
    challenge: newChallenge("login"),
    userVerification: "required",
    allowCredentials: keyRefs(),
  });
}

async function passkeyCounter(origin: string, response: any, key: LoginKey) {
  const verification = await verifyAuthenticationResponse({
    response,
    expectedChallenge: (challenge) => challengeValid("login", challenge),
    expectedOrigin: origin,
    expectedRPID: new URL(origin).hostname,
    requireUserVerification: true,
    credential: {
      id: key.id,
      publicKey: isoBase64URL.toBuffer(key.publicKey),
      counter: key.counter,
      transports: key.transports as any,
    },
  }).catch(() => null);
  return verification?.verified ? verification.authenticationInfo.newCounter : null;
}

async function loginVerify(origin: string, req: express.Request, res: express.Response) {
  const { response, mldsaSignature } = req.body ?? {};
  const key = store.keys.find((item) => item.id === response?.id);
  if (!key) throw new LoginKeyError(401, "That key is not set up for this console.");
  const counter = await passkeyCounter(origin, response, key);
  const { clientDataJSON, authenticatorData, signature } = response.response ?? {};
  const message = boundMessage(LOGIN_LABEL, [clientDataJSON, authenticatorData, signature]);
  if (counter === null || !mldsaValid(key.mldsaPublicKey, message, mldsaSignature))
    throw new LoginKeyError(401, "The key could not be verified. Try again.");
  spend(clientDataJSON);
  const used = { ...key, counter, lastUsedAt: new Date().toISOString() };
  saveStore({ ...store, keys: store.keys.map((item) => (item.id === key.id ? used : item)) });
  res.setHeader("Set-Cookie", setCookie(makeToken(key.keyId)));
  return { ok: true };
}

/* ---------- routes ---------- */
function wrap(handler: Handler): express.RequestHandler {
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json(await handler(req, res));
    } catch (error) {
      if (error instanceof LoginKeyError)
        return void res.status(error.status).json({ error: error.message });
      console.error("sign-in key request failed", error);
      res.status(500).json({ error: "Sign-in failed. Try again." });
    }
  };
}
const json = express.json({ limit: "32kb" }); // an ML-DSA-65 public key and signature are about 7 KB as text

/** Mount before the sign-in check. */
export function mountKeyLogin(
  app: express.Express,
  origin: string,
  sameOrigin: express.RequestHandler,
) {
  const rpID = new URL(origin).hostname;
  app.post(
    "/login/options",
    sameOrigin,
    wrap(() => loginOptions(rpID)),
  );
  app.post(
    "/login/verify",
    sameOrigin,
    json,
    wrap((req, res) => loginVerify(origin, req, res)),
  );
}

/** Mount after the sign-in check: whoever can use the console can add a key to it. */
export function mountKeyAdmin(
  app: express.Express,
  origin: string,
  sameOrigin: express.RequestHandler,
) {
  const rpID = new URL(origin).hostname;
  app.get(
    "/api/login-keys",
    wrap(() => ({ origin, keys: publicList() })),
  );
  app.post(
    "/api/login-keys/options",
    sameOrigin,
    wrap(() => enrollOptions(rpID)),
  );
  app.post(
    "/api/login-keys",
    sameOrigin,
    json,
    wrap((req) => enrollVerify(origin, req)),
  );
  app.delete("/api/login-keys/:id", sameOrigin, wrap(removeKey));
}
