/**
 * Demo2Win Eval Harness — shared contract types
 *
 * This file is the STABLE INTERFACE that every later phase builds against.
 * It has NO dependency on the framework repo (no `../schema` import). The
 * framework-structure types mirror the JSON returned by the demo2win-framework
 * MCP server (and the cached snapshot in `snapshots/`); the input/output
 * contract types mirror the framework's `EvaluationInput` / `EvaluationOutput`
 * and the Zod shape validated in the framework's `validate-output.ts`.
 *
 * Kept intentionally as plain TypeScript types (no runtime deps) so any phase
 * can import them cheaply.
 */

// ============================================================================
// FRAMEWORK STRUCTURE  (mirrors the MCP `get_framework` + `get_category` shape)
// ============================================================================

/** Rubric guidance keyed by the 1-5 score level. Keys arrive as strings over
 * MCP/JSON ("1".."5"), so this is a string-indexed record rather than a
 * numeric-key mapped type. */
export type RubricLevels = Record<string, string>;

/**
 * A single subscore dimension within a category.
 * Example: "Specificity" is a subscore within "Limbic Opening".
 */
export type FrameworkSubscore = {
  /** Unique identifier within the category: `specificity`, `emotional_trigger`, ... */
  key: string;
  /** Display name: "Specificity", "Emotional Trigger", ... */
  label: string;
  /** One-sentence description of what this dimension evaluates. */
  description: string;
  /** What it IS and what it IS NOT — calibration guidance for the evaluator. */
  definition: {
    is: string;
    isNot: string;
  };
  /** Detailed rubric guidance for each 1-5 score level. */
  rubric: RubricLevels;
  /** Specific hints for what to look for in the transcript as evidence. */
  evidenceHints: string[];
};

/**
 * A Demo2Win category (e.g. Limbic Opening, Tell-Show-Tell) — one framework
 * pillar, with its subscores, rubric, and evaluation guidance.
 */
export type FrameworkCategory = {
  /** Unique identifier: `limbic_opening`, `tell_show_tell`, `value_close`, ... */
  key: string;
  /** Display name: "Limbic Opening", "Tell-Show-Tell", ... */
  label: string;
  /** One-sentence description of what this category evaluates. */
  description: string;
  /** The subscores that make up this category (1-6 items). */
  subscores: FrameworkSubscore[];
  /** Category-level overall rubric guidance for each 1-5 score level. */
  overallRubric: RubricLevels;
  /** Questions the evaluator should ask when collecting evidence for this category. */
  evidenceQuestions: string[];
  /** Optional outlier-detection rule: flag a subscore that drags down the overall. */
  outlierDetection?: {
    enabled: boolean;
    /** Points below the overall score at which to flag a subscore. */
    threshold: number;
    message: string;
  };
};

/** Scoring metadata block that travels with the framework definition. */
export type FrameworkMetadata = {
  totalCategories: number;
  scoringScale: "1-5";
  overallScoreCalcuation: string;
  subscoresCalculation: string;
};

/**
 * The complete Demo2Win framework definition, assembled from the MCP
 * (`get_framework` overview + `get_category` per key) or read from a snapshot.
 */
export type Demo2WinFramework = {
  /** Semver, e.g. "1.3.0". */
  version: string;
  /** ISO date the framework was last updated, e.g. "2026-07-13". */
  lastUpdated: string;
  metadata: FrameworkMetadata;
  categories: FrameworkCategory[];
};

// ============================================================================
// EVALUATION INPUT CONTRACT
// ============================================================================

/** Metadata about the call and deal context that accompanies a transcript. */
export type TranscriptMetadata = {
  /** Deal stage the call belongs to. */
  dealStage:
    | "Discovery"
    | "Tech Overview with Demo"
    | "Technical Followup without Demo";
  /** Partner/app name being evaluated (e.g. "CareerSafe", "Newsela"). */
  partnerName: string;
  /** Total call duration in minutes. */
  callDuration: number;
  /** Optional Gong call link the transcript came from. */
  gongLink?: string;
  /** Optional free-text context notes from the SE. */
  contextNotes?: string;
};

/**
 * Deterministic "what happened" signals produced by Phase 2's
 * objective-extraction step, computed on the RAW (pre-redaction) transcript by
 * design. Every field is optional: an extractor that cannot run (e.g. no time
 * window was provided) simply omits its field rather than blocking the eval.
 * Phase 2 fills this; Phase 3's prompt reads it to anchor the four "what
 * happened" subscores (brevity, clarifying questions, ownership voice,
 * timeline confirmation). Field shapes mirror the framework repo's
 * objective-extraction extractor result types.
 */
export type ObjectiveSignals = {
  /**
   * Limbic Opening → `brevity`. How long the limbic opening ran and which 1-5
   * rubric band that duration falls into. Only present when the opening's
   * start/end timestamps are known.
   */
  brevity?: {
    /** Length of the limbic opening in seconds. */
    durationSeconds: number;
    /** The 1-5 rubric band the duration classifies to. */
    rubricBand: 1 | 2 | 3 | 4 | 5;
  };

  /**
   * Discovery on the Fly → `clarifying_questions`. Raw count of question-marked
   * presenter turns (does NOT judge which are genuine clarifiers — that stays
   * with the LLM).
   */
  clarifyingQuestions?: {
    /** Number of presenter turns containing a question mark in the window. */
    count: number;
    /** How many presenter turns were considered (context for the count). */
    presenterTurnsConsidered: number;
  };

  /**
   * Defined Next Step → ownership voice. Active vs. passive ownership language
   * in the presenter's closing turns. `namedColleagueOwnershipDetected` is a
   * boolean flag only — the triggering name never leaves the extractor.
   */
  ownership?: {
    activeVoiceHits: number;
    passiveVoiceHits: number;
    /** Matched an "I'll have <Named Person>..." commitment pattern. */
    namedColleagueOwnershipDetected: boolean;
    verdict: "active" | "mixed" | "passive" | "none_detected";
  };

  /**
   * Defined Next Step → `timeline_confirmation`. Whether a specific date/time
   * was proposed and whether the buyer's very next turn read as an immediate
   * affirmative (adjacency heuristic, not semantic understanding).
   */
  timelineConfirmation?: {
    dateTimeProposed: boolean;
    buyerConfirmedImmediately: boolean;
  };

  /**
   * Optional talk-time split (presenter vs. others). Not part of the original
   * extractor set — reserved so Phase 2 can add it without a contract change.
   */
  talkTime?: {
    presenterSeconds: number;
    otherSeconds: number;
    /** Presenter share of total talk time, 0-1. */
    presenterRatio: number;
  };

  /**
   * Escape hatch for additional deterministic signals a future extractor may
   * emit, so Phase 2 can extend without editing this contract.
   */
  [extra: string]: unknown;
};

/** The full input to the evaluator: transcript + metadata + optional signals. */
export type EvaluationInput = {
  /** Full transcript of the call (from Gong export or manual paste). */
  transcript: string;
  metadata: TranscriptMetadata;
  /** Optional deterministic signals produced by the extraction step. */
  signals?: ObjectiveSignals;
};

// ============================================================================
// EVALUATION OUTPUT CONTRACT  (mirrors validate-output.ts's Zod shape)
// ============================================================================

/** Evaluation result for a single category. */
export type CategoryEvaluation = {
  /** Category key: `limbic_opening`, `tell_show_tell`, ... */
  key: string;
  /** Display name. */
  label: string;
  /** Overall score for this category (1-5, 1 decimal). */
  score: number;
  /** Map of subscore key → its score (1-5). */
  subscores: Record<string, number>;
  /** Text summary of which subscores were strong/weak and why. */
  subscores_detail: string;
  /** Evidence-based, specific feedback (2-4 sentences). */
  feedback: string;
  /** Supporting quotes/timestamps from the transcript. */
  evidence: string;
  /**
   * Optional exemplifying quote/paraphrase. Both models that emit these have
   * been observed to send explicit `null` as well as omitting the key, so the
   * contract accepts `string | null | undefined`.
   */
  highlight?: string | null;
  /** If a highlight is present: whether it exemplifies a strength or improvement. */
  highlight_type?: "strength" | "improvement" | null;
  /** Optional outlier note when a subscore significantly drags down the overall. */
  outlierFlag?: string | null;
};

/** The complete evaluation output across all framework categories. */
export type EvaluationOutput = {
  /** Overall score: average of all category scores (1-5, 1 decimal). */
  overall_score: number;
  /** 2-3 sentence summary of the call's Demo2Win performance. */
  overall_summary: string;
  /** Inferred call type. */
  call_type_detected: string;
  /** One entry per framework category. */
  categories: CategoryEvaluation[];
  /** Top strengths demonstrated in the call. */
  top_strengths: string[];
  /** Top areas for improvement. */
  top_improvements: string[];
  /** Specific things to focus on next call. */
  next_call_priorities: string[];
  /** Optional metadata about the evaluation run. */
  metadata?: {
    evaluatedAt: string;
    evaluatorModel: string;
    frameworkVersion: string;
  };
};
