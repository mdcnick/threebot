// Settings → General → GitHub issue feedback, and the quiet "Report a bug" link (Settings, Remote access).
import { useCallback, useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { useT } from "../i18n";
import { api, type GhAuthStatus } from "../lib/api";
import { t3http } from "../lib/t3";
import type { GithubFeedbackMode } from "../lib/types";
import { Row, Select } from "./SettingsParts";
import { Pill } from "./ui";

const CLEAN_VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,48})?$/;

function friendlyOs(platform?: string | null): string | null {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  if (platform === "freebsd" || platform === "openbsd" || platform === "android") return platform;
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent || "";
    if (/Macintosh|Mac OS X/i.test(ua)) return "macOS";
    if (/Windows/i.test(ua)) return "Windows";
    if (/Linux/i.test(ua)) return "Linux";
  }
  return null;
}

/** Pre-filled bug report URL with only version strings and OS name (zero secrets or PII). */
export function buildBugReportUrl({
  repo = "swk-tools/threebot",
  threebotVersion,
  t3Version,
  platform,
}: {
  repo?: string;
  threebotVersion?: string | null;
  t3Version?: string | null;
  platform?: string | null;
} = {}): string {
  const url = new URL(`https://github.com/${repo}/issues/new`);
  url.searchParams.set("template", "bug.yml");
  const parts: string[] = [];
  if (threebotVersion && CLEAN_VERSION_RE.test(threebotVersion.trim())) parts.push(`Threebot v${threebotVersion.trim()}`);
  if (t3Version && CLEAN_VERSION_RE.test(t3Version.trim())) parts.push(`T3 Code ${t3Version.trim()}`);
  const os = friendlyOs(platform);
  if (os) parts.push(os);
  if (parts.length > 0) url.searchParams.set("versions", parts.join(" · "));
  return url.toString();
}

/** Quiet "Report a bug" link pre-filled with Threebot version, T3 Code version, and OS. */
export function ReportBugLink({
  threebotVersion,
  t3Version,
  platform,
  label = "Report a bug",
  className = "inline-flex items-center gap-1 text-[12.5px] text-muted underline underline-offset-2 hover:text-fg",
}: {
  threebotVersion?: string | null;
  t3Version?: string | null;
  platform?: string | null;
  label?: string;
  className?: string;
}) {
  const [meta, setMeta] = useState<{ threebot?: string | null; t3?: string | null; platform?: string | null }>({
    threebot: threebotVersion,
    t3: t3Version,
    platform,
  });

  useEffect(() => {
    setMeta((prev) => ({
      threebot: threebotVersion ?? prev.threebot,
      t3: t3Version ?? prev.t3,
      platform: platform ?? prev.platform,
    }));
  }, [threebotVersion, t3Version, platform]);

  useEffect(() => {
    let live = true;
    if (!threebotVersion || !platform) {
      api.system().then((info) => {
        if (!live) return;
        setMeta((prev) => ({
          ...prev,
          threebot: threebotVersion ?? info.version ?? prev.threebot,
          platform: platform ?? info.platform ?? prev.platform,
        }));
      }).catch(() => {});
    }
    if (!t3Version) {
      t3http<unknown>("/.well-known/t3/environment").then((value) => {
        if (!live || !value || typeof value !== "object") return;
        const serverVersion = "serverVersion" in value && typeof value.serverVersion === "string" ? value.serverVersion : null;
        if (serverVersion) setMeta((prev) => ({ ...prev, t3: t3Version ?? serverVersion }));
      }).catch(() => {});
    }
    return () => { live = false; };
  }, [threebotVersion, t3Version, platform]);

  const href = buildBugReportUrl({
    threebotVersion: threebotVersion ?? meta.threebot,
    t3Version: t3Version ?? meta.t3,
    platform: platform ?? meta.platform,
  });

  return (
    <a href={href} target="_blank" rel="noopener noreferrer" data-report-bug className={className}>
      {label}
      <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}

/** Settings → General → GitHub issue feedback controls. */
export function GithubFeedbackSettings({ mode, onChange }: {
  mode: GithubFeedbackMode;
  onChange: (next: GithubFeedbackMode) => void;
}) {
  const t = useT();
  const [gh, setGh] = useState<GhAuthStatus | null>(null);
  const [repo, setRepo] = useState("swk-tools/threebot");
  const [checking, setChecking] = useState(false);

  const check = useCallback(async (fresh: boolean) => {
    setChecking(true);
    try {
      const data = await api.feedback(undefined, fresh);
      if (data?.gh && typeof data.gh.authenticated === "boolean") setGh(data.gh);
      if (typeof data?.repo === "string" && data.repo) setRepo(data.repo);
    } catch {
      /* ignore transient fetch failure */
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void check(false);
  }, [check]);

  const ghDesc = gh === null
    ? t("feedback.settings.ghChecking")
    : gh.authenticated && gh.login
      ? t("feedback.settings.ghSignedIn", { login: gh.login, repo })
      : gh.installed
        ? t("feedback.settings.ghNotSignedIn")
        : t("feedback.settings.ghMissing");

  return (
    <>
      <Row title={t("feedback.settings.title")} desc={t("feedback.settings.desc")}>
        <Select
          label={t("feedback.settings.title")}
          value={mode}
          onChange={(v) => onChange(v as GithubFeedbackMode)}
          options={[
            ["ask", t("feedback.settings.ask")],
            ["background", t("feedback.settings.background")],
            ["off", t("feedback.settings.off")],
          ]}
        />
      </Row>
      <Row title={t("feedback.settings.ghTitle")} desc={ghDesc}>
        <Pill variant="soft" disabled={checking} onClick={() => void check(true)}>
          {checking ? t("feedback.settings.checking") : t("feedback.settings.check")}
        </Pill>
      </Row>
    </>
  );
}
