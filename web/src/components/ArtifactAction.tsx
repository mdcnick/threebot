import { createContext, useContext, type ContextType } from "react";
import clsx from "clsx";
import { PanelRightOpen } from "lucide-react";
import { useT } from "../i18n";
import type { ResourceViewerProps, WorkspaceFileContext } from "./WorkspaceResource";

/** An inline page's bytes, already read by its card. */
export type PageVersion = { id: string; html: string; url: string };
export type Artifact = Pick<ResourceViewerProps, "resource" | "title" | "fileKind" | "scopeThreadId" | "loadSnapshot" | "renderText"> & {
  page?: PageVersion;
  /** The scope the file was opened in: its links and pictures keep resolving there. */
  workspace?: ContextType<typeof WorkspaceFileContext>;
};

/** The panel beside the chat. `open` is null while there is no room for it. */
export const ArtifactContext = createContext<{ open: ((artifact: Artifact) => void) | null; update: (page: PageVersion) => void } | null>(null);

export function ArtifactAction({ artifact, onOpen, className, size = 16 }: { artifact: Artifact; onOpen?: () => void; className?: string; size?: number }) {
  const t = useT();
  const open = useContext(ArtifactContext)?.open;
  if (!open) return null;
  return <button type="button" className={clsx(className ?? "preview-button")} title={t("chat.preview.openBeside")} aria-label={t("chat.preview.openBeside")}
    onClick={() => { open(artifact); onOpen?.(); }}><PanelRightOpen size={size} aria-hidden="true" /></button>;
}
