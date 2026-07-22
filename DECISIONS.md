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

## Phase 4 — Orchestration CLI + coaching report (cli.ts / report.ts)

- **`report.ts` renderers are PURE** (`renderMarkdownReport(ctx)` → string,
  `buildJsonArtifact(ctx)` → object). No filesystem, no LLM, no `process.exit`;
  the CLI owns all I/O. Both take one `ReportContext` (result + input + framework
  version/source + classification + evaluatedAt + ack flag) so the two
  deliverables render from identical data.
- **Markdown structure:** header context table (partner, stage, duration, gong
  link, framework version+source, evaluated-at, model, runs, classification) →
  a callout box when human-review was required (with reasons + whether it was
  acknowledged) → Overall score+band+summary+detected call type → Top
  strengths / improvements / next-call priorities → per-category sections
  (score, a subscore table marking any low-confidence dimension, subscores
  detail, evidence, coaching feedback, highlight blockquote, outlier warning) →
  Confidence section. Low-confidence subscores are cross-marked in their
  category table AND detailed in the Confidence section (single source: the
  ConsistencyReport `flagged` list, matched by namespaced `cat.sub` key).
- **Confidence section is built entirely from the `ConsistencyReport`:** overall
  min–max/range/mean/stddev across clean runs, the >0.5-spread dimensions called
  out as "rubric ambiguity or thin evidence — read as directional", and the
  self-report arithmetic note (framed as "does not affect scores, all roll-ups
  recomputed"). When `< 2` clean runs (`consistency === null`), it degrades to a
  single-run caveat instead of stats.
- **Zero clean runs → a short "could not be scored" markdown report** listing each
  run's failure reason, rather than throwing. `consolidated: null` and the CLI
  exits 3 (report still written).
- **JSON artifact (`evaluation.json`) is the machine record:** `{ artifactVersion:
  1, evaluatedAt, context{partner/stage/duration/gongLink/notes, frameworkVersion,
  frameworkSource, classification, classificationAcknowledged}, runConfig,
  consolidated, consistency, runs[] }`. Per-run **raw model text is intentionally
  dropped** from `runs[]` (size; the verbatim prose already lives in
  `consolidated`) — only outcome + recomputed/self-reported overall + error lists
  are kept for auditing.
- **Classification gate is a hard stop in the CLI.** If
  `suggestedClassification.requiresHumanReview` and no `--force-classification-ack`,
  the CLI prints the reasons + policy rationale and exits **2** — the prompt is
  never built and no model (mock or real) is called. With the ack it proceeds and
  records `classificationAcknowledged: true` in both the artifact and the markdown
  callout. (Any transcript with participant/contact PII lands at least at
  "Private" → review required, so the gate fires on the normal path by design.)
- **Built-in mock caller (`--mock`/`--dry-run`) is framework-aware.** It fabricates
  a fully-covered, schema-valid `EvaluationOutput` from `framework.categories`
  with a deterministic sine-based PRNG for small per-run subscore variation; the
  first subscore of the first category gets a deliberately WIDE jitter so the
  >0.5 low-confidence flag path is always exercised in the smoke test. No key, no
  network. This is the only end-to-end path testable in-sandbox; the real caller
  (guarded by `ANTHROPIC_API_KEY`) is wired but untested here.
- **`--prefer-snapshot` flag added** so the CLI is runnable in-sandbox where the
  framework MCP is unreachable; it forwards to `getFramework({preferSnapshot})`.
  Default (unset) still tries live MCP first, snapshot fallback.
- **Arg parser is tiny and dependency-free.** Supports `--flag value`,
  `--flag=value`, boolean flags, and a single bare positional as the transcript
  path. Deal stage is validated against the 3-value union; an invalid value exits
  1. `ANTHROPIC_API_KEY` is read from env only — never accepted as an argument.
- **Signal windows are opt-in via flags** (`--limbic-start/-end`,
  `--demo-start/-end`, `--close-start/-end`), assembled into
  `ExtractSignalsOptions` only for the windows actually supplied; brevity stays
  omitted unless a limbic window is given (matches Phase 2's contract).
- **Output layout:** `--outdir` (default `./eval-reports/<partner-slug>-<ISO-ts>/`)
  gets `coaching-report.md` + `evaluation.json`. Console prints a concise summary
  (scores, spread, flagged count, classification) + both absolute paths.
- **`package.json`: added `bin.evaluate → dist/cli.js`** (cli.ts carries a
  shebang) and changed the `evaluate` script to `npm run build && node dist/cli.js`
  so `npm run evaluate -- <args>` compiles fresh then runs. `build`/`snapshot`
  scripts unchanged.

## Phase 5 — Independent verification + docs (README)

- **No source fixes were required.** All nine verification checks passed on a
  clean `rm -rf dist && tsc` build (zero errors). The decoupling gate is clean:
  no source file imports the framework schema/eval-harness by path — the only
  `../../schema` / `eval-harness` hits in `src/` are inside doc comments.
- **Live MCP path was actually exercised in the verification sandbox** (not just
  inspected). Pointing `D2W_FRAMEWORK_MCP_ENTRY` at the framework's built server
  (`.../mcp-server/dist/mcp-server/src/index.js`), `getFramework()` returned
  `source: "mcp"`, v1.3.0, 7 categories / 25 subscores. A deliberately-bad entry
  path fell back cleanly to the snapshot (`source: "snapshot"`, same 7/25).
- **Snapshot regeneration verified non-destructively.** Backed up the committed
  snapshots, ran `node dist/snapshot.js` against live MCP (wrote 7 cats/25 subs,
  framework body byte-identical to the committed snapshot ignoring `generatedAt`),
  then restored the originals so git stays clean. Did NOT leave a modified
  snapshot behind.
- **README claims kept strictly to what's implemented.** Real-LLM run, live-MCP
  on David's machine, and GitHub push are documented as untested-in-sandbox
  limitations rather than asserted as working. The live-MCP note records that it
  *was* proven in the verification sandbox against the built server.
- Verification scratch scripts (`smoke-mcp.mjs`, `redact-check.mjs`,
  `validate-check.mjs`, `prompt-check.mjs`) and the e2e mock output were written
  to `outputs/` (scratch), never into the project. No git commits made — left for
  the orchestrator.

## Phase 6 — Paste-in web UI (`feature/paste-transcript-ui`)

- **Reused the CLI pipeline verbatim on the server side.** `src/web/server.ts`
  chains the identical flow (`getFramework` → `buildEvaluationInput` with a
  `StringTranscriptSource` for the pasted text → classification gate → `runEval`
  → `renderMarkdownReport`/`buildJsonArtifact` → write to
  `./eval-reports/<slug>-<ts>/`). No pipeline logic was reimplemented; only the
  transport (HTTP) and the mock caller differ from a CLI invocation.
- **Classification gate returns HTTP 200, not an error.** When
  `requiresHumanReview && !forceClassificationAck`, the server responds
  `{ gateBlocked: true, classification, redactionReport }` (200) so the SPA can
  render an "Acknowledge & proceed" prompt and re-submit with
  `forceClassificationAck: true`. No prompt is built and no model is called on a
  blocked request. Errors (missing/invalid transcript, invalid dealStage, thrown
  exceptions) return `{ error, detail }` with a 4xx/5xx and never crash the server.
- **Mock selection mirrors the CLI:** mock caller when `body.mock` is truthy OR
  when the server has no `ANTHROPIC_API_KEY`. A key is only ever read from the
  server env — never accepted over HTTP. The mock caller is duplicated from
  `cli.ts::makeMockCaller` (a test helper) rather than exported/shared, to avoid
  editing the proven CLI; noted here so the two are kept in sync if changed.
- **HTML served from source, not `dist/`.** `tsc` does not copy `.html`, so the
  server resolves `src/web/public` from `import.meta.url`
  (`dist/web/server.js` → `../../src/web/public`) and serves `index.html` there.
  The page is a single self-contained file (inline CSS + vanilla JS, no build
  step, no CDN) that renders the report from the STRUCTURED `consolidated` +
  `consistency` payload (not by parsing markdown); the raw markdown is offered in
  a collapsible block + download button.
- **Express types shimmed, no dependency added.** The sandbox ships
  `express@5.2.1` in `node_modules` but no `@types/express`, and adding deps is
  forbidden. `src/web/express-shim.d.ts` declares a minimal ambient
  `declare module "express"` (loose `any`) so `strict` `tsc` passes; delete it if
  `@types/express` is ever installed. `package.json` dependencies are unchanged —
  only `ui`/`serve` scripts were added. Used Express 5-safe simple routes
  (`/`, `/api/evaluate`, `express.static`) and `express.json({ limit: "5mb" })`.
- **Port from `PORT` env, default 4317.** Logged on start along with the public
  dir and whether the real or mock caller is active.
- **ENVIRONMENT FIX (flag for orchestrator): vendored the missing `compromise`
  dependency.** `src/pipeline/redact.ts` statically imports `compromise`, but it
  is neither declared in `package.json` nor present in this sandbox's
  `node_modules` — so a clean `tsc` and any runtime (CLI *or* web) were already
  broken before this feature, not just the UI. With no network / no `npm install`
  allowed, I copied the already-installed `compromise@14.15.1` (+ its transitive
  deps `efrt`, `grad-school`, `suffix-thumb`) from the sibling framework repo's
  `redaction-gate/node_modules` into this project's `node_modules` (a pure local
  file copy — no install, no network). This is a `node_modules`-only change
  (git-ignored, not committed). **The orchestrator/David should add `compromise`
  to `package.json` dependencies and run a real `npm install` on the target
  machine** so the harness is reproducible there; the Phase 5 "clean tsc" claim
  must have relied on a `node_modules` state that happened to include it.

## Phase 6 — Embedded manual-redaction review step (web two-step flow)

- **Server is the single source of truth for the automated pass; the browser
  does no redaction mirror.** New `POST /api/redact` runs the REAL
  `redact(rawText)` and `extractSignals(rawText, windows)` server-side and
  returns `{ redactedText, suggestedClassification, signals, report }`. Unlike
  the framework's `file://` redaction tool (which hand-ports `redact.ts`/
  `classify.ts` into JS because it has no server), this harness has a server, so
  the client only does pure client-side text substitution for MANUAL redactions
  on the already-redacted text. No JS mirror of the detection logic exists to
  drift out of sync.
- **Raw transcript never leaves `/api/redact`.** The raw text is read only inside
  that handler; the response carries the redacted text, PII-free findings, the
  suggested classification, and numbers/booleans/enum-only signals. Signals are
  extracted from the RAW transcript by design (matches `build-input.ts`), and
  they are safe to return because every field is a number/boolean/enum
  (`ownership.verdict` is the only string, an enum, not transcript text).
- **`/api/redact` also returns `report` (the PII-free findings) though the brief
  only named three fields.** The review screen renders the findings grid from it,
  and it contains only categories/placeholders/counts — no PII — so returning it
  is safe and avoids a second call. Reasonable-default addition.
- **`/api/evaluate` refactored to the pre-redacted model; the human-review gate
  is enforced SERVER-SIDE and replaces `forceClassificationAck`.** New body:
  `{ transcript (already redacted), signals, classification?, partner, dealStage,
  duration?, gongLink?, notes?, runs?, model?, temperature?, mock?, review:
  { reviewerName, acknowledgedAt, manualRedactionCount } }`. It builds the
  `EvaluationInput` directly (`{ transcript, metadata, signals }`) → `runEval` →
  render → write, and NEVER calls `redact()` again. A non-empty
  `review.reviewerName` AND a non-empty `review.acknowledgedAt` are REQUIRED — a
  missing/blank either returns HTTP 400 (`error: "human review required"`) with
  no prompt built and no model call. The old `forceClassificationAck` boolean and
  the `gateBlocked` response shape are gone from the web path.
- **`classification` is passed through from `/api/redact` into `/api/evaluate`
  (optional) rather than recomputed.** The redact endpoint already computed the
  suggested classification; the client holds it (PII-free) and sends it back so
  the report header is accurate without exporting `classify()` or re-deriving it.
  If the client omits it, the server synthesizes an "Unknown/Needs Review +
  requiresHumanReview" record noting a human approved the redacted text. The
  classification reflects the AUTOMATED pass; manual redactions only make the
  text safer, and the real control is the human approval gate, so we do not
  recompute classification after manual edits (that would require porting the
  `classify()` mirror we deliberately avoided).
- **CLI is untouched and still uses the auto-redaction path.** `cli.ts` still
  calls `buildEvaluationInput` + `--force-classification-ack`; only the WEB
  evaluate path changed. Verified: clean `tsc`, and a `--mock` CLI run still
  produces the report (2/2 clean, classification gate honored).
- **`ReportContext.review` added (optional).** `report.ts` gained an optional
  `review: { reviewerName, acknowledgedAt?, manualRedactionCount }` on
  `ReportContext` and the JSON artifact `context`. The markdown header now emits
  "Reviewed & approved by" and "Manual redactions" rows when present. CLI runs
  leave it undefined (no rows), so the CLI report is unchanged.
- **Manual redaction operates on the plain-text string, not the highlighted
  HTML.** Client keeps `currentWorkingText` (the live redacted string) and
  mutates it; highlights are re-derived after each edit by regex. "Redact just
  this" uses character offsets computed within the preview's `textContent`
  (which equals `currentWorkingText`, since placeholder marks wrap tokens that
  ARE part of that string) → a new unique `[MANUAL_n]`. "Redact all matching"
  uses a word-boundary, case-insensitive literal regex → one shared `[MANUAL_n]`
  for repeat selections of the same string. Selections inside an existing
  `<mark>` (any placeholder) are refused, so placeholders can't be corrupted.
  Verified in a SCRATCH unit test against the redacted sample: sequential
  `[MANUAL_1]/[MANUAL_2]`, all pre-existing placeholders intact, no bracket
  corruption.
- **Highlight regex is the broad bracketed-token shape** `\[[A-Za-z][\w-]*\]`
  (blue), with `\[MANUAL_\d+\]` wrapped amber first and skipped by the general
  pass — matches the framework tool's updated regex so role/title placeholders
  like `[Clever-AE]` highlight (the old `[A-Z_]+_\d+` shape missed them).
- **Audit log JSON never contains transcript text or matched strings.** Seeded
  with a timestamped automated-pass summary (classification + findings:
  category/placeholder/occurrences), one entry per manual action
  (action/placeholder/occurrences only), and an `approved_for_evaluation` entry
  with the reviewer name on approve. Downloadable as `redaction-audit.json`.
- **Any manual edit re-clears the confirmation checkbox** (re-confirm against the
  latest state), and **"Approve & evaluate" is disabled until reviewer name is
  filled AND the checkbox is checked** — mirrors the framework tool's gate copy
  and intent, now backed by the server-side check.

## Phase — Server-side residual-PII guard + Download-PDF (feature/embedded-manual-redaction)

- **`detectResidualRawPii(text)` reuses redact.ts's `PATTERNS`, structured only.**
  Scans with the SAME high-confidence structured regexes as the redactor (email,
  ssn, objectId=24-char hex, ip, phone, explicitId, url_with_token, address) via
  a fresh `RegExp(source, flags)` per pattern so the shared `g`-flagged module
  patterns are never mutated. Returns `{category,count}[]` — COUNT ONLY, matched
  strings are discarded, so it can never leak/log PII. Deliberately excludes the
  fuzzy/NER name pass (low precision → would false-positive on redacted text).
  Verified placeholders (`[REDACTED_1]/[EMAIL_1]/[Clever-AE]/[Client_1]/[CLEVER_ID_1]/[MANUAL_1]/[ID_1]/[ID_1234]`)
  are NOT flagged (no `@`, no 10-digit run, no 24-hex run, no dotted-quad, and the
  `id…\d{4,}` shape can't span the `_` in `[…ID_1]`).
- **Guard runs in `/api/evaluate` right after the human-review gate, before any
  framework/prompt/model work.** On any hit → HTTP **422** `{error:"raw PII
  detected", detail, found:[{category,count}]}`; no prompt built, no model called.
  Server logs a single warn line with categories+counts only. CLI path is
  untouched (it auto-redacts via buildEvaluationInput) — guard is web-only.
- **Client surfaces the rejection by enhancing `renderError(title,detail,found)`.**
  When `found` is present it renders a flag line ("N email address(es), M phone
  number(s) still present — redact them…") + a per-category list, mapping the
  redactor's category keys to friendly labels. Reviewer stays on step 2 (success
  is the only path that calls `setStep(3)`), so they can redact and retry.
- **Download PDF = native print-to-PDF (`window.print()` + `@media print`).** No
  deps/CDN. Button added in a `.no-print` action bar at the top of the rendered
  report; `@media print` hides all non-report chrome (header, step tabs,
  `#evalForm`, `#reviewScreen`, `#redactMenu`, `.no-print`), remaps the dark theme
  vars to white/ink, keeps score/category/confidence styling, `break-inside:avoid`
  on `.card`/`.cat`, `@page{margin:16mm}`. A `.print-only` header block (partner,
  deal stage, evaluated-at, framework version, data classification, reviewer +
  manual-redaction count) is rendered so a shared PDF is self-explanatory.
  `document.title` is set to `Demo2Win Eval — <partner> — <date>` for the default
  filename and restored on `afterprint`.
- **Added `evaluatedAt`, `partner`, `dealStage` to the `/api/evaluate` JSON
  response** so the print header shows the true server-side evaluation time and
  provenance (previously `evaluatedAt` was computed but not returned).
- **Real-browser check is a manual follow-up** — no browser in-sandbox, so the
  print layout/PDF output was verified by inspection only.
