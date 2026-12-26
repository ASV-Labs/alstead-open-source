import {
  formatFilePathPosition,
  parseFileUrlHref,
  resolvePathLinkTarget,
  splitFilePathPosition,
} from "@alstead/shared/fileLinks";
import { isMacPlatform } from "./lib/utils";

export type TerminalLinkKind = "url" | "path";

export type SanitizedTerminalHyperlink =
  | { readonly kind: "url"; readonly href: string }
  | { readonly kind: "path"; readonly target: string; readonly href: string };

export type ResolvedTerminalLinkTarget =
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "path"; readonly target: string };

const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;

function hasUnsafeControlOrBidiChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code <= 0x1f || // C0 controls
      (code >= 0x7f && code <= 0x9f) || // DEL + C1 controls
      code === 0x061c || // Arabic Letter Mark
      (code >= 0x200b && code <= 0x200f) || // Zero-width space/joiners + LRM/RLM
      (code >= 0x202a && code <= 0x202e) || // Bidi embedding/override
      (code >= 0x2066 && code <= 0x2069) || // Bidi isolates
      code === 0xfeff // BOM / zero-width no-break space
    ) {
      return true;
    }
  }
  return false;
}

function isUncOrProtocolRelativePath(value: string): boolean {
  return value.startsWith("//") || value.startsWith("\\\\");
}

export interface TerminalLinkMatch {
  kind: TerminalLinkKind;
  text: string;
  start: number;
  end: number;
}

export interface TerminalBufferLineLike {
  readonly isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface WrappedTerminalLinkLineSegment {
  bufferLineNumber: number;
  text: string;
  startIndex: number;
  endIndex: number;
}

export interface WrappedTerminalLinkLine {
  text: string;
  segments: ReadonlyArray<WrappedTerminalLinkLineSegment>;
}

const URL_PATTERN = /https?:\/\/[^\s"'`<>]+/giu;
const FILE_PATH_PATTERN =
  /(?:~\/|\.{1,2}\/|\/|[A-Za-z]:[\\/]|\\\\)[^\s"'`<>]+|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+(?::\d+){0,2}/g;
const TRAILING_PUNCTUATION_PATTERN = /[.,;!?]+$/;
// Paths also drop a trailing colon: compilers end `file:line:col:` with one.
const TRAILING_PATH_PUNCTUATION_PATTERN = /[.,;:!?]+$/;

function trimClosingDelimiters(value: string, kind: TerminalLinkKind): string {
  let output = value.replace(
    kind === "path" ? TRAILING_PATH_PUNCTUATION_PATTERN : TRAILING_PUNCTUATION_PATTERN,
    "",
  );
  if (output.length === 0) return output;

  const trimUnbalanced = (open: string, close: string) => {
    while (output.endsWith(close)) {
      const opens = output.split(open).length - 1;
      const closes = output.split(close).length - 1;
      if (opens >= closes) return;
      output = output.slice(0, -1);
    }
  };

  trimUnbalanced("(", ")");
  trimUnbalanced("[", "]");
  trimUnbalanced("{", "}");
  return output;
}

function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

function collectMatches(
  line: string,
  kind: TerminalLinkKind,
  pattern: RegExp,
  existing: TerminalLinkMatch[],
): TerminalLinkMatch[] {
  const matches: TerminalLinkMatch[] = [];
  pattern.lastIndex = 0;

  for (const rawMatch of line.matchAll(pattern)) {
    const raw = rawMatch[0];
    const start = rawMatch.index ?? -1;
    if (start < 0 || raw.length === 0) continue;

    const trimmed = trimClosingDelimiters(raw, kind);
    if (trimmed.length === 0) continue;
    if (kind === "path" && isTerminalUrl(trimmed)) continue;

    const candidate: TerminalLinkMatch = {
      kind,
      text: trimmed,
      start,
      end: start + trimmed.length,
    };

    const collides = [...existing, ...matches].some((other) => overlaps(candidate, other));
    if (collides) continue;

    matches.push(candidate);
  }

  return matches;
}

export function extractTerminalLinks(line: string): TerminalLinkMatch[] {
  const urlMatches = collectMatches(line, "url", URL_PATTERN, []);
  const pathMatches = collectMatches(line, "path", FILE_PATH_PATTERN, urlMatches);
  return [...urlMatches, ...pathMatches].toSorted((a, b) => a.start - b.start);
}

export function isTerminalUrl(value: string): boolean {
  return /^https?:\/\//iu.test(value);
}

/**
 * Strictly validates an OSC 8 hyperlink URI against an explicit allowlist:
 * - `http://` and `https://` with a non-empty hostname and no embedded credentials
 * - Local `file:///` (or `file://localhost/...`), decoded into a local path
 *   via `parseFileUrlHref` (remote / UNC `file://evil-host/...` and 4-slash
 *   `file:////evil-host/...` are rejected)
 *
 * Rejects C0/C1 control chars, Unicode bidi overrides/isolates, zero-width
 * characters, leading `-`, malformed percent-encoding, and all other URI
 * schemes (`javascript:`, `data:`, `vscode:`, `mailto:`, etc.).
 */
export function sanitizeTerminalHyperlinkUri(rawUri: string): SanitizedTerminalHyperlink | null {
  if (typeof rawUri !== "string" || rawUri.length === 0) return null;
  if (hasUnsafeControlOrBidiChars(rawUri)) return null;
  const trimmed = rawUri.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-")) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "http:" || protocol === "https:") {
    if (parsed.hostname.length === 0) return null;
    // Block userinfo credential-phishing URLs such as `https://github.com@evil.test/login`.
    if (parsed.username.length > 0 || parsed.password.length > 0) return null;
    if (hasUnsafeControlOrBidiChars(parsed.href)) return null;
    return { kind: "url", href: parsed.href };
  }

  if (protocol === "file:") {
    const hostname = parsed.hostname.toLowerCase();
    // Reject remote / UNC authorities (`file://evil-host/share`) and 4-slash UNC paths (`file:////evil-host/share`).
    if (hostname.length > 0 && hostname !== "localhost") return null;
    if (isUncOrProtocolRelativePath(parsed.pathname)) return null;
    const fileRef = parseFileUrlHref(trimmed);
    if (!fileRef) return null;
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(fileRef.path);
    } catch {
      return null;
    }
    if (
      decodedPath.length === 0 ||
      decodedPath.startsWith("-") ||
      isUncOrProtocolRelativePath(decodedPath) ||
      hasUnsafeControlOrBidiChars(decodedPath)
    ) {
      return null;
    }
    const position = splitFilePathPosition(decodedPath, fileRef.hash);
    const target = formatFilePathPosition(position);
    if (
      target.length === 0 ||
      target.startsWith("-") ||
      isUncOrProtocolRelativePath(target) ||
      hasUnsafeControlOrBidiChars(target)
    ) {
      return null;
    }
    return { kind: "path", target, href: trimmed };
  }

  return null;
}

/**
 * Classifies and validates a terminal link target prior to activation.
 * Any input with a URI scheme (other than a Windows drive letter) must pass
 * `sanitizeTerminalHyperlinkUri` and never falls through into editor path
 * resolution. Plain paths reject control/bidi chars, UNC/protocol-relative
 * prefixes (`\\host\share`, `//host/path`), and leading `-`.
 */
export function resolveTerminalLinkTarget(
  rawTarget: string,
  cwd: string,
): ResolvedTerminalLinkTarget | null {
  if (typeof rawTarget !== "string" || rawTarget.length === 0) return null;
  if (hasUnsafeControlOrBidiChars(rawTarget)) return null;
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-")) return null;
  if (isUncOrProtocolRelativePath(trimmed)) return null;

  if (URI_SCHEME_PATTERN.test(trimmed) && !WINDOWS_DRIVE_PATH_PATTERN.test(trimmed)) {
    const sanitized = sanitizeTerminalHyperlinkUri(trimmed);
    if (!sanitized) return null;
    return sanitized.kind === "url"
      ? { kind: "url", url: sanitized.href }
      : { kind: "path", target: sanitized.target };
  }

  const resolved = resolvePathLinkTarget(trimmed, cwd);
  if (
    resolved.length === 0 ||
    resolved.startsWith("-") ||
    isUncOrProtocolRelativePath(resolved) ||
    hasUnsafeControlOrBidiChars(resolved)
  ) {
    return null;
  }
  return { kind: "path", target: resolved };
}

export function collectWrappedTerminalLinkLine(
  bufferLineNumber: number,
  getLine: (bufferLineIndex: number) => TerminalBufferLineLike | null | undefined,
): WrappedTerminalLinkLine | null {
  const anchorLine = getLine(bufferLineNumber - 1);
  if (!anchorLine) return null;

  let startBufferLineNumber = bufferLineNumber;
  let startLine = anchorLine;

  while (startBufferLineNumber > 1 && startLine.isWrapped) {
    const previousLine = getLine(startBufferLineNumber - 2);
    if (!previousLine) return null;
    startBufferLineNumber -= 1;
    startLine = previousLine;
  }

  const segments: WrappedTerminalLinkLineSegment[] = [];
  let nextStartIndex = 0;
  let currentBufferLineNumber = startBufferLineNumber;

  while (true) {
    const currentLine = getLine(currentBufferLineNumber - 1);
    if (!currentLine) break;

    const nextLine = getLine(currentBufferLineNumber);
    const hasWrappedContinuation = nextLine?.isWrapped === true;
    const text = currentLine.translateToString(!hasWrappedContinuation);

    segments.push({
      bufferLineNumber: currentBufferLineNumber,
      text,
      startIndex: nextStartIndex,
      endIndex: nextStartIndex + text.length,
    });
    nextStartIndex += text.length;

    if (!hasWrappedContinuation) break;
    currentBufferLineNumber += 1;
  }

  return {
    text: segments.map((segment) => segment.text).join(""),
    segments,
  };
}

export function isTerminalLinkActivation(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  if (platform.length === 0) return false;
  return isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}
