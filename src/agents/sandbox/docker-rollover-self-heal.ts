import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import { releaseSandboxContainerSource } from "./container-lifecycle.js";
import { dockerPersistentTargetFromEngineTarget } from "./docker-persistent-target.js";
import type { DockerPersistentExecTarget } from "./persistent-exec.types.js";
import { readRegistryEntry, removeRegistryEntry } from "./registry.js";
import type { SandboxRegistryEntry } from "./registry.types.js";

export async function assertDockerGenerationCustody(params: {
  containerName: string;
  scopeKey: string;
  label: string | null;
  dockerTarget?: DockerPersistentExecTarget;
  missingCustodyMessage: string;
}): Promise<SandboxRegistryEntry> {
  const entry = await readRegistryEntry(params.containerName);
  if (
    !entry ||
    entry.sessionKey !== params.scopeKey ||
    (entry.backendId ?? "docker") !== "docker" ||
    entry.configHash !== params.label
  ) {
    throw new Error(params.missingCustodyMessage);
  }
  if (entry.backendTarget) {
    const recorded = dockerPersistentTargetFromEngineTarget(entry.backendTarget);
    if (
      !params.dockerTarget ||
      recorded.endpoint !== params.dockerTarget.endpoint ||
      recorded.daemonId !== params.dockerTarget.daemonId
    ) {
      throw new Error("Sandbox generation belongs to a different Docker daemon");
    }
  }
  return entry;
}

/**
 * Self-heals an idle or pre-restart predecessor container when an unrelated
 * host config deploy coincides with active readOnlyBindRollovers. Keeps hot,
 * persistent-exec, pending/removing, wrong-daemon, and unowned containers
 * strictly fail-closed.
 */
export async function trySelfHealStaleRolloverPredecessor(params: {
  engine: SandboxContainerEngine;
  containerName: string;
  containerId: string;
  running: boolean;
  label: string | null;
  scopeKey: string;
  hotWindowMs: number;
  dockerTarget?: DockerPersistentExecTarget;
  stateGuard?: WorkspaceStateGuard;
  assertCurrent?: () => void;
}): Promise<boolean> {
  const entry = await readRegistryEntry(params.containerName);
  const hasValidCustody =
    Boolean(entry) &&
    entry!.sessionKey === params.scopeKey &&
    (entry!.backendId ?? "docker") === "docker" &&
    Boolean(params.label) &&
    entry!.configHash === params.label &&
    entry!.runtimeState !== "pending" &&
    !entry!.runtimeState?.startsWith("removing");
  if (!hasValidCustody) {
    return false;
  }
  if (entry!.backendTarget) {
    const recorded = dockerPersistentTargetFromEngineTarget(entry!.backendTarget);
    if (
      !params.dockerTarget ||
      recorded.endpoint !== params.dockerTarget.endpoint ||
      recorded.daemonId !== params.dockerTarget.daemonId
    ) {
      return false;
    }
  }
  const { hasSandboxPersistentExecCustody } = await import("./persistent-exec.js");
  const persistent = await hasSandboxPersistentExecCustody({
    containerName: params.containerName,
    containerId: params.containerId,
  });
  params.assertCurrent?.();
  const lastUsedAtMs = entry!.lastUsedAtMs;
  const now = Date.now();
  const isHot =
    persistent ||
    (params.running &&
      (typeof lastUsedAtMs !== "number" ||
        (now - lastUsedAtMs < params.hotWindowMs && lastUsedAtMs >= performance.timeOrigin)));
  if (isHot) {
    return false;
  }
  params.assertCurrent?.();
  const removed = await execContainer(params.engine, ["rm", "-f", params.containerId], {
    allowFailure: true,
  });
  if (removed.code !== 0 && !/no such (?:container|object)|does not exist/iu.test(removed.stderr)) {
    throw new Error(`Sandbox replacement failed; custody retained: ${removed.stderr.trim()}`);
  }
  releaseSandboxContainerSource(params.engine, params.containerName, params.containerId);
  await removeRegistryEntry(params.containerName, {}, params.stateGuard);
  return true;
}
