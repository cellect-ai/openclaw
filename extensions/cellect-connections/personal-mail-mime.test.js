import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { personalMailReplyMime } from "./personal-mail-mime.js";
const bytes = Buffer.from("fixture document");
const file = {
  name: "Drawing é.pdf",
  contentType: "application/pdf",
  contentBytes: bytes.toString("base64"),
  sha256: createHash("sha256").update(bytes).digest("hex"),
};
const input = () => ({
  mailbox: "owner@example.test",
  to: ["sender@example.test"],
  cc: ["colleague@example.test"],
  bodyText: "Alex & team -\n\nSee the attached drawing.\nThanks",
  operationId: "a".repeat(64),
  attachments: [file],
});
test("encodes HTML paragraphs and exact file bytes together, preserving CC and Unicode filenames", () => {
  const mime = Buffer.from(personalMailReplyMime(input()), "base64").toString();
  assert.ok(mime.includes("Cc: <colleague@example.test>"));
  assert.ok(mime.includes("filename*=UTF-8''Drawing%20%C3%A9.pdf"));
  const html = mime
    .split("Content-Transfer-Encoding: base64\r\n\r\n")[1]
    .split("\r\n--")[0]
    .replaceAll("\r\n", "");
  assert.equal(
    Buffer.from(html, "base64").toString(),
    "<p>Alex &amp; team -</p>\n<p>See the attached drawing.<br>Thanks</p>",
  );
  assert.ok(mime.includes(bytes.toString("base64")));
});
test("rejects header injection, mismatched hashes, paths, malformed bytes and oversized aggregate", () => {
  for (const change of [
    { name: "bad\r\nBcc: other@example.test" },
    { name: "../drawing.pdf" },
    { sha256: "b".repeat(64) },
    { contentBytes: "not valid!" },
    { contentType: "application/pdf\r\n" },
  ])
    assert.throws(
      () => personalMailReplyMime({ ...input(), attachments: [{ ...file, ...change }] }),
      /attachments_invalid/,
    );
  assert.throws(
    () => personalMailReplyMime({ ...input(), to: ["a@example.test\r\nBcc: x@example.test"] }),
    /attachments_invalid/,
  );
  const large = Buffer.alloc(1_100_000);
  const bigFile = {
    ...file,
    contentBytes: large.toString("base64"),
    sha256: createHash("sha256").update(large).digest("hex"),
  };
  assert.throws(
    () => personalMailReplyMime({ ...input(), attachments: [bigFile, bigFile] }),
    /attachments_invalid/,
  );
});
