/* TEST ONLY — NON-DISTRIBUTABLE. Native buttons remain keyboard operable. */
"use strict";

const statusNode = document.getElementById("state");
const exportNode = document.getElementById("export");

const controls = document.querySelectorAll("button[data-action]");
let pending = false;

function setPending(value) {
  pending = value;
  // Preserve keyboard focus during the asynchronous fixture round trip.
  for (const control of controls) control.setAttribute("aria-disabled", String(value));
}

for (const button of controls) {
  button.addEventListener("click", () => {
    if (pending) return;
    setPending(true);
    exportNode.hidden = true;
    exportNode.textContent = "";
    delete globalThis.__XFI_CONTROL_LAST__;
    function finish(response) {
      setPending(false);
      if (chrome.runtime.lastError) response = {ok: false, code: "FIXTURE_TAB_UNAVAILABLE"};
      const reply = response && response.ok ? response.reply : null;
      globalThis.__XFI_CONTROL_LAST__ = {response, reply};
      const snapshot = reply && reply.snapshot;
      statusNode.textContent = "State: " + (snapshot ? snapshot.state : "ERROR") + (response && response.code ? " (" + response.code + ")" : "");
      if (reply && reply.result && typeof reply.result === "object" && reply.result.schema_version) {
        exportNode.textContent = JSON.stringify(reply.result, null, 2);
        exportNode.hidden = false;
      }
    }
    try {
      chrome.runtime.sendMessage({kind: "XFI_CONTROL", action: button.dataset.action}, finish);
    } catch {
      finish({ok: false, code: "FIXTURE_TAB_UNAVAILABLE"});
    }
  });
}
