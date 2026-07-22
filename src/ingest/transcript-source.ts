/**
 * Demo2Win Eval Harness — transcript-source.ts
 *
 * Ingestion adapter seam. Every way a transcript can enter the harness —
 * a file on disk, a pasted string, or (future) a Gong/Zoom MCP pull — is
 * modeled as a `TranscriptSource` that yields the raw transcript text plus
 * whatever call metadata that source happens to know. Callers depend ONLY on
 * this interface, so a new source can be dropped in without touching the
 * pipeline.
 *
 * Design of the seam (why this shape):
 *   - `load()` is async on purpose. File and string sources resolve
 *     synchronously today, but a `GongMcpTranscriptSource` will do network /
 *     MCP I/O, so the contract is async from the start — no caller changes
 *     when it lands.
 *   - The yield is `{ rawText, metadata? }`. `rawText` is the RAW,
 *     pre-redaction transcript (redaction and signal extraction happen
 *     downstream in the pipeline, deliberately not here). `metadata` is a
 *     `Partial<TranscriptMetadata>` because a paste knows nothing about the
 *     deal, a file might carry a bit, and a Gong pull could supply most of
 *     it — the caller (`build-input.ts`) merges/defaults the rest.
 *
 * To add Gong later (NOT implemented now), create:
 *
 *   export class GongMcpTranscriptSource implements TranscriptSource {
 *     constructor(private readonly opts: { callId: string; ... }) {}
 *     async load(): Promise<LoadedTranscript> {
 *       // call the Gong/Zoom MCP, return { rawText, metadata: { gongLink, callDuration, ... } }
 *     }
 *   }
 *
 * and wire it wherever a source is constructed. No change to `TranscriptSource`,
 * `buildEvaluationInput`, or the rest of the pipeline is required.
 */

import { readFile } from "node:fs/promises";
import type { TranscriptMetadata } from "../framework/types.js";

/** What every source yields: the raw transcript plus whatever it knows. */
export interface LoadedTranscript {
  /** The RAW, un-redacted transcript text. */
  rawText: string;
  /** Whatever call/deal metadata this source could determine (may be empty). */
  metadata?: Partial<TranscriptMetadata>;
}

/**
 * The single ingestion contract. Implementations: {@link FileTranscriptSource},
 * {@link StringTranscriptSource}, and (future) a `GongMcpTranscriptSource`.
 */
export interface TranscriptSource {
  /** A short, human-readable label for logs/reports (e.g. "file:/path", "paste"). */
  readonly describe: string;
  /** Produce the raw transcript (+ any known metadata). Async by contract. */
  load(): Promise<LoadedTranscript>;
}

/** Reads a transcript from a file path on disk. */
export class FileTranscriptSource implements TranscriptSource {
  constructor(
    private readonly filePath: string,
    private readonly metadata?: Partial<TranscriptMetadata>
  ) {}

  get describe(): string {
    return `file:${this.filePath}`;
  }

  async load(): Promise<LoadedTranscript> {
    const rawText = await readFile(this.filePath, "utf-8");
    return { rawText, metadata: this.metadata };
  }
}

/** Wraps an already-in-memory transcript string (e.g. a manual paste). */
export class StringTranscriptSource implements TranscriptSource {
  constructor(
    private readonly rawText: string,
    private readonly metadata?: Partial<TranscriptMetadata>
  ) {}

  get describe(): string {
    return "paste";
  }

  async load(): Promise<LoadedTranscript> {
    return { rawText: this.rawText, metadata: this.metadata };
  }
}
