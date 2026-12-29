#!/bin/bash
# Smoke-test an extracted .app, including startup without system Node. Use a disposable home.
set -euo pipefail
app="${1:?Pass the path to Threebot.app}"
contents=$(cd "$app/Contents" && pwd)
node="$contents/Helpers/node"
server="$contents/Resources/Gateway/server"
test -x "$node"
codesign --verify --deep --strict --all-architectures "$app"
for executable in "$node" "$contents/MacOS/ThreebotMac"; do
  archs=$(lipo -archs "$executable")
  [[ "$archs" == *arm64* && "$archs" == *x86_64* ]]
done
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$server"
env -i HOME="$work" PATH=/usr/bin:/bin THREEBOT_HOME="$work" THREEBOT_MAC_HOST=1 \
  T3_URL=http://127.0.0.1:1 T3_TOKEN=fixture-only PORT=0 "$node" --input-type=module <<'JS'
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
assert.ok(sharp.versions.sharp);
execFileSync(process.execPath, ["cli.mjs", "up", "--no-open", "--no-service", "--no-install-t3"]);
const child = spawn(process.execPath, ["cli.mjs", "serve"], { stdio: ["pipe", "pipe", "inherit"] });
const exit = once(child, "exit");
let output = "";
child.stdout.on("data", data => output += data);
const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
try {
  while (child.exitCode === null && !child.signalCode && !output.includes("bot gateway on ")) await delay(50);
  const base = output.match(/bot gateway on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  assert.ok(base, output);
  const health = await (await fetch(base + "/api/health")).json();
  assert.equal(health.ok, true);
  assert.equal(health.version, JSON.parse(await readFile("package.json")).version);
  assert.match(await (await fetch(base)).text(), /<html/);
  assert.equal(typeof (await (await fetch(base + "/api/session")).json()).authenticated, "boolean");
  child.stdin.write("wifi-on\n");
  let reply;
  for (let i = 0; i < 50 && !reply; i++) {
    await delay(100);
    reply = await readFile(process.env.HOME + "/wifi-" + child.pid + ".json", "utf8").catch(() => null);
  }
  assert.match(JSON.parse(reply).error, /password/);
  child.stdin.end();
  assert.equal((await exit)[0], 0);
  console.log("Bundled gateway, UI, session, password requirement and shutdown passed.");
} finally {
  clearTimeout(timer);
  if (child.exitCode === null && !child.signalCode) child.kill();
}
JS
