// threebot.dev inline install box (markup: scripts/sync-docs.mts INSTALL_BOX_HTML; styles: install-box.css).
// Turns the two install commands into macOS/Linux and Windows tabs, preselecting this device's system, and
// shows a Copy button where the clipboard can be reached. It keeps nothing: no cookies, no storage. A copied
// command is reported only through count.js's window.threebotCount("install_copy"), which sends its own
// {event, page, source} triple and nothing else; the latest-release link is counted by count.js as "download".
(() => {
  "use strict";
  for (const box of document.querySelectorAll("[data-install-box]")) {
    const tabs = box.querySelector("[data-ib-tabs]");
    const buttons = [...box.querySelectorAll("[data-ib-tab]")];
    const panes = [...box.querySelectorAll("[data-ib-pane]")];
    if (tabs && buttons.length > 1 && panes.length === buttons.length) {
      const select = (os, focus) => {
        for (const button of buttons) {
          const on = button.dataset.ibTab === os;
          button.setAttribute("aria-selected", String(on));
          button.tabIndex = on ? 0 : -1;
          if (on && focus) button.focus();
        }
        for (const pane of panes) pane.hidden = pane.dataset.ibPane !== os;
      };
      const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
      select(/^win/i.test(platform) ? "win" : "unix", false);
      for (const pane of panes) {
        const tab = buttons.find((button) => button.dataset.ibTab === pane.dataset.ibPane);
        pane.setAttribute("role", "tabpanel");
        if (tab && tab.id) pane.setAttribute("aria-labelledby", tab.id);
      }
      tabs.hidden = false;
      box.classList.add("tabbed");
      for (const button of buttons) button.addEventListener("click", () => select(button.dataset.ibTab, false));
      tabs.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const at = buttons.findIndex((button) => button.getAttribute("aria-selected") === "true");
        const next = buttons[(at + (e.key === "ArrowRight" ? 1 : buttons.length - 1)) % buttons.length];
        select(next.dataset.ibTab, true);
        e.preventDefault();
      });
    }
    // Copy buttons: shown only when the clipboard can be reached; the commands stay selectable without them.
    if (!navigator.clipboard) continue;
    for (const button of box.querySelectorAll("[data-ib-copy]")) {
      const code = button.parentElement && button.parentElement.querySelector("code");
      if (!code) continue;
      button.hidden = false;
      let timer = 0;
      button.addEventListener("click", async () => {
        clearTimeout(timer);
        try { await navigator.clipboard.writeText(code.textContent.trim()); button.textContent = "Copied"; button.classList.add("done"); window.threebotCount?.("install_copy"); }
        catch { button.textContent = "Select it"; }
        timer = setTimeout(() => { button.textContent = "Copy"; button.classList.remove("done"); }, 1800);
      });
    }
  }
})();
