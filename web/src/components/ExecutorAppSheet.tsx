// One hosted app (Executor): its accounts, and the sign-in that connects one. Opened from Settings → Apps
// (a Connected row, or Connect on a Browse card) and from a Connect card in chat. Sign-in opens only the
// service's own page in a popup created in the click itself; closing that popup never counts as connected.
import { useEffect, useRef, useState } from "react";
import { Check, ExternalLink } from "lucide-react";
import { Modal, Pill, Spinner } from "./ui";
import { AppIcon } from "./AppIcon";
import { openApps } from "../store";
import { executorApi, executorConnectionConfirmed as confirmed, type ExecutorAccount, type ExecutorApp, type ExecutorConnection, type ExecutorRequirement } from "../lib/executor";

type View = { kind: "loading" } | { kind: "apps" } | { kind: "app"; app: ExecutorApp } | { kind: "connection"; connection: ExecutorConnection; app: ExecutorApp | null; reconnect?: ExecutorAccount };
const statusLabel = (app: ExecutorApp) => ({ ready: "Ready", connected: "Connected", "needs-connection": "Needs sign-in", unknown: "Status unavailable" })[app.status];
const message = (error: unknown) => error instanceof Error ? error.message : "Couldn't complete the apps request. Try again.";

/**
 * `app` opens an installed app (Browse installs it first, in the click); `initialUrl` resolves an Executor link
 * from chat. `logo` and `description` come from the app's catalog entry. `twin` is the same app from an MCP server, offered as a quiet link ("Use local MCP instead").
 */
export function ExecutorAppSheet({ app, initialUrl, logo, description, twin, onClose, onChange }: {
  app?: ExecutorApp; initialUrl?: string; logo?: string | null; description?: string;
  twin?: { label: string; onSelect: () => void };
  onClose: () => void; onChange?: (app: ExecutorApp) => void;
}) {
  const [view, setView] = useState<View>(() => app ? { kind: "app", app } : { kind: "loading" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const alive = useRef(true), generation = useRef(0), operation = useRef<symbol | null>(null), readRevision = useRef(0);
  const viewRef = useRef(view); viewRef.current = view;
  const changed = useRef(onChange); changed.current = onChange;

  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; operation.current = null; }; }, []);
  const publishApp = (next: ExecutorApp) => changed.current?.(next);
  const navigate = (next: View) => { generation.current++; readRevision.current++; operation.current = null; setBusy(null); setError(""); setView(next); };
  async function perform<T>(label: string, task: () => Promise<T>, accept: (value: T) => void, reject?: () => void) {
    if (operation.current) return;
    const key = Symbol(), revision = generation.current;
    readRevision.current++;
    operation.current = key; setBusy(label); setError("");
    try { const value = await task(); if (alive.current && revision === generation.current) accept(value); else reject?.(); }
    catch (failure) { reject?.(); if (alive.current && revision === generation.current) setError(message(failure)); }
    finally { if (operation.current === key) { operation.current = null; if (alive.current) setBusy(null); } }
  }
  const showApp = (next: ExecutorApp) => {
    navigate({ kind: "app", app: next });
    void perform("refresh", () => executorApi.app(next.id), (fresh) => { publishApp(fresh); setView({ kind: "app", app: fresh }); });
  };
  const loadLink = (url: string) => void perform("resolve", () => executorApi.resolve(url), (result) => {
    if (result.kind === "app") { publishApp(result.app); setView({ kind: "app", app: result.app }); }
    else if (result.kind === "connection") {
      setView({ kind: "connection", connection: result.connection, app: null });
      const read = readRevision.current;
      void executorApi.app(result.connection.appId).then((linked) => {
        if (!alive.current || readRevision.current !== read) return;
        publishApp(linked);
        setView((current) => current.kind === "connection" && current.connection.id === result.connection.id ? { ...current, app: linked } : current);
      }).catch(() => {});
    } else setView({ kind: "apps" });
  });
  const start = () => { if (initialUrl) loadLink(initialUrl); else if (app) showApp(app); };
  useEffect(() => { start(); }, [initialUrl, app?.id]);

  const checkConnection = (current: Extract<View, { kind: "connection" }>) => perform("check", async () => {
    const connection = await executorApi.connection(current.connection);
    const linked = await executorApi.app(connection.appId);
    return { connection, app: linked };
  }, ({ connection, app: linked }) => { publishApp(linked); setView({ ...current, connection, app: linked }); });
  // Coming back from the sign-in page re-reads what changed there.
  useEffect(() => {
    const check = () => {
      if (operation.current) return;
      const current = viewRef.current;
      if (current.kind === "connection" && (current.connection.status === "pending" || current.connection.status === "completed")) void checkConnection(current);
      else if (current.kind === "app") void perform("refresh", () => executorApi.app(current.app.id), (fresh) => { publishApp(fresh); setView({ kind: "app", app: fresh }); });
    };
    const visible = () => { if (document.visibilityState === "visible") check(); };
    window.addEventListener("focus", check); document.addEventListener("visibilitychange", visible);
    return () => { window.removeEventListener("focus", check); document.removeEventListener("visibilitychange", visible); };
  }, []);

  const connect = (target: ExecutorApp, requirement: ExecutorRequirement, account?: ExecutorAccount) => {
    if (operation.current) return;
    // Create only the direct sign-in popup in this user gesture, never a dashboard.
    const popup = window.open("about:blank", "_blank");
    if (popup) popup.opener = null;
    void perform("connect", () => executorApi.connect(target.id, requirement, account), (connection) => {
      setView({ kind: "connection", connection, app: target, ...(account ? { reconnect: account } : {}) });
      if (connection.status === "pending") { if (popup) popup.location.href = connection.url; }
      else popup?.close();
    }, () => popup?.close());
  };
  const back = () => { if (view.kind === "connection" && view.app) navigate({ kind: "app", app: view.app }); else onClose(); };
  const retry = () => {
    if (view.kind === "app") showApp(view.app);
    else if (view.kind === "connection") void checkConnection(view);
    else start();
  };
  const link = (target: ExecutorApp, requirement: ExecutorRequirement, account: ExecutorAccount, linked: boolean) =>
    void perform("link", () => executorApi.link(target.id, requirement, account, linked), (fresh) => { publishApp(fresh); setView({ kind: "app", app: fresh }); });
  const name = view.kind === "app" ? view.app.name : view.kind === "connection" ? view.app?.name ?? "Connect account" : app?.name ?? "Apps";
  const icon = view.kind === "app" ? view.app : view.kind === "connection" ? view.app : app ?? null;

  return <Modal onClose={onClose} onBack={view.kind === "connection" && view.app ? back : undefined} title={<span className="sr-only">{name}</span>} className="executor-app-sheet h-[min(720px,90dvh)] w-[min(560px,96vw)]">
    <div className="dialog-body scroll-thin flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-2 pb-6">
      <div className="flex flex-col items-center pb-4 text-center">
        <AppIcon name={name} src={[icon?.icon, logo]} domain={icon?.domain} />
        <h2 className="mt-3 text-[20px] font-semibold">{name}</h2>
        {description && <p className="mt-1 max-w-[420px] text-[13.5px] leading-5 text-muted">{description}</p>}
        <span className="mt-1 text-[12px] text-faint">hosted</span>
      </div>
      {error && <div role="alert" className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-line p-3 text-[13px] text-danger"><span className="min-w-0 flex-1 break-words">{error}</span><Pill variant="soft" onClick={retry} disabled={busy !== null}>Retry</Pill></div>}
      {view.kind === "loading" && !error && <div role="status" className="grid place-items-center py-10 text-muted"><Spinner size={18} /></div>}
      {view.kind === "apps" && <div className="flex flex-col items-center gap-3 py-6 text-center text-[13.5px] text-muted"><p>Your hosted apps are in Settings → Apps.</p><Pill onClick={() => { onClose(); openApps(); }}>Open Apps</Pill></div>}
      {view.kind === "app" && <div>
        <h3 className="mb-1 text-[13px] text-muted">Accounts</h3>
        <p className="mb-4 text-[13px] text-muted">{statusLabel(view.app)}</p>
        {view.app.error && <p role="status" className="mb-4 text-[13px] text-attention">Some account details couldn't be checked.</p>}
        {view.app.status === "ready" && !view.app.requirements.length && <p className="text-[14px]">This app doesn't require an account.</p>}
        {view.app.requirements.map((requirement) => <fieldset key={`${requirement.scope}:${requirement.id}`} disabled={busy !== null} className="mb-4 min-w-0 rounded-2xl bg-card px-4 pt-2 pb-3">
          <legend className="sr-only">{requirement.name}</legend>
          <div className="pt-1 text-[14px] font-medium break-words">{requirement.name}</div>
          <p className="mb-2 text-[12px] text-muted">{requirement.scope === "user" ? "Linked for you" : "Linked for everyone"} · {requirement.cardinality === "many" ? "Choose any accounts" : "Choose one account"}</p>
          {requirement.accounts.length === 0 && <p className="mb-2 text-[13px] text-muted">No accounts connected yet.</p>}
          {requirement.accounts.map((account) => <div key={account.id} className="flex min-h-12 flex-wrap items-center gap-2 border-t border-line">
            <label className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-[14px]">
              <input type={requirement.cardinality === "one" ? "radio" : "checkbox"} name={`${requirement.scope}:${requirement.id}`} checked={account.linked} onChange={() => link(view.app, requirement, account, requirement.cardinality === "one" || !account.linked)} />
              <span className="min-w-0 break-words">{account.name}{account.linked && account.signIn === "saved" && <span className="ml-2 text-[12px] text-success">Connected</span>}{account.signIn !== "saved" && <span className="ml-2 text-[12px] text-muted">Needs sign-in</span>}</span>
            </label>
            {requirement.cardinality === "one" && account.linked && <Pill variant="soft" onClick={() => link(view.app, requirement, account, false)}>Unlink</Pill>}
            {account.signIn !== "saved" && <Pill variant="soft" onClick={() => connect(view.app, requirement, account)}>Reconnect</Pill>}
          </div>)}
          <Pill className="mt-2" onClick={() => connect(view.app, requirement)}>Connect new account</Pill>
        </fieldset>)}
      </div>}
      {view.kind === "connection" && <div>
        {confirmed(view.connection, view.app) ? <div role="status" className="flex items-center gap-2 text-[15px]"><Check size={18} className="text-success" />Account connected</div> : <>
          <h2 className="text-[16px] font-medium">{view.connection.status === "pending" ? "Finish connecting your account" : view.connection.status === "completed" ? "Checking the account link" : view.connection.status === "expired" ? "This sign-in request expired" : "This sign-in request was cancelled"}</h2>
          <p className="mt-2 text-[13px] leading-5 text-muted">{view.connection.status === "pending" ? "Continue sign-in, then return here to check the account. Closing the sign-in window doesn't confirm a connection." : view.connection.status === "completed" ? "Sign-in finished, but a usable linked account hasn't been confirmed yet." : "Start a new sign-in request when you're ready."}</p>
          {view.connection.error && <p role="status" className="mt-3 text-[13px] text-attention">Sign-in needs attention. Continue sign-in or check again.</p>}
          <div className="mt-5 flex flex-wrap gap-2">
            {view.connection.status === "pending" && <Pill onClick={() => window.open(view.connection.url, "_blank", "noopener,noreferrer")}>Continue sign-in <ExternalLink size={12} /></Pill>}
            <Pill variant="soft" onClick={() => void checkConnection(view)} disabled={busy !== null}>{busy === "check" && <Spinner />}Check again</Pill>
            {(view.connection.status === "expired" || view.connection.status === "cancelled") && view.app && <Pill disabled={busy !== null} onClick={() => { const requirement = view.app?.requirements.find((item) => item.id === view.connection.requirement && item.scope === view.connection.scope); if (view.app && requirement) connect(view.app, requirement, view.reconnect); }}>Start again</Pill>}
          </div>
        </>}
        {view.app && <Pill variant="soft" className="mt-5" onClick={() => { if (view.app) showApp(view.app); }}>Manage accounts</Pill>}
      </div>}
      {twin && <button type="button" onClick={twin.onSelect} className="mt-auto self-center pt-6 text-[12.5px] text-muted underline-offset-2 hover:text-fg hover:underline">{twin.label}</button>}
    </div>
  </Modal>;
}
