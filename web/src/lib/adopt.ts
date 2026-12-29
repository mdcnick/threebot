import type { ThreadShell } from "./types";

/**
 * The threads a Bot made from a project could take as its main conversation: the project's top-level,
 * unarchived threads in the project's own folder (or a child folder inside it, such as a Scratch project's
 * per-thread folders, excluding `.bot` and `.git`), newest first. Threads in a separate worktree outside
 * the project folder are excluded.
 */
export function mainThreadChoices(threads: ThreadShell[], projectId: string, workspaceRoot?: string) {
  const norm = (p: string) => {
    const slashed = p.replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[A-Za-z]:\//.test(slashed) ? slashed.toLowerCase() : slashed;
  };
  const inProject = (worktreePath: string) => {
    if (workspaceRoot === undefined) return false;
    const wt = norm(worktreePath);
    const root = norm(workspaceRoot);
    if (wt === root) return true;
    if (!wt.startsWith(`${root}/`)) return false;
    const segments = wt.slice(root.length + 1).split("/").filter(Boolean);
    if (segments.length === 0 || segments.includes("..")) return false;
    if (segments[0] === ".bot" || segments[0] === ".git") return false;
    return true;
  };
  return threads
    .filter((thread) => thread.projectId === projectId && !thread.archivedAt && (!thread.worktreePath || inProject(thread.worktreePath)) && !thread.lineage?.parentThreadId && !thread.lineage?.sideChat)
    .sort((a, b) => (b.latestUserMessageAt ?? b.updatedAt ?? "").localeCompare(a.latestUserMessageAt ?? a.updatedAt ?? ""));
}
