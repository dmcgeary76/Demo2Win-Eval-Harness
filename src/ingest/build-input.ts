/**
 * Demo2Win Eval Harness — ingest/build-input.ts
 *
 * The Phase 2 end-to-end entry point. Ties ingestion + the deterministic
 * pipeline together into a complete `EvaluationInput` that Phase 4's
 * orchestrator can hand straight to the prompt builder.
 *
 * ORDER MATTERS (by design):
 *   1. Ingest raw text from the `TranscriptSource`.
 *   2. Parse the raw Gong transcript once (shared by steps 3 and metadata).
 *   3. Run `extractSignals` on the RAW transcript — signals are computed on
 *      pre-redaction text so role attribution uses Gong's native per-line
 *      speaker headers (more reliable than post-redaction placeholders).
 *   4. Run `redact` on the RAW transcript.
 *   5. Return `EvaluationInput` whose `transcript` field is the REDACTED text
 *      and whose `signals` are the objective signals from step 3.
 *
 * Nothing downstream of this function ever receives the raw transcript: the
 * returned `transcript` is redacted, and `signals` are numbers/booleans/enums
 * only. The raw text lives only in local scope here and is discarded on return.
 */

import type { EvaluationInput, TranscriptMetadata } from "../framework/types.js";
import type { TranscriptSource } from "./transcript-source.js";
import { parseGongTranscript } from "./gong-parser.js";
import { extractSignals, type ExtractSignalsOptions } from "../pipeline/extract-signals.js";
import { redact, type SuggestedClassification, type RedactionFinding } from "../pipeline/redact.js";

export interface BuildEvaluationInputArgs {
  /** Where the raw transcript comes from (file / paste / future Gong MCP). */
  source: TranscriptSource;
  /**
   * Caller-supplied metadata. Merged OVER whatever the source yields, then
   * defaulted. `partnerName` and `dealStage` should be provided by the caller;
   * `callDuration` is auto-filled from the parsed transcript when omitted.
   */
  metadata?: Partial<TranscriptMetadata>;
  /** Optional segmentation windows (e.g. limbic opening) for signal extraction. */
  signalOptions?: ExtractSignalsOptions;
}

export interface BuildEvaluationInputResult {
  /** The complete, redacted, signal-annotated evaluation input. */
  input: EvaluationInput;
  /** The redaction findings report (PII-free: categories/counts/placeholders). */
  redactionReport: RedactionFinding[];
  /** Suggested data classification + whether human review is required. */
  suggestedClassification: SuggestedClassification;
}

const DEFAULT_DEAL_STAGE: TranscriptMetadata["dealStage"] = "Tech Overview with Demo";

/**
 * Ingest → parse → extract signals (raw) → redact → assemble `EvaluationInput`.
 * The returned `input.transcript` is REDACTED; `input.signals` are objective
 * signals extracted from the RAW transcript.
 */
export async function buildEvaluationInput(
  args: BuildEvaluationInputArgs
): Promise<BuildEvaluationInputResult> {
  const { source, metadata: callerMetadata, signalOptions } = args;

  // 1. Ingest raw.
  const loaded = await source.load();
  const rawText = loaded.rawText;

  // 2. Parse once (for signals + duration fallback).
  const parsed = parseGongTranscript(rawText);

  // 3. Extract signals on the RAW transcript (before redaction, by design).
  const signals = extractSignals(parsed, signalOptions);

  // 4. Redact the RAW transcript.
  const { redactedText, report, suggestedClassification } = redact(rawText);

  // 5. Merge metadata: source-provided < caller-provided; default the rest.
  const merged: Partial<TranscriptMetadata> = {
    ...loaded.metadata,
    ...callerMetadata,
  };

  const callDuration =
    merged.callDuration ??
    (parsed.approxDurationSeconds !== null ? Math.round(parsed.approxDurationSeconds / 60) : 0);

  const resolvedMetadata: TranscriptMetadata = {
    dealStage: merged.dealStage ?? DEFAULT_DEAL_STAGE,
    partnerName: merged.partnerName ?? "Unknown Partner",
    callDuration,
    ...(merged.gongLink !== undefined ? { gongLink: merged.gongLink } : {}),
    ...(merged.contextNotes !== undefined ? { contextNotes: merged.contextNotes } : {}),
  };

  const input: EvaluationInput = {
    transcript: redactedText,
    metadata: resolvedMetadata,
    signals,
  };

  return { input, redactionReport: report, suggestedClassification };
}
