# Console URL and sign-in

The console URL is `https://console.nefro-dev-coder.duckdns.org/`.
The Coder dashboard remains at `https://nefro-dev-coder.duckdns.org/`.

## Routing and authentication

DuckDNS resolves the existing domain and wildcard to the VPS. Caddy terminates HTTPS
with the existing wildcard certificate and sends every console request to the login gateway in
the workspace (`172.17.0.2:7078`). Coder is not in the request path; it only runs the workspace.
The old app host `7070--$CODER_WORKSPACE_HOST_SUFFIX` redirects to the console URL with path and
query. Port 7070 stays owner-only in Coder and must not be exposed publicly.

## Key sign-in

One passkey prompt at `/login` produces two signatures, and `server/login-keys.ts` requires both:

1. the passkey's own signature, bound to this origin, with fingerprint or face verification;
2. an ML-DSA-65 (FIPS 204) signature over the first one. The browser derives that private key
   from the passkey's [PRF output](https://w3c.github.io/webauthn/#prf-extension) for each
   sign-in and never stores or sends it.

The session is an HMAC-SHA256 cookie that names its key, so removing a key signs out every
browser that used it. Caddy offers the hybrid `X25519MLKEM768` key exchange by default.

What stays classical: the TLS certificate (no public CA issues post-quantum ones yet), the
passkey's own signature on devices without ML-DSA passkeys, and the key exchange of browsers
older than Chrome 131, which do not offer `X25519MLKEM768`.

The login gateway (`server/login-gateway.ts`) binds only the container-bridge address, accepts
connections only from `peer`, and opens only the sign-in page. Every other request needs a key
session: the console password and Coder's proxy header do not work there. It is off without
`~/.config/agent-console/login-gateway.json`:

```json
{
  "origin": "https://console.nefro-dev-coder.duckdns.org",
  "peer": "172.17.0.1",
  "port": 7078,
  "mainPort": 7070
}
```

`peer` is the VPS as seen from the workspace container. If the container ever gets another
address than `172.17.0.2`, set `CONSOLE_GATEWAY=<address>:7078` in Caddy's environment file.

To add a device, open `/login` on it, choose a phone that already has a key in the passkey
prompt, then open **Security > Sign-in keys** (`/login-keys`) and choose **Set up this device**.
The passkey provider must support PRF; Google Password Manager does. Keys are stored in
`~/.config/agent-console/login-keys.json` (public halves only). The last key cannot be removed.

## Recovery: signing in through Coder

Use this when no enrolled device is left or the gateway does not answer. The console still accepts
requests that Coder's app proxy has authenticated, but only with the secret header that Caddy adds
(`server/auth.ts`, `viaCoder`). The current Caddy snippet never adds it. The earlier snippet, which
offers both ways in, is kept on the VPS as `console-url.caddy.with-coder`. From a terminal in the
Coder dashboard (`https://nefro-dev-coder.duckdns.org/`):

```sh
ssh vps 'cd /opt/coder/https/agent-console && cp console-url.caddy.with-coder console-url.caddy && systemctl reload caddy'
```

Open the console, sign in with Coder, set up a device, then install `docs/console-url.caddy` again.

The snippets `docs/console-url.caddy` and `docs/acode-caddy.caddy` use Caddy's `{$CODER_WORKSPACE_HOST_SUFFIX}` text substitution. Add two lines to `/etc/caddy/console-proxy.env` on the VPS (the Caddy unit loads it; mode 0600):

```
CODER_WORKSPACE_HOST_SUFFIX=main--<workspace>--<owner>.<domain>
CODER_CONTAINER=coder-<Owner>-<workspace>
```

The recovery snippet also reads `CONSOLE_PROXY_SECRET` from the same env file on the VPS (its value is set there at runtime and never committed).

## Failure paths

- A request without a key session gets the sign-in page, or 401 when it is not a page load.
- An expired session shows "Sign-in expired" in an open tab, with a button that signs in again.
- A stopped workspace, server or login gateway gives a proxy error. Start the workspace from the
  Coder dashboard, or see Recovery.
- An already-open old tab may need a reload before its WebSocket uses the alias.

PWA installations, browser notification permission, and push subscriptions belong to
an origin. Open the short URL and reinstall the PWA and enable notifications there.
Old bookmarks and deep links redirect; the new origin does not copy local browser data.

## Rollout and rollback

1. Keep port 7070 owner-only. Back up `/opt/coder/https/Caddyfile` on the VPS.
2. Install `docs/console-url.caddy` as `/opt/coder/https/agent-console/console-url.caddy`.
   Import it inside the existing wildcard site, before its general `reverse_proxy`.
   Keep the dashboard site, wildcard TLS, Acode headers, and triage route unchanged.
3. Validate with Caddy under its existing service environment, then reload Caddy.
   The wildcard access logger must redact `coder_application_connect_api_key_35e783`
   as well as the legacy `coder_application_connect_api_key`. Delete `Cookie`,
   `Authorization`, and `Referer` request headers and `Set-Cookie` and `Location`
   response headers from that logger: the canonical redirect can carry the callback
   key in `Location`. Never print the DuckDNS environment file or log login URLs.
4. Verify the acceptance checks below. Set `AGENT_CONSOLE_URL=https://console.nefro-dev-coder.duckdns.org/`
   in the Console environment file so `bin/agent-console url` prints the alias.
5. Roll back with the command in Recovery.

## Acceptance checks

Run `node test/console-url.ts` and `CADDY_BIN=/path/to/caddy python3 test/console-url-caddy.py`.
The Caddy integration suite uses isolated loopback servers and the actual snippet.
Run the repository suite with `AGENT_CONSOLE_PAGE=12 npm test`.

`node test/login-keys.ts` enrolls and signs in with a real browser and a virtual authenticator.

Verify on the real host before rollout is complete:

- Anonymous page requests end at `/login` and anonymous API requests get 401, without Console data.
- A browser signed in with a key loads Console API data and receives a WebSocket `hello` message.
- A same-origin authenticated POST reaches Console; a foreign origin is rejected.
- An old deep link keeps its path and query and resolves to the alias.
- The Coder dashboard and authenticated workspace list remain available. The configured
  GitHub login option is still present. Do not log out or restart the workspace to test.
- Manifest, service worker, and static assets load at the short origin.

## Source constraints

The recovery snippet uses Coder v2.38's [application callback and cookie handling](https://github.com/coder/coder/blob/v2.38.0/coderd/workspaceapps/proxy.go),
[canonical auth redirect](https://github.com/coder/coder/blob/v2.38.0/coderd/workspaceapps/db.go),
and [forwarded-host handling](https://github.com/coder/coder/blob/v2.38.0/coderd/httpmw/realip.go).
Recheck those contracts when upgrading Coder. Caddy's
[reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) handles
WebSocket upgrades. DuckDNS supplies DNS, not authentication or an application API.
