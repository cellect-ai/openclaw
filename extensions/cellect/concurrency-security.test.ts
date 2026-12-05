import { afterEach, describe, expect, it } from "vitest";
import {
  parseMatrixAccountEnvironments,
  releaseWebchatContextForRun,
  rememberWebchatContext,
  snapshotWebchatContextForRun,
  webchatContextToken,
} from "./webchat-context.js";

describe("webchat context per-run isolation & env map caching", () => {
  const originalEnv = process.env.FI_THREADS_ENV_BY_ACCOUNT;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.FI_THREADS_ENV_BY_ACCOUNT;
    } else {
      process.env.FI_THREADS_ENV_BY_ACCOUNT = originalEnv;
    }
    releaseWebchatContextForRun("run-a");
    releaseWebchatContextForRun("run-b");
  });

  it("isolates an active run's webchat context token when another user sends on the same session", () => {
    const sessionKey = "agent:cellect-fi-user:webchat:shared-room";
    const tokenA = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.sigA";
    const tokenB = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJib2IifQ.sigB";

    rememberWebchatContext(sessionKey, JSON.stringify({ type: "fi_context", token: tokenA }));
    snapshotWebchatContextForRun("run-a", sessionKey);

    // Concurrent user B overwrites session-level token while run-a is still executing.
    rememberWebchatContext(sessionKey, JSON.stringify({ type: "fi_context", token: tokenB }));
    snapshotWebchatContextForRun("run-b", sessionKey);

    // Active run-a still resolves Alice's token; run-b resolves Bob's token.
    expect(webchatContextToken(sessionKey, "run-a")).toBe(tokenA);
    expect(webchatContextToken(sessionKey, "run-b")).toBe(tokenB);

    releaseWebchatContextForRun("run-a");
    expect(webchatContextToken(sessionKey, "run-a")).toBe(tokenB);
  });

  it("caches parsed FI_THREADS_ENV_BY_ACCOUNT and updates immediately when env changes", () => {
    process.env.FI_THREADS_ENV_BY_ACCOUNT = JSON.stringify({ shapeadminprod: "prod" });
    const first = parseMatrixAccountEnvironments();
    const second = parseMatrixAccountEnvironments();
    expect(first).toBe(second);
    expect(first).toEqual({ shapeadminprod: "prod" });

    process.env.FI_THREADS_ENV_BY_ACCOUNT = JSON.stringify({ shapeadminprod: "dev" });
    expect(parseMatrixAccountEnvironments()).toEqual({ shapeadminprod: "dev" });
  });
});
