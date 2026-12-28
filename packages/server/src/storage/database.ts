// SQLite setup and schema migrations (ARCHITECTURE §4).
import { chmodSync, existsSync } from 'node:fs';
import Database from 'better-sqlite3';

export type Db = Database.Database;

/**
 * Schema migrations, applied in order and recorded in `PRAGMA user_version`.
 * Never edit a released migration; append a new one.
 */
const MIGRATIONS: readonly string[] = [
  // 1: the append-only, hash-chained event log (INV-8).
  `
  CREATE TABLE events (
    workspace TEXT NOT NULL,
    seq       INTEGER NOT NULL CHECK (seq >= 1),
    ev_id     TEXT NOT NULL UNIQUE,
    ts        TEXT NOT NULL,
    actor     TEXT NOT NULL,
    kind      TEXT NOT NULL,
    payload   TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    hash      TEXT NOT NULL,
    PRIMARY KEY (workspace, seq)
  ) STRICT, WITHOUT ROWID;

  -- History can only grow: the database itself refuses edits and deletions.
  CREATE TRIGGER events_no_update BEFORE UPDATE ON events
    BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
  CREATE TRIGGER events_no_delete BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
  `,
  // 2: the registry: who exists, what is attached, and credentials (ARCHITECTURE §3, §6, §12).
  // Not rebuildable from the log on purpose: it holds token hashes, which never go into events
  // (INV-11). Every change to it is also recorded as an event in each affected workspace (INV-8).
  `
  CREATE TABLE humans (
    id         TEXT PRIMARY KEY,
    address    TEXT NOT NULL UNIQUE,
    is_owner   INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1)),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE workspaces (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL REFERENCES humans (id),
    created_at TEXT NOT NULL
  ) STRICT;

  -- status: active; retired (detached, can be re-attached); revoked (only a human undoes it).
  CREATE TABLE agents (
    id         TEXT PRIMARY KEY,
    address    TEXT NOT NULL UNIQUE,
    vendor     TEXT NOT NULL,
    owner      TEXT NOT NULL REFERENCES humans (id),
    folder     TEXT,
    status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired', 'revoked')),
    created_at TEXT NOT NULL
  ) STRICT;

  -- principal: a hu_ or ag_ id.
  CREATE TABLE members (
    workspace TEXT NOT NULL REFERENCES workspaces (id),
    principal TEXT NOT NULL,
    PRIMARY KEY (workspace, principal)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX members_principal ON members (principal);

  CREATE TABLE attachments (
    id                TEXT PRIMARY KEY,
    agent             TEXT NOT NULL REFERENCES agents (id),
    owner             TEXT NOT NULL REFERENCES humans (id),
    root              TEXT NOT NULL,
    root_key          TEXT NOT NULL,
    vendor            TEXT NOT NULL,
    wake              TEXT NOT NULL CHECK (wake IN ('off', 'direct', 'all')),
    wake_types        TEXT,
    lease_enforcement TEXT NOT NULL CHECK (lease_enforcement IN ('warn', 'block')),
    created_at        TEXT NOT NULL,
    detached_at       TEXT
  ) STRICT;
  CREATE INDEX attachments_root ON attachments (root_key, vendor);

  -- Only hashes (INV-11). A family is one login or attach; rotation stays in the family.
  CREATE TABLE tokens (
    hash       TEXT PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    principal  TEXT NOT NULL,
    family     TEXT NOT NULL,
    status     TEXT NOT NULL CHECK (status IN ('active', 'rotated', 'revoked')),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX tokens_family ON tokens (family);
  CREATE INDEX tokens_principal ON tokens (principal);

  CREATE TABLE sessions (
    id                TEXT PRIMARY KEY,
    agent             TEXT NOT NULL REFERENCES agents (id),
    vendor_session_id TEXT NOT NULL,
    worktree_key      TEXT NOT NULL,
    repo              TEXT,
    worktree          TEXT,
    started_at        TEXT NOT NULL,
    ended_at          TEXT
  ) STRICT;
  CREATE INDEX sessions_open ON sessions (ended_at, worktree_key);

  -- Stable rp_/wt_ ids per canonical path key (ARCHITECTURE §13).
  CREATE TABLE path_ids (
    kind TEXT NOT NULL CHECK (kind IN ('repository', 'worktree')),
    key  TEXT NOT NULL,
    id   TEXT NOT NULL UNIQUE,
    PRIMARY KEY (kind, key)
  ) STRICT, WITHOUT ROWID;
  `,
  // 3: numbered sessions (MESSAGE_SPEC §1.1): each window of an agent gets a label such as
  // claude@api-1, numbered per tool, machine and folder.
  `
  ALTER TABLE sessions ADD COLUMN label TEXT;
  ALTER TABLE sessions ADD COLUMN machine TEXT;
  ALTER TABLE sessions ADD COLUMN label_group TEXT;
  CREATE INDEX sessions_label ON sessions (ended_at, label_group);
  `,
  // 4: the window's folder as shown in messages (home folder as ~, so usernames don't travel).
  `
  ALTER TABLE sessions ADD COLUMN display_root TEXT;
  `,
  // 5: session pairing (DECISIONS D-20, PAIRING.md). A session that ran /quorum-id has its own
  // agent and a permanent Quorum ID; each link between two sessions is a workspace of two members
  // (for a session on another laptop: a "mirror" agent that stands for it here); servers send each
  // other link changes and messages through the relay, queued until delivered.
  `
  CREATE TABLE quorum_ids (
    id                TEXT PRIMARY KEY,
    salt              TEXT NOT NULL,
    agent             TEXT NOT NULL UNIQUE REFERENCES agents (id),
    vendor            TEXT NOT NULL,
    vendor_session_id TEXT NOT NULL,
    root              TEXT NOT NULL,
    created_at        TEXT NOT NULL,
    UNIQUE (vendor, vendor_session_id)
  ) STRICT;
  -- One row per side: state is this side's view (requested: we asked; pending: they asked us).
  CREATE TABLE links (
    local          TEXT NOT NULL REFERENCES quorum_ids (id),
    remote         TEXT NOT NULL,
    remote_home    TEXT NOT NULL,
    remote_salt    TEXT NOT NULL,
    remote_tool    TEXT NOT NULL,
    remote_machine TEXT NOT NULL,
    remote_path    TEXT NOT NULL,
    remote_label   TEXT NOT NULL,
    state          TEXT NOT NULL CHECK (state IN ('requested', 'pending', 'linked')),
    workspace      TEXT,
    remote_agent   TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    PRIMARY KEY (local, remote)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX links_workspace ON links (workspace);
  CREATE TABLE link_blocks (
    local      TEXT NOT NULL,
    remote     TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (local, remote)
  ) STRICT, WITHOUT ROWID;
  -- Mirror agents stand for sessions on other laptops: no tokens, never sign in.
  ALTER TABLE agents ADD COLUMN mirror_of TEXT;
  CREATE TABLE federation_outbox (
    id          TEXT PRIMARY KEY,
    remote_home TEXT NOT NULL,
    kind        TEXT NOT NULL,
    payload     TEXT NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    next_at     TEXT NOT NULL,
    created_at  TEXT NOT NULL
  ) STRICT;
  CREATE INDEX federation_outbox_due ON federation_outbox (next_at);
  `,
  // 6: retired public IDs and compare-and-swap rotation retry receipts. Agent identity and
  // historical workspace memberships are unchanged; an old ID never becomes live again.
  `
  CREATE TABLE quorum_id_rotations (
    previous_id TEXT PRIMARY KEY,
    agent       TEXT NOT NULL REFERENCES agents (id),
    next_id     TEXT NOT NULL,
    detached    TEXT NOT NULL,
    rotated_at  TEXT NOT NULL
  ) STRICT;
  CREATE INDEX quorum_id_rotations_agent ON quorum_id_rotations (agent);
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** Where the copy taken before upgrading `file` to `version` is kept. */
export const preMigrationCopy = (file: string, version: number): string =>
  `${file}.pre-v${String(version)}`;

/**
 * Before upgrading an existing database, keep a consistent copy of it next to it (blueprint
 * M1-5): a migration that goes wrong, or a newer Quorum that has to be rolled back, then costs no
 * data. An earlier copy for the same target version is kept as it is: it is the older state.
 * Owner-only like the database itself (INV-25; on Windows the data directory's ACL applies).
 */
const copyBeforeMigrating = (db: Db, file: string, version: number): void => {
  if (file === '' || file === ':memory:' || file.startsWith('file:')) return;
  const copy = preMigrationCopy(file, version);
  if (existsSync(copy)) return;
  db.prepare('VACUUM INTO ?').run(copy);
  if (process.platform !== 'win32') chmodSync(copy, 0o600);
};

const migrate = (db: Db, file: string): void => {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > SCHEMA_VERSION) {
    // Fail closed: never run against a database written by a newer Quorum.
    throw new Error(
      `the database schema is version ${String(current)}, newer than this Quorum supports (${String(SCHEMA_VERSION)}). Upgrade Quorum.`,
    );
  }
  if (current > 0 && current < SCHEMA_VERSION) copyBeforeMigrating(db, file, SCHEMA_VERSION);
  for (let version = current; version < SCHEMA_VERSION; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version] ?? '');
      db.pragma(`user_version = ${String(version + 1)}`);
    })();
  }
};

/**
 * Open (or create) a Quorum database. WAL with synchronous=FULL: a committed event survives
 * a crash or power loss, and readers never block the single writer.
 */
export const openDatabase = (file: string): Db => {
  // better-sqlite3 13 uses Node-API 10. Older 22.x/23.x can crash during native registration
  // rather than throw; guard here too for callers that do not use the CLI entry point.
  if (Number(process.versions.napi ?? 0) < 10)
    throw new Error(
      `Quorum SQLite requires Node-API 10 (Node 22.14+, 23.6+, or newer); found Node ${process.versions.node}.`,
    );
  const db = new Database(file);
  try {
    // First, so every step below (switching to WAL included) waits for another connection's
    // lock instead of failing at once.
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = ON');
    migrate(db, file);
    return db;
  } catch (error) {
    db.close(); // don't leak the file handle when refusing to open
    throw error;
  }
};
