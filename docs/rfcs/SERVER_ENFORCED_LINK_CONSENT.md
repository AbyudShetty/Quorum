# RFC: the server enforces human consent for link and membership calls

Status: **draft, not accepted.** Written for review under TEAM_PLAN §5.3 by both maintainers.
It changes a `/v1` contract and the enforcement point of INV-34, so nothing here is implemented.
Origin: finding V6 of the Fable architecture audit (`docs/fable_audit/`), re-checked against the
code on 2026-11-27.

## Problem

INV-34 says only a person's typed command can create, approve, detach or block a link. Today that
holds because no agent tool exposes those calls, not because the server refuses them.

In `packages/server/src/service/quorum.ts`, `requestLink`, `allowLinks`, `detachLinks` and
`blockSession` identify the session with `#ownId(caller)`, which only checks
`caller.kind === 'agent'` and that the agent has a Quorum ID (around line 1743). They never call
`#requireHuman`, which other human-only commands (rotation among them) use. An agent that reads
its own token from the keychain — which `THREAT_MODEL.md` §6.7 concedes a same-user process can do
— can call `POST /v1/links/allow` over loopback and approve a link nobody typed.

## Proposal

1. `requestLink`, `allowLinks`, `detachLinks` and `blockSession` require a human caller
   (`#requireHuman`), and the request names the session it acts for with `as: "<Quorum ID>"`.
   The server checks that the human owns the agent behind that ID, as rotation already does for
   `expected_id`.
2. The event for each change records the human as the actor, not the agent.
3. An agent token receives `403 forbidden` with a code that names the typed command to use.
4. The adapters that run the typed commands (`adapter-hooks/src/pairing.ts`, the approval dialog
   in `adapter-mcp/src/pairing-mcp.ts`, `cli/src/pairing-clients.ts`) obtain the human credential
   the way `/quorum-id` already does, and send `as`.

## What changes

- **Schemas / API:** optional `as` on the four link request payloads (additive, so API schema
  minor bump); documented `403` on the agent-token path. A contract-test case for each call with an
  agent token, and the fake server in `tests/fakes/fake-server` gains the same refusal.
- **Server:** the four calls above; no migration.
- **Adapters:** Track B work, listed in step 4.
- **Docs:** `THREAT_MODEL.md` INV-34 names server enforcement; `PAIRING.md` follows.

## Security

Strengthens INV-34; weakens nothing. It does not remove P3 (a same-user agent that can read the
human bootstrap code): that stays accepted until hardware verification (Phase 2). It does remove
the case where the agent's own token is enough.

## Open questions

- Does the approval dialog in the MCP process already hold a human credential, or must it fetch
  one on each use? (Decides how much adapter work step 4 is.)
- Is the break for old adapters acceptable pre-release? The API is `1.1.0-draft`; proposed: yes.

## Acceptance

- Each of the four calls with an agent token returns 403 against the real and the fake server.
- Each call with a human token that owns the ID still works; one that does not own it is refused.
- The typed commands in both vendors still link, allow, detach and block end to end.
- The recorded event actor is the human.
