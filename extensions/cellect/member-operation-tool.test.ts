import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAdminOperationTool,
  MEMBER_OPERATION_FLAVOR,
  resetShownDryRunsForTest,
} from "./admin-operation-tool.js";
import type { Delegation, ResolvedPluginConfig } from "./fi-delegation.js";
import type { ProvenRequester } from "./requester-proof.js";

const BASE = "https://fi.example.test/fi";
const ROOT = `${BASE}/api/a/operations`;
const fetchMock = vi.fn();
beforeEach(() => vi.stubGlobal("fetch", fetchMock));
afterEach(() => {
  fetchMock.mockReset();
  readArtifact.mockClear();
  resetShownDryRunsForTest();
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
const context = {
  assertInvocationCurrent: vi.fn(),
  sessionKey: "agent:cellect-fi-user:matrix:room-1",
} as unknown as OpenClawPluginToolContext<2>;
const readArtifact = vi.fn(async (artifactId: string) => ({
  bytes: new TextEncoder().encode('[{"costCode":"201","description":"Concrete","amount":1}]'),
  fileName: "rows.json",
  mimeType: "application/json",
  sha256: `sha-${artifactId}`,
}));
const tool = () =>
  createAdminOperationTool(
    context,
    () => undefined as ProvenRequester | undefined,
    async () => ({ delegation, config }),
    { ...MEMBER_OPERATION_FLAVOR, readArtifact },
  );
const ARTIFACT = "ga_00000000-0000-4000-8000-000000000001";
const fileRow = () => ({ ...row(), file: { maxBytes: 1024 } });
const posted = () => fetchMock.mock.calls.filter(([, init]) => init.method === "POST");
const execute = {
  action: "execute",
  operation: "build.budget.import",
  variant: "default",
  input: {},
};

describe("cellect_operation for the member agent", () => {
  it("is named cellect_operation and reads the shared, tier-checked catalog", async () => {
    fetchMock.mockResolvedValue(json({ ok: true, operations: [row()], nextOffset: null }));
    const t = tool();
    expect(t.name).toBe("cellect_operation");
    await t.execute("d", { action: "discover" });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`${ROOT}?`);
    expect(new Headers(fetchMock.mock.calls[0]![1].headers).get("authorization")).toBe(
      "Bearer aaa.bbb.ccc",
    );
  });

  it("executes only a variant Fi's catalog for this token offers, on the shared route, after a dry run", async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) =>
      init.method === "POST"
        ? json({ ok: true, result: {} })
        : json({ ok: true, operations: [row()], nextOffset: null }),
    );
    await tool().execute("d", { ...execute, dryRun: true });
    const result = await tool().execute("e", { ...execute, confirmApply: true });
    expect(String(fetchMock.mock.calls.at(-1)![0])).toBe(`${ROOT}/build.budget.import/default`);
    expect(result.details).toMatchObject({ dispatched: true, httpStatus: 200 });
  });

  it("an admin-tier verb is absent from the member catalog: nothing is dispatched and the hint says to tag an owner or admin", async () => {
    fetchMock.mockResolvedValue(json({ ok: true, operations: [], nextOffset: null }));
    const result = await tool().execute("x", { ...execute, operation: "book.ledger.post" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.details).toMatchObject({
      dispatched: false,
      hint: expect.stringMatching(/owner or admin/),
    });
  });

  it("adds the same hint when Fi refuses the call", async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === "POST"
        ? json({ error: "no", code: "forbidden" }, 403)
        : json({ ok: true, operations: [row()], nextOffset: null }),
    );
    const result = await tool().execute("r", { ...execute, dryRun: true });
    expect(result.details).toMatchObject({
      httpStatus: 403,
      hint: expect.stringMatching(/owner or admin/),
    });
  });

  it("applies a write only after a dry run of the same input and file in this session, once, with confirmApply", async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === "POST"
        ? json({ ok: true, result: {} })
        : json({ ok: true, operations: [fileRow()], nextOffset: null }),
    );
    const input = { project: "tower", label: "Rev 9", note: "why" };
    const call = { ...execute, input, artifactId: ARTIFACT, confirmApply: true };
    await expect(tool().execute("a1", call)).rejects.toThrow(/dryRun: true/);
    expect(posted()).toHaveLength(0);
    await tool().execute("a2", { ...call, confirmApply: undefined, dryRun: true });
    await expect(
      tool().execute("a3", { ...call, input: { ...input, label: "Other" } }),
    ).rejects.toThrow(/dryRun: true/);
    await expect(
      tool().execute("a4", { ...call, artifactId: ARTIFACT.replace(/1$/, "2") }),
    ).rejects.toThrow(/dryRun: true/);
    await expect(tool().execute("a4b", { ...call, confirmApply: undefined })).rejects.toThrow(
      /confirmApply/,
    );
    // Same input in another key order is the same input.
    await tool().execute("a5", {
      ...call,
      input: { note: "why", label: "Rev 9", project: "tower" },
    });
    expect(posted()).toHaveLength(2);
    // The apply consumed the dry run: a second apply needs a new one.
    await expect(tool().execute("a6", call)).rejects.toThrow(/dryRun: true/);
  });

  it("consumes the dry run even when the apply's outcome is unconfirmed", async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method !== "POST") return json({ ok: true, operations: [row()], nextOffset: null });
      if ((init.body as FormData).get("dryRun") === "true") return json({ ok: true, result: {} });
      throw new Error("network");
    });
    await tool().execute("u1", { ...execute, dryRun: true });
    const unconfirmed = await tool().execute("u2", { ...execute, confirmApply: true });
    expect(unconfirmed.details).toMatchObject({
      dispatched: true,
      recovery: { outcome: "unconfirmed" },
    });
    await expect(tool().execute("u3", { ...execute, confirmApply: true })).rejects.toThrow(
      /dryRun: true/,
    );
  });

  it("keeps dry runs per session and per requester, and gates nothing for a read", async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === "POST"
        ? json({ ok: true, result: {} })
        : json({ ok: true, operations: [row()], nextOffset: null }),
    );
    await tool().execute("s1", { ...execute, dryRun: true });
    const other = createAdminOperationTool(
      {
        ...context,
        sessionKey: "agent:cellect-fi-user:matrix:room-2",
      } as unknown as OpenClawPluginToolContext<2>,
      () => undefined as ProvenRequester | undefined,
      async () => ({ delegation, config }),
      { ...MEMBER_OPERATION_FLAVOR, readArtifact },
    );
    await expect(other.execute("s2", { ...execute, confirmApply: true })).rejects.toThrow(
      /dryRun: true/,
    );
    const noSession = createAdminOperationTool(
      { assertInvocationCurrent: vi.fn() } as unknown as OpenClawPluginToolContext<2>,
      () => undefined as ProvenRequester | undefined,
      async () => ({ delegation, config }),
      { ...MEMBER_OPERATION_FLAVOR, readArtifact },
    );
    await expect(noSession.execute("s3", { ...execute, dryRun: true })).rejects.toThrow(
      /no session/,
    );
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === "POST"
        ? json({ ok: true, result: {} })
        : json({ ok: true, operations: [{ ...row(), mutates: false }], nextOffset: null }),
    );
    const read = await tool().execute("s4", execute);
    expect(read.details).toMatchObject({ dispatched: true, httpStatus: 200 });
  });

  it("leaves the administrator's tool without artifactId or confirmApply", () => {
    const admin = createAdminOperationTool(
      context,
      () => undefined as ProvenRequester | undefined,
      async () => ({ delegation, config }),
    );
    const executeBranch = (admin.parameters as { anyOf: { properties: Record<string, unknown> }[] })
      .anyOf[1]!;
    expect(Object.keys(executeBranch.properties).sort()).toEqual([
      "action",
      "dryRun",
      "input",
      "operation",
      "variant",
    ]);
  });

  it("sends a registered artifact as the variant's file, never a path, within the variant's byte limit", async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === "POST"
        ? json({ ok: true, result: {} })
        : json({ ok: true, operations: [fileRow()], nextOffset: null }),
    );
    await tool().execute("f1", {
      ...execute,
      input: { project: "tower" },
      artifactId: ARTIFACT,
      dryRun: true,
    });
    expect(readArtifact).toHaveBeenCalledWith(ARTIFACT);
    const form = posted()[0]![1].body as FormData;
    expect(form.get("dryRun")).toBe("true");
    expect(JSON.parse(String(form.get("input")))).toEqual({ project: "tower" });
    expect((form.get("file") as File).name).toBe("rows.json");
    readArtifact.mockResolvedValueOnce({
      bytes: new Uint8Array(2048),
      fileName: "big.xlsx",
      mimeType: undefined as never,
      sha256: "x",
    });
    await expect(
      tool().execute("f2", { ...execute, input: {}, artifactId: ARTIFACT, dryRun: true }),
    ).rejects.toThrow(/byte limit/);
    expect(posted()).toHaveLength(1);
  });

  it("refuses an artifact for a variant that takes no file, and lists attachment variants as supported", async () => {
    fetchMock.mockResolvedValue(json({ ok: true, operations: [row()], nextOffset: null }));
    await expect(
      tool().execute("n1", { ...execute, artifactId: ARTIFACT, dryRun: true }),
    ).rejects.toThrow(/takes no file/);
    expect(readArtifact).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(json({ ok: true, operations: [fileRow()], nextOffset: null }));
    const listed = await tool().execute("n2", { action: "discover" });
    expect(listed.details).toMatchObject({
      typedExecution: [{ operation: "build.budget.import", supported: true, file: "artifactId" }],
    });
  });
});
