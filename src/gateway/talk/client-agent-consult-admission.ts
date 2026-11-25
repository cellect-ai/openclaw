import {
  GatewayDrainingError,
  captureGatewayRootWorkAdmissionContinuationScope,
  isGatewayRestartDraining,
  retainGatewayRootWorkAdmissionContinuationScope,
  runWithGatewayDetachedWorkContinuation,
  tryBeginGatewayIndependentRootWorkAdmission,
  type GatewayRootWorkAdmissionContinuationScope,
} from "../../process/gateway-work-admission.js";

/**
 * Keeps an open call in custody without pinning the RPC root that created it.
 * Dispatch observers join that RPC root; the call outlives the response.
 */
export function retainDetachedLiveCallRoot(
  origin: string,
): GatewayRootWorkAdmissionContinuationScope | null {
  if (!captureGatewayRootWorkAdmissionContinuationScope()) {
    return null;
  }
  const admission = tryBeginGatewayIndependentRootWorkAdmission(origin);
  if (!admission) {
    return retainGatewayRootWorkAdmissionContinuationScope();
  }
  let retained: GatewayRootWorkAdmissionContinuationScope | null = null;
  const pending = admission.run(() => {
    retained = retainGatewayRootWorkAdmissionContinuationScope();
    return Promise.resolve();
  });
  void pending.catch(() => undefined);
  admission.release();
  return retained;
}

/** The live call registry retains the creating root; a runner only borrows it. */
export function createTalkClientAgentConsultAdmission() {
  const callAdmission = captureGatewayRootWorkAdmissionContinuationScope();
  return {
    async run<T>(run: () => Promise<T>): Promise<T> {
      if (isGatewayRestartDraining()) {
        throw new GatewayDrainingError();
      }
      // Reenter only the original root. Never adopt a replacement call or let a
      // stale callback fall back to fresh admission after its call has closed.
      if (callAdmission) {
        return await callAdmission.run(() =>
          runWithGatewayDetachedWorkContinuation(run, "talk-agent-consult"),
        );
      }
      const admission = tryBeginGatewayIndependentRootWorkAdmission("talk-agent-consult", {
        detachedWork: true,
      });
      if (!admission) {
        throw new GatewayDrainingError();
      }
      try {
        return await admission.run(run);
      } finally {
        admission.release();
      }
    },
  };
}
