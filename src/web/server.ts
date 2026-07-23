/**
 * Demo2Win Eval Harness — web server (paste-in UI)
 *
 * A tiny Express server that lets you PASTE a Gong transcript into a browser
 * page instead of saving a file and pointing the CLI at it. It reuses the
 * EXACT same pipeline as `src/cli.ts` — getFramework → buildEvaluationInput →
 * classification gate → buildPrompt (inside runEval) → runEval → render — so a
 * web run and a CLI run produce identical artifacts.
 *
 * Two-step flow (an improvement over the framework's file:// redaction tool —
 * here the server runs the REAL redact.ts, so the browser never re-implements
 * the automated pass):
 *   1. POST /api/redact   → runs the REAL `redact()` on the RAW pasted text and
 *                           `extractSignals()` on the RAW text, and returns the
 *                           redacted text, the suggested classification, the
 *                           PII-free findings report, and the numeric signals.
 *                           The raw transcript is used only inside this request
 *                           and is never returned or persisted.
 *   2. POST /api/evaluate → accepts the ALREADY-redacted, human-approved text
 *                           (plus the signals from step 1). It does NOT re-run
 *                           redaction. It builds the EvaluationInput directly,
 *                           runs N model calls, renders the report, and writes
 *                           the markdown + JSON artifacts to
 *                           ./eval-reports/<slug>-<ts>/.
 *
 * Endpoints:
 *   GET  /                → the single-page two-step review UI.
 *   POST /api/redact      → automated redaction + signal extraction (no model).
 *   POST /api/evaluate    → score the human-approved redacted transcript.
 *
 * Policy notes:
 *   - The human-review gate is MANDATORY and enforced SERVER-SIDE. /api/evaluate
 *     refuses to build a prompt or call a model unless the request carries a
 *     non-empty `review.reviewerName` AND an acknowledgment (`acknowledgedAt`).
 *     This replaces the old `forceClassificationAck` boolean: a person must have
 *     reviewed the redacted preview and approved it before it goes to a model.
 *   - An API key is NEVER accepted over HTTP. The real model caller reads
 *     ANTHROPIC_API_KEY from the SERVER'S environment only. When `mock` is truthy
 *     (or no key is set) the offline mock caller is used, exactly like the CLI.
 */

import express from "express";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getFramework, type FrameworkSource } from "../framework/index.js";
import type {
  Demo2WinFramework,
  EvaluationInput,
  ObjectiveSignals,
  TranscriptMetadata,
} from "../framework/types.js";
import {
  redact,
  detectResidualRawPii,
  type SuggestedClassification,
} from "../pipeline/redact.js";
import {
  extractSignals,
  type ExtractSignalsOptions,
  type Window,
} from "../pipeline/extract-signals.js";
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

// Objective signals are keyed to the framework category they anchor. When the
// reviewer scopes the evaluation to a subset of domains, we drop the signals
// whose category isn't being scored so the prompt never instructs the model to
// score a subscore that isn't in the (filtered) framework.
const SIGNAL_CATEGORY: Record<string, string> = {
  brevity: "limbic_opening",
  clarifyingQuestions: "discovery_on_the_fly",
  ownership: "defined_next_step",
  timelineConfirmation: "defined_next_step",
  talkTime: "client_engagement",
};

/**
 * Restrict a framework to a chosen set of category (domain) keys. Returns the
 * framework unchanged when `domains` is empty/undefined (the "score everything"
 * default). Unknown keys are ignored; if the selection matches no known
 * category, the full framework is returned so a bad request never yields an
 * empty, unscoreable prompt.
 */
function filterFrameworkToDomains(
  framework: Demo2WinFramework,
  domains: string[] | undefined
): { framework: Demo2WinFramework; selectedKeys: string[] } {
  const allKeys = framework.categories.map((c) => c.key);
  if (!domains || domains.length === 0) {
    return { framework, selectedKeys: allKeys };
  }
  const wanted = new Set(domains);
  const kept = framework.categories.filter((c) => wanted.has(c.key));
  if (kept.length === 0) {
    return { framework, selectedKeys: allKeys };
  }
  return {
    framework: { ...framework, categories: kept },
    selectedKeys: kept.map((c) => c.key),
  };
}

/** Drop objective signals whose anchoring category is not in the selected set. */
function filterSignalsToDomains(
  signals: ObjectiveSignals | undefined,
  selectedKeys: string[]
): ObjectiveSignals | undefined {
  if (!signals) return signals;
  const selected = new Set(selectedKeys);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(signals)) {
    const cat = SIGNAL_CATEGORY[key];
    // Keep any signal whose category is selected, and any signal we don't have
    // a category mapping for (a future extractor's output) — dropping only the
    // ones we can confidently attribute to a de-selected category.
    if (!cat || selected.has(cat)) out[key] = value;
  }
  return out as ObjectiveSignals;
}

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

// ---------------------------------------------------------------------------
// GET /api/framework — the list of scorable domains (framework categories) so
// the paste UI can render the optional "which domains to score" multiselect.
// Sourced from getFramework() (live MCP, snapshot fallback) so the choices
// always match whatever the framework currently defines. Returns key + label +
// description + subscore count only — no rubric text (keeps the payload small).
// ---------------------------------------------------------------------------

app.get("/api/framework", async (_req: any, res: any) => {
  try {
    const { framework, source } = await getFramework();
    return res.status(200).json({
      version: framework.version,
      source,
      categories: framework.categories.map((c) => ({
        key: c.key,
        label: c.label,
        description: c.description,
        subscoreCount: c.subscores.length,
      })),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("[api/framework] error:", err instanceof Error ? err.stack : err);
    return res.status(500).json({ error: "could not load framework", detail });
  }
});

function parseDealStage(
  value: unknown
): { ok: true; dealStage?: TranscriptMetadata["dealStage"] } | { ok: false; detail: string } {
  if (!value) return { ok: true };
  if (!VALID_DEAL_STAGES.includes(value as TranscriptMetadata["dealStage"])) {
    return {
      ok: false,
      detail: `dealStage must be one of: ${VALID_DEAL_STAGES.map((s) => `"${s}"`).join(", ")}.`,
    };
  }
  return { ok: true, dealStage: value as TranscriptMetadata["dealStage"] };
}

// ---------------------------------------------------------------------------
// POST /api/redact — automated pass ONLY. Runs the REAL redact() on the raw
// pasted text and extractSignals() on the raw text, and returns the redacted
// text + PII-free findings + suggested classification + numeric signals. The
// raw transcript is used only inside this handler and is never returned or
// persisted; only the redacted text and numbers-only signals leave.
// ---------------------------------------------------------------------------

interface RedactBody {
  transcript?: string;
  partner?: string;
  dealStage?: string;
  duration?: number | string;
  windows?: {
    limbicStart?: number | string;
    limbicEnd?: number | string;
    demoStart?: number | string;
    demoEnd?: number | string;
    closeStart?: number | string;
    closeEnd?: number | string;
  };
}

app.post("/api/redact", (req: any, res: any) => {
  const body: RedactBody = req.body ?? {};
  try {
    const raw = typeof body.transcript === "string" ? body.transcript : "";
    if (!raw.trim()) {
      return res.status(400).json({
        error: "transcript is required",
        detail: "Paste a Gong transcript into the transcript field before redacting.",
      });
    }

    const stage = parseDealStage(body.dealStage);
    if (!stage.ok) {
      return res.status(400).json({ error: "invalid dealStage", detail: stage.detail });
    }

    // Signals are extracted from the RAW transcript, by design (see
    // extract-signals.ts / build-input.ts). The output is numbers/booleans
    // only, so it is safe to return to the client.
    const signalOptions: ExtractSignalsOptions = {};
    const w = body.windows ?? {};
    const limbic = buildWindow(w.limbicStart, w.limbicEnd);
    const demo = buildWindow(w.demoStart, w.demoEnd);
    const close = buildWindow(w.closeStart, w.closeEnd);
    if (limbic) signalOptions.limbicWindow = limbic;
    if (demo) signalOptions.demoWindow = demo;
    if (close) signalOptions.closeWindow = close;

    const { redactedText, report, suggestedClassification } = redact(raw);
    const signals = extractSignals(raw, signalOptions);

    return res.status(200).json({
      redactedText,
      suggestedClassification,
      signals,
      report,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("[api/redact] error:", err instanceof Error ? err.stack : err);
    return res.status(500).json({ error: "redaction failed", detail });
  }
});

interface EvaluateBody {
  /** The ALREADY-redacted, human-approved transcript. NOT re-redacted here. */
  transcript?: string;
  /** Numbers-only signals produced by /api/redact (extracted from raw). */
  signals?: unknown;
  /** Suggested classification from /api/redact (PII-free) — for the report header. */
  classification?: SuggestedClassification;
  partner?: string;
  dealStage?: string;
  duration?: number | string;
  gongLink?: string;
  notes?: string;
  runs?: number | string;
  model?: string;
  temperature?: number | string;
  mock?: boolean;
  /**
   * Optional subset of framework category keys to score (the "domains" the
   * reviewer chose in the UI). Empty/omitted = score every domain (the default).
   */
  domains?: string[];
  /** The mandatory human-review gate: who approved, when, and how many manual
   * redactions they applied. reviewerName + acknowledgedAt are REQUIRED. */
  review?: {
    reviewerName?: string;
    acknowledgedAt?: string;
    manualRedactionCount?: number | string;
  };
}

app.post("/api/evaluate", async (req: any, res: any) => {
  const body: EvaluateBody = req.body ?? {};
  try {
    // --- Validate the redacted transcript ---
    const transcript = typeof body.transcript === "string" ? body.transcript : "";
    if (!transcript.trim()) {
      return res.status(400).json({
        error: "transcript is required",
        detail: "Approve a redacted transcript before evaluating.",
      });
    }

    // --- HUMAN-REVIEW GATE (mandatory, enforced server-side) ---
    // Replaces the old forceClassificationAck boolean: a person must have
    // reviewed the redacted preview and approved it before a model sees it.
    const review = body.review ?? {};
    const reviewerName = typeof review.reviewerName === "string" ? review.reviewerName.trim() : "";
    const acknowledgedAt =
      typeof review.acknowledgedAt === "string" && review.acknowledgedAt.trim()
        ? review.acknowledgedAt.trim()
        : "";
    if (!reviewerName) {
      return res.status(400).json({
        error: "human review required",
        detail:
          "A reviewer name is required. Clever's data-classification policy requires a person to " +
          "review the redacted transcript and approve it before it can be sent to a model. Enter your " +
          "name/initials and check the confirmation box in the review step.",
      });
    }
    if (!acknowledgedAt) {
      return res.status(400).json({
        error: "human review required",
        detail:
          "The redaction has not been acknowledged. Check the confirmation box in the review step to " +
          "confirm the redacted transcript is adequate before it is sent to a model.",
      });
    }
    const manualRedactionCount = Math.max(0, Number(review.manualRedactionCount) || 0);

    // --- RESIDUAL RAW-PII GUARD (defense-in-depth, web /api/evaluate only) ---
    // The client is expected to send already-redacted, human-approved text, but
    // a malformed or direct request could bypass that. Re-scan here for
    // UNREDACTED structured PII using the SAME high-confidence regexes as the
    // redactor. If anything is found, refuse: build no prompt, call no model.
    // We log/return CATEGORIES + COUNTS ONLY — never the matched values.
    const residualPii = detectResidualRawPii(transcript);
    if (residualPii.length > 0) {
      const summary = residualPii.map((r) => `${r.category}=${r.count}`).join(", ");
      console.warn(
        `[api/evaluate] REJECTED — residual raw PII detected (counts only, no values): ${summary}`
      );
      return res.status(422).json({
        error: "raw PII detected",
        detail:
          "The transcript still contains unredacted structured PII, so it was NOT sent to a model " +
          "(no prompt was built and no model was called). Return to the review step, redact the flagged " +
          "items in the preview, re-confirm, and evaluate again.",
        found: residualPii,
      });
    }

    // --- Deal stage (optional; default applied below) ---
    const stage = parseDealStage(body.dealStage);
    if (!stage.ok) {
      return res.status(400).json({ error: "invalid dealStage", detail: stage.detail });
    }
    const dealStage = stage.dealStage;

    // --- 1. Framework ---
    const { framework: fullFramework, source } = await getFramework();
    const frameworkSource: FrameworkSource = source;

    // --- 1b. Domain selection (optional). The reviewer may scope the eval to a
    //         subset of framework categories; an empty/omitted selection scores
    //         all of them. Filtering the framework here means every downstream
    //         step — prompt, coverage, consolidation, consistency, report —
    //         operates on exactly the chosen domains with no further changes. ---
    const requestedDomains = Array.isArray(body.domains)
      ? body.domains.filter((d): d is string => typeof d === "string")
      : undefined;
    const { framework, selectedKeys } = filterFrameworkToDomains(
      fullFramework,
      requestedDomains
    );
    const scopedToSubset = selectedKeys.length < fullFramework.categories.length;
    const domainsEvaluated = framework.categories.map((c) => ({
      key: c.key,
      label: c.label,
    }));

    // --- 2. Build the EvaluationInput DIRECTLY (no re-redaction). The
    //        transcript is already redacted + human-approved; the signals were
    //        computed from the raw transcript back in /api/redact. ---
    const metadata: TranscriptMetadata = {
      dealStage: dealStage ?? "Tech Overview with Demo",
      partnerName: body.partner ? String(body.partner) : "Unknown Partner",
      callDuration:
        body.duration !== undefined && body.duration !== null && body.duration !== "" &&
        !Number.isNaN(Number(body.duration))
          ? Number(body.duration)
          : 0,
      ...(body.gongLink ? { gongLink: String(body.gongLink) } : {}),
      ...(body.notes ? { contextNotes: String(body.notes) } : {}),
    };

    const rawSignals: ObjectiveSignals | undefined =
      body.signals && typeof body.signals === "object"
        ? (body.signals as ObjectiveSignals)
        : undefined;
    // Keep only the signals that anchor a selected domain (no-op when all
    // domains are scored) so the prompt never references a de-scoped subscore.
    const signals = filterSignalsToDomains(rawSignals, selectedKeys);

    const input: EvaluationInput = { transcript, metadata, signals };

    // Classification for the report header: passed through from /api/redact
    // (PII-free). If the client omitted it, synthesize a human-approved record.
    const suggestedClassification: SuggestedClassification =
      body.classification && typeof body.classification === "object"
        ? body.classification
        : {
            suggestedClass: "Unknown/Needs Review",
            reasons: [
              "Classification was not supplied by the client; the redacted transcript was reviewed and approved by a human before evaluation.",
            ],
            requiresHumanReview: true,
          };

    // --- 3/4. Run N evals (buildPrompt runs inside runEval) ---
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

    // --- 5. Render reports ---
    const evaluatedAt = new Date().toISOString();
    const classificationAcknowledged = suggestedClassification.requiresHumanReview;
    const ctx: ReportContext = {
      result,
      input,
      frameworkVersion: framework.version,
      frameworkSource,
      classification: suggestedClassification,
      evaluatedAt,
      classificationAcknowledged,
      review: { reviewerName, acknowledgedAt, manualRedactionCount },
      // Record the scored domains for the report/audit. Only mark it a subset
      // (which triggers the report callout) when fewer than all were chosen.
      domainsEvaluated,
      domainsScopedToSubset: scopedToSubset,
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

    // --- 6. Respond ---
    return res.status(200).json({
      classification: suggestedClassification,
      classificationAcknowledged,
      evaluatedAt,
      partner: input.metadata.partnerName,
      dealStage: input.metadata.dealStage,
      review: { reviewerName, acknowledgedAt, manualRedactionCount },
      frameworkVersion: framework.version,
      frameworkSource,
      domainsEvaluated,
      domainsScopedToSubset: scopedToSubset,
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
