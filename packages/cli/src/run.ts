// Process entry: wires the real keychain and the real stdout/stderr into `main`.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { closeRelayConnections, KeychainCredentialStore } from '@quorum/adapter-mcp';
import { defaultDataDir, localServerPaused, resumeLocalServer } from '@quorum/local';
import { type CliEnv, ensureSetUp, main } from './cli.js';
import { ensureLocalServer } from './local-server.js';

/**
 * The keychain service for this data folder (INV-25). The usual folder keeps plain `quorum`;
 * another one (QUORUM_HOME: a trial install, a test) gets its own, so signing in there never
 * replaces the usual sign-in.
 */
export const keychainService = (
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string => {
  if (!env.QUORUM_HOME) return 'quorum';
  const norm = (p: string) => (platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const home = norm(env.QUORUM_HOME);
  if (home === norm(defaultDataDir({ ...env, QUORUM_HOME: undefined }, platform))) return 'quorum';
  return `quorum:${createHash('sha256').update(home).digest('hex').slice(0, 12)}`;
};

/** Commands that run inside Claude Code or Codex (or set Quorum up): they never set up first. */
const NO_SETUP = new Set(['hook', 'mcp', 'setup', 'uninstall', 'relay', 'serve', 'doctor']);

export const runFromProcess = async (argv: string[]): Promise<number> => {
  const env = processEnv(argv[0]);
  if (argv[0] === 'serve') await resumeLocalServer(defaultDataDir());
  // Install scripts turned off (or Quorum installed again elsewhere): set up on first use (D-20).
  if (!NO_SETUP.has(argv[0] ?? '')) await ensureSetUp(env);
  return main(argv, env);
};

const processEnv = (command: string | undefined): CliEnv => ({
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  // A write's callback runs after every earlier write on that stream has been handed over.
  flush: () =>
    Promise.all(
      [process.stdout, process.stderr].map(
        (stream) =>
          new Promise<void>((resolve) => {
            stream.write('', () => {
              resolve();
            });
          }),
      ),
    ).then(() => undefined),
  store: new KeychainCredentialStore(keychainService()),
  path: process.env.PATH ?? '',
  ...(process.env.QUORUM_RELAY ? { relay: process.env.QUORUM_RELAY } : {}),
  vendorConfigEnv: {
    ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}),
    ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}),
  },
  // A question only a person at a terminal can answer (INV-30). Without a terminal (an agent's
  // shell, a pipe, CI) the answer is no.
  confirm: async (question) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return /^y(es)?$/i.test((await terminal.question(`${question} [y/N] `)).trim());
    } finally {
      terminal.close();
    }
  },
  stdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  },
  // Commands start the local server when it is not running (ARCHITECTURE §8.2).
  startServer: async (dataDir) => {
    if (command === 'mcp') {
      if (await localServerPaused(dataDir)) return;
    } else {
      await resumeLocalServer(dataDir);
    }
    await ensureLocalServer(dataDir, {
      // Loaded only when a server must be started, so commands stay light otherwise.
      start: async () => {
        // Managed Windows hook runners can wait for a detached descendant even after this
        // short-lived CLI exits. The long-lived MCP process owns server startup/recovery.
        if (command === 'hook' || (await localServerPaused(dataDir))) return;
        (await import('@quorum/server')).spawnLocalServer(dataDir);
      },
    });
  },
});

/** `quorum mcp` keeps serving over stdio after `main` returns; it ends when its vendor does. */
const KEEPS_RUNNING = new Set(['mcp']);

/** Only if something unexpected still holds the process this long after a command finished. */
const LAST_RESORT_EXIT_MS = 5_000;

/**
 * The `quorum` command. When a command is done, its relay connections are dropped at once (they
 * would otherwise wait for the relay to acknowledge the close), so the process ends by itself and
 * vendors waiting on a hook (Codex gives up after 30 s) are not kept waiting. It is not ended with
 * `process.exit` right away: on Windows that can crash Node while a pipe is still closing (seen
 * live: "Assertion failed … UV_HANDLE_CLOSING", exit code 3221226505), which vendors report as a
 * failed hook. A last-resort exit only fires if something still holds the process seconds later.
 */
export const runAndExit = async (argv: string[]): Promise<void> => {
  const code = await runFromProcess(argv);
  process.exitCode = code;
  if (KEEPS_RUNNING.has(argv[0] ?? '')) return;
  closeRelayConnections();
  setTimeout(() => process.exit(code), LAST_RESORT_EXIT_MS).unref();
};
