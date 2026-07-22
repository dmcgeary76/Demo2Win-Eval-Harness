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

## Phase 2 — Ingestion + deterministic pipeline (redact + extract-signals)

- **`TranscriptSource.load()` is async even though file/paste resolve sync.** The
  seam is designed so a future `GongMcpTranscriptSource` (network/MCP I/O) drops
  in with zero caller changes. `load()` yields `{ rawText, metadata? }` where
  metadata is `Partial<TranscriptMetadata>` — a paste knows nothing, a Gong pull
  knows most; `build-input.ts` merges (source < caller) and defaults the rest.
- **`gong-parser.ts` NAME regex extended to accept bracketed placeholders**
  (`[Clever-AE]`, `[[MANUAL_2]-VR]`) in speaker headers, not just alphabetic
  names. Lets the SAME parser handle both a RAW Gong export (for the ingest path)
  and an ALREADY-REDACTED fixture (verified: NCIP fixture → 105 turns, clean
  53/52 clever/other split, 0 unknown). The framework's original parser only
  handled plain names.
- **Role collapsing kept identical to the source package: every non-`Clever`
  block → "other".** Redaction distinguishes each org (Clever / named company /
  Other) with distinct placeholder prefixes; the signal extractor only needs
  "Clever vs. everyone else," so it collapses. Two separate concerns, two parsers
  (`redact.ts::parseParticipantBlocks` keeps org identity; `gong-parser.ts`
  collapses).
- **`buildEvaluationInput` order: parse raw → extractSignals(RAW) → redact(RAW) →
  input.transcript = REDACTED, input.signals = signals-from-raw.** Signals are
  computed on raw text (Gong's native per-line speaker attribution is more
  reliable than post-redaction placeholder consistency for role assignment), but
  the transcript that leaves the function is always the redacted one. Raw text
  never escapes local scope.
- **`brevity` is only populated when a `limbicWindow` (both bounds) is supplied**
  via `signalOptions`. Locating the limbic opening is a semantic judgment the
  deterministic layer deliberately doesn't attempt (mirrors the source package's
  `--limbic-start/--limbic-end` CLI contract). With no window, `brevity` is
  omitted — valid under the all-optional `ObjectiveSignals` contract. All other
  signals (clarifyingQuestions, ownership, timelineConfirmation, talkTime) run
  over the whole call by default.
- **`talkTime` NOW POPULATED (was reserved-optional in the contract).** Computed
  from consecutive turn timestamps: each timed turn's duration ≈ gap to the next
  timed turn, attributed to the earlier turn's role; the final turn contributes
  nothing (no successor). Emits `presenterSeconds`, `otherSeconds`,
  `presenterRatio` (Clever share). The framework's `client_engagement.talk_time_
  balance` wants BUYER share = `otherSeconds / (presenterSeconds + otherSeconds)`
  = `1 - presenterRatio` — both raw seconds are provided so the consumer computes
  whichever it needs. Returns undefined (field omitted) if <2 timed turns or a
  zero attributed total — never blocks the eval.
- **`redact()` merges redact.ts + classify.ts into one importable function** →
  `{ redactedText, report, suggestedClassification }`. No CLI, no stdout/stderr
  side effects; behavior (regex patterns, participant placeholders, NER
  catch-all, fuzzy sweep, classification tiers) ported verbatim from the
  framework's redaction-gate. `compromise` is the only runtime dep, already
  installed. Deterministic, no network.
- **Fixtures migrated to `fixtures/`:** the three redacted eval-inputs
  (clark-county, ncip-any-school, thoughtexchange — already `EvaluationInput`-
  shaped minus `signals`) plus one RAW sample (`raw-sample-transcript.txt`, from
  redaction-gate/sample.txt) for exercising the full ingest→redact path.

## Phase 3 — Evaluation engine (build-prompt / validate / run-eval)

- **`buildSystemPrompt(framework)` takes the framework as an argument, not an
  import.** The framework object is sourced by the caller from `getFramework()`
  (live MCP + snapshot fallback); build-prompt only reads `framework.categories`,
  so it auto-adapts to any category/subscore set and never touches `../schema`.
- **Rubric levels read with string keys (`rubric["5"]`).** Matches the
  `RubricLevels = Record<string, string>` wire shape; the original's numeric
  `rubric[5]` relied on a numeric-key type that doesn't survive JSON.
- **Output-contract example is generated from the framework's first category,**
  not the hardcoded `limbic_opening` example in the original — so the shown
  `subscores` keys stay truthful if the framework changes.
- **Objective signals injected as a dedicated GROUND-TRUTH block in the user
  turn.** Each present `EvaluationInput.signals` field is mapped to the subscore
  it anchors (brevity→brevity, clarifyingQuestions→clarifying_questions,
  ownership→ownership, timelineConfirmation→timeline_confirmation,
  talkTime→talk_time_balance) and stated as a measured fact the model must score
  consistently with; unknown extra signals are surfaced generically via the
  contract's index-signature escape hatch. The system prompt also gained a
  standing instruction to treat any supplied measurements as ground truth.
- **`validate()` returns a structured `ValidationResult`, never `process.exit`.**
  `checkCoverage(output, framework)` checks against the passed-in framework.
  `ok` gates on coverage (contract adherence) only — NOT arithmetic — because
  roll-ups are recomputed downstream.
- **`runEval` takes an injectable `caller: (system,user)=>Promise<string>`.**
  Default caller uses `@anthropic-ai/sdk` (dynamic-imported so importing the
  module needs no key/network) reading `ANTHROPIC_API_KEY`; tests inject a mock.
  The real caller is UNTESTED in-sandbox (no network) — only the mock path is
  exercised by the smoke test.
- **Roll-ups always recomputed from the model's own subscores** (`recomputeRollups`):
  category = mean of its subscores, overall = mean of category scores, each
  round1. Self-reported category/overall numbers are never trusted; the
  self-report arithmetic failure rate is reported as a finding in the
  `ConsistencyReport` but does not gate a run.
- **Consolidated output = mean-of-subscores + representative-run prose.** Each
  subscore is averaged across clean runs (round1) and roll-ups recomputed for
  stable central numbers; narrative fields (summaries, feedback, evidence,
  top-3 lists) are carried from the clean run whose recomputed overall is closest
  to the mean, keeping the prose internally coherent. Single clean run → that
  run; zero clean runs → `null`.
- **`ConsistencyReport` shape returned for Phase 4:** `{ model, temperature,
  runsRequested, cleanRuns, overall: SpreadStat, categories: SpreadStat[],
  subscores: SpreadStat[], flagged: SpreadStat[], flagThreshold (0.5),
  selfReportArithmetic: { failures, total, failureRate } }`, where `SpreadStat =
  { key, label, values[], min, max, range, mean, stddev }`. Built only when ≥2
  clean runs exist; a `printConsistencyReport()` helper renders it for CLI use.
  Subscore keys are namespaced `categoryKey.subKey`.
