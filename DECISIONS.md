# DECISIONS

Running log of non-obvious choices. Each phase appends; each entry is a
choice + one-line rationale.

## Phase 1 — Foundation (scaffold + MCP schema client)

- **Snapshot path resolved from module URL, not `process.cwd()`.** `schema-cache.ts`
  derives the project root from `import.meta.url` (`dist/framework/` → up two
  dirs), so `npm run snapshot`/`evaluate` find `snapshots/` regardless of the
  invoking directory.
- **`RubricLevels = Record<string, string>` (string keys) instead of a numeric
  `1|2|3|4|5` mapped type.** Rubric levels arrive as JSON object keys over MCP,
  which are strings ("1".."5"); a string-indexed record matches the wire shape
  without lossy coercion. (The framework's own `.ts` uses numeric keys, but that
  never survives JSON round-trips.)
- **`highlight` / `highlight_type` / `outlierFlag` typed as `T | null | undefined`.**
  Mirrors `validate-output.ts`, which accepts both an omitted key (Opus) and an
  explicit `null` (Sonnet/Haiku) as valid — observed in a real 3-model run.
- **`ObjectiveSignals` is fully optional with an index-signature escape hatch.**
  Every field optional so a missing extractor input never blocks an eval; the
  `[extra: string]: unknown` lets Phase 2 add signals without editing this shared
  contract. Field shapes mirror the framework repo's objective-extraction
  extractor result types (brevity, clarifyingQuestions, ownership,
  timelineConfirmation) plus a reserved optional `talkTime`.
- **MCP server entry path is env-configurable (`D2W_FRAMEWORK_MCP_ENTRY`) with a
  homedir-based default.** Default is
  `~/Desktop/Projects/demo2win/demo2win-framework/mcp-server/dist/mcp-server/src/index.js`
  (David's real machine layout, built via `os.homedir()`), matching the proven
  working entry. Keeps the harness free of any hard-coded absolute path while
  working out-of-the-box on the target machine.
- **Full framework assembled = `get_framework` overview + `get_category` per key.**
  Category list is taken from the server rather than hard-coded, so the harness
  auto-adapts when the framework adds/removes categories (the "score all
  categories" requirement).
- **`getFramework()` logs its source to stderr, not stdout.** Keeps stdout clean
  for machine-readable output later; the live-vs-fallback decision stays
  auditable. Throws only if the MCP fails AND no snapshot exists.
- **Snapshot written to BOTH `framework-v<version>.json` and `framework-latest.json`**
  with a `_snapshot_meta` block (generatedAt, source). `readSnapshot()` strips
  `_snapshot_meta` before returning a clean `Demo2WinFramework`.
- **`package.json` deps pinned to the exact installed versions** (zod 3.25.76,
  @modelcontextprotocol/sdk 1.29.0, @anthropic-ai/sdk 0.32.1, typescript 5.9.3,
  @types/node 22.20.0) since `npm install` is blocked in this environment —
  avoids any drift/resolution attempt.
- **`evaluate` npm script points at `dist/cli.js` (not yet built).** Placeholder
  for Phase 4's orchestrator; declared now so later phases don't touch
  package.json. `@anthropic-ai/sdk` is a dependency now even though it's unused
  until Phase 3, to keep the dependency set stable.
- **tsconfig: `declaration: true` + `resolveJsonModule: true`.** Declarations make
  the shared `types.ts` consumable with full typing across phases; JSON
  resolution lets any phase import fixtures/snapshots directly if needed.
