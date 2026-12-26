import { addKey, errorText, listKeys, removeKey } from "./pq-key.js";

const byId = (elementId) => document.getElementById(elementId);
const addButton = byId("key-add"),
  status = byId("key-message"),
  rows = byId("key-rows");
const day = (iso) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

function element(tag, className, content = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = content;
  return node;
}
function say(content, bad = false) {
  status.textContent = content;
  status.className = bad ? "vmsg bad" : "vmsg";
  status.hidden = !content;
}

function keyRow(key) {
  const row = element("div", "hrow prow"),
    name = element("div", "hname"),
    actions = element("div", "vact"),
    remove = element("button", "btn sm danger", "Remove");
  const used = key.lastUsedAt ? day(key.lastUsedAt) : "never";
  name.append(
    element("b", "", key.name),
    element("span", "hctx", `added ${day(key.createdAt)} · last used ${used}`),
  );
  remove.type = "button";
  remove.setAttribute("aria-label", `Remove key ${key.name}`);
  remove.addEventListener("click", async () => {
    if (!confirm(`Remove key "${key.name}"? Browsers signed in with it are signed out.`)) return;
    try {
      render((await removeKey(key.id)).keys);
      say("Key removed.");
    } catch (error) {
      say(errorText(error), true);
    }
  });
  actions.append(remove);
  row.append(name, actions);
  return row;
}
function render(keys) {
  rows.replaceChildren(...(keys.length ? keys.map(keyRow) : [element("p", "note", "No key yet.")]));
  byId("key-try").hidden = !keys.length;
}

const deviceName = () => navigator.userAgentData?.platform || "This device";
addButton.addEventListener("click", async () => {
  addButton.disabled = true;
  say("Confirm with your fingerprint or face…");
  try {
    render((await addKey(deviceName())).keys);
    say("Key added. Press Try it to sign in with it.");
  } catch (error) {
    const known = error.name === "InvalidStateError";
    say(known ? "This device already has a key. Press Try it." : errorText(error), true);
  }
  addButton.disabled = false;
});

try {
  render((await listKeys()).keys);
} catch (error) {
  say(`Could not load the keys: ${error.message}`, true);
}
byId("hm").removeAttribute("aria-busy");
addButton.disabled = false;
