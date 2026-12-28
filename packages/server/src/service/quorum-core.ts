// The base of the Quorum service: plumbing, tokens, sign-in, join codes, workspaces and
// attachments. quorum-base.ts adds sessions and messages, quorum.ts session pairing. Split for
// size (audit V9); behaviour is unchanged. Read quorum.ts first for the service's rules.
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  agentName,
  decideRefresh,
  DomainError,
  type EventRecord,
  folderName,
  generateToken,
  hashToken,
  type IdFactory,
  MessageLog,
  type NewEvent,
  pathKey,
  PresenceBook,
  WakeGovernor,
  tokenKind,
} from '@quorum/core';
import {
  type ApiPayloadKind,
  type ApiPayloads,
  type Attachment,
  type AttachmentCreated,
  type LocalBootstrapResponse,
  type UiLink,
  type DeviceStarted,
  type MessageType,
  type SubmittedEnvelope,
  type TokenPair,
  validateApiPayload,
  type Vendor,
  type Workspace,
  type WorkspaceList,
} from '@quorum/schemas';
import type { Db } from '../storage/database.js';
import type { AgentRow, AttachmentRow, HumanRow, Registry } from '../storage/registry.js';
import type { SqliteEventStore } from '../storage/sqlite-event-store.js';
import { Notifier } from './notifier.js';
import { RateLimiter } from './rate-limit.js';

/** Instance-level events (owner sign-in, refresh-token reuse) live in their own chain. */
export const SYSTEM_CHAIN = 'ws_00000000000000000000000000';

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
/** MESSAGE_SPEC §5.10: heartbeats every 30 s, offline after 3 missed. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const PRESENCE_TTL_MS = 3 * HEARTBEAT_INTERVAL_MS;
export const MAX_PAGE = 500;

/** Who is calling, from the token only (INV-7). */
export interface Caller {
  kind: 'human' | 'agent';
  /** hu_ or ag_ id. */
  id: string;
  address: string;
  /**
   * The calling window, when the request names one of this agent's open sessions
   * (`Quorum-Session` header). Verified here, so a window can never speak as another (INV-7).
   */
  session?: { id: string; label: string; machine: string; path?: string };
}

/** A folder shown with the home folder as ~ (so a username never travels with a message). */
export const homeShortened = (path: string, home: string): string => {
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const h = home.replace(/[\\/]+$/, '');
  return h && fold(path).startsWith(fold(h)) && /^[\\/]?$/.test(path.charAt(h.length))
    ? `~${path.slice(h.length)}`
    : path;
};

/** A folder as sent to another laptop: no control or invisible characters (the schema refuses them). */
export const shownFolder = (path: string): string =>
  path.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');

/** `claude@api-1` → `claude@abyud-laptop-api-1`: the form that is unique across machines. */
export const longLabel = (label: string, machine: string): string =>
  label.replace('@', `@${machine}-`);

export const SESSION_LABEL_FORM = /^[a-z][a-z0-9-]{0,31}@[a-z0-9][a-z0-9-]{0,95}-[1-9][0-9]{0,3}$/;

export interface QuorumOptions {
  db: Db;
  registry: Registry;
  store: SqliteEventStore;
  ids: IdFactory;
  /** Local mode checks attach roots on this machine and refuses the data directory (INV-25). */
  mode: 'local' | 'remote';
  dataDir: string;
  /** Host part of agent addresses (`agent:claude-api@<machine>`). */
  machine: string;
  /** Name of the owner human created on first local sign-in (`human:<ownerName>`). */
  ownerName: string;
  /** Default: the system clock. */
  clock?: () => Date;
  /** Messages per agent per minute (POLICY_SPEC `messages_per_minute`). */
  messagesPerMinute?: number;
  /** Wake limits (POLICY_SPEC `limits`; INV-29). Defaults: 20 per hour, pause after 12. */
  wakesPerHour?: number;
  agentOnlyMessagesBeforePause?: number;
  /** This server's key fingerprint: the home its Quorum IDs are derived from (D-20). */
  home?: string;
  /** A new Quorum ID was made: put it in the relay's phone book. */
  onQuorumId?: (entry: { id: string; salt: string }) => void;
  /** Reaching other laptops' servers through the relay (relay/federation.ts). */
  federation?: FederationPort;
}

/** What the service needs from the relay edge to reach other servers (D-20). */
export interface FederationPort {
  /** Where a Quorum ID lives, checked against the ID; undefined when there is no such ID. */
  lookup(id: string): Promise<{ home: string; salt: string } | undefined>;
  /** Try to deliver one queued item now. */
  flush(outboxId: string): Promise<'delivered' | 'refused' | 'unreachable'>;
  /** Something was queued: deliver it soon. */
  queued(): void;
  /** Rows already being transmitted must remain before a newly queued cancellation. */
  inFlightIds?(): readonly string[];
}

export const notFound = (code: string, message: string, fix: string) =>
  new DomainError('not_found', code, message, fix);

/**
 * A folder's real path (symlinks, junctions and 8.3 short names resolved). A folder that does not
 * exist (yet) keeps its own name under its nearest existing parent's real path.
 */
export const resolvedPath = (path: string): string => {
  const missing: string[] = [];
  for (let current = path; ;) {
    try {
      return join(realpathSync.native(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      missing.push(basename(current));
      current = parent;
    }
  }
};

/** `quorum ui` login links live 60 s; the web sessions they open, 12 hours. */
const UI_LINK_MS = 60_000;
const UI_SESSION_MS = 12 * 60 * 60 * 1000;
/** Join codes and device sign-ins last 10 minutes; the waiting machine polls every 3 s. */
const JOIN_CODE_MS = 10 * 60_000;
const DEVICE_MS = 10 * 60_000;
const DEVICE_POLL_S = 3;

const unauthorized = (code = 'auth.invalid_token') =>
  new DomainError(
    'unauthorized',
    code,
    'Missing, invalid, expired or revoked token.',
    'Send "Authorization: Bearer <access token>"; when it expires, refresh it at /v1/auth/refresh.',
  );

const platformOf = (): 'win32' | 'posix' => (process.platform === 'win32' ? 'win32' : 'posix');

/** Is path key `child` the same as or inside path key `parent`? */
const keyInside = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);

export abstract class QuorumCore {
  readonly #db: Db;
  protected readonly registry: Registry;
  protected readonly store: SqliteEventStore;
  protected readonly ids: IdFactory;
  protected readonly options: QuorumOptions;
  protected readonly clock: () => Date;
  protected readonly logs = new Map<string, MessageLog>();
  protected readonly presence = new PresenceBook(HEARTBEAT_INTERVAL_MS);
  protected readonly wake: WakeGovernor;
  /** Messages that already woke each agent: one wake per message, however many adapters ask. */
  protected readonly woken = new Map<string, Set<string>>();
  /** When each session last made a request (ms): a window is live while it keeps talking. */
  protected readonly sessionSeen = new Map<string, number>();
  /** Web sign-in (hashes only): one-time links and the sessions they open. */
  readonly #uiLinks = new Map<string, { principal: string; expiresMs: number }>();
  readonly #uiSessions = new Map<string, { principal: string; expiresMs: number }>();
  /** Phase 1b (hashes only): join codes and waiting device sign-ins. */
  readonly #joinCodes = new Map<
    string,
    { principal: string; body: ApiPayloads['joinCodeCreate']; expiresMs: number }
  >();
  readonly #devices = new Map<
    string,
    { userCode: string; machine: string; expiresMs: number; approvedBy?: string }
  >();
  protected readonly messageLimit: RateLimiter;
  protected readonly heartbeatLimit: RateLimiter;
  readonly notifier = new Notifier();

  protected constructor(options: QuorumOptions) {
    this.options = options;
    this.#db = options.db;
    this.registry = options.registry;
    this.store = options.store;
    this.ids = options.ids;
    this.clock = options.clock ?? (() => new Date());
    const nowMs = () => this.clock().getTime();
    this.messageLimit = new RateLimiter(options.messagesPerMinute ?? 60, 60_000, nowMs);
    this.heartbeatLimit = new RateLimiter(12, 60_000, nowMs);
    this.wake = new WakeGovernor({
      wakesPerHour: options.wakesPerHour ?? 20,
      agentOnlyMessagesBeforePause: options.agentOnlyMessagesBeforePause ?? 12,
    });
  }

  /**
   * Feed an event to the wake governor: thread runs from messages, and, when replaying the log at
   * start, the budget from granted wakes (live grants were already counted by `decide`).
   */
  protected observe(event: EventRecord, replay: boolean): void {
    if (event.kind === 'message.accepted') {
      this.wake.observe((event.payload as { envelope: SubmittedEnvelope }).envelope);
    } else if (event.kind === 'wake.granted') {
      const { agent, message, session } = event.payload as {
        agent: string;
        message: string;
        session?: string;
      };
      const key = session ? `${agent}#${session}` : agent;
      const woken = this.woken.get(key) ?? new Set<string>();
      woken.add(message);
      this.woken.set(key, woken);
      if (replay) this.wake.recordWake(agent, Date.parse(event.ts));
    }
  }

  // --- plumbing -------------------------------------------------------------------------------

  protected nowIso(): string {
    return this.clock().toISOString();
  }

  protected newEvent(actor: string, kind: string, payload: Record<string, unknown>): NewEvent {
    return { ev_id: this.ids.id('event'), ts: this.nowIso(), actor, kind, payload };
  }

  /**
   * Run `work` and append the events it returns, all in one immediate transaction; then feed new
   * messages and acks to the projections and push messages to open streams.
   */
  protected commit<T>(
    work: () => { result: T; events: [workspace: string, event: NewEvent][] },
  ): T {
    const run = this.#db.transaction(() => {
      const { result, events } = work();
      const byWorkspace = new Map<string, NewEvent[]>();
      for (const [workspace, event] of events) {
        byWorkspace.set(workspace, [...(byWorkspace.get(workspace) ?? []), event]);
      }
      const appended = [...byWorkspace].flatMap(([workspace, inputs]) =>
        this.store.appendNewSync(workspace, inputs),
      );
      return { result, appended };
    });
    const { result, appended } = run.immediate();
    for (const event of appended) {
      const log = this.logs.get(event.workspace);
      if (!log) continue;
      log.apply(event);
      this.observe(event, false);
      if (event.kind === 'message.accepted') {
        const id = (event.payload as { envelope: { id: string } }).envelope.id;
        const stored = log.byId(id);
        if (stored) this.notifier.publish(event.workspace, stored);
      }
    }
    return result;
  }

  protected checkPayload<K extends ApiPayloadKind>(kind: K, input: unknown): ApiPayloads[K] {
    const result = validateApiPayload(kind, input);
    if (result.ok) return result.value;
    const first = result.issues[0];
    throw new DomainError(
      'invalid',
      'request.invalid',
      `The request does not match the API schema: ${first?.path || '(root)'} ${first?.message ?? ''}`.trim(),
      'Fix the field at `path`; see packages/schemas/openapi.v1.json.',
      first?.path ?? '',
    );
  }

  protected requireHuman(caller: Caller): void {
    if (caller.kind !== 'human') {
      throw new DomainError(
        'forbidden',
        'auth.human_only',
        'Only a human can do this; agent tokens are refused (INV-30).',
        'Ask your human to run the matching `quorum` command.',
      );
    }
  }

  /** The workspace, if it exists and the caller belongs to it; 404 otherwise (no existence leak). */
  protected workspaceFor(caller: Caller, workspace: string): MessageLog {
    const log = this.logs.get(workspace);
    if (!log || !this.registry.isMember(workspace, caller.id)) {
      throw notFound(
        'workspace.not_found',
        `There is no workspace ${workspace} that you belong to.`,
        'List your workspaces with GET /v1/workspaces (or `quorum status`).',
      );
    }
    return log;
  }

  protected workspaceIdsOf(principal: string): string[] {
    return this.registry.workspacesOf(principal).map((w) => w.id);
  }

  // --- tokens (ARCHITECTURE §6, INV-11) -------------------------------------------------------

  /** Insert a fresh access + refresh pair; call inside a commit. Only hashes are stored. */
  protected issuePair(principal: string, family = this.ids.ulid()): TokenPair {
    const now = this.clock();
    const at = (seconds: number) => new Date(now.getTime() + seconds * 1000).toISOString();
    const access = generateToken('access');
    const refresh = generateToken('refresh');
    const base = { principal, family, status: 'active' as const, created_at: now.toISOString() };
    this.registry.insertToken({
      ...base,
      hash: hashToken(access),
      kind: 'access',
      expires_at: at(ACCESS_TTL_S),
    });
    this.registry.insertToken({
      ...base,
      hash: hashToken(refresh),
      kind: 'refresh',
      expires_at: at(REFRESH_TTL_S),
    });
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_expires_in: REFRESH_TTL_S,
    };
  }

  #principal(id: string): Caller | undefined {
    if (id.startsWith('hu_')) {
      const human = this.registry.human(id);
      return human && { kind: 'human', id: human.id, address: human.address };
    }
    const agent = this.registry.agent(id);
    return agent?.status === 'active'
      ? { kind: 'agent', id: agent.id, address: agent.address }
      : undefined;
  }

  /**
   * The caller behind an access token, or 401 (INV-23: also on loopback). With `sessionId` (the
   * `Quorum-Session` header) and when it is one of this agent's open, labelled sessions, the
   * caller carries that window; anything else is ignored rather than refused, so a window whose
   * session just ended keeps working as the plain agent.
   */
  authenticate(token: string | undefined, sessionId?: string): Caller {
    if (!token || tokenKind(token) !== 'access') throw unauthorized();
    const row = this.registry.token(hashToken(token));
    if (
      row?.kind !== 'access' ||
      row.status !== 'active' ||
      Date.parse(row.expires_at) <= this.clock().getTime()
    ) {
      throw unauthorized();
    }
    const caller = this.#principal(row.principal);
    if (!caller) throw unauthorized();
    if (caller.kind !== 'agent' || !sessionId) return caller;
    const session = this.registry.session(sessionId);
    if (
      session?.agent !== caller.id ||
      session.ended_at !== null ||
      !session.label ||
      !session.machine
    ) {
      return caller;
    }
    this.sessionSeen.set(session.id, this.clock().getTime()); // the window is alive
    return {
      ...caller,
      session: {
        id: session.id,
        label: session.label,
        machine: session.machine,
        ...(session.display_root ? { path: session.display_root } : {}),
      },
    };
  }

  /** Rotate a refresh token. Presenting a rotated one again revokes the whole family (INV-11). */
  refresh(input: unknown): TokenPair {
    const { refresh_token } = this.checkPayload('tokenRefreshRequest', input);
    const invalid = () => unauthorized('auth.invalid_refresh');
    if (tokenKind(refresh_token) !== 'refresh') throw invalid();
    const hash = hashToken(refresh_token);
    const row = this.registry.token(hash);
    if (row?.kind !== 'refresh') throw invalid();
    const decision = decideRefresh(row, this.clock());
    if (decision.outcome === 'reject_and_revoke_family') {
      const principal = this.#principal(row.principal);
      this.commit(() => {
        this.registry.revokeFamily(decision.family);
        return {
          result: undefined,
          events: [
            [
              SYSTEM_CHAIN,
              this.newEvent('system:quorum', 'auth.refresh_reused', {
                principal: principal?.address ?? row.principal,
                family: decision.family,
              }),
            ],
          ],
        };
      });
      throw new DomainError(
        'unauthorized',
        'auth.refresh_reused',
        'This refresh token was already used, so another copy may exist. Every token from the same sign-in is now revoked.',
        'Sign in again (`quorum login`, or `quorum attach` for an agent) and check where the old token could have leaked.',
      );
    }
    if (decision.outcome === 'reject') throw invalid();
    if (!this.#principal(row.principal)) throw invalid();
    return this.commit(() => {
      this.registry.setTokenStatus(hash, 'rotated');
      return { result: this.issuePair(row.principal, decision.family), events: [] };
    });
  }

  /**
   * Local mode: sign in the owner after a valid bootstrap code (the caller has checked it).
   * The first sign-in creates the owner human.
   */
  signInOwner(): LocalBootstrapResponse {
    return this.commit(() => {
      const events: [string, NewEvent][] = [];
      let owner = this.registry.owner();
      if (!owner) {
        owner = {
          id: this.ids.id('human'),
          address: `human:${this.options.ownerName}`,
          is_owner: 1,
          created_at: this.nowIso(),
        } satisfies HumanRow;
        this.registry.insertHuman(owner);
        events.push([
          SYSTEM_CHAIN,
          this.newEvent('system:quorum', 'human.created', { human: owner.address, owner: true }),
        ]);
      }
      events.push([
        SYSTEM_CHAIN,
        this.newEvent(owner.address, 'human.signed_in', { method: 'local-bootstrap' }),
      ]);
      return {
        result: {
          human: { id: owner.id, address: owner.address },
          credentials: this.issuePair(owner.id),
        },
        events,
      };
    });
  }

  /** This machine's name: the host part of agent addresses here. */
  get machine(): string {
    return this.options.machine;
  }

  // --- web UI sign-in (ARCHITECTURE §6: `quorum ui`, one-time link → session cookie) ----------

  /**
   * A one-time login link for the calling human: single use, 60 s. Kept in memory as a hash only
   * (a restart forgets it, which can only end sign-ins early).
   */
  createUiLink(caller: Caller): UiLink {
    this.requireHuman(caller);
    const nowMs = this.clock().getTime();
    this.#pruneUi(nowMs);
    const code = generateToken('uiLink');
    this.#uiLinks.set(hashToken(code), { principal: caller.id, expiresMs: nowMs + UI_LINK_MS });
    return { code, path: `/login?code=${code}`, expires_in: UI_LINK_MS / 1000 };
  }

  /** Spend a login link: a new UI session for its human, or 401 (unknown, used or expired). */
  openUiSession(code: string | undefined): { session: string; maxAgeSeconds: number } {
    const invalid = () =>
      new DomainError(
        'unauthorized',
        'auth.invalid_ui_link',
        'This login link is wrong, expired or already used.',
        'Run `quorum ui` again and open the new link within 60 seconds.',
      );
    if (!code || tokenKind(code) !== 'uiLink') throw invalid();
    const hash = hashToken(code);
    const link = this.#uiLinks.get(hash);
    this.#uiLinks.delete(hash); // single use, whatever happens next
    const nowMs = this.clock().getTime();
    if (!link || link.expiresMs <= nowMs) throw invalid();
    const caller = this.#principal(link.principal);
    if (caller?.kind !== 'human') throw invalid();
    const session = generateToken('uiSession');
    this.#uiSessions.set(hashToken(session), {
      principal: caller.id,
      expiresMs: nowMs + UI_SESSION_MS,
    });
    this.commit(() => ({
      result: undefined,
      events: [
        [SYSTEM_CHAIN, this.newEvent(caller.address, 'human.signed_in', { method: 'ui-link' })],
      ],
    }));
    return { session, maxAgeSeconds: UI_SESSION_MS / 1000 };
  }

  /** The human behind a UI session cookie, or 401. */
  authenticateUi(session: string | undefined): Caller {
    if (!session || tokenKind(session) !== 'uiSession')
      throw unauthorized('auth.invalid_ui_session');
    const entry = this.#uiSessions.get(hashToken(session));
    if (!entry || entry.expiresMs <= this.clock().getTime()) {
      throw unauthorized('auth.invalid_ui_session');
    }
    const caller = this.#principal(entry.principal);
    if (caller?.kind !== 'human') throw unauthorized('auth.invalid_ui_session');
    return caller;
  }

  #pruneUi(nowMs: number): void {
    for (const map of [this.#uiLinks, this.#uiSessions, this.#joinCodes, this.#devices]) {
      for (const [hash, entry] of map) if (entry.expiresMs <= nowMs) map.delete(hash);
    }
  }

  // --- other machines (Phase 1b, ARCHITECTURE §6): join codes and device sign-in --------------

  /**
   * A join code for an agent on another machine: single use, 10 minutes, kept as a hash in memory.
   * The calling human becomes the agent's owner; the code carries the workspaces and settings.
   */
  createJoinCode(caller: Caller, input: unknown): { code: string; expires_in: number } {
    this.requireHuman(caller);
    const body = this.checkPayload('joinCodeCreate', input);
    for (const workspace of body.workspaces) this.workspaceFor(caller, workspace);
    const nowMs = this.clock().getTime();
    this.#pruneUi(nowMs);
    const code = generateToken('join');
    this.#joinCodes.set(hashToken(code), {
      principal: caller.id,
      body,
      expiresMs: nowMs + JOIN_CODE_MS,
    });
    this.commit(() => ({
      result: undefined,
      events: body.workspaces.map((workspace): [string, NewEvent] => [
        workspace,
        this.newEvent(caller.address, 'join_code.created', {
          workspaces: body.workspaces,
          expires_at: new Date(nowMs + JOIN_CODE_MS).toISOString(),
        }),
      ]),
    }));
    return { code, expires_in: JOIN_CODE_MS / 1000 };
  }

  /** Spend a join code: attach a folder on another machine for the code's owner (INV-30). */
  join(input: unknown): AttachmentCreated {
    const body = this.checkPayload('joinRequest', input);
    const invalid = () =>
      new DomainError(
        'unauthorized',
        'auth.invalid_join_code',
        'This join code is wrong, expired or already used.',
        'Ask for a new one (`quorum join-code` on the server machine); codes last 10 minutes and work once.',
      );
    const hash = hashToken(body.code);
    const entry = this.#joinCodes.get(hash);
    this.#joinCodes.delete(hash); // single use, whatever happens next
    if (!entry || entry.expiresMs <= this.clock().getTime()) throw invalid();
    if (body.machine === this.options.machine) {
      throw new DomainError(
        'invalid',
        'join.same_machine',
        'Join codes are for other machines; this one has the same name as the server machine.',
        'On the server machine, use `quorum attach` instead.',
        '/machine',
      );
    }
    const owner = this.#principal(entry.principal);
    if (owner?.kind !== 'human') throw invalid();
    return this.#attach(
      owner,
      {
        root: body.root,
        vendor: body.vendor,
        workspaces: entry.body.workspaces,
        ...(body.agent_name ? { agent_name: body.agent_name } : {}),
        ...(body.new_identity ? { new_identity: true } : {}),
        wake: entry.body.wake ?? 'off',
        ...(entry.body.wake_types ? { wake_types: entry.body.wake_types } : {}),
        lease_enforcement: entry.body.lease_enforcement ?? 'warn',
      },
      body.root,
      body.machine,
      'join',
    );
  }

  /** Device sign-in, step 1 (the machine that wants to sign in): codes to show and to poll with. */
  startDeviceLogin(input: unknown): DeviceStarted {
    const body = this.checkPayload('deviceStart', input);
    const nowMs = this.clock().getTime();
    this.#pruneUi(nowMs);
    const deviceCode = generateToken('device');
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = randomBytes(8);
    const chars = [...bytes].map((b) => alphabet.charAt(b % alphabet.length)).join('');
    const userCode = `${chars.slice(0, 4)}-${chars.slice(4)}`;
    this.#devices.set(hashToken(deviceCode), {
      userCode,
      machine: body.machine,
      expiresMs: nowMs + DEVICE_MS,
    });
    return {
      device_code: deviceCode,
      user_code: userCode,
      expires_in: DEVICE_MS / 1000,
      interval: DEVICE_POLL_S,
    };
  }

  /** Device sign-in, step 2 (a signed-in human, on a machine they trust): approve as themselves. */
  approveDeviceLogin(caller: Caller, input: unknown): { machine: string } {
    this.requireHuman(caller);
    const { user_code } = this.checkPayload('deviceApprove', input);
    const nowMs = this.clock().getTime();
    const waiting = [...this.#devices.values()].find(
      (d) => d.userCode === user_code && d.expiresMs > nowMs && d.approvedBy === undefined,
    );
    if (!waiting) {
      throw notFound(
        'auth.device_not_found',
        'No sign-in is waiting with this code (wrong, expired or already approved).',
        'Run `quorum login <server link>` on the other machine again and use the code it shows.',
      );
    }
    waiting.approvedBy = caller.id;
    return { machine: waiting.machine };
  }

  /** Device sign-in, step 3 (the waiting machine): the human's tokens once approved, once. */
  collectDeviceLogin(input: unknown): LocalBootstrapResponse {
    const { device_code } = this.checkPayload('deviceToken', input);
    const hash = hashToken(device_code);
    const waiting = this.#devices.get(hash);
    if (!waiting || waiting.expiresMs <= this.clock().getTime()) {
      this.#devices.delete(hash);
      throw new DomainError(
        'unauthorized',
        'auth.device_expired',
        'This sign-in expired or was already completed.',
        'Run `quorum login <server link>` again.',
      );
    }
    if (waiting.approvedBy === undefined) {
      throw new DomainError(
        'conflict',
        'auth.device_pending',
        'Not approved yet.',
        `On a machine where you are signed in, run: quorum login approve ${waiting.userCode}`,
      );
    }
    this.#devices.delete(hash);
    const human = this.registry.human(waiting.approvedBy);
    if (!human) throw unauthorized('auth.device_expired');
    return this.commit(() => ({
      result: {
        human: { id: human.id, address: human.address },
        credentials: this.issuePair(human.id),
      },
      events: [
        [
          SYSTEM_CHAIN,
          this.newEvent(human.address, 'human.signed_in', {
            method: 'device',
            machine: waiting.machine,
          }),
        ],
      ],
    }));
  }

  // --- workspaces ----------------------------------------------------------------------------

  listWorkspaces(caller: Caller): WorkspaceList {
    return {
      workspaces: this.registry
        .workspacesOf(caller.id)
        .map(({ id, name, created_at }) => ({ id, name, created_at })),
    };
  }

  createWorkspace(caller: Caller, input: unknown): Workspace {
    this.requireHuman(caller);
    const { name } = this.checkPayload('workspaceCreate', input);
    if (this.registry.workspaceByName(name)) {
      throw new DomainError(
        'conflict',
        'workspace.exists',
        `A workspace named "${name}" already exists.`,
        'Pick another name, or use the existing workspace.',
      );
    }
    const workspace = { id: this.ids.id('workspace'), name, created_at: this.nowIso() };
    this.logs.set(workspace.id, new MessageLog());
    try {
      return this.commit(() => {
        this.registry.insertWorkspace({ ...workspace, created_by: caller.id });
        this.registry.addMember(workspace.id, caller.id);
        return {
          result: workspace,
          events: [
            [
              workspace.id,
              this.newEvent(caller.address, 'workspace.created', {
                name,
                members: [caller.address],
              }),
            ],
          ],
        };
      });
    } catch (error) {
      this.logs.delete(workspace.id);
      throw error;
    }
  }

  // --- attachments (ARCHITECTURE §12, INV-25, INV-30) ----------------------------------------

  #publicAttachment(row: AttachmentRow): Attachment {
    return {
      id: row.id,
      root: row.root,
      vendor: row.vendor as Vendor,
      workspaces: this.workspaceIdsOf(row.agent),
      wake: row.wake,
      ...(row.wake_types === null
        ? {}
        : { wake_types: JSON.parse(row.wake_types) as MessageType[] }),
      lease_enforcement: row.lease_enforcement,
    };
  }

  /**
   * The canonical root. Local mode resolves it on this machine (symlinks, junctions, 8.3 short
   * names) and refuses the data directory or any folder containing it, comparing canonical forms
   * on both sides so no spelling slips past (INV-25, INV-27).
   */
  protected async canonicalRoot(root: string): Promise<string> {
    if (this.options.mode !== 'local') return root;
    const canonical = await realpath(root).catch(() => {
      throw new DomainError(
        'invalid',
        'attachment.root_missing',
        `The folder ${root} does not exist on this machine.`,
        'Attach an existing folder (the CLI sends its canonical absolute path).',
        '/root',
      );
    });
    const dataDir = await realpath(this.options.dataDir).catch(() => resolve(this.options.dataDir));
    const platform = platformOf();
    const rootKey = pathKey(canonical, platform);
    const dataKey = pathKey(dataDir, platform);
    if (keyInside(rootKey, dataKey) || keyInside(dataKey, rootKey)) {
      throw new DomainError(
        'invalid',
        'attachment.data_dir',
        'Refusing to attach the Quorum data directory or a folder that contains it: agents there could read its keys and codes.',
        'Attach your project folder instead.',
        '/root',
      );
    }
    return canonical;
  }

  /**
   * A folder's comparison key. Folders on this machine compare by path; folders on other machines
   * (Phase 1b, `quorum join`) carry the machine name too: two machines can hold the same path.
   */
  protected folderKey(machine: string, path: string): string {
    if (machine === this.options.machine) return pathKey(path, platformOf());
    const style = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path) ? 'win32' : 'posix';
    return `${machine}:${pathKey(path, style)}`;
  }

  protected takenNames(machine: string = this.options.machine): Set<string> {
    const suffix = `@${machine}`;
    return new Set(
      [...this.registry.agentAddresses()]
        .filter((address) => address.endsWith(suffix))
        .map((address) => address.slice('agent:'.length, -suffix.length)),
    );
  }

  async createAttachment(caller: Caller, input: unknown): Promise<AttachmentCreated> {
    this.requireHuman(caller);
    const body = this.checkPayload('attachmentCreate', input);
    for (const workspace of body.workspaces) this.workspaceFor(caller, workspace);
    const root = await this.canonicalRoot(body.root);
    // Everything after the await re-reads state and runs synchronously up to the commit.
    return this.#attach(caller, body, root, this.options.machine, 'attach');
  }

  /**
   * Attach a folder for `owner`: on this machine (`quorum attach`, root already canonical and
   * checked) or on another one (`quorum join`, root as that machine reports it; this server never
   * opens it). The agent's address names the folder's machine.
   */
  #attach(
    caller: Caller,
    body: ApiPayloads['attachmentCreate'],
    root: string,
    machine: string,
    via: 'attach' | 'join',
  ): AttachmentCreated {
    for (const workspace of body.workspaces) this.workspaceFor(caller, workspace);
    const rootKey = this.folderKey(machine, root);
    const previous = this.registry.attachmentsFor(rootKey, body.vendor, caller.id);
    const live = previous.find((a) => a.detached_at === null);
    if (live && !body.new_identity) return this.#reattach(caller, live, body);

    const now = this.nowIso();
    let agent: AgentRow | undefined;
    if (body.agent_name !== undefined) {
      const existing = this.registry.agentByAddress(`agent:${body.agent_name}@${machine}`);
      if (existing) {
        const reusable =
          existing.status === 'retired' &&
          existing.owner === caller.id &&
          existing.vendor === body.vendor;
        if (!reusable) {
          throw new DomainError(
            'invalid',
            'attachment.name_taken',
            `The agent name "${body.agent_name}" is already used on this machine.`,
            'Choose another --name, or leave it out to get a default name.',
            '/agent_name',
          );
        }
        agent = existing;
      }
    } else if (!body.new_identity) {
      // Stable identity by default (D-12): re-attaching a detached folder brings its agent back.
      agent = previous
        .map((a) => this.registry.agent(a.agent))
        .find((a) => a?.status === 'retired');
    }
    const reused = agent !== undefined;
    const name =
      body.agent_name ?? agentName(body.vendor, folderName(root), this.takenNames(machine));
    const agentRow: AgentRow = agent ?? {
      id: this.ids.id('agent'),
      address: `agent:${name}@${machine}`,
      vendor: body.vendor,
      owner: caller.id,
      folder: folderName(root) || null,
      status: 'active',
      created_at: now,
    };
    const attachment: AttachmentRow = {
      id: this.ids.id('attachment'),
      agent: agentRow.id,
      owner: caller.id,
      root,
      root_key: rootKey,
      vendor: body.vendor,
      wake: body.wake ?? 'off',
      wake_types: body.wake_types ? JSON.stringify(body.wake_types) : null,
      lease_enforcement: body.lease_enforcement ?? 'warn',
      created_at: now,
      detached_at: null,
    };
    return this.commit(() => {
      if (reused) this.registry.setAgentStatus(agentRow.id, 'active');
      else this.registry.insertAgent(agentRow);
      this.registry.insertAttachment(attachment);
      for (const workspace of body.workspaces) this.registry.addMember(workspace, agentRow.id);
      const credentials = this.issuePair(agentRow.id);
      const payload = {
        attachment: attachment.id,
        agent: agentRow.address,
        agent_id: agentRow.id,
        vendor: body.vendor,
        folder: agentRow.folder,
        wake: attachment.wake,
        ...(body.wake_types ? { wake_types: body.wake_types } : {}),
        lease_enforcement: attachment.lease_enforcement,
        reused_identity: reused,
        ...(via === 'join' ? { via, machine } : {}),
      };
      return {
        result: {
          attachment: this.#publicAttachment(attachment),
          agent: { id: agentRow.id, address: agentRow.address },
          credentials,
        },
        events: this.workspaceIdsOf(agentRow.id).map((workspace) => [
          workspace,
          this.newEvent(caller.address, 'attachment.created', payload),
        ]),
      };
    });
  }

  /**
   * `quorum attach` on a folder that is already attached: same identity, fresh credentials (e.g.
   * the keychain entry was lost), plus any newly named workspaces and changed settings.
   */
  #reattach(
    caller: Caller,
    live: AttachmentRow,
    body: ApiPayloads['attachmentCreate'],
  ): AttachmentCreated {
    const agent = this.registry.agent(live.agent);
    if (!agent) throw new Error(`attachment ${live.id} has no agent`);
    const added = body.workspaces.filter((w) => !this.registry.isMember(w, agent.id));
    const settings = {
      wake: body.wake ?? live.wake,
      wake_types: body.wake_types ? JSON.stringify(body.wake_types) : live.wake_types,
      lease_enforcement: body.lease_enforcement ?? live.lease_enforcement,
    };
    return this.commit(() => {
      this.registry.updateAttachment(live.id, settings);
      for (const workspace of added) this.registry.addMember(workspace, agent.id);
      const credentials = this.issuePair(agent.id);
      const updated = { ...live, ...settings };
      return {
        result: {
          attachment: this.#publicAttachment(updated),
          agent: { id: agent.id, address: agent.address },
          credentials,
        },
        events: this.workspaceIdsOf(agent.id).map((workspace) => [
          workspace,
          this.newEvent(caller.address, 'attachment.reissued', {
            attachment: live.id,
            agent: agent.address,
            workspaces_added: added,
            wake: settings.wake,
            lease_enforcement: settings.lease_enforcement,
          }),
        ]),
      };
    });
  }

  /** The caller's live attachment, or 404 for anyone else's (no existence leak). */
  #ownAttachment(caller: Caller, id: string): AttachmentRow {
    this.requireHuman(caller);
    const row = this.registry.attachment(id);
    if (row?.owner !== caller.id || row.detached_at !== null) {
      throw notFound(
        'attachment.not_found',
        `There is no attachment ${id} of yours.`,
        'Run `quorum status` to see your attachments.',
      );
    }
    return row;
  }

  updateAttachment(caller: Caller, id: string, input: unknown): Attachment {
    const row = this.#ownAttachment(caller, id);
    const change = this.checkPayload('attachmentUpdate', input);
    const settings = {
      wake: change.wake ?? row.wake,
      wake_types:
        change.wake_types === undefined
          ? row.wake_types
          : change.wake_types.length === 0
            ? null
            : JSON.stringify(change.wake_types),
      lease_enforcement: change.lease_enforcement ?? row.lease_enforcement,
    };
    const agent = this.registry.agent(row.agent);
    return this.commit(() => {
      this.registry.updateAttachment(id, settings);
      return {
        result: this.#publicAttachment({ ...row, ...settings }),
        events: this.workspaceIdsOf(row.agent).map((workspace) => [
          workspace,
          this.newEvent(caller.address, 'attachment.updated', {
            attachment: id,
            agent: agent?.address ?? row.agent,
            changes: { ...change },
          }),
        ]),
      };
    });
  }

  /** Detach: the agent is retired, its tokens revoked and its streams closed (INV-13). */
  deleteAttachment(caller: Caller, id: string): void {
    const row = this.#ownAttachment(caller, id);
    const agent = this.registry.agent(row.agent);
    const now = this.nowIso();
    this.commit(() => {
      this.registry.detachAttachment(id, now);
      if (agent?.status === 'active') this.registry.setAgentStatus(row.agent, 'retired');
      this.registry.revokePrincipal(row.agent);
      const ended = this.registry.endSessionsOf(row.agent, now);
      return {
        result: undefined,
        events: this.workspaceIdsOf(row.agent).map((workspace) => [
          workspace,
          this.newEvent(caller.address, 'attachment.detached', {
            attachment: id,
            agent: agent?.address ?? row.agent,
            sessions_ended: ended,
          }),
        ]),
      };
    });
    this.notifier.closePrincipal(row.agent);
  }

  /** Revoke an agent at once: tokens, sessions and streams (INV-13). */
  revokeAgent(caller: Caller, agentId: string): void {
    this.requireHuman(caller);
    const agent = this.registry.agent(agentId);
    const shares =
      agent !== undefined &&
      (agent.owner === caller.id ||
        this.workspaceIdsOf(agent.id).some((w) => this.registry.isMember(w, caller.id)));
    if (!agent || !shares) {
      throw notFound(
        'agent.not_found',
        `There is no agent ${agentId} in your workspaces.`,
        'List agents with GET /v1/workspaces/{workspace}/agents.',
      );
    }
    if (agent.status !== 'revoked') {
      const now = this.nowIso();
      const live = this.registry.attachmentOfAgent(agent.id);
      this.commit(() => {
        this.registry.setAgentStatus(agent.id, 'revoked');
        this.registry.revokePrincipal(agent.id);
        if (live) this.registry.detachAttachment(live.id, now);
        const ended = this.registry.endSessionsOf(agent.id, now);
        return {
          result: undefined,
          events: this.workspaceIdsOf(agent.id).map((workspace) => [
            workspace,
            this.newEvent(caller.address, 'agent.revoked', {
              agent: agent.address,
              agent_id: agent.id,
              sessions_ended: ended,
            }),
          ]),
        };
      });
    }
    this.notifier.closePrincipal(agent.id);
  }

  /** The workspace log as JSON Lines (INV-8); never contains tokens (INV-11). */
  async exportEvents(caller: Caller, workspace: string): Promise<string> {
    this.requireHuman(caller);
    this.workspaceFor(caller, workspace);
    const lines: string[] = [];
    for (let after = 0; ;) {
      const events = await this.store.read(workspace, { after, limit: 5000 });
      for (const event of events) lines.push(JSON.stringify(event));
      const last = events.at(-1);
      if (!last) break;
      after = last.seq;
    }
    return lines.length ? `${lines.join('\n')}\n` : '';
  }

  /** Drop expired tokens (call now and then). */
  pruneTokens(): void {
    this.registry.deleteExpiredTokens(this.nowIso());
  }

  close(): void {
    this.notifier.closeAll();
  }
}
