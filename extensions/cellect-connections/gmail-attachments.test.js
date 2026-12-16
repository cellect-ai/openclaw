import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  attachmentMetadata,
  convertAttachment,
  readAttachment,
  MAX_ATTACHMENT_BYTES,
} from "./gmail-attachments.js";

const attachment = {
  attachmentId: "0",
  name: "Agenda (final).docx",
  mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  size: 4,
};
const input = { action: "read_attachment", messageId: "abc", attachmentId: "0" };

test("attachment metadata is message-bound, bounded and handles an empty list", () => {
  assert.deepEqual(
    attachmentMetadata(
      [
        {
          id: "abc",
          Attachments: "1",
          "Attachments.0.name": attachment.name,
          "Attachments.0.mimeType": attachment.mimeType,
          "Attachments.0.size": "4",
        },
      ],
      "abc",
    ),
    [attachment],
  );
  assert.deepEqual(attachmentMetadata([{ id: "abc", Attachments: "0" }], "abc"), []);
  assert.throws(() => attachmentMetadata([{ id: "other" }], "abc"), /no metadata/);
  for (const count of ["-1", "101", "NaN", "1.5"])
    assert.throws(() => attachmentMetadata([{ id: "abc", Attachments: count }], "abc"), /count/);
  assert.throws(() => attachmentMetadata([{ id: "abc", Attachments: "1" }], "abc"), /incomplete/);
});

test("downloads exactly the named message attachment, verifies bytes, hashes and removes scratch", async () => {
  let folder;
  const result = await readAttachment(
    [attachment],
    input,
    async (args) => {
      assert.deepEqual(args.slice(0, 7), [
        "show",
        "messages",
        "ids",
        "abc",
        "saveattachments",
        "attachmentnamepattern",
        "^Agenda \\(final\\)\\.docx$",
      ]);
      folder = args[args.indexOf("targetfolder") + 1];
      await fs.writeFile(path.join(folder, attachment.name), "test");
    },
    { convertAttachment: async (bytes) => ({ text: bytes.toString(), truncated: false }) },
  );
  assert.equal(result.text, "test");
  assert.match(result.attachment.sha256, /^[a-f0-9]{64}$/);
  await assert.rejects(fs.stat(folder), { code: "ENOENT" });
});

test("refuses foreign IDs, oversized metadata, ambiguous and unsafe names before download", async () => {
  let calls = 0;
  const run = async () => {
    calls++;
  };
  for (const id of ["../0", "1", "", "-1"])
    await assert.rejects(readAttachment([attachment], { ...input, attachmentId: id }, run));
  await assert.rejects(
    readAttachment([{ ...attachment, size: MAX_ATTACHMENT_BYTES + 1 }], input, run),
    /200 MB/,
  );
  await assert.rejects(
    readAttachment([attachment, { ...attachment, attachmentId: "1" }], input, run),
    /Duplicate/,
  );
  for (const name of ["../doc.pdf", "/doc.pdf", "..", "x\\doc.pdf", "x\n.pdf"]) {
    await assert.rejects(readAttachment([{ ...attachment, name }], input, run), /unsafe/);
  }
  assert.equal(calls, 0);
});

test("size mismatches, symlinks, multiple files and conversion failures remove scratch", async () => {
  for (const mode of ["size", "symlink", "multiple", "converter"]) {
    let folder;
    await assert.rejects(
      readAttachment(
        [attachment],
        input,
        async (args) => {
          folder = args[args.indexOf("targetfolder") + 1];
          if (mode === "symlink") await fs.symlink("/etc/passwd", path.join(folder, "file"));
          else await fs.writeFile(path.join(folder, "file"), mode === "size" ? "bad" : "test");
          if (mode === "multiple") await fs.writeFile(path.join(folder, "second"), "test");
        },
        {
          convertAttachment: async () => {
            throw new Error("converter unavailable");
          },
        },
      ),
    );
    await assert.rejects(fs.stat(folder), { code: "ENOENT" });
  }
});

test("plain text is bounded without invoking a converter", async () => {
  const result = await convertAttachment(
    Buffer.from("a".repeat(200001)),
    { name: "x.txt", mimeType: "text/plain" },
    {},
  );
  assert.equal(result.text.length, 200000);
  assert.equal(result.truncated, true);
  await assert.rejects(
    convertAttachment(
      Buffer.from("x"),
      { name: "x.exe", mimeType: "application/octet-stream" },
      {},
    ),
    /not supported/,
  );
});

test("Cellect Docs worker is immutable, unprivileged, bounded and receives bytes only via stdin", async () => {
  const calls = [];
  const converterExec = (binary, args, options, callback) => {
    calls.push({ binary, args, options });
    if (args[0] === "image") callback(null, `sha256:${"a".repeat(64)}\n`);
    else if (args[0] === "run")
      callback(null, JSON.stringify({ success: true, markdown: "Agenda text" }));
    else callback(null, "");
    return {
      stdin: {
        on() {},
        end(bytes) {
          assert.equal(bytes.toString(), "test");
        },
      },
    };
  };
  const result = await convertAttachment(
    Buffer.from("test"),
    attachment,
    { startPage: 2, maxPages: 3 },
    { converterExec },
  );
  assert.equal(result.text, "Agenda text");
  assert.deepEqual(result.requestedPages, { start: 2, end: 4 });
  const run = calls[1];
  assert.equal(run.binary, "docker");
  for (const flag of [
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pull=never",
    "1000:1000",
  ])
    assert.ok(run.args.includes(flag));
  for (const flag of ["--volume", "-v", "--mount", "--privileged", "--env-file", "--network=host"])
    assert.ok(!run.args.includes(flag));
  assert.ok(run.args.includes(`sha256:${"a".repeat(64)}`));
  assert.deepEqual(run.args.slice(-3), [".docx", "1-3", "3"]);
  const script = run.args[run.args.indexOf("-c") + 1];
  assert.ok(script.includes('"qpdf", "--show-npages"'));
  assert.ok(script.includes('"libreoffice"'));
  // Regression: these force even clean PDFs onto the remote OCR route.
  assert.ok(!script.includes('"--page-range"'));
  assert.ok(!script.includes('"--max-pages"'));
  assert.equal(calls[2].args[0], "ps");
});

test("failed or empty conversions fail closed and retire an exact surviving worker", async () => {
  for (const response of ["timeout", "{}", '{"success":false}', '{"markdown":""}']) {
    const calls = [];
    const converterExec = (_binary, args, _options, callback) => {
      calls.push(args);
      if (args[0] === "image") callback(null, `sha256:${"b".repeat(64)}`);
      else if (args[0] === "run")
        callback(response === "timeout" ? new Error("private stderr") : null, response);
      else if (args[0] === "ps") callback(null, "workerid");
      else callback(null, "");
    };
    await assert.rejects(
      convertAttachment(Buffer.from("test"), attachment, {}, { converterExec }),
      (error) => !error.message.includes("private stderr"),
    );
    assert.equal(calls.at(-1)[0], "rm");
    assert.equal(calls.at(-1)[2], calls[1][calls[1].indexOf("--name") + 1]);
  }
});

test("filename-free PDF MIME parts retain the existing immutable converter route", async () => {
  const calls = [];
  const converterExec = (_binary, args, _options, callback) => {
    calls.push(args);
    if (args[0] === "image") callback(null, `sha256:${"a".repeat(64)}`);
    else if (args[0] === "run")
      callback(null, JSON.stringify({ success: true, markdown: "Agreement" }));
    else callback(null, "");
    return {
      stdin: {
        on() {},
        end(bytes) {
          assert.equal(bytes.toString(), "%PDF-original");
        },
      },
    };
  };
  const result = await convertAttachment(
    Buffer.from("%PDF-original"),
    { name: "attachment", mimeType: "application/pdf" },
    {},
    { converterExec },
  );
  assert.equal(result.text, "Agreement");
  assert.equal(calls[1].at(-3), ".pdf");
});
