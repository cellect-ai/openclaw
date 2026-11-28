import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exchange } from "./fi-delegation.js";
import { newGrantWaitBudget, postReviewGrant } from "./review-grant-retry.js";

const delays = vi.hoisted(() => [] as number[]);
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => {
    delays.push(ms);
  },
}));

const fetchMock = vi.fn();
beforeEach(() => {
  delays.length = 0;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("TEST_BROKER_TOKEN", "broker-token");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const limited = (retryAfter?: string) =>
  new Response("{}", { status: 429, headers: retryAfter ? { "retry-after": retryAfter } : {} });
const post = (budget = newGrantWaitBudget(), assertCurrent = vi.fn(), signal?: AbortSignal) =>
  postReviewGrant("https://fi.example.test/g", "b", "{}", assertCurrent, budget, signal);

describe("postReviewGrant", () => {
  it("waits for retry-after and succeeds", async () => {
    fetchMock.mockResolvedValueOnce(limited("2")).mockResolvedValueOnce(new Response("{}"));
    expect((await post()).status).toBe(200);
    expect(delays).toEqual([2000]);
  });

  it("makes at most two retries and returns the last 429", async () => {
    fetchMock.mockImplementation(async () => limited("1"));
    expect((await post()).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([1000, 1000]);
  });

  it("returns the 429 at once when retry-after exceeds the cap", async () => {
    fetchMock.mockResolvedValue(limited("6"));
    expect((await post()).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it("shares one budget across calls and returns the 429 when it is spent", async () => {
    const budget = newGrantWaitBudget();
    fetchMock.mockResolvedValueOnce(limited("4")).mockResolvedValueOnce(new Response("{}"));
    await post(budget);
    fetchMock.mockResolvedValue(limited("2"));
    expect((await post(budget)).status).toBe(429);
    expect(delays).toEqual([4000]);
    expect(budget.remainingMs).toBe(1000);
  });

  it.each(["0", "-3", "1.5", "soon", "Wed, 21 Oct 2026 07:28:00 GMT", undefined])(
    "treats retry-after %s as one second",
    async (value) => {
      fetchMock.mockResolvedValueOnce(limited(value)).mockResolvedValueOnce(new Response("{}"));
      await post();
      expect(delays).toEqual([1000]);
    },
  );

  it("cancels the discarded 429 body", async () => {
    const cancel = vi.fn(async () => undefined);
    fetchMock
      .mockResolvedValueOnce({ status: 429, headers: new Headers(), body: { cancel } })
      .mockResolvedValueOnce(new Response("{}"));
    await post();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("stops when the invocation is no longer current", async () => {
    fetchMock.mockResolvedValue(limited("1"));
    let calls = 0;
    const current = vi.fn(() => {
      if (++calls >= 2) throw new Error("invocation superseded");
    });
    await expect(post(newGrantWaitBudget(), current)).rejects.toThrow("invocation superseded");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("passes the abort signal to the wait", async () => {
    const signal = new AbortController().signal;
    const sleep = vi.fn(async () => undefined);
    fetchMock.mockResolvedValueOnce(limited("1")).mockResolvedValueOnce(new Response("{}"));
    await postReviewGrant("u", "b", "{}", vi.fn(), newGrantWaitBudget(), signal, sleep);
    expect(sleep).toHaveBeenCalledWith(1000, signal);
  });
});

describe("review grant exchange", () => {
  it("fails with the same message after the bounded retries", async () => {
    const config = {
      plugins: {
        entries: {
          "fi-user": {
            config: {
              baseUrl: "https://fi.example.test",
              brokerTokenEnv: "TEST_BROKER_TOKEN",
              tenantOrgId: "org-a",
            },
          },
        },
      },
    };
    const api = {
      config,
      runtime: { config: { current: () => config } },
    } as unknown as OpenClawPluginApi;
    fetchMock.mockImplementation(async () => limited("1"));
    await expect(
      exchange(api, {
        agentId: "cellect-fi-user",
        runId: "review-run",
        sessionKey: `agent:cellect-fi-user:hook:fi-review:${"b".repeat(40)}`,
        hookRequesterAttestation: `pra:review-job:${"a".repeat(43)}`,
        assertInvocationCurrent: vi.fn(),
      } as OpenClawPluginToolContext),
    ).rejects.toThrow("Personal review authority is unavailable (429)");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([1000, 1000]);
  });
});
