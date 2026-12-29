import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};
const window = domWindow(new Window({ url: "http://connector-oauth-setup.test" }));
for (const key of [
  "window",
  "document",
  "navigator",
  "localStorage",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "ResizeObserver",
  "IntersectionObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "connector-oauth-setup-test-entry",
      resolveId: (id) => (id.endsWith("virtual:connector-oauth") ? "\0connector-oauth" : undefined),
      load: (id) =>
        id === "\0connector-oauth"
          ? `
        export { createElement, act } from "react";
        export { createRoot } from "react-dom/client";
        export { ManualOAuthSetupModal } from ${JSON.stringify(join(src, "components/ManualOAuthSetupModal.tsx"))};
        export { connectorToMcpInput, needsManualOAuthSetup, parseCatalogConnector } from ${JSON.stringify(join(src, "lib/catalog.ts"))};
      `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:connector-oauth", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const directory = await mkdtemp(join(tmpdir(), "connector-oauth-"));
const bundleFile = join(directory, "bundle.mjs");
await writeFile(bundleFile, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ManualOAuthSetupModal, connectorToMcpInput, needsManualOAuthSetup, parseCatalogConnector } =
  await import(pathToFileURL(bundleFile).href);

after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
});

const setInputValue = async (el: HTMLInputElement | null | undefined, value: string) => {
  assert.ok(el, "expected input element to exist");
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
    el.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
};

const manualConnector = (extra: Record<string, unknown> = {}) =>
  parseCatalogConnector({
    schemaVersion: "threebot-connector-v1",
    id: "asana",
    name: "Asana",
    description: "Asana tasks over the hosted MCP server.",
    category: "Data",
    trustTier: "official-http-oauth",
    transport: "http",
    requiresReview: false,
    vendor: "Asana",
    homepage: "https://asana.com",
    docsUrl: "https://developers.asana.com",
    tags: ["tasks"],
    url: "https://mcp.asana.com/mcp",
    auth: { type: "oauth", clientRegistration: "manual", clientSecretRequired: true, setupUrl: "https://developers.asana.com/docs/mcp", note: "Create an OAuth app.", ...extra },
  });

test("a manual connector maps to OAuth credentials, never saves without them, and leaves dynamic connectors untouched", () => {
  const asana = manualConnector();
  assert.equal(needsManualOAuthSetup(asana), true);
  assert.deepEqual(connectorToMcpInput(asana, { oauth: { clientId: "client-1", clientSecret: "shh" } }), {
    enabled: true,
    url: "https://mcp.asana.com/mcp",
    oauth: { clientId: "client-1", clientSecret: { secret: "shh" } },
  });
  assert.throws(() => connectorToMcpInput(asana), /needs an OAuth client ID from Asana/, "a manual connector is never saved without its client");
  assert.throws(() => connectorToMcpInput(asana, { oauth: { clientId: "  " } }), /needs an OAuth client ID from Asana/);
  assert.throws(() => connectorToMcpInput(asana, { oauth: { clientId: "client-1" } }), /needs the OAuth client secret from Asana/);

  const noSecret = manualConnector({ clientSecretRequired: false });
  assert.deepEqual(connectorToMcpInput(noSecret, { oauth: { clientId: "client-2" } }).oauth, { clientId: "client-2" });

  // A manual entry with no usable setup page can never be connected: the user would have no way to create an app.
  const noSetup = manualConnector({ setupUrl: "http://developers.asana.com/apps" });
  assert.equal(noSetup.auth.setupUrl, undefined);
  assert.throws(() => connectorToMcpInput(noSetup, { oauth: { clientId: "client-1", clientSecret: "shh" } }), /has no OAuth setup page/);

  const dynamic = parseCatalogConnector({ ...asana, id: "linear", name: "Linear", auth: { type: "oauth" } });
  assert.equal(needsManualOAuthSetup(dynamic), false);
  assert.equal("oauth" in connectorToMcpInput(dynamic), false, "dynamic registration keeps the server signed in the usual way");
});

test("the setup modal cannot be submitted without the credentials the vendor requires, and sends them only into the saved server", async () => {
  const connector = manualConnector();
  const saved: any[] = [];
  const root = createRoot(document.body);
  try {
    await act(async () =>
      root.render(
        h(ManualOAuthSetupModal, {
          connector,
          onClose: () => {},
          onConfirm: async (input: unknown) => {
            saved.push(input);
          },
        }),
      ),
    );

    const modal = document.querySelector(".manual-oauth-modal");
    assert.ok(modal, "setup modal opened");
    assert.match(modal.textContent ?? "", /Create an OAuth app\./);
    const setupLink = modal.querySelector<HTMLAnchorElement>('a[href="https://developers.asana.com/docs/mcp"]');
    assert.ok(setupLink, "links to the vendor's setup page");
    assert.equal(setupLink.textContent?.includes("Asana"), true);

    const submitButton = () => modal.querySelector<HTMLButtonElement>(`[aria-label="Connect Asana"]`);
    assert.equal(submitButton()?.disabled, true, "nothing entered yet");

    await setInputValue(modal.querySelector<HTMLInputElement>('input[aria-label="Client ID"]'), "client-1");
    assert.equal(submitButton()?.disabled, true, "a required client secret is still missing");

    await setInputValue(modal.querySelector<HTMLInputElement>('input[aria-label="Client secret"]'), "shh");
    assert.equal(submitButton()?.disabled, false);
    // Enter in either field submits the dialog, as pasting a client ID and pressing Enter does.
    const form = modal.querySelector("form");
    assert.ok(form, "the fields and actions sit in one form");
    await act(async () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(saved, [{ enabled: true, url: "https://mcp.asana.com/mcp", oauth: { clientId: "client-1", clientSecret: { secret: "shh" } } }]);

    // The secret field is masked, and its value only ever lives in the field.
    assert.equal(modal.querySelectorAll<HTMLInputElement>('input[type="password"]').length, 1);
    assert.equal((modal.textContent ?? "").includes("shh"), false);
  } finally {
    await act(async () => root.unmount());
    document.body.replaceChildren();
  }

  // Nothing to link the user to means no way to make an app, so the dialog says so and offers no Connect.
  const rootNoSetup = createRoot(document.body);
  try {
    await act(async () =>
      rootNoSetup.render(
        h(ManualOAuthSetupModal, { connector: manualConnector({ setupUrl: "" }), onClose: () => {}, onConfirm: async () => {} }),
      ),
    );
    const blocked = document.querySelector(".manual-oauth-modal");
    assert.ok(blocked);
    assert.match(blocked.textContent ?? "", /no setup page yet/);
    assert.equal(blocked.querySelector<HTMLButtonElement>('[aria-label="Connect Asana"]')?.disabled, true);
  } finally {
    await act(async () => rootNoSetup.unmount());
    document.body.replaceChildren();
  }
});
