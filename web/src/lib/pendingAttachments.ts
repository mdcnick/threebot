import { useEffect, useMemo, useRef, useState } from "react";
import { uploadAttachment, type Attachment } from "../store";
import { uuid } from "./t3";
import { createUploadQueue, type UploadQueue, type UploadQueueStatus } from "./uploadQueue";

export type PendingAttachment = {
  state: "ready" | Exclude<UploadQueueStatus, "completed" | "canceled">;
  attachment: Attachment;
  progress?: number;
};

/** Some clipboards (Windows among them) hand over a picture with no type; its name still says what it is. T3 takes these four. */
export function typedFile(file: File): File {
  const extension = file.type ? undefined : /\.(png|jpe?g|gif|webp)$/i.exec(file.name)?.[1].toLowerCase();
  return extension ? new File([file], file.name, { type: `image/${extension === "jpg" ? "jpeg" : extension}`, lastModified: file.lastModified }) : file;
}

export function release(attachment: Attachment) {
  if (attachment.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(attachment.previewUrl);
}

function placeholder(file: File): Attachment {
  const image = file.type.startsWith("image/");
  return {
    id: uuid(), type: image ? "image" : "file", name: file.name,
    mimeType: file.type || "application/octet-stream", sizeBytes: file.size,
    previewUrl: image ? URL.createObjectURL(file) : undefined,
  };
}

/**
 * The draft owns the ordered slots. The queue holds only unfinished transfers, including
 * failed files available for retry. Nothing here looks at the currently selected chat.
 */
export function attachmentTransfers(
  current: () => PendingAttachment[],
  change: (items: PendingAttachment[], reason: "edit" | "complete" | "progress") => void,
  environmentId?: string,
) {
  let queue: UploadQueue<Attachment> | undefined;
  // Keep the original until its annotated replacement succeeds. Removing a failed
  // replacement restores the original, so the user can always get it back.
  const originals = new Map<string, Attachment>();

  function sync() {
    if (!queue) return;
    const transfers = queue.getSnapshot().items;
    if (!transfers.length) {
      queue.dispose();
      queue = undefined;
      return;
    }
    const byId = new Map(transfers.map(item => [item.id, item]));
    let completed = false;
    let changed = false;
    const next = current().map((slot): PendingAttachment => {
      const transfer = byId.get(slot.attachment.id);
      if (!transfer || transfer.status === "canceled") return slot;
      if (transfer.status === "completed") {
        completed = true;
        const original = originals.get(transfer.id);
        if (original) release(original);
        originals.delete(transfer.id);
        release(slot.attachment);
        const result = transfer.result!;
        const attachment = result.type === "image" ? { ...result, previewUrl: URL.createObjectURL(transfer.file) } : result;
        return { state: "ready", attachment };
      }
      if (slot.state === transfer.status && slot.progress === transfer.progress) return slot;
      changed = true;
      return { ...slot, state: transfer.status, progress: transfer.progress };
    });
    if (completed || changed) change(next, completed ? "complete" : "progress");
    if (completed) queue.clearCompleted();
  }

  function start(files: File[], slots: PendingAttachment[]) {
    if (!queue) {
      queue = createUploadQueue({ upload: (file, task) => uploadAttachment(file, environmentId, task) });
      queue.subscribe(sync);
    }
    let index = 0;
    queue.enqueue(files, () => slots[index++].attachment.id);
  }

  function addFiles(files: FileList | File[]) {
    const selected = Array.from(files, typedFile);
    if (!selected.length) return;
    const slots = selected.map(file => ({ state: "queued" as const, attachment: placeholder(file) }));
    change([...current(), ...slots], "edit");
    start(selected, slots);
  }

  function replace(id: string, rawFile: File) {
    const previous = current().find(item => item.attachment.id === id);
    if (previous?.state !== "ready") return;
    const file = typedFile(rawFile);
    const slot = { state: "queued" as const, attachment: placeholder(file) };
    originals.set(slot.attachment.id, previous.attachment);
    change(current().map(item => item === previous ? slot : item), "edit");
    start([file], [slot]);
  }

  function remove(id: string) {
    const item = current().find(candidate => candidate.attachment.id === id);
    if (!item) return;
    const original = originals.get(id);
    originals.delete(id);
    const restored: PendingAttachment[] = original ? [{ state: "ready", attachment: original }] : [];
    change(current().flatMap(candidate => candidate === item ? restored : [candidate]), "edit");
    queue?.remove(id);
    release(item.attachment);
  }

  function dispose() {
    queue?.dispose();
    queue = undefined;
    originals.forEach(release);
    originals.clear();
    current().forEach(item => release(item.attachment));
  }

  return { addFiles, remove, replace, retry: (id: string) => queue?.retry(id), dispose };
}

/** A room's pending transfers live as long as its composer. Completed metadata survives a remount. */
export function usePendingAttachments(initial: Attachment[] = []) {
  const [items, setItems] = useState<PendingAttachment[]>(() => initial.map(attachment => ({ state: "ready", attachment })));
  const current = useRef(items);
  const mounted = useRef(true);
  // Keep the durable selection stable across progress ticks so the room does
  // not serialize its entire draft for every percentage point.
  const [selection, setSelection] = useState(items);
  const [transfers] = useState(() => attachmentTransfers(() => current.current, (next, reason) => {
    if (!mounted.current) return;
    current.current = next;
    setItems(next);
    if (reason !== "progress") setSelection(next);
  }));
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      transfers.dispose();
    };
  }, [transfers]);
  const guarded = useMemo(() => ({
    ...transfers,
    addFiles: (files: FileList | File[]) => {
      if (!mounted.current) return;
      transfers.addFiles(files);
    },
    replace: (id: string, rawFile: File) => {
      if (!mounted.current) return;
      transfers.replace(id, rawFile);
    },
    remove: (id: string) => {
      if (!mounted.current) return;
      transfers.remove(id);
    },
  }), [transfers]);
  const ready = useMemo(() => selection.flatMap(item => item.state === "ready" ? [item.attachment] : []), [selection]);
  return { items, selection, ready, busy: items.length !== ready.length, ...guarded };
}
