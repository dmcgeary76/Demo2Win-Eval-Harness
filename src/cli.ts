#!/usr/bin/env node
/**
 * Demo2Win Eval Harness — cli (Phase 4)
 *
 * The single `evaluate` command. It chains the whole pipeline:
 *
 *   parse args
 *     → getFramework()                    (live MCP, cached-snapshot fallback)
 *     → buildEvaluationInput()            (ingest → extract signals → redact)
 *     → CLASSIFICATION GATE               (refuse if requiresHumanReview unless
 *                                          --force-classification-ack is passed)
 *     → buildPrompt()                     (all framework categories, signals)
 *     → runEval()                         (N runs, one model; mock or real caller)
 *     → validate is applied inside runEval (contract + coverage + arithmetic)
 *     → renderMarkdownReport + buildJsonArtifact
 *     → write both to the output dir, print a console summary + paths.
 *
 * The model call is injectable. With `--mock` / `--dry-run` a built-in mock
 * caller (which fabricates a valid, fully-covered EvaluationOutput from the
 * framework, with small per-run variation) runs the entire chain with NO API
 * key and NO network — this is how the harness is smoke-tested in-sandbox. The
 * real path uses `@anthropic-ai/sdk` and reads `ANTHROPIC_API_KEY` from the
 * environment; a key is NEVER accepted on the command line.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { getFramework, type FrameworkSource } from "./framework/index.js";
import type { Demo2WinFramework, TranscriptMetadata } from "./framework/types.js";
import {
  FileTranscriptSource,
  StringTranscriptSource,
  type TranscriptSource,
} from "./ingest/transcript-source.js";
import { buildEvaluationInput } from "./ingest/build-input.js";
import type { ExtractSignalsOptions, Window } from "./pipeline/extract-signals.js";
import { runEval, type ModelCaller } from "./pipeline/run-eval.js";
import { round1 } from "./pipeline/validate.js";
import {
  renderMarkdownReport,
  buildJsonArtifact,
  type ReportContext,
} from "./pipeline/report.js";

// ============================================================================
// Arg parsing (tiny, dependency-free)
// ============================================================================

interface ParsedArgs {
  input?: string;
  partner?: string;
  dealStage?: string;
  duration?: string;
  gongLink?: string;
  notes?: string;
  runs?: string;
  model?: string;
  temperature?: string;
  outdir?: string;
  limbicStart?: string;
  limbicEnd?: string;
  demoStart?: string;
  demoEnd?: string;
  closeStart?: string;
  closeEnd?: string;
  mock?: boolean;
  preferSnapshot?: boolean;
  forceClassificationAck?: boolean;
  help?: boolean;
}

const FLAG_ALIASES: Record<string, keyof ParsedArgs> = {
  "--input": "input",
  "--transcript": "input",
  "--partner": "partner",
  "--deal-stage": "dealStage",
  "--duration": "duration",
  "--gong-link": "gongLink",
  "--notes": "notes",
  "--runs": "runs",
  "--model": "model",
  "--temperature": "temperature",
  "--outdir": "outdir",
  "--limbic-start": "limbicStart",
  "--limbic-end": "limbicEnd",
  "--demo-start": "demoStart",
  "--demo-end": "demoEnd",
  "--close-start": "closeStart",
  "--close-end": "closeEnd",
};

const BOOL_FLAGS: Record<string, keyof ParsedArgs> = {
  "--mock": "mock",
  "--dry-run": "mock",
  "--prefer-snapshot": "preferSnapshot",
  "--force-classification-ack": "forceClassificationAck",
  "--help": "help",
  "-h": "help",
};

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg in BOOL_FLAGS) {
      (out as Record<string, unknown>)[BOOL_FLAGS[arg]] = true;
      continue;
    }
    // Support --flag=value and --flag value.
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq !== -1) {
      const name = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      const key = FLAG_ALIASES[name];
      if (key) (out as Record<string, unknown>)[key] = value;
      continue;
    }
    if (arg in FLAG_ALIASES) {
      const key = FLAG_ALIASES[arg];
      (out as Record<string, unknown>)[key] = argv[++i];
      continue;
    }
    if (!arg.startsWith("-") && out.input === undefined) {
      // First bare positional is the transcript path.
      out.input = arg;
      continue;
    }
    console.error(`Unknown or misplaced argument: ${arg}`);
  }
  return out;
}

const USAGE = `Demo2Win Eval Harness — evaluate a sales demo transcript.

Usage:
  npm run evaluate -- <transcript-file> [options]
  node dist/cli.js <transcript-file> [options]

Required:
  <transcript-file> | --input <path>   Raw Gong transcript file to evaluate.

Context (recommended):
  --partner <name>          Partner/app name (e.g. "MusicFirst").
  --deal-stage <stage>      One of: "Discovery" | "Tech Overview with Demo" |
                            "Technical Followup without Demo".
  --duration <minutes>      Call duration in minutes (auto-filled if omitted).
  --gong-link <url>         Gong call link.
  --notes <text>            Free-text context notes from the SE.

Run config:
  --runs <n>                Number of model runs (default 5).
  --model <id>              Anthropic model id (default claude-sonnet-4-5-20250929).
  --temperature <t>         Sampling temperature (default 1.0).
  --outdir <path>           Where to write the reports (default ./eval-reports/<ts>).

Signal windows (seconds from call start; enable extra objective signals):
  --limbic-start <s> --limbic-end <s>   Limbic opening window → brevity signal.
  --demo-start <s>   --demo-end <s>     Demo window → clarifying-questions signal.
  --close-start <s>  --close-end <s>    Close window → ownership + timeline signals.

Model source:
  --mock, --dry-run         Use a built-in mock caller (no API key, no network).
  --prefer-snapshot         Force the cached framework snapshot (skip live MCP).

Data-classification gate:
  --force-classification-ack   Proceed even when the redaction gate flags the
                               transcript for human review (records the ack).

The real model path reads ANTHROPIC_API_KEY from the environment. A key is
never accepted as a CLI argument.
`;

// ============================================================================
// Mock caller — fabricates a valid, fully-covered EvaluationOutput
// ============================================================================

/**
 * Build a mock `ModelCaller` from the framework. It returns valid JSON matching
 * the EvaluationOutput contract, covering every category/subscore, with small
 * deterministic per-run variation so the consistency report has something to
 * measure (one subscore is jittered widely to exercise the >0.5 flag path).
 * Used by `--mock` / `--dry-run`. No network, no key.
 */
function makeMockCaller(framework: Demo2WinFramework): ModelCaller {
  let run = 0;
  // Simple deterministic PRNG so runs differ but are reproducible.
  const rand = (seed: number): number => {
    const x = Math.sin(seed * 12.9898) * 43758.5453;
    return x - Math.floor(x);
  };

  return async () => {
    run += 1;
    const categories = framework.categories.map((cat, ci) => {
      const subscores: Record<string, number> = {};
      cat.subscores.forEach((sub, si) => {
        // Base score in [3,4.5], plus per-run jitter. The first subscore of the
        // first category gets a wide jitter to trip the low-confidence flag.
        const base = 3 + rand(ci * 10 + si) * 1.5;
        const wide = ci === 0 && si === 0;
        const jitter = (rand(run * 100 + ci * 10 + si) - 0.5) * (wide ? 2.4 : 0.4);
        let v = round1(base + jitter);
        v = Math.max(1, Math.min(5, v));
        subscores[sub.key] = v;
      });
      const values = Object.values(subscores);
      const score = round1(values.reduce((s, v) => s + v, 0) / values.length);
      return {
        key: cat.key,
        label: cat.label,
        score,
        subscores,
        subscores_detail: `Mock detail for ${cat.label}: subscores ranged from ${Math.min(
          ...values
        )} to ${Math.max(...values)}.`,
        feedback: `Mock coaching feedback for ${cat.label} (run ${run}). This is fabricated for the offline smoke test and does not reflect the transcript.`,
        evidence: `[00:00] Mock evidence paraphrase for ${cat.label}.`,
        highlight: ci === 0 ? `Mock standout moment in ${cat.label}.` : null,
        highlight_type: ci === 0 ? "strength" : null,
        outlierFlag: null,
      };
    });
    const overall = round1(
      categories.reduce((s, c) => s + c.score, 0) / categories.length
    );
    const output = {
      overall_score: overall,
      overall_summary: `Mock evaluation (run ${run}). Fabricated offline output for the smoke test — every category and subscore is covered so the pipeline runs end-to-end without an API key.`,
      call_type_detected: "Tech Overview with Demo",
      categories,
      top_strengths: [
        "Mock strength 1 (fabricated)",
        "Mock strength 2 (fabricated)",
        "Mock strength 3 (fabricated)",
      ],
      top_improvements: [
        "Mock improvement 1 (fabricated)",
        "Mock improvement 2 (fabricated)",
        "Mock improvement 3 (fabricated)",
      ],
      next_call_priorities: [
        "Mock priority 1 (fabricated)",
        "Mock priority 2 (fabricated)",
        "Mock priority 3 (fabricated)",
      ],
      metadata: {
        evaluatedAt: new Date().toISOString(),
        evaluatorModel: "mock-model",
        frameworkVersion: framework.version,
      },
    };
    return JSON.stringify(output);
  };
}

// ============================================================================
// Helpers
// ============================================================================

const VALID_DEAL_STAGES: TranscriptMetadata["dealStage"][] = [
  "Discovery",
  "Tech Overview with Demo",
  "Technical Followup without Demo",
];

function buildWindow(start?: string, end?: string): Window | undefined {
  const s = start !== undefined ? Number(start) : undefined;
  const e = end !== undefined ? Number(end) : undefined;
  if (s === undefined && e === undefined) return undefined;
  const w: Window = {};
  if (s !== undefined && !Number.isNaN(s)) w.startSeconds = s;
  if (e !== undefined && !Number.isNaN(e)) w.endSeconds = e;
  return Object.keys(w).length ? w : undefined;
}

function timestampDir(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "partner";
}

// ============================================================================
// Main
// ============================================================================

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  if (args.help || !args.input) {
    console.log(USAGE);
    return args.help ? 0 : 1;
  }

  // --- Deal stage validation ---
  let dealStage: TranscriptMetadata["dealStage"] | undefined;
  if (args.dealStage) {
    if (!VALID_DEAL_STAGES.includes(args.dealStage as TranscriptMetadata["dealStage"])) {
      console.error(
        `Invalid --deal-stage "${args.dealStage}". Must be one of: ${VALID_DEAL_STAGES.map(
          (s) => `"${s}"`
        ).join(", ")}.`
      );
      return 1;
    }
    dealStage = args.dealStage as TranscriptMetadata["dealStage"];
  }

  // --- 1. Framework ---
  const { framework, source } = await getFramework({
    preferSnapshot: args.preferSnapshot,
  });
  const frameworkSource: FrameworkSource = source;

  // --- 2. Build evaluation input (ingest → signals → redact) ---
  const inputPath = resolve(args.input);
  const transcriptSource: TranscriptSource = new FileTranscriptSource(inputPath);

  const metadata: Partial<TranscriptMetadata> = {};
  if (args.partner) metadata.partnerName = args.partner;
  if (dealStage) metadata.dealStage = dealStage;
  if (args.duration !== undefined) {
    const d = Number(args.duration);
    if (!Number.isNaN(d)) metadata.callDuration = d;
  }
  if (args.gongLink) metadata.gongLink = args.gongLink;
  if (args.notes) metadata.contextNotes = args.notes;

  const signalOptions: ExtractSignalsOptions = {};
  const limbic = buildWindow(args.limbicStart, args.limbicEnd);
  const demo = buildWindow(args.demoStart, args.demoEnd);
  const close = buildWindow(args.closeStart, args.closeEnd);
  if (limbic) signalOptions.limbicWindow = limbic;
  if (demo) signalOptions.demoWindow = demo;
  if (close) signalOptions.closeWindow = close;

  const { input, redactionReport, suggestedClassification } =
    await buildEvaluationInput({
      source: transcriptSource,
      metadata,
      signalOptions: Object.keys(signalOptions).length ? signalOptions : undefined,
    });

  console.error(
    `[ingest] redaction: ${redactionReport.length} finding categor(y/ies), suggested classification="${suggestedClassification.suggestedClass}"`
  );

  // --- 3. CLASSIFICATION GATE (mandatory policy) ---
  if (suggestedClassification.requiresHumanReview && !args.forceClassificationAck) {
    console.error("");
    console.error(
      "=".repeat(78)
    );
    console.error(
      "BLOCKED: this transcript was classified as " +
        `"${suggestedClassification.suggestedClass}" and flagged for HUMAN REVIEW.`
    );
    console.error(
      "Reasons: " +
        (suggestedClassification.reasons.join("; ") || "(none provided)")
    );
    console.error("");
    console.error(
      "Per Clever's data-classification policy, the harness will not send a"
    );
    console.error(
      "transcript that may contain sensitive PII (e.g. student data) to a model"
    );
    console.error(
      "without a human confirming the redaction is adequate. Review the redacted"
    );
    console.error(
      "transcript, and if it is safe to proceed, re-run with --force-classification-ack."
    );
    console.error("=".repeat(78));
    return 2;
  }
  if (suggestedClassification.requiresHumanReview && args.forceClassificationAck) {
    console.error(
      `[gate] classification "${suggestedClassification.suggestedClass}" required human review — proceeding on explicit --force-classification-ack.`
    );
  }

  // --- 4/5. Build prompt + run N evals (validate runs inside runEval) ---
  const runs = args.runs !== undefined ? Math.max(1, Number(args.runs) || 5) : 5;
  const model = args.model ?? "claude-sonnet-4-5-20250929";
  const temperature = args.temperature !== undefined ? Number(args.temperature) : 1.0;

  const caller = args.mock ? makeMockCaller(framework) : undefined;
  if (args.mock) {
    console.error(`[run] using MOCK caller (no API key / no network) — ${runs} run(s).`);
  } else {
    console.error(
      `[run] using real Anthropic caller (model=${model}) — ${runs} run(s). Requires ANTHROPIC_API_KEY.`
    );
  }

  const result = await runEval(input, {
    framework,
    model,
    temperature,
    runs,
    caller,
  });

  // --- 6. Render reports ---
  const evaluatedAt = new Date().toISOString();
  const ctx: ReportContext = {
    result,
    input,
    frameworkVersion: framework.version,
    frameworkSource,
    classification: suggestedClassification,
    evaluatedAt,
    classificationAcknowledged: Boolean(
      suggestedClassification.requiresHumanReview && args.forceClassificationAck
    ),
  };

  const markdown = renderMarkdownReport(ctx);
  const artifact = buildJsonArtifact(ctx);

  // --- 7. Write output ---
  const outdir = args.outdir
    ? resolve(args.outdir)
    : resolve(join("eval-reports", `${slug(input.metadata.partnerName)}-${timestampDir()}`));
  await mkdir(outdir, { recursive: true });

  const mdPath = join(outdir, "coaching-report.md");
  const jsonPath = join(outdir, "evaluation.json");
  await writeFile(mdPath, markdown, "utf-8");
  await writeFile(jsonPath, JSON.stringify(artifact, null, 2), "utf-8");

  // --- 8. Console summary ---
  const cleanCount = result.runs.filter((r) => r.ok).length;
  console.log("");
  console.log("Demo2Win evaluation complete.");
  console.log(`  Partner:        ${input.metadata.partnerName}`);
  console.log(`  Deal stage:     ${input.metadata.dealStage}`);
  console.log(`  Framework:      v${framework.version} (${frameworkSource})`);
  console.log(`  Model:          ${model}${args.mock ? " [MOCK]" : ""}`);
  console.log(`  Runs:           ${cleanCount}/${runs} clean`);
  if (result.consolidated) {
    console.log(`  Overall score:  ${result.consolidated.overall_score.toFixed(1)}/5`);
  } else {
    console.log(`  Overall score:  (no clean run — see report)`);
  }
  if (result.consistency) {
    const o = result.consistency.overall;
    console.log(
      `  Score spread:   ${o.min.toFixed(1)}–${o.max.toFixed(1)} (range ${o.range.toFixed(
        1
      )}), ${result.consistency.flagged.length} low-confidence dimension(s)`
    );
  }
  console.log(`  Classification: ${suggestedClassification.suggestedClass}`);
  console.log("");
  console.log("Reports written:");
  console.log(`  ${mdPath}`);
  console.log(`  ${jsonPath}`);

  return result.consolidated ? 0 : 3;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("evaluate: fatal error:", err instanceof Error ? err.stack : err);
    process.exit(1);
  });
