/**
 * Demo2Win Eval Harness — validate (Phase 3)
 *
 * Validates an LLM's JSON evaluation response against the EvaluationOutput
 * contract, and runs the sanity checks the type system alone can't express:
 * category/subscore coverage and score arithmetic.
 *
 * Ported from `demo2win-framework/eval-harness/src/validate-output.ts`.
 * Improvements over the original:
 *   1. No schema file-path import. `checkCoverage` takes the framework object
 *      (sourced from `getFramework()`) as an argument and checks against it,
 *      so coverage auto-adapts to whatever categories/subscores the framework
 *      currently defines.
 *   2. Never calls `process.exit`. Exposes a `validate(output, framework)` that
 *      returns structured results so callers (run-eval, cli) decide what to do.
 */

import { z } from "zod";
import type { Demo2WinFramework } from "../framework/types.js";

const score1to5 = z.number().min(1).max(5);

export const CategoryEvaluationSchema = z.object({
  key: z.string(),
  label: z.string(),
  score: score1to5,
  subscores: z.record(z.string(), score1to5),
  subscores_detail: z.string().min(1),
  feedback: z.string().min(1),
  evidence: z.string().min(1),
  // .nullable() alongside .optional(): "optional" in the prompt's output
  // contract has two equally reasonable, observed readings — omit the key
  // entirely (Opus did this), or include it as explicit `null` (Sonnet and
  // Haiku both did this, independently, in a real 3-model comparison run).
  // Accept both rather than rejecting a reasonable interpretation as a
  // contract violation.
  highlight: z.string().nullable().optional(),
  highlight_type: z.enum(["strength", "improvement"]).nullable().optional(),
  outlierFlag: z.string().nullable().optional(),
});

export const EvaluationOutputSchema = z.object({
  overall_score: score1to5,
  overall_summary: z.string().min(1),
  call_type_detected: z.string().min(1),
  categories: z.array(CategoryEvaluationSchema).min(1),
  top_strengths: z.array(z.string()).min(1),
  top_improvements: z.array(z.string()).min(1),
  next_call_priorities: z.array(z.string()).min(1),
  metadata: z
    .object({
      evaluatedAt: z.string(),
      evaluatorModel: z.string(),
      frameworkVersion: z.string(),
    })
    .optional(),
});

export type ParsedEvaluationOutput = z.infer<typeof EvaluationOutputSchema>;

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Structural checks: every expected category/subscore present, no unknown
 * extras. Checked against the passed-in framework (from `getFramework()`),
 * not a hardcoded import. This reflects whether the model followed the output
 * contract, as opposed to whether it did arithmetic correctly
 * (see `checkArithmetic`).
 */
export function checkCoverage(
  output: ParsedEvaluationOutput,
  framework: Demo2WinFramework
): string[] {
  const problems: string[] = [];
  const expectedKeys = new Set(framework.categories.map((c) => c.key));
  const seenKeys = new Set(output.categories.map((c) => c.key));

  for (const key of expectedKeys) {
    if (!seenKeys.has(key)) problems.push(`Missing category in output: "${key}"`);
  }
  for (const key of seenKeys) {
    if (!expectedKeys.has(key))
      problems.push(
        `Unknown category key in output: "${key}" (not in framework v${framework.version})`
      );
  }

  for (const cat of output.categories) {
    const frameworkCat = framework.categories.find((c) => c.key === cat.key);
    if (!frameworkCat) continue;

    const expectedSubKeys = new Set(frameworkCat.subscores.map((s) => s.key));
    const seenSubKeys = new Set(Object.keys(cat.subscores));
    for (const sk of expectedSubKeys) {
      if (!seenSubKeys.has(sk))
        problems.push(`[${cat.key}] Missing subscore: "${sk}"`);
    }
    for (const sk of seenSubKeys) {
      if (!expectedSubKeys.has(sk))
        problems.push(`[${cat.key}] Unknown subscore key: "${sk}"`);
    }
  }

  return problems;
}

/**
 * Arithmetic checks: does the model's self-reported category/overall score
 * actually equal the average of its own subscores/category scores? LLMs are
 * unreliable at this even when the underlying judgment (subscores) is sound —
 * see `run-eval.ts`, which recomputes roll-ups itself rather than trusting
 * these self-reported numbers, and only uses this check to report the
 * self-reporting failure rate as a separate finding.
 */
export function checkArithmetic(output: ParsedEvaluationOutput): string[] {
  const problems: string[] = [];

  for (const cat of output.categories) {
    const subscoreValues = Object.values(cat.subscores);
    if (subscoreValues.length > 0) {
      const computedAvg = round1(
        subscoreValues.reduce((sum, v) => sum + v, 0) / subscoreValues.length
      );
      if (Math.abs(computedAvg - cat.score) > 0.15) {
        problems.push(
          `[${cat.key}] Category score ${cat.score} doesn't match average of its subscores (computed ${computedAvg}) — check arithmetic`
        );
      }
    }
  }

  const categoryScores = output.categories.map((c) => c.score);
  if (categoryScores.length > 0) {
    const computedOverall = round1(
      categoryScores.reduce((sum, v) => sum + v, 0) / categoryScores.length
    );
    if (Math.abs(computedOverall - output.overall_score) > 0.15) {
      problems.push(
        `Overall score ${output.overall_score} doesn't match average of category scores (computed ${computedOverall}) — check arithmetic`
      );
    }
  }

  return problems;
}

/** Structured result of validating one candidate evaluation output. */
export interface ValidationResult {
  /** True when JSON parsed, matched the Zod schema, and coverage was complete. */
  ok: boolean;
  /** True when the value matched the Zod contract shape. */
  schemaValid: boolean;
  /** Zod issues (path: message), when the shape did not match. */
  schemaErrors: string[];
  /** Missing/unknown category or subscore keys vs. the framework. */
  coverageProblems: string[];
  /** Self-reported roll-up math that doesn't match the model's own subscores. */
  arithmeticProblems: string[];
  /** The parsed, schema-valid output (present only when `schemaValid`). */
  data?: ParsedEvaluationOutput;
}

/**
 * Validate an already-parsed candidate output. Does NOT parse JSON (callers do
 * that; run-eval handles fence-stripping) and NEVER exits — returns a
 * structured result so callers can decide what to gate on. Note: `ok` gates on
 * coverage (contract adherence) but NOT arithmetic, since roll-ups are
 * recomputed downstream and the model's self-reported math need not be right.
 */
export function validate(
  candidate: unknown,
  framework: Demo2WinFramework
): ValidationResult {
  const parsed = EvaluationOutputSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      schemaValid: false,
      schemaErrors: parsed.error.issues.map(
        (i) => `${i.path.join(".") || "(root)"}: ${i.message}`
      ),
      coverageProblems: [],
      arithmeticProblems: [],
    };
  }

  const coverageProblems = checkCoverage(parsed.data, framework);
  const arithmeticProblems = checkArithmetic(parsed.data);

  return {
    ok: coverageProblems.length === 0,
    schemaValid: true,
    schemaErrors: [],
    coverageProblems,
    arithmeticProblems,
    data: parsed.data,
  };
}
