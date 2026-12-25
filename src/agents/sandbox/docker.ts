import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { predecessorDockerConfigs } from "./bind-rollover.js";
import { computeSandboxConfigHash } from "./config-hash.js";
import { SANDBOX_DOCKER_CREATE_ARGS_EPOCH } from "./constants.js";
import { allocateSandboxContainer } from "./container-allocation.js";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  execContainerRaw,
  type ExecContainerRawOptions,
  type ExecDockerRawResult,
  type SandboxContainerEngine,
  type SandboxContainerEngineTarget,
} from "./container-engine.js";
import { containerState, recordedPodmanContainerState } from "./container-inspect.js";
import {
  admitSandboxContainerSource,
  bindSandboxContainerSource,
  releaseSandboxContainerSource,
  withSandboxContainerLifecycle,
  type ContainerSourceLease,
} from "./container-lifecycle.js";
import { handleHotSandboxConfigMismatch } from "./current-config.js";
import type { InspectedSandboxMount } from "./docker-mount-source.js";
import { throwAfterPartialSandboxCleanup } from "./docker-partial-cleanup.js";
import {
  dockerPersistentTargetFromEngineTarget,
  dockerPersistentTargetToEngineTarget,
} from "./docker-persistent-target.js";
import {
  assertDockerGenerationCustody,
  trySelfHealStaleRolloverPredecessor,
} from "./docker-rollover-self-heal.js";
import { planSandboxGeneration } from "./generation-plan.js";
import {
  compareSandboxMountPlan,
  prepareSandboxMountPlan,
  type SandboxMountPlan,
} from "./mount-plan.js";
import { getBlockedNetworkModeReason } from "./network-mode.js";
import type { DockerPersistentExecTarget } from "./persistent-exec.types.js";
import {
  assertPodmanSandboxTarget,
  bindPodmanSandboxEngine,
  resolvePodmanSandboxConfigHash,
  resolvePodmanSandboxContainerPrefix,
  resolvePodmanSandboxRuntimeInfo,
} from "./podman-runtime.js";
import {
  completeSandboxRegistryReservation,
  readRegistryEntry,
  readRegistry,
  withSandboxRegistryEntryLock,
  removeRegistryEntry,
  updateRegistry,
} from "./registry.js";
import { resolveDockerEnvPolicyEpoch } from "./sanitize-env-vars.js";
import { buildSandboxContainerName, slugifySessionKey } from "./shared.js";
import type { SandboxConfig } from "./types.js";
import { validateSandboxBindsBeforeRestart } from "./validate-sandbox-security.js";
import { SANDBOX_MOUNT_FORMAT_VERSION } from "./workspace-mounts.js";

export { allocateSandboxContainer, buildSandboxCreateArgs } from "./container-allocation.js";
export {
  formatDockerDaemonUnavailableError,
  isDockerDaemonUnavailable,
} from "./container-image.js";

export {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  execContainerRaw,
  PODMAN_SANDBOX_ENGINE,
} from "./container-engine.js";
export type {
  ExecDockerRawResult,
  SandboxContainerEngine,
  SandboxContainerEngineTarget,
} from "./container-engine.js";
export { bindPodmanSandboxEngine, validateSandboxContainerEngineTarget } from "./podman-runtime.js";
export {
  containerState,
  dockerContainerState,
  readDockerContainerLabel,
  readDockerContainerEnvVar,
  readDockerPort,
} from "./container-inspect.js";
export { resolveDockerEnvPolicyEpoch } from "./sanitize-env-vars.js";

export async function execDockerRaw(
  args: string[],
  opts?: ExecContainerRawOptions,
): Promise<ExecDockerRawResult> {
  return await execContainerRaw(DOCKER_SANDBOX_ENGINE, args, opts);
}

const HOT_CONTAINER_WINDOW_MS = 5 * 60 * 1000;

export async function execDocker(args: string[], opts?: ExecContainerRawOptions) {
  return await execContainer(DOCKER_SANDBOX_ENGINE, args, opts);
}

type EnsureSandboxContainerParams = {
  workspaceSource?: "managed-worktree";
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  engine: SandboxContainerEngine;
  podmanTarget?: SandboxContainerEngineTarget;
  dockerTarget?: DockerPersistentExecTarget;
  scopeKey: string;
  workspaceDir: string;
  agentWorkspaceDir: string;
  skillsWorkspaceDir?: string;
  readOnlyResourceMounts?: Array<{ hostPath: string; containerPath: string }>;
  cfg: SandboxConfig;
  requireCurrentConfig?: boolean;
};

type SandboxContainerAllocation = {
  containerName: string;
  containerId: string;
  podmanTarget?: SandboxContainerEngineTarget;
  configHash: string | null;
  mountPlan: SandboxMountPlan;
  mounts?: readonly InspectedSandboxMount[];
  currentConfig: boolean;
};

export function ensureSandboxContainer(
  params: EnsureSandboxContainerParams,
): Promise<SandboxContainerAllocation>;
export function ensureSandboxContainer<T>(
  params: EnsureSandboxContainerParams,
  prepare: (allocation: SandboxContainerAllocation) => Promise<T>,
): Promise<T>;
export async function ensureSandboxContainer<T>(
  params: EnsureSandboxContainerParams,
  prepare?: (allocation: SandboxContainerAllocation) => Promise<T>,
) {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.backend.lifecycle_wait");
  params = { ...params, cfg: structuredClone(params.cfg) };
  const engine = params.engine;
  const slug = params.cfg.scope === "shared" ? "shared" : slugifySessionKey(params.scopeKey);
  const prefix =
    engine.id === "podman"
      ? resolvePodmanSandboxContainerPrefix(params.cfg.docker.containerPrefix)
      : params.cfg.docker.containerPrefix;
  const containerName = buildSandboxContainerName(prefix, slug);

  // Independent agent runs can converge on one container resource. Serialize the
  // full lifecycle so followers re-read state after create, start, or replace.
  const provision = () =>
    withSandboxContainerLifecycle(
      containerName,
      params.cfg.scope === "shared" ? undefined : params.operatorAuthority,
      (source) => {
        phases[Symbol.dispose]();
        return ensureSandboxContainerLifecycle(params, containerName, source, prepare);
      },
    );
  if (params.cfg.docker.readOnlyBindRollovers?.length && engine.id === "docker") {
    return withSandboxRegistryEntryLock(
      {
        containerName,
        sessionKey: params.scopeKey,
        createdAtMs: 0,
        lastUsedAtMs: 0,
        image: params.cfg.docker.image,
      },
      provision,
    );
  }
  return provision();
}

async function ensureSandboxContainerLifecycle<T>(
  params: EnsureSandboxContainerParams,
  containerName: string,
  source: ContainerSourceLease | undefined,
  prepare?: (allocation: SandboxContainerAllocation) => Promise<T>,
) {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.backend.runtime_info");
  const logicalContainerName = containerName;
  const configuredEngine = params.engine;
  const podmanRuntimeInfo =
    configuredEngine.id === "podman" ? await resolvePodmanSandboxRuntimeInfo() : undefined;
  if (podmanRuntimeInfo) {
    assertPodmanSandboxTarget(params.podmanTarget, podmanRuntimeInfo.target);
  }
  const engine = podmanRuntimeInfo
    ? {
        ...bindPodmanSandboxEngine(podmanRuntimeInfo.target),
        stateGuard: configuredEngine.stateGuard,
      }
    : configuredEngine;
  const stateGuard = engine.stateGuard && {
    assertHost: engine.stateGuard.assertHost,
    stateOwnerPath: engine.stateGuard.stateOwnerPath,
  };
  params.assertCurrent?.();
  phases.mark("attempt.setup.sandbox.backend.registry_read");
  let existingRegistryEntry = await readRegistryEntry(containerName);
  if (engine.id === "docker" && existingRegistryEntry?.backendTarget) {
    const recorded = dockerPersistentTargetFromEngineTarget(existingRegistryEntry.backendTarget);
    if (
      !params.dockerTarget ||
      recorded.endpoint !== params.dockerTarget.endpoint ||
      recorded.daemonId !== params.dockerTarget.daemonId
    ) {
      throw new Error(
        "The Docker sandbox belongs to a different daemon; restore its recorded target or explicitly recreate it.",
      );
    }
  }
  if (
    existingRegistryEntry?.runtimeState === "removing" ||
    existingRegistryEntry?.runtimeState === "removing-pending"
  ) {
    throw new Error(
      `Sandbox ${containerName} is being removed; retry after sandbox recreate completes.`,
    );
  }
  if (engine.id === "podman" && existingRegistryEntry) {
    if (!existingRegistryEntry.backendTarget) {
      throw Object.assign(
        new Error(
          `Podman sandbox runtime ${containerName} has no recorded engine target. Remove that unshipped runtime manually before recreating it.`,
        ),
        { code: "INVALID_CONFIG" },
      );
    }
    try {
      assertPodmanSandboxTarget(existingRegistryEntry.backendTarget, podmanRuntimeInfo!.target);
    } catch (error) {
      if (existingRegistryEntry.backendTarget.globalArgs.length === 0) {
        throw error;
      }
      const recordedEngine = bindPodmanSandboxEngine(existingRegistryEntry.backendTarget);
      phases.mark("attempt.setup.sandbox.backend.recorded_target_inspect");
      const recordedState = await recordedPodmanContainerState(recordedEngine, containerName);
      if (recordedState.exists) {
        throw error;
      }
      // A removed or replaced Podman target can leave registry metadata behind.
      // Drop it only after the recorded target no longer exposes the runtime.
      phases.mark("attempt.setup.sandbox.backend.stale_registry_remove");
      await removeRegistryEntry(containerName, {}, stateGuard);
      existingRegistryEntry = null;
    }
  }
  phases.mark("attempt.setup.sandbox.backend.mount_prepare");
  const mountPlan = await prepareSandboxMountPlan({
    engine,
    workspaceDir: params.workspaceDir,
    workspaceSource: params.workspaceSource,
    assertCurrent: params.assertCurrent,
    agentWorkspaceDir: params.agentWorkspaceDir,
    skillsWorkspaceDir: params.skillsWorkspaceDir,
    workdir: params.cfg.docker.workdir,
    workspaceAccess: params.cfg.workspaceAccess,
    binds: params.cfg.docker.binds,
    tmpfs: params.cfg.docker.tmpfs,
    readOnlyResourceMounts: params.readOnlyResourceMounts,
  });
  phases.mark("attempt.setup.sandbox.backend.config_hash");
  const genericConfigHash = computeSandboxConfigHash({
    docker: params.cfg.docker,
    dockerEnvPolicyEpoch: resolveDockerEnvPolicyEpoch(params.cfg.docker.env),
    workspaceAccess: params.cfg.workspaceAccess,
    workspaceDir: params.workspaceDir,
    agentWorkspaceDir: params.agentWorkspaceDir,
    mountFormatVersion: SANDBOX_MOUNT_FORMAT_VERSION,
    createArgsEpoch: SANDBOX_DOCKER_CREATE_ARGS_EPOCH,
    managedMounts: mountPlan.binds,
  });
  const expectedHash =
    engine.id === "podman"
      ? resolvePodmanSandboxConfigHash({
          genericConfigHash,
          configuredUser: Boolean(params.cfg.docker.user),
          dockerTmpfsSource: params.cfg.dockerTmpfsSource,
        })
      : genericConfigHash;
  const managedRollover =
    engine.id === "docker" && Boolean(params.cfg.docker.readOnlyBindRollovers?.length);
  if (managedRollover) {
    const logicalName = containerName;
    const generation = planSandboxGeneration({
      logicalName,
      containerPrefix: params.cfg.docker.containerPrefix,
      configHash: expectedHash,
    });
    const entries = (await readRegistry()).entries.filter(
      (entry) => entry.sessionKey === params.scopeKey && (entry.backendId ?? "docker") === "docker",
    );
    if (existingRegistryEntry && !entries.some((entry) => entry.containerName === logicalName)) {
      entries.push(existingRegistryEntry);
    }
    // A legacy container can predate its registry row. Inspect the logical name
    // as well; absence is not inferred from a missing directory entry.
    const names = [
      ...new Set([
        generation.containerName,
        logicalName,
        ...entries.map((entry) => entry.containerName),
      ]),
    ];
    const predecessorConfigs = predecessorDockerConfigs(params.cfg.docker);
    if (
      params.cfg.docker.readOnlyBindRollovers!.some((rollover) =>
        rollover.to.some((bind) => !mountPlan.binds.includes(bind)),
      )
    ) {
      throw new Error("Sandbox rollover resource is hidden by a protected mount");
    }
    let selected: string | undefined;
    let permittedPredecessor = false;
    let physicalPredecessor = false;
    let refusedPredecessor = false;
    let removedStalePredecessors = 0;
    const withGenerationLock = <T>(name: string, operation: () => Promise<T>) =>
      name === logicalContainerName
        ? operation()
        : withSandboxRegistryEntryLock(
            {
              containerName: name,
              sessionKey: params.scopeKey,
              createdAtMs: 0,
              lastUsedAtMs: 0,
              image: params.cfg.docker.image,
            },
            operation,
          );
    for (const name of names) {
      await withGenerationLock(name, async () => {
        params.assertCurrent?.();
        const physical = await containerState(engine, name, { strict: true });
        params.assertCurrent?.();
        if (!physical.exists) return;
        const label = physical.configHash;
        if (
          label === expectedHash &&
          (await compareSandboxMountPlan({
            engine,
            containerName: physical.id,
            plan: mountPlan,
          })) === "match"
        ) {
          const entry = await assertDockerGenerationCustody({
            containerName: name,
            scopeKey: params.scopeKey,
            label,
            dockerTarget: params.dockerTarget,
            missingCustodyMessage: "Sandbox current generation lacks native registry custody",
          });
          params.assertCurrent?.();
          await updateRegistry({ ...entry, rolloverRetained: true });
          physicalPredecessor = true;
          selected ??= name;
          return;
        }
        if (name === generation.containerName) {
          throw new Error("Sandbox generation identity does not match its complete configuration");
        }
        let permitted = false;
        // Never turn an unrelated change (permissions, workspace, environment,
        // image, tmpfs, or other mounts) into a new generation.
        for (const priorDocker of predecessorConfigs) {
          const priorPlan = await prepareSandboxMountPlan({
            engine,
            workspaceDir: params.workspaceDir,
            workspaceSource: params.workspaceSource,
            assertCurrent: params.assertCurrent,
            agentWorkspaceDir: params.agentWorkspaceDir,
            skillsWorkspaceDir: params.skillsWorkspaceDir,
            workdir: priorDocker.workdir,
            workspaceAccess: params.cfg.workspaceAccess,
            binds: priorDocker.binds,
            tmpfs: priorDocker.tmpfs,
            readOnlyResourceMounts: params.readOnlyResourceMounts,
          });
          const priorHash = computeSandboxConfigHash({
            docker: priorDocker,
            dockerEnvPolicyEpoch: resolveDockerEnvPolicyEpoch(priorDocker.env),
            workspaceAccess: params.cfg.workspaceAccess,
            workspaceDir: params.workspaceDir,
            agentWorkspaceDir: params.agentWorkspaceDir,
            mountFormatVersion: SANDBOX_MOUNT_FORMAT_VERSION,
            createArgsEpoch: SANDBOX_DOCKER_CREATE_ARGS_EPOCH,
            managedMounts: priorPlan.binds,
          });
          if (
            label !== priorHash ||
            (await compareSandboxMountPlan({
              engine,
              containerName: physical.id,
              plan: priorPlan,
            })) !== "match"
          )
            continue;
          const entry = await assertDockerGenerationCustody({
            containerName: name,
            scopeKey: params.scopeKey,
            label,
            dockerTarget: params.dockerTarget,
            missingCustodyMessage: "Sandbox rollover predecessor lacks native registry custody",
          });
          params.assertCurrent?.();
          await updateRegistry({ ...entry, rolloverRetained: true });
          physicalPredecessor = true;
          permittedPredecessor = true;
          permitted = true;
          break;
        }
        if (!permitted) {
          const healed = await trySelfHealStaleRolloverPredecessor({
            engine,
            containerName: name,
            containerId: physical.id,
            running: physical.running,
            label,
            scopeKey: params.scopeKey,
            hotWindowMs: HOT_CONTAINER_WINDOW_MS,
            dockerTarget: params.dockerTarget,
            stateGuard,
            assertCurrent: params.assertCurrent,
          });
          if (healed) {
            removedStalePredecessors += 1;
          } else {
            physicalPredecessor = true;
            refusedPredecessor = true;
          }
        }
      });
    }
    params.assertCurrent?.();
    if (!selected && physicalPredecessor && (!permittedPredecessor || refusedPredecessor)) {
      throw new Error(
        "Sandbox mounts changed outside the host-approved read-only resource rollover",
      );
    }
    if (!selected && entries.length - removedStalePredecessors >= 32) {
      throw new Error(
        "Sandbox retained generation capacity reached; reconcile settled work before retrying",
      );
    }
    containerName = selected ?? generation.containerName;
    existingRegistryEntry = await readRegistryEntry(containerName);
    if (
      existingRegistryEntry?.runtimeState === "removing" ||
      existingRegistryEntry?.runtimeState === "removing-pending"
    ) {
      throw new Error("Sandbox generation removal is in progress");
    }
  }
  const provisionGeneration = async (source: ContainerSourceLease | undefined) => {
    if (managedRollover) {
      existingRegistryEntry = await readRegistryEntry(containerName);
      params.assertCurrent?.();
      if (existingRegistryEntry?.runtimeState?.startsWith("removing"))
        throw new Error("Sandbox generation removal is in progress");
    }
    const now = Date.now();
    const needsSetupReservation =
      Boolean(params.cfg.docker.setupCommand?.trim()) ||
      existingRegistryEntry?.runtimeState === "pending";
    phases.mark("attempt.setup.sandbox.backend.container_inspect");
    const state = await containerState(engine, containerName, { strict: needsSetupReservation });
    phases.mark("attempt.setup.sandbox.backend.config_match");
    let containerId = state.exists ? state.id : "";
    const readOnlyRoot = state.exists && state.readOnlyRoot;
    let hasContainer = state.exists;
    let running = state.running;
    let currentHash: string | null = null;
    let hashMismatch = false;
    const registryEntry = existingRegistryEntry;
    if (state.exists) {
      if (registryEntry?.runtimeState === "pending") {
        throw new Error(
          `Sandbox ${containerName} setup did not complete. Inspect the retained container and preserve needed data before explicitly recreating it.`,
        );
      }
      currentHash = state.configHash ?? registryEntry?.configHash ?? null;
      hashMismatch = !currentHash || currentHash !== expectedHash;
      if (hashMismatch) {
        if (managedRollover || registryEntry?.rolloverRetained) {
          throw new Error(
            "Sandbox generation configuration changed after selection; custody retained",
          );
        }
        const lastUsedAtMs = registryEntry?.lastUsedAtMs;
        phases.mark("attempt.setup.sandbox.backend.persistent_import");
        const { hasSandboxPersistentExecCustody } = await import("./persistent-exec.js");
        phases.mark("attempt.setup.sandbox.backend.persistent_custody");
        const persistent = await hasSandboxPersistentExecCustody({ containerName, containerId });
        params.assertCurrent?.();
        const preserveForNetworkPolicy =
          getBlockedNetworkModeReason({
            network: params.cfg.docker.network,
            backend: engine.id,
            allowContainerNamespaceJoin: params.cfg.docker.dangerouslyAllowContainerNamespaceJoin,
            allowDangerousNetworkMode: params.cfg.dangerous_network_mode,
          }) === "podman_host_loopback";
        let isHot =
          preserveForNetworkPolicy ||
          persistent ||
          (running &&
            (typeof lastUsedAtMs !== "number" || now - lastUsedAtMs < HOT_CONTAINER_WINDOW_MS));
        if (isHot) {
          phases.mark("attempt.setup.sandbox.backend.mount_compare");
          const mounts = params.requireCurrentConfig
            ? "match"
            : await compareSandboxMountPlan({
                engine,
                containerName: containerId,
                plan: mountPlan,
                mounts: state.mounts,
              });
          if (
            mounts === "protected-mounts-added" &&
            !preserveForNetworkPolicy &&
            !persistent &&
            readOnlyRoot &&
            typeof lastUsedAtMs === "number" &&
            lastUsedAtMs < performance.timeOrigin
          ) {
            // A deploy can add protected overlays before the first resumed turn.
            // The existing replacement path retains host-backed workspace bytes.
            isHot = false;
          }
          params.assertCurrent?.();
          if (isHot) {
            handleHotSandboxConfigMismatch({
              containerName,
              scope: params.cfg.scope,
              sessionKey: params.scopeKey,
              mountsChanged: mounts !== "match",
              requireCurrentConfig: params.requireCurrentConfig,
            });
          }
        }
        if (!isHot) {
          params.assertCurrent?.();
          phases.mark("attempt.setup.sandbox.backend.container_replace");
          const removed = await execContainer(engine, ["rm", "-f", containerId], {
            allowFailure: true,
          });
          if (
            removed.code !== 0 &&
            !/no such (?:container|object)|does not exist/iu.test(removed.stderr)
          ) {
            throw new Error(
              `Sandbox replacement failed; custody retained: ${removed.stderr.trim()}`,
            );
          }
          releaseSandboxContainerSource(engine, containerName, containerId);
          hasContainer = false;
          running = false;
        }
      }
    }
    phases.mark("attempt.setup.sandbox.backend.registry_prepare");
    const readyEntry = {
      containerName,
      backendId: engine.id,
      ...(podmanRuntimeInfo ? { backendTarget: podmanRuntimeInfo.target } : {}),
      ...(params.dockerTarget
        ? { backendTarget: dockerPersistentTargetToEngineTarget(params.dockerTarget) }
        : {}),
      runtimeLabel: containerName,
      sessionKey: params.scopeKey,
      workspaceDir: registryEntry?.workspaceDir ?? params.workspaceDir,
      workspaceSource: registryEntry?.workspaceSource ?? params.workspaceSource,
      createdAtMs: registryEntry?.createdAtMs ?? now,
      lastUsedAtMs: now,
      image: params.cfg.docker.image,
      configLabelKind: "Image" as const,
      configHash: expectedHash,
      ...(managedRollover ? { rolloverRetained: true } : {}),
    };
    const complete = async (configHash: string | null, currentConfig: boolean) => {
      const allocation = {
        containerName,
        containerId,
        ...(podmanRuntimeInfo ? { podmanTarget: podmanRuntimeInfo.target } : {}),
        configHash,
        mountPlan,
        // Configured mounts belong to this immutable generation. Replacement must inspect anew.
        mounts: hasContainer && state.exists ? state.mounts : undefined,
        currentConfig,
      };
      // Backend inspection must finish before releasing the allocation's cleanup boundary.
      return prepare ? await prepare(allocation) : allocation;
    };
    if (!hasContainer) {
      // Preserve managed mount custody and unfinished one-time setup before any
      // provider allocation, including a crash or revocation before publication.
      if (params.workspaceSource === "managed-worktree" || needsSetupReservation) {
        params.assertCurrent?.();
        phases.mark("attempt.setup.sandbox.backend.registry_reserve");
        await updateRegistry(
          needsSetupReservation ? { ...readyEntry, runtimeState: "pending" } : readyEntry,
          stateGuard,
        );
      }
      let allocated = false;
      try {
        phases.mark("attempt.setup.sandbox.backend.container_allocate");
        containerId = await allocateSandboxContainer({
          engine,
          name: containerName,
          cfg: params.cfg.docker,
          dangerous_network_mode: params.cfg.dangerous_network_mode,
          dockerTmpfsSource: params.cfg.dockerTmpfsSource,
          workspaceDir: params.workspaceDir,
          workspaceAccess: params.cfg.workspaceAccess,
          agentWorkspaceDir: params.agentWorkspaceDir,
          scopeKey: params.scopeKey,
          configHash: expectedHash,
          mountPlan,
          podmanRuntimeInfo,
          assertCurrent: params.assertCurrent,
        });
        allocated = true;
        if (source) {
          bindSandboxContainerSource({
            engine,
            name: containerName,
            id: containerId,
            owner: source,
          });
        }
        params.assertCurrent?.();
        phases.mark("attempt.setup.sandbox.backend.container_start");
        await execContainer(engine, ["start", containerId], {
          assertCurrent: params.assertCurrent,
        });
        const setupCommand = params.cfg.docker.setupCommand;
        if (setupCommand?.trim()) {
          params.assertCurrent?.();
          phases.mark("attempt.setup.sandbox.backend.setup_command");
          await execContainer(engine, ["exec", "-i", containerId, "/bin/sh", "-lc", setupCommand], {
            signal: params.operatorAuthority?.signal,
            assertCurrent: params.assertCurrent,
          });
        }
        params.assertCurrent?.();
        readyEntry.lastUsedAtMs = Date.now();
        phases.mark("attempt.setup.sandbox.backend.registry_publish");
        if (needsSetupReservation) {
          await completeSandboxRegistryReservation(readyEntry, false, stateGuard);
        } else {
          await updateRegistry(readyEntry, stateGuard);
        }
        params.assertCurrent?.();
        return await complete(expectedHash, true);
      } catch (creationError) {
        if (!allocated) {
          throw creationError;
        }
        if (params.operatorAuthority?.signal?.aborted) {
          // Revocation stops a proven-private generation without deleting its
          // writable layer. Shared/unknown environments remain running.
          if (params.workspaceSource !== "managed-worktree" && !needsSetupReservation) {
            phases.mark("attempt.setup.sandbox.backend.cancelled_registry_publish");
            await updateRegistry(readyEntry, stateGuard);
          }
          throw creationError;
        }
        phases.mark("attempt.setup.sandbox.backend.partial_cleanup");
        await throwAfterPartialSandboxCleanup({
          engine,
          containerName,
          containerId,
          creationError,
          onRemoved: () => releaseSandboxContainerSource(engine, containerName, containerId),
        });
      }
    } else {
      params.assertCurrent?.();
      phases.mark("attempt.setup.sandbox.backend.source_admission");
      if (
        await admitSandboxContainerSource({
          engine,
          name: containerName,
          id: containerId,
          running,
          source,
        })
      ) {
        running = false;
      }
      params.assertCurrent?.();
      if (!running) {
        validateSandboxBindsBeforeRestart(containerName, {
          ...params.cfg.docker,
          allowedSourceRoots: [params.workspaceDir, params.agentWorkspaceDir],
        });
        phases.mark("attempt.setup.sandbox.backend.container_start");
        await execContainer(engine, ["start", containerId], {
          assertCurrent: params.assertCurrent,
        });
      }
    }
    phases.mark("attempt.setup.sandbox.backend.registry_publish");
    await updateRegistry(
      {
        ...readyEntry,
        lastUsedAtMs: Date.now(),
        configHash: hashMismatch ? (currentHash ?? undefined) : expectedHash,
      },
      stateGuard,
    );
    params.assertCurrent?.();
    return await complete(hashMismatch ? currentHash : expectedHash, !hashMismatch);
  };
  if (managedRollover && containerName !== logicalContainerName) {
    return withSandboxRegistryEntryLock(
      {
        containerName,
        sessionKey: params.scopeKey,
        createdAtMs: 0,
        lastUsedAtMs: 0,
        image: params.cfg.docker.image,
      },
      () =>
        withSandboxContainerLifecycle(
          containerName,
          params.cfg.scope === "shared" ? undefined : params.operatorAuthority,
          provisionGeneration,
        ),
    );
  }
  return provisionGeneration(source);
}
