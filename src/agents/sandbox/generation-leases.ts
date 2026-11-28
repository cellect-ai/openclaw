import { createSqliteWorkerWriteAdmission } from "../../infra/sqlite-worker-store.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import type { GenerationLeaseCommand, GenerationLeaseResult } from "./generation-leases.kernel.js";

/** The caller must independently verify the publication revision and hold its scope lifecycle lock. */
export async function executeSandboxGenerationLeaseCommand(
  input: GenerationLeaseCommand,
  assertCallerCurrent: () => void,
): Promise<GenerationLeaseResult> {
  const context = captureOpenClawStateWorkerContext();
  const assertCurrent = () => {
    context.admission.assertCurrent();
    context.maintenanceScope?.assertAdmission();
    assertCallerCurrent();
  };
  return runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "sandboxRegistry.generationLease", input }),
    {
      assertCurrent,
      createAdmission: createSqliteWorkerWriteAdmission(assertCurrent, [
        context.admission.databasePath,
      ]),
    },
  );
}
