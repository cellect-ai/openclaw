import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stringEnum } from "openclaw/plugin-sdk/channel-actions";
import type {
  AnyAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/core";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type } from "typebox";
import {
  delegatedFetch,
  delegatedJson,
  exchange,
  pathSegment,
  readFiResponse,
} from "./fi-delegation.js";
import { downloadDriveFile, driveFilingExportArgs, requireMailbox } from "./gam.js";
import { generatedFileAction } from "./generated-artifacts.js";
import { MAX_SLACK_FILE_BYTES } from "./slack-files.js";

const DIRECT_SLACK_SESSION = /^agent:[^:]+:slack:direct:/i;

function orgRoot(orgSlug: string) {
  return `/api/${encodeURIComponent(orgSlug)}`;
}

// ── fi_user_deliver_file ─────────────────────────────────────────────

const DeliverSchema = Type.Object(
  {
    action: Type.Optional(
      stringEnum(["prepare", "register", "inspect", "deliver", "reconcile"] as const),
    ),
    fileName: Type.Optional(Type.String({ minLength: 1, maxLength: 180 })),
    artifactId: Type.Optional(Type.String({ pattern: "^ga_[0-9a-f-]{36}$" })),
    documentId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    project: Type.Optional(
      Type.String({ minLength: 1, maxLength: 200, description: "Project slug of the document." }),
    ),
    driveFileId: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_-]+$" })),
    via: Type.Optional(
      stringEnum(["dm", "link"] as const, {
        description:
          "dm: use only when the requester explicitly asks for a DM. link: an authenticated Fi document link with existing access checks. Generated files default to the current Slack channel/thread; existing documents default to link outside a DM. Never switch a collaborative conversation to DM on your own.",
      }),
    ),
    message: Type.Optional(
      Type.String({
        maxLength: 1_000,
        description:
          "Caption for existing document delivery. Generated artifacts are attached without a caption; describe them in your final reply after the receipt.",
      }),
    ),
  },
  { additionalProperties: false },
);

type DeliverInput = {
  action?: "prepare" | "register" | "inspect" | "deliver" | "reconcile";
  fileName?: string;
  artifactId?: string;
  documentId?: string;
  project?: string;
  driveFileId?: string;
  via?: "dm" | "link";
  message?: string;
};

async function sendSlackDm(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
  requesterSenderId: string,
  filePath: string,
  text: string,
) {
  const adapter = await api.runtime.channel.outbound.loadAdapter("slack");
  if (!adapter?.sendMedia) {
    throw new Error("Slack file delivery is unavailable");
  }
  const cfg = context.getRuntimeConfig?.() ?? context.runtimeConfig ?? context.config ?? api.config;
  return adapter.sendMedia({
    cfg,
    to: `user:${requesterSenderId}`,
    text,
    mediaUrl: filePath,
    mediaLocalRoots: [path.dirname(filePath)],
    mediaReadFile: (candidate: string) => fs.readFile(candidate),
    forceDocument: true,
    ...(context.agentAccountId ? { accountId: context.agentAccountId } : {}),
  });
}

export function createDeliverFileTool(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
): AnyAgentTool {
  return {
    name: "fi_user_deliver_file",
    label: "Send me a file",
    description:
      "Deliver a file in the current conversation. For a new workbook/PDF/CSV: action=prepare returns this session's outputDirectory; generate and validate the file there; action=register with fileName returns artifactId; action=deliver with artifactId attaches it in the current Slack channel/thread and returns a receipt; this works in Slack only — in Matrix, including a Matrix reply in a Slack thread, file it with fi_user_dataroom instead. An existing DM stays in that DM. Use via=dm only after an explicit requester instruction. action=inspect with fileName displays a PNG/JPEG preview generated in that directory. Existing Fi documents use documentId + project and default to an authenticated link outside a DM; own Drive files use driveFileId. via=link requires an existing Fi document. Never silently switch destinations, expose internal paths as downloads, or claim delivery before a successful receipt. Retain artifacts for retry.",
    parameters: DeliverSchema,
    async execute(_toolCallId, raw) {
      const input = raw as DeliverInput;
      if (input.action || input.artifactId) {
        if (input.documentId || input.driveFileId) {
          throw new Error("Generated-artifact actions cannot also select a Fi or Drive document");
        }
        return generatedFileAction(api, context, input);
      }
      const { delegation, config, identity } = await exchange(api, context);
      if (Boolean(input.documentId) === Boolean(input.driveFileId)) {
        throw new Error("Provide exactly one of documentId or driveFileId");
      }
      const inDirect = DIRECT_SLACK_SESSION.test(context.sessionKey ?? "");
      const via = input.via ?? (inDirect ? "dm" : "link");
      if (via === "dm" && identity.channel !== "slack") {
        throw new Error("Direct-message delivery is available on Slack; use via=link here");
      }
      const text = input.message?.trim() || "Here is the file you asked for.";

      if (input.driveFileId) {
        if (via !== "dm" || identity.channel !== "slack") {
          throw new Error("Drive files are delivered by Slack DM; open Drive for a link");
        }
        const mailbox = requireMailbox(delegation, "Google Drive");
        const downloaded = await downloadDriveFile({
          config,
          mailbox,
          fileId: input.driveFileId,
          exportArgs: driveFilingExportArgs,
        });
        try {
          await sendSlackDm(api, context, identity.requesterSenderId, downloaded.filePath, text);
          return jsonResult({ delivered: "slack_dm", file: downloaded.metadata.name });
        } finally {
          await fs.rm(downloaded.tempDir, { recursive: true, force: true });
        }
      }

      const documentId = decodeURIComponent(pathSegment(input.documentId, "documentId"));
      if (via === "link") {
        const shared = (await delegatedJson(
          config,
          delegation,
          `${orgRoot(delegation.user.orgSlug)}/documents/share`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              documentId,
              ...(input.project ? { project: input.project } : {}),
            }),
          },
          "Fi document share",
        )) as { url?: string; libraryUrl?: string; access?: string; document?: unknown };
        return jsonResult({
          delivered: "link",
          url: shared.url,
          libraryUrl: shared.libraryUrl,
          access: shared.access,
          document: shared.document,
        });
      }

      if (identity.channel !== "slack") {
        throw new Error("Direct-message delivery is available on Slack only");
      }
      const project = pathSegment(input.project, "project");
      const response = await delegatedFetch(
        config,
        delegation,
        `${orgRoot(delegation.user.orgSlug)}/${project}/docs/${encodeURIComponent(documentId)}/file?download=1`,
        { method: "GET" },
      );
      if (!response.ok) {
        const detail = await readFiResponse(response);
        throw new Error(
          `Fi document download failed (${response.status}): ${String(detail).slice(0, 300)}`,
        );
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_SLACK_FILE_BYTES) {
        throw new Error("That document is too large to attach; use via=link");
      }
      const disposition = response.headers.get("content-disposition") ?? "";
      const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
      const fileName = path
        .basename(decodeURIComponent(named ?? `${documentId}.pdf`))
        .replace(/[^\w.\- ]+/g, "_");
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-fi-user-deliver-"));
      try {
        const filePath = path.join(tempDir, fileName || "document");
        await fs.writeFile(filePath, bytes);
        await sendSlackDm(api, context, identity.requesterSenderId, filePath, text);
        return jsonResult({ delivered: "slack_dm", file: fileName, bytes: bytes.byteLength });
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    },
  };
}
