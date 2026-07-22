/**
 * Demo2Win Eval Harness — build-prompt (Phase 3)
 *
 * Assembles a complete evaluation prompt (system instructions + user turn)
 * from a `Demo2WinFramework` object. The framework is NOT imported from a
 * schema file path here — it is passed in by the caller, which sources it from
 * `getFramework()` (live MCP with cached-snapshot fallback). This keeps the
 * prompt in sync with whatever the framework currently defines and lets the
 * harness auto-adapt when categories/subscores are added or removed: the
 * category list, subscores, rubrics, definitions, and evidence hints are all
 * derived from `framework.categories`, never hard-coded.
 *
 * Ported and improved from `demo2win-framework/eval-harness/src/build-prompt.ts`.
 * Improvements over the original:
 *   1. Framework is a required argument (sourced from `getFramework()`),
 *      replacing the `import DemowinFrameworkV1 from "../../schema/..."`.
 *   2. Rubric levels are read with string keys (`rubric["5"]`) to match the
 *      `RubricLevels = Record<string, string>` wire shape.
 *   3. Deterministic objective signals from `EvaluationInput.signals` are
 *      injected into the user turn as authoritative ground-truth measurements
 *      for the "what happened" subscores (brevity duration, clarifying-question
 *      count, ownership voice, timeline confirmation, talk-time share).
 *
 * This module does NOT call an LLM. It only builds text.
 */

import type {
  Demo2WinFramework,
  EvaluationInput,
  FrameworkCategory,
  FrameworkSubscore,
  ObjectiveSignals,
} from "../framework/types.js";

/** Rubric level order for rendering: high → low. */
const RUBRIC_LEVELS = ["5", "4", "3", "2", "1"] as const;

function renderSubscore(s: FrameworkSubscore): string {
  const rubricLines = RUBRIC_LEVELS.map(
    (n) => `    ${n}: ${s.rubric[n] ?? "(no guidance provided)"}`
  ).join("\n");
  const hints = s.evidenceHints.map((h) => `    - ${h}`).join("\n");
  return [
    `  ### ${s.label} (\`${s.key}\`)`,
    `  ${s.description}`,
    ``,
    `  IS: ${s.definition.is}`,
    `  IS NOT: ${s.definition.isNot}`,
    ``,
    `  Rubric (1-5):`,
    rubricLines,
    ``,
    `  Evidence hints:`,
    hints,
  ].join("\n");
}

function renderCategory(c: FrameworkCategory): string {
  const subscores = c.subscores.map(renderSubscore).join("\n\n");
  const overallRubricLines = RUBRIC_LEVELS.map(
    (n) => `  ${n}: ${c.overallRubric[n] ?? "(no guidance provided)"}`
  ).join("\n");
  const evidenceQuestions = c.evidenceQuestions
    .map((q) => `  - ${q}`)
    .join("\n");
  const outlier = c.outlierDetection?.enabled
    ? `\nOutlier detection: flag any subscore more than ${c.outlierDetection.threshold} points below this category's average. ${c.outlierDetection.message}`
    : "";

  return [
    `## ${c.label} (\`${c.key}\`)`,
    c.description,
    ``,
    `### Subscores`,
    subscores,
    ``,
    `### Category-level overall rubric (1-5)`,
    overallRubricLines,
    ``,
    `### Evidence questions to work through before scoring this category`,
    evidenceQuestions,
    outlier,
  ].join("\n");
}

/**
 * Build the example `subscores` object for the output-contract block, using
 * the first category's real subscore keys so the model sees an authentic shape
 * (rather than the original's hard-coded limbic_opening example, which would
 * mislead if the framework changed).
 */
function renderExampleCategory(framework: Demo2WinFramework): string {
  const first = framework.categories[0];
  if (!first) return "";
  const exampleSubscores = first.subscores
    .map((s, i) => `"${s.key}": ${(3.5 + (i % 3) * 0.5).toFixed(1)}`)
    .join(", ");
  return `    {
      "key": "${first.key}",
      "label": "${first.label}",
      "score": 4.0,
      "subscores": { ${exampleSubscores} },
      "subscores_detail": "Which subscores were strong/weak and why, in prose",
      "feedback": "2-4 sentences of specific, evidence-based feedback referencing what was said or done",
      "evidence": "Direct quote or timestamped paraphrase supporting the score",
      "highlight": "optional standout quote or moment",
      "highlight_type": "strength or improvement, only if highlight is present",
      "outlierFlag": "optional — only if a subscore is well below this category's average"
    }`;
}

/**
 * Build the system prompt from the framework. Renders every category, subscore,
 * rubric, definition, and evidence hint, plus the output-contract JSON.
 */
export function buildSystemPrompt(framework: Demo2WinFramework): string {
  const categoriesText = framework.categories
    .map(renderCategory)
    .join("\n\n---\n\n");
  const categoryKeys = framework.categories.map((c) => c.key).join(", ");
  const outlierThreshold =
    framework.categories.find((c) => c.outlierDetection?.enabled)
      ?.outlierDetection?.threshold ?? 2;

  return `You are scoring a K-12 edtech sales demo call transcript against the Demo2Win framework, version ${framework.version} (last updated ${framework.lastUpdated}).

# How scoring works

- Each subscore is scored 1-5 using its rubric below. Use the definitions and evidence hints to calibrate — don't just pattern-match on keywords, use judgment grounded in what the rubric actually describes.
- A category's score is the average of its subscores, rounded to 1 decimal.
- The overall score is the average of all category scores, rounded to 1 decimal.
- Outlier detection: within each category, flag any subscore that scores more than ${outlierThreshold} points below that category's average — this is a specific, named coaching opportunity, not just a low score.
- Every score must be backed by a specific quote, paraphrase, or clearly described moment from the transcript. If the transcript doesn't contain enough signal to score a subscore confidently, say so explicitly in that subscore's feedback rather than guessing.
- Some subscores may be accompanied by deterministic OBJECTIVE MEASUREMENTS supplied in the user turn (e.g. exact opening duration, clarifying-question count, talk-time share). When present, treat those measurements as ground truth for the corresponding subscore and score consistently with them — do not re-estimate what has already been measured.
- Categories to score: ${categoryKeys}.

# Framework detail

${categoriesText}

# Output contract

Return a single JSON object matching this exact shape (matches the \`EvaluationOutput\` contract):

\`\`\`json
{
  "overall_score": 3.8,
  "overall_summary": "2-3 sentence summary of the call's Demo2Win performance",
  "call_type_detected": "e.g. Tech Overview with Demo",
  "categories": [
${renderExampleCategory(framework)}
    // one entry per category listed above
  ],
  "top_strengths": ["3 specific strengths, evidence-based"],
  "top_improvements": ["3 specific areas for improvement, evidence-based"],
  "next_call_priorities": ["3 specific things to focus on next call"],
  "metadata": {
    "evaluatedAt": "ISO timestamp",
    "evaluatorModel": "the model you are",
    "frameworkVersion": "${framework.version}"
  }
}
\`\`\`

"Optional" fields (\`highlight\`, \`highlight_type\`, \`outlierFlag\`) mean: omit the key entirely when it doesn't apply, or set it to null. Do not invent values for them.

Return ONLY the JSON object — no prose before or after it.`;
}

/**
 * Render the injected objective-signals block. Each present signal is mapped to
 * the framework subscore(s) it anchors and stated as an authoritative
 * measurement. Returns "" when no signals are present.
 */
function renderSignals(signals: ObjectiveSignals | undefined): string {
  if (!signals) return "";
  const lines: string[] = [];

  if (signals.brevity) {
    lines.push(
      `- Limbic Opening → brevity: the limbic opening ran ${signals.brevity.durationSeconds}s, which classifies to rubric band ${signals.brevity.rubricBand}/5. Score \`brevity\` consistent with this measured duration.`
    );
  }
  if (signals.clarifyingQuestions) {
    lines.push(
      `- Discovery on the Fly → clarifying_questions: ${signals.clarifyingQuestions.count} presenter turn(s) contained a question (out of ${signals.clarifyingQuestions.presenterTurnsConsidered} considered). This is a raw count; use judgment on which are genuine clarifiers, but do not contradict the count itself.`
    );
  }
  if (signals.ownership) {
    const named = signals.ownership.namedColleagueOwnershipDetected
      ? "yes"
      : "no";
    lines.push(
      `- Defined Next Step → ownership: active-voice ownership hits=${signals.ownership.activeVoiceHits}, passive-voice hits=${signals.ownership.passiveVoiceHits}, named-colleague ownership detected=${named}, overall verdict="${signals.ownership.verdict}". Score \`ownership\` consistent with this measured voice profile.`
    );
  }
  if (signals.timelineConfirmation) {
    lines.push(
      `- Defined Next Step → timeline_confirmation: a specific date/time was ${signals.timelineConfirmation.dateTimeProposed ? "proposed" : "NOT proposed"}, and the buyer's very next turn ${signals.timelineConfirmation.buyerConfirmedImmediately ? "read as an immediate affirmative" : "did NOT read as an immediate affirmative"}. Score \`timeline_confirmation\` consistent with these facts.`
    );
  }
  if (signals.talkTime) {
    const pct = Math.round(signals.talkTime.presenterRatio * 100);
    lines.push(
      `- Client Engagement → talk_time_balance: presenter held ${pct}% of talk time (presenter=${signals.talkTime.presenterSeconds}s vs others=${signals.talkTime.otherSeconds}s). Score \`talk_time_balance\` consistent with this measured share.`
    );
  }

  // Surface any additional deterministic signals a future extractor emits.
  const known = new Set([
    "brevity",
    "clarifyingQuestions",
    "ownership",
    "timelineConfirmation",
    "talkTime",
  ]);
  for (const [k, v] of Object.entries(signals)) {
    if (known.has(k) || v === undefined) continue;
    lines.push(`- Additional measured signal \`${k}\`: ${JSON.stringify(v)}.`);
  }

  if (lines.length === 0) return "";

  return [
    ``,
    `--- OBJECTIVE MEASUREMENTS (deterministic, computed on the raw transcript — treat as GROUND TRUTH) ---`,
    `These were measured programmatically, not estimated. Score the named subscores consistently with them:`,
    ...lines,
    `--- END OBJECTIVE MEASUREMENTS ---`,
  ].join("\n");
}

/** Build the user turn: call/deal metadata, injected signals, and transcript. */
export function buildUserTurn(input: EvaluationInput): string {
  const { transcript, metadata, signals } = input;
  const signalsBlock = renderSignals(signals);
  return [
    `Deal stage: ${metadata.dealStage}`,
    `Partner: ${metadata.partnerName}`,
    `Call duration: ${metadata.callDuration} minutes`,
    metadata.gongLink ? `Gong link: ${metadata.gongLink}` : null,
    metadata.contextNotes ? `Context notes: ${metadata.contextNotes}` : null,
    signalsBlock ? signalsBlock : null,
    ``,
    `--- TRANSCRIPT START ---`,
    transcript,
    `--- TRANSCRIPT END ---`,
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/** Convenience: build both halves of the prompt in one call. */
export function buildPrompt(
  input: EvaluationInput,
  framework: Demo2WinFramework
): { system: string; user: string } {
  return {
    system: buildSystemPrompt(framework),
    user: buildUserTurn(input),
  };
}
