// Matrix session projection public registration surface.
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-entry-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { markMatrixLetMeKnowAnswer } from "./src/matrix/let-me-know-runs.js";
import { projectionFailure } from "./src/matrix/projection-error.js";
import { readMatrixProjectionInventoryRevision } from "./src/matrix/projection-inventory-revision.js";
import type { CoreConfig } from "./src/types.js";

const loadSessionProjectionModule = createLazyRuntimeModule(
  () => import("./src/matrix/session-projection.js"),
);

export function registerMatrixSessionProjection(api: OpenClawPluginApi): void {
  api.registerGatewayMethod(
    "matrix.sessionProjection.replay",
    async ({ params, respond }) => {
      try {
        const { replayMatrixProjectionPublication } = await import("./src/matrix/delivery-plan.js");
        respond(
          true,
          await replayMatrixProjectionPublication(
            (api.runtime.config?.current?.() ?? api.config) as CoreConfig,
            params ?? {},
          ),
        );
      } catch (error) {
        const failure = projectionFailure(error);
        respond(false, failure.payload, failure.error);
      }
    },
    { scope: "operator.admin" },
  );
  api.registerGatewayMethod(
    "matrix.sessionProjection.bootstrap",
    async ({ params, respond }) => {
      try {
        const { bootstrapMatrixSessionProjection } =
          await import("./src/matrix/projection-bootstrap.js");
        respond(
          true,
          await bootstrapMatrixSessionProjection(
            (api.runtime.config?.current?.() ?? api.config) as CoreConfig,
            params ?? {},
          ),
        );
      } catch (error) {
        const failure = projectionFailure(error);
        respond(false, failure.payload, failure.error);
      }
    },
    { scope: "operator.admin" },
  );
  api.registerGatewayMethod(
    "matrix.sessionProjection.relate",
    async ({ params, respond }) => {
      // Fi seats a bot of this gateway in a room another gateway created.
      try {
        const [{ relateMatrixProjectionCanonical }, { withResolvedMatrixSendClient }] =
          await Promise.all([
            import("./src/matrix/projection-execution.js"),
            import("./src/matrix/send/client.js"),
          ]);
        const cfg = (api.runtime.config?.current?.() ?? api.config) as CoreConfig;
        const accountId = typeof params?.accountId === "string" ? params.accountId.trim() : "";
        if (!accountId) {
          throw new Error("Invalid accountId");
        }
        respond(
          true,
          await withResolvedMatrixSendClient({ cfg, accountId }, (client) =>
            relateMatrixProjectionCanonical({
              core: api.runtime,
              cfg,
              client,
              request: params ?? {},
            }),
          ),
        );
      } catch (error) {
        const failure = projectionFailure(error);
        respond(false, failure.payload, failure.error);
      }
    },
    { scope: "operator.admin" },
  );
  let lifecycle: { ready: Promise<void>; stop: () => Promise<void> } | undefined;
  let stopSourceReceipts: (() => void) | undefined;
  let prepareSourceResult:
    | typeof import("./src/matrix/projection-source-result.js").prepareMatrixSourceResult
    | undefined;
  api.registerService({
    id: "matrix-projection-lifecycle",
    async start() {
      const { startMatrixProjectionLifecycle } =
        await import("./src/matrix/projection-lifecycle.js");
      const sourceResults = await import("./src/matrix/projection-source-result.js");
      await lifecycle?.stop();
      stopSourceReceipts?.();
      prepareSourceResult = sourceResults.prepareMatrixSourceResult;
      stopSourceReceipts = sourceResults.startMatrixSourceResultReceipts(api.runtime);
      // Install the synchronous hold entry point before native runs can start.
      lifecycle = startMatrixProjectionLifecycle(api);
      await lifecycle.ready;
      // A failed start stops the service, and with it every room's run results.
      // Replay keeps each unresolved reference durable for the next start.
      await sourceResults.reconcileMatrixNativeFinalResults(api.runtime).catch((error: unknown) => {
        api.logger.warn(
          `matrix: native final receipt replay left references unresolved: ${formatErrorMessage(error)}`,
        );
      });
    },
    async stop() {
      await lifecycle?.stop();
      lifecycle = undefined;
      prepareSourceResult = undefined;
      stopSourceReceipts?.();
      stopSourceReceipts = undefined;
    },
  });
  api.registerGatewayMethod(
    "matrix.sessionProjection.status",
    async ({ params, respond }) => {
      try {
        const { getMatrixProjectionStatus } = await import("./src/matrix/projection-source.js");
        const roomId = typeof params?.roomId === "string" ? params.roomId.trim() : "";
        const accountId =
          typeof params?.accountId === "string" ? params.accountId.trim() : undefined;
        respond(true, getMatrixProjectionStatus(roomId, accountId));
      } catch (error) {
        const failure = projectionFailure(error);
        respond(false, failure.payload, failure.error);
      }
    },
    { scope: "operator.admin" },
  );
  api.registerGatewayMethod(
    "matrix.sessionProjection.plan",
    async ({ params, respond }) => {
      // Dry run only: reads the projection thread, never writes to it.
      try {
        const { planMatrixProjectionRoom } =
          await import("./src/matrix/session-projection-snapshot.js");
        respond(
          true,
          await planMatrixProjectionRoom({
            cfg: (api.runtime.config?.current?.() ?? api.config) as CoreConfig,
            roomId: params?.roomId,
            accountId: params?.accountId,
            sourceSnapshot: params?.sourceSnapshot,
          }),
        );
      } catch (error) {
        const failure = projectionFailure(error);
        respond(false, failure.payload, failure.error);
      }
    },
    { scope: "operator.admin" },
  );
  api.registerGatewayMethod(
    "matrix.sessionProjection.registryBackfill",
    async ({ params, respond }) => {
      // Writes the room's current mapping to the source registry only; never Matrix.
      try {
        const { backfillMatrixProjectionRegistry } =
          await import("./src/matrix/session-projection-snapshot.js");
        respond(
          true,
          await backfillMatrixProjectionRegistry({
            cfg: (api.runtime.config?.current?.() ?? api.config) as CoreConfig,
            roomId: params?.roomId,
            accountId: params?.accountId,
            archived: params?.archived,
          }),
        );
      } catch (error) {
        const failure = projectionFailure(error);
        respond(false, failure.payload, failure.error);
      }
    },
    { scope: "operator.admin" },
  );
  // Minimal plugin hosts (lifecycle tests, tooling) may omit channel runtime contexts.
  api.runtime.channel?.runtimeContexts?.register({
    channelId: "matrix",
    capability: "session-read-projections",
    context: {
      revision: readMatrixProjectionInventoryRevision,
      list: async () => {
        const { listReadOnlyMatrixSessionProjections } = await loadSessionProjectionModule();
        return listReadOnlyMatrixSessionProjections();
      },
      // Structural dry run (no source snapshot): the periodic repair lane uses
      // it to decide whether a bound room needs a full-snapshot refresh.
      plan: async (roomId: string) => {
        const { planMatrixProjectionRoom } =
          await import("./src/matrix/session-projection-snapshot.js");
        // The same read keeps the source registry current: it PUTs only when
        // the room's mapping changed or its last PUT failed (never on error).
        const result = await planMatrixProjectionRoom({
          cfg: (api.runtime.config?.current?.() ?? api.config) as CoreConfig,
          roomId,
          syncRegistry: true,
        });
        return {
          converged: result.converged,
          invariantsOk: result.invariants.every((verdict) => verdict.ok),
          ...(result.hasHumanMember === undefined ? {} : { hasHumanMember: result.hasHumanMember }),
          ...(result.nativeActivity ? { nativeActivity: result.nativeActivity } : {}),
        };
      },
    },
  });
  const runInBackground = (operation: string, task: Promise<void>) => {
    // Mirroring is secondary delivery. A slow or unavailable Matrix server
    // must never delay the originating channel's message or assistant answer.
    void task.catch((error: unknown) => {
      api.logger.warn(
        `matrix: session projection ${operation} failed: ${formatErrorMessage(error)}`,
      );
    });
  };

  api.registerGatewayMethod(
    "matrix.sessionProjection.inspect",
    async (options) => {
      const { handleMatrixSessionProjectionInspect } = await loadSessionProjectionModule();
      handleMatrixSessionProjectionInspect(options);
    },
    { scope: "operator.admin" },
  );

  api.registerGatewayMethod(
    "matrix.sessionProjection.rebaseHistory",
    async (options) => {
      const { handleMatrixSessionProjectionRebase } = await loadSessionProjectionModule();
      await handleMatrixSessionProjectionRebase(options);
    },
    { scope: "operator.admin" },
  );
  api.registerGatewayMethod(
    "matrix.sessionProjection.create",
    async (options) => {
      const { handleMatrixSessionProjectionCreate } = await loadSessionProjectionModule();
      await handleMatrixSessionProjectionCreate(options, api.runtime.channel);
    },
    { scope: "operator.admin" },
  );

  api.on("message_received", async (event, context) => {
    const { handleMatrixSessionProjectionMessageReceived } = await loadSessionProjectionModule();
    runInBackground(
      "user-message",
      handleMatrixSessionProjectionMessageReceived(
        event,
        context,
        (api.runtime.config?.current?.() ?? api.config) as CoreConfig,
      ),
    );
  });

  api.on("reply_payload_sending", async (event, context) => {
    if (prepareSourceResult) {
      await prepareSourceResult(event);
    } else {
      // Minimal tooling hosts have no active native lifecycle transport.
      const { prepareMatrixSourceResult } =
        await import("./src/matrix/projection-source-result.js");
      await prepareMatrixSourceResult(event);
    }
    const { handleMatrixSessionProjectionReplyPayloadSending } =
      await loadSessionProjectionModule();
    runInBackground(
      "assistant-reply",
      handleMatrixSessionProjectionReplyPayloadSending(
        event,
        context,
        (api.runtime.config?.current?.() ?? api.config) as CoreConfig,
      ),
    );
    // A queued follow-up's answer reaches Matrix here, not through its turn's dispatcher.
    return markMatrixLetMeKnowAnswer(event, context);
  });
}
