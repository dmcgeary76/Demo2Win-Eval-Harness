# Demo2Win Eval Harness

A **standalone** application that scores a sales-demo transcript against the
Demo2Win methodology and produces a coaching report. It is the eval pipeline
that used to live *inside* the `demo2win-framework` repo, extracted into its own
project so it can be tweaked and re-run independently.

The one architectural rule that makes it standalone: **it never imports the
framework schema by file path.** It reads the framework definition (categories,
subscores, rubrics) **live from the framework's MCP server over stdio**, with a
committed snapshot as an offline fallback. Add a category to the framework and
re-snapshot, and the harness scores it automatically — no code change here.

---

## How this differs from the framework repo

| | `demo2win-framework` (upstream) | this repo (`demo2win-eval-harness`) |
| --- | --- | --- |
| Owns | The methodology: schema (7 categories / 25 subscores / rubrics), the read-only MCP server, research | The eval pipeline: ingest → redact → extract signals → prompt → N-run scoring → report |
| Coupling | — | Connects to the framework **over MCP**, not by path. Zero `import` of the framework schema. |
| Redaction / objective-extraction | Originally lived here | Ported in; these are eval concerns, not framework-definition concerns |

The framework repo stays intact — nothing in it is modified or deleted by this
project.

---

## Architecture & pipeline

```
                 demo2win-framework MCP server (stdio)
                          │  get_framework + get_category(key) ×N
                          ▼
                  getFramework()  ──(MCP down)──►  snapshots/framework-latest.json
                          │                              (committed offline fallback)
                          ▼
Gong transcript (file) ─► buildEvaluationInput()
                          │   ├─ gong-parser   (parse timestamped turns)
                          │   ├─ extract-signals (on RAW text → numbers/booleans/enums)
                          │   └─ redact          (RAW → redacted; raw text never leaves scope)
                          ▼
              ┌───────── CLASSIFICATION GATE ─────────┐
              │ requiresHumanReview && no ack → EXIT 2 │   (no prompt built, no model called)
              └───────────────────────────────────────┘
                          ▼
                  buildPrompt()   (all framework categories + signals injected as ground truth)
                          ▼
                  runEval()       (N model runs; each validated; roll-ups RECOMPUTED
                          │        from subscores; consistency report; >0.5 spread flagged)
                          ▼
                  report          coaching-report.md  +  evaluation.json
```

Source layout:

```
src/
  framework/    mcp-client.ts · schema-cache.ts · index.ts (getFramework) · types.ts
  ingest/       transcript-source.ts · gong-parser.ts · build-input.ts
  pipeline/     redact.ts · extract-signals.ts · build-prompt.ts · run-eval.ts · validate.ts · report.ts
  cli.ts        the `evaluate` command
  snapshot.ts   the `npm run snapshot` command
snapshots/      committed framework snapshot (offline fallback) — tracked in git
fixtures/       redacted sample eval-inputs + one raw sample transcript
```

Key design points:

- **Framework auto-adapts.** The category list comes from the server (`get_framework`),
  then each category's full rubric is pulled with `get_category(key)`. Nothing is
  hard-coded, so "score every category the framework exposes" holds as the
  framework evolves.
- **Roll-ups are always recomputed** from the model's own subscores (category =
  mean of its subscores, overall = mean of category scores). The model's
  self-reported category/overall numbers are never trusted; how often that
  self-reported math was wrong is reported as a finding, but it does not gate a run.
- **A run is "clean"** only if it parses, matches the output contract, and covers
  every category/subscore. Consistency stats are computed across clean runs;
  any dimension whose range across runs exceeds **0.5 points** is flagged as
  low-confidence (rubric ambiguity or thin evidence).

---

## Install & build

Requires **Node ≥ 18** (developed/verified on Node 22).

```bash
npm install          # restore dependencies (needs network)
npm run build        # compile TypeScript → dist/
```

> **Note on the build sandbox:** dependencies were pre-seeded into `node_modules`
> because the sandbox has no network. On a real machine you restore them with
> `npm install`. `node_modules/` and `dist/` are git-ignored; `snapshots/` and
> `fixtures/` **are** committed, so a fresh clone runs offline against the
> snapshot after `npm install && npm run build`.

Dependencies: `@modelcontextprotocol/sdk` (MCP client), `@anthropic-ai/sdk`
(model calls), `zod` (output-contract validation), `compromise` (NER for
redaction). Versions are pinned in `package.json`.

---

## Pointing at the framework MCP

`getFramework()` tries the live MCP first and falls back to the committed
snapshot if the spawn/connection/tool calls fail (the chosen source is logged to
stderr). The server entry file is resolved in this order:

1. an explicit option passed in code,
2. the `D2W_FRAMEWORK_MCP_ENTRY` environment variable,
3. the default (David's machine layout):
   `~/Desktop/Projects/demo2win/demo2win-framework/mcp-server/dist/mcp-server/src/index.js`

The framework's MCP server must be **built** (its own `npm install && npm run build`
in the framework repo) before it can be spawned. Example:

```bash
export D2W_FRAMEWORK_MCP_ENTRY="$HOME/Desktop/Projects/demo2win/demo2win-framework/mcp-server/dist/mcp-server/src/index.js"
```

To force the offline snapshot and skip the MCP entirely, pass `--prefer-snapshot`.

---

## The `evaluate` CLI

```bash
npm run evaluate -- <transcript-file> [options]
# or, after `npm run build`:
node dist/cli.js <transcript-file> [options]
```

**Options**

| Flag | Meaning |
| --- | --- |
| `<transcript-file>` / `--input <path>` | Raw Gong transcript to evaluate (required) |
| `--partner <name>` | Partner / app name (used in the report + output folder name) |
| `--deal-stage <stage>` | `"Discovery"` \| `"Tech Overview with Demo"` \| `"Technical Followup without Demo"` |
| `--duration <minutes>` | Call duration (auto-filled from the transcript if omitted) |
| `--gong-link <url>` | Gong call link (recorded in the report) |
| `--notes <text>` | Free-text SE context notes |
| `--runs <n>` | Number of model runs (default 5) |
| `--model <id>` | Anthropic model id (default `claude-sonnet-4-5-20250929`) |
| `--temperature <t>` | Sampling temperature (default 1.0) |
| `--outdir <path>` | Output folder (default `./eval-reports/<partner-slug>-<ISO-ts>/`) |
| `--limbic-start/-end <s>` | Limbic-opening window (seconds) → enables the **brevity** signal |
| `--demo-start/-end <s>` | Demo window → **clarifying-questions** signal window |
| `--close-start/-end <s>` | Close window → **ownership + timeline** signal window |
| `--mock` / `--dry-run` | Built-in mock model caller — no API key, no network (for smoke tests) |
| `--prefer-snapshot` | Force the cached snapshot; skip the live MCP |
| `--force-classification-ack` | Proceed past the data-classification gate (records the ack) |
| `--help` / `-h` | Usage |

The real model path reads `ANTHROPIC_API_KEY` from the environment. **A key is
never accepted as a CLI argument.**

**Example — real run against a Gong export:**

```bash
export ANTHROPIC_API_KEY=sk-ant-...
export D2W_FRAMEWORK_MCP_ENTRY="$HOME/Desktop/Projects/demo2win/demo2win-framework/mcp-server/dist/mcp-server/src/index.js"

node dist/cli.js ./calls/musicfirst-2026-07-08.txt \
  --partner "MusicFirst" \
  --deal-stage "Tech Overview with Demo" \
  --gong-link "https://gong.io/call/12345" \
  --runs 5 \
  --limbic-start 0 --limbic-end 90 \
  --force-classification-ack
```

**Example — offline smoke test (no key, no network):**

```bash
node dist/cli.js fixtures/raw-sample-transcript.txt \
  --partner "TestPartner" --deal-stage "Tech Overview with Demo" \
  --runs 3 --mock --prefer-snapshot --force-classification-ack \
  --outdir ./eval-reports/smoke
```

**Outputs** (both written to the output folder):

- `coaching-report.md` — a context header, a data-classification callout, overall
  score + band + summary, top strengths / improvements / next-call priorities,
  a per-category section (subscore table, evidence, coaching feedback, highlight,
  outlier warning), and a **Confidence** section built from the multi-run spread.
- `evaluation.json` — the machine record: `context`, `runConfig`, the
  `consolidated` output, the `consistency` report, and per-run outcomes. (Raw
  model text is intentionally dropped from `runs[]`; the prose lives in
  `consolidated`.)

**Exit codes:** `0` success · `1` bad args / fatal error · `2` blocked by the
classification gate · `3` ran but produced zero clean runs (report still written).

---

## Web UI (paste a transcript)

Prefer pasting a transcript into a browser instead of saving a file and pointing
the CLI at it? Start the bundled web UI:

```bash
npm run ui          # builds, then serves dist/web/server.js
# (npm run serve is an alias)
```

It listens on **http://localhost:4317** by default (override with `PORT`). Open
that URL to a **three-step flow: Paste → Redact & review → Approve & evaluate.**

1. **Paste & context.** Paste the Gong transcript and fill in the short form
   (partner, deal stage, duration, Gong link, notes, runs, model, temperature,
   and optional signal windows). The primary button is **"Redact & review"** —
   it does *not* jump straight to scoring.
2. **Redact & review.** On submit, the server runs the **real** redaction pass
   (`src/pipeline/redact.ts`) on the raw text and extracts the objective signals
   from the raw text, then returns the redacted transcript, a suggested data
   classification, the PII-free findings, and the numbers-only signals. The raw
   transcript is used only inside that request and is **never returned to the
   browser or persisted.** The page then shows:
   - a **classification banner** (suggested class + reasons + a human-review
     note when required);
   - a **redacted preview** with automated placeholders highlighted in **blue**
     (`[Clever-AE]`, `[Client_1]`, `[REDACTED_1]`, `[EMAIL_1]`, …);
   - **select-to-redact** for anything the automated pass missed. Select any
     plain (non-highlighted) text and a small menu offers **"Redact just this"**
     (that one occurrence → a new unique `[MANUAL_n]`) or **"Redact all
     matching"** (every case-insensitive exact match, transcript-wide → one
     shared `[MANUAL_n]`). Manual spans render **amber with a small "H" marker**
     so it's always clear which decisions were the algorithm's vs. a person's.
     Matching is deliberately literal (no fuzzy/phonetic matching) and you can't
     redact inside an existing placeholder. A running manual-redaction count is
     shown.
   - a **reviewer name** field and a **confirmation checkbox**. Any manual edit
     re-clears the checkbox, so you always re-confirm against the latest state.
   - a **"Download audit log (.json)"** button that exports the review record —
     a timestamped automated-pass summary and each manual action as
     category/placeholder/count only. It **never** contains the transcript text
     or any matched string, so it's safe to file as compliance evidence.
3. **Approve & evaluate.** The **"Approve & evaluate"** button is disabled until
   a reviewer name is entered **and** the checkbox is checked. On click, the
   fully-redacted, human-approved text (plus the signals from step 2 and the
   reviewer record) is scored. The evaluate step does **not** re-run redaction.
   The result renders in-browser — overall score + summary, per-category cards
   with the 1–5 subscore table, evidence, coaching feedback and outlier flags,
   the top strengths / improvements / next-call priorities, and a Confidence
   section — and the same `coaching-report.md` + `evaluation.json` artifacts are
   written to `./eval-reports/<partner-slug>-<ISO-ts>/` (paths shown in the
   page). The reviewer name and manual-redaction count appear in both the
   markdown header and the JSON artifact. The raw markdown is available in a
   collapsible block with a download button.

**Improvement over the framework's redaction tool.** The framework repo ships a
zero-server `file://` redaction page (`redaction-gate/web/index.html`) that has
to re-implement the whole redaction algorithm as a hand-ported JS mirror. This
harness has a server, so it runs the **real** `redact.ts` as the single source of
truth for the automated pass; the browser only does pure client-side text
substitution for the *manual* redactions, on the already-redacted text. There's
no JS mirror to keep in sync.

Notes on gating and keys:

- **The human-review gate is mandatory and enforced server-side.** Per Clever's
  data-classification policy, no transcript reaches a model until a person has
  reviewed the redacted preview and approved it. `POST /api/evaluate` rejects any
  request without a non-empty `review.reviewerName` and an acknowledgment
  (`review.acknowledgedAt`) — no prompt is built and no model is called. This
  replaces the old `forceClassificationAck` boolean with a real human step.
- **Real runs need `ANTHROPIC_API_KEY` in the server's environment.** A key is
  **never** accepted over HTTP — only from the server env. The easiest way to
  persist it: copy `.env.example` to `.env` and set your key there. `npm run ui`
  and `npm run serve` load `.env` automatically (via Node's built-in
  `--env-file-if-exists`, no extra dependency). `.env` is gitignored, so the key
  is never committed. You can also just `export ANTHROPIC_API_KEY=...` in your
  shell instead.
- **Mock / test toggle.** The form has a "Mock / test run" checkbox (checked by
  default) that uses the offline mock caller — no API key, no network — to
  exercise the whole flow. If no `ANTHROPIC_API_KEY` is set, the server falls
  back to the mock automatically. Mock scores are fabricated and clearly labeled
  as such.

```bash
# Real runs — set the key (and, optionally, the MCP entry) before starting:
export ANTHROPIC_API_KEY=sk-ant-...
export D2W_FRAMEWORK_MCP_ENTRY="$HOME/Desktop/Projects/demo2win/demo2win-framework/mcp-server/dist/mcp-server/src/index.js"
PORT=4317 npm run ui
```

If you want to script against the endpoints directly:

- **`POST /api/redact`** — body `{ transcript (raw), partner?, dealStage?,
  duration?, windows? }`. Runs the real `redact()` on the raw text and
  `extractSignals()` on the raw text. Responds `{ redactedText,
  suggestedClassification, signals, report }`. The raw transcript is used only
  within the request and is never returned or persisted; `signals` are
  numbers/booleans/enums only.
- **`POST /api/evaluate`** — body `{ transcript (already redacted), signals,
  classification?, partner, dealStage, duration?, gongLink?, notes?, runs?,
  model?, temperature?, mock?, review: { reviewerName, acknowledgedAt,
  manualRedactionCount } }`. Does **not** re-run redaction. Requires a non-empty
  `review.reviewerName` and `review.acknowledgedAt` or it returns a 400 with no
  model call. Responds with the consolidated result, consistency, rendered
  markdown, and the saved artifact paths.

---

## Mandatory redaction + data-classification gate

Per Clever's data-classification policy, **no transcript reaches a model until it
has been deterministically redacted and a human has confirmed the redaction is
adequate.** This is enforced, not advisory:

1. **Redaction** (`redact.ts`, deterministic — regex + `compromise` NER, no LLM)
   strips person/contact PII, replacing speakers with role placeholders
   (`[Clever-AE]`, `[Client_1]`, `[REDACTED_1]`, …). Only the **redacted**
   transcript is ever put into the prompt; the raw text never leaves the ingest
   function's local scope.
2. **Classification** suggests a data class and sets `requiresHumanReview`. Any
   transcript carrying participant/contact PII lands at **Private** or higher,
   so the gate fires on the normal path by design.
3. **The gate** (in `cli.ts`): if `requiresHumanReview` and no
   `--force-classification-ack`, the CLI prints the reasons + policy rationale and
   **exits 2 before building any prompt or calling any model.** With the ack it
   proceeds and records `classificationAcknowledged: true` in both the JSON
   artifact and a callout in the markdown report.

The objective signals (below) are extracted as **numbers, booleans, and enums
only** — no transcript text — so they carry no PII either.

---

## Objective signals (windows)

Deterministic "what happened" measurements are computed on the raw transcript and
injected into the prompt as **ground truth** the model must score consistently
with. They anchor four subscores:

| Signal | Anchors | How it's scoped |
| --- | --- | --- |
| **brevity** (limbic-opening duration) | `limbic_opening.brevity` | Only when a `--limbic-start/-end` window is given (locating the opening is a semantic judgment the deterministic layer won't guess) |
| **clarifyingQuestions** (count) | `discovery_on_the_fly.clarifying_questions` | Whole call, or a `--demo-start/-end` window |
| **ownership** (active vs. passive voice, named-colleague ownership) | `defined_next_step.ownership` | Whole call, or a `--close-start/-end` window |
| **timelineConfirmation** (date/time proposed? buyer confirmed?) | `defined_next_step.timeline_confirmation` | Whole call, or a `--close-start/-end` window |
| **talkTime** (presenter vs. buyer seconds, presenter ratio) | `client_engagement.talk_time_balance` | Whole call, from turn timestamps |

All signals are optional — a missing one never blocks an eval.

---

## Regenerating the snapshot

The committed snapshot is what lets the harness run when the MCP is unreachable.
Refresh it whenever the framework changes (while the MCP is reachable):

```bash
export D2W_FRAMEWORK_MCP_ENTRY="$HOME/Desktop/Projects/demo2win/demo2win-framework/mcp-server/dist/mcp-server/src/index.js"
npm run snapshot
```

This pulls the framework live and writes both `snapshots/framework-v<version>.json`
and `snapshots/framework-latest.json` (each stamped with a `_snapshot_meta`
block). Commit the updated files.

---

## Real runs need `ANTHROPIC_API_KEY`

The default model caller uses `@anthropic-ai/sdk` and reads `ANTHROPIC_API_KEY`
from the environment; the SDK is imported lazily so nothing needs a key until an
actual real run. Without a key, use `--mock` to exercise the whole pipeline
offline (the mock fabricates a valid, fully-covered output).

---

## Current limitations

These paths were verified **by inspection + the proven-earlier behavior** but
could not be executed end-to-end in the build sandbox (no network / no
credentials):

- **Real LLM run.** The Anthropic caller is wired and unit-shaped, but no
  live `ANTHROPIC_API_KEY` run has been executed here. Run one real evaluation on
  a real machine before relying on scores.
- **Live MCP on David's machine.** The live MCP path *was* exercised in the
  verification sandbox (7 categories / 25 subscores pulled over stdio) using the
  built framework server; confirm the default `D2W_FRAMEWORK_MCP_ENTRY` resolves
  on the target machine.
- **GitHub push.** No remote push has been performed from this environment.
- The **mock** path deliberately fabricates scores; a mock report is not a real
  evaluation and is labeled as such in its prose.
