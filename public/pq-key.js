// The browser half of the post-quantum sign-in (#571); server/login-keys.ts verifies what this signs.
// The ML-DSA-65 private key is never stored: each use derives it again from the passkey's PRF output, which the
// authenticator releases only after the fingerprint or face check, and wipes it after one signature.
import { ml_dsa65 } from "./vendor/noble-ml-dsa.js";

const text = new TextEncoder();
const PRF = { eval: { first: text.encode("agent-console/login-key/v1") } };
const { base64URLStringToBuffer, bufferToBase64URLString } = window.SimpleWebAuthnBrowser;

export class NoPrfError extends Error {}

async function callJson(method, url, body) {
  const reply = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await reply.json().catch(() => ({}));
  if (!reply.ok) throw new Error(data.error || `Request failed (${reply.status}).`);
  return data;
}

async function signingKey(prfOutput) {
  const material = await crypto.subtle.importKey("raw", prfOutput, "HKDF", false, ["deriveBits"]);
  const seed = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: text.encode("ml-dsa-65") },
    material,
    256,
  );
  return ml_dsa65.keygen(new Uint8Array(seed));
}

async function boundMessage(label, parts) {
  const digests = await Promise.all(
    parts.map((part) => crypto.subtle.digest("SHA-256", base64URLStringToBuffer(part))),
  );
  return new Uint8Array(await new Blob([text.encode(`${label}\0`), ...digests]).arrayBuffer());
}

async function signOnce(prfOutput, label, parts) {
  const message = await boundMessage(label, parts);
  const { secretKey, publicKey } = await signingKey(prfOutput);
  const signature = ml_dsa65.sign(message, secretKey);
  secretKey.fill(0);
  return {
    mldsaPublicKey: bufferToBase64URLString(publicKey),
    mldsaSignature: bufferToBase64URLString(signature),
  };
}

/* takes the PRF output out of the reply, so it can never be sent anywhere */
function takePrf(response) {
  const output = response.clientExtensionResults?.prf?.results?.first;
  response.clientExtensionResults = {};
  return output;
}

async function assertPasskey(options) {
  const response = await window.SimpleWebAuthnBrowser.startAuthentication({
    optionsJSON: { ...options, extensions: { ...options.extensions, prf: PRF } },
  });
  return { response, prfOutput: takePrf(response) };
}

/* some authenticators give no PRF output while creating a passkey, only when using it */
async function prfFromNewPasskey(rpId, created) {
  const challenge = bufferToBase64URLString(crypto.getRandomValues(new Uint8Array(32)));
  const { prfOutput } = await assertPasskey({
    rpId,
    challenge,
    userVerification: "required",
    allowCredentials: [
      { id: created.id, type: "public-key", transports: created.response.transports },
    ],
  });
  if (!prfOutput) throw new NoPrfError("This passkey provider cannot hold a quantum-safe key.");
  return prfOutput;
}

export async function signIn() {
  const options = await callJson("POST", "/login/options");
  const { response, prfOutput } = await assertPasskey(options);
  if (!prfOutput) throw new NoPrfError("This passkey provider cannot hold a quantum-safe key.");
  const { clientDataJSON, authenticatorData, signature } = response.response;
  const { mldsaSignature } = await signOnce(prfOutput, "agent-console/login/v1", [
    clientDataJSON,
    authenticatorData,
    signature,
  ]);
  await callJson("POST", "/login/verify", { response, mldsaSignature });
}

export async function addKey(name) {
  const options = await callJson("POST", "/api/login-keys/options");
  const response = await window.SimpleWebAuthnBrowser.startRegistration({
    optionsJSON: { ...options, extensions: { ...options.extensions, prf: PRF } },
  });
  const prfOutput = takePrf(response) || (await prfFromNewPasskey(options.rp.id, response));
  const proof = await signOnce(prfOutput, "agent-console/enroll/v1", [
    response.response.clientDataJSON,
    response.response.attestationObject,
  ]);
  return callJson("POST", "/api/login-keys", { response, name, ...proof });
}

export const listKeys = () => callJson("GET", "/api/login-keys");
export const removeKey = (keyId) =>
  callJson("DELETE", `/api/login-keys/${encodeURIComponent(keyId)}`);

export const errorText = (error) =>
  error.name === "NotAllowedError" ? "Passkey prompt closed. Try again." : error.message;
