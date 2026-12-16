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
  const row = rows.find((item) => item.id === messageId);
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
    return {
      attachmentId: String(index),
      name: row[`${prefix}name`],
      mimeType: row[`${prefix}mimeType`] || "application/octet-stream",
      size,
    };
  });
}

/** A clear, content-free reason for one failed conversion stage. */
function converterFailure(code, stdout) {
  switch (code) {
    case CONVERTER_EXIT.tooLarge:
      return "Attachment exceeds the 200 MB conversion limit";
    case CONVERTER_EXIT.officeRender:
      return "Attachment converter could not render this document to PDF (3); ask for a PDF copy";
    case CONVERTER_EXIT.beyondEnd: {
      let pageCount;
      try {
        pageCount = JSON.parse(String(stdout)).pageCount;
      } catch {
        /* no count */
      }
      return Number.isSafeInteger(pageCount)
        ? `startPage is past the end of this ${pageCount}-page document (4)`
        : "startPage is past the end of this document (4)";
    }
    case CONVERTER_EXIT.docs:
      return "Cellect Docs could not convert this attachment (5)";
    case CONVERTER_EXIT.unsupported:
      return "Legacy .xls and .ppt attachments cannot be read here (6); ask for .xlsx, .pptx or PDF";
    default:
      return `Attachment converter failed (${code ?? "timeout"})`;
  }
}

function command(binary, args, options = {}, exec = execFile) {
  return new Promise((resolve, reject) => {
    const child = exec(
      binary,
      args,
      { timeout: 150_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", ...options },
      (error, stdout) => {
        // Converter stderr may contain private document text. Never echo it.
        if (error) {
          const failure = new Error(converterFailure(error.code, stdout));
          failure.converterCode = error.code;
          reject(failure);
        } else resolve(String(stdout));
      },
    );
    child?.stdin?.on("error", () => {}); // Early worker exit is handled above.
    if (options.input) child?.stdin?.end(options.input);
  });
}

// Each failure stage exits with its own code so the tool can say what failed
// without echoing converter stderr, which may contain private document text.
export const CONVERTER_EXIT = Object.freeze({
  tooLarge: 2,
  officeRender: 3,
  beyondEnd: 4,
  docs: 5,
  unsupported: 6,
});

// Spreadsheets and slides are read natively: the reviewed sandbox image ships
// LibreOffice Writer only, so it cannot render Calc or Impress sources (the
// "converter failed (3)" refusals). Word-processor sources still render with
// Writer before Cellect Docs; PDFs go to Cellect Docs.
export const CONVERT_SCRIPT = `
import json, pathlib, subprocess, sys, tempfile
EXIT = {"tooLarge": 2, "officeRender": 3, "beyondEnd": 4, "docs": 5, "unsupported": 6}
MAX_ROWS, MAX_COLS, MAX_CELL = 2000, 60, 2000

def cell(value):
    if value is None:
        return ""
    text = value.isoformat() if hasattr(value, "isoformat") else str(value)
    text = text.replace("|", "\\\\|").replace("\\r", " ").replace("\\n", " ").strip()
    return text[:MAX_CELL] + ("…" if len(text) > MAX_CELL else "")

def spreadsheet(source):
    import openpyxl
    values = openpyxl.load_workbook(source, read_only=True, data_only=True)
    formulas = openpyxl.load_workbook(source, read_only=True, data_only=False)
    parts = []
    for sheet in values.worksheets:
        formula_rows = formulas[sheet.title].iter_rows(max_col=MAX_COLS, max_row=MAX_ROWS, values_only=True)
        rows = []
        for row, formula_row in zip(sheet.iter_rows(max_col=MAX_COLS, max_row=MAX_ROWS, values_only=True), formula_rows):
            # A workbook never recalculated by Excel has no cached value; show its formula.
            shown = [cell(f if v is None and isinstance(f, str) and f.startswith("=") else v)
                     for v, f in zip(row, formula_row)]
            rows.append(shown)
        while rows and not any(rows[-1]):
            rows.pop()
        width = max((max((i + 1 for i, v in enumerate(r) if v), default=0) for r in rows), default=0)
        parts.append("## Sheet: " + sheet.title)
        if not width:
            parts.append("(empty)")
            continue
        rows = [r[:width] + [""] * (width - len(r[:width])) for r in rows]
        parts.append("| " + " | ".join(rows[0]) + " |")
        parts.append("|" + " --- |" * width)
        parts.extend("| " + " | ".join(r) + " |" for r in rows[1:])
        if sheet.max_row and sheet.max_row > MAX_ROWS:
            parts.append("(rows after %d not shown)" % MAX_ROWS)
        if sheet.max_column and sheet.max_column > MAX_COLS:
            parts.append("(columns after %d not shown)" % MAX_COLS)
    return "\\n".join(parts)

def shape_texts(shape):
    if getattr(shape, "shape_type", None) == 6:  # a group: read its members
        for member in shape.shapes:
            yield from shape_texts(member)
    if getattr(shape, "has_text_frame", False) and shape.text_frame.text.strip():
        yield shape.text_frame.text.strip()
    if getattr(shape, "has_table", False):
        for row in shape.table.rows:
            yield "| " + " | ".join(cell(c.text) for c in row.cells) + " |"

def slides(source, first, last):
    from pptx import Presentation
    deck = Presentation(source).slides
    if first > len(deck):
        sys.stdout.write(json.dumps({"success": False, "error": "beyond_end", "pageCount": len(deck)}))
        raise SystemExit(EXIT["beyondEnd"])
    parts = []
    for number, slide in enumerate(deck, start=1):
        if number < first or number > last:
            continue
        texts = [text for shape in slide.shapes for text in shape_texts(shape)]
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame.text.strip():
            texts.append("Notes: " + slide.notes_slide.notes_text_frame.text.strip())
        parts.append("## Slide %d\\n" % number + "\\n".join(texts))
    return "\\n\\n".join(parts)

def done(markdown):
    sys.stdout.write(json.dumps({"success": True, "markdown": markdown}))
    raise SystemExit(0)

def native(read, *args):
    # A corrupt, encrypted or unsupported package is a render failure, not a crash.
    try:
        return read(*args)
    except SystemExit:
        raise
    except Exception:
        raise SystemExit(EXIT["officeRender"])

with tempfile.TemporaryDirectory(prefix="mail-doc-") as directory:
    suffix = sys.argv[1]
    first, last = [int(value) + 1 for value in sys.argv[2].split("-")]
    whole = False
    source = pathlib.Path(directory) / ("attachment" + suffix)
    data = sys.stdin.buffer.read(209715201)
    if len(data) > 209715200:
        raise SystemExit(EXIT["tooLarge"])
    source.write_bytes(data)
    if suffix in (".xlsx", ".xlsm"):
        done(native(spreadsheet, source))
    if suffix == ".pptx":
        done(native(slides, source, first, last))
    if suffix in (".xls", ".ppt"):
        raise SystemExit(EXIT["unsupported"])
    # Render word-processor sources before Cellect Docs inspection with the
    # image's LibreOffice Writer; native-text files need no OCR service.
    if suffix in (".docx", ".doc", ".rtf"):
        try:
            rendered = subprocess.run(["libreoffice", "-env:UserInstallation=" + pathlib.Path(directory, "lo-profile").as_uri(),
                "--headless", "--convert-to", "pdf", "--outdir", directory, str(source)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90)
        except subprocess.TimeoutExpired:
            raise SystemExit(EXIT["officeRender"])
        pdf = source.with_suffix(".pdf")
        if rendered.returncode or not pdf.is_file():
            raise SystemExit(EXIT["officeRender"])
        source = pdf
    if source.suffix.lower() == ".pdf":
        # Page-selection flags in older Cellect Docs releases force the OCR
        # route even for native text. Select pages geometrically with qpdf,
        # then leave all text extraction and OCR decisions to Cellect Docs.
        try:
            count = int(subprocess.check_output(["qpdf", "--show-npages", str(source)],
                stderr=subprocess.DEVNULL, timeout=10))
        except (subprocess.SubprocessError, ValueError):
            count = None  # Damaged or protected structure: let Cellect Docs read it whole.
            whole = True
        if count is not None and first > count:
            sys.stdout.write(json.dumps({"success": False, "error": "beyond_end", "pageCount": count}))
            raise SystemExit(EXIT["beyondEnd"])
        if count is not None and (first > 1 or last < count):
            selected = pathlib.Path(directory) / "selected.pdf"
            picked = subprocess.run(["qpdf", "--empty", "--pages", str(source), str(first) + "-" + str(min(last, count)),
                "--", str(selected)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
            if picked.returncode in (0, 3) and selected.is_file():
                source = selected
            else:
                whole = True
    result = subprocess.run(["cellect-docs", "convert-one", str(source),
        "--backend", "auto", "--output-format", "markdown", "--timeout-seconds", "60"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=75)
    if result.returncode:
        raise SystemExit(EXIT["docs"])
    if not whole:
        sys.stdout.buffer.write(result.stdout)
        raise SystemExit(0)
    try:
        converted = json.loads(result.stdout)
        converted["convertedWhole"] = True
        sys.stdout.write(json.dumps(converted))
    except ValueError:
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
  const extensions = new Set([
    ".pdf",
    ".docx",
    ".doc",
    ".xlsx",
    ".xlsm",
    ".xls",
    ".pptx",
    ".ppt",
    ".png",
    ".jpg",
    ".jpeg",
    ".tif",
    ".tiff",
    ".rtf",
  ]);
  // MIME parts may legitimately lack a filename. Known content types still
  // select the existing bounded converter; never use an arbitrary MIME suffix.
  const extension =
    path.extname(attachment.name).toLowerCase() ||
    ({
      "application/pdf": ".pdf",
      "text/plain": ".txt",
      "text/csv": ".csv",
      "image/png": ".png",
      "image/jpeg": ".jpg",
      "image/tiff": ".tiff",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    }[attachment.mimeType] ??
      "");
  if (!extensions.has(extension))
    throw new Error("This attachment format is not supported for reading");
  const exec = deps.converterExec ?? execFile;
  const image = (
    await command(
      "docker",
      ["image", "inspect", "openclaw-sandbox:custom", "--format", "{{.Id}}"],
      {},
      exec,
    )
  ).trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(image))
    throw new Error("Reviewed document conversion image is unavailable");
  const name = `requester-mail-doc-${randomUUID()}`;
  const startPage = input.startPage ?? 1;
  const maxPages = input.maxPages ?? 30;
  try {
    const stdout = await command(
      "docker",
      [
        "run",
        "--rm",
        "--pull=never",
        "--name",
        name,
        "--label",
        "cellect.owner=requester-gmail-converter",
        "--read-only",
        "--user",
        "1000:1000",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=64",
        "--memory=1g",
        "--cpus=2",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=536870912,mode=1777",
        "--env",
        "HOME=/tmp",
        "--workdir",
        "/tmp",
        "--entrypoint",
        "python3",
        "-i",
        image,
        "-c",
        CONVERT_SCRIPT,
        extension,
        `${startPage - 1}-${startPage + maxPages - 2}`,
        String(maxPages),
      ],
      { input: bytes },
      exec,
    );
    const result = JSON.parse(stdout);
    if (result.success === false) throw new Error("Cellect Docs could not convert this attachment");
    const text = result.markdown ?? result.output;
    if (typeof text !== "string" || !text.trim())
      throw new Error("Cellect Docs returned no readable attachment text");
    return {
      text: text.slice(0, MAX_TEXT_CHARS),
      truncated: text.length > MAX_TEXT_CHARS,
      // A PDF whose pages could not be selected was read from page 1.
      ...(result.convertedWhole === true
        ? { convertedWhole: true }
        : { requestedPages: { start: startPage, end: startPage + maxPages - 1 } }),
    };
  } finally {
    // A timed-out docker client does not guarantee its worker stopped.
    const remaining = await command(
      "docker",
      ["ps", "--all", "--quiet", "--filter", `name=^${name}$`],
      { timeout: 10_000 },
      exec,
    );
    if (remaining.trim())
      await command("docker", ["rm", "--force", name], { timeout: 10_000 }, exec);
  }
}

export async function readAttachment(attachments, input, run, deps = {}) {
  if (!/^\d{1,3}$/.test(input.attachmentId ?? ""))
    throw new Error("attachmentId from the message attachment list is required");
  const selected = attachments.find((item) => item.attachmentId === input.attachmentId);
  if (!selected) throw new Error("Attachment does not belong to the selected message");
  if (selected.size > MAX_ATTACHMENT_BYTES) throw new Error("Attachment exceeds the 200 MB limit");
  // GAM selects attachments by filename, not by MIME part ID. Never allow an
  // ambiguous duplicate name or a filename capable of escaping its temp dir.
  if (attachments.filter((item) => item.name === selected.name).length !== 1)
    throw new Error("Duplicate attachment names cannot be selected safely");
  if (
    path.basename(selected.name) !== selected.name ||
    /[\\\x00-\x1f]/.test(selected.name) ||
    [".", ".."].includes(selected.name)
  ) {
    throw new Error("Attachment has an unsafe filename");
  }
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "requester-gmail-"));
  try {
    const pattern = `^${selected.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
    await run([
      "show",
      "messages",
      "ids",
      input.messageId,
      "saveattachments",
      "attachmentnamepattern",
      pattern,
      "targetfolder",
      tempDir,
      "overwrite",
      "false",
    ]);
    const files = await fs.readdir(tempDir, { withFileTypes: true });
    if (files.length !== 1 || !files[0].isFile())
      throw new Error("Expected exactly one regular attachment download");
    const file = path.join(tempDir, files[0].name);
    const size = (await fs.stat(file)).size;
    if (size > MAX_ATTACHMENT_BYTES || size !== selected.size)
      throw new Error("Attachment download size verification failed");
    const bytes = await fs.readFile(file);
    const content = await (deps.convertAttachment ?? convertAttachment)(
      bytes,
      selected,
      input,
      deps,
    );
    return {
      attachment: { ...selected, sha256: createHash("sha256").update(bytes).digest("hex") },
      ...content,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
