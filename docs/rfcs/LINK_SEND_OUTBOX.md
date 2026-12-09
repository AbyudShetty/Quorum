# RFC: messages to linked sessions are queued locally when the server is down

Status: **draft, not accepted.** Written for review under TEAM_PLAN §5.3 by both maintainers. It
adds an optional field to a `/v1` request, so nothing here is implemented. Origin: blueprint item
M1-8 and audit finding V10 (the local outbox guarantee, INV-20, applies to the old tools only),
re-checked against the code on 2026-12-09.

## Problem

The old `quorum_send` (`adapter-mcp/src/mcp-server.ts`) writes every message to the local outbox
before sending (INV-20). The pairing `quorum_send` (`adapter-mcp/src/pairing-mcp.ts`) does not:

1. Its target is resolved through the live server (`targetOf` in `cli/src/cli.ts` calls
   `client.links()`), so with the server down the call fails before a message exists, and the
   agent is told to try again later. Nothing is kept.
2. `POST /v1/links/send` takes no message id: the server mints one per recipient
   (`service/quorum.ts`, `sendToLinks`). A client that retries after a lost reply sends the
   message twice. The old path is safe only because its envelope carries a client id and the
   server is idempotent by id (MESSAGE_SPEC §2.1.3).

## Proposal

1. **Schema (additive, API minor bump):** optional `id` (a `msg_` ULID) on `LinkSend`. With one
   recipient the server uses it as the message id; with several it derives one id per recipient
   deterministically from it (for example the ULID with a recipient index suffix, to be agreed), so a
   repeat of the same request is recognised and answered with the same `sent` list.
2. **Server:** `sendToLinks` returns the earlier result for a repeated `id` from the same sender
   instead of sending again.
3. **Adapter:** the pairing `quorum_send` mints the `id`, writes the request to the per-attachment
   outbox (the existing `Outbox` class, one file per message) and flushes; on `UnreachableError` it
   answers "Saved, not sent yet", as the old tool does. Resolution of the target needs only the
   tool proof and the saved attachment (both local); `links()` is called at flush time.
4. **Flush points:** the next tool call, each hook run and the `quorum mcp` maintenance loop.

## What changes

- **Schemas / API:** `LinkSend.id` (optional). Contract-test case: the same request twice gives
  one delivery and the same reply. The fake server follows.
- **Server:** idempotency for `/v1/links/send` (Track A).
- **Adapters / CLI:** the queued send above (Track B).
- **Docs:** `MESSAGE_SPEC.md` §4 names the pairing path; `THREAT_MODEL.md` INV-20 no longer needs
  the exception.

## Security

Strengthens INV-20. The queued file holds message text in the private data directory (INV-25), as
the old outbox already does.

## Open questions

- Per-recipient id derivation when `to` has several entries.
- Should a message that the server refuses for good (unknown recipient after an unlink) be shown
  in `quorum_status`, as the old outbox's `rejected/` folder is? (Overlaps with the V5 RFC.)

## Acceptance

- With the local server stopped, pairing `quorum_send` answers "Saved, not sent yet"; after the
  server starts, the message arrives exactly once.
- A repeated `/v1/links/send` with the same `id` delivers once and returns the same `sent` list.
