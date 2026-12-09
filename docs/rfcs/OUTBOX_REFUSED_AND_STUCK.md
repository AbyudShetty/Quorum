# RFC: a message that cannot be delivered is visible and does not block the queue

Status: **draft, not accepted.** Written for review under TEAM_PLAN §5.3 by both maintainers. It
adds an outbox state, an endpoint and a sender notice, and it changes when Quorum gives up on a
message, so nothing here is implemented. Origin: finding V5 of the Fable architecture audit
(`docs/fable_audit/`), re-checked against the code on 2026-11-27.

## Problem

`packages/server/src/relay/federation.ts` removes an outbox row only on a 2xx reply, or on 400 or
404 (reported as refused, with `onRefused`). Any other reply or failure goes to `outboxRetry` with
a growing delay, forever. `outboxHead` (`storage/registry.ts`) returns the oldest row per
destination and a later row waits until the head is delivered. So one message that a peer keeps
refusing with, for example, 403, 409 or 413 (a peer on another version, a size limit) holds back
every later message to that laptop. Nobody is told: `quorum_send` already answered "Sent" when the
row was queued.

## Proposal

1. **Classify replies.** 2xx: delivered. 400, 404, 409, 413 and 422: refused for good, as 400 and 404
   are today. 401, 403: refused after a bounded number of attempts (a peer that is not yet linked
   can become linked). 429, 5xx, timeouts and network errors: retry, as today.
2. **Bound the attempts.** After N attempts or a total age (proposed 20 attempts or 24 hours, to be
   agreed) a retried row becomes `stuck`. A stuck row stops being the head, so later rows go out.
   It stays in the table and in the log, and a person can retry it.
3. **Tell the sender.** A refused or stuck row appends a `delivery.refused` event and a system
   notice to the sending session, naming the peer and the reason, so the agent and its human know.
4. **Show it.** `GET /v1/outbox` lists queued, refused and stuck rows for the caller's own sessions;
   `quorum status` and `quorum_status` print them.
5. **Version handshake.** `GET /v1/federation/hello` returns the peer's server and protocol
   version, cached for the life of the process; an unknown route is treated as an old peer, not as
   a refusal. Mail to a peer on an incompatible protocol becomes refused with a clear reason.

## What changes

- **Schemas / API:** `outboxList`, `federationHello`, a `state` on the send reply (additive).
- **Server:** migration 7 (state and attempt columns), queries that skip refused and stuck rows,
  the classification above, the new event kind.
- **Adapters / CLI:** read and print the list (Track B).
- **Docs:** `MESSAGE_SPEC.md` error codes, `ARCHITECTURE.md` delivery section, `THREAT_MODEL.md` if
  an invariant is reworded (INV-20 stays: nothing is lost silently — a refused message is kept and
  shown).

## Open questions

- Are the attempt and age limits right, and is "stuck" retried by a person only, or also by an
  automatic slow retry?
- Which statuses count as refused for good? (The list above is a proposal.)
- Does the sender notice arrive as a message in the link workspace or only in the status output?

## Acceptance

- A peer that answers 403, 409 or 413 does not stop later messages to it from being delivered.
- A refused or stuck message is visible in `quorum status` on the sender, with the reason.
- Nothing is deleted: the row and its event remain after it is refused or stuck.
- A peer without `hello` is treated as old, not refused.
