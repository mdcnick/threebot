import { useEffect, useState } from "react";
import { Pill, Switch } from "./ui";
import { toast } from "../store";
import { appleApi, type AppleQueue, type AppleSnapshot, type AppleWaiting, type VaultItem } from "../lib/vault";
import { triggerBlobDownload } from "../lib/download";

const DOWNLOADED_KEY = "bot.vault.apple.downloaded";
let fallbackDownloaded: AppleSnapshot[] = [];

function sessionStore(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function readDownloaded(): AppleSnapshot[] {
  const store = sessionStore();
  if (!store) return fallbackDownloaded;
  try {
    const raw = store.getItem(DOWNLOADED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is AppleSnapshot =>
      Boolean(item) && typeof item === "object" && typeof item.id === "string"
      && (item.updatedAt === undefined || typeof item.updatedAt === "string"),
    );
  } catch {
    return [];
  }
}

function writeDownloaded(next: AppleSnapshot[]) {
  fallbackDownloaded = next;
  const store = sessionStore();
  if (!store) return;
  try {
    if (next.length) store.setItem(DOWNLOADED_KEY, JSON.stringify(next));
    else store.removeItem(DOWNLOADED_KEY);
  } catch {
    // Ignore storage quota / privacy-mode errors; fallbackDownloaded keeps the session copy.
  }
}

function matchingDownloaded(snapshot: AppleSnapshot[], waiting: AppleWaiting[]): AppleSnapshot[] {
  const readyById = new Map(waiting.filter((login) => !login.problem).map((login) => [login.id, login]));
  return snapshot.filter((entry) => {
    const current = readyById.get(entry.id);
    if (!current) return false;
    return entry.updatedAt === undefined || current.updatedAt === undefined || current.updatedAt === entry.updatedAt;
  });
}

/** Collects new logins so they can be imported into Apple Passwords together. Apple offers apps no way to save them directly. */
export function ApplePasswords({ items }: { items: VaultItem[] | null }) {
  const [queue, setQueue] = useState<AppleQueue | null>(null);
  const [downloaded, setDownloaded] = useState<AppleSnapshot[]>(readDownloaded);
  const [busy, setBusy] = useState(false);

  const saveDownloaded = (next: AppleSnapshot[]) => {
    writeDownloaded(next);
    setDownloaded(next);
  };

  // Shared across initial load and post-action refresh so older gateways leave the panel clean.
  const applyQueue = (next: unknown) => {
    if (!next || typeof next !== "object" || !Array.isArray((next as AppleQueue).waiting)) return;
    const valid = next as AppleQueue;
    setQueue(valid);
    setDownloaded((prev) => {
      const kept = matchingDownloaded(prev, valid.waiting);
      if (kept.length !== prev.length) writeDownloaded(kept);
      return kept;
    });
  };

  // Vault changes can add a waiting login, edit one, or remove one.
  useEffect(() => {
    let active = true;
    appleApi.get().then((next) => { if (active) applyQueue(next); }).catch(() => {});
    return () => { active = false; };
  }, [items]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Couldn't update Apple Passwords.");
    }
    await appleApi.get().then(applyQueue).catch(() => {});
    setBusy(false);
  };

  if (!queue) return null;
  const ready = queue.waiting.filter((login) => !login.problem);
  const skipped = queue.waiting.filter((login) => login.problem);
  const readySnapshot = ready.map((login): AppleSnapshot => (
    login.updatedAt !== undefined ? { id: login.id, updatedAt: login.updatedAt } : { id: login.id }
  ));
  return (
    <div className="mt-4 rounded-xl bg-card px-3 py-2.5 text-[13px]">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div id="apple-passwords">Collect new accounts for Apple Passwords</div>
          <div className="text-[12px] text-muted">New logins wait here until you import them into Apple Passwords.</div>
        </div>
        <Switch checked={queue.on} busy={busy} disabled={busy} labelledBy="apple-passwords" onChange={(on) => void run(() => appleApi.set(on))} />
      </div>
      {ready.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <span className="flex-1">{ready.length} waiting</span>
          <Pill variant="soft" disabled={busy} onClick={() => void run(async () => {
            triggerBlobDownload(await appleApi.csv(readySnapshot), "new-accounts-for-apple-passwords.csv");
            saveDownloaded(readySnapshot);
          })}>Download</Pill>
          {downloaded.length > 0 && <Pill disabled={busy} onClick={() => void run(async () => {
            await appleApi.done(downloaded);
            saveDownloaded([]);
          })}>I imported them</Pill>}
        </div>
      )}
      {downloaded.length > 0 && <p className="mt-2 text-[12px] text-muted">In Apple Passwords, choose File → Import Passwords from File. Then delete the download. It holds your passwords in plain text.</p>}
      {skipped.length > 0 && (
        <div className="mt-2 text-[12px] text-muted">
          {skipped.map((login) => <div key={login.id}>{login.title} can’t be imported: {login.problem}</div>)}
          <button className="mt-1 underline-offset-2 hover:underline" disabled={busy} onClick={() => void run(() => appleApi.done(skipped.map((login) => login.id)))}>Dismiss</button>
        </div>
      )}
    </div>
  );
}
