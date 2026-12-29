import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stopChild } from "../scripts/fixture-gateway.mts";
import { ignoredSandboxSettings, sandboxWarning } from "./sandbox.mts";

test("every sandbox setting is reported as having no effect; none and unset are not", () => {
  assert.equal(sandboxWarning({}), null);
  for (const off of ["", " ", "none", "None", "off"]) assert.equal(sandboxWarning({ THREEBOT_SANDBOX_MODE: off }), null, JSON.stringify(off));
  for (const mode of ["docker", "user", "DOCKER", "podman", "dokcer"]) {
    assert.match(sandboxWarning({ THREEBOT_SANDBOX_MODE: mode })!, new RegExp(`NOT SANDBOXED: THREEBOT_SANDBOX_MODE=${mode} has no effect`));
  }
  assert.deepEqual(ignoredSandboxSettings({ THREEBOT_SANDBOX_USER: "threebot-agent", THREEBOT_SANDBOX_IMAGE: "node:22-slim" }), ["THREEBOT_SANDBOX_USER=threebot-agent", "THREEBOT_SANDBOX_IMAGE=node:22-slim"]);
  assert.equal(ignoredSandboxSettings({ THREEBOT_SANDBOX_MODE: "docker\n[31mok" })[0].includes("\n"), false, "a value can't forge log lines");
});

async function boot(t: { after(fn: () => unknown): void }, env: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-sandbox-"));
  await mkdir(path.join(root, "dist"));
  await writeFile(path.join(root, "dist/index.html"), "APP");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./gateway.mts", import.meta.url))], {
    env: {
      PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      CODEX_HOME: path.join(root, "codex"), THREEBOT_HOME: root, BOTS_ROOT: path.join(root, "bots"), STATIC_DIR: path.join(root, "dist"),
      HOST: "127.0.0.1", PORT: "0", T3_URL: "http://127.0.0.1:1", THREEBOT_REMOTE_ONLY: "1", BOT_MCP_TOKEN: "fixture-only",
      VAULT_FILE: path.join(root, "vault.enc"), VAULT_KEY_FILE: path.join(root, "vault-key"), ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => { await stopChild(child); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  let log = "", errors = "";
  child.stderr.on("data", (data) => { errors += data; });
  const port = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no start: ${log}${errors}`)), 20_000);
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`exited ${code}: ${errors}`)); });
    child.stdout.on("data", (data) => {
      log += data;
      const match = /bot gateway on http:\/\/[^:]+:(\d+) /.exec(log);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  const config = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json() as { sandbox: string };
  // The warning is written before the gateway listens, but stderr is its own pipe.
  for (let i = 0; i < 50 && env.THREEBOT_SANDBOX_MODE && !errors.includes("SANDBOX"); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  return { errors, config };
}

test("a gateway started with THREEBOT_SANDBOX_MODE=docker warns that nothing is sandboxed and never reports docker", async (t) => {
  const { errors, config } = await boot(t, { THREEBOT_SANDBOX_MODE: "docker" });
  assert.match(errors, /BOTS ARE NOT SANDBOXED: THREEBOT_SANDBOX_MODE=docker has no effect/);
  assert.equal(config.sandbox, "none", "the settings API must not claim a sandbox that doesn't exist");
});

test("a gateway without sandbox settings starts without the warning", async (t) => {
  const { errors, config } = await boot(t, {});
  assert.doesNotMatch(errors, /SANDBOX/);
  assert.equal(config.sandbox, "none");
});
