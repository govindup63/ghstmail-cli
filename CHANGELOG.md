# Changelog

## 1.1.1

- README now opens with a table of everything the CLI does, so `send` and the
  rest of the surface are visible without scrolling. Documentation only, no
  behaviour change.

## 1.1.0

- `ghstmail send` sends mail as one of your aliases, via `POST /v1/messages`.
  The recipient sees the alias, replies come back through it, and your real
  address is never exposed.

  ```bash
  ghstmail send --from github --to someone@example.com \
    --subject "hello" --text "sent from an alias"
  ```

  Body from `--text`, `--body <file>`, `--body -` for stdin, or `--editor`.
  `--dry-run` prints the envelope and headers without sending, which is the only
  chance to inspect a message given nothing is stored afterwards.

  Requires a key with the new `messages:send` scope. That scope is never granted
  by default, so no existing key gains the ability to send.

## 1.0.0

First release.

- `ghstmail new` creates an alias, copies it to the clipboard, and prints it.
  Only the address goes to stdout, so `EMAIL=$(ghstmail new)` works.
- `ghstmail login` uses the OAuth 2.0 Device Authorization Grant (RFC 8628), so
  approval happens in the dashboard and no key is typed into a shell.
- Alias and filter management: `alias list|get|create|update|enable|disable|copy|rm`
  and `filter list|add|rm`.
- `check` and `watch` report delivery counters. There is no inbox command,
  because GhstMail stores no email content.
- `--json` emits the API's own object shapes, so `jq` recipes transfer between
  the CLI and the HTTP API.
- Distinct exit codes: 3 not authenticated, 4 missing scope, 8 rate limited,
  10 network, 124 timeout.
- Every POST carries an `Idempotency-Key`, so a retry after a dropped
  connection returns the original alias instead of creating a second one.
- Zero runtime dependencies.
