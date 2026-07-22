/**
 * Demo2Win Eval Harness — pipeline/extract-signals.ts
 *
 * Deterministic extraction of the objective, factual half of several Demo2Win
 * subscores from the RAW (pre-redaction) transcript — before any LLM sees
 * anything. Ported from the framework repo's `objective-extraction/`
 * (extractors.ts), re-implemented cleanly here (no cross-repo import) and
 * wired to this project's `ObjectiveSignals` contract.
 *
 * HARD CONSTRAINT (carried over verbatim from the source package): every value
 * this module emits is a number, boolean, or enum string — NEVER a quote, a
 * name, or any raw transcript text. That is what makes the output safe to log
 * or pass into a prompt without re-triggering the redaction requirement. The
 * raw `Turn.text` these functions read never leaves the module.
 *
 * Presenter role is "clever" and buyer role is "other", matching the source
 * package's CLI. Runs on the RAW transcript by design (Gong's native
 * per-line speaker attribution is more reliable than post-redaction
 * placeholder consistency for role assignment).
 */

import { parseGongTranscript, type ParsedTranscript, type Turn, type Role } from "../ingest/gong-parser.js";
import type { ObjectiveSignals } from "../framework/types.js";

const PRESENTER_ROLE: Role = "clever";
const BUYER_ROLE: Role = "other";

/** Inclusive time window in seconds from call start. Omit a bound for open-ended. */
export interface Window {
  startSeconds?: number;
  endSeconds?: number;
}

/** Optional segmentation windows an evaluator (or future step) may supply. */
export interface ExtractSignalsOptions {
  /** Limbic-opening window — REQUIRED to compute `brevity` (omitted otherwise). */
  limbicWindow?: Window;
  /** Demo window for `clarifyingQuestions` — defaults to whole call. */
  demoWindow?: Window;
  /** Close window for `ownership` + `timelineConfirmation` — defaults to whole call. */
  closeWindow?: Window;
}

function inWindow(turn: Turn, window?: Window): boolean {
  if (!window) return true;
  if (turn.timestampSeconds === null) return true; // can't exclude what we can't place in time
  if (window.startSeconds !== undefined && turn.timestampSeconds < window.startSeconds) return false;
  if (window.endSeconds !== undefined && turn.timestampSeconds > window.endSeconds) return false;
  return true;
}

// ---------------------------------------------------------------------------
// brevity (Limbic Opening)
// ---------------------------------------------------------------------------

type BrevityBand = 1 | 2 | 3 | 4 | 5;

function classifyBrevity(startSeconds: number, endSeconds: number): { durationSeconds: number; rubricBand: BrevityBand } {
  const durationSeconds = endSeconds - startSeconds;
  const d = durationSeconds;

  let rubricBand: BrevityBand;
  if (d >= 45 && d <= 75) rubricBand = 5;
  else if (d >= 40 && d <= 85) rubricBand = 4;
  else if (d >= 30 && d <= 100) rubricBand = 3;
  else if ((d > 100 && d <= 120) || (d >= 10 && d < 20)) rubricBand = 2;
  else rubricBand = 1;

  return { durationSeconds, rubricBand };
}

// ---------------------------------------------------------------------------
// clarifying_questions (Discovery on the Fly)
// ---------------------------------------------------------------------------

function countClarifyingQuestions(
  turns: Turn[],
  window?: Window
): { count: number; presenterTurnsConsidered: number } {
  const presenterTurns = turns.filter((t) => t.role === PRESENTER_ROLE && inWindow(t, window));
  const count = presenterTurns.filter((t) => t.text.includes("?")).length;
  return { count, presenterTurnsConsidered: presenterTurns.length };
}

// ---------------------------------------------------------------------------
// ownership (Defined Next Step)
// ---------------------------------------------------------------------------

const ACTIVE_OWNERSHIP_PATTERNS: RegExp[] = [
  /\bI(?:'ll| will)\b/i,
  /\bI'm going to\b/i,
  /\bI am going to\b/i,
];
const NAMED_COLLEAGUE_OWNERSHIP_PATTERN = /\bI(?:'ll| will) have [A-Z][a-zA-Z'-]*\b/;
const PASSIVE_OWNERSHIP_PATTERNS: RegExp[] = [
  /\blet (?:us|me) know\b/i,
  /\bfeel free to\b/i,
  /\breach out (?:to us|if)\b/i,
  /\byou can (?:always )?(?:call|email|contact)\b/i,
];

type OwnershipVerdict = "active" | "mixed" | "passive" | "none_detected";

function detectOwnership(
  turns: Turn[],
  window?: Window
): { activeVoiceHits: number; passiveVoiceHits: number; namedColleagueOwnershipDetected: boolean; verdict: OwnershipVerdict } {
  const presenterTurns = turns.filter((t) => t.role === PRESENTER_ROLE && inWindow(t, window));

  let activeVoiceHits = 0;
  let passiveVoiceHits = 0;
  let namedColleagueOwnershipDetected = false;

  for (const turn of presenterTurns) {
    if (ACTIVE_OWNERSHIP_PATTERNS.some((r) => r.test(turn.text))) activeVoiceHits += 1;
    if (PASSIVE_OWNERSHIP_PATTERNS.some((r) => r.test(turn.text))) passiveVoiceHits += 1;
    if (NAMED_COLLEAGUE_OWNERSHIP_PATTERN.test(turn.text)) namedColleagueOwnershipDetected = true;
  }

  let verdict: OwnershipVerdict;
  if (activeVoiceHits > 0 && passiveVoiceHits === 0) verdict = "active";
  else if (activeVoiceHits > 0 && passiveVoiceHits > 0) verdict = "mixed";
  else if (passiveVoiceHits > 0) verdict = "passive";
  else verdict = "none_detected";

  return { activeVoiceHits, passiveVoiceHits, namedColleagueOwnershipDetected, verdict };
}

// ---------------------------------------------------------------------------
// timeline_confirmation (Defined Next Step)
// ---------------------------------------------------------------------------

const DATE_TIME_PATTERNS: RegExp[] = [
  /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i,
  /\b\d{1,2}(?::\d{2})?\s*(am|pm)\b/i,
  /\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}\b/i,
  /\bend of (?:day|week)\b/i,
  /\btomorrow\b/i,
];
const CONFIRMATION_PATTERNS: RegExp[] = [
  /\b(yes|yeah|yep|yup)\b/i,
  /\bsounds good\b/i,
  /\bworks (?:for me|great|fine)\b/i,
  /\bthat works\b/i,
  /\bperfect\b/i,
  /\bsee you (?:then|there)\b/i,
];

function detectTimelineConfirmation(
  turns: Turn[],
  window?: Window
): { dateTimeProposed: boolean; buyerConfirmedImmediately: boolean } {
  let dateTimeProposed = false;
  let buyerConfirmedImmediately = false;

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (turn.role !== PRESENTER_ROLE || !inWindow(turn, window)) continue;
    if (!DATE_TIME_PATTERNS.some((r) => r.test(turn.text))) continue;

    dateTimeProposed = true;

    const next = turns[i + 1];
    if (next && next.role === BUYER_ROLE && CONFIRMATION_PATTERNS.some((r) => r.test(next.text))) {
      buyerConfirmedImmediately = true;
      break;
    }
  }

  return { dateTimeProposed, buyerConfirmedImmediately };
}

// ---------------------------------------------------------------------------
// talk_time (Client Engagement → talk_time_balance)
// ---------------------------------------------------------------------------

/**
 * Estimates presenter vs. other talk time from consecutive turn timestamps.
 * Each timed turn's duration is approximated as the gap to the NEXT timed turn
 * and attributed to the earlier turn's role. The final turn has no successor,
 * so it contributes no duration (safe under-count of the last utterance).
 * Returns undefined if fewer than two timed turns exist, or if the resulting
 * presenter+other total is zero — no meaningful ratio can be computed.
 * "unknown"-role turns are excluded from the total so the ratio reflects only
 * clearly-attributed talk time.
 */
function computeTalkTime(
  turns: Turn[]
): { presenterSeconds: number; otherSeconds: number; presenterRatio: number } | undefined {
  const timed = turns.filter((t) => t.timestampSeconds !== null);
  if (timed.length < 2) return undefined;

  let presenterSeconds = 0;
  let otherSeconds = 0;

  for (let i = 0; i < timed.length - 1; i++) {
    const cur = timed[i];
    const next = timed[i + 1];
    const gap = (next.timestampSeconds as number) - (cur.timestampSeconds as number);
    if (gap <= 0) continue; // guard against out-of-order/duplicate timestamps
    if (cur.role === PRESENTER_ROLE) presenterSeconds += gap;
    else if (cur.role === BUYER_ROLE) otherSeconds += gap;
    // "unknown"-role gaps are intentionally dropped from the attributed total.
  }

  const total = presenterSeconds + otherSeconds;
  if (total <= 0) return undefined;

  return {
    presenterSeconds,
    otherSeconds,
    presenterRatio: presenterSeconds / total,
  };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Extract objective signals from a RAW transcript (string) or an
 * already-parsed transcript. Returns only numbers/booleans/enums.
 *
 * `brevity` is populated ONLY when `options.limbicWindow` gives both bounds —
 * locating the limbic opening is a semantic judgment this module deliberately
 * does not attempt (see the source package's README). All other signals run
 * over the whole call by default, or over their supplied window.
 */
export function extractSignals(
  input: string | ParsedTranscript,
  options: ExtractSignalsOptions = {}
): ObjectiveSignals {
  const parsed = typeof input === "string" ? parseGongTranscript(input) : input;
  const { turns } = parsed;

  const signals: ObjectiveSignals = {};

  if (
    options.limbicWindow?.startSeconds !== undefined &&
    options.limbicWindow?.endSeconds !== undefined
  ) {
    signals.brevity = classifyBrevity(options.limbicWindow.startSeconds, options.limbicWindow.endSeconds);
  }

  signals.clarifyingQuestions = countClarifyingQuestions(turns, options.demoWindow);
  signals.ownership = detectOwnership(turns, options.closeWindow);
  signals.timelineConfirmation = detectTimelineConfirmation(turns, options.closeWindow);

  const talkTime = computeTalkTime(turns);
  if (talkTime) signals.talkTime = talkTime;

  return signals;
}
