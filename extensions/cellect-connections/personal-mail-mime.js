import { createHash } from "node:crypto";

export function personalMailHtml(text) {
  const escape = (value) =>
    value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  return text
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((block) => `<p>${escape(block).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const invalid = () => {
  throw new Error("personal_mail_attachments_invalid");
};
const folded = (bytes) =>
  Buffer.from(bytes)
    .toString("base64")
    .match(/.{1,76}/g)
    ?.join("\r\n") ?? "";
const address = (value) =>
  typeof value === "string" && /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(value);

/** An exact MIME body makes attachments and the proposed answer one provider
 * createReply effect. Addresses come only from the verified source thread. */
export function personalMailReplyMime({
  mailbox,
  to,
  cc = [],
  bodyText,
  attachments,
  operationId,
}) {
  if (
    !address(mailbox) ||
    !Array.isArray(to) ||
    !to.length ||
    to.length > 100 ||
    to.some((v) => !address(v)) ||
    !Array.isArray(cc) ||
    cc.length > 100 ||
    cc.some((v) => !address(v)) ||
    typeof bodyText !== "string" ||
    !bodyText.trim() ||
    bodyText.length > 80_000 ||
    !/^[a-f0-9]{64}$/.test(operationId ?? "") ||
    !Array.isArray(attachments) ||
    !attachments.length ||
    attachments.length > 10
  )
    invalid();
  let total = 0;
  const files = attachments.map((file) => {
    if (
      !file ||
      Object.keys(file).sort().join(",") !== "contentBytes,contentType,name,sha256" ||
      typeof file.name !== "string" ||
      !file.name.trim() ||
      file.name.length > 200 ||
      /[\x00-\x1f\x7f/\\]/.test(file.name) ||
      typeof file.contentType !== "string" ||
      !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(file.contentType) ||
      typeof file.contentBytes !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.contentBytes) ||
      !/^[a-f0-9]{64}$/.test(file.sha256 ?? "")
    )
      invalid();
    const bytes = Buffer.from(file.contentBytes, "base64");
    total += bytes.length;
    if (!bytes.length || total > 2 * 1024 * 1024 || digest(bytes) !== file.sha256) invalid();
    return { ...file, bytes };
  });
  const boundary = `fi-mail-${operationId}`;
  const lines = [
    `From: <${mailbox}>`,
    `To: ${[...new Set(to)].map((v) => `<${v}>`).join(", ")}`,
    ...(cc.length ? [`Cc: ${[...new Set(cc)].map((v) => `<${v}>`).join(", ")}`] : []),
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    folded(personalMailHtml(bodyText)),
  ];
  for (const file of files)
    lines.push(
      `--${boundary}`,
      `Content-Type: ${file.contentType}`,
      `Content-Disposition: attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      "Content-Transfer-Encoding: base64",
      "",
      folded(file.bytes),
    );
  lines.push(`--${boundary}--`, "");
  return Buffer.from(lines.join("\r\n")).toString("base64");
}
