/**
 * Demo2Win Eval Harness — framework access entry point
 *
 * `getFramework()` is the single function the rest of the harness calls to get
 * the framework definition. It TRIES the live MCP first and FALLS BACK to the
 * cached snapshot if the MCP spawn/connection/tool calls fail. Which path was
 * used is logged to stderr so pipeline runs stay auditable.
 *
 * Also re-exports the shared contract types so consumers can
 * `import { getFramework, EvaluationInput } from "./framework/index.js"`.
 */

import type { Demo2WinFramework } from "./types.js";
import { fetchFrameworkFromMcp, type McpClientOptions } from "./mcp-client.js";
import { readSnapshot, hasSnapshot } from "./schema-cache.js";

export * from "./types.js";
export {
  fetchFrameworkFromMcp,
  resolveServerEntryPath,
  DEFAULT_MCP_ENTRY,
} from "./mcp-client.js";
export type { McpClientOptions } from "./mcp-client.js";
export {
  readSnapshot,
  writeSnapshot,
  hasSnapshot,
  SNAPSHOTS_DIR,
  LATEST_SNAPSHOT_PATH,
  versionedSnapshotPath,
} from "./schema-cache.js";

/** Which source `getFramework` ultimately used. */
export type FrameworkSource = "mcp" | "snapshot";

export type GetFrameworkResult = {
  framework: Demo2WinFramework;
  source: FrameworkSource;
};

export type GetFrameworkOptions = McpClientOptions & {
  /** Force the snapshot path and skip the MCP entirely. Default false. */
  preferSnapshot?: boolean;
};

/**
 * Get the full framework, preferring the live MCP and falling back to the
 * cached snapshot. Logs the chosen path (and any MCP error) to stderr.
 * Throws only if BOTH the MCP fails and no snapshot exists.
 */
export async function getFramework(
  opts?: GetFrameworkOptions
): Promise<GetFrameworkResult> {
  if (opts?.preferSnapshot) {
    const framework = readSnapshot();
    console.error(
      `[framework] using cached snapshot (preferSnapshot=true) — v${framework.version}, ${framework.categories.length} categories`
    );
    return { framework, source: "snapshot" };
  }

  try {
    const framework = await fetchFrameworkFromMcp(opts);
    console.error(
      `[framework] loaded live from MCP — v${framework.version}, ${framework.categories.length} categories`
    );
    return { framework, source: "mcp" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[framework] MCP unavailable (${message}); falling back to cached snapshot`);
    if (!hasSnapshot()) {
      throw new Error(
        `Framework MCP failed and no cached snapshot exists to fall back to. ` +
          `Original MCP error: ${message}`
      );
    }
    const framework = readSnapshot();
    console.error(
      `[framework] loaded cached snapshot — v${framework.version}, ${framework.categories.length} categories`
    );
    return { framework, source: "snapshot" };
  }
}
