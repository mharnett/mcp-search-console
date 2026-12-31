#!/usr/bin/env node
// ============================================
// prepublishOnly gate: refuse to publish a package that carries an OAuth client.
// ============================================
// Since 3.0.0 mcp-google-gsc ships no OAuth client; users bring their own. This
// fails the publish if a packed file holds a real-looking client id or secret,
// if an EMBEDDED_* value is still set in the publishing environment, or if
// there is no build to scan. It never prints a matched value.

import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import path from "path";

// What npm packs (package.json "files"), LICENSE aside.
const TARGETS = ["dist", "README.md", "config.example.json", "get-refresh-token.cjs"];

// Placeholders such as YOUR_CLIENT_ID.apps.googleusercontent.com don't match.
const PATTERNS = [
  { name: "OAuth client id", re: /\b\d{6,}-[a-z0-9]{16,}\.apps\.googleusercontent\.com\b/ },
  { name: "OAuth client secret", re: /\bGOCSPX-[A-Za-z0-9_-]{10,}/ },
];

function walk(p) {
  if (!existsSync(p)) return [];
  if (!statSync(p).isDirectory()) return [p];
  return readdirSync(p).flatMap((e) => walk(path.join(p, e)));
}

const problems = [];

for (const v of ["EMBEDDED_CLIENT_ID", "EMBEDDED_CLIENT_SECRET"]) {
  if (process.env[v]) problems.push(`${v} is set in the publishing environment; unset it (nothing reads it since 3.0.0).`);
}
if (walk("dist").length === 0) problems.push("dist/ is missing or empty; run `npm run build` first.");

for (const file of TARGETS.flatMap(walk)) {
  const text = readFileSync(file, "utf8");
  for (const { name, re } of PATTERNS) {
    if (re.test(text)) problems.push(`${file}: contains an ${name}.`);
  }
}

if (problems.length > 0) {
  process.stderr.write(
    ["", "Refusing to publish: the package must not carry an OAuth client.", ...problems.map((p) => `  - ${p}`), ""].join("\n"),
  );
  process.exit(1);
}
process.stdout.write("No embedded OAuth client in the package.\n");
