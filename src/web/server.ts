/**
 * Demo2Win Eval Harness — web server (paste-in UI)
 *
 * A tiny Express server that lets you PASTE a Gong transcript into a browser
 * page instead of saving a file and pointing the CLI at it. It reuses the
 * EXACT same pipeline as `src/cli.ts` — getFramework → buildEvaluationInput →
 * classification gate → buildPrompt (inside runEval) → runEval → render — so a
 * web run and a CLI run produce identical artifacts.
 *
 * Endpoints:
 *   GET  /                → the single-page paste UI (served from src/web/public).
 *   POST /api/evaluate    → run the pipeline on a pasted transcript; returns the
 *                           structured result + rendered markdown, and writes the
 *                           markdown + JSON artifacts to ./eval-reports/<slug>-<ts>/.
 *
 * Policy notes (identical to the CLI):
 *   - The classification gate is MANDATORY. If the redaction step flags the
 *     transcript for human review and the request did not set
 *     `forceClassificationAck`, the server responds HTTP 200 with
 *     `{ gateBlocked: true, classification }` and does NOT build a prompt or call
 *     a model. The UI shows an acknowledge prompt and re-submits with the ack.
 *   - An API key is NEVER accepted over HTTP. The real model caller reads
 *     ANTHROPIC_API_KEY from the SERVER'S environment only. When `mock` is truthy
 *     (or no key is set) the offline mock caller is used, exactly like the CLI.
 */

import express from "express";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getFramework, type FrameworkSource } from "../framework/index.js";
import type { Demo2WinFramework, TranscriptMetadata } from "../framework/types.js";
import { StringTranscriptSource } from "../ingest/transcript-source.js";
import { buildEvaluationInput } from "../ingest/build-input.js";
import type { ExtractSignalsOptions, Window } from "../pipeline/extract-signals.js";
import { runEval, type ModelCaller } from "../pipeline/run-eval.js";
import { round1 } from "../pipeline/validate.js";
import {
  renderMarkdownReport,
  buildJsonArtifact,
  type ReportContext,
} from "../pipeline/report.js";

// ============================================================================
// Mock caller — mirrors src/cli.ts::makeMockCaller so a web mock run behaves
// identically to a CLI mock run (fabricated, fully-covered output, no network).
// ============================================================================

function makeMockCaller(framework: Demo2WinFramework): ModelCaller {
  let run = 0;
  const rand = (seed: number): number => {
    const x = Math.sin(seed * 12.9898) * 43758.5453;
    return x - Math.floor(x);
  };

  return async () => {
    run += 1;
    const categories = framework.categories.map((cat, ci) => {
      const subscores: Record<string, number> = {};
      cat.subscores.forEach((sub, si) => {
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
// Small helpers (shared behavior with the CLI)
// ============================================================================

const DEFAULT_MODEL = "claude-sonnet-4-5-20250929";
const DEFAULT_RUNS = 5;
const DEFAULT_TEMPERATURE = 1.0;

const VALID_DEAL_STAGES: TranscriptMetadata["dealStage"][] = [
  "Discovery",
  "Tech Overview with Demo",
  "Technical Followup without Demo",
];

function buildWindow(start?: unknown, end?: unknown): Window | undefined {
  const s = start !== undefined && start !== null && start !== "" ? Number(start) : undefined;
  const e = end !== undefined && end !== null && end !== "" ? Number(end) : undefined;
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
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "partner"
  );
}

// Resolve the source `public/` dir at runtime. tsc does NOT copy .html files
// into dist/, so we serve the page straight from the source tree. From the
// compiled dist/web/server.js this is <projectRoot>/src/web/public.
const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(HERE, "../../src/web/public");

// ============================================================================
// Server
// ============================================================================

const app = express();
app.use(express.json({ limit: "5mb" }));
app.use(express.static(PUBLIC_DIR));

app.get("/", (_req: any, res: any) => {
  res.sendFile(join(PUBLIC_DIR, "index.html"));
});

interface EvaluateBody {
  transcript?: string;
  partner?: string;
  dealStage?: string;
  duration?: number | string;
  gongLink?: string;
  notes?: string;
  runs?: number | string;
  model?: string;
  temperature?: number | string;
  mock?: boolean;
  forceClassificationAck?: boolean;
  windows?: {
    limbicStart?: number | string;
    limbicEnd?: number | string;
    demoStart?: number | string;
    demoEnd?: number | string;
    closeStart?: number | string;
    closeEnd?: number | string;
  };
}

app.post("/api/evaluate", async (req: any, res: any) => {
  const body: EvaluateBody = req.body ?? {};
  try {
    // --- Validate the one required field ---
    const transcript = typeof body.transcript === "string" ? body.transcript : "";
    if (!transcript.trim()) {
      return res.status(400).json({
        error: "transcript is required",
        detail: "Paste a Gong transcript into the transcript field before submitting.",
      });
    }

    // --- Deal stage (optional; default applied downstream) ---
    let dealStage: TranscriptMetadata["dealStage"] | undefined;
    if (body.dealStage) {
      if (!VALID_DEAL_STAGES.includes(body.dealStage as TranscriptMetadata["dealStage"])) {
        return res.status(400).json({
          error: "invalid dealStage",
          detail: `dealStage must be one of: ${VALID_DEAL_STAGES.map((s) => `"${s}"`).join(", ")}.`,
        });
      }
      dealStage = body.dealStage as TranscriptMetadata["dealStage"];
    }

    // --- 1. Framework ---
    const { framework, source } = await getFramework();
    const frameworkSource: FrameworkSource = source;

    // --- 2. Build evaluation input (ingest paste → signals → redact) ---
    const metadata: Partial<TranscriptMetadata> = {};
    if (body.partner) metadata.partnerName = String(body.partner);
    if (dealStage) metadata.dealStage = dealStage;
    if (body.duration !== undefined && body.duration !== null && body.duration !== "") {
      const d = Number(body.duration);
      if (!Number.isNaN(d)) metadata.callDuration = d;
    }
    if (body.gongLink) metadata.gongLink = String(body.gongLink);
    if (body.notes) metadata.contextNotes = String(body.notes);

    const signalOptions: ExtractSignalsOptions = {};
    const w = body.windows ?? {};
    const limbic = buildWindow(w.limbicStart, w.limbicEnd);
    const demo = buildWindow(w.demoStart, w.demoEnd);
    const close = buildWindow(w.closeStart, w.closeEnd);
    if (limbic) signalOptions.limbicWindow = limbic;
    if (demo) signalOptions.demoWindow = demo;
    if (close) signalOptions.closeWindow = close;

    const source_ = new StringTranscriptSource(transcript, metadata);
    const { input, redactionReport, suggestedClassification } = await buildEvaluationInput({
      source: source_,
      metadata,
      signalOptions: Object.keys(signalOptions).length ? signalOptions : undefined,
    });

    // --- 3. CLASSIFICATION GATE (mandatory policy) ---
    if (suggestedClassification.requiresHumanReview && !body.forceClassificationAck) {
      return res.status(200).json({
        gateBlocked: true,
        classification: suggestedClassification,
        redactionReport,
        frameworkVersion: framework.version,
        frameworkSource,
        message:
          "This transcript was classified as requiring human review before it can be sent to a model. " +
          "Review the suggested classification and reasons, and if the redaction is adequate, acknowledge to proceed.",
      });
    }

    // --- 4/5. Run N evals (buildPrompt runs inside runEval) ---
    const runs =
      body.runs !== undefined && body.runs !== null && body.runs !== ""
        ? Math.max(1, Number(body.runs) || DEFAULT_RUNS)
        : DEFAULT_RUNS;
    const model = body.model ? String(body.model) : DEFAULT_MODEL;
    const temperature =
      body.temperature !== undefined && body.temperature !== null && body.temperature !== ""
        ? Number(body.temperature)
        : DEFAULT_TEMPERATURE;

    // Mock when explicitly requested OR when no server-side API key exists.
    const useMock = Boolean(body.mock) || !process.env.ANTHROPIC_API_KEY;
    const caller = useMock ? makeMockCaller(framework) : undefined;

    const result = await runEval(input, {
      framework,
      model,
      temperature,
      runs,
      caller,
    });

    // --- 6. Render reports ---
    const evaluatedAt = new Date().toISOString();
    const classificationAcknowledged = Boolean(
      suggestedClassification.requiresHumanReview && body.forceClassificationAck
    );
    const ctx: ReportContext = {
      result,
      input,
      frameworkVersion: framework.version,
      frameworkSource,
      classification: suggestedClassification,
      evaluatedAt,
      classificationAcknowledged,
    };

    const markdown = renderMarkdownReport(ctx);
    const artifact = buildJsonArtifact(ctx);

    // --- 7. Write artifacts (same layout as the CLI) ---
    const artifactDir = resolve(
      join("eval-reports", `${slug(input.metadata.partnerName)}-${timestampDir()}`)
    );
    await mkdir(artifactDir, { recursive: true });
    const mdPath = join(artifactDir, "coaching-report.md");
    const jsonPath = join(artifactDir, "evaluation.json");
    await writeFile(mdPath, markdown, "utf-8");
    await writeFile(jsonPath, JSON.stringify(artifact, null, 2), "utf-8");

    // --- 8. Respond ---
    return res.status(200).json({
      gateBlocked: false,
      classification: suggestedClassification,
      classificationAcknowledged,
      redactionReport,
      frameworkVersion: framework.version,
      frameworkSource,
      mock: useMock,
      model,
      runs,
      temperature,
      consolidated: result.consolidated,
      consistency: result.consistency,
      config: result.config,
      cleanRuns: result.runs.filter((r) => r.ok).length,
      markdown,
      artifactDir,
      artifactPaths: { markdown: mdPath, json: jsonPath },
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("[api/evaluate] error:", err instanceof Error ? err.stack : err);
    return res.status(500).json({ error: "evaluation failed", detail });
  }
});

// Never let an unexpected error crash the process on a bad request.
process.on("unhandledRejection", (reason) => {
  console.error("[server] unhandledRejection:", reason);
});

const PORT = Number(process.env.PORT) || 4317;
app.listen(PORT, () => {
  const hasKey = Boolean(process.env.ANTHROPIC_API_KEY);
  console.log(`Demo2Win Eval Harness — web UI listening at http://localhost:${PORT}`);
  console.log(`  Serving UI from: ${PUBLIC_DIR}`);
  console.log(
    `  Model caller: ${hasKey ? "real Anthropic (ANTHROPIC_API_KEY present) — use the mock toggle to force offline" : "MOCK (no ANTHROPIC_API_KEY set) — set the key for real runs"}`
  );
});
