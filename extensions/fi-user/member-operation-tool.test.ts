import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminOperationTool, MEMBER_OPERATION_FLAVOR } from "./admin-operation-tool.js";
import type { ProvenRequester } from "./requester-proof.js";
import type { Delegation, ResolvedPluginConfig } from "./fi-delegation.js";

const BASE = "https://fi.example.test/fi";
const ROOT = `${BASE}/api/a/operations`;
const fetchMock = vi.fn();
beforeEach(() => vi.stubGlobal("fetch", fetchMock));
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const row = (variant = "default") => ({
  operation: "build.budget.import",
  variant,
  command: "cellect fi build budget import",
  description: "Import",
  mutates: true,
  file: null,
  inputFiles: {},
  localFiles: [],
  outputFiles: [],
  requiredOutputs: [],
});
const delegation = {
  user: { email: "member@example.test", orgSlug: "a", role: "member" },
  gmail: { enabled: false, mailbox: null },
  fi: { token: "aaa.bbb.ccc", expiresAt: Math.floor(Date.now() / 1000) + 600 },
} as Delegation;
const config = { baseUrl: BASE } as ResolvedPluginConfig;
const context = { assertInvocationCurrent: vi.fn() } as unknown as OpenClawPluginToolContext<2>;
const tool = () =>
  createAdminOperationTool(
    context,
    () => undefined as ProvenRequester | undefined,
    async () => ({ delegation, config }),
    MEMBER_OPERATION_FLAVOR,
  );
const execute = { action: "execute", operation: "build.budget.import", variant: "default", input: {} };

describe("cellect_operation for the member agent", () => {
  it("is named cellect_operation and reads the shared, tier-checked catalog", async () => {
    fetchMock.mockResolvedValue(json({ ok: true, operations: [row()], nextOffset: null }));
    const t = tool();
    expect(t.name).toBe("cellect_operation");
    await t.execute("d", { action: "discover" });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`${ROOT}?`);
    expect(new Headers(fetchMock.mock.calls[0]![1].headers).get("authorization")).toBe("Bearer aaa.bbb.ccc");
  });

  it("executes only a variant Fi's catalog for this token offers, on the shared route", async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) =>
      init.method === "POST" ? json({ ok: true, result: {} }) : json({ ok: true, operations: [row()], nextOffset: null }));
    const result = await tool().execute("e", execute);
    expect(String(fetchMock.mock.calls.at(-1)![0])).toBe(`${ROOT}/build.budget.import/default`);
    expect(result.details).toMatchObject({ dispatched: true, httpStatus: 200 });
  });

  it("an admin-tier verb is absent from the member catalog: nothing is dispatched and the hint says to tag an owner or admin", async () => {
    fetchMock.mockResolvedValue(json({ ok: true, operations: [], nextOffset: null }));
    const result = await tool().execute("x", { ...execute, operation: "book.ledger.post" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.details).toMatchObject({ dispatched: false, hint: expect.stringMatching(/owner or admin/) });
  });

  it("adds the same hint when Fi refuses the call", async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === "POST" ? json({ error: "no", code: "forbidden" }, 403) : json({ ok: true, operations: [row()], nextOffset: null }));
    const result = await tool().execute("r", execute);
    expect(result.details).toMatchObject({ httpStatus: 403, hint: expect.stringMatching(/owner or admin/) });
  });
});
