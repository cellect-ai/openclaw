import { expect, it, vi } from "vitest";
import {
  readMatrixPluginToolInvocation,
  withPluginToolInvocationContext,
} from "./tool-invocation-context.js";

it("isolates concurrent Matrix invocations and retires retained assertions", async () => {
  const assertCurrent = vi.fn();
  const host = { messageChannel: "matrix", runId: "first", assertInvocationCurrent: assertCurrent };
  const first = withPluginToolInvocationContext("mail", host, async () => {
    await Promise.resolve();
    expect(readMatrixPluginToolInvocation("other")).toBeUndefined();
    const context = readMatrixPluginToolInvocation("mail");
    expect(context?.runId).toBe("first");
    context?.assertInvocationCurrent?.();
    await withPluginToolInvocationContext("mail", undefined, async () => {
      expect(readMatrixPluginToolInvocation("mail")).toBeUndefined();
    });
    expect(readMatrixPluginToolInvocation("mail")).toBe(context);
    return context;
  });
  const second = withPluginToolInvocationContext("mail", { ...host, runId: "second" }, async () => {
    await Promise.resolve();
    expect(readMatrixPluginToolInvocation("mail")?.runId).toBe("second");
  });
  const [retained] = await Promise.all([first, second]);
  expect(assertCurrent).toHaveBeenCalledOnce();
  expect(readMatrixPluginToolInvocation("mail")).toBeUndefined();
  expect(() => retained?.assertInvocationCurrent?.()).toThrow("no longer current");
});
