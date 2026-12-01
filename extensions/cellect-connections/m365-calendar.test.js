import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createM365MailTool } from "./m365-mail.js";

const alice = "alice@example.test",
  shared = "shared@example.test";
const input = {
  action: "calendar_create",
  operationId: "calendar_test_create_001",
  subject: "Calendar regression",
  startTime: "2026-12-15T18:00:00-05:00",
  endTime: "2026-12-15T20:00:00-05:00",
  location: "Test venue",
};
const json = (value) =>
  new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

async function fixture(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-calendar-"));
  try {
    const calls = [],
      state = { requester: alice, profile: alice, saved: null, reject: false, afterPost: null };
    const config = {
      m365Mail: {
        auditLog: path.join(dir, "audit.jsonl"),
        connections: {
          [alice]: { clientId: "client", tenantId: "tenant", tokenCachePath: "/alice/cache" },
        },
      },
    };
    const tool = createM365MailTool(
      {},
      { agentId: "cellect-fi-user" },
      {
        config,
        resolveRequester: async () => ({ email: state.requester }),
        graphToken: async (connection) => {
          assert.equal(connection.tokenCachePath, "/alice/cache");
          return "synthetic";
        },
        fetch: async (url, init = {}) => {
          calls.push({
            url,
            method: init.method ?? "GET",
            body: init.body && JSON.parse(init.body),
          });
          if (url.includes("/me?")) return json({ mail: state.profile });
          if (state.reject) return new Response("", { status: 403 });
          if (init.method === "POST") {
            state.saved = {
              ...JSON.parse(init.body),
              id: "calendar-event-id",
              attendees: [],
              isCancelled: false,
            };
            state.afterPost?.();
            return json(state.saved);
          }
          if (url.includes("calendarView"))
            return json({ value: [], "@odata.nextLink": "https://graph.microsoft.com/next" });
          if (url.includes("/calendars?"))
            return json({ value: [{ id: "calendar-id", name: "Calendar", canEdit: true }] });
          return json(state.saved);
        },
      },
    );
    await run({ tool, calls, state, dir });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("existing requester tool discovers calendars and creates exactly one verified personal appointment", async () => {
  await fixture(async ({ tool, calls, state }) => {
    assert.ok(tool.parameters.properties.action.enum.includes("calendar_create"));
    const listed = (await tool.execute("list", { action: "calendar_list" })).details;
    assert.equal(listed.calendars[0].name, "Calendar");
    const created = (await tool.execute("create", input)).details;
    assert.equal(created.verified, true);
    assert.equal(created.invitationsSent, false);
    assert.equal(state.saved.start.dateTime, "2026-12-15T23:00:00.000");
    assert.equal(state.saved.end.dateTime, "2026-12-16T01:00:00.000");
    assert.ok(!Object.hasOwn(calls.find((x) => x.method === "POST").body, "attendees"));
    assert.equal((await tool.execute("retry", input)).details.replayed, true);
    assert.equal(calls.filter((x) => x.method === "POST").length, 1);
    const saved = (
      await tool.execute("read", { action: "calendar_read", eventId: created.eventId })
    ).details;
    assert.equal(saved.eventId, created.eventId);
    await assert.rejects(
      tool.execute("changed", { ...input, subject: "Different" }),
      /different content/,
    );
  });
});

test("calendar view preserves offset instants, bounds results and reports pagination without following URLs", async () => {
  await fixture(async ({ tool, calls }) => {
    const result = (
      await tool.execute("events", { ...input, action: "calendar_events", maxResults: 3 })
    ).details;
    assert.equal(result.truncated, true);
    const url = new URL(calls.find((x) => x.url.includes("calendarView")).url);
    assert.equal(url.searchParams.get("startDateTime"), "2026-12-15T23:00:00.000Z");
    assert.equal(url.searchParams.get("$top"), "3");
    assert.ok(calls.every((x) => x.method === "GET"));
    for (const patch of [
      { startTime: "2026-12-15T18:00:00" },
      { startTime: "2026-02-30T18:00:00Z" },
      { endTime: "2026-12-15T17:00:00-05:00" },
      { calendarId: "calendar/id" },
    ]) {
      await assert.rejects(tool.execute("invalid", { ...input, ...patch }));
    }
    assert.ok(calls.every((x) => x.method === "GET"));
  });
});

test("calendar selection uses the requester connection and provider denial never borrows the target owner", async () => {
  await fixture(async ({ tool, calls, state }) => {
    state.reject = true;
    await assert.rejects(tool.execute("shared", { ...input, targetMailbox: shared }), /403/);
    assert.ok(calls.some((x) => x.url.includes("/users/shared%40example.test/calendar/events")));
    assert.equal(calls.filter((x) => x.method === "POST").length, 1);
    state.profile = "other@example.test";
    const before = calls.length;
    await assert.rejects(
      tool.execute("wrong-owner", { ...input, operationId: "calendar_other_owner_001" }),
      /different account/,
    );
    assert.equal(calls.length - before, 1);
  });
});

test("lost requester authority after create leaves pending custody and blocks a duplicate retry", async () => {
  await fixture(async ({ tool, calls, state }) => {
    state.afterPost = () => {
      state.requester = "other@example.test";
    };
    await assert.rejects(
      tool.execute("create", input),
      /not connected|requester or connection changed/,
    );
    state.requester = alice;
    await assert.rejects(
      tool.execute("retry", input),
      /calendar_read with eventId calendar-event-id/,
    );
    assert.equal(calls.filter((x) => x.method === "POST").length, 1);
  });
});

test("mismatched calendar readback remains uncertain and never reports a successful appointment", async () => {
  await fixture(async ({ tool, state, calls }) => {
    state.afterPost = () => {
      state.saved.subject = "Concurrent change";
    };
    await assert.rejects(tool.execute("create", input), /readback did not match/);
    await assert.rejects(
      tool.execute("retry", input),
      /calendar_read with eventId calendar-event-id/,
    );
    assert.equal(calls.filter((x) => x.method === "POST").length, 1);
  });
});
