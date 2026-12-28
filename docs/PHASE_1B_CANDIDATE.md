# Phase 1b candidate handoff

This is a private manual-test candidate, not a phase exit or public release.

## Implemented

- Invocation-bound pairing MCP identity for both vendors; no last-active or PID fallback.
- Serialized pairing-state changes, duplicate-join protection and PID/token file locks.
- One-use, tool/argument-bound, expiring proofs with quota and replay protection.
- Cancellation races: newer detach/block/revocation/rotation choices win.
- Hosted relay rate limits and safe malformed lookup handling on both fronts.
- Human `/quorum-rotate` / `$quorum-rotate`, with durable expected-ID retry receipts,
  retired IDs, fresh pairing consent, preserved history and blocks, and stale cache recovery.
- Setup revision 6 installs all seven commands, honors active vendor profiles and retries incomplete upgrades.
- Updated pairing install instructions and packaging without stale compiled modules.
- Mixed Node-runtime compatibility through Node 27 prerelease; no Node-24-only prerequisite.
- Node-executable-change hook repair, automatic setup on bare invocation, safe native-runtime
  guards, and bounded proof cleanup under Windows load. See [COMPATIBILITY.md](COMPATIBILITY.md).
- Read-only `quorum doctor`, BOM-aware settings reads, preserved unreadable config and private
  setup-state creation, with separate checks of relay HTTP and WebSocket reachability.
- November 6 MCP rate-limit fix: keep separate verified clients for each attachment/window and
  pinned target, serialize wake scans, and retire watchers absent from registered state. Readiness
  respects HTTP 429 Retry-After without spawning replacements; throttled identity checks,
  including `quorum stop`, report a busy server without sending credentials or signalling it.
- November 8 hook lifetime fix: MCP owns home startup/recovery; short-lived hooks wait without
  spawning detached descendants. Explicit stop pauses background recovery until foreground use,
  and late starters honor the pause. Registered Codex windows survive the exit of a hook's shell
  parent; actual daemon thread state still gates idle wakes. No timeout or permission changes.

Details: [adapter hardening](PHASE_1B_ADAPTER_HARDENING.md),
[rotation RFC and approval record](rfcs/ID_ROTATION.md).

## Verification and artifact

`npm run check` passed on **Node 25.2.0** after the compatibility fixes: formatting, ESLint,
TypeScript, build and the complete suite (**1007 tests passed, 35 skipped; 75 test files passed**).
Real-process regressions cover MCP startup before a tool call, independent hook exit, manual
stop/resume with a live maintenance timer, paused starters and cold hooks without an MCP owner.
The skipped standalone-contract/opt-in cases do not replace live vendor/network exit evidence.
The real and fake contract targets run in the normal suite. These results do not close the phase.

`npm run pack:release` rebuilt `deploy/npm/out/quorumhq-quorum-0.1.0.tgz` (106 files). A fresh
isolated install with scripts disabled passed native module loading, CLI startup, automatic
setup, SQLite migration and real TLS relay tests under every runtime pair below. The
packaged dependency manifest requires patched Fastify `^5.12.8` and Zod `^4.6.7` minimums.
Both CLI and database entry points now enforce Node-API 10 before native loading. The former
22.12 minimum was reproduced as a native crash; actual 22.12 binaries now fail clearly and safely.

| First home         | Second home        | Windows x64 packaged regression |
| ------------------ | ------------------ | ------------------------------- |
| 22.14.0            | 27.0.0-alpha.0.0.0 | passed                          |
| 23.6.0             | 25.2.0             | passed                          |
| 24.22.2            | 26.13.0            | passed                          |
| 25.2.0             | 27.0.0-alpha.0.0.0 | passed                          |
| 26.13.0            | 22.14.0            | passed                          |
| 27.0.0-alpha.0.0.0 | 24.22.2            | passed                          |

Each pair uses separate server processes and tests explicit consent, bidirectional delivery,
rotation with durable retries, retained history and blocking. Temporary profiles include spaces
and Unicode. The final package also passed installation in a path containing an ampersand,
read-only doctor checks before setup, and setup with custom Claude and Codex profile directories.
Linux/macOS and additional architectures are not claimed as locally tested: new
CI jobs exercise the package on those OS runners. Node 27 is currently prerelease.

SHA-256:

```text
f77c379c86faad06d541ba6b2585153e8ccc50e8d0382af51873aef77eea847b
```

Additional Node executables live only in ignored test storage; the system Node installation was
not changed. Smoke tests use disposable profiles. The earlier candidate was installed globally
and the old `@quorum/cli` link is absent. The November 8 process-lifetime fix was verified in an
isolated prefix; reinstall it globally after closing old vendor/MCP processes. The rebuilt tarball
is dated November 8 at 02:52 IST; it replaces November 6's `cd3c0673...` build and earlier packages.
The earlier 911/958/993/1001-test results and checksums describe older builds. Do not identify the candidate
by its `0.1.0` filename alone. The expanded GitHub CI matrix must pass before release.

## December 9 rebuild

Rebuilt with `npm run pack:release` after the audit follow-up (V1 offer-then-acknowledge for hooks,
the idle watcher, the Codex waker and `quorum_inbox`; V11 hook-state merge; V9 service split; cut
messages left unread; a database copy before schema upgrades). `npm run check` passed on Windows x64, Node 25.2.0: 1058 passed, 33 skipped.
The mixed-runtime pairs and install-path checks above were not rerun for this build.

SHA-256 (supersedes `f77c379c…`):

```text
6e747d68ba3d26b576c69df89af246a2cdb82dc6f42a632d221c2d01a34d07ab
```

## Remaining gates

The preliminary November 6 Codex 0.166.0 run hit the local HTTP 429 feedback loop described in
[COMPATIBILITY.md](COMPATIBILITY.md). It is not passing live evidence. Both laptops must install
the rebuilt candidate and restart old vendor/MCP processes before retrying. The client fix does
not require another relay deployment if the revised Worker has already been deployed.
November 8 Codex-to-Codex screenshots demonstrate explicit pairing and message delivery, but
Abyud's prompt hooks timed out. A disposable managed-Windows reproduction confirmed that the
command remained open until its detached background server was stopped, despite the launcher's
exit. The rebuilt fix passes process tests; live confirmation, idle delivery and the required
Claude-to-Codex exit run remain pending. Do not infer phase acceptance from the delivered message.

1. **Hosted Worker update:** deploy the revised source using the maintainer guide in
   `packages/relay/worker/README.md`; record the deployment. Local tests do not update the hosted copy.
2. **Live exit run:** [checklist](PHASE_1B_EXIT_TEST.md), including rotation, both vendors' updated
   hooks trusted, normal permission prompts preserved, and the same package checksum on both laptops.
3. **After a successful exit run:** legacy-command removal and a short regression smoke test,
   as agreed in the October 19 review. Phase 2 starts only after Phase 1b is formally closed.

The rotation implementation follows Abyud's reported discussion with Abhijna. The shared RFC,
schemas and tests are included together for the existing joint review flow; no GitHub approval,
merge or phase-exit acceptance is implied. D-1 and D-5 remain open.

## Dependency audit remediation

`npm audit --audit-level=high` passed with **zero vulnerabilities**. `npm audit signatures`
passed: **278 verified registry signatures, 76 attestations**. The audit threshold and CI
workflow are unchanged; install scripts remain disabled by `.npmrc`.

| Dependency  | Patched locked version |
| ----------- | ---------------------- |
| body-parser | 2.4.0                  |
| fast-uri    | 3.1.9 / 4.2.3          |
| Fastify     | 5.12.8                 |
| ip-address  | 10.7.6                 |
| qs          | 6.17.1                 |
| Vite        | 8.4.6                  |
| Zod         | 4.6.7                  |
| minimatch   | 11.0.28                |

The minimatch advisory's fix starts at version 11; the audit tool's suggested downgrade to
ESLint 4 would break the existing tooling. Scoped overrides apply only under `eslint`,
`@eslint/config-array` and `@typescript-eslint/typescript-estree`. Their installed call sites use
the retained `Minimatch` constructor, `.match`, `.pattern` and `minimatch()` APIs, not the APIs
removed in version 11. Its Node engine range includes both supported Node lines. The new
transitive `@isaacs/nonrecursive-glob-match` helper is from the same maintainer and uses the
existing BlueOak-1.0.0 license. No direct project dependency or ESLint version changes.
See [the advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249) and
[the upstream changelog](https://github.com/isaacs/minimatch/blob/main/changelog.md).

## Changed files

The human committed the earlier hardening and HTTP 429 fixes. This follow-up fixes Windows hook
process lifetimes, background recovery/stop behavior and shell-parent PID handling.
Use `git status --short` and `git diff` before staging.

- Changelog/docs: `CHANGELOG.md`, `docs/{COMPATIBILITY.md,PHASE_1B.md,PHASE_1B_CANDIDATE.md,PHASE_1B_EXIT_TEST.md}`.
- CLI: `packages/cli/src/{cli.ts,local-server.ts,pairing-clients.ts,run.ts}`.
- CLI regressions: `packages/cli/test/{local-server.test.ts,pairing-clients.test.ts,process-lifecycle.test.ts}`.
- Private local state: `packages/local/src/{index.ts,server-control.ts}`.
- Background entry: `packages/server/src/local/serve-main.ts`.

Security properties touched: INV-10 for the unchanged fixed server command, INV-22/25 for the
loopback home and private pause marker, INV-24 for the identity check before signalling, and
INV-29/34 for registered-window wake handling without shell PID inference or new pairing authority.
No invariant, wire schema, credential storage rule or phase gate is weakened.

## Commands for the human

No agent has staged, committed, pushed, deployed, published or changed the phase's exit status.
Review the files, then run these from the repository root after the recorded checks pass:

```powershell
git diff --check
git add -- CHANGELOG.md docs/COMPATIBILITY.md docs/PHASE_1B.md docs/PHASE_1B_CANDIDATE.md docs/PHASE_1B_EXIT_TEST.md packages/cli/src/cli.ts packages/cli/src/local-server.ts packages/cli/src/pairing-clients.ts packages/cli/src/run.ts packages/cli/test/local-server.test.ts packages/cli/test/pairing-clients.test.ts packages/cli/test/process-lifecycle.test.ts packages/local/src/index.ts packages/local/src/server-control.ts packages/server/src/local/serve-main.ts
git commit -m "Fix Windows hook timeouts and MCP server lifecycle"
git push
```

These commands do not install the package on the second laptop or deploy the hosted Worker.
Follow the live checklist after those preparation steps; retain transcripts and evidence.
