/**
 * Demo2Win Eval Harness — live framework MCP client
 *
 * Connects to the demo2win-framework MCP server over stdio and assembles the
 * FULL framework object: it calls `get_framework` for the overview (version,
 * metadata, category list), then `get_category` for each category key to pull
 * the complete rubric detail, and combines them into a `Demo2WinFramework`.
 *
 * Because the category list comes from the server, the harness auto-adapts
 * when the framework adds or removes categories — nothing here is hard-coded.
 *
 * Server entry path:
 *   Set env var `D2W_FRAMEWORK_MCP_ENTRY` to the built MCP server entry file.
 *   Default (David's real machine layout):
 *     ~/Desktop/Projects/demo2win/demo2win-framework/mcp-server/dist/mcp-server/src/index.js
 *   The server is spawned with `node <entry>`.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type {
  Demo2WinFramework,
  FrameworkCategory,
  FrameworkMetadata,
} from "./types.js";

/** Default server entry path (David's real machine layout). Overridable via env. */
export const DEFAULT_MCP_ENTRY = join(
  homedir(),
  "Desktop",
  "Projects",
  "demo2win",
  "demo2win-framework",
  "mcp-server",
  "dist",
  "mcp-server",
  "src",
  "index.js"
);

export type McpClientOptions = {
  /** Path to the MCP server entry JS file. Defaults to `D2W_FRAMEWORK_MCP_ENTRY` env, then `DEFAULT_MCP_ENTRY`. */
  serverEntryPath?: string;
  /** Command used to spawn the server. Defaults to "node". */
  command?: string;
};

/** Resolve the server entry path from options → env var → documented default. */
export function resolveServerEntryPath(opts?: McpClientOptions): string {
  return (
    opts?.serverEntryPath ??
    process.env.D2W_FRAMEWORK_MCP_ENTRY ??
    DEFAULT_MCP_ENTRY
  );
}

/** Shape of the `get_framework` overview response (before per-category enrichment). */
type FrameworkOverview = {
  version: string;
  lastUpdated: string;
  metadata: FrameworkMetadata;
  categories: Array<{
    key: string;
    label: string;
    description: string;
    subscoreCount: number;
    subscoreKeys: string[];
  }>;
};

/** Extract the JSON payload from an MCP tool result whose content is JSON-as-text. */
function parseToolText<T>(result: unknown, toolName: string): T {
  const content = (result as { content?: Array<{ type?: string; text?: string }> })
    ?.content;
  const text = content?.[0]?.text;
  if (typeof text !== "string") {
    throw new Error(`MCP tool "${toolName}" returned no text content`);
  }
  return JSON.parse(text) as T;
}

/**
 * Connect to the framework MCP over stdio, assemble the full framework object,
 * and disconnect. Throws if the spawn/connection/tool calls fail — callers
 * (see `index.ts`) decide whether to fall back to the snapshot.
 */
export async function fetchFrameworkFromMcp(
  opts?: McpClientOptions
): Promise<Demo2WinFramework> {
  const serverEntryPath = resolveServerEntryPath(opts);
  const command = opts?.command ?? "node";

  const transport = new StdioClientTransport({
    command,
    args: [serverEntryPath],
  });
  const client = new Client(
    { name: "demo2win-eval-harness", version: "0.1.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);

    const overviewResult = await client.callTool({
      name: "get_framework",
      arguments: {},
    });
    const overview = parseToolText<FrameworkOverview>(
      overviewResult,
      "get_framework"
    );

    const categories: FrameworkCategory[] = [];
    for (const cat of overview.categories) {
      const catResult = await client.callTool({
        name: "get_category",
        arguments: { categoryKey: cat.key },
      });
      const fullCategory = parseToolText<FrameworkCategory>(
        catResult,
        `get_category(${cat.key})`
      );
      categories.push(fullCategory);
    }

    return {
      version: overview.version,
      lastUpdated: overview.lastUpdated,
      metadata: overview.metadata,
      categories,
    };
  } finally {
    // Always tear down the transport/child process, even on error.
    await client.close().catch(() => {});
  }
}
