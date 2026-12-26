// Minimal service worker: makes the app installable. Nothing is cached (live data only).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) =>
  e.waitUntil(Promise.all([self.clients.claim(), self.registration.navigationPreload?.enable()])),
);

// While the server restarts, the Coder proxy answers page loads with 502 (or the fetch fails outright).
// Show a page that polls until the server answers, then reloads, instead of the proxy's error.
const DOWN = new Set([502, 503, 504]);
const RETRY_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Console restarting</title><meta name="color-scheme" content="light dark">
<style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;text-align:center}p{margin:.4em}small{opacity:.6}</style>
</head><body><div><p>Agent Console is restarting…</p><p><small id="s">Retrying</small></p><p id="other" hidden><a href="/coder-login">Use Coder sign-in</a></p></div><script>
const start = Date.now(), s = document.getElementById("s");
async function poll() {
  try {
    const r = await fetch(location.href, { cache: "no-store", redirect: "manual" });
    if (r.type === "opaqueredirect" || !${JSON.stringify([...DOWN])}.includes(r.status)) return location.reload();
  } catch {}
  const secs = Math.round((Date.now() - start) / 1000);
  s.textContent = secs < 60 ? "Retrying (" + secs + " s)" : "Still down after " + secs + " s. Check: agent-console status";
  document.getElementById("other").hidden = secs < 60;
  setTimeout(poll, 1000);
}
setTimeout(poll, 1000);
</script></body></html>`;

// Android share sheet: the manifest share_target POSTs multipart to /share-target. Files cannot ride a redirect, so park them
// in Cache Storage (one cache per share) and send the page to /?share_files=<key>. Text-only shares keep the old
// /?share_text=...&share_url=... query.
const SHARE_CACHE = "share-files-";
const SHARE_TTL_MS = 60 * 60 * 1000;

async function dropStaleShares() {
  for (const name of await caches.keys()) {
    if (!name.startsWith(SHARE_CACHE)) continue;
    if (Date.now() - Number(name.slice(SHARE_CACHE.length).split("-")[0]) > SHARE_TTL_MS)
      await caches.delete(name);
  }
}

async function receiveShare(request) {
  const form = await request.formData();
  const query = new URLSearchParams();
  for (const field of ["title", "text", "url"]) {
    const value = form.get(`share_${field}`);
    if (typeof value === "string" && value) query.set(`share_${field}`, value);
  }
  const files = form.getAll("files").filter((file) => typeof file !== "string" && file.size > 0);
  if (files.length) {
    const key = `${Date.now()}-${crypto.randomUUID()}`;
    const cache = await caches.open(SHARE_CACHE + key);
    await Promise.all(
      files.map((file, index) =>
        cache.put(
          `/share-target/${index}`,
          new Response(file, {
            headers: {
              "content-type": file.type || "application/octet-stream",
              "x-file-name": encodeURIComponent(file.name || "file"),
              "x-file-modified": String(file.lastModified || Date.now()),
            },
          }),
        ),
      ),
    );
    query.set("share_files", key);
    await dropStaleShares().catch(() => {});
  }
  const search = query.toString();
  return Response.redirect(new URL(search ? `/?${search}` : "/", self.location.origin).href, 303);
}

self.addEventListener("fetch", (event) => {
  if (event.request.method === "POST" && new URL(event.request.url).pathname === "/share-target")
    return event.respondWith(
      receiveShare(event.request).catch(() =>
        Response.redirect(new URL("/", self.location.origin).href, 303),
      ),
    );
  if (event.request.mode !== "navigate") return;
  event.respondWith(
    (async () => {
      const retry = () =>
        new Response(RETRY_PAGE, {
          status: 503,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      try {
        const res = (await event.preloadResponse) || (await fetch(event.request));
        return DOWN.has(res.status) ? retry() : res;
      } catch {
        return retry();
      }
    })(),
  );
});

// The server may record a proxy-rewritten origin (Caddy maps the console alias to the Coder app host), so keep only
// the thread hash from the pushed URL and open it on the origin this worker is served from.
function threadUrl(value) {
  const given = new URL(value, self.location.origin);
  if (given.pathname !== "/" || !given.hash.startsWith("#thread=")) return null;
  return new URL(given.hash, self.location.origin);
}

self.addEventListener("push", (event) => {
  let payload;
  try {
    payload = event.data?.json();
  } catch {
    return;
  }
  if (!payload || !["finished", "failed", "needs_input"].includes(payload.kind)) return;
  let url;
  try {
    url = threadUrl(payload.url);
    if (!url) return;
  } catch {
    return;
  }
  const answer = answerAction(payload);
  event.waitUntil(
    self.registration.showNotification(payload.title || "Agent Console", {
      body: payload.question?.text || payload.body || "Open the thread for details.",
      tag: payload.tag || `thread-${payload.thread}`,
      icon: "/icon.svg",
      silent: payload.silent === true,
      data: { url: url.href, ...(answer ? { answer } : {}) },
      ...(answer
        ? { actions: answer.options.map((title, index) => ({ action: `answer:${index}`, title })) }
        : {}),
    }),
  );
});

// A needs_input push with one simple question and a nonce gets one button per option (when the browser shows buttons).
function answerAction(payload) {
  const ask = payload.question;
  const room = typeof Notification === "undefined" ? 0 : Notification.maxActions;
  if (payload.kind !== "needs_input" || !ask?.nonce || !ask.options?.length || !(room >= 1))
    return null;
  return {
    thread: payload.thread,
    questionId: ask.id,
    key: ask.key,
    nonce: ask.nonce,
    options: ask.options.slice(0, Math.min(2, room)),
  };
}

// Send the tapped option to the server. Any failure shows a notification that opens the thread instead.
async function submitAnswer(data, index) {
  const { thread, questionId, key, nonce, options } = data.answer;
  let sent = false;
  try {
    const res = await fetch(
      `/api/questions/${encodeURIComponent(thread)}/${encodeURIComponent(questionId)}/answer`,
      {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answers: { [key]: [options[index]] }, nonce }),
      },
    );
    sent = res.ok;
  } catch {}
  if (sent) return;
  await self.registration.showNotification("Answer failed, open thread", {
    body: "Your answer was not sent.",
    tag: `thread-${thread}`,
    icon: "/icon.svg",
    data: { url: data.url },
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data;
  const tapped = /^answer:(\d)$/.exec(event.action || "");
  if (tapped && data?.answer) return event.waitUntil(submitAnswer(data, Number(tapped[1])));
  event.waitUntil(
    (async () => {
      let url;
      try {
        url = threadUrl(event.notification.data?.url);
        if (!url) return;
      } catch {
        return;
      }
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const client = windows.find((client) => {
        const current = new URL(client.url);
        return current.origin === url.origin && current.pathname === "/";
      });
      if (client) {
        client.postMessage({ type: "notification-open", url: url.href });
        await client.focus();
      } else await self.clients.openWindow(url.href);
    })(),
  );
});
