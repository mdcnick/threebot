import { useMemo } from "react";
import { ExternalLink } from "lucide-react";
import { Avatar } from "./Avatar";
import { Modal, Pill } from "./ui";
import { openDialog, selectThread, useApp } from "../store";
import { botTextColor } from "../lib/character";
import type { MemberView, RoomView } from "../lib/rooms";
import { useT, type MessageKey, type TranslateFn } from "../i18n";

const RUNTIME_LABEL_KEYS: Record<string, MessageKey> = {
  inherit: "rooms.members.runtimeInherit",
  "approval-required": "rooms.members.runtimeApprovalRequired",
  "auto-accept-edits": "rooms.members.runtimeAutoAcceptEdits",
  auto: "rooms.members.runtimeAuto",
  "full-access": "settings.permissions.fullAccess",
};

function modelLabel(model: unknown, t: TranslateFn): string {
  if (!model || model === "inherit") return t("rooms.members.modelInherit");
  if (typeof model === "string") return model;
  const value = (model as { model?: unknown }).model;
  return typeof value === "string" && value ? value : t("rooms.members.modelPinned");
}

function statusLabel(member: MemberView, t: TranslateFn): string {
  if (member.removed) return t("rooms.members.statusLeft");
  if (member.status === "pending") return t("rooms.members.statusNotReady");
  if (member.status === "unavailable") return t("common.unavailable");
  return t("rooms.members.statusReady");
}

/**
 * Who is in the room, what each member runs with, and how to open its thread. The header's group
 * avatar opens this instead of sending the user to a settings form just to see the roster.
 */
export function RoomMembers({ room, onClose }: { room: RoomView; onClose: () => void }) {
  const t = useT();
  const bots = useApp((s) => s.bots);
  const current = useMemo(() => room.members, [room.members]);
  const former = useMemo(() => room.formerMembers ?? [], [room.formerMembers]);

  const openThread = (member: MemberView) => {
    const bot = bots[member.slug];
    if (!bot || !member.threadId) return;
    onClose();
    selectThread(bot, member.threadId);
  };

  const row = (member: MemberView) => {
    const runtimeKey = RUNTIME_LABEL_KEYS[member.runtimeMode];
    const runtimeText = runtimeKey ? t(runtimeKey) : member.runtimeMode;
    return (
      <div key={`${member.slug}:${member.removed ? "left" : "in"}`} className="flex items-start gap-2.5 rounded-xl px-2 py-2 hover:bg-hover">
        <Avatar shape={member.shape} color={member.color} picture={member.avatarImage} petdex={member.avatarPetdex} animation={member.avatarAnimation} size={28} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="max-w-[60%] shrink-0 truncate text-[13px] font-medium" style={{ color: botTextColor(member.color) }}>{member.name}</span>
            {member.removed ? <span className="shrink-0 text-[11px] text-faint">{t("rooms.members.leftBadge")}</span> : null}
            {member.label ? <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted">{member.label}</span> : null}
          </div>
          <p className="text-[11.5px] leading-[16px] text-muted break-words">
            {statusLabel(member, t)} · {modelLabel(member.model, t)} · {runtimeText}
          </p>
        </div>
        {member.threadId && bots[member.slug] ? (
          <button
            type="button"
            onClick={() => openThread(member)}
            title={t("rooms.members.openThreadTitle", { name: member.name })}
            aria-label={t("rooms.members.openThreadAria", { name: member.name })}
            className="grid size-8 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg"
          >
            <ExternalLink size={14} />
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <Modal onClose={onClose} title={t("rooms.dialog.editTitle", { name: room.name })} className="w-[460px] max-w-full">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 scroll-thin">
        <p className="rounded-xl bg-card px-3 py-2 text-[12.5px] leading-[18px] text-muted">
          {room.settings.mode === "roundtable"
            ? t("rooms.members.modeRoundtable")
            : t("rooms.members.modePanel")}
        </p>
        <section>
          <h2 className="mb-1 px-2 text-[12px] font-medium tracking-wide text-muted uppercase">{t("rooms.members.inRoomCount", { count: current.length })}</h2>
          <div className="space-y-0.5">{current.map(row)}</div>
        </section>
        {former.length > 0 && (
          <section>
            <h2 className="mb-1 px-2 text-[12px] font-medium tracking-wide text-muted uppercase">{t("rooms.members.leftRoomCount", { count: former.length })}</h2>
            <p className="mb-1 px-2 text-[11.5px] text-faint">{t("rooms.members.formerHint")}</p>
            <div className="space-y-0.5 opacity-75">{former.map(row)}</div>
          </section>
        )}
      </div>
      <div className="flex shrink-0 justify-end gap-2 border-t border-line p-3">
        <Pill variant="soft" onClick={onClose}>{t("common.close")}</Pill>
        <Pill onClick={() => { onClose(); openDialog({ kind: "room", id: room.id }); }}>{t("nav.editRoom")}</Pill>
      </div>
    </Modal>
  );
}
