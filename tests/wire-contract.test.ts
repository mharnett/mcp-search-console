/**
 * What an MCP client sees on the wire, byte for byte, so an SDK upgrade can't
 * change the tool surface without a visible diff.
 *
 * tests/fixtures/tools-list.json is the raw `result` of tools/list from the
 * server built on @modelcontextprotocol/sdk 0.5.0, captured before the move to
 * the v2 @modelcontextprotocol/server. After an intended change to
 * src/tools.ts, replace it with the new result and review the diff: it is what
 * npm users get.
 *
 * Containment: see tests/helpers/stdioSession.ts. Every socket, DNS lookup and
 * fetch in the spawned server is refused and the credentials are fakes.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { createRequire } from "module";
import { resolve } from "path";

import { parseLine, runStdioSession, type Step } from "./helpers/stdioSession.js";

const TEST_TIMEOUT_MS = 30_000;

const snapshot = (): string => readFileSync(resolve(__dirname, "fixtures", "tools-list.json"), "utf8").trimEnd();
const toolsListLine = (): string => `{"result":${snapshot()},"jsonrpc":"2.0","id":2}`;

const toolsList: Step = { method: "tools/list", params: {} };
const call = (name: string, args?: unknown): Step => ({ method: "tools/call", params: { name, arguments: args } });

describe("initialize and tools/list", () => {
  // SDK 0.5.0 answered 2024-11-05 to every one of these.
  it.each(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"])(
    "protocol %s: negotiated as asked, tool list byte-identical",
    async (protocolVersion) => {
      const { answers, stderr } = await runStdioSession([toolsList], { protocolVersion });

      expect(parseLine(answers[0])?.result, stderr).toMatchObject({
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "mcp-google-gsc" },
      });
      expect(answers[1]).toBe(toolsListLine());
    },
    TEST_TIMEOUT_MS,
  );
});

describe("stdout through a session of failures", () => {
  it(
    "carries one JSON-RPC answer per request and nothing else, and the server survives malformed calls",
    async () => {
      const steps: Step[] = [
        { method: "ping" },
        call("gsc_list_sites", {}),
        call("no_such_tool", {}),
        { method: "tools/call", params: { arguments: {} } },
        call("gsc_list_sites", "not-an-object"),
        { method: "resources/list", params: {} },
        { method: "no/such/method" },
        toolsList,
      ];

      const { stdoutLines, answers, stderr, exitedEarly } = await runStdioSession(steps, {
        protocolVersion: "2025-11-25",
        env: { LOG_LEVEL: "debug" },
      });

      expect(exitedEarly, stderr).toBe(false);
      expect(stdoutLines.filter((line) => parseLine(line)?.jsonrpc !== "2.0")).toEqual([]);
      expect(stdoutLines.map((line) => parseLine(line).id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

      const [, ping, networkError, unknownTool, noName, badArguments, resources, unknownMethod, listed] = answers.map(parseLine);
      expect(ping.result).toEqual({});
      // The read tool failed at the refused network, as a tool error.
      expect(networkError.result.isError).toBe(true);
      expect(JSON.parse(networkError.result.content[0].text).error).toBe(true);
      expect(unknownTool.result.isError).toBe(true);
      expect(JSON.parse(unknownTool.result.content[0].text).message).toBe("Unknown tool: no_such_tool");
      // A call the SDK can't parse is a protocol error. 0.5.0 sent -32603
      // (internal error); v2 sends -32602 (invalid params), the right code.
      expect(noName.error.code).toBe(-32602);
      expect(badArguments.error.code).toBe(-32602);
      expect(resources.error.code).toBe(-32601);
      expect(unknownMethod.error.code).toBe(-32601);
      expect(listed.result.tools.length).toBe(JSON.parse(snapshot()).tools.length);
      // The failures were logged, to stderr.
      expect(stderr).toContain('"msg":"Tool call failed"');
    },
    TEST_TIMEOUT_MS,
  );
});

describe("the zod the SDK loads", () => {
  // The v2 SDK accepts zod ^4.2, so an older lockfile can keep a zod below
  // 4.6.6, the fix for the array parser GHSA-mrhx-c7xc-m3w5 is about.
  it("is at or past 4.6.6", () => {
    const sdk = createRequire(import.meta.url).resolve("@modelcontextprotocol/server");
    const { version } = createRequire(sdk)("zod/package.json");
    const [major, minor, patch] = version.split(".").map(Number);
    expect(major * 1e6 + minor * 1e3 + patch, `zod ${version}`).toBeGreaterThanOrEqual(4_006_006);
  });
});
