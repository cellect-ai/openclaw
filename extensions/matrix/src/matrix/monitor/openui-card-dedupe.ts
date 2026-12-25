import { MATRIX_OPENUI_CONTENT_KEY } from "../send/openui.js";

const RECENT_CARD_TTL_MS = 2 * 60_000;
const TURN_CLOCK_GRACE_MS = 5_000;
const MAX_TRACKED_KEYS = 256;
const MAX_DUPLICATE_TEXT_CHARS = 1_200;
const MIN_TOKEN_OVERLAP_RATIO = 0.85;

export interface RecentOpenUICardEntry {
  readonly recordedAtMs: number;
  readonly texts: readonly string[];
}

export type RecentOpenUICardTracker = Map<string, RecentOpenUICardEntry>;

export function createRecentOpenUICardTracker(): RecentOpenUICardTracker {
  return new Map();
}

function trackerKey(roomId: string, threadId?: string): string {
  return `${roomId}\0${threadId?.trim() || ""}`;
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function wordsOf(value: string): string[] {
  const norm = normalizeText(value);
  return norm ? norm.split(" ") : [];
}

function collectSectionTexts(sections: unknown, out: string[]): void {
  if (!Array.isArray(sections)) {
    return;
  }
  for (const raw of sections) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const section = raw as Record<string, unknown>;
    for (const field of ["text", "question", "prompt", "summary", "title"] as const) {
      const value = section[field];
      if (typeof value === "string" && value.trim()) {
        out.push(value);
      }
    }
    if (Array.isArray(section.sections)) {
      collectSectionTexts(section.sections, out);
    }
    if (Array.isArray(section.pages)) {
      for (const page of section.pages) {
        if (!page || typeof page !== "object") {
          continue;
        }
        const p = page as Record<string, unknown>;
        if (typeof p.title === "string" && p.title.trim()) {
          out.push(p.title);
        }
        if (typeof p.summary === "string" && p.summary.trim()) {
          out.push(p.summary);
        }
        collectSectionTexts(p.sections, out);
      }
    }
  }
}

function threadRootFromContent(content: Record<string, unknown>): string | undefined {
  const relates = content["m.relates_to"];
  if (!relates || typeof relates !== "object") {
    return undefined;
  }
  const rel = relates as Record<string, unknown>;
  if (rel.rel_type === "m.thread" && typeof rel.event_id === "string" && rel.event_id.trim()) {
    return rel.event_id.trim();
  }
  return undefined;
}

/**
 * Records a bot-authored Matrix event carrying `com.cellect.openui` (such as one posted
 * out-of-band by Fi's `POST /api/threads/card` during an active turn) so the gateway does
 * not emit a duplicate plain-text message repeating the same question when the turn ends.
 */
export function recordSelfSentOpenUICard(
  tracker: RecentOpenUICardTracker,
  input: {
    roomId: string;
    content: Record<string, unknown> | undefined;
    nowMs?: number;
  },
): boolean {
  const content = input.content;
  if (!content || typeof content !== "object") {
    return false;
  }
  const openUI = content[MATRIX_OPENUI_CONTENT_KEY];
  if (!openUI || typeof openUI !== "object") {
    return false;
  }
  const texts: string[] = [];
  if (typeof content.body === "string" && content.body.trim()) {
    texts.push(content.body);
  }
  const doc = (openUI as Record<string, unknown>).document;
  if (doc && typeof doc === "object") {
    const docRecord = doc as Record<string, unknown>;
    if (typeof docRecord.title === "string" && docRecord.title.trim()) {
      texts.push(docRecord.title);
    }
    collectSectionTexts(docRecord.sections, texts);
  }
  if (texts.length === 0) {
    return false;
  }

  const nowMs = input.nowMs ?? Date.now();
  const key = trackerKey(input.roomId, threadRootFromContent(content));
  tracker.delete(key);
  tracker.set(key, { recordedAtMs: nowMs, texts });
  while (tracker.size > MAX_TRACKED_KEYS) {
    const oldest = tracker.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    tracker.delete(oldest);
  }
  return true;
}

/** True when `candidateText` merely repeats the summary/question already shown on the OpenUI card. */
export function textDuplicatesOpenUICard(
  candidateText: string,
  cardTexts: readonly string[],
): boolean {
  const trimmed = candidateText.trim();
  if (!trimmed || trimmed.length > MAX_DUPLICATE_TEXT_CHARS) {
    return false;
  }
  const normCandidate = normalizeText(trimmed);
  if (!normCandidate) {
    return false;
  }
  const candidateWords = wordsOf(trimmed);
  if (candidateWords.length < 2) {
    return false;
  }
  const normalizedCards = cardTexts.map(normalizeText).filter(Boolean);
  if (normalizedCards.length === 0) {
    return false;
  }
  for (const cardText of normalizedCards) {
    if (cardText === normCandidate) {
      return true;
    }
    if (candidateWords.length >= 4 && cardText.includes(normCandidate)) {
      return true;
    }
  }
  if (candidateWords.length < 4) {
    return false;
  }
  const cardWordSet = new Set(normalizedCards.flatMap((text) => text.split(" ")));
  let matched = 0;
  for (const word of candidateWords) {
    if (cardWordSet.has(word)) {
      matched += 1;
    }
  }
  return matched / candidateWords.length >= MIN_TOKEN_OVERLAP_RATIO;
}

export function isDuplicateOfRecentOpenUICard(
  tracker: RecentOpenUICardTracker | undefined,
  input: {
    roomId: string;
    threadId?: string;
    turnStartedAtMs?: number;
    text: string;
    nowMs?: number;
  },
): boolean {
  if (!tracker) {
    return false;
  }
  const key = trackerKey(input.roomId, input.threadId);
  const entry = tracker.get(key);
  if (!entry) {
    return false;
  }
  const nowMs = input.nowMs ?? Date.now();
  if (nowMs - entry.recordedAtMs > RECENT_CARD_TTL_MS) {
    tracker.delete(key);
    return false;
  }
  if (
    input.turnStartedAtMs !== undefined &&
    entry.recordedAtMs < input.turnStartedAtMs - TURN_CLOCK_GRACE_MS
  ) {
    return false;
  }
  return textDuplicatesOpenUICard(input.text, entry.texts);
}
