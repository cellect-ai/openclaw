/**
 * Host-only custody of what a scheduled (cron) run is, and whom it acts for.
 *
 * Every run the cron executor starts is bound here with its job id, so a
 * plugin knows it is scheduled from a host fact, never from session-key text.
 * The creator's verified channel identity, stored on the job when it is
 * created or substantively edited, is bound with it when the job has one. Both
 * are handed to plugin tool and hook contexts for the lifetime of one run,
 * keyed by run and session, so nothing the model or a tool argument says can
 * supply or replace them. The creator is deliberately not `senderId`: other
 * code treats that as a live message sender.
 */
export type ScheduledRequester = {
  channel: string;
  accountId: string;
  senderId: string;
};

export type ScheduledRequesterContext = {
  scheduledRequester?: ScheduledRequester;
  scheduledJobId?: string;
};

const MAX_ACTIVE = 512;
const LOSS_TTL_MS = 60 * 60 * 1000;

const active = new Map<
  string,
  { sessionKey: string; jobId: string; requester?: ScheduledRequester }
>();
const lost = new Map<string, number>();

/**
 * Binds a cron-executor run to its job, and to the job's verified creator when
 * it stored one. Past capacity the run is refused: an unbound scheduled run
 * would look interactive to plugins.
 */
export function registerScheduledRequester(input: {
  runId: string;
  sessionKey: string;
  jobId: string;
  requester: ScheduledRequester | undefined;
}): () => void {
  const runId = input.runId.trim();
  const { requester } = input;
  if (!runId || !input.sessionKey || !input.jobId) {
    return () => {};
  }
  if (active.size >= MAX_ACTIVE && !active.has(runId)) {
    throw new Error("Scheduled run custody capacity reached; refusing a new unbound run");
  }
  const entry = {
    sessionKey: input.sessionKey.toLowerCase(),
    jobId: input.jobId,
    ...(requester?.channel && requester.accountId && requester.senderId
      ? {
          requester: {
            channel: requester.channel,
            accountId: requester.accountId,
            senderId: requester.senderId,
          },
        }
      : {}),
  };
  active.set(runId, entry);
  return () => {
    if (active.get(runId) === entry) {
      active.delete(runId);
    }
  };
}

/** The creator bound to exactly this run and session, or nothing. */
export function lookupScheduledRequester(
  runId: string | undefined,
  sessionKey: string | undefined,
): ScheduledRequesterContext {
  if (!runId || !sessionKey) {
    return {};
  }
  const entry = active.get(runId.trim());
  return entry?.sessionKey === sessionKey.toLowerCase()
    ? {
        scheduledJobId: entry.jobId,
        ...(entry.requester ? { scheduledRequester: { ...entry.requester } } : {}),
      }
    : {};
}

/**
 * Records that Fi no longer recognises this run's creator as an active member.
 * The cron service disables the job when it settles the run; a later tick then
 * never starts, instead of failing every time.
 */
export function reportScheduledRequesterLost(
  runId: string | undefined,
  sessionKey: string | undefined,
): boolean {
  const { scheduledJobId } = lookupScheduledRequester(runId, sessionKey);
  if (!scheduledJobId) {
    return false;
  }
  const now = Date.now();
  for (const [jobId, atMs] of lost) {
    if (now - atMs > LOSS_TTL_MS) {
      lost.delete(jobId);
    }
  }
  if (lost.size < MAX_ACTIVE || lost.has(scheduledJobId)) {
    lost.set(scheduledJobId, now);
  }
  return true;
}

/** Takes the loss recorded for a job, if one is still fresh. */
export function consumeScheduledRequesterLoss(jobId: string): boolean {
  const atMs = lost.get(jobId);
  lost.delete(jobId);
  return atMs !== undefined && Date.now() - atMs <= LOSS_TTL_MS;
}
