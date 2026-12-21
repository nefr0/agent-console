// The service worker turns the share-target POST into a redirect: files go to Cache Storage, text keeps the old query.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const handlers = new Map<string, (event: any) => void>();
const stores = new Map<string, Map<string, any>>();
const caches = {
  async open(name: string) {
    const store = stores.get(name) || new Map();
    stores.set(name, store);
    return { put: async (url: string, response: any) => void store.set(url, response) };
  },
  async keys() {
    return [...stores.keys()];
  },
  async delete(name: string) {
    return stores.delete(name);
  },
};
class FakeResponse {
  status: number;
  headers: Map<string, string>;
  body: unknown;
  constructor(body?: unknown, init: any = {}) {
    this.body = body;
    this.status = init.status || 200;
    this.headers = new Map(Object.entries(init.headers || {}));
  }
  static redirect(url: string, status: number) {
    const response = new FakeResponse(null, { status });
    response.headers.set("location", url);
    return response;
  }
}
vm.runInNewContext(fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), {
  self: {
    addEventListener: (name: string, handler: (event: any) => void) => handlers.set(name, handler),
    location: { origin: "https://console.test" },
  },
  URL,
  URLSearchParams,
  Response: FakeResponse,
  caches,
  crypto,
  encodeURIComponent,
  Date,
  Number,
  Promise,
});

async function share(fields: [string, unknown][]) {
  const form = new FormData();
  for (const [name, value] of fields) form.append(name, value as string | Blob);
  let answer: Promise<any> | undefined;
  handlers.get("fetch")!({
    request: {
      method: "POST",
      mode: "navigate",
      url: "https://console.test/share-target",
      formData: async () => form,
    },
    respondWith: (value: Promise<any>) => (answer = value),
  });
  assert.ok(answer, "share POST is handled");
  return answer;
}

const text = await share([
  ["share_text", "https://example.com/post"],
  ["share_title", "Post"],
]);
assert.equal(text.status, 303);
assert.equal(
  text.headers.get("location"),
  "https://console.test/?share_title=Post&share_text=https%3A%2F%2Fexample.com%2Fpost",
);
assert.equal(stores.size, 0, "text-only share stores nothing");

const pdf = new File(["%PDF"], "plan é.pdf", { type: "application/pdf" });
const files = await share([
  ["files", pdf],
  ["files", new File([], "empty.txt")],
]);
const location = new URL(files.headers.get("location"));
const key = location.searchParams.get("share_files") || "";
assert.match(key, /^\d+-[\w-]+$/);
const store = stores.get(`share-files-${key}`)!;
assert.deepEqual([...store.keys()], ["/share-target/0"], "empty file skipped");
const saved = store.get("/share-target/0");
assert.equal(saved.headers.get("content-type"), "application/pdf");
assert.equal(decodeURIComponent(saved.headers.get("x-file-name")), "plan é.pdf");

stores.set("share-files-1-old", new Map());
await share([["files", pdf]]);
assert.ok(!stores.has("share-files-1-old"), "stale shares are dropped");

// Other POSTs and non-share navigations are left alone.
let handled = false;
handlers.get("fetch")!({
  request: { method: "POST", mode: "cors", url: "https://console.test/api/x" },
  respondWith: () => (handled = true),
});
assert.equal(handled, false);
console.log("share-files-sw ok");
