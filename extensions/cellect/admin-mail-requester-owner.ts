import { randomUUID } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { remember, type Run } from "./admin-delegation.shared.js";
import type { RequesterProofReader } from "./requester-proof.js";

const NAMESPACE = "mail-attachment-requester-owner";
// A second registry can serve the provider without having admitted its turn.
// The host's run-local pointer reaches the original owner, which still owns revocation.
const owners = new Map<string, RequesterProofReader>();

export function createAdminMailRequesterOwner(
  api: OpenClawPluginApi,
  readLocal: RequesterProofReader,
  onBound: (context: Parameters<RequesterProofReader>[0]) => void,
) {
  return {
    publish(runId: string, run: Run) {
      const owner = randomUUID();
      if (api.runContext.setRunContext({ runId, namespace: NAMESPACE, value: owner })) {
        run.mailRequesterOwner = owner;
        remember(owners, owner, readLocal);
      }
    },
    retire(runId: string, run: Run | undefined) {
      if (!run?.mailRequesterOwner) {
        return;
      }
      owners.delete(run.mailRequesterOwner);
      const pointer = { runId, namespace: NAMESPACE };
      if (api.runContext.getRunContext(pointer) === run.mailRequesterOwner) {
        api.runContext.clearRunContext(pointer);
      }
    },
    read(runId: string, context: Parameters<RequesterProofReader>[0]) {
      const owner = api.runContext.getRunContext({ runId, namespace: NAMESPACE });
      const read = typeof owner === "string" ? owners.get(owner) : undefined;
      if (!read) {
        return readLocal(context);
      }
      const proof = read(context);
      if (proof) {
        onBound(context);
      }
      return proof;
    },
  };
}
