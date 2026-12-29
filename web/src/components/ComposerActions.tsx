import { useEffect, useRef, useState, type ComponentType, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { Camera, Folder, Image as ImageIcon, Plus } from "lucide-react";
import { takeAttachmentFiles } from "../lib/chatBehavior";
import { toast } from "../store";
import { IconButton } from "./ui";
import { useT } from "../i18n";

/** One extra line in the composer's menu: a side chat, a fresh session, starting a room over. */
export type ComposerAction = {
  key: string;
  label: string;
  icon: ComponentType<{ size?: number; "aria-hidden"?: boolean | "true" | "false" }>;
  onSelect: () => void;
};

type PickerKind = "file" | "camera" | "library";

type NativePickerKind = "files" | "camera" | "photos";

type NativePickedPhoto = {
  name?: unknown;
  type?: unknown;
  data?: unknown;
};

type NativePickerSkipReason = "too_large" | "budget" | "load_failed";

type NativePickerDecoded = {
  files: File[];
  skippedByReason: Record<NativePickerSkipReason, number>;
};

type NativePickerHandler = {
  postMessage: (body: { kind?: NativePickerKind; multiple: boolean }) => Promise<unknown>;
};

type WebKitMessageHandlers = {
  threebotAttachmentPicker?: Partial<NativePickerHandler>;
  threebotPhotoPicker?: Partial<NativePickerHandler>;
};

function nativeAttachmentPicker(): NativePickerHandler | null {
  const webkit = (window as Window & { webkit?: { messageHandlers?: WebKitMessageHandlers } }).webkit;
  const handler = webkit?.messageHandlers?.threebotAttachmentPicker;
  return typeof handler?.postMessage === "function" ? (handler as NativePickerHandler) : null;
}

function nativePhotoPicker(): NativePickerHandler | null {
  const full = nativeAttachmentPicker();
  if (full) return full;
  const webkit = (window as Window & { webkit?: { messageHandlers?: WebKitMessageHandlers } }).webkit;
  const handler = webkit?.messageHandlers?.threebotPhotoPicker;
  return typeof handler?.postMessage === "function" ? (handler as NativePickerHandler) : null;
}

function decodeBase64Bytes(base64: string): Uint8Array<ArrayBuffer> {
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (input: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  if (typeof fromBase64 === "function") return fromBase64(base64);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeNativePickedResult(raw: unknown): NativePickerDecoded {
  let entries: unknown[] = [];
  const skippedByReason: Record<NativePickerSkipReason, number> = { too_large: 0, budget: 0, load_failed: 0 };

  if (Array.isArray(raw)) {
    entries = raw;
  } else if (raw && typeof raw === "object") {
    const obj = raw as { files?: unknown; skipped?: unknown; reason?: unknown; skippedByReason?: unknown };
    if (Array.isArray(obj.files)) entries = obj.files;
    const rawCounts = obj.skippedByReason && typeof obj.skippedByReason === "object"
      ? (obj.skippedByReason as Record<string, unknown>)
      : null;
    let counted = false;
    if (rawCounts) {
      for (const key of ["too_large", "budget", "load_failed"] as const) {
        const value = rawCounts[key];
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
          skippedByReason[key] += Math.floor(value);
          counted = true;
        }
      }
    }
    if (!counted && typeof obj.skipped === "number" && Number.isFinite(obj.skipped) && obj.skipped > 0) {
      const fallbackReason: NativePickerSkipReason =
        obj.reason === "too_large" || obj.reason === "budget" || obj.reason === "load_failed"
          ? obj.reason
          : "load_failed";
      skippedByReason[fallbackReason] += Math.floor(obj.skipped);
    }
  }

  const files: File[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] as NativePickedPhoto | null;
    if (!entry || typeof entry.data !== "string" || !entry.data) {
      skippedByReason.load_failed += 1;
      continue;
    }
    try {
      const bytes = decodeBase64Bytes(entry.data);
      const mime = typeof entry.type === "string" && entry.type.trim() ? entry.type.trim() : "image/jpeg";
      const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : `photo-${index + 1}.jpg`;
      files.push(new File([bytes], name, { type: mime }));
    } catch {
      skippedByReason.load_failed += 1;
    }
  }
  return { files, skippedByReason };
}

/**
 * The composer's `+`: attach files (and, on a phone, take a photo or pick one), plus the screen's
 * own actions. The file inputs stay mounted while the menu closes so a picker's result still
 * arrives; the selection owner is remembered per input, because the same component can serve one
 * composer on each screen.
 *
 * A picker row is a `<label>` for its input, not a button that calls `click()`. Leaving the picker
 * to the browser's own activation keeps the request on the tap itself instead of on a scripted
 * click whose user activation has to survive the picker being dismissed with Android's Back
 * gesture. Each mount also gets a fresh `id`, so a new request cannot be matched to an input the
 * browser already answered.
 *
 * The menu is a real menu: it takes focus on its first item, arrows move between them, Escape
 * closes it and gives the `+` back its focus. Items are out of the Tab order, so Tab leaves the
 * menu for the next control, as a menu is expected to.
 */
export function ComposerActions({ mobile, onFiles, actions = [], triggerRef, resetKey }: {
  mobile: boolean;
  onFiles: (files: File[]) => void;
  actions?: ComposerAction[];
  /** The owner's handle on the `+`, to give it focus back after a flow it started. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** Changes when the composer now belongs to another chat or room; the menu must not follow it. */
  resetKey?: string | null;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [inputKeys, setInputKeys] = useState({ file: 0, camera: 0, library: 0 });
  const localTrigger = useRef<HTMLButtonElement>(null);
  const trigger = triggerRef ?? localTrigger;
  const menu = useRef<HTMLDivElement>(null);
  const libraryInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const selectionOwners = useRef(new WeakMap<HTMLInputElement, typeof onFiles>());
  /** The id a row labels: its conversation, kind and mount, so the pair is always new together. */
  const pickerId = (kind: PickerKind) => `${resetKey}-${kind}-${inputKeys[kind]}`;
  const remount = (kind: PickerKind) => setInputKeys((current) => ({ ...current, [kind]: current[kind] + 1 }));
  const pickerInputs = (): Array<[PickerKind, HTMLInputElement | null]> => [
    ["file", fileInput.current],
    ["camera", cameraInput.current],
    ["library", libraryInput.current],
  ];
  const toggleMenu = () => {
    // Android Back can dismiss a picker without change or cancel. Reopening + is the first
    // unambiguous retry. Focus and visibility can return before a valid selection arrives.
    if (!open) {
      for (const [kind, input] of pickerInputs()) {
        if (input && selectionOwners.current.delete(input)) remount(kind);
      }
    }
    setOpen(!open);
  };
  useEffect(() => { setOpen(false); }, [resetKey]);
  useEffect(() => {
    const cleanups = pickerInputs().flatMap(([kind, input]) => {
      if (!input) return [];
      const onCancel = () => {
        selectionOwners.current.delete(input);
        remount(kind);
      };
      input.addEventListener("cancel", onCancel);
      return [() => input.removeEventListener("cancel", onCancel)];
    });
    return () => { for (const cleanup of cleanups) cleanup(); };
  }, [mobile, inputKeys.file, inputKeys.camera, inputKeys.library]);
  const items = () => Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
  /** `close(true)` gives the `+` its focus back; a click handler on an input passes its event. */
  const close = (focusTrigger?: unknown) => {
    setOpen(false);
    if (focusTrigger === true) trigger.current?.focus();
  };
  // A row's tap reaches its input through the label, so the browser asks for the picker itself; the
  // row records the owner, and the menu closes once the input has taken the request.
  const own = (input: HTMLInputElement | null) => {
    if (input) selectionOwners.current.set(input, onFiles);
  };
  const selected = (kind: PickerKind, input: HTMLInputElement) => {
    const files = takeAttachmentFiles(input);
    const receive = selectionOwners.current.get(input) ?? onFiles;
    selectionOwners.current.delete(input);
    remount(kind);
    if (files.length) receive(files);
  };
  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [open]);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") { setOpen(false); return; }
    if (event.key === "Escape") { event.preventDefault(); close(true); return; }
    const list = items();
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLElement);
    // A label row forwards its own click to its input; an action row runs its button as usual.
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); (event.target as HTMLElement).click(); return; }
    const last = list.length - 1;
    const next = event.key === "ArrowDown" ? (at < 0 ? 0 : (at + 1) % list.length)
      : event.key === "ArrowUp" ? (at < 0 ? last : (at - 1 + list.length) % list.length)
        : event.key === "Home" ? 0
          : event.key === "End" ? last
            : -1;
    if (next < 0) return;
    event.preventDefault();
    list[next]?.focus();
  };
  const pick = (action: ComposerAction) => { close(); action.onSelect(); };
  const hasFullNativePicker = mobile && nativeAttachmentPicker() !== null;
  const hasNativePhotoPicker = mobile && nativePhotoPicker() !== null;
  const openNativePicker = (kind: NativePickerKind, multiple: boolean) => {
    const handler = kind === "photos" ? nativePhotoPicker() : nativeAttachmentPicker();
    if (!handler) return;
    // Capture the active conversation's callback before awaiting the native sheet so switching
    // chats mid-pick still delivers files to the conversation that opened the picker.
    const receive = onFiles;
    close();
    void handler.postMessage({ kind, multiple }).then((raw) => {
      const { files, skippedByReason } = decodeNativePickedResult(raw);
      if (files.length) receive(files);
      const parts: string[] = [];
      if (skippedByReason.too_large > 0) parts.push(t("chat.composer.pickerSkippedLarge", { count: skippedByReason.too_large }));
      if (skippedByReason.budget > 0) parts.push(t("chat.composer.pickerSkippedBudget", { count: skippedByReason.budget }));
      if (skippedByReason.load_failed > 0) parts.push(t("chat.composer.pickerSkippedFailed", { count: skippedByReason.load_failed }));
      if (parts.length) toast(parts.join(". "));
    }).catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : typeof err === "string" ? err : "";
      // picker_busy: a picker or sheet is already open or mid-transition; the tap simply does nothing.
      if (detail.includes("picker_busy")) return;
      if (detail.includes("camera_denied")) {
        toast(t("chat.composer.cameraDenied"));
        return;
      }
      if (detail.includes("camera_unavailable")) {
        toast(t("chat.composer.cameraUnavailable"));
        return;
      }
      toast(t("chat.composer.pickerFailed"));
    });
  };
  return (
    <div className="relative shrink-0">
      <IconButton ref={trigger} onClick={toggleMenu} className="size-9 bg-hover" aria-label={t("chat.composer.actionsAria")} aria-haspopup="menu" aria-expanded={open}>
        <Plus size={18} />
      </IconButton>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => close()} />
          <div
            ref={menu}
            role="menu"
            aria-label={t("chat.composer.actionsAria")}
            onKeyDown={onKeyDown}
            className="chat-attachment-menu pop-in absolute bottom-11 left-0 z-50 w-[200px] max-w-[calc(100vw-3rem)] rounded-xl border border-line bg-elevated p-1 shadow-[var(--shadow-pop)]"
          >
            {hasFullNativePicker ? (
              <>
                <button type="button" role="menuitem" tabIndex={-1} onClick={() => openNativePicker("photos", true)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                  <ImageIcon size={14} /> {t("chat.composer.photoLibrary")}
                </button>
                <button type="button" role="menuitem" tabIndex={-1} onClick={() => openNativePicker("camera", false)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                  <Camera size={14} /> {t("chat.composer.takePhotoOrVideo")}
                </button>
                <button type="button" role="menuitem" tabIndex={-1} onClick={() => openNativePicker("files", true)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                  <Folder size={14} /> {t("chat.composer.chooseFiles")}
                </button>
              </>
            ) : (
              <>
                <label role="menuitem" tabIndex={-1} htmlFor={pickerId("file")} onClick={() => own(fileInput.current)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                  <Folder size={14} /> {mobile ? t("chat.composer.chooseFile") : t("chat.composer.attachFiles")}
                </label>
                {mobile && <>
                  <label role="menuitem" tabIndex={-1} htmlFor={pickerId("camera")} onClick={() => own(cameraInput.current)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                    <Camera size={14} /> {t("chat.composer.takePhoto")}
                  </label>
                  {hasNativePhotoPicker ? (
                    <button type="button" role="menuitem" tabIndex={-1} onClick={() => openNativePicker("photos", true)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                      <ImageIcon size={14} /> {t("chat.composer.photoLibrary")}
                    </button>
                  ) : (
                    <label role="menuitem" tabIndex={-1} htmlFor={pickerId("library")} onClick={() => own(libraryInput.current)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                      <ImageIcon size={14} /> {t("chat.composer.photoOrVideo")}
                    </label>
                  )}
                </>}
              </>
            )}
            {actions.map((action) => (
              <button key={action.key} role="menuitem" tabIndex={-1} onClick={() => pick(action)} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] hover:bg-hover">
                <action.icon size={14} aria-hidden="true" /> {action.label}
              </button>
            ))}
          </div>
        </>
      )}
      {/* Keep the inputs mounted while the menu closes so picker results still arrive; use sr-only
          instead of hidden (display: none) and remount after change/cancel for Android WebAPKs.
          The menu closes from the input's own click, once the browser has taken the request. */}
      {mobile && <>
        <input id={pickerId("library")} key={`library-${inputKeys.library}`} ref={libraryInput} aria-label={t("chat.composer.photoLibraryAria")} type="file" accept="image/*,video/*" multiple tabIndex={-1} className="sr-only" onClick={close} onChange={(e) => selected("library", e.currentTarget)} />
        <input id={pickerId("camera")} key={`camera-${inputKeys.camera}`} ref={cameraInput} aria-label={t("chat.composer.takePhotoAria")} type="file" accept="image/*" capture="environment" tabIndex={-1} className="sr-only" onClick={close} onChange={(e) => selected("camera", e.currentTarget)} />
      </>}
      <input id={pickerId("file")} key={`file-${inputKeys.file}`} ref={fileInput} aria-label={t("chat.composer.filesInputAria")} type="file" multiple tabIndex={-1} className="sr-only" onClick={close} onChange={(e) => selected("file", e.currentTarget)} />
    </div>
  );
}
