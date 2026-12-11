import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTHORIZE_URL,
  fetchMock,
  installDelegationFixtures,
  minted,
  MINT_URL,
  plugin,
  SESSION,
} from "./admin-delegation.test-helpers.js";
import { parseFiMailAttachmentSource } from "./mail-attachment-source.js";

installDelegationFixtures();

const ROOM_DOC_URL =
  "https://fi.example.test/fi/api/a/datarooms/room-82-sussex/documents/doc-rfi-003/file?download=1";
const PROJECT_DOC_URL =
  "https://fi.example.test/fi/api/a/82-sussex-spe-llc/docs/doc-payoff-01/file?download=1";
const pdfBytes = Buffer.from("%PDF-1.7 RFI-003 combined binder\n");
const pdfSha256 = createHash("sha256").update(pdfBytes).digest("hex");

type ResolveHandoff = {
  resolveAttachment: (
    context: OpenClawPluginToolContext,
    source: unknown,
  ) => Promise<{ bytes: Buffer; fileName: string; contentType: string; sha256: string }>;
};

let workspace: string;
beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "fi-mail-attach-source-"));
});
afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

async function provenAdminTurn(contextOverrides: Partial<OpenClawPluginToolContext> = {}) {
  const turn = plugin();
  await turn.arrive();
  await turn.start();
  const handoff = turn.runtimeContext("slack", "fi-file-artifacts") as ResolveHandoff;
  const context = {
    runId: "run-1",
    agentId: "cellect-fi-admin",
    sessionKey: SESSION,
    sessionId: "session-1",
    messageChannel: "slack",
    requesterSenderId: "U0ADMIN001",
    workspaceDir: workspace,
    assertInvocationCurrent: vi.fn(),
    ...contextOverrides,
  } as OpenClawPluginToolContext;
  return { turn, handoff, context };
}

describe("parseFiMailAttachmentSource", () => {
  it("accepts documentId with either roomId or projectSlug, or artifactId alone", () => {
    expect(
      parseFiMailAttachmentSource({
        documentId: "doc-rfi-003",
        roomId: "room-82-sussex",
      }),
    ).toEqual({
      kind: "document",
      documentId: "doc-rfi-003",
      roomId: "room-82-sussex",
    });
    expect(
      parseFiMailAttachmentSource({
        documentId: "doc-payoff-01",
        projectSlug: "82-sussex-spe-llc",
        name: "Payoff.pdf",
      }),
    ).toEqual({
      kind: "document",
      documentId: "doc-payoff-01",
      projectSlug: "82-sussex-spe-llc",
      name: "Payoff.pdf",
    });
    expect(
      parseFiMailAttachmentSource({
        artifactId: "ga_12345678-1234-1234-1234-1234567890ab",
      }),
    ).toEqual({
      kind: "artifact",
      artifactId: "ga_12345678-1234-1234-1234-1234567890ab",
    });
  });

  it("refuses path traversal, mixed selectors, missing roomId/projectSlug, or unsafe names", () => {
    expect(() =>
      parseFiMailAttachmentSource({
        documentId: "doc-1",
        roomId: "room-1",
        projectSlug: "proj-1",
      }),
    ).toThrow(/either roomId or projectSlug/i);
    expect(() => parseFiMailAttachmentSource({ documentId: "doc-1" })).toThrow(
      /either roomId or projectSlug/i,
    );
    expect(() =>
      parseFiMailAttachmentSource({
        documentId: "../etc/passwd",
        roomId: "room-1",
      }),
    ).toThrow(/Invalid Fi documentId/i);
    expect(() =>
      parseFiMailAttachmentSource({
        documentId: "doc-1",
        projectSlug: "../other",
      }),
    ).toThrow(/Invalid Fi projectSlug/i);
    expect(() =>
      parseFiMailAttachmentSource({
        documentId: "doc-1",
        roomId: "room-1",
        name: "../secret.pdf",
      }),
    ).toThrow(/safe attachment filename/i);
    expect(() =>
      parseFiMailAttachmentSource({
        artifactId: "ga_12345678-1234-1234-1234-1234567890ab",
        documentId: "doc-1",
        roomId: "room-1",
      }),
    ).toThrow(/either artifactId or documentId/i);
  });
});

describe("fi-file-artifacts resolveAttachment (Fi-admin)", () => {
  it("downloads a Data Room document under the verified requester's Fi-admin delegation and extracts RFC 5987 filename", async () => {
    const { handoff, context } = await provenAdminTurn();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === MINT_URL) {
        return minted();
      }
      if (url === AUTHORIZE_URL) {
        return new Response(
          JSON.stringify({ ok: true, agentId: "cellect-fi-admin", orgId: "org-a" }),
        );
      }
      if (url === ROOM_DOC_URL) {
        return new Response(pdfBytes, {
          status: 200,
          headers: {
            "content-type": "application/pdf; charset=binary",
            "content-disposition":
              "attachment; filename=\"fallback.pdf\"; filename*=UTF-8''82%20Sussex%20%E2%80%94%20RFI-003.pdf",
          },
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const resolved = await handoff.resolveAttachment(context, {
      documentId: "doc-rfi-003",
      roomId: "room-82-sussex",
    });

    expect(resolved.bytes.equals(pdfBytes)).toBe(true);
    expect(resolved.fileName).toBe("82 Sussex — RFI-003.pdf");
    expect(resolved.contentType).toBe("application/pdf");
    expect(resolved.sha256).toBe(pdfSha256);
    const docCall = fetchMock.mock.calls.find(([url]) => url === ROOM_DOC_URL);
    expect(docCall).toBeTruthy();
  });

  it("downloads a project library document when projectSlug is supplied and honors explicit name override", async () => {
    const { handoff, context } = await provenAdminTurn();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === MINT_URL) {
        return minted();
      }
      if (url === AUTHORIZE_URL) {
        return new Response(
          JSON.stringify({ ok: true, agentId: "cellect-fi-admin", orgId: "org-a" }),
        );
      }
      if (url === PROJECT_DOC_URL) {
        return new Response(pdfBytes, {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "content-disposition": 'attachment; filename="original.pdf"',
          },
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const resolved = await handoff.resolveAttachment(context, {
      documentId: "doc-payoff-01",
      projectSlug: "82-sussex-spe-llc",
      name: "82-Sussex-Payoff.pdf",
    });

    expect(resolved.fileName).toBe("82-Sussex-Payoff.pdf");
    expect(resolved.sha256).toBe(pdfSha256);
  });

  it("refuses Fi-admin when requester is unverified, when Fi returns 403/404, or when artifactId is passed", async () => {
    const { handoff, context } = await provenAdminTurn();
    await expect(
      handoff.resolveAttachment(context, {
        artifactId: "ga_12345678-1234-1234-1234-1234567890ab",
      }),
    ).rejects.toThrow(/only to Fi-user/i);

    await expect(
      handoff.resolveAttachment(
        { ...context, requesterSenderId: "U0UNPROVEN9" },
        { documentId: "doc-rfi-003", roomId: "room-82-sussex" },
      ),
    ).rejects.toThrow(/verified requester/i);

    fetchMock.mockImplementation(async (url: string) => {
      if (url === MINT_URL) {
        return minted();
      }
      if (url === AUTHORIZE_URL) {
        return new Response(
          JSON.stringify({ ok: true, agentId: "cellect-fi-admin", orgId: "org-a" }),
        );
      }
      if (url === ROOM_DOC_URL) {
        return new Response("Forbidden", { status: 403 });
      }
      return new Response("unexpected", { status: 500 });
    });
    await expect(
      handoff.resolveAttachment(context, {
        documentId: "doc-rfi-003",
        roomId: "room-82-sussex",
      }),
    ).rejects.toThrow(/not authorized/i);
  });

  it("refuses oversized Fi documents above the 150 MB mail ceiling", async () => {
    const { handoff, context } = await provenAdminTurn();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === MINT_URL) {
        return minted();
      }
      if (url === AUTHORIZE_URL) {
        return new Response(
          JSON.stringify({ ok: true, agentId: "cellect-fi-admin", orgId: "org-a" }),
        );
      }
      if (url === ROOM_DOC_URL) {
        return new Response(pdfBytes, {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "content-length": String(151 * 1024 * 1024),
          },
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    await expect(
      handoff.resolveAttachment(context, {
        documentId: "doc-rfi-003",
        roomId: "room-82-sussex",
      }),
    ).rejects.toThrow(/150 MB/i);
  });
});
