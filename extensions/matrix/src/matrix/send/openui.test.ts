import { describe, expect, it } from "vitest";
import {
  liftMatrixOpenUI,
  MATRIX_OPENUI_CONTENT_KEY,
  MATRIX_OPENUI_EMPTY_BODY,
  resolveMatrixOpenUIDraftText,
  splitMatrixOpenUIFence,
} from "./openui.js";

const headline = "Two lanes need you today. The lender call moved to Thursday.";
const program = 'root = View("Desk briefing", [Paragraph("Ready")])';
const fenced = (body: string, info = "openui") => ["```" + info, body, "```"].join("\n");
const largeProgram = (length: number) => {
  const head = 'root = View("Desk briefing", [Paragraph("';
  const tail = '")])';
  return head + "x".repeat(length - head.length - tail.length) + tail;
};
const cfg = {};

describe("splitMatrixOpenUIFence", () => {
  it("lifts one complete view and keeps the surrounding text readable", () => {
    expect(splitMatrixOpenUIFence(`${headline}\n\n${fenced(program)}\n\nReply here.`)).toEqual({
      text: `${headline}\n\nReply here.`,
      openUI: { version: 1, placement: "inline", program },
    });
  });

  it("reads the workspace placement from the fence info string", () => {
    expect(
      splitMatrixOpenUIFence(`${headline}\r\n${fenced(program, "openui workspace")}`)?.openUI,
    ).toEqual({ version: 1, placement: "workspace", program });
  });

  it("gives a view-only reply a one-line body", () => {
    expect(splitMatrixOpenUIFence(fenced(program))?.text).toBe(MATRIX_OPENUI_EMPTY_BODY);
  });

  it.each([
    ["two views", `${headline}\n${fenced(program)}\n${fenced(program)}`],
    ["an unterminated view", `${headline}\n\`\`\`openui\n${program}`],
    ["an empty program", `${headline}\n${fenced("  ")}`],
    ["an oversized program", `${headline}\n${fenced(largeProgram(16385))}`],
    ["a nested fence", `${headline}\n${fenced(`${program}\n\`\`\`js`)}`],
    ["an unknown placement", `${headline}\n${fenced(program, "openui sidebar")}`],
    ["a view quoted inside another code block", `~~~md\n${fenced(program)}\n~~~`],
  ])("leaves %s as ordinary text", (_label, text) => {
    expect(splitMatrixOpenUIFence(text)).toBeUndefined();
  });

  it("accepts a program at the threads-kit length limit", () => {
    const deskSized = largeProgram(8200);
    expect(splitMatrixOpenUIFence(`${headline}\n${fenced(deskSized)}`)?.openUI.program).toBe(
      deskSized,
    );
    const max = largeProgram(16384);
    expect(splitMatrixOpenUIFence(`${headline}\n${fenced(max)}`)?.openUI.program).toBe(max);
  });
});

describe("liftMatrixOpenUI", () => {
  it("adds the view beside the caller's event fields", () => {
    expect(
      liftMatrixOpenUI({
        text: `${headline}\n${fenced(program)}`,
        extraContent: { "com.openclaw.stream_phase": "answer" },
        cfg,
      }),
    ).toEqual({
      text: headline,
      extraContent: {
        "com.openclaw.stream_phase": "answer",
        [MATRIX_OPENUI_CONTENT_KEY]: { version: 1, placement: "inline", program },
      },
    });
  });

  it("never replaces a host-verified view on the same event", () => {
    const verified = { version: 1, placement: "inline", program: "root = View()" };
    expect(
      liftMatrixOpenUI({
        text: `${headline}\n${fenced(program)}`,
        extraContent: { [MATRIX_OPENUI_CONTENT_KEY]: verified },
        cfg,
      }),
    ).toBeUndefined();
  });

  it("refuses a view whose whole event would not stay well under the Matrix limit", () => {
    // Three UTF-8 bytes per character; an edit repeats its text beside m.new_content.
    const wide = `root = View("${"界".repeat(8170)}")`;
    const text = `${"界".repeat(1300)}\n${fenced(wide)}`;
    expect(liftMatrixOpenUI({ text, cfg })).toBeDefined();
    expect(liftMatrixOpenUI({ text, cfg, replacement: true })).toBeUndefined();
  });
});

describe("resolveMatrixOpenUIDraftText", () => {
  it("hides a program that is still streaming", () => {
    expect(
      resolveMatrixOpenUIDraftText(`${headline}\n\`\`\`openui\nroot = View("Desk`, { cfg }),
    ).toBe(headline);
    expect(resolveMatrixOpenUIDraftText("```openui\nroot = View(", { cfg })).toBe("");
    for (const opener of ["`", "``", "```", "```open", "```openui", "```openui works"]) {
      expect(resolveMatrixOpenUIDraftText(`${headline}\n\n${opener}`, { cfg })).toBe(headline);
    }
    const code = `${headline}\n\`\`\`js\nconst a = 1;\n\`\``;
    expect(resolveMatrixOpenUIDraftText(code, { cfg })).toBe(code);
  });

  it("shows only the readable text once the view is complete", () => {
    expect(resolveMatrixOpenUIDraftText(`${headline}\n${fenced(program)}`, { cfg })).toBe(headline);
  });

  it("keeps ordinary drafts and views that cannot be lifted unchanged", () => {
    const oversized = `${headline}\n${fenced(largeProgram(17000))}`;
    expect(resolveMatrixOpenUIDraftText(headline, { cfg })).toBe(headline);
    expect(resolveMatrixOpenUIDraftText(oversized, { cfg })).toBe(oversized);
  });
});
