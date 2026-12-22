/**
 * A 2026-07-28 client: no `initialize`, a `server/discover` probe first, and
 * the `_meta` envelope on every request. SDK 0.5.0 servers can't answer it;
 * the v2 SDK's serveStdio() serves both eras from one factory.
 *
 * Drives the built entrypoint with the v2 client pinned to 2026-07-28, with the
 * same containment as stdioSession.ts: no-network preload, fake credentials.
 */

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { readFileSync } from "fs";
import { resolve } from "path";
import { pathToFileURL } from "url";
import { afterEach, describe, expect, it } from "vitest";

import { fakeEnv } from "./helpers/fakeEnv.js";

const ROOT = resolve(__dirname, "..");
const ENTRY = resolve(ROOT, "dist/index.js");
const NO_NETWORK = pathToFileURL(resolve(ROOT, "tests/fixtures/no-network.mjs")).href;
const MODERN = "2026-07-28";

let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
});

describe("a 2026-07-28 client", () => {
  it("connects at 2026-07-28 and lists the same tools as a 2025 client", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", NO_NETWORK, ENTRY],
      env: { ...getDefaultEnvironment(), ...fakeEnv() },
      stderr: "ignore",
    });
    client = new Client(
      { name: "modern-era-test", version: "0.0.0" },
      { capabilities: {}, versionNegotiation: { mode: { pin: MODERN } } },
    );
    await client.connect(transport);

    expect(client.getNegotiatedProtocolVersion()).toBe(MODERN);
    const { tools } = await client.listTools();
    expect(tools).toEqual(JSON.parse(readFileSync(resolve(ROOT, "tests/fixtures/tools-list.json"), "utf8")).tools);
  }, 20_000);
});
