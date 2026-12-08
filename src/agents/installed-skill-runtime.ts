import path from "node:path";
import { isPathInside } from "../infra/fs-safe.js";
import {
  hasUnavailableSkillSecretOwners,
  isSkillSecretOwnerUnavailable,
} from "../skills/loading/config.js";
import { prepareSkillResourceRoot } from "../skills/runtime/refresh.js";
import { resolveSkillFileHost } from "../skills/skill-file-host.js";
import type { SkillSnapshot } from "../skills/types.js";
import { resolveSkillReadPath } from "../skills/workspace-skill-read-path.js";
import { resolveCodeModeSkills, type CodeModeSkillReader } from "./code-mode-skills.js";
import { MAX_SKILL_INSTRUCTION_BYTES, type InstalledSkill } from "./installed-skill-catalog.js";
import { isPathInsideContainerRoot, normalizeContainerPathCore } from "./sandbox/path-utils.js";
import type { SandboxContext } from "./sandbox/types.js";
import { resolveSessionSkillResourceCatalog } from "./session-placement-skill-resources.js";
import { ToolInputError } from "./tools/common.js";
import { getAgentWorkspaceAccess, WorkspaceAccessUnavailableError } from "./workspace-access.js";

/** Confines companion reads to a skill's container directory via the source-aware sandbox bridge. */
export function createSandboxSkillResourceRoot(params: {
  skillFilePath: string;
  sandbox: SandboxContext;
  assertCurrent?: () => void;
  requiredRoot?: string;
}): InstalledSkill["resourceRoot"] {
  const fsBridge = params.sandbox.fsBridge;
  const readFileWithSource = fsBridge?.readFileWithSource;
  if (
    !params.sandbox.enabled ||
    !readFileWithSource ||
    !path.posix.isAbsolute(params.skillFilePath)
  ) {
    return undefined;
  }
  const skillDir = normalizeContainerPathCore(path.posix.dirname(params.skillFilePath));
  return Promise.resolve({
    async read(relativePath: string, maxBytes: number, signal?: AbortSignal) {
      params.assertCurrent?.();
      signal?.throwIfAborted();
      if (
        !relativePath ||
        relativePath.split("/").includes("..") ||
        /[\\\0]|^(?:\/|~(?:\/|$)|[a-z]:)/iu.test(relativePath)
      ) {
        throw new ToolInputError("relativePath must stay inside the skill directory.");
      }
      const targetPath = normalizeContainerPathCore(path.posix.resolve(skillDir, relativePath));
      if (targetPath === skillDir || !isPathInsideContainerRoot(skillDir, targetPath)) {
        throw new ToolInputError("relativePath must stay inside the skill directory.");
      }
      const result = await readFileWithSource.call(fsBridge, {
        filePath: targetPath,
        cwd: params.sandbox.containerWorkdir,
        signal,
        maxBytes,
      });
      params.assertCurrent?.();
      signal?.throwIfAborted();
      const canonicalPath = normalizeContainerPathCore(result.canonicalPath);
      if (canonicalPath === skillDir || !isPathInsideContainerRoot(skillDir, canonicalPath)) {
        throw new Error("Skill companion escapes the skill directory.");
      }
      if (
        params.requiredRoot !== undefined &&
        (result.workspaceRelativePath === undefined ||
          !isPathInside(
            params.requiredRoot,
            path.resolve(params.sandbox.workspaceDir, result.workspaceRelativePath),
          ))
      ) {
        throw new Error("Skill companion escapes the captured required workspace.");
      }
      if (result.data.byteLength > maxBytes) {
        throw new RangeError(`File exceeds ${maxBytes} bytes`);
      }
      return { buffer: result.data };
    },
  });
}

/** Bind already-admitted identities to the filesystem owner for this attempt. */
export function prepareInstalledSkillCatalog(params: {
  snapshot: SkillSnapshot | undefined;
  workspaceDir: string;
  sandbox?: SandboxContext | null;
  assertCurrent?: () => void;
  instructionDelivery?: InstalledSkill["instructionDelivery"];
}): InstalledSkill[] {
  const { snapshot, sandbox } = params;
  if (!snapshot) {
    return [];
  }
  const delivered = sandbox?.enabled
    ? resolveSessionSkillResourceCatalog(sandbox.readOnlyResourceMounts)
    : undefined;
  const deliveredByName = new Map(
    delivered?.snapshot.discoverySkills?.map((skill) => [skill.name, skill]),
  );
  const candidates = snapshot.discoverySkills ?? snapshot.resolvedSkills ?? [];
  const promptListed = new Set(
    resolveCodeModeSkills({ skillsPrompt: snapshot.prompt, candidates }).map((skill) => skill.name),
  );
  const fallback = snapshot.discoverySkills ? undefined : promptListed;
  const keys = new Map(snapshot.skills.map((skill) => [skill.name, skill.skillKey]));
  const unavailableOwners = hasUnavailableSkillSecretOwners();
  const workspace = !sandbox?.enabled
    ? getAgentWorkspaceAccess(params.workspaceDir, "loadSkills")
    : undefined;
  return candidates
    .filter(
      (skill) =>
        !skill.disableModelInvocation &&
        (!fallback || fallback.has(skill.name)) &&
        // Legacy snapshots cannot identify renamed secret owners reliably.
        (!unavailableOwners || keys.get(skill.name) !== undefined) &&
        !isSkillSecretOwnerUnavailable(keys.get(skill.name) ?? skill.name),
    )
    .map((skill) => {
      const fileHost = resolveSkillFileHost(skill);
      const resource = deliveredByName.get(skill.name);
      const deliveredContent =
        resource?.filePath === skill.filePath ? resource.readContent : undefined;
      const assertCurrent = () => {
        params.assertCurrent?.();
        delivered?.assertCurrent();
      };
      let reader: CodeModeSkillReader | undefined;
      let readSearchContent: InstalledSkill["readSearchContent"];
      if (sandbox?.enabled) {
        const readInstructions = async (maxBytes: number | undefined, signal?: AbortSignal) => {
          params.assertCurrent?.();
          if (!sandbox.fsBridge) {
            throw new Error("Sandbox filesystem bridge is unavailable for skill reads.");
          }
          const content = await sandbox.fsBridge.readFile({
            filePath: skill.filePath,
            cwd: sandbox.containerWorkdir,
            signal,
            maxBytes,
          });
          params.assertCurrent?.();
          return content.toString("utf8");
        };
        reader = ({ signal }) =>
          readInstructions(
            promptListed.has(skill.name) ? undefined : MAX_SKILL_INSTRUCTION_BYTES,
            signal,
          );
        readSearchContent = readInstructions;
      } else if (
        workspace?.loadSkills &&
        (fileHost === "workspace" ||
          (fileHost !== "gateway" &&
            !snapshot.librarySelections?.some((selection) => selection.name === skill.name)))
      ) {
        reader = async ({ signal }) => {
          params.assertCurrent?.();
          if (!workspace.skillResources) {
            throw new WorkspaceAccessUnavailableError(
              "Remote workspace skill reads are unavailable",
            );
          }
          const content = await workspace.skillResources.readInstructions(skill.filePath, {
            signal,
          });
          params.assertCurrent?.();
          return content;
        };
        // This resource owner supports whole reads only. Its document bridge
        // is not a substitute for bounded skill-resource authority.
      }
      const resourceRoot = sandbox?.enabled
        ? createSandboxSkillResourceRoot({
            skillFilePath: skill.filePath,
            sandbox,
            assertCurrent,
          })
        : !reader &&
            fileHost !== "workspace" &&
            (fileHost === "gateway" || !workspace?.loadSkills) &&
            path.isAbsolute(skill.filePath)
          ? prepareSkillResourceRoot(path.dirname(skill.filePath), skill.resourceRootIdentity)
          : undefined;
      // Missing admission must not create an unhandled rejection before a companion read.
      void resourceRoot?.catch(() => undefined);
      const contentHash =
        sandbox?.enabled && typeof deliveredContent === "string"
          ? resource?.contentHash
          : skill.contentHash;
      return {
        instructionDelivery: params.instructionDelivery,
        catalogRevision: contentHash,
        name: skill.name,
        promptListed: promptListed.has(skill.name),
        description: [skill.description, skill.locationNote].filter(Boolean).join("\n"),
        location: resolveSkillReadPath(skill),
        locationNote: skill.locationNote,
        source: {
          filePath: skill.filePath,
          readContent: sandbox?.enabled ? deliveredContent : skill.readContent,
        },
        reader,
        resourceRoot,
        assertCurrent,
        readSearchContent,
      };
    });
}
