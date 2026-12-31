// ============================================
// SETUP INSTRUCTIONS (bring your own OAuth client)
// ============================================
// Since 3.0.0 the package ships no OAuth client: every user signs in through an
// OAuth client in their own Google Cloud project, or uses a service account.
// This message is what a user sees when the client is missing.

export const SETUP_URL =
  "https://github.com/mharnett/mcp-search-console#mode-a-user-oauth-bring-your-own-google-account";

// The bin lives in mcp-google-gsc. A bare `npx mcp-gsc-auth` asks npm for a
// package of that name, which does not exist.
export const AUTH_COMMAND = "npx -p mcp-google-gsc mcp-gsc-auth";

/** `missing` lists the env var names that are unset. */
export function ownOAuthClientSetupMessage(missing: string[]): string {
  return [
    `Missing ${missing.join(", ")}: set up your own OAuth client.`,
    "",
    "This server signs in to Search Console through your own OAuth client. Set one up once:",
    "",
    "  1. Create a Google Cloud project: https://console.cloud.google.com/projectcreate",
    "  2. Enable the Google Search Console API in it:",
    "       https://console.cloud.google.com/apis/library/searchconsole.googleapis.com",
    '  3. Configure the OAuth consent screen, then create an OAuth client of type "Desktop app":',
    "       https://console.cloud.google.com/apis/credentials",
    "  4. Set its values in your MCP client config and your shell:",
    "       GOOGLE_GSC_CLIENT_ID=<client id>.apps.googleusercontent.com",
    "       GOOGLE_GSC_CLIENT_SECRET=<client secret>",
    "",
    `Then run \`${AUTH_COMMAND}\` to sign in and pick a property. A refresh token`,
    "only works with the client that issued it, so sign in again after changing clients.",
    "",
    "Or skip OAuth: set GOOGLE_APPLICATION_CREDENTIALS to a service account's JSON key file.",
    "",
    `Full guide: ${SETUP_URL}`,
  ].join("\n");
}
