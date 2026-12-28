// Audit V11: two hooks of one attachment that load, change and save the state at the same time
// must not erase each other's changes.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  forgetMcpWindow,
  type HookWindow,
  loadHookState,
  mergeHookState,
  recordMcpWindow,
  saveHookState,
} from '../src/index.js';

const dirs: string[] = [];
const dataDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quorum-state-'));
  dirs.push(dir);
  await mkdir(join(dir, 'hooks'));
  return dir;
};
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const S1 = `sess_${'1'.repeat(26)}`;
const S2 = `sess_${'2'.repeat(26)}`;
const W1: HookWindow = { key: 'window-a', label: 'claude@api-1', vendorPid: 100 };
const W2: HookWindow = { key: 'window-b', label: 'claude@api-2', vendorPid: 200 };

describe('hook state saves (audit V11)', () => {
  it('keeps a window another hook added while this one was running', async () => {
    const dir = await dataDir();
    await saveHookState(dir, 'att', { sessions: { 'window-a': S1 }, windows: { [S1]: W1 } });
    const first = await loadHookState(dir, 'att');
    const second = await loadHookState(dir, 'att');
    second.sessions['window-b'] = S2;
    second.windows = { ...second.windows, [S2]: W2 };
    await saveHookState(dir, 'att', second);
    // The first hook only noted activity on its own window, from its stale copy.
    const window = first.windows?.[S1];
    if (window) window.activeAtMs = 5;
    first.lastHeartbeatMs = 9;
    await saveHookState(dir, 'att', first);
    const after = await loadHookState(dir, 'att');
    expect(after.sessions).toEqual({ 'window-a': S1, 'window-b': S2 });
    expect(after.windows?.[S1]).toEqual({ ...W1, activeAtMs: 5 });
    expect(after.windows?.[S2]).toEqual(W2);
    expect(after.lastHeartbeatMs).toBe(9);
  });

  it('keeps every change when many hooks save at once', async () => {
    const dir = await dataDir();
    await saveHookState(dir, 'att', { sessions: {} });
    const copies = await Promise.all(Array.from({ length: 8 }, () => loadHookState(dir, 'att')));
    await Promise.all(
      copies.map((state, i) => {
        state.sessions[`window-${String(i)}`] = `sess_${String(i).repeat(26)}`;
        return saveHookState(dir, 'att', state);
      }),
    );
    expect(Object.keys((await loadHookState(dir, 'att')).sessions)).toHaveLength(8);
  });

  it('applies removals and field changes, and leaves untouched fields as they are now', () => {
    const base = { sessions: { a: S1, b: S2 }, windows: { [S1]: W1, [S2]: W2 } };
    const next = {
      sessions: { a: S1 },
      windows: { [S1]: { ...W1, mail: 'held' as const } },
    };
    const current = {
      sessions: { a: S1, b: S2, c: 'sess_c' },
      windows: { [S1]: { ...W1, adoptedBy: 42 }, [S2]: W2 },
    };
    expect(mergeHookState(base, next, current)).toEqual({
      sessions: { a: S1, c: 'sess_c' },
      windows: { [S1]: { ...W1, adoptedBy: 42, mail: 'held' } },
    });
  });

  it('never moves the heartbeat time backwards', () => {
    const merged = mergeHookState(
      { sessions: {}, lastHeartbeatMs: 1 },
      { sessions: {}, lastHeartbeatMs: 2 },
      { sessions: {}, lastHeartbeatMs: 3 },
    );
    expect(merged.lastHeartbeatMs).toBe(3);
  });

  it('keeps the window of a hook when quorum mcp records and forgets its own at the same time', async () => {
    const dir = await dataDir();
    await saveHookState(dir, 'att', { sessions: {} });
    const hook = await loadHookState(dir, 'att');
    const recorded = recordMcpWindow(dir, 'att', {
      id: S2,
      label: 'claude@api-2',
      vendorPid: 200,
      selfPid: 300,
    });
    hook.sessions['window-a'] = S1;
    hook.windows = { [S1]: W1 };
    await Promise.all([recorded, saveHookState(dir, 'att', hook)]);
    const both = await loadHookState(dir, 'att');
    expect(both.windows?.[S1]).toEqual(W1);
    expect(both.windows?.[S2]?.adoptedBy).toBe(300);
    await forgetMcpWindow(dir, 'att', S2);
    const after = await loadHookState(dir, 'att');
    expect(after.windows?.[S2]).toBeUndefined();
    expect(after.windows?.[S1]).toEqual(W1);
    expect(after.sessions).toEqual({ 'window-a': S1 });
  });
});
