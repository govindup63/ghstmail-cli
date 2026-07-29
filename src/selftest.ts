/**
 * Offline checks for the pure logic: argument parsing and duration parsing.
 * No network, so this can run in CI without credentials.
 */
import * as assert from "node:assert/strict";
import { parseArgs, parseDuration } from "./cli";
import { CliError, EXIT } from "./client";

let checks = 0;
function check(name: string, fn: () => void): void {
  fn();
  checks += 1;
  process.stdout.write(`  ok  ${name}\n`);
}

check("bare positional args", () => {
  const { flags, positional } = parseArgs(["alias", "list"]);
  assert.deepEqual(positional, ["alias", "list"]);
  assert.deepEqual(flags, {});
});

check("boolean flag", () => {
  const { flags } = parseArgs(["alias", "list", "--json"]);
  assert.equal(flags["json"], true);
});

check("value flag with a space", () => {
  const { flags } = parseArgs(["new", "--label", "hacker news"]);
  assert.equal(flags["label"], "hacker news");
});

check("value flag with equals", () => {
  const { flags } = parseArgs(["new", "--label=hacker news"]);
  assert.equal(flags["label"], "hacker news");
});

check("equals value containing an equals sign", () => {
  const { flags } = parseArgs(["--api-url=https://x.test/v1?a=b"]);
  assert.equal(flags["api-url"], "https://x.test/v1?a=b");
});

check("flag followed by another flag stays boolean", () => {
  const { flags } = parseArgs(["alias", "list", "--all", "--json"]);
  assert.equal(flags["all"], true);
  assert.equal(flags["json"], true);
});

check("-q aliases to quiet", () => {
  const { flags } = parseArgs(["new", "-q"]);
  assert.equal(flags["quiet"], true);
});

check("double dash stops flag parsing", () => {
  const { flags, positional } = parseArgs(["new", "--", "--not-a-flag"]);
  // "new" is itself a positional; everything after -- joins it verbatim.
  assert.deepEqual(positional, ["new", "--not-a-flag"]);
  assert.deepEqual(flags, {});
});

check("durations in every unit", () => {
  assert.equal(parseDuration("90"), 90);
  assert.equal(parseDuration("30s"), 30);
  assert.equal(parseDuration("30m"), 1800);
  assert.equal(parseDuration("12h"), 43200);
  assert.equal(parseDuration("7d"), 604800);
  assert.equal(parseDuration("2w"), 1209600);
  assert.equal(parseDuration("12H"), 43200);
});

check("missing duration is undefined, not an error", () => {
  assert.equal(parseDuration(undefined), undefined);
  assert.equal(parseDuration(true), undefined);
});

check("nonsense duration is a usage error", () => {
  assert.throws(
    () => parseDuration("banana"),
    (err: unknown) => err instanceof CliError && err.exitCode === EXIT.USAGE
  );
});

check("negative duration is rejected", () => {
  assert.throws(() => parseDuration("-5d"), CliError);
});

process.stdout.write(`\n${checks} checks passed\n`);
