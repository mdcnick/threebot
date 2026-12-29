import { WebSocket } from "ws";
import type { EnvironmentPool } from "./environment-pool.mts";
import type { EnvironmentTarget } from "./environment-routes.mts";
import { MAX_WS_PAYLOAD } from "./ws-limits.mts";

/** A browser tab as T3's preview.list reports it; only the fields used here. */
type PreviewSession = { runtime?: string; tabId: string; navStatus?: { url?: string; title?: string } };

export function createPreviewBroker({ environmentForThread, environmentPool, resolveEnvironment }: {
  environmentForThread: (threadId: string) => Promise<string | null>;
  environmentPool: Pick<EnvironmentPool, "call">;
  resolveEnvironment: (environmentId: string | null) => Promise<EnvironmentTarget>;
}) {
  /**
   * A delegated or side thread has no placement of its own: it runs where the Bot that started it
   * runs. `via` is that Bot's main thread, so the call goes to the Bot's machine.
   */
  async function listServerTabs(threadId: string, via?: string) {
    let r: { sessions?: PreviewSession[] } | null = null;
    try {
      const envId = await environmentForThread(via ?? threadId);
      r = await environmentPool.call<{ sessions?: PreviewSession[] }>(envId, "preview.list", { threadId }, 10_000);
    } catch {
      throw new Error("Couldn't reach your browser on T3 right now. Try again in a moment.");
    }
    return (r?.sessions ?? []).filter((s: PreviewSession) => s.runtime === "server").map((s: PreviewSession) => ({ tabId: s.tabId, url: s.navStatus?.url ?? "", title: s.navStatus?.title ?? "" }));
  }

  /**
   * Types text into the focused element of a Bot's browser tab through T3's preview stream, like a
   * person using Take control: take control, insert the text, wait until it's applied, release.
   * Errors never include the text. `confirmPage` is asked after control is taken and before anything is
   * typed; unless it says yes, nothing is.
   */
  async function typeIntoTab({ threadId, tabId, text, via, confirmPage }: { threadId: string; tabId: string; text: string; via?: string; confirmPage?: () => Promise<boolean> }) {
    const envId = await environmentForThread(via ?? threadId);
    const envTarget = await resolveEnvironment(envId && envId !== "local" ? envId : null);
    return new Promise<void>((resolve, reject) => {
      const target = new URL(envTarget.baseUrl.replace(/^http/, "ws") + "/api/preview-stream/ws");
      for (const [k, v] of Object.entries({ threadId, tabId, interactive: "true", maxWidth: "320", maxHeight: "240", quality: "10" })) target.searchParams.set(k, v);
      const ws = new WebSocket(target, { headers: { authorization: `Bearer ${envTarget.token}` }, maxPayload: MAX_WS_PAYLOAD, ...(envTarget.agent ? { agent: envTarget.agent } : {}) });
      let stage = "connecting"; // → taking → checking → typing → releasing
      let settled = false;
      const timers: ReturnType<typeof setTimeout>[] = [];
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        try { ws.close(); } catch {}
        err ? reject(err) : resolve();
      };
      timers.push(setTimeout(() => finish(new Error(stage === "typing" ? "The browser didn't confirm the input. Take a fresh snapshot to check the field." : "The browser didn't respond in time.")), 15000));
      const sendJson = (m: Record<string, unknown>) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
      ws.on("open", () => {
        stage = "taking";
        sendJson({ type: "takeControl" });
      });
      ws.on("message", (data, isBinary) => {
        if (isBinary) return sendJson({ type: "ack" }); // frames are paced by acks
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.type === "control") {
          if (msg.canOperate === false) return finish(new Error("The gateway's T3 token can't operate the browser (it needs the preview:operate scope)."));
          if (stage === "taking" && msg.controller === "you") {
            stage = "checking";
            Promise.resolve(confirmPage ? confirmPage() : true).catch(() => false).then((confirmed) => {
              if (settled) return;
              if (!confirmed) {
                sendJson({ type: "releaseControl" });
                return finish(new Error("The tab moved to another page before anything was typed. Open the sign-in page again and retry."));
              }
              stage = "typing";
              sendJson({ type: "text", text });
              // Viewer input runs in order, so the probe's answer means the text is in.
              timers.push(setTimeout(() => sendJson({ type: "probe", x: 1, y: 1 }), 150));
            });
          } else if ((stage === "taking" && msg.controller === "another-viewer") || (stage === "checking" && msg.controller !== "you")) {
            // Someone took over, perhaps while the page was being checked: what they do next isn't checked, so nothing is typed.
            finish(new Error("The user is controlling this tab right now (Take over). Try again when they're done."));
          } else if (stage === "releasing" && msg.controller !== "you") {
            finish();
          }
        } else if (msg.type === "probe" && stage === "typing") {
          stage = "releasing";
          sendJson({ type: "releaseControl" });
          timers.push(setTimeout(() => finish(), 1000));
        }
      });
      ws.on("unexpected-response", (_r, res) => finish(new Error(res.statusCode === 404 ? "That browser tab isn't open." : `The browser stream refused the connection (${res.statusCode}).`)));
      ws.on("error", () => finish(new Error("Couldn't connect to the browser.")));
      ws.on("close", (code) => {
        if (stage === "releasing") return finish();
        finish(new Error(code === 4404 ? "That browser tab was closed." : "The browser closed the connection before the text was typed."));
      });
    });
  }

  /** A thread's parent and root as T3 records them; null when T3 doesn't know the thread. */
  async function threadLineage(threadId: string, via?: string) {
    const envId = await environmentForThread(via ?? threadId);
    const r = await environmentPool.call<{ thread?: { lineage?: { parentThreadId?: unknown; rootThreadId?: unknown } | null } | null } | null>(envId, "orchestration.getThreadProjection", { threadId }, 10_000);
    if (!r?.thread) return null;
    const text = (value: unknown) => (typeof value === "string" && value ? value : null);
    return { parentThreadId: text(r.thread.lineage?.parentThreadId), rootThreadId: text(r.thread.lineage?.rootThreadId) };
  }

  return { listServerTabs, typeIntoTab, threadLineage };
}
