import { execFile } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;
const MAX_TEXT_CHARS = 200_000;
const MAX_ATTACHMENTS = 100;

// GAM's documented CSV attachment metadata contains no attachment API ID.
// Expose a message-local ordinal, then resolve it afresh inside that message.
export function attachmentMetadata(rows, messageId) {
  const row = rows.find(item => item.id === messageId);
  if (!row) throw new Error("Google returned no metadata for the selected message");
  const count = Number(row.Attachments || 0);
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_ATTACHMENTS) {
    throw new Error("Message attachment count is invalid or exceeds the 100 attachment limit");
  }
  return Array.from({ length: count }, (_, index) => {
    const prefix = `Attachments.${index}.`;
    const size = Number(row[`${prefix}size`]);
    if (!row[`${prefix}name`] || !Number.isSafeInteger(size) || size < 0) {
      throw new Error("Google returned incomplete attachment metadata");
    }
    return { attachmentId: String(index), name: row[`${prefix}name`],
      mimeType: row[`${prefix}mimeType`] || "application/octet-stream", size };
  });
}

function command(binary, args, options = {}, exec = execFile) {
  return new Promise((resolve, reject) => {
    const child = exec(binary, args, { timeout: 150_000, maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8", ...options }, (error, stdout) => {
      // Converter stderr may contain private document text. Never echo it.
      if (error) reject(new Error(`Attachment converter failed (${error.code ?? "timeout"})`));
      else resolve(String(stdout));
    });
    child?.stdin?.on("error", () => {}); // Early worker exit is handled above.
    if (options.input) child?.stdin?.end(options.input);
  });
}

const CONVERT_SCRIPT = `
import pathlib, subprocess, sys, tempfile
with tempfile.TemporaryDirectory(prefix="mail-doc-") as directory:
    source = pathlib.Path(directory) / ("attachment" + sys.argv[1])
    data = sys.stdin.buffer.read(209715201)
    if len(data) > 209715200:
        raise SystemExit(2)
    source.write_bytes(data)
    # Render Office sources before Cellect Docs inspection. The reviewed image
    # already ships LibreOffice; native-text Office files need no OCR service.
    if sys.argv[1] in (".docx", ".doc", ".rtf", ".xlsx", ".xls", ".pptx", ".ppt"):
        rendered = subprocess.run(["libreoffice", "-env:UserInstallation=" + pathlib.Path(directory, "lo-profile").as_uri(),
            "--headless", "--convert-to", "pdf", "--outdir", directory, str(source)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=40)
        pdf = source.with_suffix(".pdf")
        if rendered.returncode or not pdf.is_file():
            raise SystemExit(3)
        source = pdf
    if source.suffix.lower() == ".pdf":
        # Page-selection flags in older Cellect Docs releases force the OCR
        # route even for native text. Select pages geometrically with qpdf,
        # then leave all text extraction and OCR decisions to Cellect Docs.
        count = int(subprocess.check_output(["qpdf", "--show-npages", str(source)], timeout=10))
        first, last = [int(value) + 1 for value in sys.argv[2].split("-")]
        if first > count:
            raise SystemExit(4)
        selected = pathlib.Path(directory) / "selected.pdf"
        subprocess.run(["qpdf", "--empty", "--pages", str(source), str(first) + "-" + str(min(last, count)),
            "--", str(selected)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        source = selected
    result = subprocess.run(["cellect-docs", "convert-one", str(source),
        "--backend", "auto", "--output-format", "markdown", "--timeout-seconds", "60"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=75)
    if result.returncode:
        raise SystemExit(result.returncode)
    sys.stdout.buffer.write(result.stdout)
`;

// Reuse the reviewed image's existing Cellect Docs CLI in an isolated worker.
// No agent workspace, Google key, Docker socket, host mount or runtime secret
// is passed into this process. Resolve the image ID before running it so tags
// cannot change the selected implementation during conversion.
export async function convertAttachment(bytes, attachment, input, deps = {}) {
  if (attachment.mimeType.startsWith("text/") || /\.(txt|csv|md)$/i.test(attachment.name)) {
    const text = bytes.toString("utf8");
    return { text: text.slice(0, MAX_TEXT_CHARS), truncated: text.length > MAX_TEXT_CHARS };
  }
  const extensions = new Set([".pdf", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".rtf"]);
  const extension = path.extname(attachment.name).toLowerCase();
  if (!extensions.has(extension)) throw new Error("This attachment format is not supported for reading");
  const exec = deps.converterExec ?? execFile;
  const image = (await command("docker", ["image", "inspect", "openclaw-sandbox:custom", "--format", "{{.Id}}"], {}, exec)).trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error("Reviewed document conversion image is unavailable");
  const name = `requester-mail-doc-${randomUUID()}`;
  const startPage = input.startPage ?? 1;
  const maxPages = input.maxPages ?? 30;
  try {
    const stdout = await command("docker", ["run", "--rm", "--pull=never", "--name", name,
      "--label", "cellect.owner=requester-gmail-converter", "--read-only", "--user", "1000:1000",
      "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=64", "--memory=1g", "--cpus=2",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=536870912,mode=1777", "--env", "HOME=/tmp",
      "--workdir", "/tmp", "--entrypoint", "python3", "-i", image, "-c", CONVERT_SCRIPT,
      extension, `${startPage - 1}-${startPage + maxPages - 2}`, String(maxPages)], { input: bytes }, exec);
    const result = JSON.parse(stdout);
    if (result.success === false) throw new Error("Cellect Docs could not convert this attachment");
    const text = result.markdown ?? result.output;
    if (typeof text !== "string" || !text.trim()) throw new Error("Cellect Docs returned no readable attachment text");
    return { text: text.slice(0, MAX_TEXT_CHARS), truncated: text.length > MAX_TEXT_CHARS,
      requestedPages: { start: startPage, end: startPage + maxPages - 1 } };
  } finally {
    // A timed-out docker client does not guarantee its worker stopped.
    const remaining = await command("docker", ["ps", "--all", "--quiet", "--filter", `name=^${name}$`], { timeout: 10_000 }, exec);
    if (remaining.trim()) await command("docker", ["rm", "--force", name], { timeout: 10_000 }, exec);
  }
}

export async function readAttachment(attachments, input, run, deps = {}) {
  if (!/^\d{1,3}$/.test(input.attachmentId ?? "")) throw new Error("attachmentId from the message attachment list is required");
  const selected = attachments.find(item => item.attachmentId === input.attachmentId);
  if (!selected) throw new Error("Attachment does not belong to the selected message");
  if (selected.size > MAX_ATTACHMENT_BYTES) throw new Error("Attachment exceeds the 200 MB limit");
  // GAM selects attachments by filename, not by MIME part ID. Never allow an
  // ambiguous duplicate name or a filename capable of escaping its temp dir.
  if (attachments.filter(item => item.name === selected.name).length !== 1) throw new Error("Duplicate attachment names cannot be selected safely");
  if (path.basename(selected.name) !== selected.name || /[\\\x00-\x1f]/.test(selected.name) || [".", ".."].includes(selected.name)) {
    throw new Error("Attachment has an unsafe filename");
  }
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "requester-gmail-"));
  try {
    const pattern = `^${selected.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
    await run(["show", "messages", "ids", input.messageId, "saveattachments", "attachmentnamepattern", pattern,
      "targetfolder", tempDir, "overwrite", "false"]);
    const files = await fs.readdir(tempDir, { withFileTypes: true });
    if (files.length !== 1 || !files[0].isFile()) throw new Error("Expected exactly one regular attachment download");
    const file = path.join(tempDir, files[0].name);
    const size = (await fs.stat(file)).size;
    if (size > MAX_ATTACHMENT_BYTES || size !== selected.size) throw new Error("Attachment download size verification failed");
    const bytes = await fs.readFile(file);
    const content = await (deps.convertAttachment ?? convertAttachment)(bytes, selected, input, deps);
    return { attachment: { ...selected, sha256: createHash("sha256").update(bytes).digest("hex") }, ...content };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
