// Sessions, presence and messages of the Quorum service, on top of quorum-core.ts; quorum.ts
// adds session pairing. Split for size (audit V9); behaviour is unchanged.
import { homedir } from 'node:os';
import {
  acceptMessage,
  ackEvent,
  DomainError,
  folderName,
  labelSlug,
  type NewEvent,
  type WakeDecision as CoreWakeDecision,
  type Principal,
  type StoredMessage,
  sharedWorktreeWith,
  systemNotice,
  toolName,
} from '@quorum/core';
import {
  type AgentList,
  type InboxPage,
  type MessageAccepted,
  type MessageType,
  type SessionCreated,
  type Vendor,
  type WakeDecision,
} from '@quorum/schemas';
import type { SessionRow } from '../storage/registry.js';
import { type Subscriber } from './notifier.js';
import {
  QuorumCore,
  type Caller,
  MAX_PAGE,
  PRESENCE_TTL_MS,
  SESSION_LABEL_FORM,
  homeShortened,
  longLabel,
  notFound,
  resolvedPath,
} from './quorum-core.js';

export {
  type Caller,
  type FederationPort,
  HEARTBEAT_INTERVAL_MS,
  homeShortened,
  longLabel,
  notFound,
  type QuorumOptions,
  shownFolder,
  SYSTEM_CHAIN,
} from './quorum-core.js';

export abstract class QuorumBase extends QuorumCore {
  // --- sessions (ARCHITECTURE §13, INV-28) ---------------------------------------------------

  #online(agentId: string, address: string, nowMs: number): boolean {
    const entry = this.presence.get(address);
    const beating =
      entry !== undefined &&
      entry.presence === 'online' &&
      nowMs - entry.last_seen <= PRESENCE_TTL_MS;
    return beating || this.notifier.isStreaming(agentId);
  }

  /**
   * Is this open session still a live window? Yes when it started recently or made a request
   * within the presence timeout. A session that never spoke with its own id (older adapters, or
   * before a server restart) falls back to its agent's presence.
   */
  #sessionLive(session: SessionRow, nowMs: number): boolean {
    if (session.ended_at !== null) return false;
    const agent = this.registry.agent(session.agent);
    if (agent?.status !== 'active') return false;
    if (nowMs - Date.parse(session.started_at) <= PRESENCE_TTL_MS) return true;
    const seen = this.sessionSeen.get(session.id);
    if (seen !== undefined) return nowMs - seen <= PRESENCE_TTL_MS;
    return this.#online(agent.id, agent.address, nowMs);
  }

  /** Open sessions that are live windows. */
  #liveSessions(nowMs: number): { agent: string; worktreeKey: string }[] {
    return this.registry.openSessions().flatMap((s) => {
      const agent = this.registry.agent(s.agent);
      return agent && this.#sessionLive(s, nowMs)
        ? [{ agent: agent.address, worktreeKey: s.worktree_key }]
        : [];
    });
  }

  /**
   * Resolve session labels in `to` (MESSAGE_SPEC §1.1): the short form names a live session on the
   * sender's machine, the long form (`claude@<machine>-api-1`) one anywhere. Returns the agents and
   * sessions reached; an unknown or ended label fails loudly, like any unknown recipient.
   */
  #resolveSessionLabels(
    caller: Caller,
    to: unknown,
  ): { delivered_to: string[]; to_sessions: string[] } | undefined {
    if (!Array.isArray(to)) return undefined;
    const labels = (to as unknown[])
      .map((value, index) => ({ value, index }))
      .filter((x): x is { value: string; index: number } => typeof x.value === 'string')
      .filter((x) => SESSION_LABEL_FORM.test(x.value));
    if (labels.length === 0) return undefined;
    const nowMs = this.clock().getTime();
    const myMachine = caller.address.split('@')[1] ?? '';
    const live = this.registry
      .openSessions()
      .filter((s) => s.label && s.machine && this.#sessionLive(s, nowMs));
    const deliveredTo = new Set<string>();
    const toSessions = new Set<string>();
    for (const { value, index } of labels) {
      const session = live.find(
        (s) =>
          (s.label === value && s.machine === myMachine) ||
          longLabel(s.label ?? '', s.machine ?? '') === value,
      );
      const agent = session && this.registry.agent(session.agent);
      if (!session || !agent) {
        throw new DomainError(
          'invalid',
          'message.unknown_recipient',
          `No open session is called ${value}.`,
          'The window may have closed: send to its agent address instead (GET /v1/workspaces/{workspace}/agents).',
          `/to/${String(index)}`,
        );
      }
      deliveredTo.add(agent.address);
      toSessions.add(session.id);
    }
    return { delivered_to: [...deliveredTo], to_sessions: [...toSessions] };
  }

  createSession(caller: Caller, input: unknown): SessionCreated {
    if (caller.kind !== 'agent') {
      throw new DomainError(
        'forbidden',
        'auth.agent_only',
        'Only agents register sessions.',
        'Use the agent token from `quorum attach`.',
      );
    }
    const body = this.checkPayload('sessionCreate', input);
    // A window works inside its agent's attached folder: a session elsewhere could raise or dodge
    // shared-working-tree warnings for folders the agent was never attached to (INV-28).
    const attached = this.registry.attachmentOfAgent(caller.id);
    // Compare real paths: the same folder can be spelled as a Windows 8.3 short name
    // (C:\Users\RUNNER~1), through a symlink or a junction, and attachment roots are stored
    // resolved. Only local mode can resolve: the folder is on this machine.
    const callerMachine = caller.address.split('@')[1] ?? this.options.machine;
    const here = callerMachine === this.options.machine && this.options.mode === 'local';
    const realRoot = here ? resolvedPath(body.root) : body.root;
    const rootKey = this.folderKey(callerMachine, realRoot);
    if (
      attached &&
      rootKey !== attached.root_key &&
      !rootKey.startsWith(
        attached.root_key.endsWith('/') ? attached.root_key : `${attached.root_key}/`,
      )
    ) {
      throw new DomainError(
        'invalid',
        'session.outside_attachment',
        'A session must be inside the folder this agent is attached to.',
        `Start the agent in ${attached.root} (or a folder inside it).`,
        '/root',
      );
    }
    const worktreeKey = this.folderKey(callerMachine, body.git?.worktree_root ?? body.root);
    const nowMs = this.clock().getTime();
    const shared = sharedWorktreeWith(
      { agent: caller.address, worktreeKey },
      this.#liveSessions(nowMs),
    );
    const sessionId = this.ids.id('session');
    const now = this.nowIso();
    // The label: tool@folder-n, numbered per tool, machine and folder (see below).
    const agentRow = this.registry.agent(caller.id);
    const tool = toolName(agentRow?.vendor ?? 'generic');
    const machine = caller.address.split('@')[1] ?? 'machine';
    const folder = labelSlug(folderName(body.root) || agentRow?.folder || 'folder');
    const group = `${tool}|${machine}|${folder}`;
    const open = this.registry.openSessionsInGroup(group);
    const stale = open.filter((s) => !this.#sessionLive(s, nowMs));
    // Each conversation keeps one number: a resumed one (same vendor session) gets its number
    // back unless a live window holds it; a new one gets the next number. Never handed out twice.
    const numberOf = (s: SessionRow) => Number(/-(\d+)$/.exec(s.label ?? '')?.[1] ?? 0);
    const everyone = this.registry.sessionsInGroup(group);
    const held = new Set(open.filter((s) => this.#sessionLive(s, nowMs)).map((s) => numberOf(s)));
    const resumed = everyone
      .filter((s) => s.vendor_session_id === body.vendor_session_id)
      .map((s) => numberOf(s))
      .find((n) => n > 0 && !held.has(n));
    const number = resumed ?? Math.max(0, ...everyone.map((s) => numberOf(s))) + 1;
    const label = `${tool}@${folder}-${String(number)}`;
    // How others see the folder. The client's `~` form is used only when it names the same folder
    // (its last part matches the root's); otherwise the server shows the root itself, so a window
    // cannot present itself as another folder (MESSAGE_SPEC §1.1).
    const claimed = body.display_root;
    const lastPart = (p: string) => labelSlug(p.split(/[\\/]/).filter(Boolean).at(-1) ?? '');
    const displayRoot =
      claimed && lastPart(claimed) === lastPart(realRoot)
        ? claimed
        : here
          ? homeShortened(realRoot, homedir())
          : realRoot;
    return this.commit(() => {
      // Windows that went away without saying so give their numbers back.
      for (const old of stale) this.registry.endSession(old.id, now);
      const repo = body.git
        ? this.registry.pathId(
            'repository',
            this.folderKey(callerMachine, body.git.common_dir),
            () => this.ids.id('repository'),
          )
        : undefined;
      const worktree = body.git
        ? this.registry.pathId('worktree', worktreeKey, () => this.ids.id('worktree'))
        : undefined;
      this.registry.insertSession({
        id: sessionId,
        agent: caller.id,
        vendor_session_id: body.vendor_session_id,
        worktree_key: worktreeKey,
        repo: repo ?? null,
        worktree: worktree ?? null,
        started_at: now,
        ended_at: null,
        label,
        machine,
        label_group: group,
        display_root: displayRoot,
      });
      const events: [string, NewEvent][] = this.workspaceIdsOf(caller.id).flatMap(
        (workspace): [string, NewEvent][] => [
          ...stale.map((old): [string, NewEvent] => [
            workspace,
            this.newEvent('system:quorum', 'session.ended', { session: old.id, reason: 'stale' }),
          ]),
          [
            workspace,
            this.newEvent(caller.address, 'session.started', {
              session: sessionId,
              label,
              ...(repo ? { repo } : {}),
              ...(worktree ? { worktree } : {}),
              shared_worktree_with: shared,
            }),
          ],
          // A new window starts reading where the agent's windows got to: it gets only mail none
          // of them read, never the history again (MESSAGE_SPEC §1.1).
          ...this.#startingPoint(workspace, caller.address, sessionId),
        ],
      );
      if (shared.length > 0) {
        events.push(...this.#sharedWorktreeNotices([caller.address, ...shared], worktree, now));
      }
      return {
        result: {
          session_id: sessionId,
          agent: { id: caller.id, address: caller.address },
          ...(repo ? { repo } : {}),
          ...(worktree ? { worktree } : {}),
          shared_worktree_with: shared,
          label,
          machine,
        },
        events,
      };
    });
  }

  /** The read position a new window starts from, as an ack of that window (none if at 0). */
  #startingPoint(workspace: string, address: string, session: string): [string, NewEvent][] {
    const from = this.logs.get(workspace)?.furthestAck(address) ?? 0;
    if (from === 0) return [];
    return [
      [workspace, ackEvent({ kind: 'agent', address }, from, this.nowIso(), this.ids, session)],
    ];
  }

  /**
   * A `shared_worktree` notice to every agent in the working tree (INV-28), each in its own first
   * workspace and copied to its owner there, so it reaches agents that share no workspace too.
   */
  #sharedWorktreeNotices(
    agents: readonly string[],
    worktree: string | undefined,
    now: string,
  ): [string, NewEvent][] {
    return agents.flatMap((address): [string, NewEvent][] => {
      const agent = this.registry.agentByAddress(address);
      const workspace = agent && this.workspaceIdsOf(agent.id)[0];
      if (!agent || !workspace) return [];
      const others = agents.filter((a) => a !== address);
      const owner = this.registry.human(agent.owner);
      const to = [address];
      if (owner && this.registry.isMember(workspace, owner.id)) to.push(owner.address);
      const { event } = systemNotice({
        workspace,
        to,
        kind: 'shared_worktree',
        text:
          `${others.join(', ')} ${others.length === 1 ? 'is' : 'are'} working in the same folder as ${address}. ` +
          'Stage only your own files (git add <paths>, never git add -A) and coordinate before editing shared files. ' +
          'A separate git worktree per agent avoids this (`quorum worktree`).',
        details: { agents: [...agents], ...(worktree ? { worktree } : {}) },
        now,
        ids: this.ids,
      });
      return [[workspace, event]];
    });
  }

  endSession(caller: Caller, sessionId: string): void {
    const session = this.registry.session(sessionId);
    if (session?.agent !== caller.id || session.ended_at !== null) {
      throw notFound(
        'session.not_found',
        `There is no open session ${sessionId} of yours.`,
        'Nothing to do: the session is already over.',
      );
    }
    const now = this.nowIso();
    this.sessionSeen.delete(sessionId);
    this.commit(() => {
      this.registry.endSession(sessionId, now);
      return {
        result: undefined,
        events: this.workspaceIdsOf(caller.id).map((workspace) => [
          workspace,
          this.newEvent(caller.address, 'session.ended', { session: sessionId }),
        ]),
      };
    });
  }

  // --- messages (MESSAGE_SPEC §2–§5) ---------------------------------------------------------

  #presenceEvents(address: string, presence: 'online' | 'offline'): [string, NewEvent][] {
    const agent = this.registry.agentByAddress(address);
    if (!agent) return [];
    return this.workspaceIdsOf(agent.id).map((workspace) => [
      workspace,
      this.newEvent('system:quorum', 'presence.changed', { agent: address, presence }),
    ]);
  }

  sendMessage(
    caller: Caller,
    workspace: string,
    input: unknown,
  ): { status: 200 | 201; body: MessageAccepted } {
    return this.deliverMessage(caller, workspace, input);
  }

  protected deliverMessage(
    caller: Caller,
    workspace: string,
    input: unknown,
    enqueue?: () => void,
  ): { status: 200 | 201; body: MessageAccepted } {
    const log = this.workspaceFor(caller, workspace);
    // Pairing workspaces keep their history after unlinking, but never accept new mail
    // without an approved link. The ordinary workspace API must enforce this too.
    if (caller.kind === 'agent') {
      const own = this.registry.quorumIdOfAgent(caller.id);
      if (
        own &&
        !this.registry
          .linksInWorkspace(workspace)
          .some((link) => link.local === own.id && link.state === 'linked')
      ) {
        throw new DomainError(
          'forbidden',
          'pairing.not_linked',
          'This session is no longer linked in this workspace.',
          'Ask your human to link the sessions again.',
        );
      }
    }
    const heartbeat =
      typeof input === 'object' &&
      input !== null &&
      (input as { type?: unknown }).type === 'heartbeat';
    (heartbeat ? this.heartbeatLimit : this.messageLimit).take(
      caller.id,
      heartbeat ? 'heartbeats' : 'messages',
    );
    const principal: Principal = { kind: caller.kind, address: caller.address };
    // Server fields (never from the client, INV-7): the sending window, and who a session label reached.
    const targets = heartbeat
      ? undefined
      : this.#resolveSessionLabels(caller, (input as { to?: unknown } | null)?.to);
    const serverFields = {
      ...(caller.session && !heartbeat ? { from_session: caller.session } : {}),
      ...targets,
    };
    const outcome = acceptMessage(log, {
      workspace,
      principal,
      input,
      now: this.nowIso(),
      ids: this.ids,
      ...(Object.keys(serverFields).length > 0 ? { serverFields } : {}),
    });

    if (outcome.outcome === 'duplicate') {
      const { envelope, seq, received_at, event } = outcome.original;
      return { status: 200, body: { id: envelope.id, seq, received_at, event } };
    }

    if (outcome.outcome === 'presence') {
      const nowMs = this.clock().getTime();
      const change = this.presence.heartbeat(caller.address, outcome.envelope.body, nowMs);
      const events = change ? this.#presenceEvents(caller.address, change.presence) : [];
      const appended = events.length ? this.commit(() => ({ result: events, events })) : undefined;
      const here = appended?.find(([w]) => w === workspace)?.[1];
      return {
        status: 201,
        body: {
          id: outcome.envelope.id,
          seq: Math.max(1, this.#headSeq(workspace)),
          received_at: this.nowIso(),
          event: here?.ev_id ?? this.ids.id('event'),
          flags: ['presence_only'],
        },
      };
    }

    // Every recipient must belong to the workspace: a typo fails loudly instead of vanishing.
    const members = this.registry.memberAddresses(workspace);
    const reached = targets?.delivered_to ?? [];
    outcome.envelope.to.forEach((address, i) => {
      // A session label stands for its agent, which must belong to this workspace too.
      const label = SESSION_LABEL_FORM.test(address);
      const ok = label ? reached.every((agent) => members.has(agent)) : members.has(address);
      if (address !== '*' && !ok) {
        throw new DomainError(
          'invalid',
          'message.unknown_recipient',
          `${address} is not a member of this workspace.`,
          'Check the address with GET /v1/workspaces/{workspace}/agents, or send to "*".',
          `/to/${String(i)}`,
        );
      }
    });

    this.commit(() => {
      enqueue?.();
      return { result: undefined, events: [[workspace, outcome.event]] };
    });
    const stored = log.byId(outcome.envelope.id) as StoredMessage;
    return {
      status: 201,
      body: {
        id: stored.envelope.id,
        seq: stored.seq,
        received_at: stored.received_at,
        event: stored.event,
      },
    };
  }

  #headSeq(workspace: string): number {
    return this.registry.workspace(workspace) ? (this.store.headSync(workspace)?.seq ?? 0) : 0;
  }

  inbox(caller: Caller, workspace: string, options: { after?: number; limit?: number }): InboxPage {
    const log = this.workspaceFor(caller, workspace);
    const session = caller.session?.id;
    return log.inbox(caller.address, {
      after: options.after ?? log.ackedUpTo(caller.address, session),
      limit: Math.min(options.limit ?? 100, MAX_PAGE),
      ...(session ? { session } : {}),
    });
  }

  thread(
    caller: Caller,
    workspace: string,
    thread: string,
    options: { after?: number; limit?: number },
  ): InboxPage {
    const log = this.workspaceFor(caller, workspace);
    return log.thread(thread, caller.address, {
      after: options.after ?? 0,
      limit: Math.min(options.limit ?? 100, MAX_PAGE),
      ...(caller.session ? { session: caller.session.id } : {}),
    });
  }

  ack(caller: Caller, workspace: string, input: unknown): void {
    const log = this.workspaceFor(caller, workspace);
    const { up_to } = this.checkPayload('ackRequest', input);
    const session = caller.session?.id;
    if (up_to <= log.ackedUpTo(caller.address, session)) return; // nothing new: no event noise
    const event = ackEvent(
      { kind: caller.kind, address: caller.address },
      up_to,
      this.nowIso(),
      this.ids,
      session,
    );
    this.commit(() => ({ result: undefined, events: [[workspace, event]] }));
  }

  /**
   * Open a live stream. With `lastEventId`, first replays everything visible after it, then goes
   * live with no gap (both happen synchronously, so no message can slip in between).
   */
  subscribe(
    caller: Caller,
    workspace: string,
    lastEventId: number | undefined,
    sink: Pick<Subscriber, 'send' | 'close'>,
  ): () => void {
    const log = this.workspaceFor(caller, workspace);
    if (lastEventId !== undefined) {
      for (let after = lastEventId; ;) {
        const page = log.inbox(caller.address, {
          after,
          limit: MAX_PAGE,
          ...(caller.session ? { session: caller.session.id } : {}),
        });
        for (const message of page.messages) sink.send(message);
        if (!page.has_more) break;
        after = page.next_after;
      }
    }
    return this.notifier.add({
      principal: caller.id,
      address: caller.address,
      ...(caller.session ? { session: caller.session.id } : {}),
      workspace,
      send: (message) => {
        sink.send(message);
      },
      close: () => {
        sink.close();
      },
    });
  }

  /**
   * May unread mail wake this agent or continue its turn? The server decides (INV-29): wake mode,
   * wake types, hourly budget and the agent-only-loop pause. A grant is recorded in the log.
   */
  requestWake(caller: Caller, workspace: string, input: unknown): WakeDecision {
    if (caller.kind !== 'agent') {
      throw new DomainError(
        'forbidden',
        'auth.agent_only',
        'Only agents ask to be woken.',
        'Use the agent token from `quorum attach`.',
      );
    }
    const log = this.workspaceFor(caller, workspace);
    const { after } = this.checkPayload('wakeRequest', input ?? {});
    const attachment = this.registry.attachmentOfAgent(caller.id);
    if (!attachment || attachment.wake === 'off') return { wake: false, reason: 'mode_off' };
    const settings = {
      mode: attachment.wake,
      ...(attachment.wake_types === null
        ? {}
        : { types: JSON.parse(attachment.wake_types) as MessageType[] }),
    };
    const session = caller.session?.id;
    const pending = log.inbox(caller.address, {
      after: after ?? log.ackedUpTo(caller.address, session),
      limit: MAX_PAGE,
      ...(session ? { session } : {}),
    }).messages;
    if (pending.length === 0) return { wake: false, reason: 'no_mail' };
    const nowMs = this.clock().getTime();
    const denials: CoreWakeDecision[] = [];
    // One wake per message per window (or per agent, for callers without a session).
    const wakeKey = session ? `${caller.address}#${session}` : caller.address;
    const woken = this.woken.get(wakeKey);
    for (const message of pending) {
      // Several adapters may ask about the same mail (two Codex windows; Claude's Stop hook and its
      // idle watcher): the first grant wins and the message never wakes the agent twice.
      if (woken?.has(message.id)) continue;
      const decision = this.wake.decide(caller.address, message, settings, nowMs);
      if (!decision.wake) {
        denials.push(decision);
        continue;
      }
      const thread = message.thread ?? message.id;
      this.commit(() => ({
        result: undefined,
        events: [
          [
            workspace,
            this.newEvent('system:quorum', 'wake.granted', {
              agent: caller.address,
              ...(session ? { session } : {}),
              message: message.id,
              thread,
            }),
          ],
        ],
      }));
      return { wake: true, message: message.id, seq: message.seq };
    }
    // Everything pending already woke the agent once: nothing new to wake for.
    if (denials.length === 0) return { wake: false, reason: 'no_mail' };
    // The most important reason first: limits before filters.
    const order = [
      'budget_exhausted',
      'thread_paused',
      'type_filtered',
      'not_direct',
      'own_message',
    ];
    const reason = order.find((r) => denials.some((d) => !d.wake && d.reason === r));
    return {
      wake: false,
      reason: (reason ?? 'own_message') as NonNullable<WakeDecision['reason']>,
    };
  }

  agents(caller: Caller, workspace: string): AgentList {
    this.workspaceFor(caller, workspace);
    const nowMs = this.clock().getTime();
    return {
      agents: this.registry.activeAgentsIn(workspace).map((agent) => {
        const entry = this.presence.get(agent.address);
        const online = this.#online(agent.id, agent.address, nowMs);
        return {
          id: agent.id,
          address: agent.address,
          vendor: agent.vendor as Vendor,
          ...(agent.folder ? { folder: agent.folder } : {}),
          presence: online ? 'online' : 'offline',
          ...(entry ? { status: online ? entry.status : 'offline' } : {}),
          ...(online && entry?.current_task ? { current_task: entry.current_task } : {}),
          ...(entry ? { last_seen: new Date(entry.last_seen).toISOString() } : {}),
        };
      }),
    };
  }

  /** Record agents that went silent as offline (call periodically). */
  sweepPresence(): void {
    const changes = this.presence.sweep(this.clock().getTime());
    const events = changes.flatMap((c) => this.#presenceEvents(c.address, c.presence));
    if (events.length) this.commit(() => ({ result: undefined, events }));
  }
}
