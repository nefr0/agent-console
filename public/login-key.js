import { errorText, signIn } from "./pq-key.js";

const button = document.getElementById("sign-in"),
  message = document.getElementById("err");
// Back to where a link or an Android share was going.
const enter = () => location.replace(`/${location.search}${location.hash}`);
button.addEventListener("click", async () => {
  message.textContent = "";
  button.disabled = true;
  try {
    await signIn();
    enter();
  } catch (error) {
    message.textContent = errorText(error);
    button.disabled = false;
  }
});
button.disabled = false;

// A link from another site arrives without the SameSite=Strict session cookie. This request carries it: when
// /login redirects, this browser is already signed in.
const probe = await fetch("/login", { redirect: "manual", cache: "no-store" }).catch(() => null);
if (probe?.type === "opaqueredirect") enter();
