// Runs the real conversion script on real xlsx and PDF bytes. Docker is
// replaced by a local python3 (with openpyxl, as in the sandbox image), and
// qpdf/cellect-docs by small fixtures on PATH, so only the worker boundary is simulated.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertAttachment } from "./gmail-attachments.js";

const fixtures = fs.mkdtempSync(path.join(os.tmpdir(), "converter-fixtures-"));
const bin = path.join(fixtures, "bin");
fs.mkdirSync(bin);
const tool = (name, body) => {
  fs.writeFileSync(
    path.join(bin, name),
    `#!/usr/bin/env python3\nimport json, shutil, sys\n${body}\n`,
    { mode: 0o755 },
  );
};
// qpdf: --show-npages counts "/Type /Page" objects; --pages copies the source.
tool(
  "qpdf",
  `
args = sys.argv[1:]
if "--show-npages" in args:
    data = open(args[-1], "rb").read()
    if b"BROKEN" in data:
        sys.exit(2)
    print(data.count(b"/Type /Page\\n"))
elif "--pages" in args:
    shutil.copyfile(args[args.index("--pages") + 1], args[-1])
`,
);
tool(
  "cellect-docs",
  `
data = open(sys.argv[2], "rb").read()
if b"UNREADABLE" in data:
    sys.exit(1)
print(json.dumps({"success": True, "markdown": "PDF text from " + sys.argv[2].rsplit("/", 1)[-1]}))
`,
);

function pdf(pages, marker = "") {
  const body = Array.from(
    { length: pages },
    (_, i) => `${i + 3} 0 obj\n<< /Type /Page\n/Parent 2 0 R >>\nendobj\n`,
  ).join("");
  return Buffer.from(
    `%PDF-1.4\n%${marker}\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count ${pages} >>\nendobj\n${body}%%EOF\n`,
  );
}

function xlsx() {
  const file = path.join(fixtures, "fees.xlsx");
  execFileSync("python3", [
    "-c",
    `
import openpyxl, sys
book = openpyxl.Workbook()
sheet = book.active
sheet.title = "Fees"
sheet.append(["Item", "Amount"])
sheet.append(["Origination fee", 1234.5])
sheet.append(["Total", "=SUM(B2:B2)"])
book.create_sheet("Notes").append(["Paid outside closing | wire"])
book.save(sys.argv[1])
`,
    file,
  ]);
  return fs.readFileSync(file);
}

/** Docker stand-in: the image lookup answers an ID; `run` executes the script locally. */
const converterExec = (_binary, args, options, callback) => {
  if (args[0] === "image") return callback(null, `sha256:${"c".repeat(64)}`);
  if (args[0] !== "run") return callback(null, "");
  const script = args[args.indexOf("-c") + 1];
  const child = execFile(
    "python3",
    ["-c", script, ...args.slice(-3)],
    { ...options, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
    callback,
  );
  return child;
};
const read = (bytes, name, mimeType, input = {}) =>
  convertAttachment(bytes, { name, mimeType }, input, { converterExec });

test("an xlsx attachment is read natively, every sheet, with formulas when no cached value exists", async () => {
  const result = await read(
    xlsx(),
    "fees.xlsx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  assert.match(result.text, /## Sheet: Fees/);
  assert.match(result.text, /\| Item \| Amount \|/);
  assert.match(result.text, /\| Origination fee \| 1234\.5 \|/);
  assert.match(result.text, /\| Total \| =SUM\(B2:B2\) \|/);
  assert.match(result.text, /## Sheet: Notes/);
  assert.match(result.text, /Paid outside closing \\\| wire/);
});

test("an xlsx part without a filename is selected by its MIME type", async () => {
  const result = await read(
    xlsx(),
    "attachment",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  assert.match(result.text, /Origination fee/);
});

test("a PDF attachment is page-selected and handed to Cellect Docs", async () => {
  const result = await read(pdf(3), "statement.pdf", "application/pdf", {
    startPage: 2,
    maxPages: 1,
  });
  assert.equal(result.text, "PDF text from selected.pdf");
  assert.deepEqual(result.requestedPages, { start: 2, end: 2 });
});

test("a PDF whose page structure qpdf cannot read is converted whole instead of failing", async () => {
  const result = await read(pdf(2, "BROKEN"), "scan.pdf", "application/pdf", {
    startPage: 2,
    maxPages: 1,
  });
  assert.equal(result.text, "PDF text from attachment.pdf");
  assert.equal(result.convertedWhole, true);
  assert.equal(result.requestedPages, undefined);
});

test("a start page past the end names the document's page count", async () => {
  await assert.rejects(
    read(pdf(2), "statement.pdf", "application/pdf", { startPage: 201, maxPages: 10 }),
    /past the end of this 2-page document \(4\)/,
  );
});

test("a Cellect Docs failure and a legacy spreadsheet each say what failed, without converter output", async () => {
  await assert.rejects(
    read(pdf(1, "UNREADABLE"), "x.pdf", "application/pdf"),
    /Cellect Docs could not convert this attachment \(5\)/,
  );
  await assert.rejects(
    read(Buffer.from("legacy"), "old.xls", "application/vnd.ms-excel"),
    /Legacy \.xls and \.ppt .* \(6\)/,
  );
});

test("a corrupt spreadsheet is a render failure, not a crash", async () => {
  await assert.rejects(
    read(Buffer.from("not a zip"), "broken.xlsx", "application/octet-stream"),
    /could not render this document to PDF \(3\)/,
  );
});
