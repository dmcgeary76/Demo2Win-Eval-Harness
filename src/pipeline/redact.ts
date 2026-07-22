/**
 * Demo2Win Eval Harness — pipeline/redact.ts
 *
 * Deterministic (non-generative-AI) PII redaction gate. Ported from the
 * framework repo's `redaction-gate/` (redact.ts + classify.ts), re-implemented
 * cleanly here as an IMPORTABLE function (no CLI, no cross-repo import) so the
 * pipeline can call `redact(rawText)` directly. Deliberately does NOT call any
 * LLM: doing so would touch raw PII with a generative AI tool, which is exactly
 * the policy trigger this gate exists to avoid (see the framework repo's
 * redaction-gate/README.md for the full rationale). No network, no inference.
 *
 * Strategy:
 *   1. Drop the Gong call-title boilerplate above "Recorded on ... via Zoom".
 *   2. Regex patterns for structured PII (emails, phones, IDs, IPs, addresses,
 *      SSNs, tokenized URLs).
 *   3. Known call participants (from the Participants block) → role/title
 *      placeholders like [Clever-AE], [Client_1], [ABC-CEO].
 *   4. `compromise` NER catch-all for any other person-like name → [REDACTED_n].
 *
 * Each unique matched value maps to a stable placeholder, so the transcript
 * stays readable without the original value ever being written anywhere —
 * including in the findings report, which carries only categories, counts,
 * and placeholders.
 */

import nlp from "compromise";

// Tokens we never let "own" a placeholder via single-word collapsing in the
// [REDACTED_n] pass — common English words that double as surnames/first
// names, so blanket single-word redaction would over-redact.
const COMMON_WORD_TOKENS = new Set([
  "long", "will", "grant", "mark", "may", "june", "april", "hope", "grace",
  "faith", "drew", "hunter", "carter", "wade", "chase", "dean", "reed",
  // Contractions NER can mis-tag as a person after losing the apostrophe.
  "im", "i'm", "id", "i'd", "ive", "i've", "ill", "i'll",
]);

// Title words too generic to contribute to a role acronym.
const TITLE_STOPWORDS = new Set(["of", "the", "and", "for", "&", "a", "an", "to", "in", "on"]);

// Generic corporate suffixes stripped from an org header before deriving its prefix.
const CORPORATE_SUFFIXES = new Set([
  "inc", "llc", "corp", "corporation", "co", "ltd", "limited", "company", "group", "holdings", "plc", "llp",
]);

/** Standard Levenshtein edit distance. */
function levenshtein(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface RedactionFinding {
  category: string;
  placeholder: string;
  occurrences: number;
}

export type DataClass =
  | "Public"
  | "Private"
  | "Second-Party PII"
  | "Student PII"
  | "Unknown/Needs Review";

export interface SuggestedClassification {
  suggestedClass: DataClass;
  reasons: string[];
  requiresHumanReview: boolean;
}

/** Result of {@link redact}. */
export interface RedactResult {
  redactedText: string;
  report: RedactionFinding[];
  suggestedClassification: SuggestedClassification;
}

interface Pattern {
  category: string;
  regex: RegExp;
  placeholderPrefix: string;
}

const PATTERNS: Pattern[] = [
  { category: "email", regex: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, placeholderPrefix: "EMAIL" },
  { category: "ssn", regex: /\b\d{3}-\d{2}-\d{4}\b/g, placeholderPrefix: "SSN" },
  // Mongo/Clever-style ObjectId (24-char hex).
  { category: "objectId", regex: /\b[a-f0-9]{24}\b/gi, placeholderPrefix: "CLEVER_ID" },
  { category: "ip", regex: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g, placeholderPrefix: "IP" },
  { category: "phone", regex: /(\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, placeholderPrefix: "PHONE" },
  { category: "explicitId", regex: /\bid\s*[:=]?\s*\d{4,}\b/gi, placeholderPrefix: "ID" },
  {
    category: "address",
    regex:
      /\b\d{1,6}\s+(?:[A-Z][a-zA-Z]*\s){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Place|Pl)\b/g,
    placeholderPrefix: "ADDRESS",
  },
  { category: "url_with_token", regex: /https?:\/\/\S*(?:token|key|auth|sig)=\S*/gi, placeholderPrefix: "URL" },
];

// ---------------------------------------------------------------------------
// Known call participants → role/title placeholders.
// ---------------------------------------------------------------------------

interface ParticipantEntry {
  name: string;
  title: string | null;
}

interface ParticipantBlock {
  header: string;
  entries: ParticipantEntry[];
}

interface AssignedParticipant {
  fullName: string;
  firstName: string;
  firstNameSafe: boolean;
  placeholder: string;
}

/** Parse the Participants block into an arbitrary number of org blocks. */
function parseParticipantBlocks(raw: string): ParticipantBlock[] {
  const match = raw.match(/^Participants\s*$([\s\S]*?)^Transcript\s*$/m);
  if (!match) return [];

  const blocks: ParticipantBlock[] = [];
  let current: ParticipantBlock | null = null;

  for (const rawLine of match[1].split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (current) {
        blocks.push(current);
        current = null;
      }
      continue;
    }
    if (!current) {
      current = { header: trimmed, entries: [] };
      continue;
    }
    const commaIndex = trimmed.indexOf(",");
    const name = (commaIndex === -1 ? trimmed : trimmed.slice(0, commaIndex)).trim();
    const title = commaIndex === -1 ? null : trimmed.slice(commaIndex + 1).trim() || null;
    if (name) current.entries.push({ name, title });
  }
  if (current) blocks.push(current);

  return blocks;
}

/** Role acronym from a title: initials of significant words; short single words verbatim. */
function computeAcronym(title: string): string {
  const words = title
    .trim()
    .split(/\s+/)
    .filter((w) => w && !TITLE_STOPWORDS.has(w.toLowerCase()));

  if (words.length === 1) {
    const word = words[0].replace(/[^A-Za-z]/g, "");
    return word.length <= 5 ? word.toUpperCase() : word.slice(0, 4).toUpperCase();
  }

  const acronym = words.map((w) => (w.match(/[A-Za-z]/) || [""])[0].toUpperCase()).join("");
  return acronym || "ROLE";
}

/** Placeholder prefix from a non-Clever/Other org header, e.g. "ABC Inc." → "ABC". */
function computeCompanyPrefix(header: string): string {
  const words = header
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/[.,]+$/, ""))
    .filter((w) => w && !CORPORATE_SUFFIXES.has(w.toLowerCase()));

  if (words.length === 0) return "ORG";
  if (words.length === 1) return words[0];

  const significant = words.filter((w) => !TITLE_STOPWORDS.has(w.toLowerCase()));
  const source = significant.length > 0 ? significant : words;
  return source.map((w) => (w.match(/[A-Za-z]/) || [""])[0].toUpperCase()).join("");
}

type BlockType = "clever" | "other-generic" | "named-company";

function classifyBlock(header: string): { type: BlockType; prefix: string } {
  const h = header.trim();
  if (/^clever$/i.test(h)) return { type: "clever", prefix: "Clever" };
  if (/^other$/i.test(h)) return { type: "other-generic", prefix: "Client" };
  return { type: "named-company", prefix: computeCompanyPrefix(h) };
}

/** Assign each participant a stable role/title placeholder + first-name safety flag. */
function assignParticipantPlaceholders(blocks: ParticipantBlock[]): AssignedParticipant[] {
  const firstNameCounts = new Map<string, number>();
  for (const block of blocks) {
    for (const p of block.entries) {
      const first = p.name.split(/\s+/)[0].toLowerCase();
      firstNameCounts.set(first, (firstNameCounts.get(first) || 0) + 1);
    }
  }

  const results: AssignedParticipant[] = [];

  for (const block of blocks) {
    const { type, prefix } = classifyBlock(block.header);
    const usedAcronyms = new Set<string>();
    let titlelessCounter = 0;

    for (const p of block.entries) {
      let placeholder: string;
      if (type === "other-generic") {
        titlelessCounter += 1;
        placeholder = `[${prefix}_${titlelessCounter}]`;
      } else if (p.title) {
        const base = computeAcronym(p.title);
        let candidate = base;
        let suffix = 2;
        while (usedAcronyms.has(candidate)) {
          candidate = `${base}_${suffix}`;
          suffix += 1;
        }
        usedAcronyms.add(candidate);
        placeholder = `[${prefix}-${candidate}]`;
      } else {
        titlelessCounter += 1;
        placeholder = `[${prefix}_${titlelessCounter}]`;
      }

      const firstName = p.name.split(/\s+/)[0];
      const firstNameSafe = firstNameCounts.get(firstName.toLowerCase()) === 1;
      results.push({ fullName: p.name, firstName, firstNameSafe, placeholder });
    }
  }

  return results;
}

/** Run the redaction findings through the data-classification heuristic. */
function classify(redactedText: string, findings: RedactionFinding[]): SuggestedClassification {
  const STUDENT_SIGNALS: RegExp[] = [
    /\bstudents?\b/i,
    /\bpreferred name\b/i,
    /\bgrade level\b/i,
    /\bIEP\b/,
    /\b504 plan\b/i,
  ];
  const SECOND_PARTY_SIGNALS: RegExp[] = [
    /\bteachers?\b/i,
    /\bschool admins?\b/i,
    /\bdistrict admins?\b/i,
    /\bschoolAdmins?\.csv\b/i,
    /\bteachers?\.csv\b/i,
  ];

  const reasons: string[] = [];
  const hasPersonOrContactPII = findings.some((f) =>
    ["participant", "redacted_name", "email", "phone", "objectId"].includes(f.category)
  );

  const studentHit = STUDENT_SIGNALS.some((r) => r.test(redactedText));
  const secondPartyHit = SECOND_PARTY_SIGNALS.some((r) => r.test(redactedText));

  if (studentHit && hasPersonOrContactPII) {
    reasons.push(
      "Transcript discusses students AND contains redacted person/contact PII — treat as Student PII per policy until a human confirms otherwise. Student PII is not eligible for generative-AI use under go/dataclassification."
    );
    return { suggestedClass: "Student PII", reasons, requiresHumanReview: true };
  }
  if (studentHit) {
    reasons.push(
      "Transcript discusses students but no direct person/contact PII was detected in this pass. Still flag for human review — the policy treats combinations of indirect identifiers as Student PII too, and this pass doesn't check for those."
    );
    return { suggestedClass: "Unknown/Needs Review", reasons, requiresHumanReview: true };
  }
  if (secondPartyHit && hasPersonOrContactPII) {
    reasons.push(
      "Transcript references teacher/school-admin roles and contains redacted person/contact PII — treat as Second-Party PII, which requires case-by-case Security or Legal approval before generative-AI use."
    );
    return { suggestedClass: "Second-Party PII", reasons, requiresHumanReview: true };
  }
  if (hasPersonOrContactPII) {
    reasons.push(
      "Contains redacted person/contact PII with no student or school-role signals detected — treat as Private/First-Party PII at minimum, which also requires case-by-case Security or Legal approval before generative-AI use."
    );
    return { suggestedClass: "Private", reasons, requiresHumanReview: true };
  }

  reasons.push("No PII patterns or student/school-role signals detected in this pass.");
  return { suggestedClass: "Public", reasons, requiresHumanReview: false };
}

/**
 * Redact a raw transcript. Returns the redacted text, a PII-free findings
 * report (categories/counts/placeholders only), and a suggested data
 * classification for the human-review gate. Deterministic; never calls an LLM.
 */
export function redact(rawText: string): RedactResult {
  const findings: RedactionFinding[] = [];

  // Drop the Gong call-title boilerplate above "Recorded on ... via Zoom".
  let text = rawText;
  const recordedMatch = rawText.match(/^Recorded on .*$/m);
  if (recordedMatch && recordedMatch.index !== undefined) {
    text = rawText.slice(recordedMatch.index);
  }

  // 1. Structured-PII regex patterns.
  for (const { category, regex, placeholderPrefix } of PATTERNS) {
    const seen = new Map<string, string>();
    let counter = 0;
    text = text.replace(regex, (match) => {
      const key = match.toLowerCase();
      let placeholder = seen.get(key);
      if (!placeholder) {
        counter += 1;
        placeholder = `[${placeholderPrefix}_${counter}]`;
        seen.set(key, placeholder);
      }
      return placeholder;
    });
    if (seen.size > 0) {
      findings.push({ category, placeholder: `[${placeholderPrefix}_*]`, occurrences: seen.size });
    }
  }

  // 2. Known call participants — full names (longest first), then safe bare first names.
  const assigned = assignParticipantPlaceholders(parseParticipantBlocks(text));

  const byFullNameLengthDesc = [...assigned].sort((a, b) => b.fullName.length - a.fullName.length);
  for (const p of byFullNameLengthDesc) {
    const re = new RegExp(`\\b${escapeRegex(p.fullName)}\\b`, "gi");
    text = text.replace(re, p.placeholder);
  }
  for (const p of assigned) {
    if (!p.firstNameSafe) continue; // ambiguous — leave for NER
    const re = new RegExp(`\\b${escapeRegex(p.firstName)}\\b`, "gi");
    text = text.replace(re, p.placeholder);
  }

  // Fuzzy/phonetic-variant sweep for participants (ASR misspellings).
  const fuzzyCandidates = assigned.flatMap((p) => {
    const tokens = Array.from(new Set([...p.fullName.split(/\s+/), p.firstName]));
    return tokens.filter((t) => t.length >= 5).map((token) => ({ token, placeholder: p.placeholder }));
  });
  if (fuzzyCandidates.length > 0) {
    text = text.replace(/\b[A-Za-z]{4,}\b/g, (word) => {
      const wordLower = word.toLowerCase();
      for (const { token, placeholder } of fuzzyCandidates) {
        const tokenLower = token.toLowerCase();
        if (tokenLower === wordLower) continue;
        if (tokenLower.slice(0, 2) !== wordLower.slice(0, 2)) continue;
        if (Math.abs(tokenLower.length - wordLower.length) > 1) continue;
        if (levenshtein(tokenLower, wordLower) <= 2) return placeholder;
      }
      return word;
    });
  }

  if (assigned.length > 0) {
    findings.push({
      category: "participant",
      placeholder: "[Clever-*/Client_*/<Company>-*]",
      occurrences: assigned.length,
    });
  }

  // 3. NER catch-all for any other person-like name → [REDACTED_n].
  const doc = nlp(text);
  const nerNames = (doc.people().out("array") as string[]).map((n) =>
    n.replace(/^[^A-Za-z]+/, "").replace(/[^A-Za-z]+$/, "")
  );
  const candidates = Array.from(new Set(nerNames.map((p) => p.trim()).filter(Boolean)));

  candidates.sort((a, b) => {
    const tokensA = a.split(/\s+/).length;
    const tokensB = b.split(/\s+/).length;
    if (tokensA !== tokensB) return tokensB - tokensA;
    return b.length - a.length;
  });

  const redactedMap = new Map<string, string>();
  const tokenOwner = new Map<string, string>();
  let redactedCounter = 0;

  for (const name of candidates) {
    const key = name.toLowerCase();
    if (redactedMap.has(key)) continue;

    const tokens = name.split(/\s+/);
    if (tokens.length === 1 && COMMON_WORD_TOKENS.has(key)) continue;

    let placeholder: string;
    if (tokens.length === 1 && tokenOwner.has(key)) {
      placeholder = tokenOwner.get(key)!;
    } else {
      redactedCounter += 1;
      placeholder = `[REDACTED_${redactedCounter}]`;
    }
    redactedMap.set(key, placeholder);

    const tokensToRegister = tokens.length > 1 ? tokens : [name];
    for (const token of tokensToRegister) {
      const tokenKey = token.toLowerCase();
      if (!tokenOwner.has(tokenKey) && !COMMON_WORD_TOKENS.has(tokenKey)) {
        tokenOwner.set(tokenKey, placeholder);
      }
    }

    const re = new RegExp(`\\b${escapeRegex(name)}\\b`, "g");
    text = text.replace(re, placeholder);
  }

  // Supplemental sweep: catch bare later mentions of an owned token.
  for (const [tokenKey, placeholder] of tokenOwner.entries()) {
    const escapedToken = escapeRegex(tokenKey);
    if (!escapedToken) continue;
    const re = new RegExp(`\\b${escapedToken}\\b`, "gi");
    text = text.replace(re, placeholder);
  }

  const uniqueRedacted = new Set(redactedMap.values());
  if (uniqueRedacted.size > 0) {
    findings.push({ category: "redacted_name", placeholder: "[REDACTED_*]", occurrences: uniqueRedacted.size });
  }

  return {
    redactedText: text,
    report: findings,
    suggestedClassification: classify(text, findings),
  };
}

/**
 * Server-side residual-PII guard (defense-in-depth).
 *
 * Scans `text` for UNREDACTED, high-confidence STRUCTURED PII using the SAME
 * regexes {@link redact} uses (see PATTERNS): emails, SSNs, Mongo/Clever-style
 * 24-char hex ObjectIds, IP addresses, phone numbers, explicit numeric IDs,
 * tokenized URLs, and street addresses. Deliberately does NOT run any
 * fuzzy/name-based (NER) detection — that pass is high-recall/low-precision and
 * would false-positive constantly on already-redacted text.
 *
 * Returns one entry per category that matched, with a COUNT ONLY — the matched
 * strings themselves are never captured, logged, or returned, so this function
 * can never leak PII. Returns an empty array when the text is clean.
 *
 * The redaction placeholders (`[REDACTED_1]`, `[EMAIL_1]`, `[Clever-AE]`,
 * `[Client_1]`, `[CLEVER_ID_1]`, `[MANUAL_1]`, …) are structurally distinct
 * from every pattern above (no `@`, no run of 10 digits, no 24-char hex run,
 * no dotted-quad, and the `id\s*…\d{4,}` shape can't span the `_` in `[…ID_1]`),
 * so placeholders are NEVER flagged. This is verified by the SCRATCH unit test.
 */
export function detectResidualRawPii(text: string): { category: string; count: number }[] {
  const found: { category: string; count: number }[] = [];
  if (!text) return found;
  for (const { category, regex } of PATTERNS) {
    // Use a fresh RegExp so the shared, `g`-flagged module-level patterns are
    // never mutated (lastIndex) by this scan.
    const re = new RegExp(regex.source, regex.flags);
    const matches = text.match(re);
    if (matches && matches.length > 0) {
      // Count only — the matched values are intentionally discarded here.
      found.push({ category, count: matches.length });
    }
  }
  return found;
}
