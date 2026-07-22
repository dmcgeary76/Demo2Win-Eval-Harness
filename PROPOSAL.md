# Proposal: Standalone Demo2Win Eval Harness

**Prepared for:** David McGeary (Clever SE)
**Date:** July 22, 2026
**Status:** Awaiting approval — nothing has been built yet

---

## 1. What you asked for

Extract the eval harness that currently lives *inside* the Demo2Win Framework repo and stand it up as its own project. The framework repo should go back to being just the framework (schema + MCP server + research). The eval harness becomes a standalone app that **connects to the framework over MCP** instead of reaching into it by file path, so it can be tweaked and re-run independently. While moving it, make the evaluation meaningfully more thorough.

Your four decisions, now locked in:

- **MCP coupling:** live MCP client at runtime, with a cached snapshot fallback so evals still run if the MCP is down.
- **Automation:** full auto pipeline — one command from transcript to scored report, no manual paste.
- **Gong input:** accept an exported/pasted transcript now; build an ingestion adapter so a Gong/Zoom MCP can be wired in later without rework.
- **"More thorough" means all of:** score every category the MCP exposes, multi-run consistency + confidence, deeper evidence & coaching output, and wiring in the objective-extraction signals.

---

## 2. Assessment of the current code

Everything below lives in `demo2win-framework/`. This is what exists today and how it's wired.

### 2.1 The framework itself (stays put)

| Component | What it is | Keep / move |
|---|---|---|
| `schema/demo2win-framework-schema.ts` (1,428 lines) | **Single source of truth.** 7 categories, 25 subscores, full 1–5 rubrics, IS/IS-NOT definitions, evidence hints, output contract types (`EvaluationInput`, `EvaluationOutput`). Currently v1.3.0. | **Stays** in framework |
| `mcp-server/` | Read-only MCP server exposing `get_framework`, `get_category(key)`, `get_subscores(key)`. Deliberately serves data only — no eval logic. | **Stays** in framework |
| `research/`, `docs/` | Deep-dive rubric research + project memory. | **Stays** in framework |

I confirmed the MCP is **live in this session** and returns full rubric detail per category. The 7 categories: Limbic Opening (6), Tell-Show-Tell (4), Value Close (2), Defined Next Step (3), Discovery on the Fly (3), Value Pyramid (3), Client Engagement (4).

### 2.2 The eval harness + its pipeline neighbors (move out)

| Component | What it does | Current coupling |
|---|---|---|
| `eval-harness/src/build-prompt.ts` (190) | Assembles system + user prompt from the schema. | **Imports schema by relative path** `../../schema/...` — the coupling to break |
| `eval-harness/src/validate-output.ts` (175) | Zod-validates LLM output; checks category/subscore coverage + score arithmetic. | Same relative import |
| `eval-harness/src/repeat-eval.ts` (399) | The *only* script that calls the LLM. Runs a prompt N times, recomputes roll-ups, reports score spread/stddev, flags dimensions with range > 0.5. Uses `@anthropic-ai/sdk`. | Same relative import |
| `eval-harness/eval-inputs/*.json` | Redacted sample inputs (Clark County, NCIP, ThoughtExchange). | Test fixtures |
| `eval-harness/repeat-eval-runs/` | Historical run outputs + consistency reports. | Reference data |
| `redaction-gate/` | Deterministic PII stripper (regex + `compromise` NER, no LLM). **Mandatory** upstream of any LLM call per Clever's data-classification policy. Parses Gong's "Recorded on… via Zoom" + Participants-block format. | Standalone package; pipeline dependency |
| `objective-extraction/` | Deterministic extractor → `signals.json` (brevity duration, clarifying-question count, ownership voice, timeline confirmation). Built but **not yet wired** into the eval input. | Standalone package; loosely references subscore keys |

### 2.3 The core problem in one line

`build-prompt.ts`, `validate-output.ts`, and `repeat-eval.ts` all do `import DemowinFrameworkV1 from "../../schema/demo2win-framework-schema.js"`. That relative path is why the harness cannot leave the repo. Replacing it with a **live MCP schema client** is the heart of this project.

---

## 3. Target architecture

A new standalone project (proposed name `demo2win-eval-harness/`, its own git repo) with no file-path dependency on the framework:

```
demo2win-eval-harness/
├── src/
│   ├── framework/
│   │   ├── mcp-client.ts        # connects to demo2win-framework MCP (stdio),
│   │   │                        #   assembles full framework from get_framework
│   │   │                        #   + get_category(key) for each key
│   │   ├── schema-cache.ts      # writes/reads a snapshot; fallback if MCP down
│   │   └── types.ts             # local copy of the output-contract types only
│   ├── ingest/
│   │   ├── transcript-source.ts # adapter interface: file | paste | (future) Gong MCP
│   │   └── gong-parser.ts       # parse timestamped Gong transcript → normalized form
│   ├── pipeline/
│   │   ├── redact.ts            # ported from redaction-gate
│   │   ├── extract-signals.ts   # ported from objective-extraction
│   │   ├── build-prompt.ts      # from MCP-sourced framework, ALL categories
│   │   ├── run-eval.ts          # LLM caller (from repeat-eval), N-run consistency
│   │   ├── validate.ts          # from validate-output
│   │   └── report.ts            # coaching report (markdown) + JSON + confidence
│   └── cli.ts                   # `evaluate <transcript>` orchestrates everything
├── snapshots/                   # cached framework snapshot (fallback)
├── fixtures/                    # migrated redacted sample transcripts
├── DECISIONS.md                 # running log subagents append to
└── README.md
```

**Runtime flow of the single `evaluate` command:**

```
Gong transcript (file/paste)
   │
   ├─→ extract-signals ──→ objective signals (numbers/booleans, safe)
   │
   └─→ redact ──→ redacted transcript
                     │
   framework via MCP client (cached fallback) ──┐
                     ▼                          ▼
                 build-prompt (all 7+ categories, signals injected)
                     ▼
                 run-eval  (N runs, one model)
                     ▼
                 validate  (contract + coverage + arithmetic)
                     ▼
                 report  →  scored JSON + markdown coaching report + confidence/spread
```

Key design points: the MCP client asks `get_framework` for the category list, then `get_category` for each to get full rubrics — so the harness auto-adapts when the framework adds categories (satisfies "score all categories"). Redaction stays mandatory and runs before anything reaches the LLM. Objective signals are computed on the **raw** transcript (by design) and passed into the prompt to anchor the four "what happened" subscores.

---

## 4. Phased plan with autonomous subagents

Five phases. Each subagent gets: full context, explicit acceptance criteria, authority to make and **document** reasonable decisions in `DECISIONS.md` rather than stopping to ask, and a build/verify step it must pass before reporting done. I orchestrate handoffs and review each phase's output before launching the next; I do not need you in the loop between phases.

### Phase 1 — Foundation: scaffold + MCP schema client  *(blocks everything)*
Stand up the standalone repo (package.json, tsconfig, git). Build `mcp-client.ts` that connects to the framework MCP over stdio, assembles the full framework object (all categories with rubrics), plus `schema-cache.ts` snapshot + fallback, plus local output-contract types.
**Done when:** `npm run build` passes; a smoke script prints all 7 categories pulled live from the MCP; killing the MCP falls back to the cached snapshot.

### Phase 2 — Ingestion + deterministic pipeline  *(after P1; parallel with P3)*
Port `redaction-gate` and `objective-extraction` into the project. Build the transcript-source adapter (file/paste now, Gong-MCP-ready interface) and the Gong timestamp parser. Wire objective signals into the `EvaluationInput`.
**Done when:** a raw fixture transcript redacts cleanly, signals extract, and a normalized eval-input is produced end-to-end.

### Phase 3 — Eval engine  *(after P1; parallel with P2)*
Rebuild `build-prompt` (MCP-sourced, all categories, signal-injected), `run-eval` (LLM caller with N-run consistency + confidence/stddev + dimension flagging), and `validate`.
**Done when:** given a prebuilt eval-input, it produces a validated `EvaluationOutput` and a consistency report across N runs.

### Phase 4 — Orchestration + coaching report  *(after P2 + P3)*
Wire the single `evaluate` CLI chaining ingest → redact → extract → build → run → validate → report. Build the deeper report: per-subscore timestamped evidence, coaching narrative (strengths / fixes / next-call priorities), and a confidence section from the multi-run spread. Emit JSON + markdown.
**Done when:** `evaluate fixtures/<sample>` runs the whole chain and writes both report formats.

### Phase 5 — Verification + docs  *(after P4; recommend a fresh subagent for independent review)*
End-to-end run against migrated sample transcripts, regression sanity-check against historical `repeat-eval-runs` outputs, confirm **zero** relative-path imports of the framework schema (the decoupling gate), write the README. Report residual risks.
**Done when:** full pipeline passes on real fixtures and the decoupling check is clean.

**Parallelism:** P2 and P3 run concurrently after P1, which is the main time saver. I'll launch them together.

---

## 5. How the subagents stay autonomous

- Each is briefed to **decide and document, not pause** — anything ambiguous gets a reasonable default and a line in `DECISIONS.md`.
- Acceptance criteria are objective (a build passes, a script prints expected output), so each agent self-verifies before handing back.
- Agents work against fixtures already in the repo — no external auth or credentials needed for P1–P4. (`run-eval` needs `ANTHROPIC_API_KEY` to *actually* call the LLM; if it's not set in the environment, agents validate wiring with a mocked/dry-run path and flag it, rather than blocking.)
- I review each phase's diff and verification output, then launch the next. You're only needed if a decision exceeds an agent's authority — I'll batch any such items rather than interrupting you piecemeal.

---

## 6. Decisions I made as defaults (flag if you disagree)

1. **New project location & name:** a sibling folder `demo2win-eval-harness/` as its own git repo, saved into this project folder. (Alternative: keep it under the framework path but git-independent — I recommend a clean separate repo.)
2. **Redaction + objective-extraction move *into* the harness** rather than staying in the framework repo — they're eval-pipeline concerns, not framework-definition concerns, and nothing else uses them.
3. **Stack stays TypeScript/Node** to reuse the existing code with minimal rewrite.
4. **Default model** for `run-eval` stays Sonnet (current default) unless you want otherwise; configurable via flag.
5. **The framework repo is left intact** — I will *not* delete the old `eval-harness/` from it in this build; that removal can be a clean follow-up once the standalone is proven.

---

## 7. What I need from you

Approve, or tell me what to change. On approval I'll create the task list, launch Phase 1, then run Phases 2 and 3 in parallel, and manage the rest to completion — reporting back at the end (or sooner if something genuinely needs you).
