/**
 * Demo2Win Eval Harness — gong-parser.ts
 *
 * Parses a RAW (pre-redaction) Gong-style transcript export into one
 * normalized structure that BOTH the signal extractor and (indirectly) the
 * redaction gate can consume. Ported from the framework repo's
 * `objective-extraction/src/parse-transcript.ts`, re-implemented cleanly
 * here (no cross-repo import) and extended to also surface the parsed
 * participants and detected call start/end that the original CLI derived ad
 * hoc.
 *
 * Confirmed input shape (verified against real Gong exports — see the
 * framework repo's objective-extraction/parse-transcript.ts header for the
 * diagnostic history):
 *
 *   {Host Name} with {Company}, {Attendee Name}
 *   Recorded on {date} via Zoom, {duration}
 *
 *   Participants
 *
 *   Clever
 *   David McGeary, Solutions Engineer
 *
 *   Other
 *   Justin Long, IT Director
 *
 *   Transcript
 *
 *    0:00 | David McGeary
 *   Hey Justin, thanks for joining today...
 *
 * The per-turn header is `TIMESTAMP | Name` (timestamp first, pipe
 * separator, name second). A legacy `Name (TIMESTAMP)` fallback shape is
 * also matched. Role is derived from Gong's own per-line speaker attribution
 * (never NER): a speaker resolves to a role only via an exact full-name
 * match, or an exact first-name match when that first name is unique across
 * every participant on the call — an ambiguous bare first name resolves to
 * "unknown" rather than being guessed at.
 */

export type Role = "clever" | "other" | "unknown";

export interface Turn {
  /** 0-based index into the parsed turn sequence. */
  index: number;
  /** Which side of the call this speaker is on. Never the individual's identity. */
  role: Role;
  /** The raw speaker header string (may be a name or a redaction placeholder). */
  speaker: string;
  /** Seconds from call start, if a parseable timestamp was present on the header. */
  timestampSeconds: number | null;
  /** The utterance text for this turn. Never emitted in signal output. */
  text: string;
}

/** A parsed Participants-block entry, before role collapsing. */
export interface ParticipantEntry {
  /** Verbatim name (or placeholder) from the Participants block. */
  name: string;
  /** Verbatim title, if one was given after the comma. */
  title: string | null;
  /** The organization block header this entry was listed under. */
  organization: string;
  /** Collapsed role: "clever" for a `Clever` block, "other" for everyone else. */
  role: Exclude<Role, "unknown">;
}

export interface ParsedTranscript {
  /** Ordered turns of the call. */
  turns: Turn[];
  /** Everyone parsed from the Participants block, with org + collapsed role. */
  participants: ParticipantEntry[];
  /** First parseable turn timestamp (seconds), or null if none. */
  callStartSeconds: number | null;
  /** Last parseable turn timestamp (seconds), or null if none. Best-effort call end. */
  callEndSeconds: number | null;
  /** Best-effort total call duration in seconds (callEnd − callStart). */
  approxDurationSeconds: number | null;
}

/** Parses "M:SS", "MM:SS", or "H:MM:SS" into total seconds. Null if unparseable. */
function parseTimestamp(raw: string): number | null {
  const parts = raw.split(":").map((p) => Number.parseInt(p, 10));
  if (parts.some((p) => Number.isNaN(p))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

/**
 * Parses the Participants block into per-organization entries. A block is a
 * run of lines delimited by blank lines; the first non-blank line after a
 * boundary is that block's header (organization name), and every line after
 * it up to the next boundary is a "Name" or "Name, Title" entry. Every block
 * whose header isn't literally "Clever" collapses to the "other" role — this
 * package only distinguishes Clever from everyone else in the room, not which
 * specific organization someone belongs to. As a safety net for exports that
 * omit the blank line between blocks, a line that is exactly "Clever" or
 * "Other" is also treated as a header.
 */
export function parseParticipants(raw: string): ParticipantEntry[] {
  const block = raw.match(/^Participants\s*$([\s\S]*?)^Transcript\s*$/m);
  if (!block) return [];

  const entries: ParticipantEntry[] = [];
  let currentHeader: string | null = null;
  let awaitingHeader = true;

  for (const line of block[1].split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      awaitingHeader = true;
      continue;
    }
    const isExplicitHeader = /^clever$/i.test(trimmed) || /^other$/i.test(trimmed);
    if (awaitingHeader || isExplicitHeader) {
      currentHeader = trimmed;
      awaitingHeader = false;
      continue;
    }
    if (!currentHeader) continue; // defensive — no header seen yet
    const commaIndex = trimmed.indexOf(",");
    const name = (commaIndex === -1 ? trimmed : trimmed.slice(0, commaIndex)).trim();
    const title = commaIndex === -1 ? null : trimmed.slice(commaIndex + 1).trim() || null;
    if (!name) continue;
    const role: Exclude<Role, "unknown"> = /^clever$/i.test(currentHeader) ? "clever" : "other";
    entries.push({ name, title, organization: currentHeader, role });
  }

  return entries;
}

/**
 * Builds a speaker → role lookup. A speaker resolves via an exact full-name
 * match, or an exact bare-first-name match ONLY when that first name is
 * unique across every participant on the call. Ambiguous first names are
 * intentionally left unresolved (→ "unknown") rather than guessed at.
 */
function buildRoleLookup(participants: ParticipantEntry[]): Map<string, Role> {
  const lookup = new Map<string, Role>();

  const firstNameCounts = new Map<string, number>();
  for (const p of participants) {
    const first = p.name.trim().split(/\s+/)[0].toLowerCase();
    firstNameCounts.set(first, (firstNameCounts.get(first) || 0) + 1);
  }

  for (const p of participants) {
    const trimmed = p.name.trim();
    lookup.set(trimmed.toLowerCase(), p.role);
    const firstName = trimmed.split(/\s+/)[0].toLowerCase();
    if (firstNameCounts.get(firstName) === 1) lookup.set(firstName, p.role);
  }

  return lookup;
}

const TIME = `\\d{1,2}(?::\\d{2}){1,2}`; // M:SS, MM:SS, or H:MM:SS
// Names or redaction placeholders like "[Clever-AE]" / "[[MANUAL_2]-VR]".
const NAME = `[A-Za-z\\[][A-Za-z0-9'.\\[\\]_\\- ]*?`;

const SPEAKER_HEADER_PATTERNS: { regex: RegExp; nameGroup: number; timeGroup: number }[] = [
  // "TIMESTAMP | Name" — confirmed Gong shape.
  { regex: new RegExp(`^(${TIME})\\s*\\|\\s*(${NAME})\\s*$`), nameGroup: 2, timeGroup: 1 },
  // "Name (TIMESTAMP)" — legacy fallback shape.
  { regex: new RegExp(`^(${NAME})\\s*\\((${TIME})\\)\\s*:?\\s*$`), nameGroup: 1, timeGroup: 2 },
];

function matchSpeakerHeader(line: string): { speaker: string; timestampSeconds: number | null } | null {
  for (const { regex, nameGroup, timeGroup } of SPEAKER_HEADER_PATTERNS) {
    const match = regex.exec(line);
    if (match) {
      return {
        speaker: match[nameGroup].trim(),
        timestampSeconds: parseTimestamp(match[timeGroup]),
      };
    }
  }
  return null;
}

/** Parse a raw Gong transcript into the normalized structure. */
export function parseGongTranscript(raw: string): ParsedTranscript {
  const participants = parseParticipants(raw);
  const roleLookup = buildRoleLookup(participants);

  const transcriptBlock = raw.match(/^Transcript\s*$([\s\S]*)/m);
  const body = transcriptBlock ? transcriptBlock[1] : raw;

  const lines = body.split("\n");
  const turns: Turn[] = [];
  let currentSpeaker: string | null = null;
  let currentTime: number | null = null;
  let currentTextLines: string[] = [];

  const flush = () => {
    if (currentSpeaker === null) return;
    turns.push({
      index: turns.length,
      role: roleLookup.get(currentSpeaker.trim().toLowerCase()) ?? "unknown",
      speaker: currentSpeaker,
      timestampSeconds: currentTime,
      text: currentTextLines.join("\n").trim(),
    });
    currentTextLines = [];
  };

  for (const line of lines) {
    const match = matchSpeakerHeader(line.trim());
    if (match) {
      flush();
      currentSpeaker = match.speaker;
      currentTime = match.timestampSeconds;
    } else if (currentSpeaker !== null) {
      currentTextLines.push(line);
    }
  }
  flush();

  const timed = turns.map((t) => t.timestampSeconds).filter((t): t is number => t !== null);
  const callStartSeconds = timed.length > 0 ? timed[0] : null;
  const callEndSeconds = timed.length > 0 ? timed[timed.length - 1] : null;
  const approxDurationSeconds =
    callStartSeconds !== null && callEndSeconds !== null ? callEndSeconds - callStartSeconds : null;

  return { turns, participants, callStartSeconds, callEndSeconds, approxDurationSeconds };
}
