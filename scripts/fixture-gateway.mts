import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function stopChild(child: ChildProcess | undefined) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
  try { await exited; } finally { clearTimeout(timer); }
}

/** A disposable gateway with two OS-assigned ports. Own cleanup even if a suite's before hook fails. */
export async function startTestGateway(
  prepare: (root: string) => Promise<void>,
  env: Record<string, string>,
  timeoutMs = 20_000,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'threebot-test-gateway-'));
  let child: ChildProcess | undefined;
  const stop = async () => {
    try { await stopChild(child); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  };
  try {
    await mkdir(path.join(root, 'bots'));
    await prepare(root);
    const processHandle = spawn(process.execPath, [fileURLToPath(new URL('../server/gateway.mts', import.meta.url))], {
      env: {
        // os.homedir() reads USERPROFILE on Windows: without it the gateway would work in the developer's own home.
        PATH: process.env.PATH, HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'), HOST: '127.0.0.1', PORT: '0',
        BOTS_ROOT: path.join(root, 'bots'), STATIC_DIR: path.join(root, 'dist'), T3_URL: 'http://127.0.0.1:1', T3_TOKEN: 'fixture-only',
        BOT_MCP_TOKEN: 'fixture-only', BOT_PASSWORD: '', VAULT_FILE: path.join(root, 'vault.enc'), VAULT_KEY_FILE: path.join(root, 'vault-key'),
        CF_ACCESS_TEAM_DOMAIN: 'fixture.invalid', CF_ACCESS_AUD: 'fixture', CF_ACCESS_EMAILS: 'me@example.com',
        TAILNET_PORT: '0', TAILNET_USERS: 'me@example.com', ...env,
      }, stdio: ['ignore', 'pipe', 'ignore'],
    });
    child = processHandle;
    let timer: NodeJS.Timeout | undefined;
    const ports = await new Promise<{ port: number; tailnet: number }>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('fixture gateway did not start')), timeoutMs);
      processHandle.once('error', reject);
      processHandle.once('exit', (code) => reject(new Error('gateway exited ' + code)));
      let seen = '';
      processHandle.stdout.on('data', function readPorts(data) {
        seen += data;
        const main = /bot gateway on http:\/\/[^:]+:(\d+) /.exec(seen);
        const tail = /tailnet listener on [^:]+:(\d+)\r?\n/.exec(seen);
        if (!main || !tail) return;
        processHandle.stdout.off('data', readPorts);
        resolve({ port: Number(main[1]), tailnet: Number(tail[1]) });
      });
    }).finally(() => clearTimeout(timer));
    return { ...ports, root, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
