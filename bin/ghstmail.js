#!/usr/bin/env node
"use strict";

// Deliberately plain ES5-era JavaScript and never compiled: this file has to
// parse on whatever Node the user happens to have. npm's "engines" field is
// only a warning, so without this guard a Node 18 user gets a syntax error from
// somewhere inside dist/ and concludes the tool is broken.
var parts = process.versions.node.split(".");
var major = Number(parts[0]);
var minor = Number(parts[1]);

if (major < 20 || (major === 20 && minor < 10)) {
  process.stderr.write(
    "ghstmail needs Node 20.10 or newer (you have " + process.versions.node + ").\n" +
      "  Install Node 20+: https://nodejs.org\n" +
      "  Or with nvm:      nvm install 20\n"
  );
  process.exit(1);
}

require("../dist/cli.js").main(process.argv.slice(2));
