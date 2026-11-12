const DOUBLE_QUOTE_ESCAPES = new Set(["\\", '"', "$", "`", "\n", "\r"]);

// POSIX double quotes only consume the backslash before a small escape set;
// preserving other backslashes keeps command-risk analysis byte-faithful.
function isDoubleQuoteEscape(next: string | undefined): next is string {
  return Boolean(next && DOUBLE_QUOTE_ESCAPES.has(next));
}

/** Returns whether a shell string contains an unquoted command separator or pipeline operator. */
export function hasTopLevelShellControlOperator(raw: string): boolean {
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let wordStart = true;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (escaped) {
      escaped = false;
      wordStart = false;
      continue;
    }
    if (quote) {
      if (quote === '"' && ch === "\\" && isDoubleQuoteEscape(raw[i + 1])) {
        i += 1;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      wordStart = false;
      continue;
    }
    if (ch === "#" && wordStart) {
      return /[\r\n]/u.test(raw.slice(i + 1));
    }
    if (ch === "&" && (raw[i - 1] === ">" || raw[i - 1] === "<")) {
      wordStart = false;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "\r") {
      return true;
    }
    wordStart = /\s/u.test(ch);
  }

  return false;
}

/** One shell word, plus the raw slice that produced it (quotes and escapes included). */
export type ShellArgSpan = { value: string; start: number; end: number };

/** Splits a shell-like argv string into tokens, returning null for unterminated quotes or escapes. */
export function splitShellArgs(raw: string): string[] | null {
  return splitQuotedArgs(raw, "shell");
}

/** Same split as `splitShellArgs`, keeping each word's original raw slice. */
export function splitShellArgSpans(raw: string): ShellArgSpan[] | null {
  const spans: ShellArgSpan[] = [];
  const tokens = splitQuotedArgs(raw, "shell", false, spans);
  return tokens ? spans : null;
}

/** Groups quoted process arguments, preserving literal backslashes and hash characters. */
export function splitCommandArgs(raw: string, options: { allowUnclosedQuotes: true }): string[];
export function splitCommandArgs(
  raw: string,
  options?: { allowUnclosedQuotes?: boolean },
): string[] | null;
export function splitCommandArgs(
  raw: string,
  options?: { allowUnclosedQuotes?: boolean },
): string[] | null {
  return splitQuotedArgs(raw, "command", options?.allowUnclosedQuotes);
}

function splitQuotedArgs(
  raw: string,
  syntax: "shell" | "command",
  allowUnclosedQuotes = false,
  spans?: ShellArgSpan[],
): string[] | null {
  const backslashEscapes = syntax === "shell";
  const tokens: string[] = [];
  let buf = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let tokenStart = -1;

  const mark = (index: number) => {
    if (tokenStart < 0) tokenStart = index;
  };
  const pushToken = (end: number) => {
    if (buf.length > 0) {
      tokens.push(buf);
      spans?.push({ value: buf, start: tokenStart, end });
      buf = "";
    }
    tokenStart = -1;
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (escaped) {
      mark(i - 1);
      buf += ch;
      escaped = false;
      continue;
    }
    if (backslashEscapes && !quote && ch === "\\") {
      mark(i);
      escaped = true;
      continue;
    }
    if (quote) {
      const next = raw[i + 1];
      // Inside double quotes, only POSIX-recognized escapes consume the backslash.
      if (quote === '"' && backslashEscapes && ch === "\\" && isDoubleQuoteEscape(next)) {
        mark(i);
        buf += next;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      } else {
        mark(i);
        buf += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      mark(i);
      quote = ch;
      continue;
    }
    // In POSIX shells, "#" starts a comment only when it begins a word; keep
    // inline hashes inside tokens so URLs/fragments are not truncated.
    if (syntax === "shell" && ch === "#" && buf.length === 0) {
      break;
    }
    if (/\s/.test(ch)) {
      pushToken(i);
      continue;
    }
    mark(i);
    buf += ch;
  }

  if (escaped || (!allowUnclosedQuotes && quote)) {
    return null;
  }
  pushToken(raw.length);
  return tokens;
}
