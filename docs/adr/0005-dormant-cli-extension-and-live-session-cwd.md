# Keep the CLI extension dormant until invoked and track live session location

Porthole's CLI extension ships a declarative manifest alongside its entrypoint
so Copilot CLI advertises Porthole's commands and tools without spawning a Node
subprocess at session start. The process launches only on the first invocation
of a declared Porthole command or tool, and then stays alive for the rest of
that session so presence and the reverse channel work normally.

Because the host rejects the first call and withdraws stale advertisements if
runtime registrations drift from the manifest, the manifest is the single
source of truth for static command and tool declarations; the entrypoint loads
that manifest and binds handlers to it directly.

This trades eager editor-first reverse messaging for zero idle CLI extension
processes in sessions that never touch Porthole. Until Porthole is invoked from
a Copilot session, no CLI endpoint exists for that session. A bound Porthole
window remains a Disconnected window while its owning session is dormant (with
a wake hint in the status tooltip and Send message when a live session lock is
observed), and Send to Copilot fails closed on the window's Session binding
rather than falling back to an unrelated live CLI endpoint.

The VS Code companion remains startup-active: an inactive companion cannot
publish window presence or watch its addressed inbox, and URI-only activation
previously dropped deliveries before registration completed.

Once active, the CLI extension resolves the Session working directory live on
each invocation (and updates endpoint metadata when the session changes
location) instead of relying on child `process.cwd()` or caching `projectRoot`
at extension load. Copilot CLI moves a session's directory independently of a
child process's working directory, so reading live session metadata with
layered fallbacks ensures Porthole follows directory and repository changes
accurately across the session. When `/cops` runs in a session that already owns
a Porthole window after moving to a different repository, it keeps ADR 0002's
auto-focus behavior and appends a note pointing to `porthole_open_session`
(`mode: "new"`) rather than opening an extra window uninvited.

## Consequences

- Sessions that never invoke Porthole spawn zero CLI extension processes, write
  no CLI endpoint presence files, start no outbox watcher, and perform no
  startup update checks.
- Resumed sessions with an already-open Porthole window cannot receive "Send to
  Copilot" prompts until the user or model wakes Porthole from that CLI
  session. Bound windows refuse cross-session delivery instead of silently
  routing to another session's endpoint.
- The CLI extension cannot depend on eager session-start hooks, workflows, or
  background observers that must run before the first Porthole invocation.
- Every Porthole command, tool, and presence update tracks mid-session
  directory changes without restarting the extension, including normalizing
  Windows verbatim path prefixes returned by session metadata.
