# ghstmail

Disposable email aliases from the command line. Create an address, put it in a
signup form, and let mail forward to your real inbox without handing over your
real address.

This is the CLI for [GhstMail](https://ghstmail.space). Zero runtime
dependencies: it only uses what ships with Node.

```bash
npm install -g ghstmail
ghstmail login
```

## Everything it does

| What | Command |
|---|---|
| Create an alias and copy it | `ghstmail new [label]` |
| Create one that self-destructs | `ghstmail new x --expires 24h` |
| List your aliases | `ghstmail alias list` |
| Read one alias | `ghstmail alias get <ref>` |
| Rename it, or change its expiry | `ghstmail alias update <ref>` |
| Stop delivery, keep the address | `ghstmail alias disable <ref>` |
| Delete an alias | `ghstmail alias rm <ref>` |
| Copy an existing address again | `ghstmail alias copy <ref>` |
| **Send mail as an alias** | **`ghstmail send`** |
| Block a sender by domain | `ghstmail filter add <domain>` |
| List or remove filters | `ghstmail filter list`, `filter rm` |
| Did mail arrive, and forward? | `ghstmail check <ref>` |
| Watch delivery live | `ghstmail watch [ref]` |
| Account and usage totals | `ghstmail account` |
| Who am I, which key, which scopes | `ghstmail whoami` |
| Log in without pasting a key | `ghstmail login` |
| Revoke this key and sign out | `ghstmail logout` |
| Diagnose a problem | `ghstmail doctor` |
| Shell completions | `ghstmail completion bash\|zsh\|fish` |

Every one of these is the same thing the HTTP API does, so anything here can be
scripted against [the API](https://ghstmail.space/docs) directly.

There is no command to read mail you received. GhstMail stores no email content,
so there is nothing for one to read. See
[What this cannot do](#what-this-cannot-do).

## The one you will actually use

```
$ ghstmail new github
github.k7f2q@ghstmail.space
  copied to clipboard  ·  label: github  ·  never expires
```

That is the whole point. One command, address on your clipboard, back to the
signup form.

```bash
# Throwaway that cleans itself up
ghstmail new "free trial" --expires 24h

# Did the confirmation email arrive?
ghstmail check github

# Block a sender across every alias
ghstmail filter add spam.example.com

# Watch mail land in real time
ghstmail watch github
```

## Logging in

`ghstmail login` uses the OAuth 2.0 Device Authorization Grant. It shows a short
code, you approve it in the dashboard while signed in, and the CLI receives an
API key. No key is ever typed into your shell, so none ends up in your history.

```
$ ghstmail login

  Open:  https://ghstmail.space/device
  Code:  K7FQ-2W9X

  Waiting for approval, expires in 10 minutes...
```

The key lands in `~/.config/ghstmail/credentials.json` at mode 0600. Revoke it
any time from the dashboard, or run `ghstmail logout`, which revokes it
server-side rather than only deleting the local copy.

For CI, set `GHSTMAIL_API_KEY` instead. When that variable is set the config
file is never read or written, so a pipeline cannot mutate a mounted home
directory.

## Commands

```
ghstmail new [label]            create an alias, copy it, print it
  --expires 7d  --no-copy  -q  --json

ghstmail alias list             --all --active --inactive --label <text> --json
ghstmail alias get <ref>
ghstmail alias update <ref>     --label <text> --expires 7d --clear-expiry
ghstmail alias enable <ref>     also: disable
ghstmail alias copy <ref>
ghstmail alias rm <ref>...      --yes

ghstmail filter list
ghstmail filter add <domain>    --action block|allow --alias <ref>
ghstmail filter rm <domain|id>

ghstmail check <ref>            did mail arrive, and was it forwarded
ghstmail watch [ref]            live counter changes  --interval 5s --jsonl

ghstmail send                   send mail as one of your aliases
  --from <ref> --to a@b.com[,c@d.com] --subject "..."
  --text "..." | --body <file|-> | --editor
  --cc  --dry-run  --json

ghstmail login                  --with-key --no-browser
ghstmail logout                 --local-only
ghstmail whoami
ghstmail account
ghstmail doctor
ghstmail completion bash|zsh|fish
```

A `<ref>` is an alias id, its full address, or its label, so
`ghstmail check github` works without looking anything up.

## Scripting

Data goes to stdout, decoration goes to stderr. So this gives you exactly an
address, nothing else:

```bash
EMAIL=$(ghstmail new signup -q)
```

`--json` emits the API's own object shapes, which means `jq` recipes transfer
between the CLI and the HTTP API unchanged:

```bash
ghstmail alias list --json | jq -r '.data[] | select(.active) | .address'
```

Exit codes are distinct enough to branch on:

| Code | Meaning |
|------|---------|
| 0 | success |
| 2 | usage error |
| 3 | not authenticated, run `ghstmail login` |
| 4 | the key lacks a required scope |
| 5 | not found |
| 6 | validation error |
| 8 | rate limited, see the printed retry hint |
| 9 | server error |
| 10 | network unreachable |
| 124 | timed out |

Every POST sends an `Idempotency-Key` automatically, so a retry after a dropped
connection returns the original alias instead of creating a second one.

## Sending

```bash
ghstmail send --from github --to someone@example.com \
  --subject "hello" --text "sent from an alias"
```

The recipient sees the alias, never your real address, and their reply comes
back through the alias to your real inbox. The message is DKIM-signed as
`ghstmail.space`.

Body from `--text`, `--body <file>`, `--body -` for stdin, or `--editor` to
compose in `$EDITOR`. Use `--dry-run` to see exactly what would go on the wire:

```
$ ghstmail send --from github --to a@example.com --subject "hi" --text "hello" --dry-run
From:    github.k7f2q@ghstmail.space
To:      a@example.com
Subject: hi

hello

  dry run, nothing sent
```

That is worth using, because nothing about a sent message is stored afterwards.

Sending needs a key with the **`messages:send`** scope, which is never granted
by default. Create one on the API keys page. Limits are 5 recipients per
message, all on one domain, and per-hour and per-day quotas per account.

## What this cannot do

There is no `inbox`, no `read`, and no way to see a subject or a sender of mail
you *received*. GhstMail does not store the content of your mail, which is the
entire design, so there is nothing for a command like that to read. `check` and
`watch` report delivery counters. Received mail only ever lands in your real
inbox.

`ghstmail reply` does not exist for the same reason: replying needs a stored
message to reply to. Reply from your real inbox instead and it goes out under
the alias.

## Configuration

| Setting | Precedence |
|---------|-----------|
| API key | `--api-key`, then `GHSTMAIL_API_KEY`, then the config file |
| Profile | `--profile`, then `GHSTMAIL_PROFILE`, then `default` |
| API URL | `--api-url`, then `GHSTMAIL_API_URL`, then the profile, then production |

Files live in `$XDG_CONFIG_HOME/ghstmail` (or `~/.config/ghstmail`), and
`%APPDATA%\ghstmail` on Windows.

Run `ghstmail doctor` when something looks wrong. It checks your Node version,
file permissions, whether the API is reachable, and whether your credential
still works.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test          # typecheck + build + offline unit checks
node bin/ghstmail.js --help
```

TypeScript compiles from `src/` to `dist/`. `bin/ghstmail.js` is deliberately
plain JavaScript and never compiled, because it has to parse on old Node in
order to print a useful message about the version.

### CI

Every push and pull request runs, across Node 20.10, 20, 22 and 24:

- type check, build, and the offline unit checks
- the CLI actually starting, and exiting 3 with no credentials
- a Node 18 job asserting `bin/ghstmail.js` prints version guidance instead of
  a stack trace
- a packaging job asserting the tarball contains `bin/`, `dist/` and the
  declarations, and no TypeScript sources

### Releasing

Two ways, both ending in a published version, a git tag, and a GitHub release.

**From the browser.** Actions → Release → Run workflow → pick `patch`, `minor`
or `major`. It bumps the version, commits, tags, pushes, publishes with
provenance, and cuts the release. Nothing to run locally. Tick `dry_run` to
build and pack without publishing.

**From your laptop**, if you prefer:

```bash
npm version patch        # or minor / major
git push --follow-tags
```

Either way the workflow refuses to republish a version that already exists on
npm, and refuses a tag that disagrees with `package.json`.

One-time setup: add an `NPM_TOKEN` repository secret. It needs to be a granular
access token with read and write on packages and **Bypass 2FA** enabled, or a
classic Automation token, otherwise npm rejects the publish for want of an OTP.

```bash
gh secret set NPM_TOKEN --repo govindup63/ghstmail-cli
```

## Links

- [API reference](https://ghstmail.space/docs)
- [OpenAPI spec](https://api.ghstmail.space/v1/openapi.json)
- [Dashboard](https://ghstmail.space/dashboard)

## License

MIT
