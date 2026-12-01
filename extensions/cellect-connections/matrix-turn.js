// The Fi-user plugin owns admission. Keep only its exact captured capability;
// never reconstruct a voice source from session strings or requester arguments.
const TURN = Symbol("fi-admitted-turn");
const SIGNAL = Symbol("requester-call-signal");
const NATIVE_CURRENT = Symbol("native-invocation-current");

export function captureMatrixTurn(api, context) {
  if (context.messageChannel !== "matrix" || !context.runId) return context;
  const runtime = api.runtime?.channel?.runtimeContexts?.get?.({
    channelId: "matrix",
    capability: "fi-admitted-turn",
  });
  if (runtime?.protocol !== "fi-matrix-turn-v1") return context;
  const turn = runtime.capture(context);
  return { ...context, [TURN]: turn };
}

export function matrixTurn(context) {
  return context[TURN];
}
export function invocationSignal(context) {
  return context[SIGNAL];
}
export function nativeInvocationGuard(context) {
  return Object.hasOwn(context, NATIVE_CURRENT)
    ? context[NATIVE_CURRENT]
    : context.assertInvocationCurrent;
}

export function requesterInvocation(context, signal) {
  const turn = matrixTurn(context);
  const assertCurrent = () => {
    signal?.throwIfAborted();
    context.assertInvocationCurrent?.();
    turn?.assertCurrent();
  };
  assertCurrent();
  return {
    ...context,
    [SIGNAL]: signal,
    [NATIVE_CURRENT]: nativeInvocationGuard(context),
    assertInvocationCurrent: assertCurrent,
  };
}

// Final synchronous effect guard, including token refresh and upload dispatch.
export function requesterFetch(context, fetchImpl) {
  return (url, init = {}) => {
    context.assertInvocationCurrent?.();
    const signals = [init.signal, invocationSignal(context)].filter(Boolean);
    return fetchImpl(url, {
      ...init,
      ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
    });
  };
}

export function guardRequesterTool(tool, context) {
  return {
    ...tool,
    async execute(...args) {
      const invocation = requesterInvocation(context, args[2]);
      const result = await tool.execute(...args);
      invocation.assertInvocationCurrent();
      return result;
    },
  };
}
