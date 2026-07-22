#!/usr/bin/env node
/**
 * Demo2Win Eval Harness — snapshot CLI (`npm run snapshot`)
 *
 * Pulls the framework LIVE from the demo2win-framework MCP server and writes
 * it to `snapshots/framework-v<version>.json` and `snapshots/framework-latest.json`.
 * This is what refreshes the offline fallback used by `getFramework()`.
 *
 * The MCP server entry path is read from `D2W_FRAMEWORK_MCP_ENTRY` (see
 * mcp-client.ts for the documented default).
 *
 * Usage:
 *   npm run snapshot
 *   D2W_FRAMEWORK_MCP_ENTRY=/path/to/index.js npm run snapshot
 */

import { fetchFrameworkFromMcp, resolveServerEntryPath } from "./framework/mcp-client.js";
import { writeSnapshot } from "./framework/schema-cache.js";

async function main(): Promise<void> {
  const entry = resolveServerEntryPath();
  console.error(`[snapshot] pulling framework live from MCP: node ${entry}`);

  const framework = await fetchFrameworkFromMcp();
  const totalSubscores = framework.categories.reduce(
    (sum, c) => sum + c.subscores.length,
    0
  );

  const { versionedPath, latestPath } = writeSnapshot(framework);

  console.error(
    `[snapshot] wrote framework v${framework.version} — ${framework.categories.length} categories, ${totalSubscores} subscores`
  );
  console.error(`[snapshot]   ${versionedPath}`);
  console.error(`[snapshot]   ${latestPath}`);
}

main().catch((err) => {
  console.error("[snapshot] FAILED:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
