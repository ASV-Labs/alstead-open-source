import type { PullRequestReviewGuideExcerpt, PullRequestReviewGuideStop } from "@alstead/contracts";
import type { ReviewGuideGenerationResult } from "@alstead/provider-core/server/textGeneration";

/** Longest excerpt kept. The reader wants the lines that carry the idea, not the whole hunk. */
const MAX_EXCERPT_LINES = 25;

interface LineRange {
  readonly start: number;
  readonly end: number;
}

/** The lines a change touched in one file, on each side of the diff. */
interface FileHunks {
  readonly new: Array<LineRange>;
  readonly old: Array<LineRange>;
}

/** What a guide is held to: the changed paths, and the lines each touched. */
export interface ReviewGuideChange {
  /** Every changed path, in diff order, named as `git diff --name-only` names it. */
  readonly files: ReadonlyArray<string>;
  readonly hunks: ReadonlyMap<string, FileHunks>;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  "\\": 0x5c,
  '"': 0x22,
};

function unquoteGitDiffPath(quoted: string): string | null {
  if (!quoted.startsWith('"') || !quoted.endsWith('"') || quoted.length < 2) {
    return null;
  }
  const bytes: Array<number> = [];
  for (let i = 1; i < quoted.length - 1; i += 1) {
    const ch = quoted[i]!;
    if (ch !== "\\") {
      const encoded = new TextEncoder().encode(ch);
      for (const byte of encoded) bytes.push(byte);
      continue;
    }
    i += 1;
    const next = quoted[i];
    if (next === undefined) return null;
    if (next >= "0" && next <= "7") {
      const octal = quoted.slice(i, i + 3);
      if (/^[0-7]{3}$/.test(octal)) {
        bytes.push(Number.parseInt(octal, 8));
        i += 2;
        continue;
      }
    }
    const escaped = C_ESCAPES[next];
    if (escaped !== undefined) {
      bytes.push(escaped);
    } else {
      const encoded = new TextEncoder().encode(next);
      for (const byte of encoded) bytes.push(byte);
    }
  }
  return UTF8_DECODER.decode(new Uint8Array(bytes));
}

function parseDiffHeaderPath(line: string, prefix: "a/" | "b/"): string | null {
  const raw = line.slice(4);
  const path = raw.startsWith('"')
    ? unquoteGitDiffPath(raw.endsWith("\t") ? raw.slice(0, -1) : raw)
    : raw.replace(/\t$/, "");
  if (path === null || path === "/dev/null" || !path.startsWith(prefix)) {
    return null;
  }
  return path.slice(prefix.length);
}

const hunkRange = (start: string, count: string | undefined): LineRange | null => {
  const lines = count === undefined ? 1 : Number(count);
  return lines === 0 ? null : { start: Number(start), end: Number(start) + lines - 1 };
};

/**
 * Reads `git diff --name-only -z` and `git diff --unified=0` of the same range. Hunks are keyed
 * by the new path, or the old one for a deleted file, so both sides of a renamed file sit under
 * the name the model sees in `--stat`.
 */
export function parseReviewGuideChange(nameOnly: string, patch: string): ReviewGuideChange {
  const hunks = new Map<string, FileHunks>();
  let oldPath: string | null = null;
  let current: FileHunks | null = null;
  // Inside a file's hunks a `--- ` or `+++ ` line is a removed or added source line, not a header.
  let inHunks = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      oldPath = null;
      current = null;
      inHunks = false;
    } else if (!inHunks && line.startsWith("--- ")) {
      oldPath = parseDiffHeaderPath(line, "a/");
    } else if (!inHunks && line.startsWith("+++ ")) {
      const path = parseDiffHeaderPath(line, "b/") ?? oldPath;
      if (path === null) continue;
      current = hunks.get(path) ?? { new: [], old: [] };
      hunks.set(path, current);
    } else if (current !== null) {
      const header = HUNK_HEADER.exec(line);
      if (header === null) continue;
      inHunks = true;
      const removed = hunkRange(header[1]!, header[2]);
      const added = hunkRange(header[3]!, header[4]);
      if (removed !== null) current.old.push(removed);
      if (added !== null) current.new.push(added);
    }
  }
  return { files: nameOnly.split("\0").filter((path) => path !== ""), hunks };
}

/**
 * Narrows an excerpt to the changed lines it covers: from the first changed line it overlaps to
 * the last. Null when it covers none, which means the model pointed somewhere the change is not.
 */
function clampExcerpt(
  excerpt: PullRequestReviewGuideExcerpt,
  change: ReviewGuideChange,
): PullRequestReviewGuideExcerpt | null {
  const start = Math.min(excerpt.start, excerpt.end);
  const end = Math.max(excerpt.start, excerpt.end);
  const overlapping = (change.hunks.get(excerpt.path)?.[excerpt.side] ?? []).filter(
    (hunk) => hunk.start <= end && start <= hunk.end,
  );
  const first = overlapping[0];
  const last = overlapping.at(-1);
  if (first === undefined || last === undefined) return null;
  return { ...excerpt, start: Math.max(start, first.start), end: Math.min(end, last.end) };
}

/** Joins a stop's excerpts that overlap or touch in one file, then caps each one's length. */
function mergeExcerpts(
  excerpts: ReadonlyArray<PullRequestReviewGuideExcerpt>,
): Array<PullRequestReviewGuideExcerpt> {
  const sorted = excerpts.toSorted((left, right) => {
    if (left.path !== right.path) return left.path < right.path ? -1 : 1;
    if (left.side !== right.side) return left.side < right.side ? -1 : 1;
    if (left.start !== right.start) return left.start - right.start;
    return left.end - right.end;
  });
  const merged: Array<PullRequestReviewGuideExcerpt> = [];
  for (const excerpt of sorted) {
    const index = merged.findIndex(
      (other) =>
        other.path === excerpt.path &&
        other.side === excerpt.side &&
        other.start <= excerpt.end + 1 &&
        excerpt.start <= other.end + 1,
    );
    const other = merged[index];
    if (other === undefined) {
      merged.push(excerpt);
      continue;
    }
    merged[index] = {
      ...other,
      start: Math.min(other.start, excerpt.start),
      end: Math.max(other.end, excerpt.end),
      caption: other.caption || excerpt.caption,
    };
  }
  return merged.map((excerpt) => ({
    ...excerpt,
    end: Math.min(excerpt.end, excerpt.start + MAX_EXCERPT_LINES - 1),
  }));
}

const nonEmpty = (value: string) => value.trim() !== "";

/**
 * Holds a generated guide to the change it describes. A model's line numbers and ids are
 * suggestions: excerpts are clamped to changed lines, notes must sit inside what is left, and any
 * changed file the tour skipped lands in a closing skim stop.
 */
export function normalizeReviewGuide(
  guide: ReviewGuideGenerationResult,
  change: ReviewGuideChange,
): ReviewGuideGenerationResult {
  const changed = new Set(change.files);
  const inChange = (path: string) => changed.has(path);

  const shaped: Array<PullRequestReviewGuideStop> = guide.stops
    .filter((stop) => nonEmpty(stop.title))
    .map((stop) => {
      const excerpts = mergeExcerpts(
        stop.excerpts.flatMap((excerpt) => {
          const clamped = inChange(excerpt.path) ? clampExcerpt(excerpt, change) : null;
          return clamped === null ? [] : [clamped];
        }),
      );
      return {
        ...stop,
        attention: stop.attention !== null && nonEmpty(stop.attention.note) ? stop.attention : null,
        excerpts,
        files: stop.files
          .filter((file) => inChange(file.path))
          .map(({ path, note }) => (note?.trim() ? { path, note } : { path })),
        notes: stop.notes.filter(
          (note) =>
            nonEmpty(note.title) &&
            excerpts.some(
              (excerpt) =>
                excerpt.path === note.path &&
                excerpt.start <= note.line &&
                note.line <= excerpt.end,
            ),
        ),
        questions: stop.questions.filter(nonEmpty),
      };
    });

  // A file can be excerpted in several stops, its shape in one and its implementation in another.
  // A files entry is for a file the tour never shows, so it is listed once and only then.
  const placed = new Set(shaped.flatMap((stop) => stop.excerpts.map((excerpt) => excerpt.path)));
  const stops = shaped.map((stop) => {
    const files = stop.files.filter((file) => !placed.has(file.path));
    for (const file of files) placed.add(file.path);
    return { ...stop, files };
  });
  const unplaced = change.files.filter((path) => !placed.has(path));
  if (unplaced.length > 0) {
    stops.push({
      title: "Other files",
      summary: "Changed files the tour does not otherwise cover.",
      attention: null,
      excerpts: [],
      files: unplaced.map((path) => ({ path })),
      notes: [],
      questions: [],
    });
  }

  return { ...guide, stops };
}
