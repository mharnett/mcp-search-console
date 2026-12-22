import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * The environment a spawned test server gets on top of the SDK's default one:
 * a throwaway HOME (so no real token store or config is read), a config path
 * that does not exist, fake OAuth values and no npm update check.
 */
export function fakeEnv(): Record<string, string> {
  const home = mkdtempSync(join(tmpdir(), "mcp-gsc-wire-"));
  return {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    MCP_GSC_CONFIG_PATH: join(home, "no-such-config.json"),
    MCP_DISABLE_UPDATE_CHECK: "1",
    GOOGLE_GSC_CLIENT_ID: "fake-gsc-client-id",
    GOOGLE_GSC_CLIENT_SECRET: "fake-gsc-client-secret",
    GOOGLE_GSC_REFRESH_TOKEN: "fake-gsc-refresh-token",
  };
}
