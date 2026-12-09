// What a hook remembers between runs (each hook is a short-lived process): which Quorum session
// belongs to which vendor session, and when presence was last reported. Kept per attachment in the
// private data directory; nothing secret. Several hooks of one attachment run at once (two windows,
// a hook and `quorum mcp`), so a save re-reads the file under a lock and writes only the fields this
// process changed since it loaded the state: a parallel change to another field or window survives
// (audit V11).
//
// The idle watcher's claim is not in that file but in one of its own per vendor session: the Stop
// hook and the watcher it starts run at the same moment, and the Stop hook's rewrite of the shared
// file erased the claim, so the watcher stood down within seconds and the session never woke
// (seen live, 2026-10-22).
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { withFileLock, writePrivateFile } from '@quorum/local';

export interface HookState {
  /** Vendor session id → Quorum `sess_` id. */
  sessions: Record<string, string>;
  /** When a heartbeat was last sent (ms since epoch). */
  lastHeartbeatMs?: number;
  /**
   * Quorum session id → its window: the vendor session key, the label and the vendor process.
   * `quorum mcp` runs in the same vendor process and adopts that session, so one window is one
   * session for its hooks, its tools and its idle wake.
   */
  windows?: Record<string, HookWindow>;
}

export interface HookWindow {
  key: string;
  label: string;
  vendorPid: number;
  /** The `quorum mcp` process that adopted this window, if any. */
  adoptedBy?: number;
  /**
   * When its hooks last ran (a prompt, a tool call, a turn's end). Codex runs one `quorum mcp` for
   * all its windows, which speaks for the most recently active one.
   */
  activeAtMs?: number;
  /**
   * Asking before mail is read (DECISIONS D-18): `held` when the session started (or resumed)
   * with mail waiting, until the person says yes; then the mail flows for the rest of the session.
   */
  mail?: 'held';
  /** While held: messages waiting when the person was asked, and the count last shown to them. */
  heldCount?: number;
  shownCount?: number;
}

/** Is mail held for this Quorum session (its human has not said yes yet)? */
export const isMailHeld = async (
  dataDir: string,
  attachment: string,
  session: string | undefined,
): Promise<boolean> =>
  session !== undefined &&
  (await loadHookState(dataDir, attachment)).windows?.[session]?.mail === 'held';

const safe = (id: string): string => id.replaceAll(/[^A-Za-z0-9_-]/g, '_');

const statePath = (dataDir: string, attachment: string): string =>
  join(dataDir, 'hooks', `${safe(attachment)}.json`);

/** The state as loaded, per object handed out, so a save can tell what this process changed. */
const loaded = new WeakMap<HookState, string>();

export const loadHookState = async (dataDir: string, attachment: string): Promise<HookState> => {
  const state = await readHookState(dataDir, attachment);
  loaded.set(state, JSON.stringify(state));
  return state;
};

const readHookState = async (dataDir: string, attachment: string): Promise<HookState> => {
  try {
    const parsed = JSON.parse(await readFile(statePath(dataDir, attachment), 'utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return { sessions: {} };
    const value = parsed as {
      sessions?: unknown;
      lastHeartbeatMs?: unknown;
      windows?: unknown;
    };
    const sessions: Record<string, string> = {};
    if (typeof value.sessions === 'object' && value.sessions !== null) {
      for (const [key, id] of Object.entries(value.sessions)) {
        if (typeof id === 'string') sessions[key] = id;
      }
    }
    const windows: Record<string, HookWindow> = {};
    if (typeof value.windows === 'object' && value.windows !== null) {
      for (const [id, raw] of Object.entries(value.windows as Record<string, unknown>)) {
        const w = raw as Partial<HookWindow> | null;
        if (
          typeof w?.key === 'string' &&
          typeof w.label === 'string' &&
          typeof w.vendorPid === 'number'
        ) {
          windows[id] = {
            key: w.key,
            label: w.label,
            vendorPid: w.vendorPid,
            ...(typeof w.adoptedBy === 'number' ? { adoptedBy: w.adoptedBy } : {}),
            ...(typeof w.activeAtMs === 'number' ? { activeAtMs: w.activeAtMs } : {}),
            ...(w.mail === 'held' ? { mail: 'held' as const } : {}),
            ...(typeof w.heldCount === 'number' ? { heldCount: w.heldCount } : {}),
            ...(typeof w.shownCount === 'number' ? { shownCount: w.shownCount } : {}),
          };
        }
      }
    }
    return {
      sessions,
      ...(Object.keys(windows).length > 0 ? { windows } : {}),
      ...(typeof value.lastHeartbeatMs === 'number'
        ? { lastHeartbeatMs: value.lastHeartbeatMs }
        : {}),
    };
  } catch {
    return { sessions: {} };
  }
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Apply to `current` what changed from `base` to `next`, field by field. */
export const mergeHookState = (base: HookState, next: HookState, current: HookState): HookState => {
  const merged: HookState = structuredClone(current);
  for (const key of new Set([...Object.keys(base.sessions), ...Object.keys(next.sessions)])) {
    if (base.sessions[key] === next.sessions[key]) continue;
    const value = next.sessions[key];
    if (value === undefined) Reflect.deleteProperty(merged.sessions, key);
    else merged.sessions[key] = value;
  }
  const baseWindows = base.windows ?? {};
  const nextWindows = next.windows ?? {};
  const windows: Record<string, HookWindow> = { ...merged.windows };
  for (const id of new Set([...Object.keys(baseWindows), ...Object.keys(nextWindows)])) {
    const before = baseWindows[id];
    const after = nextWindows[id];
    if (same(before, after)) continue;
    if (after === undefined) {
      Reflect.deleteProperty(windows, id);
      continue;
    }
    const target: Record<string, unknown> = { ...(windows[id] ?? after) };
    const was = (before ?? {}) as unknown as Record<string, unknown>;
    const now = after as unknown as Record<string, unknown>;
    for (const field of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (same(was[field], now[field])) continue;
      if (now[field] === undefined) Reflect.deleteProperty(target, field);
      else target[field] = now[field];
    }
    windows[id] = target as unknown as HookWindow;
  }
  if (Object.keys(windows).length > 0) merged.windows = windows;
  else Reflect.deleteProperty(merged, 'windows');
  if (base.lastHeartbeatMs !== next.lastHeartbeatMs && next.lastHeartbeatMs !== undefined) {
    merged.lastHeartbeatMs = Math.max(next.lastHeartbeatMs, current.lastHeartbeatMs ?? 0);
  }
  return merged;
};

/**
 * Save the state. A state from `loadHookState` is merged into the file as it is now (only the
 * fields changed since loading are written); any other state replaces the file. The data
 * directory must already exist (the server creates it private, INV-25); only the `hooks` folder
 * inside it is created here.
 */
export const saveHookState = async (
  dataDir: string,
  attachment: string,
  state: HookState,
): Promise<void> => {
  await mkdir(join(dataDir, 'hooks'), { mode: 0o700 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
  await withFileLock(dataDir, `hooks-${safe(attachment)}`, async () => {
    const snapshot = loaded.get(state);
    const toWrite =
      snapshot === undefined
        ? state
        : mergeHookState(
            JSON.parse(snapshot) as HookState,
            state,
            await readHookState(dataDir, attachment),
          );
    await writePrivateFile(
      statePath(dataDir, attachment),
      `${JSON.stringify(toWrite)}
`,
    );
    // The object now matches the file as this process last wrote it.
    loaded.set(state, JSON.stringify(state));
  });
};

const watcherPath = (dataDir: string, attachment: string, key: string): string =>
  join(
    dataDir,
    'hooks',
    'watchers',
    `${safe(attachment)}-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`,
  );

/**
 * Make `token` the one idle watcher allowed to run for vendor session `key`. A watcher already
 * running for it sees the new token and stands down.
 */
export const claimWatcher = async (
  dataDir: string,
  attachment: string,
  key: string,
  token: string,
): Promise<void> => {
  await mkdir(join(dataDir, 'hooks', 'watchers'), { recursive: true, mode: 0o700 });
  await writePrivateFile(watcherPath(dataDir, attachment, key), token);
};

/** Is `token` still the watcher for vendor session `key`? */
export const isWatcher = async (
  dataDir: string,
  attachment: string,
  key: string,
  token: string,
): Promise<boolean> =>
  (await readFile(watcherPath(dataDir, attachment, key), 'utf8').catch(() => undefined)) === token;

/** A new prompt or the session's end: the idle watcher for `key` stands down. */
export const dismissWatcher = async (
  dataDir: string,
  attachment: string,
  key: string,
): Promise<void> => {
  await rm(watcherPath(dataDir, attachment, key), { force: true });
};
