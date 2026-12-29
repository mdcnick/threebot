import { useRef, useState } from "react";
import { Mail, MessageSquare, Send } from "lucide-react";
import { canEditAction, canRetryAction, composerLink, DRAFT_LENGTH, parseDraft, sameConversation, type BotRecipient, type DraftContent, type ReviewedAction } from "../../../shared/reviewed-actions.mts";
import { useT, type TranslateFn } from "../i18n";
import { conversation, type DraftList, type reviewClient } from "../lib/reviewedActions";
import { botMainThreadKey, select, useApp } from "../store";
import { Modal, Pill } from "./ui";

export type ReviewEditor = { itemId: string; text: string; draft?: never } | { draft: ReviewedAction; itemId?: never; text?: never };

export function reviewStatusLabel(t: TranslateFn, action: ReviewedAction) {
  switch (action.state) {
    case "draft": return t("draft.review");
    case "sent": return action.content.kind === "bot" ? t("draft.sent") : t("draft.accepted");
    case "sending": return t("draft.sending");
    case "declined": return t("draft.declined");
    case "failed": return t("draft.failed");
    case "unknown": return t("draft.unknown");
    case "external": return t("draft.external");
  }
}

const field = "mt-1 block min-h-11 w-full min-w-0 rounded-xl border border-line bg-card px-3 py-2 text-[16px] text-fg focus:border-accent";
const kinds = ["bot", "email", "sms"] as const;

export function ReviewSheet({ editor, latest, list, api, readOnly, record, open, refresh, onDecide }: {
  editor: ReviewEditor; latest?: ReviewedAction; list: DraftList; api: ReturnType<typeof reviewClient>;
  readOnly: boolean; record: (action: ReviewedAction) => void; open: (editor: ReviewEditor | null) => void; refresh: () => Promise<void>;
  onDecide?: (id: string, phase: "send" | "decline" | "rejected", revision?: number, token?: number) => number | void;
}) {
  const t = useT();
  const bots = useApp(s => s.bots);
  const draft = editor.draft;
  const content = draft?.content;
  const [kind, kindSet] = useState<DraftContent["kind"]>(content?.kind ?? "bot");
  const [slug, choose] = useState(content?.kind === "bot" ? content.to.slug : "");
  const [mail, setMail] = useState(content?.kind === "email" ? content.to : "");
  const [number, setNumber] = useState(content?.kind === "sms" ? content.to : "");
  const [subject, setSubject] = useState(content?.kind === "email" ? content.subject : "");
  const [cc, setCc] = useState(content?.kind === "email" ? content.cc : "");
  const [text, setText] = useState(content?.text ?? editor.text ?? "");
  const [editing, edit] = useState(!draft);
  const [error, showError] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const outdated = !!draft && (!latest || latest.revision !== draft.revision);
  const choices = Object.values(bots).flatMap(bot => {
    const key = botMainThreadKey(bot);
    if (!key || bot.hidden) return [];
    const scope = conversation(key);
    if (sameConversation(scope, api.source)) return [];
    return [{ ...scope, slug: bot.slug, name: bot.name }];
  });
  const selected = choices.find(b => b.slug === slug);
  const targetGone = content?.kind === "bot" && !choices.some(b => b.slug === content.to.slug && b.name === content.to.name && sameConversation(b, content.to));
  const sender = kind === "bot" ? "threebot" : list.senders[kind];
  const changedSender = !!draft && sender !== draft.sender;
  const save = parseDraft(kind === "bot" ? { kind, to: selected, text } :
    kind === "email" ? { kind, to: mail, cc, subject, text } : { kind, to: number.trim(), text });
  const editable = !readOnly && !outdated && (!draft || canEditAction(draft));
  const retryable = !readOnly && !outdated && !!draft && canRetryAction(draft) && !targetGone;
  const close = () => { if (!busy.current) open(null); };
  const submit = async (command: "save" | "send" | "decline") => {
    if (busy.current || !(editable || (retryable && command === "send"))) return;
    if (command === "save" && !save) { showError(t("draft.check")); return; }
    busy.current = true;
    setPending(true);
    showError("");
    const settling = !!draft && draft.itemId === null && (command === "send" || command === "decline");
    const token = settling ? onDecide?.(draft.id, command, draft.revision) : undefined;
    try {
      const result = draft ? await api.decide(draft, command === "save" ? "edit" : command, command === "save" ? save! : undefined)
        : await api.create(editor.itemId, save!);
      record(result);
      if (result.state === "sent" || result.state === "declined") open(null);
      else open({ draft: result });
    } catch (reason) {
      const code = (reason as { status?: number }).status;
      if (settling && code && code >= 400 && code < 500) onDecide?.(draft.id, "rejected", draft.revision, typeof token === "number" ? token : undefined);
      showError(code === 409 ? t("draft.changed") : code === 429 ? t("draft.limit") : t("draft.refresh"));
    } finally {
      busy.current = false;
      setPending(false);
      void refresh();
    }
  };
  const botLabel = (b: BotRecipient) => b.name + " · @" + b.slug + (b.environmentId === "local" ? "" : " · " + b.environmentId);
  const titles = { bot: t("draft.bot"), email: t("draft.mail"), sms: t("draft.sms") };
  const caption = editing ? t("draft.edit") : reviewStatusLabel(t, draft!);
  return <Modal title={caption} className="w-full max-w-[470px]" onClose={close}>
    <div className="flex min-w-0 flex-col gap-3 px-5 pb-5 text-[14px]">
      {editing ? <fieldset disabled={pending || !editable} className="flex min-w-0 flex-col gap-3">
        <div className="flex gap-1 rounded-xl bg-card p-1" role="group" aria-label={t("draft.channel")}>
          {kinds.map(k => <button key={k} type="button" aria-pressed={kind === k} onClick={() => { kindSet(k); showError(""); }}
            className="flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-lg text-[13px] aria-pressed:bg-elevated aria-pressed:shadow-sm">
            {k === "bot" ? <Send size={14} /> : k === "email" ? <Mail size={14} /> : <MessageSquare size={14} />}{titles[k]}</button>)}
        </div>
        {kind === "bot" ? <label>{t("draft.to")}<select className={field} value={selected?.slug ?? ""} onChange={event => choose(event.target.value)}>
          <option value="">{t("draft.choose")}</option>
          {choices.map(b => <option key={b.slug} value={b.slug}>{botLabel(b)}</option>)}
        </select></label> : kind === "sms" ? <label>{t("draft.to")}<input type="tel" className={field} placeholder="+12025550123" autoComplete="off" value={number} onChange={e => setNumber(e.target.value)} /></label> :
          <>
            <label>{t("draft.to")}<input type="email" multiple autoComplete="off" className={field} value={mail} onChange={e => setMail(e.target.value)} /></label>
            <label>{t("draft.cc")}<input type="email" multiple autoComplete="off" className={field} value={cc} onChange={e => setCc(e.target.value)} /></label>
            <label>{t("draft.subject")}<input className={field} maxLength={250} value={subject} onChange={e => setSubject(e.target.value)} /></label>
          </>}
        <label>{t("draft.body")}<textarea className={field + " resize-y leading-relaxed"} rows={5} value={text} dir="auto" onChange={e => setText(e.target.value)} /></label>
        {text.length > DRAFT_LENGTH && <p role="alert">{t("draft.length", { max: DRAFT_LENGTH })}</p>}
      </fieldset> : content && draft && <>
        <dl className="grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1 break-words [overflow-wrap:anywhere]">
          {content.kind !== "bot" && draft.sender && <><dt className="text-muted">{t("draft.from")}</dt><dd><bdi>{draft.sender}</bdi></dd></>}
          <dt className="text-muted">{t("draft.to")}</dt><dd><bdi>{content.kind === "bot" ? botLabel(content.to) : content.to}</bdi></dd>
          {content.kind === "email" && <>
            {!!content.cc && <><dt className="text-muted">{t("draft.cc")}</dt><dd><bdi>{content.cc}</bdi></dd></>}
            <dt className="text-muted">{t("draft.subject")}</dt><dd><bdi>{content.subject}</bdi></dd></>}
        </dl>
        <div dir="auto" className="max-h-[42dvh] overflow-y-auto rounded-xl bg-card p-3 whitespace-pre-wrap [overflow-wrap:anywhere]">{content.text}</div>
        <p className="text-xs text-muted">{new Date(draft.updatedAt).toLocaleString()}</p>
        {draft.receiptId && <p className="select-text break-all text-xs text-muted">{draft.receiptId}</p>}
        {draft.state === "unknown" && (!canRetryAction(draft) || targetGone) && <p role="alert">{t("draft.verify")}</p>}
        {draft.state === "failed" && <p role="alert">{t("draft.retry")}</p>}
        {draft.state === "sent" && content.kind === "bot" && !targetGone &&
          <Pill variant="soft" onClick={() => { close(); select(content.to.slug); }}>{t("draft.openBot")}</Pill>}
        {!draft.sender && <p className="text-muted">{t("draft.finish")}</p>}
        {draft.state === "external" && content.kind !== "bot" && !readOnly &&
          <a className="block rounded-full bg-accent px-4 py-3 text-center font-medium text-white" href={composerLink(content, /iPad|iPhone|iPod/.test(navigator.userAgent))}>{content.kind === "email" ? t("draft.openMail") : t("draft.openMessages")}</a>}
      </>}
      {(outdated || (!editing && editable && (targetGone || changedSender))) && <p role="alert">{t("draft.changed")}</p>}
      {error && !outdated && <p role="alert">{error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {outdated && latest ? <Pill onClick={() => open({ draft: latest })}>{t("draft.latest")}</Pill> :
          retryable ? <Pill disabled={pending} onClick={() => void submit("send")}>{t("common.tryAgain")}</Pill> :
          editable && (editing ? <>
            <Pill variant="ghost" disabled={pending} onClick={close}>{t("common.cancel")}</Pill>
            <Pill disabled={pending} onClick={() => void submit("save")}>{t("draft.save")}</Pill>
          </> : <>
            <Pill variant="ghost" disabled={pending} className="mr-auto" onClick={() => void submit("decline")}>{t("draft.decline")}</Pill>
            <Pill variant="soft" disabled={pending} onClick={() => edit(true)}>{t("common.edit")}</Pill>
            {draft?.state === "draft" && !targetGone && !changedSender &&
              <Pill disabled={pending} onClick={() => void submit("send")}>{draft.sender ? t("common.send") : t("draft.prepare")}</Pill>}
          </>)}
      </div>
    </div>
  </Modal>;
}
