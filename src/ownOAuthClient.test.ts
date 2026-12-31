// ============================================
// Bring-your-own OAuth client (3.0.0)
// ============================================
// The published package carries no OAuth client. A user without one gets setup
// steps, never a stack trace, and nothing falls back to an EMBEDDED_* value.

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GATE = path.join(REPO, "scripts", "check-no-embedded-client.mjs");
const SETUP_URL = "https://github.com/mharnett/mcp-search-console#mode-a-user-oauth-bring-your-own-google-account";

// Fake values, split so secret scanners don't read them as real.
const FAKE_CLIENT_ID = "123456789012-" + "fakefakefakefakefake.apps.googleusercontent.com";
const FAKE_CLIENT_SECRET = "GOCSPX" + "-fakefakefakefakefake";
const EMBEDDED = { EMBEDDED_CLIENT_ID: FAKE_CLIENT_ID, EMBEDDED_CLIENT_SECRET: FAKE_CLIENT_SECRET };

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "gsc-own-client-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** Run a node script with a throwaway home and none of this machine's Google settings. */
function runNode(args: string[], extraEnv: Record<string, string> = {}, cwd = tmp) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(GOOGLE_|EMBEDDED_|XDG_)/.test(k)) env[k] = v;
  }
  Object.assign(env, {
    HOME: tmp,
    USERPROFILE: tmp,
    APPDATA: tmp,
    LOCALAPPDATA: tmp,
    MCP_DISABLE_UPDATE_CHECK: "1",
    ...extraEnv,
  });
  const r = spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: 60_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function expectSetupInstructions(text: string): void {
  expect(text).toMatch(/your own OAuth client/i);
  expect(text).toMatch(/Google Cloud project/i);
  expect(text).toMatch(/Enable the Google Search Console API/i);
  expect(text).toMatch(/Desktop app/i);
  expect(text).toContain("GOOGLE_GSC_CLIENT_ID");
  expect(text).toContain("GOOGLE_GSC_CLIENT_SECRET");
  expect(text).toContain("GOOGLE_APPLICATION_CREDENTIALS");
  expect(text).toContain(SETUP_URL);
  expect(text).not.toMatch(/embedded|this build/i);
  expect(text).not.toMatch(/^\s+at\s.+[:(]/m);
}

describe("sign-in command without the user's own OAuth client", () => {
  const AUTH_CLI = path.join(REPO, "dist", "auth-cli.js");

  it("prints setup steps and exits 2 without opening a browser", () => {
    const r = runNode([AUTH_CLI]);
    expect(r.status).toBe(2);
    expectSetupInstructions(r.out);
    expect(r.out).toContain("Missing GOOGLE_GSC_CLIENT_ID, GOOGLE_GSC_CLIENT_SECRET");
    expect(r.out).not.toMatch(/Opening your browser/);
  });

  it("names only the missing half", () => {
    const r = runNode([AUTH_CLI], { GOOGLE_GSC_CLIENT_ID: "fake-client-id" });
    expect(r.status).toBe(2);
    expect(r.out).toContain("Missing GOOGLE_GSC_CLIENT_SECRET:");
  });

  it("does not fall back to EMBEDDED_* values set at run time", () => {
    const r = runNode([AUTH_CLI], EMBEDDED);
    expect(r.status).toBe(2);
    expectSetupInstructions(r.out);
  });
});

describe("server without the user's own OAuth client", () => {
  it("refuses to start and prints setup steps when only a refresh token is set", () => {
    const config = path.join(tmp, "config.json");
    const r = runNode([path.join(REPO, "dist", "index.js")], {
      GOOGLE_GSC_REFRESH_TOKEN: "fake-refresh-token",
      MCP_GSC_CONFIG_PATH: config,
      ...EMBEDDED,
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain("Missing GOOGLE_GSC_CLIENT_ID, GOOGLE_GSC_CLIENT_SECRET");
    expect(r.out).toContain(SETUP_URL);
  });
});

describe("build", () => {
  it("bakes no EMBEDDED_* value into dist", () => {
    // A copy, so the dist/ other test files run from is never rebuilt under them.
    for (const f of ["src", "scripts", "package.json", "tsconfig.json"]) {
      cpSync(path.join(REPO, f), path.join(tmp, f), { recursive: true });
    }
    symlinkSync(path.join(REPO, "node_modules"), path.join(tmp, "node_modules"), "junction");
    const bin = path.join(REPO, "node_modules", ".bin");
    const r = runNode([path.join(tmp, "scripts", "build.mjs")], {
      ...EMBEDDED,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    });
    expect(r.out).toContain("Build complete");
    expect(r.status).toBe(0);

    const files = readdirSync(path.join(tmp, "dist"));
    expect(files).toContain("credentials.js");
    expect(files).toContain("auth-cli.js");
    const leaking = files.filter((f) => {
      const text = readFileSync(path.join(tmp, "dist", f), "utf8");
      return text.includes(FAKE_CLIENT_ID) || text.includes(FAKE_CLIENT_SECRET) || text.includes("EMBEDDED_");
    });
    expect(leaking).toEqual([]);
  }, 90_000);
});

describe("publish gate", () => {
  const scan = (text: string, env: Record<string, string> = {}) => {
    mkdirSync(path.join(tmp, "dist"), { recursive: true });
    writeFileSync(path.join(tmp, "dist", "a.js"), text);
    return runNode([GATE], env);
  };

  it.each([
    ["client id", FAKE_CLIENT_ID],
    ["client secret", FAKE_CLIENT_SECRET],
  ])("refuses a package holding a real-looking %s, without printing it", (name, value) => {
    const r = scan(`const x = "${value}";`);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`contains an OAuth ${name}`);
    expect(r.out).not.toContain(value);
  });

  it.each(Object.entries(EMBEDDED))("refuses when %s is set in the publishing environment", (key, value) => {
    const r = scan("ok", { [key]: value });
    expect(r.status).toBe(1);
    expect(r.out).toContain(`${key} is set`);
    expect(r.out).not.toContain(value);
  });

  it("passes documentation placeholders", () => {
    const r = scan('"YOUR_CLIENT_ID.apps.googleusercontent.com" "GOCSPX-..."');
    expect(r.out).toContain("No embedded OAuth client");
    expect(r.status).toBe(0);
  });

  it("refuses when there is no build to scan", () => {
    const r = runNode([GATE]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("dist/ is missing");
  });

  it("scans every file npm packs", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8"));
    const gate = readFileSync(GATE, "utf8");
    const packed = pkg.files
      .filter((f: string) => !f.startsWith("!") && !f.startsWith("dist/") && f !== "LICENSE");
    expect(packed.length).toBeGreaterThan(0);
    for (const f of packed) expect(gate).toContain(`"${f}"`);
  });

  it("runs on every npm publish, and the workflow passes no built-in client", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8"));
    expect(pkg.scripts.prepublishOnly).toBe("node scripts/check-no-embedded-client.mjs");
    const yml = readFileSync(path.join(REPO, ".github", "workflows", "publish.yml"), "utf8");
    expect(yml).toMatch(/^\s*- run: npm publish --provenance --access public$/m);
    expect(yml).not.toMatch(/EMBEDDED_/);
    expect(yml).not.toMatch(/--ignore-scripts/);
  });
});
