import { useRef, useState } from "react";
import { strFromU8, unzipSync } from "fflate";
import { Avatar } from "./Avatar";
import { Modal, Pill, Spinner } from "./ui";
import { refreshBots, select } from "../store";
import type { Bot } from "../lib/types";

type Report = { included: string[]; excluded: string[]; redacted: string[]; warnings: string[] };
type Preview = { name: string; label: string; shape: string; color: string; avatarImage?: string; avatarAnimation?: string; avatarDefinition?: Bot["avatarDefinition"]; material?: Bot["material"]; instructions: string; memory: string; skills: string[]; report: Report };

async function responseJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body as T;
}
function ReportView({ report }: { report: Report }) {
  return <div className="space-y-3 text-[13px]">
    <div><strong>Included</strong><ul className="list-disc pl-5">{report.included.map((item, i) => <li key={i} className="break-all">{item}</li>)}</ul></div>
    <div><strong>Excluded</strong><ul className="list-disc pl-5">{report.excluded.map((item, i) => <li key={i} className="break-all">{item}</li>)}</ul></div>
    {report.redacted.length > 0 && <div><strong>Redacted</strong><ul className="list-disc pl-5">{report.redacted.map((item, i) => <li key={i} className="break-all">{item}</li>)}</ul></div>}
    {report.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
  </div>;
}

export function BotExportDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const [report, setReport] = useState<Report | null>(null);
  const [archive, setArchive] = useState<Blob | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const base = `/api/bots/${encodeURIComponent(bot.slug)}/export`;
  // Explicit action loads a report from the same server-side selection used by the download.
  const inspect = async () => {
    setBusy(true); setError("");
    try {
      const response = await fetch(base, { cache: "no-store" });
      if (!response.ok) { await responseJson(response); return; }
      const blob = await response.blob();
      const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()));
      const manifest = JSON.parse(strFromU8(entries["threebot-export.json"]));
      setReport(manifest.report as Report); setArchive(blob);
    }
    catch (e) { setError(e instanceof Error ? e.message : "Could not inspect this Bot."); }
    finally { setBusy(false); }
  };
  const download = async () => {
    setBusy(true); setError("");
    try {
      if (!archive) throw new Error("Review the export first.");
      const objectUrl = URL.createObjectURL(archive);
      const link = document.createElement("a"); link.href = objectUrl; link.download = `${bot.slug}.zip`; link.click();
      URL.revokeObjectURL(objectUrl);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not export this Bot."); }
    finally { setBusy(false); }
  };
  return <Modal title={`Export ${bot.name}`} onClose={onClose} className="archive-dialog w-[480px] max-w-full">
    <div className="min-h-0 space-y-3 overflow-y-auto p-4">
      <p className="text-[13px]">Review what will be included and excluded. Recognizable secrets are redacted, but the scan can miss secrets. Review the ZIP before sharing it.</p>
      {!report && <button type="button" className="min-h-11 rounded-xl border border-line px-3" disabled={busy} onClick={() => void inspect()}>{busy && <Spinner />} Review export</button>}
      {report && <ReportView report={report} />}
      {error && <p role="alert" className="font-semibold text-fg">{error}</p>}
    </div>
    <div className="sticky bottom-0 flex shrink-0 gap-2 border-t border-line bg-elevated p-3"><Pill className="min-h-11" variant="soft" onClick={onClose}>Cancel</Pill><Pill className="min-h-11" disabled={!report || busy} onClick={() => void download()}>{busy && <Spinner />} Download ZIP</Pill></div>
  </Modal>;
}

export function BotImportPreview({ onClose, onComplete }: { onClose: () => void; onComplete: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [name, setName] = useState("");
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choose = async (chosen: File | undefined) => {
    if (!chosen) return;
    setFile(chosen); setPreview(null); setReport(null); setError(""); setBusy(true);
    try {
      if (chosen.size > 20 * 1024 * 1024) throw new Error("Choose a ZIP smaller than 20 MB.");
      const data = await responseJson<Preview>(await fetch("/api/bots/import/preview", { method: "POST", headers: { "content-type": "application/zip" }, body: chosen }));
      setPreview(data); setName(data.name);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not validate ZIP."); }
    finally { setBusy(false); }
  };
  const run = async () => {
    if (!file || !preview || !name.trim()) return;
    setBusy(true); setError("");
    try {
      const data = await responseJson<{ bot: Bot; report: Report }>(await fetch(`/api/bots/import?name=${encodeURIComponent(name.trim())}`, { method: "POST", headers: { "content-type": "application/zip" }, body: file }));
      await refreshBots(); select(data.bot.slug); setReport(data.report);
    } catch (e) { setError(e instanceof Error ? e.message : "Import incomplete. Try again."); }
    finally { setBusy(false); }
  };
  const close = () => { if (!busy) { if (report) onComplete(); else onClose(); } };
  return <Modal title="Import Bot from ZIP" onClose={close} className="archive-dialog w-[520px] max-w-full">
    <div className="min-h-0 space-y-4 overflow-y-auto p-4">
      {!report && <div><button type="button" className="min-h-11 rounded-xl border border-line px-4" disabled={busy} onClick={() => input.current?.click()}>Choose ZIP</button><input ref={input} aria-label="Choose Bot ZIP file" type="file" accept=".zip" className="sr-only" onChange={e => { const chosen = e.currentTarget.files?.[0]; e.currentTarget.value = ""; void choose(chosen); }} /><span className="ml-3 break-all text-[13px]">{file?.name ?? "No file chosen"}</span></div>}
      {busy && <p role="status" className="text-[13px]"><Spinner /> {preview ? "Importing…" : "Validating ZIP…"}</p>}
      {error && <p role="alert" className="font-semibold text-fg">{error}</p>}
      {preview && !report && <>
        <div className="flex items-center gap-4"><Avatar shape={preview.shape} color={preview.color} material={preview.material} picture={preview.avatarImage} animation={preview.avatarAnimation} definition={preview.avatarDefinition} size={64} /><label className="flex-1 text-[13px]">Bot name<input autoFocus value={name} maxLength={100} onChange={e => setName(e.target.value)} className="mt-1 h-11 w-full rounded-xl border border-line bg-transparent px-3" /></label></div>
        <details><summary className="flex min-h-11 cursor-pointer items-center">Instructions</summary><pre className="mt-2 whitespace-pre-wrap break-words text-[12px]">{preview.instructions || "No instructions"}</pre></details>
        <details><summary className="flex min-h-11 cursor-pointer items-center">Memory</summary><pre className="mt-2 whitespace-pre-wrap break-words text-[12px]">{preview.memory || "No memory"}</pre></details>
        <div className="text-[13px]"><strong>Skills ({preview.skills.length})</strong>{preview.skills.map(skill => <div className="break-all" key={skill}>{skill}</div>)}</div>
        <ReportView report={preview.report} />
      </>}
      {report && <><p role="status">Bot imported. Review these details before using it.</p><ReportView report={report} /></>}
    </div>
    <div className="sticky bottom-0 flex shrink-0 gap-2 border-t border-line bg-elevated p-3"><Pill className="min-h-11" variant="soft" disabled={busy} onClick={close}>{report ? "Done" : "Cancel"}</Pill>{!report && <Pill className="min-h-11" disabled={!preview || !name.trim() || busy} onClick={() => void run()}>Import Bot</Pill>}</div>
  </Modal>;
}
