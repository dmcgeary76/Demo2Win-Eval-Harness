/**
 * Demo2Win Eval Harness — framework snapshot cache
 *
 * Reads and writes the cached framework snapshot used as the offline fallback
 * when the live MCP is unavailable. The snapshot directory is resolved
 * relative to the PROJECT ROOT (derived from this module's own location), so
 * it works regardless of the process's current working directory.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Demo2WinFramework } from "./types.js";

/** Metadata block prepended to each written snapshot. */
export type SnapshotMeta = {
  /** ISO timestamp the snapshot was generated. */
  generatedAt: string;
  /** Where the snapshot came from. */
  source: string;
};

/** A snapshot on disk is the framework plus a `_snapshot_meta` block. */
export type FrameworkSnapshot = Demo2WinFramework & {
  _snapshot_meta?: SnapshotMeta;
};

// This module compiles to `<projectRoot>/dist/framework/schema-cache.js`, so
// the project root is two directories up from here. Resolving from the module
// URL (not `process.cwd()`) makes the snapshot path stable no matter where the
// CLI is invoked from.
const moduleDir = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(moduleDir, "..", "..");

/** Absolute path to the snapshots directory. */
export const SNAPSHOTS_DIR = join(PROJECT_ROOT, "snapshots");

/** Absolute path to the "latest" snapshot pointer. */
export const LATEST_SNAPSHOT_PATH = join(SNAPSHOTS_DIR, "framework-latest.json");

/** Absolute path to the version-pinned snapshot for a given framework version. */
export function versionedSnapshotPath(version: string): string {
  return join(SNAPSHOTS_DIR, `framework-v${version}.json`);
}

/** True if a cached `framework-latest.json` snapshot exists on disk. */
export function hasSnapshot(): boolean {
  return existsSync(LATEST_SNAPSHOT_PATH);
}

/**
 * Read the cached framework from `framework-latest.json`. Strips the
 * `_snapshot_meta` block and returns a clean `Demo2WinFramework`.
 * Throws if no snapshot exists.
 */
export function readSnapshot(): Demo2WinFramework {
  if (!existsSync(LATEST_SNAPSHOT_PATH)) {
    throw new Error(
      `No cached framework snapshot found at ${LATEST_SNAPSHOT_PATH}. ` +
        `Run \`npm run snapshot\` while the framework MCP is available to create one.`
    );
  }
  const raw = readFileSync(LATEST_SNAPSHOT_PATH, "utf-8");
  const parsed = JSON.parse(raw) as FrameworkSnapshot;
  const { _snapshot_meta, ...framework } = parsed;
  void _snapshot_meta;
  return framework as Demo2WinFramework;
}

/**
 * Write a framework object to both the version-pinned snapshot
 * (`framework-v<version>.json`) and the `framework-latest.json` pointer,
 * stamping each with `_snapshot_meta`. Returns the paths written.
 */
export function writeSnapshot(
  framework: Demo2WinFramework,
  source = "demo2win-framework MCP (stdio)"
): { versionedPath: string; latestPath: string } {
  mkdirSync(SNAPSHOTS_DIR, { recursive: true });

  const snapshot: FrameworkSnapshot = {
    _snapshot_meta: {
      generatedAt: new Date().toISOString(),
      source,
    },
    ...framework,
  };

  const json = JSON.stringify(snapshot, null, 2);
  const versionedPath = versionedSnapshotPath(framework.version);
  const latestPath = LATEST_SNAPSHOT_PATH;
  writeFileSync(versionedPath, json, "utf-8");
  writeFileSync(latestPath, json, "utf-8");

  return { versionedPath, latestPath };
}
