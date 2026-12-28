# Phase 1b step 7: what "remove the old commands" covers

Status: **proposal for Abyud to confirm, not decided.** Step 7 waits until the two-laptop exit run
passes (DECISIONS.md, D-19 review of 2026-10-19). The phase record names `attach`, `invite`,
`join` and `remote` and ends with "…"; which other commands go is a product decision. This page
lists every `quorum` command (from `packages/cli/src/cli.ts`, December 9) with what replaces it
under session pairing (D-20), so the decision can be made line by line and the removal done
mechanically afterwards.

| Command                       | What it does today                                       | Pairing replacement                              | Proposal                                         |
| ----------------------------- | -------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------ |
| `setup`, `uninstall`          | Install or remove vendor hooks, tools and commands       | (is the pairing install)                         | keep                                             |
| `doctor`                      | Runtime, setup, permission, keychain and relay checks    | —                                                | keep                                             |
| `serve --local`, `stop`       | Run or stop the local server                             | —                                                | keep                                             |
| `relay`                       | Run your own relay                                       | —                                                | keep (D-5 may change transports)                 |
| `export`, `verify`            | JSON Lines event log and its hash-chain check (INV-8)    | `/quorum-export` is Markdown, not the chain      | keep (the exit test's Y5 uses them)              |
| `status`                      | Is the local server up and ours                          | `/quorum-id`, `quorum_status`                    | keep, drop `--attachment`                        |
| `ui`                          | One-time link to the read-only web timeline              | —                                                | keep or decide with the web plan                 |
| `mcp`, `hook` (no attachment) | The pairing MCP server and hooks the vendors run         | —                                                | keep                                             |
| `attach`, `detach <at_id>`    | Bind a folder to a workspace as an agent; undo           | `/quorum-id`, `/quorum-attach`, `/quorum-detach` | remove (named in the phase record)               |
| `invite`, `join`, `join-code` | Attach a folder on another machine to this server        | `/quorum-attach <ID>` across laptops             | remove (`invite`, `join` named)                  |
| `remote`                      | Turn on reach through the relay or an HTTPS front end    | the relay phone book, always on                  | remove (named)                                   |
| `login`                       | Owner sign-in; device code for another machine's server  | the local bootstrap (no accounts)                | remove the device-code half; check owner sign-in |
| `workspace create/list`       | Workspaces by hand                                       | a link is its workspace                          | remove                                           |
| `worktree`                    | Own git worktree for an agent (INV-10 lists its process) | —                                                | decide: useful without attachments?              |
| `inbox`, `send`               | Read or send as an attachment                            | `quorum_inbox`, `quorum_send`                    | remove                                           |
| `mcp/hook --attachment`       | The old per-attachment MCP server and hooks              | the pairing forms above                          | remove with `attach`                             |

Before removing anything, for each "remove":

1. Its server routes and the adapter code used only by it (for example `mcp-server.ts`, the old
   outbox path) and their tests: the old outbox is the only local queue today, so remove it only
   once the [offline queue for pairing sends](rfcs/LINK_SEND_OUTBOX.md) is decided, or accept
   the gap explicitly (INV-20).
2. INV-10's list of processes Quorum can start (`git worktree add` for `worktree`), the conformance
   test that pins it, and `THREAT_MODEL.md` wording through the RFC flow.
3. Docs: README, `ADAPTER_CONTRACT.md`, `PAIRING.md`, the CLI help text, CHANGELOG.
4. `npm run check`, then a short pairing smoke test (PHASE_1B_EXIT_TEST.md, last section).
