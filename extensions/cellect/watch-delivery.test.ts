import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveAgentWatchDelivery } from "./watch-delivery.js";

const input = {
  watchAttestation: `fwa:watch-job:${"B".repeat(43)}`,
  childSessionKey: `hook:fi-watch:${"a".repeat(40)}`,
};
const routing = {
  baseUrl: "https://fi.example.test/fi/",
  brokerTokenEnv: "synthetic-private-token",
  tenantOrgId: "org-a",
};
const resolved = {
  ok: true,
  user: { email: "owner@example.test" },
  requester: { channel: "watch", email: "owner@example.test" },
};
const fetchMock = vi.fn<typeof fetch>();
const config = (raw: Record<string, unknown> = routing) =>
  ({ plugins: { entries: { cellect: { config: raw } } } }) as OpenClawConfig;
const refused = () => new Response("Forbidden", { status: 403 });
const body = (call: number) => JSON.parse(fetchMock.mock.calls[call]![1]!.body as string);

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockResolvedValue(new Response(JSON.stringify(resolved)));
});
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

it("asks Fi's resolve route with the receipt and session, never as an ordinary requester", async () => {
  await expect(resolveAgentWatchDelivery(config(), input)).resolves.toEqual({
    ownerEmail: "owner@example.test",
    agentId: "cellect-fi-user",
  });
  const [url, request] = fetchMock.mock.calls[0]!;
  expect(url).toBe("https://fi.example.test/fi/api/openclaw-user-delegation/resolve");
  expect(request).toMatchObject({
    method: "POST",
    headers: { authorization: "Bearer synthetic-private-token" },
    cache: "no-store",
  });
  expect(body(0)).toEqual({
    agentId: "cellect-fi-user",
    watchAttestation: input.watchAttestation,
    sessionKey: input.childSessionKey,
  });
});

it("finds the admin wake when Fi refuses the user tier for that receipt", async () => {
  fetchMock.mockResolvedValueOnce(refused());
  await expect(resolveAgentWatchDelivery(config(), input)).resolves.toMatchObject({
    agentId: "cellect-fi-admin",
  });
  expect(body(1).agentId).toBe("cellect-fi-admin");
});

it("asks only the tier an agent-scoped session key names", async () => {
  fetchMock.mockResolvedValueOnce(refused());
  const keyed = { ...input, childSessionKey: `agent:cellect-fi-admin:${input.childSessionKey}` };
  await expect(resolveAgentWatchDelivery(config(), keyed)).rejects.toThrow(
    "watch_delivery_forbidden",
  );
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(body(0).agentId).toBe("cellect-fi-admin");
});

it.each([
  ["both tiers refuse", () => fetchMock.mockImplementation(async () => refused())],
  ["no member", () => fetchMock.mockResolvedValue(new Response("Not found", { status: 404 }))],
  [
    "an ordinary requester answer",
    () =>
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            ...resolved,
            requester: { channel: "matrix", email: "owner@example.test" },
          }),
        ),
      ),
  ],
  [
    "mismatched emails",
    () =>
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            ...resolved,
            requester: { channel: "watch", email: "other@example.test" },
          }),
        ),
      ),
  ],
  ["a non-JSON body", () => fetchMock.mockResolvedValue(new Response("ok"))],
])("fails closed on %s", async (_name, arrange) => {
  arrange();
  await expect(resolveAgentWatchDelivery(config(), input)).rejects.toThrow(
    "watch_delivery_forbidden",
  );
});

it("stops at a non-refusal error without asking the other tier", async () => {
  fetchMock.mockResolvedValue(new Response("Too many", { status: 429 }));
  await expect(resolveAgentWatchDelivery(config(), input)).rejects.toThrow(
    "watch_delivery_forbidden",
  );
  expect(fetchMock).toHaveBeenCalledOnce();
});

it.each([
  { ...routing, baseUrl: "" },
  { ...routing, brokerTokenEnv: "" },
  { ...routing, tenantOrgId: undefined },
  { ...routing, operatorAgentId: "cellect-operator" },
])("refuses without private tenant routing: %j", async (raw) => {
  await expect(resolveAgentWatchDelivery(config(raw), input)).rejects.toThrow(
    "watch_delivery_unavailable",
  );
  expect(fetchMock).not.toHaveBeenCalled();
});
