/**
 * The one-line preview of a thread's latest reply, shown under the thread's
 * title in the sidebar, the menu-bar Herd panel and the phone Inbox.
 *
 * Shell rows stay small: the SQL reads only the tail of the latest finished
 * assistant message, and this keeps one readable line of it.
 */

/** Characters of the message tail the shell query reads. */
export const LATEST_MESSAGE_TAIL_CHARS = 600;

/** The longest preview a shell row carries. */
export const LATEST_MESSAGE_PREVIEW_MAX_CHARS = 160;

const FENCE = /^\s*(```|~~~)/;

function stripInlineMarkdown(line: string): string {
  return (
    line
      // images and links keep their visible text
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      // inline code, bold, italics, strikethrough
      .replace(/`([^`]*)`/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, "$1$2")
      .replace(/(^|[^\w_])_(?!\s)([^_]+?)_(?!\w)/g, "$1$2")
      .replace(/~~(.+?)~~/g, "$1")
  );
}

function stripLinePrefix(line: string): string {
  return line
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/^\s*>+\s?/, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
}

function isNoise(line: string): boolean {
  // horizontal rules, table separators and lines with no letters or digits
  return /^[\s|:\-*_=]*$/.test(line) || !/[\p{L}\p{N}]/u.test(line);
}

/**
 * The last readable line of a reply, without Markdown, capped at
 * {@link LATEST_MESSAGE_PREVIEW_MAX_CHARS}. Code blocks are skipped, because
 * the last line of a reply that ends in code is rarely the point. Returns
 * null when the reply has nothing readable.
 */
export function latestMessagePreview(text: string): string | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let inFence = false;
  const candidates: string[] = [];
  for (const raw of lines) {
    if (FENCE.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const line = stripInlineMarkdown(stripLinePrefix(raw)).replace(/\s+/g, " ").trim();
    if (line.length === 0 || isNoise(line)) continue;
    candidates.push(line);
  }
  const last = candidates.at(-1);
  if (last === undefined) return null;
  if (last.length <= LATEST_MESSAGE_PREVIEW_MAX_CHARS) return last;
  const cut = last.slice(0, LATEST_MESSAGE_PREVIEW_MAX_CHARS - 1);
  const atWord = cut.replace(/\s+\S*$/, "");
  return `${(atWord.length >= LATEST_MESSAGE_PREVIEW_MAX_CHARS * 0.6 ? atWord : cut).trimEnd()}…`;
}
