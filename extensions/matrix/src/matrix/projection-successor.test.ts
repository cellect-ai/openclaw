import { describe, expect, it } from "vitest";
import { ProjectionError } from "./projection-error.js";
import { slackDirectSuccessor } from "./projection-successor.js";

const roomId = "!mEJ81kI6du0NlWqQoN:matrix.cellect.ai";
const root = "$5_A91cgC95QcHDTwVPcIWMZ91XnI5UVP3_uZB7BrcV8";
const sessionKey = "agent:cellect-fi-admin:slack:direct:u0ad36fdhfc";
const source = {
  provider: "slack",
  workspaceId: "T123",
  channelId: "D0B8FEU7H6D",
  rootMessageId: sessionKey,
  peerSenderId: "U0AD36FDHFC",
};

describe("slack direct projection successor", () => {
  it("keeps the accepted thread root and moves only the account", () => {
    expect(slackDirectSuccessor({
      predecessorBindingId: `fiuserprod:${roomId}:${root}`,
      roomId,
      threadRootEventId: root,
      accountId: "shapeuserprod",
      targetSessionKey: sessionKey,
      externalSource: source,
    })).toEqual({
      bindingId: `shapeuserprod:${roomId}:${root}`,
      predecessorBindingId: `fiuserprod:${roomId}:${root}`,
      accountId: "shapeuserprod",
      roomId,
      threadRootEventId: root,
      peerSenderId: "U0AD36FDHFC",
    });
  });

  it("refuses a new root, the same account, a channel thread, and the operator agent", () => {
    const base = {
      predecessorBindingId: `fiuserprod:${roomId}:${root}`,
      roomId,
      threadRootEventId: root,
      accountId: "shapeuserprod",
      targetSessionKey: sessionKey,
      externalSource: source,
    };
    for (const input of [
      { ...base, threadRootEventId: "$other" },
      { ...base, accountId: "fiuserprod" },
      { ...base, predecessorBindingId: `shapeuserprod:${roomId}:${root}` },
      { ...base, targetSessionKey: "agent:cellect-main:slack:direct:u0ad36fdhfc" },
      { ...base, targetSessionKey: "agent:cellect-fi-admin:slack:channel:c0:thread:1.000001" },
      { ...base, externalSource: { ...source, channelId: "C0AD5780BSQ" } },
      { ...base, externalSource: { ...source, rootMessageId: "other" } },
    ]) {
      expect(() => slackDirectSuccessor(input)).toThrow(ProjectionError);
    }
  });
});
