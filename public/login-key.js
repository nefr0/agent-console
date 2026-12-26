import { errorText, signIn } from "./pq-key.js";

const button = document.getElementById("sign-in"),
  message = document.getElementById("err");
button.addEventListener("click", async () => {
  message.textContent = "";
  button.disabled = true;
  try {
    await signIn();
    location.href = `/${location.search}`;
  } catch (error) {
    message.textContent = errorText(error);
    button.disabled = false;
  }
});
button.disabled = false;
