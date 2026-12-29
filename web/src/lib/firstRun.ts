// The first-run wizard's rules, kept apart from its screens so they're easy to test. At most three
// steps, then the celebration; a run shows only the ones still needed:
//   1. Install / connect T3 Code (only while T3 doesn't answer; one click installs and starts it)
//   2. Connect an AI account (only while none is ready; Claude and Codex first, the rest under "Other accounts")
//   3. Create your first Bot, with how much it may do on its own ("Not now" skips it)
//   Then: celebrate, with three starter prompts that open the chat.
// So someone already running T3 Code with an AI account sees one step: their first Bot.
import { colorHex } from "../../../shared/avatar-color.mts";
import { BOT_TEMPLATES, type BotTemplate } from "./botTemplates.ts";

export type WizardStep = "connect-t3" | "account" | "bot" | "celebrate";
export const WIZARD_STEPS: readonly WizardStep[] = ["connect-t3", "account", "bot", "celebrate"];
/** What this run can skip: T3 Code already answers; an AI account is already ready. */
export type StepSkips = boolean | { t3Ready: boolean; accountReady?: boolean };
const skipsOf = (skips: StepSkips) => typeof skips === "boolean" ? { t3Ready: skips, accountReady: false } : { accountReady: false, ...skips };

/** The steps this run shows: step 1 only while T3 Code is unreachable, step 2 only while no AI account is ready. */
export function visibleSteps(skips: StepSkips): WizardStep[] {
  const { t3Ready, accountReady } = skipsOf(skips);
  return WIZARD_STEPS.filter((step) => (step !== "connect-t3" || !t3Ready) && (step !== "account" || !accountReady));
}
export const firstStep = (skips: StepSkips): WizardStep => visibleSteps(skips)[0];
export function nextStep(current: WizardStep, skips: StepSkips): WizardStep {
  const steps = visibleSteps(skips);
  const index = steps.indexOf(current);
  // A step this run no longer shows moves on to the first one after it that it does.
  if (index < 0) return steps.find((step) => WIZARD_STEPS.indexOf(step) > WIZARD_STEPS.indexOf(current)) ?? steps[steps.length - 1];
  return steps[Math.min(steps.length - 1, index + 1)];
}
export function previousStep(current: WizardStep, skips: StepSkips): WizardStep | null {
  const steps = visibleSteps(skips);
  const index = steps.indexOf(current);
  // Once the Bot exists there's no going back to make it again.
  return index > 0 && current !== "celebrate" ? steps[index - 1] : null;
}
/** "Step 1 of 3": numbered among the steps this run shows; the celebration isn't a step. */
export function stepPosition(current: WizardStep, skips: StepSkips): { index: number; total: number } | null {
  if (current === "celebrate") return null;
  const steps = visibleSteps(skips).filter((step) => step !== "celebrate");
  return { index: steps.indexOf(current) + 1, total: steps.length };
}

export const FIRST_RUN_DONE_KEY = "threebot:first-run-done";
export function firstRunDone(): boolean {
  try { return localStorage.getItem(FIRST_RUN_DONE_KEY) === "1"; } catch { return false; }
}
export function rememberFirstRunDone() {
  try { localStorage.setItem(FIRST_RUN_DONE_KEY, "1"); } catch { /* private mode: it may show again */ }
}

// ---------- step 1 ----------

/** Where T3 Code is downloaded (the README's link). Threebot needs it on the same machine. */
export const T3_INSTALL_URL = "https://t3.codes";

export type T3SetupProgress = "checking" | "installing" | "starting" | "token" | "ready";
/** What the one-click setup (POST /api/setup/t3) says it's doing, in order. */
export const T3_SETUP_STEPS: ReadonlyArray<{ id: T3SetupProgress; label: string }> = [
  { id: "checking", label: "Looking for T3 Code" },
  { id: "installing", label: "Installing T3 Code" },
  { id: "starting", label: "Starting T3 Code" },
  { id: "token", label: "Connecting Threebot" },
  { id: "ready", label: "Ready" },
];
/** The one-click button's words: install, start or just connect, depending on what's there. */
export function t3SetupAction(status: { t3Installed: boolean; t3Reachable: boolean }): string {
  if (status.t3Reachable) return "Connect T3 Code";
  return status.t3Installed ? "Start & connect T3 Code" : "Install & connect T3 Code";
}

// ---------- step 2 ----------

export type AccountProvider = { id: string; name: string; blurb: string };
export const FEATURED_ACCOUNTS: readonly AccountProvider[] = [
  { id: "claudeAgent", name: "Claude", blurb: "Use your Claude Pro or Max plan, or an Anthropic API key." },
  { id: "codex", name: "Codex", blurb: "Use your ChatGPT plan, or an OpenAI API key." },
];
export const OTHER_ACCOUNTS: readonly AccountProvider[] = [
  { id: "cursor", name: "Cursor", blurb: "Cursor's agent with your Cursor plan." },
  { id: "opencode", name: "OpenCode", blurb: "Any model OpenCode supports." },
  { id: "antigravity", name: "Antigravity", blurb: "Google's Gemini models." },
  { id: "grok", name: "Grok Build", blurb: "xAI's Grok models." },
  { id: "kiro", name: "Kiro", blurb: "Amazon's Kiro agent." },
  { id: "pi", name: "Pi", blurb: "The Pi coding agent." },
];

// ---------- step 3: the Bot, and how much it does on its own ----------

export type AutonomyLevel = "ask" | "routine" | "full";
export const AUTONOMY_LEVELS: ReadonlyArray<{ id: AutonomyLevel; title: string; short: string; detail: string }> = [
  { id: "ask", title: "Ask before acting", short: "Ask first", detail: "Your Bot suggests and waits. Nothing changes until you say yes." },
  { id: "routine", title: "Act on routine work, ask on money/identity", short: "Routine", detail: "It handles everyday tasks itself, and checks with you before spending money, signing in or speaking as you." },
  { id: "full", title: "Full autonomy", short: "Full auto", detail: "It acts on its own and tells you what it did. Best for Bots you trust with the whole job." },
];
export const DEFAULT_AUTONOMY: AutonomyLevel = "routine";

/** The rule the Bot's instructions carry for its autonomy level. */
export function autonomyInstructions(level: AutonomyLevel): string {
  if (level === "ask") return "## Permissions\n\nAsk before taking any action that changes something. Propose what you'd do and wait for a yes.";
  if (level === "full") return "## Permissions\n\nAct on your own judgment and report what you did. Still never share secrets.";
  return "## Permissions\n\nDo routine work without asking. Ask first before anything that spends money, signs in, shares personal data or speaks for the user.";
}

// ---------- starter templates ----------

export type StarterTemplate = { id: string; name: string; label: string; shape: string; color: string; instructions: string; prompts: [string, string, string] };

const PROMPTS: Record<string, [string, string, string]> = {
  reviewer: ["Review my latest changes and point out anything risky.", "What tests are missing in this project?", "Explain the riskiest part of this codebase."],
  triage: ["Summarize what needs my attention today.", "Sort my open issues by urgency.", "Draft a short status update for my team."],
  researcher: ["Research the best way to add search to my app.", "Compare two libraries I'm choosing between.", "Find and summarize the docs for a tool I use."],
  ops: ["Check if my services are healthy.", "What errors showed up in the last day?", "Set up a daily health check routine."],
  coordinator: ["What's in flight across my projects?", "Make a plan for this week's work.", "List what's blocked and who it's waiting on."],
  blank: ["What can you help me with?", "Help me plan my day.", "Teach me something useful about my project."],
};

export const STARTER_TEMPLATES: readonly StarterTemplate[] = [
  { id: "blank", name: "Threebot", label: "A helpful generalist", shape: "t3", color: "violet", instructions: "Help with whatever the user asks. Be clear and brief.", prompts: PROMPTS.blank },
  ...BOT_TEMPLATES.map((template: BotTemplate): StarterTemplate => ({
    id: template.id, name: template.name, label: template.label, shape: template.shape, color: template.color,
    instructions: [template.does, template.doesNot, template.style].filter(Boolean).join("\n\n"),
    prompts: PROMPTS[template.id] ?? PROMPTS.blank,
  })),
];
export const templateById = (id: string): StarterTemplate => STARTER_TEMPLATES.find((template) => template.id === id) ?? STARTER_TEMPLATES[0];

/** The page's background, tinted toward the Bot's color just enough to feel like its room. */
export function accentTint(color: string, strength = 0.12): string {
  const percent = Math.round(Math.min(0.4, Math.max(0, strength)) * 100);
  return `color-mix(in srgb, ${colorHex(color)} ${percent}%, var(--bg-app))`;
}
