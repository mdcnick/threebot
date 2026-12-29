// System update & channel management routes:
//   GET    /api/system
//   PUT    /api/system/auto-update
//   DELETE /api/system/update-notice
//   POST   /api/system/update
//   GET    /api/updates
//   PUT    /api/updates/channel
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { createAutoUpdater, createAutoUpdateStore, versionInstalled } from "../auto-update.mts";
import {
  channelFor,
  createUpdateChecker,
  DEFAULT_UPDATE_INTERVAL_MS,
  DEFAULT_UPDATE_JITTER_RATIO,
  detectInstallKind,
  downloadAndLaunchWindowsInstaller,
  findRelease,
  pruneWindowsInstallerDownloads,
  readWindowsUpdateRecord,
  REPO,
  runtimePaths,
  startUpdateChecks,
  startUpdater,
  updateLogger,
  type FetchBytes,
  type FetchJson,
  type InstallKind,
  type ReleaseChannel,
} from "../release.mts";
import { createRouter, type SendFn } from "./router.mts";

const WINDOWS_UPDATE_LOCK_MS = 5 * 60 * 1000;
/** A launched installer stops this gateway within seconds; one still running after this never took over. */
const WINDOWS_INSTALLER_TAKEOVER_MS = 15 * 60 * 1000;

export function createUpdateRoutes({
  appDir,
  dataRoot,
  version,
  selfUpdating,
  secondaryProfile,
  getUpdateChannel,
  setUpdateChannel,
  busyThreads,
  send,
  readBody,
  requireJson,
  installKind,
  fetchReleases,
  fetchBytes,
  spawnInstaller,
  tmpRoot,
}: {
  appDir: string;
  dataRoot: string;
  version: string;
  selfUpdating: boolean;
  secondaryProfile: boolean;
  getUpdateChannel: () => ReleaseChannel;
  setUpdateChannel: (channel: unknown) => Promise<ReleaseChannel>;
  busyThreads: () => Promise<unknown[]>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
  installKind?: InstallKind;
  fetchReleases?: FetchJson;
  fetchBytes?: FetchBytes;
  spawnInstaller?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  /** Where Windows installer downloads go (the system temp folder by default). */
  tmpRoot?: string;
}) {
  const resolvedInstallKind = installKind ?? detectInstallKind();
  const isRuntimeInstalled = resolvedInstallKind === "runtime";
  const isWindowsInstaller = resolvedInstallKind === "windows-installer";
  const canAutoUpdate = selfUpdating && isRuntimeInstalled;
  const canUpdate = canAutoUpdate || isWindowsInstaller;

  const checkUpdates = createUpdateChecker({
    version,
    ttlMs: DEFAULT_UPDATE_INTERVAL_MS,
    jitterRatio: DEFAULT_UPDATE_JITTER_RATIO,
    channel: getUpdateChannel,
    ...(fetchReleases ? { fetchImpl: fetchReleases } : {}),
  });

  let updating: { version: string; startedAt: number } | null = null;
  let windowsUpdateInFlight: Promise<{
    started: boolean;
    version: string;
    method?: "windows-installer";
    message?: string;
  }> | null = null;
  const updateLog = updateLogger(dataRoot, { print: null });
  // Its log lines go through logUpdate (defined below; only called later).
  const autoUpdateStore = createAutoUpdateStore(path.join(appDir, "auto-update.json"), { log: (line) => logUpdate(line) });
  /** When the pending update began, read before settle() clears it. */
  let pendingSince = 0;
  const windowsRolledBackSince = (target: string): boolean => {
    const record = readWindowsUpdateRecord(dataRoot);
    return record?.kind === "rolledBack" && record.to === target && (Date.parse(record.at) || 0) >= pendingSince;
  };

  /**
   * After settle(): Threebot.exe may have rolled back a version whose gateway got as far as recording
   * "Updated to" before it failed. The launcher's record is the later word, so show the rollback.
   */
  async function reconcileWindowsRecord() {
    const record = readWindowsUpdateRecord(dataRoot);
    if (!record?.at) return;
    await autoUpdateStore.update((cur) => {
      if (cur.windowsRecordAt === record.at) return {};
      if (record.kind === "updated") return { windowsRecordAt: record.at };
      // "failed": the new version didn't answer and the backup couldn't be put back either.
      const kind = record.kind;
      if (record.from !== version) {
        // Running the version on trial after all: it came up late, so "updated" (from settle) is true.
        if (kind === "failed") logUpdate(`Windows update: Threebot.exe saw ${record.to} fail (${record.reason ?? "no reason given"}), but it is running now`);
        return { windowsRecordAt: record.at };
      }
      if (cur.notice?.kind === kind && cur.notice.version === record.to) return { windowsRecordAt: record.at };
      logUpdate(kind === "rolledBack"
        ? `Windows update: ${record.to} didn't start, Threebot.exe rolled back to ${version}`
        : `Windows update: ${record.to} failed: ${record.reason ?? "no reason given"}; still on ${version}`);
      return {
        windowsRecordAt: record.at,
        pending: null,
        skip: [...new Set([...(cur.skip ?? []), record.to])],
        notice: { kind, version: record.to, from: version, url: `https://github.com/${REPO}/releases/tag/v${record.to}`, at: record.at },
      };
    });
  }
  const logUpdate = (line: string) => {
    console.log(line);
    updateLog(line);
  };

  /**
   * Settings → Updates, and the automatic update:
   * - Managed runtime installs hand the update to `threebot update`, which swaps versions and restarts this service.
   * - Windows installer installs download & strictly SHA-256-verify `Threebot-Setup-<v>.exe` against
   *   `SHA256SUMS-windows` and launch the verified Inno Setup installer detached.
   */
  async function startSelfUpdate({ target, onExit }: { target?: string; onExit?: (version: string, code: number | null) => void } = {}) {
    if (!canUpdate) {
      throw Object.assign(
        new Error("This copy can't update itself. Install Threebot with the installer and run it as a service, or update it with `git pull` and `npm run setup`."),
        { status: 409 },
      );
    }
    const channel = getUpdateChannel();

    if (isWindowsInstaller) {
      if (updating && Date.now() - updating.startedAt < WINDOWS_UPDATE_LOCK_MS) {
        return {
          started: true,
          version: updating.version,
          method: "windows-installer" as const,
          message: `Launching Threebot v${updating.version} installer… Threebot will restart shortly.`,
        };
      }
      if (windowsUpdateInFlight) return windowsUpdateInFlight;

      const task = (async () => {
        const { updateAvailable, latest, error } = await checkUpdates({ force: true });
        if (error) throw Object.assign(new Error(error), { status: 502 });
        if (!updateAvailable || !latest) return { started: false, version };

        const targetVersion = latest.version;
        const release = await findRelease({
          version: targetVersion,
          channel,
          ...(fetchReleases ? { fetchImpl: fetchReleases } : {}),
        }).catch((err) => {
          throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), { status: 502 });
        });
        if (!release?.windowsInstaller || !release?.windowsSums) {
          throw Object.assign(
            new Error(`Threebot v${targetVersion} doesn't have a verified Windows installer uploaded yet. Try again in a few minutes or download it from the release page.`),
            { status: 502 },
          );
        }

        logUpdate(`Windows installer update: ${version} → ${release.version}`);
        // Remembered across the restart: the next gateway's settle() reports "Updated to", or, when the
        // launcher's trial put this version back (windows-update.json), "didn't start, rolled back".
        await autoUpdateStore.update(() => ({ pending: { from: version, to: release.version, url: latest.url, at: new Date().toISOString() } }));
        try {
          await downloadAndLaunchWindowsInstaller(release, {
            log: logUpdate,
            ...(fetchBytes ? { fetchImpl: fetchBytes } : {}),
            ...(spawnInstaller ? { spawnImpl: spawnInstaller } : {}),
            ...(tmpRoot ? { tmpRoot } : {}),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logUpdate(`Windows installer update failed: ${message}`);
          // Nothing was launched, so nothing restarts: this answer is the whole report.
          await autoUpdateStore.update((cur) => (cur.pending?.to === release.version ? { pending: null } : {})).catch(() => {});
          throw Object.assign(new Error(message), { status: 502 });
        }
        updating = { version: release.version, startedAt: Date.now() };
        // Still here long after the installer should have stopped us: it never ran the upgrade.
        setTimeout(() => {
          void autoUpdate.failed(release.version, new Error("the installer didn't restart Threebot")).catch(() => {});
        }, WINDOWS_INSTALLER_TAKEOVER_MS).unref?.();
        return {
          started: true,
          version: release.version,
          method: "windows-installer" as const,
          message: `Launching Threebot v${release.version} installer… Threebot will restart shortly.`,
        };
      })().finally(() => {
        if (windowsUpdateInFlight === task) windowsUpdateInFlight = null;
      });

      windowsUpdateInFlight = task;
      return task;
    }

    const { updateAvailable, latest, error } = target
      ? { updateAvailable: true, latest: { version: target }, error: null }
      : await checkUpdates({ force: true });
    if (error) throw Object.assign(new Error(error), { status: 502 });
    if (!updateAvailable) return { started: false, version };
    // An available update always names its release.
    if (updating) return { started: true, version: latest!.version };
    const allowDowngrade = channel !== channelFor(version);
    const child = startUpdater(latest!.version, { channel, allowDowngrade });
    updating = { version: latest!.version, startedAt: Date.now() };
    child.on("exit", (code) => {
      updating = null;
      if (process.platform !== "linux") onExit?.(latest!.version, code);
    });
    return { started: true, version: latest!.version };
  }

  const autoUpdate = createAutoUpdater({
    store: autoUpdateStore,
    // Its lines go to gateway.log and, with the updater's own, to logs/update.log.
    version,
    isBusy: busyThreads,
    // A version that was installed and didn't start: kept in runtime/versions by `threebot update`, or
    // recorded by Threebot.exe when its trial rolled the desktop install back (after this update began,
    // so a record from an earlier attempt at the same version doesn't count).
    installed: isWindowsInstaller ? windowsRolledBackSince : versionInstalled(runtimePaths(dataRoot).versions),
    canAutoUpdate,
    // Default ON only for the primary profile running a Stable build on the Stable channel so
    // switching a Nightly build back to Stable never silently downgrades it without user action.
    defaultAuto: () => canAutoUpdate && !secondaryProfile && getUpdateChannel() === "stable" && channelFor(version) === "stable",
    log: logUpdate,
    install: async (target) => {
      await startSelfUpdate({
        target,
        onExit: (v, code) => void autoUpdate.failed(v, new Error(`the updater exited (${code}) without switching`)),
      });
    },
  });

  async function buildStatus(force: boolean) {
    const updates = await checkUpdates({ force });
    const updateChannel = getUpdateChannel();
    const autoState = await autoUpdate.status();
    return {
      version,
      platform: process.platform,
      installed: isRuntimeInstalled,
      service: process.env.THREEBOT_SERVICE === "1",
      installKind: resolvedInstallKind,
      canUpdate,
      canAutoUpdate,
      updateChannel,
      ...updates,
      channel: updateChannel,
      ...autoState,
    };
  }

  const router = createRouter();

  router.get("/api/system", async ({ res, url }) => {
    return send(res, 200, await buildStatus(url.searchParams.get("check") === "1"));
  });

  router.put("/api/system/auto-update", async ({ req, res }) => {
    const { auto } = await readBody(req, 4096);
    if (typeof auto !== "boolean") return send(res, 400, { error: "auto must be true or false" });
    if (auto && !canAutoUpdate) {
      return send(res, 409, {
        error: isWindowsInstaller
          ? "Automatic background updates aren't available for the Windows installer. Use Update in Settings → Updates instead."
          : "Automatic updates require Threebot installed as a background service.",
      });
    }
    await autoUpdate.setAuto(auto);
    return send(res, 200, await autoUpdate.status());
  });

  router.delete("/api/system/update-notice", async ({ res, url }) => {
    await autoUpdate.dismiss(url.searchParams.get("at"));
    return send(res, 200, await autoUpdate.status());
  });

  router.post("/api/system/update", async ({ res }) => {
    return send(res, 202, await startSelfUpdate());
  });

  router.get("/api/updates", async ({ res, url }) => {
    const force = url.searchParams.get("check") === "1" || url.searchParams.get("force") === "1";
    return send(res, 200, await buildStatus(force), { "cache-control": "no-store" });
  });

  router.put("/api/updates/channel", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req, 4096);
    const requested = body && typeof body === "object"
      ? (body.channel ?? body.updateChannel)
      : undefined;
    const channel = await setUpdateChannel(requested);
    return send(res, 200, { ok: true, channel, updateChannel: channel, version }, { "cache-control": "no-store" });
  });

  async function boot() {
    if (secondaryProfile) return;
    // An update this gateway's predecessor started either worked or rolled back; record which for the app.
    if (isWindowsInstaller) pendingSince = Date.parse((await autoUpdateStore.read().catch(() => null))?.pending?.at ?? "") || 0;
    await autoUpdate.settle().catch((error) => console.error("auto-update: couldn't read its state", error));
    if (isWindowsInstaller) await reconcileWindowsRecord().catch((error) => console.error("auto-update: couldn't read windows-update.json", error));
    // Launched installers keep their download folder; clear out the ones from earlier updates.
    if (isWindowsInstaller) {
      void pruneWindowsInstallerDownloads(tmpRoot ? { tmpRoot } : {})
        .then((removed) => { if (removed.length) logUpdate(`Removed ${removed.length} old Windows installer download${removed.length === 1 ? "" : "s"}`); })
        .catch(() => {});
    }
    // Copies that can update themselves check on their own, so the sidebar's update button shows without
    // anyone opening Settings, and an automatic update can start. The checker answers from its stored
    // result until a check is due; the automatic update acts once per new answer.
    if (canAutoUpdate) {
      startUpdateChecks(() =>
        checkUpdates().then(autoUpdate.consider).catch((error) => console.error("auto-update failed", error)),
      );
    }
  }

  return {
    handle: router.handle,
    checkUpdates,
    startSelfUpdate,
    autoUpdate,
    boot,
  };
}
