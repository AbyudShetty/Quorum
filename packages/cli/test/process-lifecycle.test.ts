// Regress the real process entry: calling main() in-process misses inherited process lifetimes.
// All state uses disposable profiles. No real session IDs, user credentials or peers are touched.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryCredentialStore, QuorumClient } from '@quorum/adapter-mcp';
import {
  isProcessAlive,
  localServerPaused,
  pauseLocalServer,
  readDiscovery,
  resumeLocalServer,
} from '@quorum/local';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const bin = fileURLToPath(new URL('../bin/quorum.js', import.meta.url));
const envFor = (root: string): NodeJS.ProcessEnv => ({
  ...process.env,
  QUORUM_HOME: join(root, 'data'),
  CODEX_HOME: join(root, 'codex'),
  CLAUDE_CONFIG_DIR: join(root, 'claude'),
  // This test needs no relay, registrations or external network.
  QUORUM_RELAY: 'ws://127.0.0.1:1',
  QUORUM_CODEX_IDLE_WAKE: 'off',
});

describe('vendor process lifetimes', { timeout: 60_000 }, () => {
  it('does not let a late background starter undo an explicit stop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'quorum-paused-worker-'));
    try {
      await pauseLocalServer(join(root, 'data'));
      const entry = fileURLToPath(
        new URL('../../server/dist/local/serve-main.js', import.meta.url),
      );
      const result = spawnSync(process.execPath, [entry], {
        env: envFor(root),
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(await readDiscovery(join(root, 'data'))).toBeUndefined();
      expect(await localServerPaused(join(root, 'data'))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  });

  it('starts the home from MCP before any tool call and lets a short hook exit independently', async () => {
    const root = await mkdtemp(join(tmpdir(), 'quorum-mcp-owner-'));
    const env = envFor(root);
    const dataDir = join(root, 'data');
    const child = spawn(process.execPath, [bin, 'mcp', '--vendor', 'codex'], {
      env,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-1500);
    });
    child.stdin.on('error', () => undefined);
    const closed = new Promise<void>((resolveClosed) => {
      child.once('close', () => {
        resolveClosed();
      });
    });
    try {
      let discovery;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        discovery = await readDiscovery(dataDir);
        if (discovery) break;
        await new Promise<void>((done) => {
          setTimeout(done, 100);
        });
      }
      expect(discovery, `MCP home never became ready: ${stderr}`).toBeDefined();
      const client = await QuorumClient.connect({
        dataDir,
        store: new MemoryCredentialStore(),
        credentialKey: 'unused-probe',
      });
      expect(client.baseUrl).toContain('localhost');
      const result = spawnSync(process.execPath, [bin, 'hook', 'codex', 'prompt'], {
        env,
        input: JSON.stringify({ session_id: 'unjoined-probe', cwd: root, prompt: 'hello' }),
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      expect(isProcessAlive(discovery?.pid ?? 0)).toBe(true);
      expect(
        await main(['stop'], {
          dataDir,
          store: new MemoryCredentialStore(),
          out: () => undefined,
          err: () => undefined,
        }),
      ).toBe(0);
      expect(await localServerPaused(dataDir)).toBe(true);
      // Allow a real background maintenance tick. Explicit stop must remain effective.
      await new Promise<void>((done) => {
        setTimeout(done, 10_500);
      });
      expect(await readDiscovery(dataDir)).toBeUndefined();
      await resumeLocalServer(dataDir);
      const resumedDeadline = Date.now() + 20_000;
      while (Date.now() < resumedDeadline && !(await readDiscovery(dataDir))) {
        await new Promise<void>((done) => {
          setTimeout(done, 100);
        });
      }
      expect(await readDiscovery(dataDir)).toBeDefined();
    } finally {
      // Stop maintenance first, so it cannot replace the server while cleanup stops it.
      child.stdin.end();
      const timer = setTimeout(() => {
        child.kill();
      }, 5000);
      await closed;
      clearTimeout(timer);
      const discovery = await readDiscovery(dataDir);
      if (discovery && isProcessAlive(discovery.pid)) {
        // Pin the nonce handshake before signalling, just like quorum stop (INV-24).
        await QuorumClient.connect({
          dataDir,
          store: new MemoryCredentialStore(),
          credentialKey: 'unused-probe',
        });
        process.kill(discovery.pid, 'SIGTERM');
        for (let i = 0; i < 50 && isProcessAlive(discovery.pid); i++) {
          await new Promise<void>((done) => {
            setTimeout(done, 100);
          });
        }
      }
      // root is generated by mkdtemp, never a supplied profile or the user's data directory.
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'never spawns a detached home from a cold command hook',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'quorum-cold-hook-'));
      try {
        const result = spawnSync(process.execPath, [bin, 'hook', 'codex', 'prompt'], {
          env: envFor(root),
          input: JSON.stringify({ session_id: 'cold-probe', cwd: root, prompt: '$quorum-id' }),
          encoding: 'utf8',
          timeout: 25_000,
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('Quorum');
        expect(result.stdout).toContain('did not start within 15 s');
        await expect(readFile(resolve(root, 'data/local/server.json'))).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
      }
    },
  );
});
