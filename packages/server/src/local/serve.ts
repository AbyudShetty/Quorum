// `quorum serve --local` (ARCHITECTURE §8.2): one server per OS user, loopback only (INV-22), in a
// private data directory (INV-25), published through the discovery file, with a fresh bootstrap
// code on every start (ARCHITECTURE §6) and an idle shutdown.
import { mkdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { createIdFactory, serverFingerprint } from '@quorum/core';
import {
  acquireStartLock,
  DEFAULT_RELAY,
  defaultDataDir,
  ensurePrivateDir,
  readDiscovery,
  readRemoteConfig,
  removeDiscovery,
  writeDiscovery,
} from '@quorum/local';
import { buildApp } from '../http/app.js';
import { type FederationPort, Quorum } from '../service/quorum.js';
import { openDatabase } from '../storage/database.js';
import { Registry } from '../storage/registry.js';
import { SqliteEventStore } from '../storage/sqlite-event-store.js';
import { LocalBootstrap } from './bootstrap.js';
import { loadOrCreateInstance } from './instance.js';
import { connectRelayHome, type RelayHome } from '../relay/home.js';
import { type Federation, startFederation } from '../relay/federation.js';

export const SERVER_VERSION = '0.1.0-dev';

export interface LocalServerOptions {
  /** Default: QUORUM_HOME, else %LOCALAPPDATA%\Quorum or ~/.quorum. */
  dataDir?: string;
  /** Default: any free port. */
  port?: number;
  /**
   * Shut down after this long with no requests and no open streams. Default 30 min; 0 = never.
   * With remote access on, the default is never: other machines cannot start the server again.
   */
  idleShutdownMs?: number;
  /**
   * Requests per minute allowed without a token (the identity check, bootstrap). Default 120.
   * Raised in tests that make many connections in one minute; real servers keep the default.
   */
  openRequestsPerMinute?: number;
  /** Agent address host part. Default: this computer's name. */
  machine?: string;
  /** Owner human name. Default: the OS user name. */
  ownerName?: string;
  version?: string;
  /** Server clock (tests). Default: the system clock. */
  clock?: () => Date;
  /**
   * The relay this server uses for session pairing (D-20) when its sessions have Quorum IDs.
   * Default: QUORUM_RELAY, else the hosted one (DEFAULT_RELAY).
   */
  relay?: string;
  /** How often queued deliveries to other servers are retried (tests). Default 15 s. */
  federationIntervalMs?: number;
}

export interface LocalServer {
  dataDir: string;
  port: number;
  /**
   * The address other machines use when remote access is on (`quorum remote enable`): the HTTPS
   * front end's, or quorum://<relay>/<fingerprint> through the relay.
   */
  publicUrl?: string;
  /** Through the relay: whether it has accepted this server (`connecting`, `ready`, `down`). */
  relayState?: () => string;
  baseUrl: string;
  instanceId: string;
  publicKey: string;
  quorum: Quorum;
  /** Write a new bootstrap code, replacing the current one (what a restart does). */
  issueBootstrap(): Promise<void>;
  /** Resolves once the server has stopped (also after an idle shutdown). */
  closed: Promise<void>;
  close(): Promise<void>;
}

export class AlreadyRunningError extends Error {
  constructor(readonly holderPid: number) {
    super(`A local Quorum server is already running (pid ${String(holderPid)}).`);
    this.name = 'AlreadyRunningError';
  }
}

/** A name that fits the address rule `[a-z][a-z0-9-]{0,31}`, e.g. "DESKTOP-AB12" → "desktop-ab12". */
export const addressName = (text: string, fallback: string): string => {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return slug || fallback;
};

const osUserName = (): string => {
  try {
    return userInfo().username;
  } catch {
    return '';
  }
};

export const startLocalServer = async (options: LocalServerOptions = {}): Promise<LocalServer> => {
  const dataDir = options.dataDir ?? defaultDataDir();
  await ensurePrivateDir(dataDir); // refuses to run if it cannot be made private (INV-25)
  await mkdir(join(dataDir, 'local'), { recursive: true });

  const attempt = await acquireStartLock(dataDir);
  if (!attempt.acquired) throw new AlreadyRunningError(attempt.holderPid);
  const lock = attempt.lock;

  const db = (() => {
    try {
      return openDatabase(join(dataDir, 'quorum.db'));
    } catch (error) {
      void lock.release();
      throw error;
    }
  })();
  // Undone in reverse: streams, HTTP, discovery and code first; the database before the lock.
  const cleanups: (() => Promise<void> | void)[] = [
    () => lock.release(),
    () => {
      db.close();
    },
  ];
  const cleanUp = async () => {
    for (const step of cleanups.splice(0).reverse()) {
      try {
        await step();
      } catch {
        // Keep going: every remaining step still has to run.
      }
    }
  };

  try {
    const ids = createIdFactory();
    const instance = await loadOrCreateInstance(dataDir, ids);
    const home = serverFingerprint(instance.publicKey);
    // Session pairing (D-20): the relay link and the deliveries to other servers start when the
    // first session gets a Quorum ID (or at start, when some already have one).
    let relayHome: RelayHome | undefined;
    let federation: Federation | undefined;
    let startPairing: () => Federation = () => {
      throw new Error('the server is not listening yet');
    };
    const pairing: FederationPort = {
      lookup: (id) => startPairing().lookup(id),
      flush: (outboxId) => startPairing().flush(outboxId),
      inFlightIds: () => federation?.inFlightIds?.() ?? [],
      queued: () => {
        startPairing().queued();
      },
    };
    const registry = new Registry(db);
    const quorum = await Quorum.open({
      home,
      federation: pairing,
      onQuorumId: (entry) => {
        startPairing();
        relayHome?.register([entry]);
      },
      db,
      registry,
      store: new SqliteEventStore(db),
      ids,
      mode: 'local',
      dataDir,
      machine: options.machine ?? addressName(hostname(), 'machine'),
      ownerName: options.ownerName ?? addressName(osUserName(), 'owner'),
      ...(options.clock ? { clock: options.clock } : {}),
    });
    const bootstrap = new LocalBootstrap(dataDir, options.clock ? { now: options.clock } : {});
    // Remote access (Phase 1b): still loopback only. With a front end, on the fixed port it
    // forwards to; with the relay, through an outbound connection (ARCHITECTURE §8.4).
    const remote = await readRemoteConfig(dataDir);
    const frontEnd = remote && 'public_url' in remote ? remote : undefined;
    const relay =
      remote && 'relay' in remote
        ? remote.relay
        : (options.relay ?? process.env.QUORUM_RELAY ?? DEFAULT_RELAY);
    let lastActivity = Date.now();
    let port = 0;
    const app = buildApp({
      quorum,
      instance,
      version: options.version ?? SERVER_VERSION,
      mode: 'local',
      bootstrap,
      port: () => port,
      ...(options.openRequestsPerMinute
        ? { openRequestsPerMinute: options.openRequestsPerMinute }
        : {}),
      ...(frontEnd ? { publicUrl: frontEnd.public_url } : {}),
      relay: () => relayHome,
      onActivity: () => {
        lastActivity = Date.now();
      },
    });
    // Loopback only, never configurable in local mode (INV-22).
    await app.listen({ host: '127.0.0.1', port: options.port ?? frontEnd?.port ?? 0 });
    cleanups.push(() => app.close());
    cleanups.push(() => {
      quorum.close(); // ends open streams, so closing the HTTP server does not wait on them
    });
    port = (app.server.address() as AddressInfo).port;
    startPairing = () => {
      if (federation) return federation;
      const link = connectRelayHome({
        relay,
        instance,
        server: app.server,
        quorumIds: () => quorum.quorumIds(),
      });
      relayHome = link;
      const started = startFederation({
        relay,
        identity: instance.tlsIdentity(),
        registry,
        onRefused: (row) => {
          quorum.linkRefused(row.kind, row.payload);
        },
        ...(options.federationIntervalMs ? { intervalMs: options.federationIntervalMs } : {}),
      });
      federation = started;
      cleanups.push(async () => {
        await started.close();
        link.close();
      });
      return started;
    };
    if ((remote && 'relay' in remote) || quorum.quorumIds().length > 0) startPairing();

    await writeDiscovery(dataDir, {
      instance_id: instance.instanceId,
      pid: process.pid,
      port,
      public_key: instance.publicKey,
      version: options.version ?? SERVER_VERSION,
      started_at: new Date().toISOString(),
    });
    cleanups.push(async () => {
      // Only remove the discovery file if it is still ours.
      if ((await readDiscovery(dataDir))?.instance_id === instance.instanceId) {
        await removeDiscovery(dataDir);
      }
    });
    await bootstrap.issue();
    cleanups.push(() => bootstrap.discard());

    const timers = [
      setInterval(() => {
        quorum.sweepPresence();
      }, 10_000),
      setInterval(() => {
        quorum.pruneTokens();
      }, 3_600_000),
      // A fresh sign-in code before the current one expires (10 min): a pairing command typed
      // in a session at any time signs its person in by reading it (D-20). The code sits only in
      // the private data folder, as at every start (INV-25); each one still works once.
      setInterval(() => {
        void bootstrap.issue().catch(() => undefined);
      }, 8 * 60_000),
    ];
    // With remote access or paired sessions, other machines need this server: never idle out.
    const idleMs =
      options.idleShutdownMs ?? (remote || quorum.quorumIds().length > 0 ? 0 : 30 * 60_000);
    let resolveClosed: () => void = () => undefined;
    const closed = new Promise<void>((done) => {
      resolveClosed = done;
    });
    let closing: Promise<void> | undefined;
    const close = () => {
      closing ??= (async () => {
        for (const timer of timers) clearInterval(timer);
        await cleanUp();
        resolveClosed();
      })();
      return closing;
    };
    if (idleMs > 0) {
      timers.push(
        setInterval(
          () => {
            // The first ID may be created after startup. Other laptops cannot restart this
            // server, so the default idle policy must follow its current pairing state.
            if (options.idleShutdownMs === undefined && quorum.quorumIds().length > 0) return;
            if (quorum.notifier.size === 0 && Date.now() - lastActivity >= idleMs) void close();
          },
          Math.min(60_000, idleMs),
        ),
      );
    }
    for (const timer of timers) timer.unref();
    const relayLink = relayHome;
    const relayFields = relayLink
      ? { publicUrl: relayLink.linkUrl, relayState: () => relayLink.state() }
      : {};

    return {
      dataDir,
      port,
      ...(frontEnd ? { publicUrl: frontEnd.public_url } : {}),
      ...relayFields,
      baseUrl: `http://localhost:${String(port)}`,
      instanceId: instance.instanceId,
      publicKey: instance.publicKey,
      quorum,
      issueBootstrap: async () => {
        await bootstrap.issue();
      },
      closed,
      close,
    };
  } catch (error) {
    await cleanUp();
    throw error;
  }
};
