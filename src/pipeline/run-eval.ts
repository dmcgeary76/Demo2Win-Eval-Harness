/**
 * Demo2Win Eval Harness — run-eval (Phase 3)
 *
 * The evaluation engine. Builds the prompt, calls a model N times, validates
 * each response, RECOMPUTES roll-ups from the model's own subscores (never
 * trusting the model's self-reported category/overall math), and produces a
 * consistency report (per-category and per-subscore min/max/range/mean/stddev
 * across clean runs, flagging any dimension whose range exceeds 0.5 points as
 * rubric-ambiguity / low-confidence).
 *
 * Ported and improved from `demo2win-framework/eval-harness/src/repeat-eval.ts`.
 * Key differences from the original:
 *   1. No schema file-path import; framework and validation come from the
 *      Phase-1/Phase-3 modules.
 *   2. The model call is an INJECTABLE `caller: (system, user) => Promise<string>`.
 *      Tests pass a mock returning canned JSON; the default real caller uses
 *      `@anthropic-ai/sdk` and reads `ANTHROPIC_API_KEY` from the environment.
 *      NOTE: the real caller is untested in this sandbox (no network); only the
 *      mock path is exercised by the smoke test.
 *   3. Returns a structured `RunEvalResult` (per-run outputs + `ConsistencyReport`
 *      + a single consolidated `EvaluationOutput`) for Phase 4 to render, rather
 *      than writing files / printing. A `printConsistencyReport` helper is
 *      provided for CLI use.
 */

import type { Demo2WinFramework, EvaluationInput } from "../framework/types.js";
import { buildSystemPrompt, buildUserTurn } from "./build-prompt.js";
import {
  EvaluationOutputSchema,
  checkCoverage,
  checkArithmetic,
  round1,
  type ParsedEvaluationOutput,
} from "./validate.js";

// ============================================================================
// Injectable model caller
// ============================================================================

/** A function that takes the system + user prompt and returns the model's raw
 * text response. Injectable so the engine can be unit-tested with a mock. */
export type ModelCaller = (system: string, user: string) => Promise<string>;

export interface RunEvalOptions {
  /** The framework definition (source it from `getFramework()`). Required. */
  framework: Demo2WinFramework;
  /** Anthropic model id. Default `claude-sonnet-4-5-20250929`. */
  model?: string;
  /** Sampling temperature. Default 1.0 (the API default). */
  temperature?: number;
  /** Max output tokens per call. Default 8192. */
  maxTokens?: number;
  /** Number of repeat calls. Default 5. */
  runs?: number;
  /** Injectable model caller. Defaults to a real Anthropic SDK caller. */
  caller?: ModelCaller;
}

/**
 * Build the default real caller, which uses `@anthropic-ai/sdk` and reads
 * `ANTHROPIC_API_KEY` from the environment. This path CANNOT be exercised in
 * the sandbox (no network); it is provided for production use. The SDK is
 * imported dynamically so that (a) merely importing this module doesn't require
 * the key or a network, and (b) tests that inject a mock caller never touch it.
 */
export function createDefaultCaller(opts: {
  model: string;
  temperature: number;
  maxTokens: number;
}): ModelCaller {
  return async (system, user) => {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error(
        "ANTHROPIC_API_KEY is not set. Set it in the environment, or pass a custom `caller` to runEval (tests inject a mock)."
      );
    }
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const client = new Anthropic();
    const message = await client.messages.create({
      model: opts.model,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      system,
      messages: [{ role: "user", content: user }],
    });
    const textBlock = message.content.find((b) => b.type === "text");
    return textBlock && "text" in textBlock ? textBlock.text : "";
  };
}

// ============================================================================
// JSON extraction + roll-up recomputation
// ============================================================================

/** Strip an optional ```json ... ``` fence some models wrap responses in,
 * even when told to return only the JSON object. */
export function extractJson(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  return fenced ? fenced[1].trim() : raw.trim();
}

/**
 * Recompute every category score and the overall score from the model's own
 * subscores, discarding whatever roll-up numbers the model self-reported.
 * This is what every downstream number is based on — see the header comment on
 * `checkArithmetic` in validate.ts for why self-reported roll-ups aren't
 * trusted.
 */
export function recomputeRollups(
  output: ParsedEvaluationOutput
): ParsedEvaluationOutput {
  const categories = output.categories.map((cat) => {
    const values = Object.values(cat.subscores);
    const score =
      values.length > 0
        ? round1(values.reduce((s, v) => s + v, 0) / values.length)
        : cat.score;
    return { ...cat, score };
  });
  const overall_score =
    categories.length > 0
      ? round1(categories.reduce((s, c) => s + c.score, 0) / categories.length)
      : output.overall_score;
  return { ...output, categories, overall_score };
}

// ============================================================================
// Per-run result
// ============================================================================

export interface RunResult {
  run: number;
  /** Clean = parsed + schema-valid + full coverage. Arithmetic is NOT gated. */
  ok: boolean;
  parseError?: string;
  validationErrors?: string[];
  coverageProblems?: string[];
  /** Self-reported roll-up math that didn't match the model's own subscores. */
  arithmeticProblems?: string[];
  /** The output with roll-ups RECOMPUTED from the model's own subscores. */
  output?: ParsedEvaluationOutput;
  /** The model's own self-reported overall_score, kept for comparison. */
  selfReportedOverall?: number;
  /** The model's raw text response (for auditing / Phase 4). */
  raw: string;
}

function evaluateOneResponse(
  runNumber: number,
  raw: string,
  framework: Demo2WinFramework
): RunResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch (e) {
    return { run: runNumber, ok: false, parseError: (e as Error).message, raw };
  }

  const result = EvaluationOutputSchema.safeParse(parsed);
  if (!result.success) {
    return {
      run: runNumber,
      ok: false,
      validationErrors: result.error.issues.map(
        (i) => `${i.path.join(".") || "(root)"}: ${i.message}`
      ),
      raw,
    };
  }

  const coverageProblems = checkCoverage(result.data, framework);
  const arithmeticProblems = checkArithmetic(result.data);
  const recomputed = recomputeRollups(result.data);

  return {
    run: runNumber,
    // Gate only on structural coverage (every category/subscore present, no
    // unknowns) — NOT on arithmetic, since we recompute roll-ups ourselves.
    ok: coverageProblems.length === 0,
    coverageProblems: coverageProblems.length ? coverageProblems : undefined,
    arithmeticProblems: arithmeticProblems.length ? arithmeticProblems : undefined,
    output: recomputed,
    selfReportedOverall: result.data.overall_score,
    raw,
  };
}

// ============================================================================
// Spread statistics + consistency report
// ============================================================================

function mean(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function stddev(values: number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  const variance =
    values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export interface SpreadStat {
  /** `overall_score`, a category key, or `catKey.subKey`. */
  key: string;
  /** Human-readable label. */
  label: string;
  /** The recomputed values across clean runs, in run order. */
  values: number[];
  min: number;
  max: number;
  range: number;
  mean: number;
  stddev: number;
}

function computeSpread(key: string, label: string, values: number[]): SpreadStat {
  return {
    key,
    label,
    values,
    min: Math.min(...values),
    max: Math.max(...values),
    range: round1(Math.max(...values) - Math.min(...values)),
    mean: round1(mean(values)),
    stddev: round1(stddev(values)),
  };
}

/** Flag any spread whose range exceeds this many points as worth a closer look. */
export const FLAG_THRESHOLD = 0.5;

export interface ConsistencyReport {
  model: string;
  temperature: number;
  /** Runs requested. */
  runsRequested: number;
  /** Runs that parsed + validated + covered cleanly (the basis for all stats). */
  cleanRuns: number;
  overall: SpreadStat;
  categories: SpreadStat[];
  subscores: SpreadStat[];
  /** Categories/subscores whose range across clean runs exceeded FLAG_THRESHOLD. */
  flagged: SpreadStat[];
  flagThreshold: number;
  /** How often the model's self-reported roll-up math was wrong. */
  selfReportArithmetic: { failures: number; total: number; failureRate: number };
}

function buildConsistencyReport(
  cleanRuns: RunResult[],
  allRuns: RunResult[],
  framework: Demo2WinFramework,
  model: string,
  temperature: number,
  runsRequested: number
): ConsistencyReport {
  const outputs = cleanRuns.map((r) => r.output!);

  const overall = computeSpread(
    "overall_score",
    "Overall score",
    outputs.map((o) => o.overall_score)
  );

  const categories: SpreadStat[] = [];
  const subscores: SpreadStat[] = [];

  for (const cat of framework.categories) {
    const catScores = outputs
      .map((o) => o.categories.find((c) => c.key === cat.key)?.score)
      .filter((v): v is number => v !== undefined);
    if (catScores.length === outputs.length) {
      categories.push(computeSpread(cat.key, cat.label, catScores));
    }

    for (const sub of cat.subscores) {
      const subScores = outputs
        .map(
          (o) => o.categories.find((c) => c.key === cat.key)?.subscores[sub.key]
        )
        .filter((v): v is number => v !== undefined);
      if (subScores.length === outputs.length) {
        subscores.push(
          computeSpread(
            `${cat.key}.${sub.key}`,
            `${cat.label} / ${sub.label}`,
            subScores
          )
        );
      }
    }
  }

  const flagged = [...categories, ...subscores].filter(
    (s) => s.range > FLAG_THRESHOLD
  );

  const arithmeticFailures = allRuns.filter(
    (r) => r.arithmeticProblems && r.arithmeticProblems.length > 0
  ).length;

  return {
    model,
    temperature,
    runsRequested,
    cleanRuns: cleanRuns.length,
    overall,
    categories,
    subscores,
    flagged,
    flagThreshold: FLAG_THRESHOLD,
    selfReportArithmetic: {
      failures: arithmeticFailures,
      total: allRuns.length,
      failureRate: allRuns.length
        ? round1((arithmeticFailures / allRuns.length) * 100) / 100
        : 0,
    },
  };
}

// ============================================================================
// Consolidated (representative) output
// ============================================================================

/**
 * Produce a single consolidated EvaluationOutput from the clean runs. Strategy:
 * take each subscore's MEAN across clean runs (rounded to 1 decimal), recompute
 * roll-ups from those means, and carry the prose fields (summaries, feedback,
 * evidence, highlights, top-3 lists) from the REPRESENTATIVE run — the clean
 * run whose recomputed overall_score is closest to the mean overall. This keeps
 * the numbers stable/central while keeping the narrative internally coherent.
 * Falls back to a single clean run when there is only one; returns null when
 * there are none.
 */
function buildConsolidated(
  cleanRuns: RunResult[]
): ParsedEvaluationOutput | null {
  const outputs = cleanRuns.map((r) => r.output!);
  if (outputs.length === 0) return null;
  if (outputs.length === 1) return outputs[0];

  const overallMean = mean(outputs.map((o) => o.overall_score));
  // Representative run = closest recomputed overall to the mean.
  const representative = outputs.reduce((best, cur) =>
    Math.abs(cur.overall_score - overallMean) <
    Math.abs(best.overall_score - overallMean)
      ? cur
      : best
  );

  // Mean each subscore across runs, using the representative run's structure.
  const categories = representative.categories.map((repCat) => {
    const subscores: Record<string, number> = {};
    for (const subKey of Object.keys(repCat.subscores)) {
      const vals = outputs
        .map((o) => o.categories.find((c) => c.key === repCat.key)?.subscores[subKey])
        .filter((v): v is number => v !== undefined);
      subscores[subKey] = vals.length
        ? round1(mean(vals))
        : repCat.subscores[subKey];
    }
    return { ...repCat, subscores };
  });

  // Recompute roll-ups from the meaned subscores.
  return recomputeRollups({ ...representative, categories });
}

// ============================================================================
// Public engine
// ============================================================================

export interface RunEvalResult {
  /** All per-run results, in run order (includes failures with their errors). */
  runs: RunResult[];
  /** Consistency stats across clean runs; null when fewer than 2 clean runs. */
  consistency: ConsistencyReport | null;
  /**
   * Single representative EvaluationOutput (mean subscores + representative
   * prose, roll-ups recomputed); null when no clean runs. Phase 4 renders this
   * as "the score" alongside the consistency section as "the confidence".
   */
  consolidated: ParsedEvaluationOutput | null;
  /** Echo of the resolved run config. */
  config: {
    model: string;
    temperature: number;
    maxTokens: number;
    runs: number;
  };
}

/**
 * Run the evaluation N times against one model and assemble the result. The
 * model call is injectable via `options.caller`; tests pass a mock.
 */
export async function runEval(
  input: EvaluationInput,
  options: RunEvalOptions
): Promise<RunEvalResult> {
  const {
    framework,
    model = "claude-sonnet-4-5-20250929",
    temperature = 1.0,
    maxTokens = 8192,
    runs = 5,
  } = options;
  const caller =
    options.caller ?? createDefaultCaller({ model, temperature, maxTokens });

  const system = buildSystemPrompt(framework);
  const user = buildUserTurn(input);

  const results: RunResult[] = [];
  for (let i = 1; i <= runs; i++) {
    try {
      const raw = await caller(system, user);
      results.push(evaluateOneResponse(i, raw, framework));
    } catch (e) {
      results.push({
        run: i,
        ok: false,
        parseError: `caller error: ${(e as Error).message}`,
        raw: "",
      });
    }
  }

  const cleanRuns = results.filter((r) => r.ok);
  const consistency =
    cleanRuns.length >= 2
      ? buildConsistencyReport(
          cleanRuns,
          results,
          framework,
          model,
          temperature,
          runs
        )
      : null;
  const consolidated = buildConsolidated(cleanRuns);

  return {
    runs: results,
    consistency,
    consolidated,
    config: { model, temperature, maxTokens, runs },
  };
}

// ============================================================================
// Printing helper (CLI convenience; Phase 4 may render its own)
// ============================================================================

/** Print a human-readable summary of a RunEvalResult to the given sink
 * (default `console.log`). */
export function printConsistencyReport(
  result: RunEvalResult,
  log: (line: string) => void = console.log
): void {
  const { runs, consistency, config } = result;
  log("=".repeat(80));
  log(
    `RUN-EVAL CONSISTENCY REPORT — model=${config.model} temperature=${config.temperature} runs=${config.runs}`
  );
  log("=".repeat(80));
  log("");

  for (const r of runs) {
    if (r.parseError) {
      log(`Run ${r.run}: FAIL not valid JSON / caller error — ${r.parseError}`);
    } else if (r.validationErrors) {
      log(`Run ${r.run}: FAIL contract violation — ${r.validationErrors.join("; ")}`);
    } else if (!r.ok) {
      log(
        `Run ${r.run}: FAIL missing/unknown categories or subscores — ${(r.coverageProblems ?? []).join("; ")}`
      );
    } else if (r.arithmeticProblems) {
      log(
        `Run ${r.run}: OK recomputed overall_score=${r.output!.overall_score} (self-reported ${r.selfReportedOverall}) — NOTE self-reported roll-up math was off: ${r.arithmeticProblems.join("; ")}`
      );
    } else {
      log(
        `Run ${r.run}: OK overall_score=${r.output!.overall_score} (self-report matched recomputed)`
      );
    }
  }

  log("");
  if (!consistency) {
    const clean = runs.filter((r) => r.ok).length;
    log(
      `Only ${clean} of ${runs.length} run(s) succeeded cleanly — need at least 2 to measure consistency.`
    );
    return;
  }

  const sr = consistency.selfReportArithmetic;
  log(
    `Self-reported roll-up arithmetic was wrong in ${sr.failures}/${sr.total} run(s) — all stats below use RECOMPUTED scores (average of the model's own subscores).`
  );
  log("");
  log(`Consistency across ${consistency.cleanRuns} clean run(s):`);
  log("");
  const o = consistency.overall;
  log(
    `  Overall score: min=${o.min} max=${o.max} range=${o.range} mean=${o.mean} stddev=${o.stddev}`
  );
  log("");
  log("  Category scores:");
  for (const s of consistency.categories) {
    log(
      `    ${s.label}: range=${s.range} mean=${s.mean} stddev=${s.stddev} values=[${s.values.join(", ")}]`
    );
  }
  log("");
  log("  Subscores:");
  for (const s of consistency.subscores) {
    log(
      `    ${s.label}: range=${s.range} mean=${s.mean} stddev=${s.stddev} values=[${s.values.join(", ")}]`
    );
  }
  log("");
  if (consistency.flagged.length > 0) {
    log(
      `FLAG: ${consistency.flagged.length} dimension(s) with range > ${consistency.flagThreshold} points across runs:`
    );
    for (const s of consistency.flagged) {
      log(`    - ${s.label}: range=${s.range} (values=[${s.values.join(", ")}])`);
    }
    log(
      "  A wide range on the SAME transcript/model/temperature points to rubric ambiguity or insufficient evidence hints for that dimension, not model unreliability alone."
    );
  } else {
    log(
      `No dimension exceeded the ${consistency.flagThreshold}-point flag threshold — consistent on this transcript at this temperature.`
    );
  }
}
