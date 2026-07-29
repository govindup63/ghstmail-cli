import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";

import {
  CliError, DEFAULT_API, EXIT, VERSION,
  apiBase, credentialsPath, listAll, profileName,
  readCredentials, request, resolveAuth, warnIfLoose, writeCredentials,
} from "./client";
import type { ApiResponse } from "./client";
import type {
  Account, Alias, ApiKey, CommandContext, DeviceSession, DeviceToken, Filter, Flags,
  ListResponse, Message,
} from "./types";

/* ------------------------------------------------------------------- output */

const isTty = (): boolean => Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string, s: string): string => (isTty() ? `[${code}m${s}[0m` : s);
const dim = (s: string) => paint("2", s);
const bold = (s: string) => paint("1", s);
const gold = (s: string) => paint("33", s);
const green = (s: string) => paint("32", s);
const red = (s: string) => paint("31", s);

/**
 * Data goes to stdout, everything decorative goes to stderr, so
 * `EMAIL=$(ghstmail new)` yields exactly an address.
 */
const out = (s = ""): void => void process.stdout.write(`${s}\n`);
const note = (s = ""): void => void process.stderr.write(`${s}\n`);

function relative(iso: string | null): string {
  if (!iso) return "never";
  const delta = Date.now() - new Date(iso).getTime();
  const future = delta < 0;
  const secs = Math.abs(delta) / 1000;
  const units: Array<[string, number]> = [["d", 86400], ["h", 3600], ["m", 60], ["s", 1]];
  for (const [suffix, size] of units) {
    if (secs >= size) {
      const n = Math.floor(secs / size);
      return future ? `in ${n}${suffix}` : `${n}${suffix} ago`;
    }
  }
  return future ? "in a moment" : "just now";
}

interface Column<T> {
  header: string;
  value: (row: T) => string | number;
}

function table<T>(rows: T[], columns: Array<Column<T>>): void {
  if (rows.length === 0) return;
  const widths = columns.map((c) =>
    Math.max(c.header.length, ...rows.map((r) => String(c.value(r) ?? "").length))
  );
  const piped = !process.stdout.isTTY;
  const sep = piped ? "\t" : "  ";

  out(dim(columns.map((c, i) => (piped ? c.header : c.header.padEnd(widths[i]!))).join(sep)));
  for (const row of rows) {
    out(
      columns
        .map((c, i) => {
          const v = String(c.value(row) ?? "");
          return piped ? v : v.padEnd(widths[i]!);
        })
        .join(sep)
        .trimEnd()
    );
  }
}

/* ---------------------------------------------------------------- clipboard */

function copyToClipboard(text: string): string | null {
  const candidates: Array<[string, string[]]> =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : process.platform === "win32"
        ? [["clip.exe", []]]
        : [
            ["wl-copy", []],
            ["xclip", ["-selection", "clipboard"]],
            ["xsel", ["--clipboard", "--input"]],
          ];

  for (const [cmd, args] of candidates) {
    const result = spawnSync(cmd, args, { input: text });
    if (!result.error && result.status === 0) return cmd;
  }

  // Nothing local worked, which is normal over SSH. OSC 52 asks the terminal
  // emulator itself to set the clipboard, so it crosses the connection.
  if (process.stderr.isTTY) {
    process.stderr.write(`]52;c;${Buffer.from(text).toString("base64")}`);
    return "terminal (OSC 52)";
  }
  return null;
}

/* -------------------------------------------------------------- arg parsing */

const BOOLEAN_FLAGS = new Set([
  "json", "jsonl", "help", "version", "quiet", "q", "all", "yes", "no-copy",
  "active", "inactive", "no-browser", "local-only", "with-key", "clear-expiry",
  "dry-run", "editor",
]);

export function parseArgs(argv: string[]): { flags: Flags; positional: string[] } {
  const flags: Flags = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (inline !== undefined) flags[name] = inline;
      else if (BOOLEAN_FLAGS.has(name)) flags[name] = true;
      else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) flags[name] = true;
        else {
          flags[name] = next;
          i += 1;
        }
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      flags[arg.slice(1)] = true;
    } else {
      positional.push(arg);
    }
  }

  if (flags["q"]) flags["quiet"] = true;
  return { flags, positional };
}

const str = (flags: Flags, name: string): string | undefined =>
  typeof flags[name] === "string" ? (flags[name] as string) : undefined;

/** "7d", "12h", "30m", "90s", or bare seconds. */
export function parseDuration(value: string | boolean | undefined): number | undefined {
  if (value === undefined || value === true || value === false) return undefined;
  const match = String(value).match(/^(\d+)\s*([smhdw]?)$/i);
  if (!match) {
    throw new CliError(`Cannot read '${value}' as a duration. Try 30m, 12h, 7d.`, EXIT.USAGE);
  }
  const unit = (match[2] || "s").toLowerCase() as "s" | "m" | "h" | "d" | "w";
  return Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[unit];
}

/* --------------------------------------------------------------------- auth */

function requireAuth(flags: Flags): string {
  warnIfLoose();
  const auth = resolveAuth(flags);
  if (!auth) {
    throw new CliError(
      "Not logged in. Run: ghstmail login\n  (or set GHSTMAIL_API_KEY, or pass --api-key)",
      EXIT.AUTH
    );
  }
  return auth.key;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Accepts an alias id, a full address, a bare local part, or a label. */
async function resolveAlias(ref: string | undefined, flags: Flags, key: string): Promise<Alias> {
  if (!ref) throw new CliError("Which alias? Pass an id, an address, or a label.", EXIT.USAGE);

  if (UUID.test(ref)) {
    const { data } = await request<Alias>(`/aliases/${ref}`, { flags, key });
    return data!;
  }

  const all = await listAll<Alias>("/aliases", { flags, key });
  const needle = ref.toLowerCase();
  const matches = all.filter(
    (a) =>
      a.address.toLowerCase() === needle ||
      a.address.split("@")[0]!.toLowerCase() === needle ||
      (a.label || "").toLowerCase() === needle
  );

  if (matches.length === 0) {
    throw new CliError(`No alias matching '${ref}'. Run: ghstmail alias list`, EXIT.NOT_FOUND);
  }
  if (matches.length > 1) {
    throw new CliError(
      `'${ref}' matches ${matches.length} aliases. Use the id:\n` +
        matches.map((m) => `  ${m.id}  ${m.address}`).join("\n"),
      EXIT.USAGE
    );
  }
  return matches[0]!;
}

/* ----------------------------------------------------------------- commands */

type Handler = (ctx: CommandContext) => Promise<void>;
type CommandGroup = Record<string, Handler>;

async function cmdNew({ flags, positional }: CommandContext): Promise<void> {
  const key = requireAuth(flags);
  const label = str(flags, "label") || positional[0];
  const expiresIn = parseDuration(flags["expires"]);
  const localPart = str(flags, "local-part");

  const { data } = await request<Alias>("/aliases", {
    method: "POST",
    flags,
    key,
    body: {
      ...(label ? { label } : {}),
      ...(expiresIn ? { expires_in: expiresIn } : {}),
      ...(localPart ? { local_part: localPart } : {}),
    },
  });
  const alias = data!;

  if (flags["json"]) return out(JSON.stringify(alias, null, 2));

  out(alias.address);
  if (flags["quiet"]) return;

  const bits: string[] = [];
  if (!flags["no-copy"]) {
    bits.push(copyToClipboard(alias.address) ? "copied to clipboard" : "could not reach a clipboard");
  }
  if (alias.label) bits.push(`label: ${alias.label}`);
  bits.push(alias.expires_at ? `expires ${relative(alias.expires_at)}` : "never expires");
  note(dim(`  ${bits.join("  ·  ")}`));
}

async function setActive({ flags, positional }: CommandContext, active: boolean): Promise<void> {
  const key = requireAuth(flags);
  const alias = await resolveAlias(positional[0], flags, key);
  const { data } = await request<Alias>(`/aliases/${alias.id}`, {
    method: "PATCH", flags, key, body: { active },
  });
  if (flags["json"]) return out(JSON.stringify(data, null, 2));
  note(`${data!.address} is now ${data!.active ? "active" : "off"}`);
}

const aliasCommands: CommandGroup = {
  async list({ flags }) {
    const key = requireAuth(flags);
    const max = flags["all"] ? Infinity : Number(str(flags, "limit")) || 50;
    let rows = await listAll<Alias>("/aliases", { flags, key, max });

    if (flags["active"]) rows = rows.filter((a) => a.active);
    if (flags["inactive"]) rows = rows.filter((a) => !a.active);
    const labelFilter = str(flags, "label");
    if (labelFilter) {
      rows = rows.filter((a) => (a.label || "").toLowerCase().includes(labelFilter.toLowerCase()));
    }

    if (flags["json"]) {
      return out(JSON.stringify({ object: "list", data: rows, has_more: false }, null, 2));
    }
    if (flags["jsonl"]) {
      rows.forEach((r) => out(JSON.stringify(r)));
      return;
    }
    if (rows.length === 0) {
      note("No aliases yet. Create one with: ghstmail new");
      return;
    }

    table<Alias>(rows, [
      { header: "ADDRESS", value: (r) => r.address },
      { header: "LABEL", value: (r) => r.label || "-" },
      { header: "STATE", value: (r) => (r.active ? "active" : "off") },
      { header: "RECV", value: (r) => r.emails_received },
      { header: "FWD", value: (r) => r.emails_forwarded },
      { header: "EXPIRES", value: (r) => (r.expires_at ? relative(r.expires_at) : "never") },
      { header: "CREATED", value: (r) => relative(r.created_at) },
    ]);
  },

  async get({ flags, positional }) {
    const key = requireAuth(flags);
    const alias = await resolveAlias(positional[0], flags, key);
    if (flags["json"]) return out(JSON.stringify(alias, null, 2));
    out(bold(alias.address));
    note(
      [
        `  id         ${alias.id}`,
        `  label      ${alias.label || "-"}`,
        `  state      ${alias.active ? "active" : "off"}`,
        `  received   ${alias.emails_received}`,
        `  forwarded  ${alias.emails_forwarded}`,
        `  expires    ${alias.expires_at ? `${alias.expires_at} (${relative(alias.expires_at)})` : "never"}`,
        `  created    ${alias.created_at}`,
      ].join("\n")
    );
  },

  async create(ctx) {
    return cmdNew({ ...ctx, flags: { ...ctx.flags, "no-copy": true } });
  },

  async update({ flags, positional }) {
    const key = requireAuth(flags);
    const alias = await resolveAlias(positional[0], flags, key);
    const body: Record<string, unknown> = {};

    const label = str(flags, "label");
    if (label !== undefined) body["label"] = label;
    if (flags["clear-expiry"]) body["expires_at"] = null;
    const expiresIn = parseDuration(flags["expires"]);
    if (expiresIn) body["expires_in"] = expiresIn;

    if (Object.keys(body).length === 0) {
      throw new CliError("Nothing to change. Try --label, --expires or --clear-expiry.", EXIT.USAGE);
    }

    const { data } = await request<Alias>(`/aliases/${alias.id}`, { method: "PATCH", flags, key, body });
    if (flags["json"]) return out(JSON.stringify(data, null, 2));
    note(`Updated ${data!.address}`);
  },

  enable: (ctx) => setActive(ctx, true),
  disable: (ctx) => setActive(ctx, false),

  async copy({ flags, positional }) {
    const key = requireAuth(flags);
    const alias = await resolveAlias(positional[0], flags, key);
    out(alias.address);
    const via = copyToClipboard(alias.address);
    if (!flags["quiet"]) note(dim(via ? "  copied to clipboard" : "  could not reach a clipboard"));
  },

  async rm({ flags, positional }) {
    const key = requireAuth(flags);
    if (positional.length === 0) throw new CliError("Which alias? Pass an id or address.", EXIT.USAGE);

    for (const ref of positional) {
      const alias = await resolveAlias(ref, flags, key);
      if (!flags["yes"] && !(await confirm(`Delete ${alias.address}? This cannot be undone.`))) {
        note("Skipped.");
        continue;
      }
      await request(`/aliases/${alias.id}`, { method: "DELETE", flags, key });
      note(`Deleted ${alias.address}`);
    }
  },
};

const filterCommands: CommandGroup = {
  async list({ flags }) {
    const key = requireAuth(flags);
    const rows = await listAll<Filter>("/filters", { flags, key });
    if (flags["json"]) {
      return out(JSON.stringify({ object: "list", data: rows, has_more: false }, null, 2));
    }
    if (rows.length === 0) {
      note("No filters. Block a sender with: ghstmail filter add spam.example.com");
      return;
    }
    table<Filter>(rows, [
      { header: "DOMAIN", value: (r) => r.domain },
      { header: "ACTION", value: (r) => r.action },
      { header: "SCOPE", value: (r) => (r.alias_id ? "one alias" : "all aliases") },
      { header: "CREATED", value: (r) => relative(r.created_at) },
      { header: "ID", value: (r) => r.id },
    ]);
  },

  async add({ flags, positional }) {
    const key = requireAuth(flags);
    const domain = positional[0];
    if (!domain) {
      throw new CliError("Which domain? e.g. ghstmail filter add spam.example.com", EXIT.USAGE);
    }

    const aliasRef = str(flags, "alias");
    const aliasId = aliasRef ? (await resolveAlias(aliasRef, flags, key)).id : null;

    const { data } = await request<Filter>("/filters", {
      method: "POST", flags, key,
      body: {
        domain,
        action: str(flags, "action") === "allow" ? "allow" : "block",
        ...(aliasId ? { alias_id: aliasId } : {}),
      },
    });
    if (flags["json"]) return out(JSON.stringify(data, null, 2));
    note(
      `${data!.action === "block" ? "Blocking" : "Allowing"} ${data!.domain} ` +
        `${aliasId ? "on one alias" : "on all aliases"}`
    );
  },

  async rm({ flags, positional }) {
    const key = requireAuth(flags);
    const ref = positional[0];
    if (!ref) throw new CliError("Which filter? Pass an id or a domain.", EXIT.USAGE);

    let id = ref;
    if (!UUID.test(ref)) {
      const all = await listAll<Filter>("/filters", { flags, key });
      const matches = all.filter((f) => f.domain === ref.toLowerCase());
      if (matches.length === 0) throw new CliError(`No filter for '${ref}'.`, EXIT.NOT_FOUND);
      if (matches.length > 1) {
        throw new CliError(`'${ref}' matches ${matches.length} filters; use an id.`, EXIT.USAGE);
      }
      id = matches[0]!.id;
    }
    await request(`/filters/${id}`, { method: "DELETE", flags, key });
    note(`Removed filter ${ref}`);
  },
};

async function cmdCheck({ flags, positional }: CommandContext): Promise<void> {
  const key = requireAuth(flags);
  const alias = await resolveAlias(positional[0], flags, key);
  const filters = await listAll<Filter>("/filters", { flags, key });
  const applicable = filters.filter((f) => !f.alias_id || f.alias_id === alias.id);

  if (flags["json"]) return out(JSON.stringify({ alias, filters: applicable }, null, 2));

  out(bold(alias.address));
  note(
    [
      `  label      ${alias.label || "-"}`,
      `  state      ${alias.active ? "active" : "off"}` +
        (alias.expires_at ? `, expires ${relative(alias.expires_at)}` : ""),
      `  received   ${alias.emails_received}`,
      `  forwarded  ${alias.emails_forwarded}`,
      applicable.length
        ? `  filters    ${applicable.length} rule${applicable.length === 1 ? "" : "s"} could apply ` +
          `(${applicable.map((f) => `${f.action}: ${f.domain}`).join(", ")})`
        : "  filters    none",
    ].join("\n")
  );

  if (alias.emails_received > alias.emails_forwarded) {
    note(
      dim(
        `\n  ${alias.emails_received - alias.emails_forwarded} received but not forwarded, ` +
          "most likely a filter rule."
      )
    );
  }
  note(dim("\n  GhstMail does not store email, so the contents are only in your real inbox."));
}

async function cmdWatch({ flags, positional }: CommandContext): Promise<void> {
  const key = requireAuth(flags);
  const intervalMs = Math.max(2, parseDuration(flags["interval"]) ?? 5) * 1000;
  const target = positional[0] ? await resolveAlias(positional[0], flags, key) : null;

  note(`Watching ${target ? target.address : "all aliases"} every ${intervalMs / 1000}s. Ctrl-C to stop.`);
  note(dim("Counters only: GhstMail stores no message content.\n"));

  const seen = new Map<string, Alias>();
  let etag: string | null = null;

  for (;;) {
    // If-None-Match keeps a tight poll almost free for the server: an unchanged
    // list comes back as a 304 with no body.
    // Annotated explicitly: without it TypeScript tries to infer this response
    // from a call whose headers read `etag`, which is then assigned from the
    // same response, and reports a circular reference.
    const response: ApiResponse<ListResponse<Alias>> = await request<ListResponse<Alias>>(
      "/aliases?limit=100",
      { flags, key, headers: etag ? { "If-None-Match": etag } : {} }
    );
    const { status, data, res } = response;

    if (status !== 304 && data) {
      etag = res.headers.get("etag") ?? etag;
      for (const alias of data.data) {
        if (target && alias.id !== target.id) continue;
        const previous = seen.get(alias.id);
        if (previous) {
          const dRecv = alias.emails_received - previous.emails_received;
          const dFwd = alias.emails_forwarded - previous.emails_forwarded;
          if (dRecv || dFwd) {
            if (flags["jsonl"]) {
              out(JSON.stringify({
                at: new Date().toISOString(),
                alias: alias.address,
                received: dRecv,
                forwarded: dFwd,
              }));
            } else {
              const stamp = new Date().toTimeString().slice(0, 8);
              const verdict = dFwd > 0 ? "delivered" : red("not forwarded, check filters");
              out(`${dim(stamp)}  ${alias.address}  ${gold(`received +${dRecv}`)}  forwarded +${dFwd}  ${verdict}`);
            }
          }
        }
        seen.set(alias.id, alias);
      }
    }

    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

const splitList = (value: string | undefined): string[] =>
  (value || "").split(",").map((s) => s.trim()).filter(Boolean);

// Body comes from --text, or --body <file>, or --body - for stdin, or $EDITOR.
async function resolveBody(flags: Flags): Promise<string> {
  const inline = str(flags, "text");
  if (inline) return inline;

  const source = str(flags, "body");
  if (source === "-") return readStdin();
  if (source) {
    try {
      return fs.readFileSync(source, "utf8");
    } catch {
      throw new CliError(`Cannot read '${source}'.`, EXIT.USAGE);
    }
  }

  if (flags["editor"]) return composeInEditor();

  // Piped input with no explicit --body is unambiguous enough to just use.
  if (!process.stdin.isTTY) return readStdin();

  throw new CliError(
    "No message body. Use --text \"...\", --body <file>, --body - to read stdin, or --editor.",
    EXIT.USAGE
  );
}

function composeInEditor(): string {
  const editor = process.env.VISUAL || process.env.EDITOR || "vi";
  const file = require("node:path").join(
    require("node:os").tmpdir(),
    `ghstmail-${Date.now()}.txt`
  );
  fs.writeFileSync(file, "", { mode: 0o600 });
  const result = spawnSync(editor, [file], { stdio: "inherit" });
  if (result.status !== 0) {
    fs.rmSync(file, { force: true });
    throw new CliError(`${editor} exited without saving.`, EXIT.USAGE);
  }
  const body = fs.readFileSync(file, "utf8");
  fs.rmSync(file, { force: true });
  if (!body.trim()) throw new CliError("Empty message, nothing sent.", EXIT.USAGE);
  return body;
}

async function cmdSend({ flags }: CommandContext): Promise<void> {
  const key = requireAuth(flags);

  const from = str(flags, "from");
  const to = splitList(str(flags, "to"));
  const cc = splitList(str(flags, "cc"));
  const subject = str(flags, "subject");

  if (!from) throw new CliError("Which alias to send from? Use --from <alias|id>.", EXIT.USAGE);
  if (to.length === 0) throw new CliError("No recipient. Use --to <address> (comma-separate for several).", EXIT.USAGE);
  if (!subject) throw new CliError("No subject. Use --subject \"...\".", EXIT.USAGE);

  const body = await resolveBody(flags);
  // Catch an empty body here rather than letting the API reject it: piping
  // nothing in is a local mistake, and it should read as a usage error (2)
  // rather than a validation error from the server (6).
  if (!body.trim()) {
    throw new CliError("The message body is empty, nothing sent.", EXIT.USAGE);
  }

  const alias = await resolveAlias(from, flags, key);

  if (flags["dry-run"]) {
    // The only chance to inspect the message, since nothing is stored after.
    out(`From:    ${alias.address}`);
    out(`To:      ${to.join(", ")}`);
    if (cc.length) out(`Cc:      ${cc.join(", ")}`);
    out(`Subject: ${subject}`);
    out("");
    out(body.trimEnd());
    note(dim("\n  dry run, nothing sent"));
    return;
  }

  const { data } = await request<Message>("/messages", {
    method: "POST", flags, key,
    body: {
      from: alias.id,
      to,
      ...(cc.length > 0 && { cc }),
      subject,
      text: body,
    },
  });
  const message = data!;

  if (flags["json"]) return out(JSON.stringify(message, null, 2));

  out(message.id);
  note(
    dim(
      `  sent from ${message.from} to ${message.to.join(", ")}  ·  ` +
        `${message.quota.per_day.used}/${message.quota.per_day.limit} today`
    )
  );
  if (message.rejected.length > 0) {
    note(red(`  rejected: ${message.rejected.join(", ")}`));
    process.exitCode = EXIT.ERROR;
  }
}

async function cmdAccount({ flags }: CommandContext): Promise<void> {
  const key = requireAuth(flags);
  const { data } = await request<Account>("/account", { flags, key });
  const account = data!;
  if (flags["json"]) return out(JSON.stringify(account, null, 2));
  out(bold(account.email));
  note(
    [
      `  aliases     ${account.aliases.active} active of ${account.aliases.total}`,
      `  received    ${account.usage.emails_received}`,
      `  forwarded   ${account.usage.emails_forwarded}`,
      `  mail domain ${account.mail_domain}`,
      `  key scopes  ${account.key.scopes.join(", ")}`,
      `  since       ${account.created_at.slice(0, 10)}`,
    ].join("\n")
  );
}

async function saveKey(key: string, name: string, flags: Flags, scope?: string): Promise<void> {
  const store = readCredentials();
  store.profiles = store.profiles || {};
  const base = apiBase(flags);
  store.profiles[name] = {
    key,
    api_url: base === DEFAULT_API ? undefined : base,
    created_at: new Date().toISOString(),
  };
  writeCredentials(store);

  const { data } = await request<Account>("/account", { flags, key });
  note("");
  note(`  Logged in as ${bold(data!.email)}`);
  note(dim(`  Key ${key.slice(0, 12)}…${key.slice(-4)}  ·  scopes: ${scope || data!.key.scopes.join(" ")}`));
  note(dim(`  Saved to ${credentialsPath()} (profile: ${name})`));
}

async function cmdLogin({ flags }: CommandContext): Promise<void> {
  const name = profileName(flags);

  if (flags["with-key"]) {
    const pasted = (await readStdin()).trim();
    if (!pasted.startsWith("gm_live_")) {
      throw new CliError("That does not look like a GhstMail key (they start with gm_live_).", EXIT.USAGE);
    }
    return saveKey(pasted, name, flags);
  }

  const { data } = await request<DeviceSession>("/device/authorize", {
    method: "POST", flags,
    body: { client_id: "ghstmail-cli", device_name: `${os.hostname()} (${process.platform})` },
  });
  const session = data!;

  note("");
  note(`  Open:  ${bold(session.verification_uri)}`);
  note(`  Code:  ${gold(bold(session.user_code))}`);
  note("");
  note(dim(`  Waiting for approval, expires in ${Math.floor(session.expires_in / 60)} minutes...`));

  if (!flags["no-browser"]) openBrowser(session.verification_uri_complete);

  let intervalMs = session.interval * 1000;
  const deadline = Date.now() + session.expires_in * 1000;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs + Math.random() * 500));
    try {
      const token = await request<DeviceToken>("/device/token", {
        method: "POST", flags,
        body: {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: session.device_code,
          client_id: "ghstmail-cli",
        },
      });
      return saveKey(token.data!.access_token, name, flags, token.data!.scope);
    } catch (err) {
      const oauth = err instanceof CliError ? err.oauthError : undefined;
      if (oauth === "authorization_pending") continue;
      if (oauth === "slow_down") {
        intervalMs += 5000;
        continue;
      }
      if (oauth === "access_denied") throw new CliError("Request denied in the dashboard.", EXIT.AUTH);
      if (oauth === "expired_token") {
        throw new CliError("The code expired. Run ghstmail login again.", EXIT.AUTH);
      }
      throw err;
    }
  }

  throw new CliError("Timed out waiting for approval.", EXIT.AUTH);
}

async function cmdLogout({ flags }: CommandContext): Promise<void> {
  const name = profileName(flags);
  const auth = resolveAuth(flags);
  if (!auth) {
    note("Not logged in.");
    return;
  }

  if (!flags["local-only"]) {
    try {
      await request("/keys/current", { method: "DELETE", flags, key: auth.key });
      note("Revoked the key on the server.");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      note(dim(`Could not revoke on the server (${message}); removing the local copy anyway.`));
    }
  }

  const store = readCredentials();
  delete store.profiles?.[name];
  writeCredentials(store);
  note(`Logged out of profile '${name}'.`);
}

async function cmdWhoami({ flags }: CommandContext): Promise<void> {
  const auth = resolveAuth(flags);
  if (!auth) throw new CliError("Not logged in. Run: ghstmail login", EXIT.AUTH);
  const { data } = await request<Account>("/account", { flags, key: auth.key });
  if (flags["json"]) return out(JSON.stringify(data, null, 2));
  out(data!.email);
  note(
    dim(
      `  key ${auth.key.slice(0, 12)}…${auth.key.slice(-4)}  ·  ` +
        `scopes: ${data!.key.scopes.join(", ")}  ·  via ${auth.source}`
    )
  );
}

async function cmdDoctor({ flags }: CommandContext): Promise<void> {
  const results: Array<{ name: string; ok: boolean; detail: string }> = [];
  const record = (name: string, ok: boolean, detail = ""): void => void results.push({ name, ok, detail });

  record("node version", true, process.versions.node);

  try {
    const mode = fs.statSync(credentialsPath()).mode & 0o777;
    record("credentials permissions", process.platform === "win32" || !(mode & 0o077), mode.toString(8));
  } catch {
    record("credentials file", false, "not found, run ghstmail login");
  }

  const started = Date.now();
  try {
    await request("/health", { flags });
    record("api reachable", true, `${Date.now() - started}ms`);
  } catch (err) {
    record("api reachable", false, err instanceof Error ? err.message : String(err));
  }

  try {
    const { data } = await request<{ ready: boolean; checks: Record<string, string> }>("/ready", { flags });
    record("api dependencies", Boolean(data?.ready), JSON.stringify(data?.checks));
  } catch (err) {
    record("api dependencies", false, err instanceof Error ? err.message : String(err));
  }

  const auth = resolveAuth(flags);
  if (auth) {
    try {
      const { data } = await request<Account>("/account", { flags, key: auth.key });
      record("credential valid", true, `${data!.email} (${data!.key.scopes.length} scopes)`);
    } catch (err) {
      record("credential valid", false, err instanceof Error ? err.message : String(err));
    }
  } else {
    record("credential present", false, "not logged in");
  }

  const clipTool =
    process.platform === "darwin" ? "pbcopy" : process.platform === "win32" ? "clip.exe" : "wl-copy or xclip";
  record("clipboard tool", true, clipTool);

  for (const r of results) {
    out(`${r.ok ? green("ok  ") : red("fail")}  ${r.name.padEnd(26)} ${dim(r.detail)}`);
  }
  if (results.some((r) => !r.ok)) process.exitCode = EXIT.ERROR;
}

const COMMAND_WORDS =
  "new alias filter check watch send account login logout whoami doctor completion version help";

async function cmdCompletion({ positional }: CommandContext): Promise<void> {
  const shell = positional[0];
  if (shell === "bash") {
    out(`_ghstmail(){ COMPREPLY=($(compgen -W "${COMMAND_WORDS}" -- "\${COMP_WORDS[1]}")); }`);
    out("complete -F _ghstmail ghstmail");
  } else if (shell === "zsh") {
    out("#compdef ghstmail");
    out(`_arguments "1: :(${COMMAND_WORDS})"`);
  } else if (shell === "fish") {
    out(`complete -c ghstmail -n __fish_use_subcommand -a "${COMMAND_WORDS}"`);
  } else {
    throw new CliError("Pick a shell: bash, zsh or fish.", EXIT.USAGE);
  }
}

async function cmdVersion(): Promise<void> {
  out(`ghstmail/${VERSION} node/${process.versions.node} ${process.platform}-${process.arch}`);
}

/* ------------------------------------------------------------------ helpers */

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
    });
    process.stdin.on("end", () => resolve(buf));
  });
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new CliError(`${question} Refusing to guess with no terminal; pass --yes.`, EXIT.USAGE);
  }
  process.stderr.write(`${question} [y/N] `);
  const answer = await new Promise<string>((resolve) => {
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.once("data", (d) => {
      process.stdin.pause();
      resolve(String(d).trim().toLowerCase());
    });
  });
  return answer === "y" || answer === "yes";
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  spawnSync(cmd, [url], { stdio: "ignore" });
}

const HELP = `${bold("ghstmail")} ${dim(VERSION)} - disposable email aliases from the terminal

${bold("The one you will use")}
  ghstmail new [label]            create an alias, copy it, print it
    --expires 7d                  self-destruct after a duration
    --no-copy  -q  --json

${bold("Aliases")}
  ghstmail alias list             --all --active --inactive --label <text> --json
  ghstmail alias get <ref>
  ghstmail alias update <ref>     --label <text> --expires 7d --clear-expiry
  ghstmail alias enable <ref>     also: disable
  ghstmail alias copy <ref>
  ghstmail alias rm <ref>...      --yes

${bold("Filters")}
  ghstmail filter list
  ghstmail filter add <domain>    --action block|allow --alias <ref>
  ghstmail filter rm <domain|id>

${bold("Delivery")}
  ghstmail check <ref>            did mail arrive, and was it forwarded
  ghstmail watch [ref]            live counter changes  --interval 5s --jsonl

${bold("Sending")}
  ghstmail send                   send mail as one of your aliases
    --from <ref>  --to a@b.com[,c@d.com]  --subject "..."
    --text "..." | --body <file|-> | --editor
    --cc  --dry-run  --json
    ${dim("needs a key with the messages:send scope")}

${bold("Account")}
  ghstmail login                  approve in the dashboard  --with-key --no-browser
  ghstmail logout                 --local-only
  ghstmail whoami
  ghstmail account
  ghstmail doctor

${dim("A <ref> is an alias id, its full address, or its label.")}
${dim("Docs: https://ghstmail.space/docs")}

${bold("Note")} GhstMail stores no email content, so there is no inbox command and
never will be. ${dim("check")} and ${dim("watch")} report delivery counters; the mail itself
only ever lands in your real inbox.
`;

const commands: Record<string, Handler | CommandGroup> = {
  new: cmdNew,
  alias: aliasCommands,
  filter: filterCommands,
  check: cmdCheck,
  watch: cmdWatch,
  send: cmdSend,
  account: cmdAccount,
  login: cmdLogin,
  logout: cmdLogout,
  whoami: cmdWhoami,
  doctor: cmdDoctor,
  completion: cmdCompletion,
  version: cmdVersion,
};

/* --------------------------------------------------------------------- main */

export async function main(argv: string[]): Promise<void> {
  const { flags, positional } = parseArgs(argv);

  if (flags["version"]) return cmdVersion();
  if (flags["help"] || positional.length === 0) {
    process.stderr.write(HELP);
    return;
  }

  const [name, ...rest] = positional as [string, ...string[]];
  const entry = commands[name];

  if (!entry) {
    process.stderr.write(`${red("Unknown command")} '${name}'. Run ghstmail --help.\n`);
    process.exit(EXIT.USAGE);
  }

  try {
    if (typeof entry === "function") {
      await entry({ flags, positional: rest });
    } else {
      const [sub, ...tail] = rest;
      const handler = sub ? entry[sub] : undefined;
      if (!handler) {
        process.stderr.write(
          `${red("Unknown subcommand")} '${name} ${sub ?? ""}'. Options: ${Object.keys(entry).join(", ")}\n`
        );
        process.exit(EXIT.USAGE);
      }
      await handler({ flags, positional: tail });
    }
  } catch (err) {
    if (err instanceof CliError) {
      process.stderr.write(`${red("Error")}: ${err.message}\n`);
      if (err.apiCode) process.stderr.write(dim(`  code:       ${err.apiCode}\n`));
      if (err.apiParam) process.stderr.write(dim(`  parameter:  ${err.apiParam}\n`));
      if (err.retryAfter) process.stderr.write(dim(`  retry in:   ${err.retryAfter}s\n`));
      if (err.requestId) process.stderr.write(dim(`  request id: ${err.requestId}\n`));
      process.exit(err.exitCode);
    }
    const message = err instanceof Error ? err.stack || err.message : String(err);
    process.stderr.write(`${red("Unexpected error")}: ${message}\n`);
    process.exit(EXIT.ERROR);
  }
}
