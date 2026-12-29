// THREEBOT_SANDBOX_* was documented as OS-user or Docker isolation for Bots, but nothing ever ran a Bot
// through it: T3 Code starts the agents, not the gateway. Say so wherever someone would look, instead of
// letting the setting pass for protection.
const VARIABLES = ["THREEBOT_SANDBOX_MODE", "THREEBOT_SANDBOX_USER", "THREEBOT_SANDBOX_IMAGE", "THREEBOT_SANDBOX_NETWORK"] as const;

export const SANDBOX_DOC = "https://threebot.dev/docs/sandbox/";

/** The THREEBOT_SANDBOX_* settings that ask for isolation Threebot does not provide; empty when none do. */
export function ignoredSandboxSettings(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  return VARIABLES.filter((name) => {
    const value = env[name]?.trim();
    return !!value && !(name === "THREEBOT_SANDBOX_MODE" && /^(?:none|off|false|0)$/i.test(value));
  }).map((name) => `${name}=${env[name]!.trim().replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80)}`);
}

/** What to tell someone who set one, or null. */
export function sandboxWarning(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const ignored = ignoredSandboxSettings(env);
  if (!ignored.length) return null;
  return `BOTS ARE NOT SANDBOXED: ${ignored.join(", ")} has no effect. Threebot has no Docker or separate-user sandbox, `
    + "so Bots run as the user that runs T3 Code and can read whatever that user can, including the Vault key. "
    + `Remove the setting and see ${SANDBOX_DOC} for what does isolate Bots.`;
}
