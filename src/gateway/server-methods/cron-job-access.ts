import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  GatewayErrorDetailCodes,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveCronAuthenticatedChannelRequester } from "../../cron/tools-allow-provenance.js";
import type { CronJob, CronJobPatch } from "../../cron/types.js";
import {
  createAgentDatabaseAdmissionErrorShape,
  readAgentDatabaseAdmissionRefusal,
} from "../../state/agent-database-admission.js";
import { assertActiveAgentRuntimeAuthority } from "./agent-runtime-authority.js";
import {
  cronJobMatchesCallerScope,
  readCronCallerScope,
  type CronCallerScope,
} from "./cron-caller-scope.js";
import {
  createCronSessionVisibility,
  cronJobIsVisible,
  cronJobVisibilityTarget,
} from "./cron-visibility.js";
import type { GatewayRequestHandler, GatewayRequestHandlerOptions, RespondFn } from "./types.js";
import { defineValidatedGatewayHandler, type Validator } from "./validation.js";

type CronJobIdParams = { id?: string; jobId?: string };

export function isLegacyCreatorPromptUpdate(
  job: CronJob,
  patch: CronJobPatch,
  callerScope: CronCallerScope | undefined,
): boolean {
  // A prompt edit keeps the legacy execution policy; it cannot establish new
  // authority or transfer management to another session/account.
  return (
    callerScope?.sessionKey !== undefined &&
    job.owner?.sessionKey === callerScope.sessionKey &&
    job.owner?.accountId === callerScope.accountId &&
    job.scheduledToolPolicy === undefined &&
    job.payload.kind === "agentTurn" &&
    patch.payload !== undefined &&
    (patch.payload.kind === undefined || patch.payload.kind === "agentTurn") &&
    Object.keys(patch).every((key) => key === "payload") &&
    Object.keys(patch.payload).every((key) => key === "kind" || key === "message")
  );
}

/**
 * A job acts as the person who created it. Running or editing it from another
 * verified sender would borrow that person's Fi access, so an agent turn that
 * holds no management authority must be that same sender. Operator and Control
 * UI callers carry no agent identity and are not asked, and a job's own
 * scheduled run may run itself. Jobs with no stored creator have nothing to
 * protect and are unchanged.
 */
export function cronJobRequesterRefusal(
  job: CronJob,
  callerScope: CronCallerScope | undefined,
): string | undefined {
  const creator = resolveCronAuthenticatedChannelRequester(job);
  if (!creator || !callerScope || callerScope.manageAll || callerScope.currentJobId === job.id) {
    return undefined;
  }
  const caller = callerScope.toolsAllowProvenance?.channelRequester;
  return caller &&
    caller.channel === creator.channel &&
    caller.accountId === creator.accountId &&
    caller.senderId === creator.senderId
    ? undefined
    : "this automation acts as the person who created it; only they can run or change it from a chat. Ask an administrator to use the Automations page, or create your own.";
}

export function respondRefusedCronAgent(agentId: string | undefined, respond: RespondFn): boolean {
  const refusal = agentId ? readAgentDatabaseAdmissionRefusal(agentId) : undefined;
  if (!refusal) {
    return false;
  }
  respond(false, undefined, createAgentDatabaseAdmissionErrorShape(refusal));
  return true;
}

export function assertCronReadCurrent(
  options: Pick<
    GatewayRequestHandlerOptions,
    "client" | "context" | "signal" | "hasCurrentClientAuthority"
  >,
) {
  options.signal?.throwIfAborted();
  if (options.hasCurrentClientAuthority?.() === false) {
    throw new Error("Cron history authority closed");
  }
  assertActiveAgentRuntimeAuthority(options.client, options.context);
}

export function resolveCronJobId(params: CronJobIdParams): string | undefined {
  // Exact store lookups; clipboard/UI padding must not fake "id not found".
  return normalizeOptionalString(params.id ?? params.jobId);
}

export function respondInvalidCronParams(respond: RespondFn, method: string, reason: string): void {
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, `invalid ${method} params: ${reason}`),
  );
}

export function respondMissingCronJobId(respond: RespondFn, method: string): void {
  respondInvalidCronParams(respond, method, "missing id");
}

export function respondCronJobNotFound(
  respond: RespondFn,
  jobId: string,
  options: { preserveCronGetWireMessage?: boolean } = {},
): void {
  const message = options.preserveCronGetWireMessage
    ? `cron job not found: ${jobId}. List automations and retry with a current job id.`
    : `Automation not found: ${jobId}. List automations and retry with a current job id.`;
  respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `${message} For cross-session management, use a fresh authenticated configured channel owner or Control UI administrator turn or the Automations page.`,
      {
        details: { code: GatewayErrorDetailCodes.CRON_JOB_NOT_FOUND, jobId },
      },
    ),
  );
}

type ScopedCronMethod =
  | "cron.get"
  | "cron.scratch.get"
  | "cron.scratch.set"
  | "cron.remove"
  | "cron.run";

export function scopedCronJobHandler<P extends CronJobIdParams>(
  method: ScopedCronMethod,
  validate: Validator<P>,
  run: (
    options: Omit<GatewayRequestHandlerOptions, "params"> & {
      params: P;
    },
    loaded: { jobId: string; callerScope: CronCallerScope | undefined; job: CronJob },
  ) => ReturnType<GatewayRequestHandler>,
  scope: {
    allowCurrentJob?: boolean;
    checkVisibility?: boolean;
    preserveCronGetWireMessage?: boolean;
  } = {},
): GatewayRequestHandler {
  return defineValidatedGatewayHandler(method, validate, async (options) => {
    const { params, respond, client, context } = options;
    const jobId = resolveCronJobId(params);
    if (!jobId) {
      respondMissingCronJobId(respond, method);
      return;
    }
    const visibilityRead = createCronSessionVisibility(client, () => context.getRuntimeConfig());
    try {
      const loaded = await context.cron.readJob(jobId);
      const prepareVisibility = scope.checkVisibility && visibilityRead.resolve() !== undefined;
      if (scope.checkVisibility) {
        assertCronReadCurrent(options);
      }
      if (prepareVisibility) {
        await visibilityRead.prepare([
          cronJobVisibilityTarget(loaded, context.cron.getDefaultAgentId()),
        ]);
        assertCronReadCurrent(options);
      }
      const callerScope = readCronCallerScope(client);
      const job = prepareVisibility ? context.cron.getJob(jobId) : loaded;
      const visibility = scope.checkVisibility ? visibilityRead.resolve() : undefined;
      if (
        !job ||
        (scope.checkVisibility &&
          !cronJobIsVisible(job, visibility, context.cron.getDefaultAgentId())) ||
        !cronJobMatchesCallerScope({
          job,
          callerScope,
          defaultAgentId: context.cron.getDefaultAgentId(),
          allowCurrentJob: scope.allowCurrentJob,
        })
      ) {
        respondCronJobNotFound(respond, jobId, scope);
        return;
      }
      // Consume authorized reads in this frame; mutations retain their lock-time commit guards.
      return await run(options, { jobId, callerScope, job });
    } finally {
      visibilityRead.release();
    }
  });
}
