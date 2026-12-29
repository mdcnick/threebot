import { TriangleAlert } from "lucide-react";
import type { InstructionPart } from "../lib/instructions";

export const formatKB = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
const roundKB = (bytes: number) => formatKB(bytes).replace(".0 KB", " KB");

const partName = (part: InstructionPart, botName: string) => ({
  instructions: "your standing instructions",
  rules: "Threebot’s safety rules",
  guide: "Threebot’s guide to its tools",
  memory: `${botName}’s memory`,
  project: "the project’s own instructions",
})[part];

const list = (items: string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/**
 * The Instructions and Memory tabs' size note. A Bot's instructions file holds its standing
 * instructions, Threebot's rules and a copy of its memory, and some AI providers read only the start
 * of a long one. The gateway says which parts of the file are past that point (`clipped`); the note
 * names them, and turns into an alert when the rules or the owner's instructions are among them.
 */
export function InstructionsSizeWarning({ botName, file, bytes, warnAt, cutAt = 24 * 1024, clipped, fix }: {
  botName: string;
  /** The file new sessions read, like AGENTS.md. */
  file: string;
  bytes: number;
  warnAt: number;
  /** The shortest provider cut, in bytes. */
  cutAt?: number;
  /** The parts of the file past `cutAt`; an older gateway doesn't send them. */
  clipped?: InstructionPart[];
  /** What to trim, in this tab's words. */
  fix: string;
}) {
  const cut = clipped ?? [];
  if (!(bytes > warnAt) && !cut.length) return null;
  const serious = cut.includes("rules") || cut.includes("instructions");
  const what = !clipped
    ? `Your instructions and the safety rules come first, so what gets cut is the end, where ${botName}’s memory is.`
    : cut.length
      ? `Past the first ${roundKB(cutAt)}, so missed by those providers: ${list(cut.map((part) => partName(part, botName)))}.`
      : `Nothing is past ${roundKB(cutAt)} yet; the end of the file, ${botName}’s memory, is what would go first.`;
  return <p role={serious ? "alert" : "status"} className={`instructions-size-warning mb-3 rounded-xl border border-line p-3 text-[13px] leading-relaxed ${serious ? "text-danger" : "text-attention"}`}>
    <TriangleAlert size={12} className="mr-1 inline-block align-[-2px]" aria-hidden="true" />
    {botName}’s instructions file ({file}) is {formatKB(bytes)}. Some AI providers read only the start of a long one: Antigravity stops at {roundKB(cutAt)} and Codex at 32 KB. {what} {fix}
  </p>;
}
