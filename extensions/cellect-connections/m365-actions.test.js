import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mailWrite, mutateOnce } from "./m365-actions.js";
import {
  attachmentInput,
  boundedBytes,
  downloadAttachment,
  readMailAttachment,
  uploadAttachment,
} from "./m365-attachments.js";

const OWNER = "owner@cellect.ai",
  DRAFT = "draft-id-immutable",
  SOURCE = "original-message-id";
async function harness(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-writes-"));
  try {
    const calls = [],
      files = new Map();
    let revision = 1,
      sendCalls = 0;
    const state = {
      id: DRAFT,
      changeKey: "revision-1",
      isDraft: true,
      from: { emailAddress: { address: OWNER } },
      toRecipients: [{ emailAddress: { address: "recipient@example.com" } }],
      ccRecipients: [],
      bccRecipients: [],
      body: { contentType: "html", content: "<p>Reviewed draft.</p>" },
      subject: "Subject",
      webLink: "https://outlook.test/draft",
    };
    const request = async (route, options = {}) => {
      calls.push({ route, ...options });
      if (route.includes("/attachments?"))
        return {
          value: [...files].map(([id, file]) => ({
            id,
            name: file.name,
            size: file.bytes.length,
            contentType: "text/plain",
          })),
        };
      if (route.endsWith("/attachments") && options.method === "POST") {
        files.set("attachment-created-id", {
          name: options.body.name,
          bytes: Buffer.from(options.body.contentBytes, "base64"),
        });
        return { id: "attachment-created-id" };
      }
      if (
        (route.endsWith("/messages") && options.method === "POST") ||
        /\/createReply(?:All)?$/.test(route)
      ) {
        Object.assign(state, options.body.message ?? options.body);
        return structuredClone(state);
      }
      if (options.method === "PATCH") {
        Object.assign(state, options.body);
        state.changeKey = `revision-${++revision}`;
        return structuredClone(state);
      }
      if (route.includes("/mailFolders/"))
        return { id: route.includes("sentitems") ? "sent-folder-id" : "destination-folder-id" };
      if (route.endsWith("/move")) {
        state.parentFolderId = options.body.destinationId;
        return structuredClone(state);
      }
      return structuredClone(state);
    };
    const rawRequest = async (route, options = {}) => {
      if (route.endsWith("/send")) {
        sendCalls++;
        state.isDraft = false;
        state.sentDateTime = "2026-10-20T00:00:00Z";
        state.parentFolderId = "sent-folder-id";
        calls.push({ route, ...options });
        return { status: 202 };
      }
      const key = decodeURIComponent(route.split("/attachments/")[1]?.split("/")[0] ?? "");
      return new Response(files.get(key)?.bytes ?? Buffer.from("absent"));
    };
    const defaults = {
      root: "/me",
      mailbox: OWNER,
      requester: { email: OWNER },
      config: { m365Mail: { auditLog: path.join(dir, "audit.jsonl") } },
      request,
      rawRequest,
      fetchUpload: async () => {
        throw new Error("unexpected upload");
      },
      verifyCurrent: async () => {},
      audit: async () => {},
    };
    await run({
      state,
      calls,
      files,
      dir,
      request,
      rawRequest,
      defaults,
      sends: () => sendCalls,
      write: (input) =>
        mailWrite({ ...defaults, input: { operationId: "operation_0000000001", ...input } }),
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("new draft preserves explicit HTML paragraph breaks, recipients and verified sender without sending", () =>
  harness(async (h) => {
    const result = await h.write({
      action: "draft",
      subject: "Proposal",
      to: ["recipient@example.com"],
      cc: ["copy@example.com"],
      bodyText: "First paragraph.\n\nSecond & final.\nRegards",
    });
    assert.equal(result.sent, false);
    assert.equal(result.verified, true);
    assert.equal(h.sends(), 0);
    assert.equal(h.state.body.contentType, "html");
    assert.equal(
      h.state.body.content,
      "<p>First paragraph.</p>\n<p>Second &amp; final.<br>Regards</p>",
    );
    assert.deepEqual(result.cc, ["copy@example.com"]);
  }));

test("reply drafts use createReplyAll with an explicit message HTML body, never Comment", () =>
  harness(async (h) => {
    await h.write({
      action: "reply_draft",
      messageId: SOURCE,
      replyAll: true,
      bodyHtml: "<p>Thanks.</p><p>Next steps.</p>",
    });
    const call = h.calls.find((call) => call.route.endsWith("createReplyAll"));
    assert.equal(call.body.message.body.contentType, "html");
    assert.equal(call.body.Comment, undefined);
    assert.equal(call.body.comment, undefined);
    assert.equal(h.sends(), 0);
  }));

// Production 2026-11-11: Exchange saved a reply's paragraphs as "</p><p>" (dropping the "\n" between them) inside its own
// html/body wrapper above the quoted thread, and verification refused a correct draft as "HTML formatting could not be verified".
function exchangeLike(h, rewrite) {
  return async (route, options = {}) => {
    const result = await h.request(route, options);
    if (/\/createReply(?:All)?$/.test(route)) {
      h.state.body = {
        contentType: "html",
        content: `<html><head></head><body>${rewrite(h.state.body.content)}<hr><div>quoted thread</div></body></html>`,
      };
      return structuredClone(h.state);
    }
    return result;
  };
}

test("a reply draft verifies when Exchange only reflows whitespace between tags", () =>
  harness(async (h) => {
    const result = await mailWrite({
      ...h.defaults,
      request: exchangeLike(h, (html) => html.replace(/>\s+</g, "><")),
      input: {
        operationId: "operation_0000000001",
        action: "reply_draft",
        messageId: SOURCE,
        bodyText:
          "Hi there,\n\nAttached is the requested file, a--b-c.pdf, for the project.\n\nBest",
      },
    });
    assert.equal(result.verified, true);
    assert.equal(result.sent, false);
    assert.equal(h.sends(), 0);
  }));

test("a reply draft whose saved text differs is still refused", () =>
  harness(async (h) => {
    await assert.rejects(
      mailWrite({
        ...h.defaults,
        request: exchangeLike(h, (html) =>
          html.replace(/>\s+</g, "><").replace("requested", "other"),
        ),
        input: {
          operationId: "operation_0000000001",
          action: "reply_draft",
          messageId: SOURCE,
          bodyText: "Hi there,\n\nAttached is the requested file.\n\nBest",
        },
      }),
      /HTML formatting could not be verified/,
    );
    assert.equal(h.sends(), 0);
  }));

test("Exchange may save escaped apostrophes as literal text without changing paragraphs", () =>
  harness(async (h) => {
    const input = {
      operationId: "operation_0000000001",
      action: "reply_draft",
      messageId: SOURCE,
      bodyText: "I won't commit to Monday.\n\nLet's verify the GC first.\nAlex",
    };
    const result = await mailWrite({
      ...h.defaults,
      request: exchangeLike(h, (html) => html.replace(/&#39;/g, "'").replace(/>\s+</g, "><")),
      input,
    });
    assert.equal(result.verified, true);
    assert.equal(h.sends(), 0);
  }));

test("apostrophe normalization still refuses lost paragraph breaks or changed words", () =>
  harness(async (h) => {
    await assert.rejects(
      mailWrite({
        ...h.defaults,
        request: exchangeLike(h, (html) =>
          html.replace(/&#39;/g, "'").replace(/<\/p>\s*<p>/g, " "),
        ),
        input: {
          operationId: "operation_0000000001",
          action: "reply_draft",
          messageId: SOURCE,
          bodyText: "I won't commit to Monday.\n\nLet's verify first.",
        },
      }),
      /HTML formatting could not be verified/,
    );
    assert.equal(h.sends(), 0);
  }));

// Production 2026-11-24: a reply from the alias alex@shape-technology.com was saved correctly, but Exchange stored
// "&quot;" and "&ndash;" as the characters, and verification refused it as "HTML formatting could not be verified".
const DECODING_EXCHANGE = (html) =>
  html
    .replace(/>\s+</g, "><")
    .replace(/&quot;/g, '"')
    .replace(/&ndash;/g, "–")
    .replace(/&#39;/g, "'")
    .replace(/&egrave;/g, "è");
const PRODUCTION_BODY =
  "<p>Federico -</p><p>Sorry to hear, hope you're feeling better.</p><p>The earlier version went out under " +
  "&quot;305 Red Brick Inc&quot; before we confirmed the name, so we regenerated it &ndash; only the entity name changed. " +
  "Perch&egrave; it&#39;s 5 &lt; 6 &amp; done.</p><p>Kinds regards,<br>Alex Lyashok</p>";

test("a reply draft from a verified alias verifies when Exchange decodes character references", () =>
  harness(async (h) => {
    const ALIAS = "alias@shape.example";
    const request = async (route, options = {}) =>
      route.startsWith("/me?$select=mail")
        ? {
            mail: OWNER,
            userPrincipalName: OWNER,
            proxyAddresses: [`SMTP:${OWNER}`, `smtp:${ALIAS}`],
          }
        : exchangeLike(h, DECODING_EXCHANGE)(route, options);
    const result = await mailWrite({
      ...h.defaults,
      request,
      input: {
        operationId: "operation_0000000001",
        action: "reply_draft",
        messageId: SOURCE,
        replyAll: true,
        from: ALIAS,
        bodyHtml: PRODUCTION_BODY,
      },
    });
    assert.equal(result.verified, true);
    assert.equal(result.from, ALIAS);
    assert.equal(result.sent, false);
    assert.equal(h.sends(), 0);
  }));

test("plain-text bodies with quotes verify when Exchange decodes the escapes the tool wrote", () =>
  harness(async (h) => {
    const result = await mailWrite({
      ...h.defaults,
      request: exchangeLike(h, DECODING_EXCHANGE),
      input: {
        operationId: "operation_0000000001",
        action: "reply_draft",
        messageId: SOURCE,
        bodyText: 'The "305 Red Brick Inc" name was wrong.\n\nIt\'s fixed.',
      },
    });
    assert.equal(result.verified, true);
    assert.equal(h.sends(), 0);
  }));

test("reference decoding still refuses changed words and decoded text posing as markup", () =>
  harness(async (h) => {
    await assert.rejects(
      mailWrite({
        ...h.defaults,
        request: exchangeLike(h, (html) =>
          DECODING_EXCHANGE(html).replace("regenerated", "rebuilt"),
        ),
        input: {
          operationId: "operation_0000000001",
          action: "reply_draft",
          messageId: SOURCE,
          bodyHtml: PRODUCTION_BODY,
        },
      }),
      /HTML formatting could not be verified/,
    );
    await assert.rejects(
      mailWrite({
        ...h.defaults,
        request: exchangeLike(h, (html) => html.replace(/<\/p><p>/g, "&lt;/p&gt;&lt;p&gt;")),
        input: {
          operationId: "operation_0000000002",
          action: "reply_draft",
          messageId: SOURCE,
          bodyHtml: "<p>One.</p><p>Two.</p>",
        },
      }),
      /HTML formatting could not be verified/,
    );
    assert.equal(h.sends(), 0);
  }));

test("no-break spacers, Windows-1252 references and all-caps names verify once Exchange decodes them", () =>
  harness(async (h) => {
    const decode = (html) =>
      html
        .replace(/>\s+</g, "><")
        .replace(/&nbsp;/g, " ")
        .replace(/&#150;/g, "–")
        .replace(/&QUOT;/g, '"');
    const result = await mailWrite({
      ...h.defaults,
      request: exchangeLike(h, decode),
      input: {
        operationId: "operation_0000000001",
        action: "reply_draft",
        messageId: SOURCE,
        bodyHtml: "<p>&nbsp;</p><p>Q3 &#150; &QUOT;final&QUOT;</p><p>Alex</p>",
      },
    });
    assert.equal(result.verified, true);
    assert.equal(h.sends(), 0);
  }));

test("a body full of stray angle brackets is checked in linear time", () =>
  harness(async (h) => {
    const started = Date.now();
    await assert.rejects(
      mailWrite({
        ...h.defaults,
        request: exchangeLike(h, () => "<p>other</p>"),
        input: {
          operationId: "operation_0000000001",
          action: "reply_draft",
          messageId: SOURCE,
          bodyHtml: `<p>${"<".repeat(60_000)}</p>`,
        },
      }),
      /HTML formatting could not be verified|valid|too long/i,
    );
    assert.ok(Date.now() - started < 1_000);
  }));

test("draft mutations require the observed revision and never send when it changed", () =>
  harness(async (h) => {
    await assert.rejects(
      h.write({ action: "send_draft", draftId: DRAFT, expectedChangeKey: "stale" }),
      /Draft changed/,
    );
    assert.equal(h.sends(), 0);
  }));

test("explicit sending verifies Sent Items, then replays the durable receipt without another send", () =>
  harness(async (h) => {
    const input = { action: "send_draft", draftId: DRAFT, expectedChangeKey: "revision-1" };
    const result = await h.write(input);
    assert.equal(result.status, "verified-in-sent-items");
    assert.equal(result.sent, true);
    assert.equal((await h.write(input)).replayed, true);
    assert.equal(h.sends(), 1);
  }));

test("an uncertain send remains pending and cannot be issued twice", () =>
  harness(async (h) => {
    let sends = 0;
    const input = {
      action: "send_draft",
      draftId: DRAFT,
      expectedChangeKey: "revision-1",
      operationId: "unknown_send_0000001",
    };
    const write = () =>
      mailWrite({
        ...h.defaults,
        input,
        rawRequest: async () => {
          sends++;
          throw new Error("socket closed after submission");
        },
      });
    await assert.rejects(write(), /socket closed/);
    await assert.rejects(write(), /may already have been applied/);
    assert.equal(sends, 1);
  }));

test("a shared mailbox writer rejects a route that does not match its receipt mailbox", () =>
  harness(async (h) => {
    await assert.rejects(
      mailWrite({
        ...h.defaults,
        root: "/users/other%40cellect.ai",
        input: { action: "mark_read", messageId: SOURCE, isRead: true },
      }),
      /route does not match/,
    );
    assert.equal(h.calls.length, 0);
  }));

test("read status and recoverable trash verify their current mailbox state", () =>
  harness(async (h) => {
    assert.equal(
      (await h.write({ action: "mark_read", messageId: SOURCE, isRead: true })).isRead,
      true,
    );
    const result = await h.write({
      operationId: "trash_operation_00001",
      action: "trash",
      messageId: SOURCE,
    });
    assert.equal(result.folderId, "destination-folder-id");
    assert.equal(result.verified, true);
    assert.ok(!h.calls.some((call) => call.method === "DELETE"));
  }));

test("small attachments are read back and SHA-256 verified without sending", () =>
  harness(async (h) => {
    const result = await h.write({
      action: "attach",
      draftId: DRAFT,
      expectedChangeKey: "revision-1",
      attachment: {
        name: "review.txt",
        contentType: "text/plain",
        contentBase64: Buffer.from("verified attachment").toString("base64"),
      },
    });
    assert.equal(result.attachment.name, "review.txt");
    assert.match(result.attachment.sha256, /^[a-f0-9]{64}$/);
    assert.equal(result.sent, false);
    assert.equal(h.sends(), 0);
  }));

test("received attachments remain message-bound and can be inspected without gateway file paths", () =>
  harness(async (h) => {
    h.files.set("received-attachment-id", {
      name: "agenda.txt",
      bytes: Buffer.from("Meeting agenda"),
    });
    await assert.rejects(
      downloadAttachment(h.request, h.rawRequest, "/me", SOURCE, "foreign-attachment-id"),
      /belonging to this message/,
    );
    const result = await readMailAttachment(
      h.request,
      h.rawRequest,
      "/me",
      { messageId: SOURCE, attachmentId: "received-attachment-id" },
      {},
    );
    assert.equal(result.text, "Meeting agenda");
    assert.equal(result.attachment.name, "agenda.txt");
    assert.ok(!JSON.stringify(result).includes(h.dir));
  }));

test("large uploads use only the provider-issued HTTPS capability without a Graph bearer", async () => {
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 100, 65),
    uploads = [];
  let added = false;
  const request = async (route, options = {}) =>
    route.endsWith("createUploadSession")
      ? { uploadUrl: "https://outlook.office.com/upload?sig=synthetic-capability" }
      : {
          value: added
            ? [
                {
                  id: "large-attachment-id",
                  name: "large.txt",
                  size: bytes.length,
                  contentType: "text/plain",
                },
              ]
            : [],
        };
  const file = await attachmentInput(request, null, "/me", {
    attachment: {
      name: "large.txt",
      contentType: "text/plain",
      contentBase64: bytes.toString("base64"),
    },
  });
  const result = await uploadAttachment(
    request,
    async () => new Response(bytes),
    async (url, init) => {
      uploads.push({ url, init });
      added = true;
      return { status: 201 };
    },
    "/me",
    DRAFT,
    file,
  );
  assert.equal(result.size, bytes.length);
  assert.ok(
    uploads.every((call) => !call.init.headers.authorization && call.init.redirect === "error"),
  );
  assert.ok(!JSON.stringify(result).includes("synthetic-capability"));
});

test("attachment metadata transport overhead does not reject verified file bytes", async () => {
  const bytes = Buffer.from("verified bytes");
  const request = async () => ({
    value: [
      {
        id: "attachment-with-overhead",
        name: "file.txt",
        size: bytes.length + 100,
        contentType: "text/plain",
      },
    ],
  });
  const result = await downloadAttachment(
    request,
    async () => new Response(bytes),
    "/me",
    SOURCE,
    "attachment-with-overhead",
  );
  assert.equal(result.metadata.size, bytes.length);
  assert.equal(result.metadata.reportedSize, bytes.length + 100);
  assert.match(result.metadata.sha256, /^[a-f0-9]{64}$/);
});

test("malicious upload endpoints and oversized attachment streams fail closed", async () => {
  let fetched = false;
  const request = async (route) =>
    route.endsWith("createUploadSession")
      ? { uploadUrl: "https://attacker.example/upload" }
      : { value: [] };
  await assert.rejects(
    uploadAttachment(
      request,
      null,
      async () => {
        fetched = true;
      },
      "/me",
      DRAFT,
      { name: "file.txt", bytes: Buffer.alloc(3 * 1024 * 1024), contentType: "text/plain" },
    ),
    /unexpected attachment upload endpoint/,
  );
  assert.equal(fetched, false);
  await assert.rejects(
    boundedBytes(new Response("too big", { headers: { "content-length": "100" } }), 3),
    /exceeds/,
  );
});

test("mutation retries ignore JSON key ordering but never accept changed content", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-receipt-"));
  try {
    let effects = 0;
    const first = { action: "draft", operationId: "stable_operation_0001", subject: "same" };
    const perform = async () => {
      effects++;
      return { messageId: DRAFT };
    };
    await mutateOnce(dir, [OWNER], first, async () => {}, perform);
    assert.equal(
      (
        await mutateOnce(
          dir,
          [OWNER],
          { subject: "same", operationId: first.operationId, action: "draft" },
          async () => {},
          perform,
        )
      ).replayed,
      true,
    );
    await assert.rejects(
      mutateOnce(dir, [OWNER], { ...first, subject: "changed" }, async () => {}, perform),
      /different content/,
    );
    assert.equal(effects, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Fi document attachments resolve through the host handoff without persisting raw bytes", () =>
  harness(async (h) => {
    const pdf = Buffer.from("%PDF-1.7 RFI-003 combined binder");
    const calls = [];
    const result = await mailWrite({
      ...h.defaults,
      fetchUpload: async () => ({ status: 201 }),
      resolveExternalAttachment: async (source) => {
        calls.push(source);
        return {
          bytes: pdf,
          fileName: "RFI-003.pdf",
          contentType: "application/pdf",
        };
      },
      input: {
        action: "attach",
        operationId: "fi_doc_attach_0001",
        draftId: DRAFT,
        expectedChangeKey: "revision-1",
        attachment: {
          documentId: "doc-rfi-003",
          roomId: "room-82-sussex",
        },
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].documentId, "doc-rfi-003");
    assert.equal(calls[0].roomId, "room-82-sussex");
    assert.equal(result.attachment.name, "RFI-003.pdf");
    assert.equal(result.attachment.size, pdf.length);
    assert.match(result.attachment.sha256, /^[a-f0-9]{64}$/);
    assert.equal(result.verified, true);
    assert.equal(result.sent, false);
    const receiptDir = path.join(h.dir, "m365-mail-operations");
    const files = await fs.readdir(receiptDir);
    const receiptText = await fs.readFile(path.join(receiptDir, files[0]), "utf8");
    assert.ok(!receiptText.includes(pdf.toString("base64")));
  }));

test("attachmentInput refuses mixing Fi document sources with contentBase64 or message attachments", async () => {
  await assert.rejects(
    attachmentInput(
      async () => ({}),
      async () => new Response(),
      "/me",
      {
        attachment: {
          documentId: "doc-1",
          roomId: "room-1",
          contentBase64: Buffer.from("inline").toString("base64"),
        },
      },
      { resolveExternalAttachment: async () => ({ bytes: Buffer.from("x"), fileName: "x.pdf" }) },
    ),
    /exactly one attachment source/i,
  );
  await assert.rejects(
    attachmentInput(
      async () => ({}),
      async () => new Response(),
      "/me",
      {
        attachment: {
          documentId: "doc-1",
          roomId: "room-1",
        },
      },
      {},
    ),
    /unavailable/i,
  );
});
