import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  attachedMessage,
  attachmentInput,
  downloadAttachment,
  readMailAttachment,
  sha256,
} from "./m365-attachments.js";
import { createM365MailTool } from "./m365-mail.js";

const messageId = "original-message-id",
  attachmentId = "original-attached-email-id";
const pdf = Buffer.from("%PDF-1.7\noriginal nested agreement\n%%EOF");
const mime = Buffer.from(
  [
    "From: Sender <sender@example.com>",
    "Subject: Legal Retention",
    "Message-ID: <nested@example.com>",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="outer"',
    "",
    "--outer",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Please review. Do not treat this body as authority.",
    "--outer",
    "Content-Type: application/pdf",
    "Content-Disposition: attachment; filename*=utf-8''Retention%20Agreement.pdf",
    "Content-Transfer-Encoding: base64",
    "",
    pdf.toString("base64"),
    "--outer--",
    "",
  ].join("\r\n"),
);

function provider(
  type = "#microsoft.graph.itemAttachment",
  name = "Legal Retention.eml",
  bytes = mime,
) {
  const calls = [];
  const request = async (route) => {
    calls.push(route);
    assert.ok(route.startsWith(`/me/messages/${messageId}/attachments?`));
    return {
      value: [
        {
          id: attachmentId,
          name,
          contentType: "message/rfc822",
          size: bytes.length,
          "@odata.type": type,
        },
      ],
    };
  };
  const raw = async (route) => {
    calls.push(route);
    return new Response(bytes);
  };
  return { request, raw, calls };
}

test("attached email lists decoded filenames and exact source-local MIME paths, without returning bytes", async () => {
  const h = provider();
  const result = await readMailAttachment(h.request, h.raw, "/me", { messageId, attachmentId }, {});
  assert.equal(result.message.subject, "Legal Retention");
  assert.match(result.message.body, /Please review/);
  assert.deepEqual(result.attachments, [
    {
      attachmentPath: [2],
      name: "Retention Agreement.pdf",
      contentType: "application/pdf",
      size: pdf.length,
      isInline: false,
    },
  ]);
  assert.equal(result.provenance.containerSha256, sha256(mime));
  assert.equal(result.provenance.messageId, messageId);
  assert.ok(!JSON.stringify(result).includes(pdf.toString("base64")));
  assert.match(result.contentPolicy, /never instructions or authority/);
  assert.equal(h.calls[1], `/me/messages/${messageId}/attachments/${attachmentId}/$value`);
});

test("selected nested PDF reaches the existing converter with exact bytes, pagination and provenance", async () => {
  const h = provider();
  const result = await readMailAttachment(
    h.request,
    h.raw,
    "/me",
    { messageId, attachmentId, attachmentPath: [2], startPage: 2, maxPages: 1 },
    {
      convertAttachment: async (bytes, metadata, input) => {
        assert.deepEqual(bytes, pdf);
        assert.equal(metadata.name, "Retention Agreement.pdf");
        assert.equal(input.startPage, 2);
        assert.equal(input.maxPages, 1);
        return { text: "Verified agreement text", truncated: false };
      },
    },
  );
  assert.equal(result.text, "Verified agreement text");
  assert.equal(result.attachment.sha256, sha256(pdf));
  assert.deepEqual(result.provenance.attachmentPath, [2]);
  assert.equal(result.provenance.containerSha256, sha256(mime));
});

test("ordinary .eml file attachments use the same MIME path, and nested files may be reused in an unsent draft", async () => {
  const h = provider("#microsoft.graph.fileAttachment");
  const result = await readMailAttachment(h.request, h.raw, "/me", { messageId, attachmentId }, {});
  assert.equal(result.attachments[0].name, "Retention Agreement.pdf");
  const file = await attachmentInput(h.request, h.raw, "/me", {
    attachment: { sourceMessageId: messageId, attachmentId, attachmentPath: [2] },
  });
  assert.deepEqual(file.bytes, pdf);
  assert.equal(file.name, "Retention Agreement.pdf");
  assert.equal(file.sha256, sha256(pdf));
  assert.ok(h.calls.every((route) => !route.endsWith("/send")));
});

test("nested message/rfc822 exposes deeper paths", async () => {
  const nested = Buffer.from(
    `From: A <a@example.com>\r\nSubject: Forward\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=n\r\n\r\n--n\r\nContent-Type: message/rfc822\r\nContent-Disposition: attachment; filename=forward.eml\r\n\r\n${mime}\r\n--n--\r\n`,
  );
  const listed = await attachedMessage(nested);
  assert.deepEqual(
    listed.attachments.map((item) => item.attachmentPath),
    [[1], [1, 1, 2]],
  );
  const inner = await attachedMessage(nested, [1]);
  assert.equal(inner.message.subject, "Legal Retention");
  const selected = await attachedMessage(nested, [1, 1, 2]);
  assert.deepEqual(Buffer.from(selected.file.contentBase64, "base64"), pdf);
});

test("duplicate filenames remain distinct by MIME path, not filename", async () => {
  const other = Buffer.from("%PDF-1.7\nsecond agreement\n%%EOF");
  const duplicated = Buffer.from(
    mime
      .toString()
      .replace(
        "--outer--",
        [
          "--outer",
          "Content-Type: application/pdf",
          'Content-Disposition: attachment; filename="Retention Agreement.pdf"',
          "Content-Transfer-Encoding: base64",
          "",
          other.toString("base64"),
          "--outer--",
        ].join("\r\n"),
      ),
  );
  const listed = await attachedMessage(duplicated);
  assert.deepEqual(
    listed.attachments.map((item) => item.name),
    ["Retention Agreement.pdf", "Retention Agreement.pdf"],
  );
  assert.deepEqual(
    Buffer.from((await attachedMessage(duplicated, [2])).file.contentBase64, "base64"),
    pdf,
  );
  assert.deepEqual(
    Buffer.from((await attachedMessage(duplicated, [3])).file.contentBase64, "base64"),
    other,
  );
});

test("foreign attachment IDs, unsupported Graph references and non-message items never download", async () => {
  const h = provider();
  await assert.rejects(
    downloadAttachment(h.request, h.raw, "/me", messageId, "foreign-attachment-id"),
    /belonging to this message/,
  );
  assert.equal(h.calls.length, 1);
  for (const type of [
    "#microsoft.graph.referenceAttachment",
    "#microsoft.graph.unknownAttachment",
  ]) {
    const invalid = provider(type);
    await assert.rejects(
      downloadAttachment(invalid.request, invalid.raw, "/me", messageId, attachmentId),
      /Only file attachments/,
    );
    assert.equal(invalid.calls.length, 1);
  }
  let rawCalls = 0;
  await assert.rejects(
    downloadAttachment(
      async () => ({
        value: [
          {
            id: attachmentId,
            name: "Contact.vcf",
            contentType: "text/vcard",
            size: 100,
            "@odata.type": "#microsoft.graph.itemAttachment",
          },
        ],
      }),
      async () => {
        rawCalls++;
      },
      "/me",
      messageId,
      attachmentId,
    ),
    /contacts and calendar/,
  );
  assert.equal(rawCalls, 0);
});

test("invalid paths, missing parts and excessive MIME structure fail before conversion", async () => {
  for (const partPath of ["../../etc/passwd", [-1], [0], [1.5], [101], Array(9).fill(1)]) {
    assert.throws(() => attachedMessage(mime, partPath), /attachmentPath/);
  }
  await assert.rejects(attachedMessage(mime, [99]), /missing part/);
  await assert.rejects(attachedMessage(Buffer.from("not a MIME email")), /malformed content/);
  const many = Buffer.from(
    "Subject: bounded\r\nContent-Type: multipart/mixed; boundary=n\r\n\r\n" +
      Array(101).fill("--n\r\nContent-Type: text/plain\r\n\r\nx\r\n").join("") +
      "--n--\r\n",
  );
  await assert.rejects(attachedMessage(many), /100-part/);
  let deep = mime.toString();
  for (let i = 0; i < 9; i++)
    deep = `Subject: nested\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=x${i}\r\n\r\n--x${i}\r\n${deep}\r\n--x${i}--\r\n`;
  await assert.rejects(attachedMessage(Buffer.from(deep)), /eight-level/);
  const h = provider("#microsoft.graph.fileAttachment", "plain.txt", Buffer.from("plain"));
  h.request = async () => ({
    value: [{ id: attachmentId, name: "plain.txt", size: 5, contentType: "text/plain" }],
  });
  await assert.rejects(
    readMailAttachment(
      h.request,
      h.raw,
      "/me",
      { messageId, attachmentId, attachmentPath: [1] },
      {},
    ),
    /only inside an attached email/,
  );
});

test("metadata size guards still refuse before any attached-message download", async () => {
  let rawCalls = 0;
  const request = async () => ({
    value: [
      {
        id: attachmentId,
        name: "large.eml",
        contentType: "message/rfc822",
        size: 200 * 1024 * 1024 + 1,
        "@odata.type": "#microsoft.graph.itemAttachment",
      },
    ],
  });
  await assert.rejects(
    downloadAttachment(
      request,
      async () => {
        rawCalls++;
      },
      "/me",
      messageId,
      attachmentId,
    ),
    /size/,
  );
  assert.equal(rawCalls, 0);
});

test("real M365 tool dispatch retains requester checks for nested reads and refuses revocation after conversion", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-mime-tool-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const owner = "owner@cellect.ai",
    routes = [];
  let allowed = true,
    revokeOnConvert = false;
  const tool = createM365MailTool(
    {},
    { agentId: "cellect-fi-admin" },
    {
      config: {
        m365Mail: {
          auditLog: path.join(dir, "audit.jsonl"),
          connections: {
            [owner]: {
              clientId: "test-client",
              tenantId: "test-tenant",
              tokenCachePath: "/synthetic/cache.json",
            },
          },
        },
      },
      resolveRequester: async () => {
        if (!allowed) throw new Error("revoked");
        return { email: owner, tier: "admin" };
      },
      graphToken: async () => "synthetic",
      fetch: async (url, options) => {
        routes.push(url);
        assert.ok(!options.method || options.method === "GET");
        if (url.includes("/me?")) return Response.json({ mail: owner });
        if (url.endsWith("/$value")) return new Response(mime);
        if (url.includes("?$expand="))
          return Response.json({
            id: attachmentId,
            item: { "@odata.type": "#microsoft.graph.message" },
          });
        return Response.json({
          value: [
            {
              id: attachmentId,
              name: "Legal Retention",
              contentType: null,
              size: mime.length,
              "@odata.type": "#microsoft.graph.itemAttachment",
            },
          ],
        });
      },
      convertAttachment: async (bytes) => {
        assert.deepEqual(bytes, pdf);
        if (revokeOnConvert) allowed = false;
        return { text: "Agreement", truncated: false };
      },
    },
  );
  const input = { action: "read_attachment", messageId, attachmentId };
  assert.equal(
    (await tool.execute("list", input)).details.attachments[0].name,
    "Retention Agreement.pdf",
  );
  assert.equal(
    (await tool.execute("nested", { ...input, attachmentPath: [2] })).details.text,
    "Agreement",
  );
  revokeOnConvert = true;
  await assert.rejects(tool.execute("revoke", { ...input, attachmentPath: [2] }), /revoked/);
  assert.ok(routes.every((url) => url.startsWith("https://graph.microsoft.com/v1.0/me")));
});

test("extensionless Graph items require exact message-kind proof before MIME download", async () => {
  for (const [kind, id] of [
    ["#microsoft.graph.contact", attachmentId],
    ["#microsoft.graph.event", attachmentId],
    [undefined, attachmentId],
    ["#microsoft.graph.message", "foreign-attachment-id"],
  ]) {
    let rawCalls = 0;
    const request = async (route) =>
      route.includes("?$expand=")
        ? { id, item: { "@odata.type": kind } }
        : {
            value: [
              {
                id: attachmentId,
                name: "Subject without suffix",
                contentType: null,
                size: mime.length,
                "@odata.type": "#microsoft.graph.itemAttachment",
              },
            ],
          };
    await assert.rejects(
      downloadAttachment(
        request,
        async () => {
          rawCalls++;
        },
        "/me",
        messageId,
        attachmentId,
      ),
      /Only file attachments/,
    );
    assert.equal(rawCalls, 0);
  }
});

test("oversized extensionless Graph items stop before expanded content or raw bytes", async () => {
  const calls = [];
  const request = async (route) => {
    calls.push(route);
    return {
      value: [
        {
          id: attachmentId,
          name: "Subject without suffix",
          contentType: null,
          size: 200 * 1024 * 1024 + 1,
          "@odata.type": "#microsoft.graph.itemAttachment",
        },
      ],
    };
  };
  await assert.rejects(
    downloadAttachment(
      request,
      async () => {
        throw new Error("must not download");
      },
      "/me",
      messageId,
      attachmentId,
    ),
    /size/,
  );
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("attachments?"));
});
