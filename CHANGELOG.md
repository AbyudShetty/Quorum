# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project will use [Semantic Versioning](https://semver.org/) from its first release.

## [Unreleased]

### Added

- Human-only `/quorum-rotate` in Claude Code and `$quorum-rotate` in Codex; `/quorum-id` keeps
  showing the current ID. Rotation retires the old ID, removes links and pending requests,
  preserves history, blocks, credentials and the vendor window, and requires fresh consent.
  API schema revision `1.1.0-draft`, OpenAPI route, migration 6 and durable expected-ID receipts
  make concurrent/lost-response retries safe. The hook repairs stale saved IDs from the server.
  Tests cover real/fake contracts, authorization, rollback, restart, queue races and both vendors.
  Security: INV-7/8/11/12/20/25/30/34. See `docs/rfcs/ID_ROTATION.md`.

- `docs/INVARIANT_TESTS.md`: which tests name each security invariant, with the invariants that
  wait for a later phase marked (audit V15). `tests/repo/invariant-index.test.ts` keeps it in step
  with `THREAT_MODEL.md` and checks every named test file exists. No invariant changed.
- `docs/PHASE_1B_STEP7_INVENTORY.md`: every `quorum` command with its pairing replacement and a
  keep/remove proposal for Phase 1b step 7, for Abyud to confirm after the exit run.
- Draft RFC `docs/rfcs/PAIRING_SIGNING_WORDING.md` (audit V12): `PAIRING.md` says server-to-server
  requests are signed; they are authenticated by mutual TLS. Wording only, for both maintainers.
- Draft RFC `docs/rfcs/LINK_SEND_OUTBOX.md` (blueprint M1-8): an optional client id on
  `/v1/links/send` so pairing `quorum_send` can queue offline and retry without duplicates. Not
  implemented; needs both maintainers (TEAM_PLAN §5.3).

- Before upgrading an existing database to a newer schema, the server keeps a consistent copy
  next to it (`quorum.db.pre-v<N>`, SQLite `VACUUM INTO`, owner-only; blueprint M1-5). A failed
  migration or a rollback to the older Quorum then costs no data. A new database is not copied,
  and an existing copy for the same version is never replaced. Security: INV-8 (history kept),
  INV-25 (owner-only).

### Changed

- The server's 2,686-line service file is split for size (audit V9) into three layers:
  `service/quorum-core.ts` (plumbing, tokens, sign-in, join codes, workspaces, attachments),
  `service/quorum-base.ts` (sessions, messages, presence) and `service/quorum.ts` (`Quorum`, session
  pairing). `quorum.ts` still exports the same names, so no caller changed.
  No behaviour change; the full suite passes unchanged. Constants and helpers used only inside
  their own file are no longer exported (server, CLI, local, adapter-mcp).
- `npm run format` and `format:check` skip `testing/` while scanning (`"!testing/**"`): a probe
  folder left there with an owner-only ACL made `npm run check` fail with EPERM before any check
  ran. `.rederive/` (local tool output) is ignored too.

### Fixed

- Security updates for the CI audit (`npm audit --audit-level=high`, 15 findings, 2 critical):
  runtime `ws` 8.23.4 (pong memory exhaustion), `hono` 4.13.28 and `@hono/node-server` 2.2.0
  (MCP SDK), `cross-spawn` 7.1.2 (Windows command injection; MCP SDK), `semver` 7.8.6 (Fastify);
  development `vite` 8.4.6 (dev-server code execution). The scoped minimatch override moves from
  11.0.4 to 11.0.28 (three advisories); same major, same APIs. No direct dependency added; the
  only new transitive package is Vite's `napi-windows-process-start-time` (Vite maintainer).
  `npm run check` passes; the audit reports 0 vulnerabilities.

- Mail is no longer lost when a hook is killed before its output is shown (audit V1). Hooks, the
  idle watcher and the Codex waker collect mail without acknowledging it and hand the caller an
  `acknowledge` step: the CLI runs it after printing (once its output has left the process, as
  pipes can be asynchronous on Windows), the Codex waker after the turn has started.
  A hook killed before then leaves the mail unread, so the next hook offers it again
  (at-least-once; a repeat is possible, a loss is not). Tests cover a killed hook, a repeated offer
  and the acknowledged state. `quorum_inbox` (both MCP servers) now marks mail read only after the transport has written the reply carrying it; a JSON-RPC error or failed write leaves the mail unread, and a pairing read that fails part-way no longer marks earlier link workspaces read.
  `quorum serve` accepts `openRequestsPerMinute` for tests (default unchanged, 120).
  Security: INV-20 (nothing lost), INV-9 unchanged (framing).
- A message too long for a hook to show is no longer marked read. The hook shows its start with a
  note to read it with `quorum_inbox`, which, before this fix, could not return it (it had been
  acknowledged), so the rest of the text was unreachable. It now stays unread until
  `quorum_inbox` returns it whole; nothing after it is acknowledged past it. Security: INV-20.
- Hook state is no longer lost when hooks of one attachment save at once (audit V11). A save
  re-reads the state file under a file lock and writes only the fields this process changed since
  it loaded it, so a window or session another hook added in the meantime survives; the heartbeat
  time never moves backwards. Tests cover a stale copy, eight parallel saves and the field merge.
  No caller changes. Security: INV-25 unchanged (private data directory).
- Windows hook process lifetime: the long-lived MCP process now starts and recovers the local
  home; short-lived vendor hooks wait for readiness without spawning detached descendants that
  managed command runners may keep waiting for. Explicit `quorum stop` pauses background recovery
  until a foreground command/hook requests readiness, and late background starters honor it.
  Registered Codex windows are no longer discarded when a hook's short-lived shell parent exits;
  actual daemon thread state still controls idle wakes. Process-level tests cover MCP-owned cold
  startup, independent hook exit, stop/resume, paused starters and cold hooks without an MCP owner.
  No timeout increase, approval bypass, protocol change or plaintext credential fallback
  (INV-10/22/24/25/29/34).
- Prevent MCP wake scans from exhausting the local server's unauthenticated request quota:
  reuse verified clients separately for each attachment/window and pinned remote target, serialize
  wake scans, and retire watchers absent from registered state. HTTP 429 health checks honor a bounded
  Retry-After cooldown and never spawn replacement servers; throttled identity checks report
  `rate.limited` rather than a false identity failure. `quorum stop` still verifies identity before
  signalling and retains discovery on throttling. Quotas, session proofs and pinned-key checks
  remain enforced (INV-7/23/24/34).
- Windows readiness: honor `CODEX_HOME` and `CLAUDE_CONFIG_DIR` during setup/uninstall, preserve
  UTF-8 BOM JSON settings, and refuse to treat permission/read errors as missing files. Setup
  revision 6 records the active profile, invalidates stale success before upgrades, retries partial
  installs and secures its data directory before writing state. Explicit incomplete setup exits
  unsuccessfully while quiet npm installation stays recoverable (INV-25).
- Add read-only `quorum doctor [--offline]` checks for the runtime, selected launcher, private
  data directory, active vendor configuration, setup receipt, credential-store availability and
  relay HTTP/WebSocket reachability. Credential values and raw keychain errors are not displayed;
  diagnostics do not change settings, start a home, register an ID or relax TLS. Live vendor
  trust, encrypted peer pairing and approval behavior still require the exit run.
- Bound Windows test-worker concurrency to available CPU capacity (at most four), avoiding
  filesystem/native-addon/ACL-process contention across the full suite without changing timeouts
  or security assertions.

- Runtime/platform compatibility: accept Node 22.14+, 23.6+ and newer majors, refresh vendor
  hooks when a Node version manager changes the executable path, and run automatic setup on a
  bare `quorum` invocation when install scripts were disabled. Older runtimes receive a clear
  minimum-version message before native dependencies load. Tests reproduced an upstream SQLite
  crash on Node 22.12 (Node-API 9); CLI and database guards require Node-API 10 rather than
  loading an incompatible native binding. Packaged tests cover CLI/native
  startup, isolated first-use setup and TLS federation between separate Node processes, including
  consent, messages, rotation, history and blocks. CI covers Windows, Linux and macOS with Node
  22–27, including the available Node 27 prerelease. No wire/protocol or credential-storage change.
- Abandoned tool-proof cleanup uses bounded parallel file checks while holding the mint lock,
  preventing serial filesystem scans from exhausting Windows hook deadlines at quota. Expiry,
  malformed-record handling, one-use consumption and the 1024-proof limit remain enforced;
  a regression checks two concurrent calls competing for the last slot (INV-7/12/25/34).

- Dependency audit findings: refresh compatible lockfile versions of body-parser, fast-uri,
  Fastify, ip-address, qs, Vite and Zod. Scope patched minimatch 11 overrides to ESLint,
  `@eslint/config-array` and `@typescript-eslint/typescript-estree`; their glob call sites use
  APIs retained by minimatch 11, which supports the Node 22/24 runtime matrix. Keep the current
  ESLint toolchain, install-script restrictions and CI audit threshold; no forced downgrade or
  advisory suppression. No direct dependency is added; minimatch 11 brings its maintainer's
  `@isaacs/nonrecursive-glob-match` transitive helper (BlueOak-1.0.0), replacing recursive glob
  matching. Registry signature and attestation checks apply to the updated tree.
  Packaged minimums also require patched Fastify `^5.12.8` and Zod `^4.6.7` for fresh installs.

- Pairing MCP tools bind each invocation to the exact joined vendor session using a one-use,
  argument-bound PreToolUse proof. Global last-active/PID identity fallbacks are removed; unjoined
  windows and unsupported hooks fail closed. Setup revision 6 installs the binding hooks and
  the seventh human command, rotation.
- Concurrent pairing-state updates and duplicate joins are serialized. Named file locks use
  PID/token ownership and guarded crash recovery rather than evicting live holders by age.
  Malformed pairing state is preserved and refused (INV-7/12/25/29/34).
- Both relay fronts reject malformed encoded lookup IDs without crashing. The hosted Worker
  enforces per-address lookup and WebSocket admission limits across isolates with Retry-After
  headers (INV-15). Packaged instructions now describe session pairing; final manual exit checks
  and the ID-rotation RFC are documented.
- A pairing lookup or delivery finishing late no longer undoes a newer block/detach or deletes
  a newly approved link after an older refusal. Refused-request cleanup is recorded in the event
  log, and queued link/unlink operations retain their ordering.
- Release packaging excludes stale compiled modules left by deleted or moved TypeScript sources,
  so a developer laptop does not ship extra obsolete code compared with a clean build.

### Fixed

- Phase 1b server pairing authorization: a remote requester cannot approve its own pending request;
  detached links cannot send through the ordinary workspace API; existing session identities require
  the original owner and folder; revoked local and mirror agents cannot resume federation. Ambiguous
  peer aliases are refused and federated messages obey per-agent limits (INV-7/12/13/15/30/34).
- Cross-machine sends commit the local message and delivery queue together. Federation keeps each
  destination in order through retries, shares concurrent attempts, and settles active sends before
  closing storage (INV-8/20/34). A server joined after startup stays up under the default idle policy;
  relay shutdown releases connections and stalled TLS handshakes time out (INV-15/33). Regression
  tests and review notes: `docs/PHASE_1B_HARDENING.md`; Track B follow-ups are drafted separately.

### Added (Phase 1b)

- **`docs/NETWORKING_PROPOSAL.md` (D-5, proposal only):** layered transport (same network, hole punching, relay), signed address records for re-pairing, the terms of the free tunnel services, the spike plan and a monitoring plan for the hosted relay. Nothing is decided and no code changes.

- **Link requests answered in a dialog (D-21):**
  - When a session is asked to link, Quorum's new `quorum_requests` tool opens an MCP elicitation dialog that only the person answers ("… wants to link with this session": Not now / Allow / Block), and the agent is told to call it.
  - The default is Not now: a dialog declined, dismissed, timed out or accepted without a choice (Codex's bypass mode) links nothing. INV-34 is amended accordingly.
  - People get 10 minutes to answer; Codex is set up with `tool_timeout_sec = 600` for Quorum.
  - Typing `/quorum-allow` still works.
- **Idle sessions now wake for link requests and new links** (seen live: "Hii!" did not wake the Claude session that had just linked):
  - Claude Code's watcher also starts next to every `/quorum-*` command. A command runs no turn, so before this no watcher started.
  - It re-reads the session's links every 2 s, so mail on a link made after it started wakes the session too.
  - It wakes the session when someone asks to link. Codex's waker does the same for its windows.
  - Request wakes are capped at 5 per session per hour and never happen with wake mode off; the request still shows at the next prompt.
- `quorum setup` has a revision number: an updated Quorum runs it again by itself, at its first `quorum` command.
- Pairing commands on a laptop used for the earlier tests (seen live: `$quorum-attach` in Codex on a second laptop showed only "hook timed out after 60s"):
  - They now always use this laptop's own server. A sign-in to another machine's server, left by `quorum login <link>`, is dropped.
  - A command that takes longer than 40 s answers that it stopped, and names the step it was on (`sign-in`, `create-id`, `register-window`, `request-link` …).
  - Each command's steps and timings go to `<data>/hooks/commands.log`, next to `errors.log`. Only step names and errors are written there, never tokens or mail.
  - An unexpected error is shown, with where to find the log.
- **The pairing commands and set-up (D-20 steps 5–6):** Quorum's hooks now run at user level in every Claude Code and Codex session (`quorum hook <vendor> <event>` without `--attachment`): `/quorum-id`, `/quorum-attach <id>`, `/quorum-allow [id]`, `/quorum-detach [id]`, `/quorum-block <id>`, `/quorum-export` (Codex: `$quorum-…`) are done by the hook and blocked before the model runs; sessions that never ran one return at once. Paired sessions get mail, wakes and "wants to link" notices; `quorum mcp --vendor <v>` serves the tools for whichever paired session calls (Codex: idle wake per paired session). `quorum setup` writes the user-level hooks, MCP server, commands (`~/.claude/commands`, `~/.codex/skills`), deny rules and tool permission, and removes per-folder config of earlier `attach`/`join` runs; run by `npm install -g` (postinstall) or the first `quorum` command. `quorum uninstall` reverses it. The server keeps a fresh local sign-in code available, so a pairing command can sign its person in at any time (THREAT_MODEL residual 7 updated). Tests: commands as both vendors send them, request notices, mail, export, detach, set-up and uninstall against a scratch home.
- **Session pairing, server side (D-20 step 4):** `POST /v1/quorum-ids` gives a session its own agent and permanent ID; `/v1/links` (list, request, `allow`, `detach`, `block`, `send`, `export` as Markdown); server to server through the relay at `/v1/federation/{link,accept,unlink,message}`, the caller proven by its TLS client key (mutual TLS added to the relay transport) and allowed to speak only for sessions derived from that key (new INV-34). Each link is a two-member workspace (a mirror agent stands for a session on another laptop); changes and messages for another laptop wait in a durable outbox and are retried until delivered. The server joins the relay by itself once a session has an ID. Schemas, OpenAPI (`pairing`, `federation` tags), migration 5. Tests: two real servers and a relay through request, allow, messages both ways, blocking, a laptop that is off, detaching, export, same-laptop pairs, and server-to-server refusals.
- **Quorum IDs and the relay's phone book (D-20 step 3):** `QRM-XXXX-XXXX-XXXX` IDs derived from a laptop's key (`@quorum/core` `newQuorumId`, `parseQuorumId` forgiving case, dashes and look-alike letters). A home registers its IDs with the relay over its proven control connection; the relay keeps only IDs derived from that home's key (Node relay: a JSON file in the data folder; Cloudflare: one Durable Object per ID, `wrangler.toml` migration v2) and answers `GET /v1/lookup/<id>`, rate-limited. `lookupQuorumId` (server) recomputes the ID from the answer, so a relay pointing an ID elsewhere is refused. Tests: derivation, relay registration and lookups (Node and worker glue), persistence, a lying relay.
- **Session pairing designed (D-20, [docs/PAIRING.md](docs/PAIRING.md)):** sessions join and link with commands typed in Claude Code (`/quorum-id`, `/quorum-attach <id>`, …) and Codex (`$quorum-…`), approved by the other person; every laptop runs its own server and servers link through the relay; replaces invite/join. Verified live that both vendors let a hook catch and block a typed command before the model runs. Plan Phase 1b exit replaced. Being built.
- **The relay (D-18):** machines on different networks connect with no VPN, port or tunnel. `quorum invite` on the home machine (turns on remote access through the relay the first time, confirmed at the terminal, INV-30) prints one `quorum join "quorum://<relay>/<key>#k=…&j=…"` line for the other machine. The home server connects out to the relay and proves its key; other machines reach it with `quorumFetch`, which runs TLS 1.3 to the home server's own key inside the relay connection and checks it against the invite before sending anything (new INV-33). New package `@quorum/relay` (pairing logic on Web Crypto; Node server for `quorum relay`, one new dependency `ws`; a Cloudflare Worker with a Durable Object per home for the free hosted relay, the default: `wss://quorum-relay.abyud.workers.dev`). `quorum remote enable [--relay wss://…]` (the relay is the default; `--public-url` keeps Tailscale/Cloudflare). Tests: relay routing and proofs, the worker glue, and an end-to-end run where a recording proxy shows the relay never sees messages, tokens or join codes, and a relay pretending to be the home gets no byte of the request.
- **Asking before mail is read (D-18):** a session that starts or resumes with mail waiting shows the person the count and senders and holds the mail until they say yes ("yes", "show them"); hooks, idle wakes (Claude watcher, Codex waker) and `quorum_inbox` deliver nothing meanwhile, and new mail is counted ("3 (earlier) + 1 (new) messages waiting"). After a yes, mail flows for the rest of the session.
- Plan widened for an easy setup (D-18, abyud): `npm install -g @quorumhq/quorum` instead of cloning and building, a free end-to-end-encrypted relay as the default way to connect machines (Tailscale and Cloudflare Tunnel become alternatives, settling D-5), and asking before mail waiting for a session is read. Name decided (D-1). While abhijna is away abyud decides alone and the track split is on hold (D-19). Plan §2, §4.8, §5, §7, §9, §10, §13, §14, §16; PHASE_1B.md, DECISIONS, AGENTS.md, TEAM_PLAN.
- `quorum hook` never fails the agent, even on an unexpected error (seen as "hook exited with code 1" in Codex 0.162 on a second laptop): it exits 0 and appends the error to `<data>/hooks/errors.log`. Usage errors in the vendor config still exit 64.
- Tidier repository root: `vitest.config.ts` moved to `config/` (`npm test` passes `--config`; run single files with `npm test -- <path>`), and `.dockerignore` moved next to the fleet Dockerfile as `deploy/fleet/Dockerfile.dockerignore` (BuildKit). README rewritten for the current state (quick start, status, all documents); AGENTS.md now points at the latest phase file.
- Joining from another machine (steps 2–5): server links (`https://host#k=<key fingerprint>`, printed by `quorum remote status`), join codes (`quorum join-code`: `&j=qrm_jc_…`, single use, 10 minutes) and `quorum join "<code>" --vendor <v>`, which checks the server key against the fingerprint before sending anything (INV-24), asks for confirmation (INV-30) and attaches the folder to that server; the agent is named after the joining machine, its attachment remembers the server and pinned key, and the CLI, hooks and MCP server connect there. Human device sign-in: `quorum login <server link>` shows a code, `quorum login approve <code>` (confirmed) lets it collect the tokens once. API: `POST /v1/join-codes`, `/v1/join`, `/v1/auth/device`, `/device/approve`, `/device/token` with schemas (`joinCode*`, `joinRequest`, `device*`); core `serverFingerprint`, `formatServerLink`, `parseServerLink` and the `qrm_dc_` token kind (secret scanner too). Folder keys of other machines carry the machine name. Guide: `docs/REMOTE_SETUP.md` (Tailscale and Cloudflare Tunnel). Tests: `packages/cli/test/two-machines.test.ts` and server tests.
- Remote access through an HTTPS front end (ARCHITECTURE §8.3, step 1 of Phase 1b): `quorum remote enable --public-url https://… [--port <n>]`, `disable`, `status`. The server keeps listening on loopback only; `tailscale serve --bg <port>` or `cloudflared tunnel --url http://127.0.0.1:<port>` carries other machines' requests to it, so traffic between machines is always encrypted (INV-22). Settings live in `<data>/local/remote.json` (`@quorum/local`); with remote access on the server listens on the fixed port (default 7420) and never shuts down when idle. Requests to the public name or forwarded by the front end count as remote: tokens required (INV-23), rate limits per forwarded client, no local bootstrap sign-in; the public name is accepted by the Host and Origin checks (INV-26). Enabling is confirmed at a terminal.

### Added (Phase 1)

- `docs/PHASE_1.md`: Phase 1 exit criteria met on 2026-10-11 (exit run by abyud; abhijna to confirm), with the evidence for each criterion and what is carried forward.
- Phase 1 security review fixes:
  - INV-30: `quorum attach` and `quorum worktree` ask the person to confirm at a terminal; without one (an agent's shell, a pipe) they refuse, and there is no flag to skip it.
  - THREAT_MODEL §6 item 7(b) is now true: `attach` adds `Read`/`Edit` deny rules for the Quorum data directory to Claude Code's `.claude/settings.local.json`; `detach` removes them.
  - INV-28: a session (compared by real path in local mode, so 8.3 short names and junctions match) must lie inside its agent's attached folder (`session.outside_attachment`), so an agent cannot raise or dodge shared-working-tree warnings elsewhere; a claimed `display_root` is used only when it names the same folder.
  - INV-10: the wording now lists all four places that can start a process, and a conformance test pins that list.
  - CLI: unknown or malformed options are usage errors (exit 64), not crashes.
- `quorum export --out <file>` writes the log as UTF-8 itself, and `quorum verify` also reads UTF-16 and BOM-prefixed files (Windows PowerShell 5.1 re-encodes `>` redirects as UTF-16, which made an intact log fail). Both take the human's only workspace when `--workspace` is left out.
- Web timeline redesign: windows and senders named as the agents see them (`codex - C:projweb - 10`, recipients `claude - api - 10` or `everyone`), an avatar per tool, local times grouped under Today / Yesterday, a labelled workspace switcher and a live indicator; message ids, threads and raw JSON fold away under "details". CLI commands that take `--attachment` now default to the attachment of the current folder or its nearest attached parent (ARCHITECTURE §12).
- `quorum ui` (ARCHITECTURE §6, §7): prints a one-time link (single use, 60 s) to the read-only timeline, which the local server now serves at its root behind its Host check (INV-26). `POST /v1/auth/ui-link` (humans only, `uiLink` schema) issues the code (`qrm_ul_…`); `GET /login` spends it and sets the `quorum_ui` session cookie (`qrm_us_…`, 12 h, `HttpOnly; Secure; SameSite=Strict`, INV-21). Both token kinds are caught by the secret scanner (INV-14). `@quorum/server` now depends on `@quorum/web`.
- `quorum worktree [--attachment <at_id>] [--agent <name>]` (ARCHITECTURE §13): creates `../<repo>-<agent>` on branch `quorum/<agent>` with `git worktree add` and moves the attachment there under the same agent name (same address, inbox and history). The git call lives in `@quorum/local` (`addGitWorktree`: absolute paths, `quorum/` branches only, no shell); INV-10 now names it as the second process the CLI can start, only from the human's command.
- Neat messages and window fixes from the second live run (D-17 update, MESSAGE_SPEC §1.1, §8; INV-9 amended):
  - A window is shown as `claude - C:\proj\api - 1` (`<tool>[@<machine>] - <path> - <n>`) and a message as that sender line ending in `:`, a blank line, then the message (every line indented two spaces, so a message cannot forge a sender line). The path is in full on the same machine and with the home folder as `~` elsewhere (`from_session.path`, `display_root` on session create, migration 4).
  - Wakes show the person only the neat form: Claude Code's turn continuation through `systemMessage` (the agent reads the framed copy in `reason`), Claude Code's idle wake by asking the agent to show the mail first (Claude Code shows a background hook's output to the agent only), and Codex's idle wake the same way: the framed mail goes into the thread's history (`thread/inject_items`, role `user`) and the turn starts with no user input, so mail never appears in the person's prompt box in either tool (that look stays the human's). The agent reads the framed copy, and every session is told such lines are data from others.
  - `quorum_send` accepts the sender as shown (and `name@machine`, `abyud (human)`), so a reply works the first time.
  - Mail sent to a window's label now counts as direct and wakes it.
  - A new window (or `/clear`) starts reading where the agent's windows got to: no old mail again, while mail no window read still arrives. The server records the starting point as an acknowledgement of the new window.
  - Window numbers count up and are never reused: `/clear` gives the next number; a resumed conversation keeps its own.
  - Codex: one `quorum mcp` serves every Codex window (Codex runs MCP servers in its shared daemon, found in the live run). It no longer registers a session of its own (no more duplicate windows), speaks for each tool call as the window used last, and its waker wakes each idle window for its own mail and keeps open windows alive. `QuorumClient.asSession` runs calls as one window without disturbing others.
  - A new Claude Code window can be woken before its first prompt: the idle watcher also starts with the session, and waits until the window is registered (never waking as the whole agent). `quorum attach --update <at_id>` with no other flags rewrites a folder's hooks and MCP config to the current version.
  - `quorum mcp` follows its window (a new session after `/clear`; Codex's late session-start hook now takes over the session `quorum mcp` registered instead of opening a second one), so wakes reach the right window.
  - The Codex waker no longer asks for a wake at start (that could use up the grant for waiting mail).
  - Private files (hook state, discovery) are replaced safely on Windows while another process reads them: a refused rename is retried briefly instead of the write being lost.
- Windows are addressable (D-17, MESSAGE_SPEC §1.1): every live session gets a label such as `claude@api-1` (`<tool>@<folder>-<n>`; `claude@<machine>-api-1` from another machine). The server stamps the sending window on each message (`from_session`, verified like `from`, INV-7), resolves labels in `to` so a reply reaches that window only (`delivered_to`, `to_sessions`), and keeps read positions, wakes and streams per window (`Quorum-Session` header). `quorum mcp` adopts the session its window's hooks registered (same vendor process), so tools, hooks and idle wake speak as one window, and the Codex waker wakes exactly that window. Migration 3 adds the label columns. Deliveries now read `from claude@api-1: message` inside one compact nonce frame (MESSAGE_SPEC §8, INV-9): later lines indented and control characters removed so a body cannot forge a sender line; `quorum_inbox` keeps the detailed frame and shows the window.
- Idle wake for Codex: `@quorum/codex-bridge` (a client for Codex 0.160's shared local app-server daemon, reached through `codex app-server proxy`; no dependency, fixed command, `turn/start` never carries sandbox or approval settings) and `startCodexWaker`, run by `quorum mcp` for Codex attachments. On mail the server allows (INV-29) it starts one turn in an idle Codex session, headed as coming from Quorum, not the human, with the framed mail; busy sessions keep getting mail through hooks. Off switch `QUORUM_CODEX_IDLE_WAKE=off`. The server grants at most one wake per message per agent (kept across restarts), so two Codex windows, or Claude's Stop hook and its watcher, never wake twice for one message. Spike and threat-model row added. Wakes now work both ways: Claude Code ↔ Codex, and any pair.
- Idle wake for Claude Code: `quorum hook claude-code watch`, installed by `attach` as a second `Stop` hook with `asyncRewake`. It holds the live stream open and, when the server grants a wake for new mail (INV-29), prints the framed mail and exits 2 to wake the idle session; it stands down when wake mode is off, when replaced (newer watcher, new prompt, session end) or after 8 hours. `QuorumClient.stream` (SSE with resume) added for it. Tested against the real server.
- First live run on Windows (Claude Code ↔ Codex through the real local server): MCP tools, hook delivery, replies and server-granted mid-turn continuation all worked; results in ADAPTER_CONTRACT §9. Fixes from the run: exec-form launches use Node plus the CLI path (npm shims need a shell on Windows); `attach` writes Claude Code's `.mcp.json` (pre-approved) instead of printing a command PowerShell mangles; `quorum_send` accepts plain `text` for notes; `quorum mcp` ends its session and says offline when the vendor closes it.
- `@quorum/adapter-hooks` and `quorum hook <claude-code|codex> <event>`: Claude Code and Codex hooks for session start (session with the real vendor id, presence, introduction, unread mail), prompts and tool calls (new mail as `additionalContext`, framed, acknowledged after framing, long mail in parts), stop (continues the turn only when the server grants a wake, never twice in a row) and session end (offline and session closed at once). Never fails the agent; warns the human if the identity check fails. Tested against the real server.
- Server-decided wakes (INV-29): `POST /v1/workspaces/{ws}/wake` (agents) with the `wakeRequest`/`wakeDecision` schemas. The server applies the wake mode, `wake_types`, hourly budget and agent-only-loop pause; grants are `wake.granted` events, replayed at start so a restart never refills the budget. Core `WakeGovernor.recordWake`. Contract case for both servers; the fake server answers too.
- `quorum attach` writes the vendor configuration (Claude Code MCP server in `.mcp.json`, pre-approved, and hooks in `.claude/settings.local.json`; Codex hooks and MCP table in `.codex/`), merging with existing settings and keeping every file out of git via `.git/info/exclude`; `detach` removes exactly those entries; `--no-config` prints instead. The INV-10 conformance scan now covers `adapter-hooks` too.
- `@quorum/server` (Track A), the `/v1` API: every operation in `openapi.v1.json` on Fastify and SQLite. Registry changes and their events commit in one transaction (INV-8); tokens are stored as hashes, rotate, and reuse of a rotated refresh token revokes the family (INV-11); owner sign-in with the bootstrap code; attach with canonical roots, the data directory refused however it is spelled (INV-25), and stable agent identity across detach and re-attach (D-12); sessions with `shared_worktree` notices from `system:quorum` to every agent in the working tree (INV-28); presence from heartbeats (online/offline transitions recorded); revocation and detach close streams at once (INV-13); unknown recipients rejected; rate limits per agent and for requests without a token (INV-15, INV-23). Passes the shared contract suite. New dependency: `fastify` (MIT), planned in ARCHITECTURE §11.
- Local mode end to end: `startLocalServer` (private data directory, start lock, loopback only, discovery file, bootstrap code, idle shutdown) and auto-start: CLI commands start the server in the background when none is running. The spawn lives in `@quorum/server` with a fixed command line, so the CLI and adapter sources still cannot start processes (INV-10).
- CLI: `quorum serve --local`, `quorum stop` (signals only a process that passed the identity check, then removes its leftover files) and `quorum workspace create|list`; `login` starts the server first. IC2 test: the CLI and the adapter client against the real server (login, workspace, attach two vendors, send, framed inbox, shared-worktree notices, export and verify, stop).
- Contract suite: cases for the bootstrap sign-in, attachment PATCH and DELETE, the inbox default, folder and presence, sessions and shared-worktree notices, using optional target hooks (`makeFolder`, `bootstrap`, `advanceClock`). The fake server now sends `shared_worktree` notices too. Core gained `systemNotice` and the `rate_limited` error kind.
- Contract answers to the adapter contract's six open questions (Track A half, all additive; the fake server and Track B code keep working unchanged):
  - `POST /v1/auth/local-bootstrap` and the `localBootstrapRequest`/`localBootstrapResponse`/`localBootstrapFile` schemas: in local mode the server writes a single-use, 10-minute `qrm_bc_` code into `<data>/local/bootstrap.json` on each start; the CLI exchanges it for the owner human's tokens. Core gained the `bootstrap` token kind (also caught by the secret scanner, INV-14) and `decideBootstrap`; the server gained `LocalBootstrap` (only the hash in memory, file removed once spent or expired, two simultaneous exchanges cannot both succeed).
  - `PATCH /v1/attachments/{attachment}` (humans only) with `attachmentUpdate`, and a standalone `attachment` schema.
  - `GET …/inbox`: an omitted `after` now starts after the caller's last acknowledged `seq`.
  - Agent list entries may carry `folder` (folder name only, never a path).
  - Heartbeat interval: every 30 s, offline after 90 s, immediate `offline` on a clean session end (MESSAGE_SPEC §5.10).
- `@quorum/local` (Track A): the local-mode files (data directory and Windows ACL lock-down, discovery file, bootstrap code file, start lock) moved out of `@quorum/server` so adapters and the CLI can use them without SQLite. `@quorum/server` re-exports them, so existing imports keep working. No new dependencies.
- `@quorum/fleet` and `deploy/fleet` (Track B): the simulated fleet. N fake agents (same client library as the real adapters) exchange direct messages through a `/v1` server; a summary reports lost, misdelivered and duplicated messages, errors and latency percentiles. Runs in one process, as separate processes, or in Docker Compose via `node deploy/fleet/run.mjs` (replicas claim an index through a shared volume and meet at a start barrier; the report waits for every result and fails on a missing one). Verified in Docker: 50 containers, 999 messages, none lost, p95 100 ms (fake server). The fake server gained `host`/`port` options and a `serve` entry point; `KeychainCredentialStore` now loads the native keychain binding on first use. 13 tests, no new dependencies.
- `@quorum/web` (Track B), first part: the read-only timeline (server-rendered, HTMX polling), with an auto-escaping template, strict CSP and hardening headers on every response, vendored HTMX, light/dark phone-first styles, and a `TimelineSource` that works from the public `/v1` API. 16 tests, including hostile message content in every field. New dependency: `htmx.org` 2.0.11 (0BSD), planned in ARCHITECTURE §11; no templating or UI library was added.
- `tests/conformance/` (Track B): INV-9 (hostile message bodies, nested fields and header fields cannot end or imitate the untrusted frame; nonces are unique) and INV-10 (adapter and CLI sources cannot start processes or evaluate strings; a message carrying a `reproduce` command comes back as text and the tools offer nothing that could run it). 25 tests.
- `tests/e2e/` (Track B): opt-in (`QUORUM_E2E=1`) end-to-end test where real Claude Code reads a peer's message through the real `quorum mcp` server and replies (passes); the Codex version is skipped because `codex exec` cannot approve MCP tool calls. A first S5 latency harness against the fake server (runs by default, loose assertions).
- `@quorum/adapter-mcp` and `@quorum/cli` (Track B), first part: the client library (local-server discovery, identity check before any credential is sent (INV-24), keychain credentials with rotating refresh (INV-11, INV-25), durable outbox (INV-20), untrusted-message framing (INV-9)), the `quorum_send`, `quorum_inbox` and `quorum_status` MCP tools, and the `quorum` commands `status`, `inbox`, `send`, `export`, `verify` and `mcp`. 49 tests against the fake server. New dependencies: `@modelcontextprotocol/sdk` (MIT, official MCP SDK), `@napi-rs/keyring` (MIT, OS keychain), `zod` (MIT, required by the SDK); all three were planned in ARCHITECTURE §11.
- `docs/ADAPTER_CONTRACT.md` (draft, Track B): what adapters promise, delivery and wake behaviour per vendor, and spike results so far (S3 on Claude Code and S4 MCP on Codex verified; S1, S2, S5 and the Codex hook account pending), with six open questions for the contract freeze.
- `tests/fakes/fake-server/` (Track B): an in-memory `/v1` server for building adapters, CLI and web UI before the real endpoints exist. Built on `@quorum/core`, covers every endpoint except artifacts, and passes the `/v1` contract suite on every `npm test` (16 contract tests) plus 4 tests of attach, refresh rotation, revocation and export verification. No new dependencies.
- `@quorum/server` (Track A), first part: SQLite storage (`better-sqlite3`, WAL + synchronous=FULL, versioned migrations, append-only triggers) passing the same EventStore contract as the in-memory store, plus a crash test that kills a writer mid-write; local-mode building blocks: private data directory with a Windows ACL lock-down by SID (INV-25), Ed25519 instance key and hello handshake (INV-24), discovery file, single-server start lock, Host/Origin guard (INV-26). Shared additions: `verifyHello`/`helloMessage` in core and the `localDiscovery` schema (part of the adapter contract).
- `@quorum/core` (Track A), second part: message acceptance (schema, workspace, sender identity INV-7, human-only approval decisions INV-1, token scope INV-12, secret scanning INV-14, idempotency) and the `MessageLog` projection (inbox, threads, acknowledgements, rebuildable from the log); prefixed tokens stored as hashes with refresh-family revocation on reuse (INV-11); agent naming and shared-working-tree detection (INV-28); `WakeGovernor` for wake modes, hourly budget and the agent-only-loop pause (INV-29); `PresenceBook`. 56 new tests.
- `@quorum/core` (Track A), first part: monotonic prefixed ULIDs with injectable clock/randomness; RFC 8785 canonical JSON (no dependency); the per-workspace hash chain with `verifyChain` detecting modified, inserted, deleted, reordered and foreign events plus truncation or full rewrites against client checkpoints (INV-8); JSONL export/import; the `EventStore` port with an append-only `MemoryEventStore`. 52 tests.
- `/v1` API contract: OpenAPI 3.1 document (`openApiDocument`, committed as `packages/schemas/openapi.v1.json`, regenerated with `npm run generate`) covering health, the server identity handshake, token refresh, workspaces, attachments, sessions, messages, inbox/ack, SSE stream, threads, agents, revocation and export; API payload schemas, types and `validateApiPayload`.
- `tests/contract/`: the executable contract every `/v1` implementation must pass (identity handshake signature, tokens on loopback, Host check, idempotency, 400/403/409/413 rules, inbox paging and SSE resume). Runs when `QUORUM_CONTRACT_TARGET` points at an implementation; skipped until one exists. Verified once against a throwaway stub, including a deliberately broken one.

- `@quorum/schemas`: JSON Schemas (draft 2020-12) for the common definitions, all ten message bodies, submitted and delivered envelopes, the error response and `quorum.policy.yaml` v1; matching TypeScript types; validators returning path/rule/message issues; 100 tests covering the spec rules (INV-1, INV-5, INV-6, INV-7, INV-16, INV-27, INV-31, the 96 KiB body limit). New dependency: `ajv` (MIT), already planned in ARCHITECTURE §11.
- Workspace scaffolding: first package `@quorum/schemas` (exports `SPEC_VERSION`), a standard package layout enforced by `tests/repo/packages.test.ts`, `npm run build` (TypeScript project references) in `check` and CI, and a `quorum-source` export condition so typecheck and tests use workspace sources without building. See CONTRIBUTING "Adding a package".

### Changed

- **A peer's folder is cut to 160 characters where it is shown** (link request, wake text, `quorum_requests`, `quorum_status`), through one shared `peerLine`, so a stranger cannot fill a prompt with text.

### Fixed

- **Idle sessions mostly did not wake for mail (seen live, 2026-10-22):** two causes. (1) The watcher kept its "I am the watcher" mark in the shared hook state file, and the Stop hook, which Claude Code runs at the same moment, wrote back its own older copy of that file, erasing the mark; the watcher then stood down within seconds. The mark now has its own file per session (`<data>/hooks/watchers/`). (2) Claude Code enforces a hook's `timeout` on `asyncRewake` hooks, 600 s by default, so a watcher was killed 10 minutes after a turn ended and later mail never woke the session. The watcher's hook entries now have an 8-hour-and-a-minute timeout, matching its own lifetime; `quorum setup` writes it (setup revision 3). A regression test reproduces the erased mark.
- **The person who attached never learned that the other side allowed (seen live, 2026-10-22):** a session now remembers the IDs it asked to link with; when one is linked, an idle session wakes once to say so (Claude Code's watcher, Codex's waker), or the next prompt shows `… accepted your link request`. Not for links the person allowed themselves, and never a wake with wake mode off (INV-29). Pairing state is now read and written in one step per change, so hooks running at once no longer undo each other's marks.

- **Text from another laptop could carry line breaks into an agent's view (INV-9, D-20):** the folder a session shows to another laptop (`path` in a session face and in the link list) was any string up to 4096 characters, and it is shown to the receiving agent and person in the link request, the wake text and the `quorum_requests` dialog before any link exists. The schema now refuses control characters (line breaks, escapes), invisible and direction-changing format characters and line/paragraph separators, so a stranger's request with such a folder is rejected; a laptop replaces them with `?` in its own folder when it sends. Ordinary folders (spaces, accents, Windows paths) are unaffected. `openapi.v1.json` regenerated.
- **Idle-wake watcher could miss mail (Track B):** a watcher that found nothing at start, then opened its stream, never saw mail that arrived in between (the stream does not replay), and a trigger that arrived during a running check joined that check instead of starting a new one. It now re-checks on its first ticks and every few ticks, and runs a check again when a trigger arrived during one. The pairing-commands wake test failed about half the runs before; 0 of 12 after.
- **Two local servers could start at once after a crash (Track A):** when several starters found a lock left by a dead process, one that was slow between reading the stale lock and removing it could remove the fresh lock of the starter that had already replaced it, and both ran. A 25 ms wait-and-recheck hid this, but not under load (the race test failed in about 1 of 5 full test runs). Replacing a stale lock now needs a second lock file, `server.lock.takeover`, and removes the lock only if it still has the content judged stale. A takeover left by a process that died during it is cleared.
- Tests: the full suite failed about half its runs on a 16-thread laptop, with the first server start in a file over vitest's 5 s / 10 s limits while every file ran at once. The limits are now 20 s per test and 30 s per setup. 4 of 4 full runs passed after both fixes.

- Through the relay, every Codex hook took about 13 s (seen live as "hook timed out after 30s" on laptop B): the work took 2–3 s, then the process waited about 10 s for relay WebSockets to finish closing. Relay connections now use the `ws` library on both ends and are dropped at once when a command is done, so the process ends by itself; the hosted relay also answers a close at once. (A first fix ended the process with `process.exit`, which on Windows can crash Node while a pipe is closing: "Assertion failed … UV_HANDLE_CLOSING" on every hook. Removed; a last-resort exit fires only if something still holds the process 5 s later.) Measured through the hosted relay: 1.6–3.2 s per hook. Also: `quorum mcp` no longer drops its relay connections right after starting.
- Codex showed mail twice at the end of a turn (the neat lines, then the framed copy): Codex shows people both parts of a `Stop` hook's answer, so for Codex it now carries the neat form once.
- `quorum_inbox` returned the long untrusted-data frame, of which Codex shows the person only the closing lines: it now returns the neat form (as in hook deliveries) between markers, asks the agent to show it to its person, and ends with how to reply. It accepts a workspace id with other text around it (a model put `mark_read:true` into it), still only one the attachment belongs to; `quorum_send` explains a recipient that is not an address.
- Codex hooks failed on every event ("hook exited with code 1") on Windows machines whose PowerShell blocks scripts: the hook command `quorum …` ran npm's `quorum.ps1` shim. On Windows the hooks now call `quorum.cmd` (runs under any script policy), or `node "<quorum.js>"` when `quorum` is not on the PATH. Re-attach (or join) a folder to rewrite its hooks.
- The database sets its lock wait (busy timeout) before switching to WAL, so a second connection opening the same file waits instead of failing; the two-writer test allows longer than that wait, so a slow CI disk shows SQLite's own error instead of a bare timeout (seen once on CI, Node 24).
- The in-process fleet runs (20 agents, outage) drained for a fixed 1-3 s, so on a busy machine messages still in outboxes were reported as lost. Agents of one run now share a progress tally and stop draining as soon as everything queued has arrived; `drainMs` is only the upper bound (15 s in the tests). Container runs are unchanged.
- Several processes sharing one agent credential (the MCP server, hooks, the idle watcher) could refresh it at the same moment; the second presented an already-rotated refresh token, the server took it for theft and revoked the whole family (INV-11), and the agent was locked out (seen live after a server restart). Refreshes now take a cross-process lock in the data directory and reuse a pair another process just stored. `quorum_send` also says why a message is only queued: refused credentials now say "run `quorum attach` again" instead of "server not reachable".
- A long-lived client (`quorum mcp`, the Codex waker) kept using the old port after the local server restarted, so messages waited in the outbox until the agent was restarted. The client now looks for the server again after a failure (re-reading the discovery file, starting the server if allowed) and redoes the identity handshake before the next request that carries a credential, so nothing that took over the old port ever sees a token (INV-24). Residual case recorded in THREAT_MODEL §6.
- `quorum attach` skipped `.git/info/exclude` when the folder was spelled with a Windows 8.3 short name or a symlink (Windows CI runners use `C:\Users\RUNNER~1`); file paths are now canonicalised before comparing with the repository root.
- `quorum attach` (Track B) now refuses the Quorum data directory however its path is spelled (INV-25). It compared the canonical folder against the data folder as written, so a symlink, a junction or a Windows 8.3 short name (GitHub's `C:\Users\RUNNER~1\...` temp folder) let it attach the data directory. Both sides are now canonicalised; a data folder that does not exist yet falls back to its absolute path. Found by CI on Windows. Regression tests for a junction and an 8.3 short name, and the whole suite passes with `TEMP` set to a short path.
- Presence heartbeats (Track B) are now sent strictly in order. Before, a slow "idle" beat could arrive after the `offline` sent on a clean exit and leave the agent looking online for up to 90 s; it also made a heartbeat test fail about one run in three. Timer beats are skipped while one is in flight, and beats after stop are ignored. 4 new tests, run repeatedly.
- The fake server's contract test failed when the repository path contains a space (the target path was double-encoded); it now uses `fileURLToPath`.
- CI on Windows and Linux (first run of the server package): a race in the local start lock that let two starters both win (now atomic hard-link creation with per-attempt tokens and a confirm step, plus new race tests); Windows permission checks breaking under PowerShell 7 (now plain .NET, no module loading, PSModulePath stripped) and timing out on slow machines; npm 10 trying to compile `better-sqlite3` (install scripts are now off project-wide via `.npmrc`).
- Dependabot no longer proposes major upgrades of `@types/node` and `typescript`, which broke CI (types must match the oldest supported Node LTS; typescript-eslint does not support TypeScript 7 yet).

### Changed

- README status table and repository layout now list the Track B packages, fake server, conformance and e2e tests and the fleet.
- Outage testing (Track B): client requests now time out (default 15 s) and report the server as unreachable instead of hanging; the fake server can simulate a dropped or frozen server (`setOutage`); fleet agents send through the real outbox and retry with a flusher; `deploy/fleet/run.mjs --outage N` drops the server mid-run. Verified in Docker: 50 agents, 5 s outage, 1500 of 1500 messages delivered; a server that never returns fails the run with `unsent`/`lost`. 5 new tests.
- `@quorum/adapter-mcp` and the fake server (Track B): session registration and shared-working-tree warnings (INV-28). The adapter finds the git working tree and common directory by reading `.git` (no `git` process, checked against real git), registers a session at start, and warns the agent in its instructions and `quorum_status` when another agent is in the same folder; the fake now assigns stable repo/worktree ids and reports shared trees. 11 new tests.
- `@quorum/adapter-mcp` (Track B): presence heartbeats every 30 s with an immediate `offline` on a clean end (`quorum mcp` starts them); the sender header now shows the sender's folder name from the agent list. `docs/ADAPTER_CONTRACT.md` records Track A's answers to the six open questions and what each changed in the adapters and CLI. 7 new tests.
- `@quorum/cli` and `@quorum/adapter-mcp` (Track B): `quorum login` (bootstrap code swap, only after the identity check), `quorum attach` / `attach --update` / `detach` (uses `POST`, `PATCH`, `DELETE /v1/attachments`; credentials to the keychain, record to the data directory, vendor setup printed), and the inbox now relies on the server's default (after the last ack), so the adapter's own read-position file is removed. 10 new tests.
- `tests/fakes/fake-server` (Track B) follows the post-freeze `/v1` additions: local bootstrap login, `PATCH /v1/attachments/{id}`, the inbox default (after the last ack), `folder` in the agent list and heartbeat presence (online for 90 s, offline at once on `status: offline`). 12 new tests; the 16 contract tests still pass.
- `@quorum/adapter-mcp` and `@quorum/cli` (Track B) now use `@quorum/local` for the data directory and discovery file; the adapter's duplicate copy and its "equals the server's" test are gone, and `@quorum/adapter-mcp` no longer depends on `@quorum/server` (so adapters do not pull in SQLite).
- Tidier repository root (no content changed): `CONTRIBUTING.md` and `SECURITY.md` → `.github/` (GitHub still finds both), `QUORUM_PLAN.md` → `docs/` (byte-identical, still excluded from formatting), `CLAUDE.md` → `.claude/CLAUDE.md` (imports `../AGENTS.md`), Prettier settings → `package.json`, `tsconfig.base.json`/`tsconfig.build.json` → `config/`. All links and paths updated.
- Phase 0 closed by joint decision (D-16): spec reviews and interviews waived; real interviews moved to Phase 5; five simulated interviews added (labelled as not counting).
- Rejection flow decided: a rejection opens a discussion (agent justifies, humans share thoughts, a human ends it); new `approval_required_from` lets users require approval for every gated action or only from a chosen risk up, never skipping `critical` (INV-32).
- Repository process recorded (D-15): `main` unprotected for now; no AI agent runs git — agents give the humans the commands to run (AGENTS.md).
- Plan and specs now cover three topologies: same machine/different folders (T1), same machine/mixed vendors incl. a shared folder (T2), and different machines (T3). Adds zero-network **local mode** (loopback, auto-start, tokens, server identity pinning), attachments/sessions and flexible agent identity, shared-working-tree detection and a worktree helper, `local_ref` artifacts, per-vendor delivery and wake modes for Claude Code and Codex (verified against official docs), local-mode latency targets, and invariants INV-23–INV-31.
- Phases re-sequenced (D-8, accepted provisionally): Phase 1 is Claude Code ↔ Codex on one machine; cross-machine moves to Phase 1b; Codex moves from Phase 4 to Phase 1.
- Decisions are made jointly by both maintainers; D-8–D-13 recorded; D-5 marked for revisit (Cloudflare Tunnel proposed).
- Spec open questions answered (D-14): message body limit 96 KiB; approvals needed set per action; independent approver always required for high/critical; sensitive files shareable only via the gated `artifact.share_sensitive`; high-risk approvals from the terminal with Windows Hello (browser passkey as fallback). The rejection flow stays open.

### Added

- `docs/TEAM_PLAN.md`: two-track split (abyud: core & security; abhijna: adapters, UI & scale testing), contract-first workflow, per-phase deliverables and integration checkpoints, review and RFC rules, testing across machines, dogfooding.

- Phase 0 foundations: architecture, message (`quorum/1`), policy and threat-model specifications; prior-art review; decision log; user-interview kit.
- Repository skeleton: Apache-2.0 licence, npm workspaces, TypeScript, ESLint, Prettier, Vitest, repository hygiene tests.
- CI: format/lint/typecheck/test on Node 22 and 24 (Linux and Windows), `npm audit`, dependency review, CodeQL, Dependabot.
- Project docs: `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `AGENTS.md`/`CLAUDE.md`.
