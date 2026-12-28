# RFC: say how server-to-server requests are authenticated (PAIRING.md wording)

Status: **draft, not accepted.** A wording correction to a spec, for review by both maintainers
under TEAM_PLAN §5.3. No code changes. Origin: audit finding V12 (`docs/fable_audit/`), re-checked
against the code on 2026-12-10.

## Problem

`PAIRING.md` says a link request is "signed with its own instance key" and that "the other server
checks the signature" (§3, Linking), that messages are forwarded "signed" (§3, Messages) and that
step 4 built "signed messages" (§6). The code signs nothing per request: federation payloads
(`server/src/relay/federation.ts`, the `receive*` commands in `service/quorum.ts`) carry no
signature. Authenticity comes from the channel: the sending server presents its instance key as
the TLS client certificate, and the receiving server accepts a request only for sessions whose
Quorum ID derives from that key (INV-34, INV-33). That is sound for delivery, but a stored message
cannot be proven to a third party later, which "signed" suggests.

## Proposal

Replace the three phrases:

- §3 Linking: "hands over a link request over TLS, presenting its own instance key as the client
  certificate; the other server accepts it only if the requester's ID derives from that key".
- §3 Messages: "forwards it over the same mutually authenticated TLS channel".
- §6 step 4: "Server-to-server links: requests, approval, messages over mutual TLS, retries".

Add one sentence: per-message signatures that a third party can verify are INV-19 (Phase 3).

## Security

Describes the existing guarantee accurately; weakens nothing. `PHASE_1B.md` already carries the
correction.

## Acceptance

`PAIRING.md` no longer claims per-request signatures; INV-19 is referenced for them.
