import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

import type { ApiErrorEnvelope, Credentials, Flags, ListResponse } from "./types";

export const DEFAULT_API = "https://api.ghstmail.space/v1";

// Read from package.json at runtime so the version is never duplicated.
export const VERSION: string = (() => {
  try {
    return require("../package.json").version as string;
  } catch {
    return "0.0.0";
  }
})();

/**
 * Exit codes are part of the interface: a wrapper script needs to distinguish
 * "log in again" from "sleep and retry" without parsing English.
 */
export const EXIT = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  FORBIDDEN: 4,
  NOT_FOUND: 5,
  INVALID: 6,
  CONFLICT: 7,
  RATE_LIMITED: 8,
  SERVER: 9,
  NETWORK: 10,
  TIMEOUT: 124,
} as const;

const STATUS_TO_EXIT: Record<number, number> = {
  400: EXIT.INVALID,
  401: EXIT.AUTH,
  403: EXIT.FORBIDDEN,
  404: EXIT.NOT_FOUND,
  409: EXIT.CONFLICT,
  422: EXIT.INVALID,
  429: EXIT.RATE_LIMITED,
};

export interface CliErrorExtra {
  apiCode?: string;
  apiParam?: string;
  requestId?: string;
  retryAfter?: string | null;
  oauthError?: string;
}

export class CliError extends Error {
  readonly exitCode: number;
  apiCode?: string;
  apiParam?: string;
  requestId?: string;
  retryAfter?: string | null;
  oauthError?: string;

  constructor(message: string, exitCode: number = EXIT.ERROR, extra: CliErrorExtra = {}) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    Object.assign(this, extra);
  }
}

/* --------------------------------------------------------------- credentials */

export function configDir(): string {
  if (process.platform === "win32" && process.env.APPDATA) {
    return path.join(process.env.APPDATA, "ghstmail");
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "ghstmail");
}

export const credentialsPath = (): string => path.join(configDir(), "credentials.json");

export function readCredentials(): Credentials {
  try {
    return JSON.parse(fs.readFileSync(credentialsPath(), "utf8")) as Credentials;
  } catch {
    return { profiles: {} };
  }
}

/**
 * Written atomically, and 0600 before any bytes land, so a crash can never
 * leave a world-readable file containing an API key.
 */
export function writeCredentials(data: Credentials): void {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = credentialsPath();
  const tmp = `${target}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

const flagString = (flags: Flags, name: string): string | undefined => {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
};

export function profileName(flags: Flags): string {
  return flagString(flags, "profile") || process.env.GHSTMAIL_PROFILE || "default";
}

export interface ResolvedAuth {
  key: string;
  source: string;
}

/**
 * Precedence: flag, then environment, then the config file. When the
 * environment supplies the key the config file is never touched, so a CI run
 * cannot mutate a mounted home directory.
 */
export function resolveAuth(flags: Flags): ResolvedAuth | null {
  const fromFlag = flagString(flags, "api-key");
  if (fromFlag) return { key: fromFlag, source: "--api-key" };
  if (process.env.GHSTMAIL_API_KEY) {
    return { key: process.env.GHSTMAIL_API_KEY, source: "GHSTMAIL_API_KEY" };
  }
  const name = profileName(flags);
  const stored = readCredentials().profiles?.[name];
  if (stored?.key) return { key: stored.key, source: `profile '${name}'` };
  return null;
}

export function apiBase(flags: Flags): string {
  return (
    flagString(flags, "api-url") ||
    process.env.GHSTMAIL_API_URL ||
    readCredentials().profiles?.[profileName(flags)]?.api_url ||
    DEFAULT_API
  );
}

export function warnIfLoose(): void {
  if (process.platform === "win32") return;
  try {
    const mode = fs.statSync(credentialsPath()).mode & 0o777;
    if (mode & 0o077) {
      process.stderr.write(
        `warning: ${credentialsPath()} is mode ${mode.toString(8)}; it holds an API key.\n` +
          `         fix with: chmod 600 ${credentialsPath()}\n`
      );
    }
  } catch {
    /* no credentials file yet */
  }
}

/* ------------------------------------------------------------------ requests */

export interface RequestOptions {
  method?: string;
  body?: unknown;
  flags?: Flags;
  key?: string;
  headers?: Record<string, string>;
}

export interface ApiResponse<T> {
  status: number;
  data: T | null;
  res: Response;
}

export async function request<T = unknown>(
  pathname: string,
  { method = "GET", body, flags = {}, key, headers = {} }: RequestOptions = {}
): Promise<ApiResponse<T>> {
  const base = apiBase(flags);
  const url = `${base}${pathname}`;
  const timeoutMs = (Number(flagString(flags, "timeout")) || 30) * 1000;

  const requestHeaders: Record<string, string> = {
    "User-Agent": `ghstmail-cli/${VERSION} (${process.platform} ${process.arch}; node ${process.versions.node})`,
    Accept: "application/json",
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
    ...headers,
  };

  const init: RequestInit = { method, signal: AbortSignal.timeout(timeoutMs) };

  if (body !== undefined) {
    requestHeaders["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
    // Every POST carries an idempotency key whether or not the caller asked, so
    // a dropped connection can be retried without risking a duplicate alias.
    if (method === "POST" && !requestHeaders["Idempotency-Key"]) {
      requestHeaders["Idempotency-Key"] = crypto.randomUUID();
    }
  }

  init.headers = requestHeaders;

  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw networkError(err, base, timeoutMs);
  }

  if (res.status === 204 || res.status === 304) return { status: res.status, data: null, res };

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON, likely an upstream error page */
  }

  if (!res.ok) throw fromResponse(res, data, text);
  return { status: res.status, data: data as T, res };
}

function hostOf(base: string): string {
  try {
    return new URL(base).host;
  } catch {
    return base;
  }
}

function networkError(err: unknown, base: string, timeoutMs: number): CliError {
  const error = err as { name?: string; message?: string; cause?: { code?: string } };
  const host = hostOf(base);

  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return new CliError(`Request to ${host} timed out after ${timeoutMs / 1000}s.`, EXIT.TIMEOUT);
  }
  const code = error.cause?.code ?? "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return new CliError(`Cannot resolve ${host}. Check your connection or DNS.`, EXIT.NETWORK);
  }
  if (code === "ECONNREFUSED" || code === "ECONNRESET") {
    return new CliError(`Cannot reach ${host}. Try: ghstmail doctor`, EXIT.NETWORK);
  }
  if (code.includes("CERT") || code.includes("SSL")) {
    return new CliError(
      `TLS verification failed for ${host}. Behind a corporate proxy? Set NODE_EXTRA_CA_CERTS.`,
      EXIT.NETWORK
    );
  }
  return new CliError(`Network error talking to ${host}: ${error.message ?? "unknown"}`, EXIT.NETWORK);
}

function fromResponse(res: Response, data: unknown, text: string): CliError {
  const exit = STATUS_TO_EXIT[res.status] ?? (res.status >= 500 ? EXIT.SERVER : EXIT.ERROR);
  const envelope = (data as ApiErrorEnvelope | { error?: string; error_description?: string } | null)?.error;

  if (envelope && typeof envelope === "object") {
    const err = envelope as ApiErrorEnvelope["error"];
    return new CliError(err.message || "Request failed", exit, {
      apiCode: err.code,
      apiParam: err.param,
      requestId: (data as ApiErrorEnvelope).request_id,
      retryAfter: res.headers.get("retry-after"),
    });
  }

  // The device-token endpoint speaks RFC 8628, where `error` is a flat string.
  if (typeof envelope === "string") {
    const oauth = data as { error: string; error_description?: string };
    return new CliError(oauth.error_description || oauth.error, exit, { oauthError: oauth.error });
  }

  return new CliError(
    `HTTP ${res.status} from the API${text ? `: ${text.slice(0, 200)}` : ""}`,
    exit
  );
}

/**
 * Reads every page, so scripted use never silently stops at the first 20.
 * Backs off pre-emptively when the rate-limit budget runs low rather than
 * tripping the limiter halfway through a long list.
 */
export async function listAll<T extends { id: string }>(
  pathname: string,
  { flags, key, limit = 100, max = Infinity }: { flags: Flags; key: string; limit?: number; max?: number }
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;

  for (;;) {
    const query = new URLSearchParams({ limit: String(Math.min(limit, 100)) });
    if (cursor) query.set("starting_after", cursor);

    const { data, res } = await request<ListResponse<T>>(`${pathname}?${query.toString()}`, { flags, key });
    if (!data) break;
    out.push(...data.data);

    if (!data.has_more || out.length >= max) break;
    cursor = data.data[data.data.length - 1]?.id ?? null;
    if (!cursor) break;

    const remaining = Number(res.headers.get("x-ratelimit-remaining"));
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    if (Number.isFinite(remaining) && remaining <= 2 && Number.isFinite(reset)) {
      const waitMs = Math.max(0, reset * 1000 - Date.now()) + 250;
      process.stderr.write(`rate limit nearly reached, waiting ${Math.ceil(waitMs / 1000)}s\n`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  return max === Infinity ? out : out.slice(0, max);
}
