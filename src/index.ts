#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { readFileSync, existsSync } from "fs";
import { join, dirname, resolve, isAbsolute } from "path";
import { fileURLToPath } from "url";
import { google, searchconsole_v1 } from "googleapis";
import { GoogleAuth, OAuth2Client } from "googleapis-common";
import {
  GscAuthError,
  GscRateLimitError,
  GscServiceError,
  classifyError,
  validateCredentials,
} from "./errors.js";
import { resolveOAuthCredentials, credentialsFilePath } from "./credentials.js";
import { loadOAuthScopeFromFile } from "./oauthScope.js";
import { selectAuthMode, type AuthModeSelection } from "./authMode.js";
import { AUTH_COMMAND, SETUP_URL } from "./setupInstructions.js";
import { tools } from "./tools.js";
import { isMainModule, runMain } from "./entry-point.js";
import { withResilience, safeResponse, logger } from "./resilience.js";
import { checkForUpdate } from "mcp-updatenotifier";
import v8 from "v8";

// CLI package info
const __cliPkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf-8"));

// Log build fingerprint at startup
try {
  const __buildInfoDir = dirname(fileURLToPath(import.meta.url));
  const buildInfo = JSON.parse(readFileSync(join(__buildInfoDir, "build-info.json"), "utf-8"));
  console.error(`[build] SHA: ${buildInfo.sha} (${buildInfo.builtAt})`);
} catch {
  console.error(`[build] ${__cliPkg.name}@${__cliPkg.version} (dev mode)`);
}

// Version safety: warn if running a deprecated or dangerously old version
const __minimumSafeVersion = "1.0.5"; // minimum version with input sanitization
const __semverLt = (a: string, b: string) => { const pa = a.split(".").map(Number), pb = b.split(".").map(Number); for (let i = 0; i < 3; i++) { if ((pa[i] || 0) < (pb[i] || 0)) return true; if ((pa[i] || 0) > (pb[i] || 0)) return false; } return false; };
if (__semverLt(__cliPkg.version, __minimumSafeVersion)) {
  console.error(`[WARNING] Running deprecated version ${__cliPkg.version}. Minimum safe version is ${__minimumSafeVersion}. Please upgrade.`);
}

// Fire-and-forget npm outdated check. Non-blocking; any error is swallowed.
void checkForUpdate(__cliPkg.name, __cliPkg.version).catch(() => {});

// CLI flags
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.error(`${__cliPkg.name} v${__cliPkg.version}\n`);
  console.error(`Usage: ${__cliPkg.name} [options]\n`);
  console.error("MCP server communicating via stdio. Configure in your .mcp.json.\n");
  console.error("Options:");
  console.error("  --help, -h       Show this help message");
  console.error("  --version, -v    Show version number");
  console.error(`\nDocumentation: https://github.com/mharnett/mcp-search-console`);
  process.exit(0);
}
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.error(__cliPkg.version);
  process.exit(0);
}

// Startup: detect npx vs direct node
if (process.argv[1]?.includes('.npm/_npx')) {
  console.error("[startup] Running via npx -- first run may be slow due to package resolution");
}

// Startup: check heap size
const heapLimit = v8.getHeapStatistics().heap_size_limit;
if (heapLimit < 256 * 1024 * 1024) {
  console.error(`[startup] WARNING: Heap limit is ${Math.round(heapLimit / 1024 / 1024)}MB`);
}

// ============================================
// ENV VAR TRIMMING
// ============================================

const envTrimmed = (key: string): string => (process.env[key] || "").trim().replace(/^["']|["']$/g, "");

// ============================================
// CONFIGURATION
// ============================================

interface ClientConfig {
  name: string;
  folder: string;
  site_url: string;
}

interface Config {
  credentials_file: string;
  // Optional OAuth-mode override: path to a per-config StoredCredentials file
  // (as written by mcp-gsc-auth). Lets multiple OAuth-mode instances each use
  // their own token instead of sharing the single global credentials file —
  // e.g. one Google account per client. Empty => use the global default path.
  oauth_credentials_file: string;
  // OAuth scope requested when running in OAuth mode / by the SA client. Resolved
  // from config.json `oauth.scope` (single source of truth shared with the auth
  // helper), falling back to the read-only webmasters default. No machine-local
  // path or hardcoded scope leaks in here.
  oauth_scope: string;
  clients: Record<string, ClientConfig>;
}

function loadConfig(): Config {
  // Try config.json (for multi-client setups).
  // MCP_GSC_CONFIG_PATH env var overrides the default so multiple MCP instances
  // can run against different configs (e.g., one per client).
  const defaultConfigPath = join(dirname(fileURLToPath(import.meta.url)), "..", "config.json");
  const configPath = envTrimmed("MCP_GSC_CONFIG_PATH") || defaultConfigPath;
  // Scope always resolves from the config file (present -> its oauth.scope;
  // absent -> committed read-only default). Same contract as the auth helper.
  const oauth_scope = loadOAuthScopeFromFile(configPath);

  if (existsSync(configPath)) {
    const raw = JSON.parse(readFileSync(configPath, "utf-8"));
    // The SA keyfile PATH comes from config.json `credentials_file` if set, else
    // from GOOGLE_APPLICATION_CREDENTIALS. There is NO machine-local default.
    const rawCf = raw.credentials_file || envTrimmed("GOOGLE_APPLICATION_CREDENTIALS");
    const rawOauth = raw.oauth_credentials_file || "";
    return {
      credentials_file: rawCf && !isAbsolute(rawCf) ? resolve(rawCf) : rawCf,
      oauth_credentials_file: rawOauth && !isAbsolute(rawOauth) ? resolve(rawOauth) : rawOauth,
      oauth_scope,
      clients: raw.clients || {},
    };
  }

  // Fall back to env vars for service account
  const rawCredsFile = envTrimmed("GOOGLE_APPLICATION_CREDENTIALS");
  const credsFile = rawCredsFile && !isAbsolute(rawCredsFile) ? resolve(rawCredsFile) : rawCredsFile;
  if (credsFile) {
    return {
      credentials_file: credsFile,
      oauth_credentials_file: "",
      oauth_scope,
      clients: {},
    };
  }

  // Fall back to OAuth credentials (from mcp-gsc-auth or env vars)
  // Return empty credentials_file to signal OAuth mode
  return {
    credentials_file: "",
    oauth_credentials_file: "",
    oauth_scope,
    clients: {},
  };
}

function getClientFromWorkingDir(config: Config, cwd: string): ClientConfig | null {
  for (const [key, client] of Object.entries(config.clients)) {
    if (cwd.startsWith(client.folder) || cwd.includes(key)) {
      return client;
    }
  }
  return null;
}

function getDefaultSiteUrl(config: Config): string | null {
  const clients = Object.values(config.clients);
  return clients.length > 0 ? clients[0].site_url : null;
}

// ============================================
// DATE HELPERS
// ============================================

// Note: resolveDate uses UTC dates via toISOString(). GSC data is in the property's timezone.
// At 11PM PT, "today" resolves to tomorrow in UTC. Users should be aware of this timezone behavior.
function resolveDate(dateStr: string): string {
  const today = new Date();
  if (dateStr === "today") {
    return today.toISOString().slice(0, 10);
  }
  const match = dateStr.match(/^(\d+)daysAgo$/);
  if (match) {
    const days = parseInt(match[1], 10);
    const d = new Date(today);
    d.setDate(d.getDate() - days);
    return d.toISOString().slice(0, 10);
  }
  return dateStr; // assume YYYY-MM-DD
}

// ============================================
// DIMENSION FILTER PARSING
// ============================================

interface DimensionFilter {
  dimension: string;
  operator: string;
  expression: string;
}

function parseDimensionFilter(filterStr: string): DimensionFilter | null {
  if (!filterStr) return null;

  const operators = [
    "includingRegex", "excludingRegex",
    "notContains", "notEquals",
    "contains", "equals",
  ];

  for (const op of operators) {
    const parts = filterStr.split(` ${op} `, 2);
    if (parts.length === 2) {
      return {
        dimension: parts[0].trim(),
        operator: op,
        expression: parts[1].trim(),
      };
    }
  }

  return null;
}

// ============================================
// GOOGLE SEARCH CONSOLE API CLIENT
// ============================================

/**
 * Decide the runtime auth mode through the shared selectAuthMode() decision
 * point (NOT an inline `if (credentials_file)` branch). Signals:
 *   - credentialsFile: SA keyfile path (config.json / GOOGLE_APPLICATION_CREDENTIALS)
 *   - refreshToken:     env GOOGLE_GSC_REFRESH_TOKEN
 *   - hasStoredCreds:   a StoredCredentials file (auth-helper output) exists
 * Returns "service_account" | "oauth" | "unconfigured". Never silently defaults
 * to service_account when nothing is configured.
 */
export interface RuntimeAuthModeOptions {
  /** Path checked for an existing StoredCredentials file. Defaults to the
   *  per-config path (config.oauth_credentials_file) or the global default.
   *  Injectable so tests can isolate from a real credentials file on the box. */
  storedCredsPath?: string;
  /** Env-like source for the refresh token. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

export function resolveRuntimeAuthMode(
  config: Config,
  opts: RuntimeAuthModeOptions = {},
): AuthModeSelection {
  const credsPath = opts.storedCredsPath ?? (config.oauth_credentials_file || credentialsFilePath);
  const env = opts.env ?? process.env;
  const refreshToken = (env.GOOGLE_GSC_REFRESH_TOKEN || "").trim().replace(/^["']|["']$/g, "");
  return selectAuthMode({
    credentialsFile: config.credentials_file,
    refreshToken,
    hasStoredCreds: existsSync(credsPath),
  });
}

/** Construct a GscManager, surfacing the onboarding error for the unconfigured case. */
export function buildGscManager(config: Config, opts: RuntimeAuthModeOptions = {}): GscManager {
  return new GscManager(config, opts);
}

class GscManager {
  private config: Config;
  private service: searchconsole_v1.Searchconsole | null = null;
  private authMode: "service_account" | "oauth" = "service_account";

  constructor(config: Config, authOpts: RuntimeAuthModeOptions = {}) {
    this.config = config;

    const selection = resolveRuntimeAuthMode(config, authOpts);

    if (selection.mode === "unconfigured") {
      // No SA keyfile and no OAuth signal. Emit a clear onboarding error instead
      // of an incidental resolve() throw or a silent machine-local SA default.
      const msg =
        "No GSC credentials configured. Choose one auth mode:\n" +
        "  - User OAuth: create your own Google Cloud OAuth client (Desktop app), set GOOGLE_GSC_CLIENT_ID / " +
        `GOOGLE_GSC_CLIENT_SECRET, then run \`${AUTH_COMMAND}\` (or \`node get-refresh-token.cjs\` and set ` +
        "GOOGLE_GSC_REFRESH_TOKEN).\n" +
        "  - Service account: set GOOGLE_APPLICATION_CREDENTIALS to a JSON key file path.\n" +
        `Full guide: ${SETUP_URL}`;
      console.error(`[STARTUP ERROR] ${msg}`);
      throw new GscAuthError(msg);
    }

    if (selection.mode === "service_account") {
      const creds = validateCredentials(selection.credentialsFile);
      if (!creds.valid) {
        const msg = `[STARTUP ERROR] Missing required credentials: ${creds.missing.join(", ")}. MCP will not function.`;
        console.error(msg);
        throw new GscAuthError(msg);
      }
      this.authMode = "service_account";
    } else {
      // OAuth mode -- resolve will throw with helpful message if the token file
      // is malformed / missing required fields.
      resolveOAuthCredentials(this.oauthCredsPath()); // validates credentials exist
      this.authMode = "oauth";
    }
  }

  // Per-config OAuth token path when set, else undefined (global default).
  private oauthCredsPath(): string | undefined {
    return this.config.oauth_credentials_file || undefined;
  }

  private getService(): searchconsole_v1.Searchconsole {
    if (!this.service) {
      if (this.authMode === "service_account") {
        const auth = new google.auth.GoogleAuth({
          keyFile: this.config.credentials_file,
          scopes: [this.config.oauth_scope],
        });
        this.service = google.searchconsole({ version: "v1", auth });
        console.error(`[startup] Service account loaded from: ${this.config.credentials_file}`);
      } else {
        const resolved = resolveOAuthCredentials(this.oauthCredsPath());
        const oauth2Client = new google.auth.OAuth2(
          resolved.client_id,
          resolved.client_secret,
        );
        oauth2Client.setCredentials({ refresh_token: resolved.refresh_token });
        this.service = google.searchconsole({ version: "v1", auth: oauth2Client });
        console.error(`[startup] OAuth credentials loaded (source: ${resolved.source})`);
      }
    }
    return this.service;
  }

  async listSites(): Promise<any> {
    const svc = this.getService();
    return withResilience(async () => {
      const resp = await svc.sites.list();
      const sites = (resp.data.siteEntry || []).map((entry) => ({
        site_url: entry.siteUrl || "",
        permission_level: entry.permissionLevel || "",
      }));
      return { sites, count: sites.length };
    }, "gsc_list_sites");
  }

  async searchAnalytics(options: {
    startDate: string;
    endDate: string;
    dimensions: string[];
    searchType: string;
    dimensionFilter: string;
    rowLimit: number;
    aggregationType: string;
    siteUrl: string;
  }): Promise<any> {
    const svc = this.getService();
    const siteUrl = options.siteUrl || getDefaultSiteUrl(this.config);
    if (!siteUrl) {
      return { error: "No site_url provided and none found in config" };
    }

    const rowLimit = Math.min(Math.max(1, options.rowLimit), 25000);
    const startDate = resolveDate(options.startDate);
    const endDate = resolveDate(options.endDate);

    // Future date validation (skip relative dates like "90daysAgo")
    const today_gsc = new Date().toISOString().slice(0, 10);
    if (startDate && !options.startDate.includes("daysAgo") && !options.startDate.includes("yesterday") && !options.startDate.includes("today") && startDate > today_gsc) {
      return { error: `start_date "${startDate}" is in the future. Reports only cover historical data.` };
    }

    const requestBody: any = {
      startDate,
      endDate,
      dimensions: options.dimensions,
      type: options.searchType,
      rowLimit,
      aggregationType: options.aggregationType,
    };

    const parsed = parseDimensionFilter(options.dimensionFilter);
    if (parsed) {
      requestBody.dimensionFilterGroups = [{
        filters: [{
          dimension: parsed.dimension,
          operator: parsed.operator,
          expression: parsed.expression,
        }],
      }];
    }

    return withResilience(async () => {
      const resp = await svc.searchanalytics.query({
        siteUrl,
        requestBody,
      });

      const rows = (resp.data.rows || []).map((row) => {
        const r: Record<string, any> = {};
        for (let i = 0; i < options.dimensions.length; i++) {
          if (row.keys && i < row.keys.length) {
            r[options.dimensions[i]] = row.keys[i];
          }
        }
        r.clicks = row.clicks || 0;
        r.impressions = row.impressions || 0;
        r.ctr = Math.round((row.ctr || 0) * 10000) / 10000;
        r.position = Math.round((row.position || 0) * 10) / 10;
        return r;
      });

      return {
        rows,
        row_count: rows.length,
        date_range: `${startDate} to ${endDate}`,
        site_url: siteUrl,
      };
    }, "gsc_search_analytics");
  }

  async inspection(url: string, siteUrl: string): Promise<any> {
    const svc = this.getService();
    const resolvedSiteUrl = siteUrl || getDefaultSiteUrl(this.config);
    if (!resolvedSiteUrl) {
      return { error: "No site_url provided and none found in config" };
    }

    return withResilience(async () => {
      try {
        const resp = await svc.urlInspection.index.inspect({
          requestBody: {
            inspectionUrl: url,
            siteUrl: resolvedSiteUrl,
          },
        });

        const result = resp.data.inspectionResult || {};
        const indexStatus = result.indexStatusResult || {};
        const mobile = result.mobileUsabilityResult || {};
        const rich = result.richResultsResult || {};

        return {
          url,
          site_url: resolvedSiteUrl,
          index_status: {
            verdict: indexStatus.verdict || "UNKNOWN",
            coverage_state: indexStatus.coverageState || "",
            indexing_state: indexStatus.indexingState || "",
            last_crawl_time: indexStatus.lastCrawlTime || "",
            page_fetch_state: indexStatus.pageFetchState || "",
            robots_txt_state: indexStatus.robotsTxtState || "",
            crawled_as: indexStatus.crawledAs || "",
            referring_urls: indexStatus.referringUrls || [],
          },
          mobile_usability: {
            verdict: mobile.verdict || "UNKNOWN",
            issues: (mobile.issues || []).map((i: any) => i.issueType || ""),
          },
          rich_results: {
            verdict: rich.verdict || "UNKNOWN",
          },
        };
      } catch (err) {
        return { error: String(err), url, site_url: resolvedSiteUrl };
      }
    }, "gsc_inspection");
  }
}

// ============================================
// MCP SERVER
// ============================================

// Populated by bootstrap() when this module is the process entry point. Kept as
// module-level `let` so the request handlers below can close over them, while
// importing this module for its pure exports (resolveRuntimeAuthMode,
// buildGscManager) does NOT construct a manager or read credentials.
let config: Config;
let gscManager: GscManager;

// One Server with the tools/list and tools/call handlers. serveStdio() calls it
// once per connection (main()).
function buildServer(): Server {
  const server = new Server(
    {
      name: __cliPkg.name,
      version: __cliPkg.version,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );
  server.setRequestHandler("tools/list", async () => ({ tools }));
  server.setRequestHandler("tools/call", callTool);
  return server;
}

// Settles when the startup auth check has finished, pass or fail. It never
// rejects. Tool calls wait for it, so none runs ahead of the check;
// initialize and tools/list do not.
let startupCheckSettled: Promise<void> = Promise.resolve();

async function callTool(request: { params: { name: string; arguments?: Record<string, unknown> } }) {
  const { name, arguments: args } = request.params;
  await startupCheckSettled;

  try {
    switch (name) {
      case "gsc_get_client_context": {
        const cwd = args?.working_directory as string;
        const client = getClientFromWorkingDir(config, cwd);
        if (!client) {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                error: "No client found for working directory",
                working_directory: cwd,
                available_clients: Object.entries(config.clients).map(([k, v]) => ({
                  key: k,
                  name: v.name,
                  folder: v.folder,
                })),
              }, null, 2),
            }],
          };
        }
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              client_name: client.name,
              site_url: client.site_url,
              folder: client.folder,
            }, null, 2),
          }],
        };
      }

      case "gsc_list_sites": {
        const result = await gscManager.listSites();
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify(safeResponse(result, "listSites"), null, 2),
          }],
        };
      }

      case "gsc_search_analytics": {
        const dimensions = ((args?.dimensions as string) || "query")
          .split(",")
          .map((d: string) => d.trim())
          .filter(Boolean);

        const result = await gscManager.searchAnalytics({
          startDate: (args?.start_date as string) || "90daysAgo",
          endDate: (args?.end_date as string) || "today",
          dimensions,
          searchType: (args?.search_type as string) || "web",
          dimensionFilter: (args?.dimension_filter as string) || "",
          rowLimit: (args?.row_limit as number) || 100,
          aggregationType: (args?.aggregation_type as string) || "auto",
          siteUrl: (args?.site_url as string) || "",
        });

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify(safeResponse(result, "searchAnalytics"), null, 2),
          }],
        };
      }

      case "gsc_inspection": {
        const result = await gscManager.inspection(
          args?.url as string,
          (args?.site_url as string) || "",
        );
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (rawError: any) {
    const error = classifyError(rawError);
    logger.error({ error_type: error.name, message: error.message }, "Tool call failed");

    const response: Record<string, unknown> = {
      error: true,
      error_type: error.name,
      message: error.message,
      server: __cliPkg.name,
    };

    if (error instanceof GscAuthError) {
      response.action_required = `Check credentials (service account or OAuth) and Search Console permissions. If using OAuth, re-run: ${AUTH_COMMAND}`;
    } else if (error instanceof GscRateLimitError) {
      response.retry_after_ms = error.retryAfterMs;
      response.action_required = `Rate limited. Retry after ${Math.ceil(error.retryAfterMs / 1000)} seconds.`;
    } else if (error instanceof GscServiceError) {
      response.action_required = "Google Search Console API server error. This is transient - retry in a few minutes.";
    } else {
      response.details = rawError.stack;
    }

    // Size-limit error responses through safeResponse to prevent oversized payloads
    const safeErrorResponse = safeResponse(response, "error");
    return {
      isError: true,
      content: [{
        type: "text" as const,
        text: JSON.stringify(safeErrorResponse, null, 2),
      }],
    };
  }
}

/** Runs the startup check and logs a failure. A failure never stops the server. */
async function checkAuthAtStartup(): Promise<void> {
  try {
    await gscManager.listSites();
    console.error("[startup] Auth verified: GSC API call succeeded");
  } catch (err: any) {
    console.error(`[STARTUP WARNING] Auth check FAILED: ${err.message}`);
    console.error(`[STARTUP WARNING] API calls may fail until auth is fixed.`);
  }
}

// Start server
async function main() {
  // Initialize runtime state here (not at module load) so importing this module
  // for its pure exports never reads credentials or constructs a manager.
  config = loadConfig();
  gscManager = new GscManager(config);

  // Not awaited, so a slow check cannot hold initialize. Assigned before
  // serving, so no tool call can arrive ahead of it.
  startupCheckSettled = checkAuthAtStartup();
  // serveStdio answers both eras: a 2025 client's initialize and a 2026-07-28
  // client's server/discover. server.connect() alone serves 2025 clients only.
  serveStdio(buildServer);
  console.error("[startup] MCP GSC server running");
}

process.on("SIGTERM", () => {
  console.error("[shutdown] SIGTERM received, exiting");
  process.exit(0);
});

process.on("SIGINT", () => {
  console.error("[shutdown] SIGINT received, exiting");
  process.exit(0);
});

process.on("SIGPIPE", () => {
  // Client disconnected -- expected during shutdown
});

process.on("unhandledRejection", (reason) => {
  console.error("[error] Unhandled promise rejection:", reason);
});

// Run the server only when this file is the process entry point (node
// dist/index.js, or an npx/npm bin symlink to it). When imported for its pure
// exports (tests, library use), argv[1] is the importer, so the server does NOT start.
if (isMainModule(process.argv[1], import.meta.url)) {
  void runMain(main);
}
