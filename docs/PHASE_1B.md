# Phase 1b — Cross-machine: status

**Status: in progress (started 2026-10-11; redesigned 2026-10-13 by D-20, session pairing).** Built by abyud; tried on abyud's two laptops, then with abhijna when they return.

History: the first build (Tailscale/Cloudflare front ends, join codes) and the second (the relay with `quorum invite` / `join`, D-18) both worked across two laptops, but setting up was still too much. D-20 replaces them with pairing commands typed in the session: see [PAIRING.md](PAIRING.md).

## Exit criteria (plan §13, D-20)

| #   | Criterion                                                                                                                                                                                                | Status                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Y1  | A Claude Code session on laptop A and a Codex session on laptop B, on different networks, pair with `/quorum-id` and `/quorum-attach` and exchange messages, from `npm install -g` alone, in < 5 minutes | not yet               |
| Y2  | A session that never ran a Quorum command is not reachable                                                                                                                                               | not yet               |
| Y3  | A blocked session sees "no such ID", like a wrong ID                                                                                                                                                     | not yet               |
| Y4  | The relay cannot read or alter messages (INV-33)                                                                                                                                                         | ✅ tested (relay e2e) |
| Y5  | All Phase 1 exit criteria still hold ([PHASE_1.md](PHASE_1.md))                                                                                                                                          | not yet               |

## Steps (PAIRING.md §6)

| #   | Step                                                                                                                                                                                | Status                                   |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| —   | Kept from earlier builds: the relay (Node and Cloudflare Worker, hosted at `quorum-relay.abyud.workers.dev`), TLS to pinned keys (INV-33), the npm package (`npm run pack:release`) | ✅ built                                 |
| 1   | Hook exits on Windows (no forced exit; relay sockets dropped at once)                                                                                                               | ✅ built                                 |
| 2   | Hooks catch typed commands: Claude Code `UserPromptExpansion`, Codex `UserPromptSubmit` (`$name`)                                                                                   | ✅ verified live 2026-10-13              |
| 3   | The relay phone book: self-certifying short IDs, lookups, rate limits                                                                                                               | ✅ built (hosted relay: redeploy)        |
| 4   | Server-to-server links: requests, approval, messages over mutual TLS, retries                                                                                                       | ✅ built (server; INV-34)                |
| 5   | The commands in the hooks; export                                                                                                                                                   | ✅ built                                 |
| 6   | Install-time setup and `quorum uninstall`                                                                                                                                           | ✅ built                                 |
| 7   | Remove the old commands (`attach`, `invite`, `join`, `remote`, …) and their docs                                                                                                    | held until exit run passes (D-19 review) |
| 8   | Exit run: two laptops from a clean `npm install -g`, then with abhijna                                                                                                              | —                                        |

Live runs so far: 2026-10-12 over Tailscale (messages both ways; Codex hooks then failed on a PowerShell-restricted laptop, fixed); 2026-10-13 twice through the hosted relay (whole conversations both ways; hook timeouts, display and held-mail problems, all addressed or replaced by D-20).

## Pre-exit hardening (2026-11-04)

Server authorization, revocation, queue durability, ordering and lifecycle fixes are recorded in
[PHASE_1B_HARDENING.md](PHASE_1B_HARDENING.md). The follow-up work adds per-call session proofs
for pairing MCP tools, serialized hook pairing-state updates, PID/token-based file locks, safe
malformed-lookup handling, and hosted relay rate limits. Details and vendor documentation are in
[PHASE_1B_ADAPTER_HARDENING.md](PHASE_1B_ADAPTER_HARDENING.md).

These are implementation and automated-test results, not a live exit sign-off. Use
[PHASE_1B_EXIT_TEST.md](PHASE_1B_EXIT_TEST.md) for the final run. The revised hosted Worker must be
deployed before that run, and both vendors must trust the new PreToolUse hook setup. Human-only
ID rotation is implemented as `/quorum-rotate` (Codex: `$quorum-rotate`), following Abyud's report
of discussing it with Abhijna: [RFC and contract](rfcs/ID_ROTATION.md). Naming (D-1) and the
alternative networking proposal (D-5) remain joint decisions; no new transport is selected here.

The compatibility follow-up removes the Node-24-only test prerequisite. The package supports
Node-API 10 runtimes (22.14+, 23.6+, and newer majors), with real mixed-process relay tests
through Node 27 prerelease. Setup refreshes hooks when the Node executable changes; native
guards prevent old-runtime crashes and bounded proof scans address Windows filesystem load.
Local checks: 1007 passed / 35 skipped on Node 25.2.0, plus six passing mixed-runtime pairs on
Windows x64. Linux/macOS checks are configured in CI and await GitHub execution. Details:
[COMPATIBILITY.md](COMPATIBILITY.md), [candidate and checksum](PHASE_1B_CANDIDATE.md).

Preliminary November 6 testing found local HTTP 429 responses causing misleading MCP startup
timeouts and identity errors from `quorum stop`. The client fix retains verified clients per
attachment/window, serializes wake scans and backs off readiness checks without changing quotas
or pinned identity verification. The rebuilt candidate passes automated checks; both maintainers
must reinstall it, restart old vendor/MCP processes and retry the live exit run.

The November 8 Codex-to-Codex trial demonstrated message delivery but hit 60-second hooks on
Abyud's laptop. A Windows process-lifetime reproduction led to moving home startup/recovery into
the persistent MCP process; short hooks no longer spawn background descendants. Manual stop
pauses recovery until foreground use, and registered windows no longer depend on shell-parent
PID liveness. The required mixed-vendor exit run and live confirmation of these fixes remain open.

## Audit follow-up (2026-12-09)

The Fable architecture audit (`docs/fable_audit/`) was checked against the code. Fixed before the
exit run, with tests: mail shown by a hook is acknowledged only after it is printed or the Codex
turn has started (V1; at-least-once), and hook-state saves merge under a lock so parallel hooks no
longer erase each other's windows (V11). The server service is split into three files for size
(V9, no behaviour change) and `INVARIANT_TESTS.md` maps each invariant to its tests (V15). Drafts
awaiting both maintainers (TEAM_PLAN §5.3): [server-enforced link consent](rfcs/SERVER_ENFORCED_LINK_CONSENT.md)
(V6), [refused and stuck outbox messages](rfcs/OUTBOX_REFUSED_AND_STUCK.md) (V5) and
[offline queue for pairing sends](rfcs/LINK_SEND_OUTBOX.md) (M1-8). The audit's rooms, files,
tasks and approvals milestones need the joint decisions BD-1 to BD-16 and are not started. The
candidate must be rebuilt (`npm run pack:release`) before the exit run so it carries these fixes.

Known limit: the server grants one idle wake per message (INV-29). If that wake's delivery fails
(the watcher is killed before printing, or Codex refuses the turn), the mail stays unread and
arrives with the session's next prompt, but it does not wake the idle session again. Changing
this touches the wake budget and is left for a joint decision.

Next, in order (any agent picking this up: AGENTS.md rules apply; humans run git):

1. Install the December 9 candidate ([checksum](PHASE_1B_CANDIDATE.md)) on both laptops; deploy the
   revised relay Worker.
2. Run [PHASE_1B_EXIT_TEST.md](PHASE_1B_EXIT_TEST.md), including the Codex bypass-mode case (D-21).
3. If it passes: step 7 above (remove the old commands and their docs; the
   [inventory](PHASE_1B_STEP7_INVENTORY.md) lists each command for Abyud to confirm), then re-run
   `npm run check`.
4. Both maintainers review the three RFC drafts and the audit's BD-1 to BD-16; record the outcome
   in DECISIONS.md before building rooms, files, tasks or approvals.

Correction (audit V12): server-to-server messages are authenticated by the mutual TLS channel
(the sending server's pinned client key, INV-34), not signed one by one; `PAIRING.md` §3 still
says "signed" and needs the same correction through the RFC flow
([draft](rfcs/PAIRING_SIGNING_WORDING.md)). Per-message signatures are
INV-19, Phase 3.
