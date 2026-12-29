// Local-only guided setup endpoints for installing/starting T3 Code and activating the local bridge.
import type { IncomingMessage, ServerResponse } from "node:http";
import { tr } from "../i18n.mts";
import { checkT3Token, findT3, isHeadless, probeT3, setupT3, t3HealthOf, type T3Health, type T3SetupDeps, type T3SetupStep } from "../t3-setup.mts";
import type { SendFn } from "./router.mts";

export type SetupTaskState = {
  state: "idle" | "running" | "done" | "error";
  step: T3SetupStep | null;
  message: string | null;
  error: string | null;
  /** Setup finished and saved the token, but T3 Code isn't running yet. */
  warning: string | null;
};

export type SetupStatus = {
  needsT3: boolean;
  remoteOnly: boolean;
  localAllowed: boolean;
  t3Url: string;
  t3Installed: boolean;
  t3Reachable: boolean;
  t3Version: string | null;
  /** Where the local T3 Code connection stands, so the app can offer the one fix that applies. */
  t3Health: T3Health;
  platform: NodeJS.Platform;
  /** No graphical desktop on the Threebot machine: provider sign-in has to happen from a terminal. */
  headless: boolean;
  task: SetupTaskState;
};

export function createSetupRoutes({
  t3Url,
  tokenFile,
  hasLocalToken,
  localToken,
  remoteOnly,
  secondaryProfile,
  isLocalRequest,
  activateToken,
  emitEvent,
  send,
  getLocale,
  platform = process.platform,
  deps = {},
}: {
  t3Url: string;
  tokenFile: string;
  hasLocalToken: () => boolean;
  /** The saved T3 token, to check T3 Code still accepts it. */
  localToken?: () => string;
  remoteOnly: boolean;
  secondaryProfile: boolean;
  isLocalRequest: (req: IncomingMessage) => boolean;
  activateToken: (token: string) => Promise<void> | void;
  emitEvent?: (data: { needsT3: boolean; task: SetupTaskState }) => void;
  send: SendFn;
  getLocale?: (req?: IncomingMessage) => string | Promise<string>;
  platform?: NodeJS.Platform;
  deps?: T3SetupDeps;
}) {
  let task: SetupTaskState = { state: "idle", step: null, message: null, error: null, warning: null };
  let running: Promise<void> | null = null;

  async function resolveLocale(req?: IncomingMessage): Promise<string> {
    if (!getLocale) return "en";
    try { return (await getLocale(req)) || "en"; } catch { return "en"; }
  }

  function notify() {
    emitEvent?.({ needsT3: !remoteOnly && !hasLocalToken(), task: { ...task } });
  }

  /** Whether T3 Code accepts the saved token; null when there's no token or no way to read it. */
  async function tokenCheck() {
    const token = hasLocalToken() ? localToken?.() ?? "" : "";
    return token ? checkT3Token(t3Url, token, { fetchImpl: deps.fetchImpl }) : null;
  }

  async function statusFor(req: IncomingMessage): Promise<SetupStatus> {
    const localAllowed = !secondaryProfile && isLocalRequest(req);
    const t3Installed = Boolean(findT3({ platform, ...deps }));
    const probed = remoteOnly ? { reachable: false, version: null } : await probeT3(t3Url, { fetchImpl: deps.fetchImpl });
    const hasToken = hasLocalToken();
    const token = !remoteOnly && probed.reachable && hasToken ? await tokenCheck() : null;
    return {
      needsT3: !remoteOnly && !hasToken,
      remoteOnly,
      localAllowed,
      t3Url,
      t3Installed,
      t3Reachable: probed.reachable,
      t3Version: probed.version,
      t3Health: t3HealthOf({ remoteOnly, hasToken, installed: t3Installed, reachable: probed.reachable, token }),
      platform,
      headless: deps.headless ?? isHeadless({ platform, env: deps.env }),
      task: { ...task },
    };
  }

  function startSetup(locale = "en") {
    if (running) return running;
    const isEn = locale === "en";
    task = {
      state: "running",
      step: "checking",
      message: isEn ? "Checking for T3 Code…" : tr(locale, "gateway.setup.taskStarted", { target: "T3 Code" }),
      error: null,
      warning: null,
    };
    notify();
    const job = (async () => {
      try {
        const result = await setupT3({
          t3Url,
          tokenFile,
          installIfMissing: true,
          deps: { platform, ...deps },
          onProgress: (step, message) => {
            task = { state: "running", step, message, error: null, warning: null };
            notify();
          },
        });
        await activateToken(result.token);
        task = result.warning
          ? { state: "done", step: "ready", message: "Saved the T3 token. T3 Code isn't running yet.", error: null, warning: result.warning }
          : {
              state: "done",
              step: "ready",
              message: isEn ? "Connected to T3 Code." : tr(locale, "gateway.setup.taskCompleted", { target: "T3 Code" }),
              error: null,
              warning: null,
            };
        notify();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        task = {
          state: "error",
          step: task.step,
          message: null,
          error: isEn ? message : tr(locale, "gateway.setup.taskFailed", { target: "T3 Code", error: message }),
          warning: null,
        };
        notify();
      }
    })().finally(() => {
      if (running === job) running = null;
    });
    running = job;
    return job;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname;
    if (p === "/api/setup" && req.method === "GET") {
      send(res, 200, await statusFor(req), { "cache-control": "no-store" });
      return true;
    }
    if (p === "/api/setup/t3" && req.method === "POST") {
      const locale = await resolveLocale(req);
      if (secondaryProfile || !isLocalRequest(req)) {
        send(res, 403, { error: locale === "en" ? "Install and connect T3 Code from the machine running Threebot." : tr(locale, "gateway.error.forbidden") });
        return true;
      }
      if (remoteOnly) {
        send(res, 409, { error: "Local T3 Code is disabled in remote-only mode." });
        return true;
      }
      // Already connected: nothing to do. A token T3 Code turns away gets a fresh one from the setup below.
      if (hasLocalToken() && (await probeT3(t3Url, { fetchImpl: deps.fetchImpl })).reachable && (await tokenCheck()) !== "rejected") {
        task = {
          state: "done",
          step: "ready",
          message: locale === "en" ? "Connected to T3 Code." : tr(locale, "gateway.setup.taskCompleted", { target: "T3 Code" }),
          error: null,
          warning: null,
        };
        send(res, 200, await statusFor(req), { "cache-control": "no-store" });
        return true;
      }
      void startSetup(locale);
      send(res, 202, await statusFor(req), { "cache-control": "no-store" });
      return true;
    }
    return false;
  }

  return { handle, startSetup, wait: () => running };
}
