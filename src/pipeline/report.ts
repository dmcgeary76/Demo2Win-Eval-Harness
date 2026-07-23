/**
 * Demo2Win Eval Harness — report (Phase 4)
 *
 * Renders a scored `RunEvalResult` (plus the run context: input metadata,
 * framework version/source, and the redaction classification) into the two
 * deliverables the harness produces:
 *
 *   1. A markdown COACHING REPORT — the primary human deliverable. Structured
 *      for an SE / their manager to read top-to-bottom: header context, the
 *      overall score + summary, one section per framework category (category
 *      score, each subscore 1-5, the model's evidence, feedback, and any
 *      outlier flag), the top strengths / improvements / next-call priorities,
 *      and a CONFIDENCE section built from the ConsistencyReport (overall score
 *      spread, the flagged >0.5 dimensions called out as lower-confidence, and
 *      the self-report arithmetic note).
 *
 *   2. A JSON ARTIFACT — the machine record: the consolidated EvaluationOutput
 *      + the full consistency report + run metadata + context.
 *
 * These functions are PURE renderers: they take data and return a string /
 * object. They never touch the filesystem, never call an LLM, and never
 * `process.exit` — the CLI decides what to do with what they return.
 */

import type {
  CategoryEvaluation,
  EvaluationInput,
  EvaluationOutput,
} from "../framework/types.js";
import type { SuggestedClassification } from "./redact.js";
import type {
  ConsistencyReport,
  RunEvalResult,
  SpreadStat,
} from "./run-eval.js";

// ============================================================================
// Shared context
// ============================================================================

/**
 * Everything the renderers need beyond the `RunEvalResult` itself: the input
 * metadata (partner / stage / duration), where the framework came from, and the
 * redaction classification that gated the run.
 */
export interface ReportContext {
  /** The scored result from `runEval` (consolidated + consistency + per-run). */
  result: RunEvalResult;
  /** The evaluation input (for the header: partner, stage, duration, notes). */
  input: EvaluationInput;
  /** Framework version, e.g. "1.3.0". */
  frameworkVersion: string;
  /** Whether the framework came from the live MCP or the cached snapshot. */
  frameworkSource: "mcp" | "snapshot";
  /** The data-classification the redaction gate suggested. */
  classification: SuggestedClassification;
  /** ISO timestamp the evaluation was run (defaults to now if omitted). */
  evaluatedAt?: string;
  /** Whether the classification human-review gate was explicitly acknowledged. */
  classificationAcknowledged?: boolean;
  /**
   * Human-review record from the web UI's manual-redaction step. Present only
   * on web runs (the CLI path leaves this undefined). Carries the reviewer's
   * name, when they acknowledged the redaction was adequate, and how many manual
   * redactions they applied on top of the automated pass. PII-free by
   * construction (a name/initials the reviewer typed about themselves + a count).
   */
  review?: {
    reviewerName: string;
    acknowledgedAt?: string;
    manualRedactionCount: number;
  };
  /**
   * The framework domains (categories) this run actually scored. Defaults to
   * every domain; present a subset only when the reviewer scoped the evaluation
   * in the UI. Used for the header row and audit record.
   */
  domainsEvaluated?: Array<{ key: string; label: string }>;
  /** True when `domainsEvaluated` is a deliberate subset (drives the callout). */
  domainsScopedToSubset?: boolean;
}

// ============================================================================
// Small formatting helpers
// ============================================================================

/** Render a 1-5 score to one decimal (e.g. `4` -> "4.0"). */
function fmtScore(n: number): string {
  return n.toFixed(1);
}

/** A rough 1-5 → words band, used only for the header gloss. */
function scoreBand(n: number): string {
  if (n >= 4.5) return "excellent";
  if (n >= 4.0) return "strong";
  if (n >= 3.0) return "solid, with clear room to grow";
  if (n >= 2.0) return "developing";
  return "needs significant work";
}

/** Render a list as markdown bullets; falls back to a placeholder if empty. */
function bullets(items: string[] | undefined, emptyNote: string): string {
  if (!items || items.length === 0) return `_${emptyNote}_`;
  return items.map((i) => `- ${i}`).join("\n");
}

/** Coalesce a possibly-null/undefined highlight-ish string to trimmed text. */
function text(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const t = value.trim();
  return t.length ? t : null;
}

// ============================================================================
// Markdown coaching report
// ============================================================================

/** Render one category section: score, subscores, evidence, feedback, flags. */
function renderCategorySection(
  cat: CategoryEvaluation,
  flaggedKeys: Set<string>
): string {
  const lines: string[] = [];
  lines.push(`### ${cat.label} — ${fmtScore(cat.score)}/5`);
  lines.push("");

  // Subscore table (each 1-5), marking any dimension flagged as low-confidence.
  const subEntries = Object.entries(cat.subscores);
  if (subEntries.length > 0) {
    lines.push("| Subscore | Score | Confidence |");
    lines.push("| --- | --- | --- |");
    for (const [key, value] of subEntries) {
      const flagged = flaggedKeys.has(`${cat.key}.${key}`);
      const conf = flagged ? "lower — see Confidence section" : "";
      lines.push(`| ${key} | ${fmtScore(value)}/5 | ${conf} |`);
    }
    lines.push("");
  }

  const detail = text(cat.subscores_detail);
  if (detail) {
    lines.push(`**What the subscores say:** ${detail}`);
    lines.push("");
  }

  const evidence = text(cat.evidence);
  if (evidence) {
    lines.push(`**Evidence:** ${evidence}`);
    lines.push("");
  }

  const feedback = text(cat.feedback);
  if (feedback) {
    lines.push(`**Coaching:** ${feedback}`);
    lines.push("");
  }

  const highlight = text(cat.highlight);
  if (highlight) {
    const kind = cat.highlight_type ? ` (${cat.highlight_type})` : "";
    lines.push(`> Highlight${kind}: ${highlight}`);
    lines.push("");
  }

  const outlier = text(cat.outlierFlag);
  if (outlier) {
    lines.push(`⚠️ **Outlier:** ${outlier}`);
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

/** Render the confidence section from the ConsistencyReport. */
function renderConfidenceSection(
  consistency: ConsistencyReport | null,
  cleanRunsNote: string
): string {
  const lines: string[] = [];
  lines.push(`## Confidence`);
  lines.push("");

  if (!consistency) {
    lines.push(
      `Consistency could not be measured: ${cleanRunsNote} A minimum of two clean runs is needed to report a score spread. Treat the scores above as a single-run read, not a stable average.`
    );
    return lines.join("\n");
  }

  const o = consistency.overall;
  lines.push(
    `Across **${consistency.cleanRuns} of ${consistency.runsRequested}** clean runs at temperature ${consistency.temperature} (model \`${consistency.model}\`), the overall score ranged **${fmtScore(o.min)}–${fmtScore(o.max)}** (spread ${fmtScore(o.range)}, mean ${fmtScore(o.mean)}, stddev ${fmtScore(o.stddev)}). All scores above are the mean of the model's own subscores across those runs, with roll-ups recomputed rather than trusting the model's self-reported totals.`
  );
  lines.push("");

  if (consistency.flagged.length > 0) {
    lines.push(
      `### Lower-confidence dimensions (spread > ${consistency.flagThreshold} points)`
    );
    lines.push("");
    lines.push(
      `The following dimensions varied by more than ${consistency.flagThreshold} points across identical runs. A wide spread on the same transcript, model, and temperature points to **rubric ambiguity or thin evidence** for that dimension — read those scores as directional, and lean on the evidence/feedback rather than the exact number:`
    );
    lines.push("");
    for (const s of consistency.flagged) {
      lines.push(
        `- **${s.label}** — range ${fmtScore(s.range)} (values ${s.values
          .map(fmtScore)
          .join(", ")}), mean ${fmtScore(s.mean)}`
      );
    }
    lines.push("");
  } else {
    lines.push(
      `No dimension exceeded the ${consistency.flagThreshold}-point flag threshold — the scoring was consistent on this transcript at this temperature, so the numbers above are stable.`
    );
    lines.push("");
  }

  const sr = consistency.selfReportArithmetic;
  lines.push(
    `_Self-report check: the model's own roll-up arithmetic was off in ${sr.failures} of ${sr.total} run(s) (${Math.round(
      sr.failureRate * 100
    )}%). This does not affect the scores above — all roll-ups were recomputed from the model's subscores — but a high rate is a reminder never to trust an LLM's self-reported totals._`
  );

  return lines.join("\n");
}

/**
 * Render the full markdown coaching report. Returns the markdown string; never
 * writes files. When there are no clean runs (`consolidated` is null), renders
 * a short "evaluation failed" report listing the per-run errors instead.
 */
export function renderMarkdownReport(ctx: ReportContext): string {
  const { result, input, classification } = ctx;
  const meta = input.metadata;
  const evaluatedAt = ctx.evaluatedAt ?? new Date().toISOString();
  const consolidated = result.consolidated;
  const consistency = result.consistency;

  const lines: string[] = [];

  lines.push(`# Demo2Win Coaching Report — ${meta.partnerName}`);
  lines.push("");

  // ---- Header context block ----
  lines.push(`| | |`);
  lines.push(`| --- | --- |`);
  lines.push(`| **Partner** | ${meta.partnerName} |`);
  lines.push(`| **Deal stage** | ${meta.dealStage} |`);
  lines.push(`| **Call duration** | ${meta.callDuration} min |`);
  if (meta.gongLink) lines.push(`| **Gong link** | ${meta.gongLink} |`);
  lines.push(`| **Framework version** | v${ctx.frameworkVersion} (${ctx.frameworkSource}) |`);
  lines.push(`| **Evaluated at** | ${evaluatedAt} |`);
  lines.push(`| **Model** | ${result.config.model} |`);
  lines.push(
    `| **Runs** | ${result.config.runs} requested, ${
      consistency ? consistency.cleanRuns : result.runs.filter((r) => r.ok).length
    } clean |`
  );
  if (ctx.review) {
    lines.push(
      `| **Reviewed & approved by** | ${ctx.review.reviewerName}${
        ctx.review.acknowledgedAt ? ` (${ctx.review.acknowledgedAt})` : ""
      } |`
    );
    lines.push(
      `| **Manual redactions** | ${ctx.review.manualRedactionCount} applied on top of the automated pass |`
    );
  }
  if (ctx.domainsEvaluated && ctx.domainsEvaluated.length > 0) {
    const labels = ctx.domainsEvaluated.map((d) => d.label).join(", ");
    lines.push(
      `| **Domains evaluated** | ${labels}${
        ctx.domainsScopedToSubset
          ? " — _scoped subset; other domains were not scored this run_"
          : " (all)"
      } |`
    );
  }
  lines.push(
    `| **Data classification** | ${classification.suggestedClass}${
      classification.requiresHumanReview
        ? ` — HUMAN REVIEW REQUIRED${
            ctx.classificationAcknowledged ? " (acknowledged)" : ""
          }`
        : ""
    } |`
  );
  lines.push("");

  if (classification.requiresHumanReview) {
    lines.push(
      `> ⚠️ **Data-classification flag:** the redaction gate classified this transcript as \`${classification.suggestedClass}\` and flagged it for human review${
        ctx.classificationAcknowledged
          ? ", which was explicitly acknowledged before this run proceeded"
          : ""
      }. Reasons: ${classification.reasons.join("; ") || "(none given)"}.`
    );
    lines.push("");
  }

  // ---- No clean runs: failure report ----
  if (!consolidated) {
    lines.push(`## Evaluation could not be scored`);
    lines.push("");
    lines.push(
      `No run produced a valid, fully-covered evaluation, so there is no score to report. Per-run outcomes:`
    );
    lines.push("");
    for (const r of result.runs) {
      const why =
        r.parseError ??
        (r.validationErrors && r.validationErrors.join("; ")) ??
        (r.coverageProblems && r.coverageProblems.join("; ")) ??
        "unknown failure";
      lines.push(`- Run ${r.run}: ${why}`);
    }
    lines.push("");
    lines.push(renderConfidenceSection(consistency, `no run scored cleanly.`));
    return lines.join("\n") + "\n";
  }

  // ---- Overall ----
  lines.push(`## Overall — ${fmtScore(consolidated.overall_score)}/5 (${scoreBand(consolidated.overall_score)})`);
  lines.push("");
  lines.push(consolidated.overall_summary);
  lines.push("");
  lines.push(`_Call type detected: ${consolidated.call_type_detected}_`);
  lines.push("");

  // ---- Top-line coaching ----
  lines.push(`## Top strengths`);
  lines.push(bullets(consolidated.top_strengths, "none surfaced"));
  lines.push("");
  lines.push(`## Top improvements`);
  lines.push(bullets(consolidated.top_improvements, "none surfaced"));
  lines.push("");
  lines.push(`## Next-call priorities`);
  lines.push(bullets(consolidated.next_call_priorities, "none surfaced"));
  lines.push("");

  // ---- Per-category detail ----
  const flaggedKeys = new Set(
    (consistency?.flagged ?? []).map((s: SpreadStat) => s.key)
  );
  lines.push(`## Category detail`);
  lines.push("");
  for (const cat of consolidated.categories) {
    lines.push(renderCategorySection(cat, flaggedKeys));
    lines.push("");
  }

  // ---- Confidence ----
  const clean = consistency
    ? consistency.cleanRuns
    : result.runs.filter((r) => r.ok).length;
  lines.push(
    renderConfidenceSection(
      consistency,
      `only ${clean} of ${result.config.runs} run(s) scored cleanly.`
    )
  );
  lines.push("");

  return lines.join("\n");
}

// ============================================================================
// JSON artifact (machine record)
// ============================================================================

/** The machine-readable record written alongside the markdown report. */
export interface JsonArtifact {
  /** Which schema version of this artifact shape (for future migrations). */
  artifactVersion: 1;
  evaluatedAt: string;
  context: {
    partnerName: string;
    dealStage: string;
    callDuration: number;
    gongLink?: string;
    contextNotes?: string;
    frameworkVersion: string;
    frameworkSource: "mcp" | "snapshot";
    classification: SuggestedClassification;
    classificationAcknowledged: boolean;
    /** Human-review record from the web manual-redaction step (web runs only). */
    review?: {
      reviewerName: string;
      acknowledgedAt?: string;
      manualRedactionCount: number;
    };
    /** The framework domains this run scored, and whether that was a subset. */
    domainsEvaluated?: Array<{ key: string; label: string }>;
    domainsScopedToSubset?: boolean;
  };
  runConfig: RunEvalResult["config"];
  /** The consolidated (mean-subscore, recomputed-rollup) evaluation, or null. */
  consolidated: EvaluationOutput | null;
  /** Full consistency report across clean runs, or null (< 2 clean runs). */
  consistency: ConsistencyReport | null;
  /** Per-run summary: outcome + recomputed overall (raw text omitted for size). */
  runs: Array<{
    run: number;
    ok: boolean;
    overall_score?: number;
    selfReportedOverall?: number;
    parseError?: string;
    validationErrors?: string[];
    coverageProblems?: string[];
    arithmeticProblems?: string[];
  }>;
}

/**
 * Build the machine-readable JSON artifact from the same context the markdown
 * renderer uses. Per-run raw model text is intentionally dropped (it can be
 * large and contains the model's verbatim output already captured in the
 * consolidated result); everything needed to audit the numbers is kept.
 */
export function buildJsonArtifact(ctx: ReportContext): JsonArtifact {
  const { result, input, classification } = ctx;
  const meta = input.metadata;
  return {
    artifactVersion: 1,
    evaluatedAt: ctx.evaluatedAt ?? new Date().toISOString(),
    context: {
      partnerName: meta.partnerName,
      dealStage: meta.dealStage,
      callDuration: meta.callDuration,
      ...(meta.gongLink !== undefined ? { gongLink: meta.gongLink } : {}),
      ...(meta.contextNotes !== undefined
        ? { contextNotes: meta.contextNotes }
        : {}),
      frameworkVersion: ctx.frameworkVersion,
      frameworkSource: ctx.frameworkSource,
      classification,
      classificationAcknowledged: ctx.classificationAcknowledged ?? false,
      ...(ctx.review
        ? {
            review: {
              reviewerName: ctx.review.reviewerName,
              ...(ctx.review.acknowledgedAt !== undefined
                ? { acknowledgedAt: ctx.review.acknowledgedAt }
                : {}),
              manualRedactionCount: ctx.review.manualRedactionCount,
            },
          }
        : {}),
      ...(ctx.domainsEvaluated
        ? {
            domainsEvaluated: ctx.domainsEvaluated,
            domainsScopedToSubset: ctx.domainsScopedToSubset ?? false,
          }
        : {}),
    },
    runConfig: result.config,
    consolidated: result.consolidated,
    consistency: result.consistency,
    runs: result.runs.map((r) => ({
      run: r.run,
      ok: r.ok,
      ...(r.output ? { overall_score: r.output.overall_score } : {}),
      ...(r.selfReportedOverall !== undefined
        ? { selfReportedOverall: r.selfReportedOverall }
        : {}),
      ...(r.parseError ? { parseError: r.parseError } : {}),
      ...(r.validationErrors ? { validationErrors: r.validationErrors } : {}),
      ...(r.coverageProblems ? { coverageProblems: r.coverageProblems } : {}),
      ...(r.arithmeticProblems
        ? { arithmeticProblems: r.arithmeticProblems }
        : {}),
    })),
  };
}
