# Changelog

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
