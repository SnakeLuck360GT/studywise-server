// The terms of use. Logged in without having accepted the current version: an
// "I agree" box at the top, and the account does nothing else until it's ticked.

import { api, fillNav, showError } from "/common.js";

const me = await fillNav();
api("/api/terms")
  .then(({ version }) => (document.getElementById("terms-version").textContent = version))
  .catch(() => {});
if (me?.needsTerms) {
  const form = document.getElementById("accept");
  form.hidden = false;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const error = document.getElementById("accept-error");
    showError(error, null);
    try {
      await api("/api/terms", { method: "POST", body: { accept: document.getElementById("agree").checked, version: me.termsVersion } });
      const next = new URLSearchParams(location.search).get("next");
      location.href = next?.startsWith("/") && !next.startsWith("//") ? next : "/account";
    } catch (err) {
      showError(error, err);
    }
  });
}
