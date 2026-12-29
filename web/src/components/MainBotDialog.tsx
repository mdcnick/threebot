import { useEffect, useState } from "react";
import { Avatar } from "./Avatar";
import { Modal, Pill, Spinner } from "./ui";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import { openDialog, setMainBot, updateBot, useApp, type MainBotIntent } from "../store";

function useNarrow() {
  const [narrow, setNarrow] = useState(() => matchMedia(MOBILE_LAYOUT_QUERY).matches);
  useEffect(() => {
    const mq = matchMedia(MOBILE_LAYOUT_QUERY);
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

export function MainBotDialog({ intent, initialSlug }: { intent: MainBotIntent; initialSlug?: string }) {
  const bots = useApp((s) => s.bots);
  const main = Object.values(bots).find((bot) => bot.primary);
  const candidates = Object.values(bots).filter((bot) => !bot.primary).sort((a, b) => a.name.localeCompare(b.name));
  const narrow = useNarrow();
  const [query, setQuery] = useState("");
  const matches = candidates.filter((bot) => `${bot.name} ${bot.label}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const [choice, setChoice] = useState<string | null>(initialSlug ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const close = () => { if (!busy) openDialog(null); };
  const replace = async () => {
    if (!choice || !bots[choice] || bots[choice].primary) return;
    setBusy(true);
    setError("");
    try {
      await setMainBot(choice);
      if (intent.kind === "hide") await updateBot(intent.slug, { hidden: true, pinned: false });
      openDialog(intent.kind === "delete" ? { kind: "delete-bot", slug: intent.slug } : null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't change the main Bot");
      setBusy(false);
    }
  };
  return <Modal title="Choose a primary Bot" onClose={close} className="w-[440px] max-w-full">
    <div className="min-h-0 overflow-y-auto p-4">
      <p className="mb-3 text-[13.5px] text-muted">{intent.kind === "replace" ? `Choose a Bot to replace ${main?.name ?? "your main Bot"}.` : `Choose another main Bot before ${intent.kind === "hide" ? "hiding" : "deleting"} ${bots[intent.slug]?.name ?? "this Bot"}.`} Your main Bot appears first with a star.</p>
      <input autoFocus={!narrow} type="search" aria-label="Search Bots" placeholder="Search Bots" disabled={busy} value={query} onChange={(event) => setQuery(event.target.value)} className="mb-3 h-10 w-full rounded-xl border border-line bg-transparent px-3 text-[16px] outline-none focus:border-line-strong" />
      {candidates.length ? <div role="radiogroup" aria-label="Main Bot" className="space-y-1">
        {matches.map((bot) => <label key={bot.slug} className={`flex w-full cursor-pointer items-center gap-3 rounded-xl border px-3 py-2 text-left focus-within:border-line-strong ${choice === bot.slug ? "border-line-strong bg-active" : "border-transparent hover:bg-hover"}`}>
          <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={36} />
          <span className="min-w-0 flex-1"><span className="block truncate text-[14px]">{bot.name}</span>{bot.hidden && <span className="text-[12px] text-muted">Hidden · will be shown in sidebar</span>}</span>
          <input type="radio" name="primary-bot" value={bot.slug} checked={choice === bot.slug} disabled={busy} onChange={() => setChoice(bot.slug)} className="size-4 shrink-0 accent-[var(--fg)]" />
        </label>)}
        {!matches.length && <p role="status" className="py-3 text-[13.5px] text-muted">No Bots match your search.</p>}
      </div> : <p className="text-[13.5px] text-muted">Create another Bot to choose a different main Bot.</p>}
      {error && <p role="alert" className="mt-3 text-[13px] text-danger">{error}</p>}
    </div>
    <div className="flex shrink-0 justify-end gap-2 border-t border-line p-3">
      <Pill variant="soft" disabled={busy} onClick={close}>Cancel</Pill>
      {!candidates.length && <Pill variant="soft" onClick={() => openDialog("new-bot")}>Create Bot</Pill>}
      <Pill disabled={busy || !choice || !bots[choice] || bots[choice].primary} onClick={replace}>{busy && <Spinner />} Confirm</Pill>
    </div>
  </Modal>;
}
