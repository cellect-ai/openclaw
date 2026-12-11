import type { CoreConfig } from "../../types.js";
import { markdownToMatrixBody, markdownToMatrixHtml } from "../format.js";
import { prepareMatrixSingleText } from "./chunking.js";
import type { MatrixExtraContentFields } from "./types.js";

/** Fi renders a trusted agent's OpenUI view from this key (threads-kit `OPENUI_CONTENT_KEY`). */
export const MATRIX_OPENUI_CONTENT_KEY = "com.cellect.openui" as const;
/** threads-kit `MAX_OPENUI_PROGRAM_LENGTH`: Fi refuses a longer program. */
const MATRIX_OPENUI_MAX_PROGRAM_LENGTH = 16384;
// threads-kit `openUIFitsEvent` allows 48,000 bytes for body plus view. This budget covers the
// whole event, including an edit's fallback copy, and leaves room for E2EE base64 growth
// (x4/3) under Matrix's 65,536-byte event limit.
const MATRIX_OPENUI_EVENT_BYTE_BUDGET = 40_000;
// Relations, mentions, publication, live and stream markers are added after the estimate.
const MATRIX_OPENUI_EVENT_RESERVE_BYTES = 2_048;
/** Fi needs a summary beside the card; a reply that is only a view still gets one line. */
export const MATRIX_OPENUI_EMPTY_BODY = "Shared a card.";

const OPENUI_FENCE_OPEN = /^```openui(?:[ \t]+(inline|workspace))?[ \t]*$/u;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;
const OPENUI_FENCE_OPENERS = ["```openui inline", "```openui workspace"];

export type MatrixOpenUIContent = {
  version: 1;
  placement: "inline" | "workspace";
  program: string;
};

type MatrixFence = {
  start: number;
  marker: string;
  placement?: MatrixOpenUIContent["placement"];
};

function scanMatrixFences(lines: readonly string[]) {
  const closed: Array<MatrixFence & { end: number }> = [];
  let open: MatrixFence | undefined;
  for (const [index, line] of lines.entries()) {
    if (open) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close && close[0] === open.marker[0] && close.length >= open.marker.length) {
        closed.push({ ...open, end: index });
        open = undefined;
      }
      continue;
    }
    const fence = FENCE_OPEN.exec(line);
    // A backtick fence's info string cannot itself contain a backtick.
    if (!fence?.[1] || (fence[1][0] === "`" && fence[2]?.includes("`"))) {
      continue;
    }
    const openUI = OPENUI_FENCE_OPEN.exec(line);
    open = {
      start: index,
      marker: fence[1],
      ...(openUI ? { placement: openUI[1] === "workspace" ? "workspace" : "inline" } : {}),
    };
  }
  return { closed, open };
}

/**
 * Splits a reply into its readable text and its one complete ```openui program.
 *
 * Mirrors threads-kit `parseOpenUIView`: anything ambiguous (a second view, an
 * unterminated fence, an empty or oversized program) is left as ordinary text.
 */
export function splitMatrixOpenUIFence(
  text: string,
): { text: string; openUI: MatrixOpenUIContent } | undefined {
  if (!text.includes("```openui")) {
    return undefined;
  }
  const lines = text.split(/\r?\n/u);
  const { closed, open } = scanMatrixFences(lines);
  const views = closed.filter((fence) => fence.placement);
  const view = views[0];
  if (open?.placement || views.length !== 1 || !view?.placement) {
    return undefined;
  }
  const program = lines
    .slice(view.start + 1, view.end)
    .join("\n")
    .trim();
  if (!program || program.length > MATRIX_OPENUI_MAX_PROGRAM_LENGTH || /^```/mu.test(program)) {
    return undefined;
  }
  const before = lines.slice(0, view.start).join("\n").trim();
  const after = lines
    .slice(view.end + 1)
    .join("\n")
    .trim();
  return {
    text: [before, after].filter(Boolean).join("\n\n") || MATRIX_OPENUI_EMPTY_BODY,
    openUI: { version: 1, placement: view.placement, program },
  };
}

function estimateMatrixOpenUIEventBytes(params: {
  text: string;
  extraContent: MatrixExtraContentFields;
  cfg: CoreConfig;
  accountId?: string;
  replacement: boolean;
}): number {
  const prepared = prepareMatrixSingleText(params.text, {
    cfg: params.cfg,
    accountId: params.accountId,
  });
  // The view rides the first event; a longer remainder is chunked after it.
  const markdown = prepared.fitsInSingleEvent
    ? prepared.convertedText
    : prepared.convertedText.slice(0, prepared.singleEventLimit);
  const body = prepared.fitsInSingleEvent ? prepared.preparedBody : markdownToMatrixBody(markdown);
  const html = markdownToMatrixHtml(markdown, { tableMode: prepared.tableMode });
  const content: Record<string, unknown> = {
    msgtype: "m.text",
    body,
    format: "org.matrix.custom.html",
    formatted_body: html,
    ...params.extraContent,
  };
  const { [MATRIX_OPENUI_CONTENT_KEY]: _view, ...fallback } = content;
  const event = params.replacement
    ? { ...fallback, body: `* ${body}`, formatted_body: `* ${html}`, "m.new_content": content }
    : content;
  return Buffer.byteLength(JSON.stringify(event), "utf8") + MATRIX_OPENUI_EVENT_RESERVE_BYTES;
}

/**
 * Moves a reply's ```openui program out of its text and into the event content,
 * so text chunking never splits the program. Returns undefined when the reply
 * must be delivered as ordinary text instead.
 */
export function liftMatrixOpenUI(params: {
  text: string;
  extraContent?: MatrixExtraContentFields;
  cfg: CoreConfig;
  accountId?: string;
  /** An edit repeats its text as a fallback beside `m.new_content`. */
  replacement?: boolean;
}): { text: string; extraContent: MatrixExtraContentFields } | undefined {
  // A host-verified view (a scheduled briefing) already owns this event.
  if (params.extraContent && Object.hasOwn(params.extraContent, MATRIX_OPENUI_CONTENT_KEY)) {
    return undefined;
  }
  const split = splitMatrixOpenUIFence(params.text);
  if (!split) {
    return undefined;
  }
  const extraContent = { ...params.extraContent, [MATRIX_OPENUI_CONTENT_KEY]: split.openUI };
  const bytes = estimateMatrixOpenUIEventBytes({
    text: split.text,
    extraContent,
    cfg: params.cfg,
    accountId: params.accountId,
    replacement: params.replacement === true,
  });
  return bytes <= MATRIX_OPENUI_EVENT_BYTE_BUDGET ? { text: split.text, extraContent } : undefined;
}

/**
 * The text a live draft may show. A finished view is left for the final edit to
 * attach; a view still streaming is hidden so no draft shows a partial program.
 */
export function resolveMatrixOpenUIDraftText(
  text: string,
  opts: { cfg: CoreConfig; accountId?: string },
): string {
  const lifted = liftMatrixOpenUI({ text, ...opts, replacement: true });
  if (lifted) {
    return lifted.text;
  }
  if (!text.includes("`")) {
    return text;
  }
  const lines = text.split(/\r?\n/u);
  const { closed, open } = scanMatrixFences(lines);
  if (open?.placement) {
    return lines.slice(0, open.start).join("\n").trimEnd();
  }
  // The fence line still streaming ("``", "```open") may yet open a view.
  const last = lines.length - 1;
  const tail = lines[last] ?? "";
  const mayOpenView =
    tail.startsWith("```openui") ||
    (tail.length > 0 && OPENUI_FENCE_OPENERS.some((opener) => opener.startsWith(tail)));
  const closesFence = closed.some((fence) => fence.end === last);
  return mayOpenView && !closesFence && (!open || open.start === last)
    ? lines.slice(0, last).join("\n").trimEnd()
    : text;
}
