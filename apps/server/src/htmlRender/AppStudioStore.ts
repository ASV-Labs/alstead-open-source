import {
  AppStudioError,
  AppVerificationReport,
  ThreadId,
  type AppStudioGetAppInput,
  type AppStudioListAppsInput,
  type AppStudioListAppsResult,
  type AppStudioRestoreVersionInput,
  type AppStudioSaveAppInput,
  type AppStudioTextPatch,
  type AppStudioUpdateAppTextInput,
  type AppStudioUpdateAppThemeInput,
  type AppStudioVerifyAndPublishInput,
  type AppStudioVerifyAndPublishResult,
  type SavedAppRecord,
  type SavedAppVersion,
} from "@alstead/contracts";
import {
  HTML_RENDER_MAX_TITLE_LENGTH,
  injectHtmlRenderThemeOverrides,
  sanitizeHtmlRenderThemeOverrides,
} from "@alstead/shared/htmlRender";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as HtmlRender from "./HtmlRender.ts";

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_APPS_LIMIT = 100;

const ThemeOverridesSchema = Schema.Record(Schema.String, Schema.String);
const decodeVerificationJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(AppVerificationReport),
);
const encodeVerificationJson = Schema.encodeSync(Schema.fromJsonString(AppVerificationReport));
const decodeThemeOverridesJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ThemeOverridesSchema),
);
const encodeThemeOverridesJson = Schema.encodeSync(Schema.fromJsonString(ThemeOverridesSchema));

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const SKIP_SUBTREE_TAGS = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "textarea",
  "input",
  "select",
  "option",
  "iframe",
  "title",
  "xmp",
]);

const DANGEROUS_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /<\s*\/?\s*[a-z][a-z0-9-]*(?:\s|>|\/|$)/i,
  /<!--|<!doctype|<\?/i,
  /\bon[a-z]+\s*=/i,
  /javascript\s*:/i,
  /data\s*:\s*text\/html/i,
];

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function validateTextPatchPayload(newText: string): string | null {
  if (newText.length > 100_000) {
    return "Text edit exceeds maximum length.";
  }
  for (const pattern of DANGEROUS_TEXT_PATTERNS) {
    if (pattern.test(newText)) {
      return "Text edits cannot contain HTML tags, scripts, or event handlers.";
    }
  }
  return null;
}

interface LeafTextSpan {
  readonly index: number;
  readonly innerStart: number;
  readonly innerEnd: number;
}

/**
 * Finds the exact end of an HTML start/end tag starting at `start` (pointing at `<`),
 * honoring quoted attribute values. Returns `-1` if unclosed.
 */
function findTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start + 1; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return -1;
}

/**
 * Indexes leaf text-bearing elements inside `<body>` (or document root if `<body>` is absent)
 * in the exact same DOM order as `BOOTSTRAP_SCRIPT`'s `walkLeaf` helper.
 */
export function indexHtmlLeafTextSpans(html: string): ReadonlyArray<LeafTextSpan> {
  const spans: Array<LeafTextSpan> = [];
  const stack: Array<{
    readonly tagName: string;
    readonly innerStart: number;
    hasChildElements: boolean;
  }> = [];
  let skipDepth = 0;
  let skipTag: string | null = null;
  let nextIndex = 0;
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (/^<(?:!doctype|\?)/i.test(html.slice(lt, lt + 10))) {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? html.length : end + 1;
      continue;
    }

    const closeMatch = /^<\/([a-z][a-z0-9-]*)\s*>/i.exec(html.slice(lt, lt + 80));
    if (closeMatch) {
      const tagName = closeMatch[1]!.toLowerCase();
      const tagEnd = lt + closeMatch[0].length;
      if (skipDepth > 0) {
        if (tagName === skipTag) {
          skipDepth -= 1;
          if (skipDepth === 0) skipTag = null;
        }
        i = tagEnd;
        continue;
      }
      // Pop matching open element (handling unclosed inner tags gracefully).
      let matchIdx = -1;
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s]!.tagName === tagName) {
          matchIdx = s;
          break;
        }
      }
      if (matchIdx !== -1) {
        while (stack.length - 1 >= matchIdx) {
          const popped = stack.pop()!;
          if (
            popped.tagName === tagName &&
            !popped.hasChildElements &&
            popped.tagName !== "body" &&
            popped.tagName !== "html"
          ) {
            const inner = html.slice(popped.innerStart, lt);
            if (inner.trim().length > 0) {
              spans.push({
                index: nextIndex++,
                innerStart: popped.innerStart,
                innerEnd: lt,
              });
            }
          }
        }
      }
      i = tagEnd;
      continue;
    }

    const openMatch = /^<([a-z][a-z0-9-]*)(?=[\s/>])/i.exec(html.slice(lt, lt + 80));
    if (!openMatch) {
      i = lt + 1;
      continue;
    }
    const tagName = openMatch[1]!.toLowerCase();
    const tagEnd = findTagEnd(html, lt);
    if (tagEnd === -1) break;
    const selfClosing = html[tagEnd - 2] === "/" || VOID_HTML_TAGS.has(tagName);

    if (skipDepth > 0) {
      if (tagName === skipTag && !selfClosing) {
        skipDepth += 1;
      }
      i = tagEnd;
      continue;
    }

    if (SKIP_SUBTREE_TAGS.has(tagName)) {
      if (!selfClosing) {
        skipDepth = 1;
        skipTag = tagName;
      }
      if (tagName !== "head") {
        const parent = stack[stack.length - 1];
        if (parent) parent.hasChildElements = true;
      }
      i = tagEnd;
      continue;
    }

    const parent = stack[stack.length - 1];
    if (parent) {
      parent.hasChildElements = true;
    }

    if (!selfClosing) {
      stack.push({
        tagName,
        innerStart: tagEnd,
        hasChildElements: false,
      });
    }
    i = tagEnd;
  }

  return spans;
}

/**
 * Applies structured text-node patches to an HTML document, escaping text
 * and rejecting any script, HTML tag, or attribute-injection payloads.
 */
export function patchHtmlTextNodes(
  html: string,
  patches: ReadonlyArray<AppStudioTextPatch>,
): { readonly ok: true; readonly html: string } | { readonly ok: false; readonly message: string } {
  if (patches.length === 0) {
    return { ok: true, html };
  }
  const spans = indexHtmlLeafTextSpans(html);
  const byIndex = new Map<number, LeafTextSpan>(spans.map((span) => [span.index, span]));
  const deduplicated = new Map<number, { readonly span: LeafTextSpan; readonly escaped: string }>();

  for (const patch of patches) {
    if (!/^\d+$/.test(patch.textPath)) {
      return { ok: false, message: `Invalid textPath "${patch.textPath}".` };
    }
    const validationError = validateTextPatchPayload(patch.newText);
    if (validationError !== null) {
      return { ok: false, message: validationError };
    }
    const idx = Number(patch.textPath);
    const span = byIndex.get(idx);
    if (span === undefined) {
      return { ok: false, message: `No editable text node found at path "${patch.textPath}".` };
    }
    deduplicated.set(idx, { span, escaped: escapeHtmlText(patch.newText) });
  }

  const ordered = [...deduplicated.values()].toSorted(
    (left, right) => right.span.innerStart - left.span.innerStart,
  );
  let nextHtml = html;
  for (const entry of ordered) {
    nextHtml =
      nextHtml.slice(0, entry.span.innerStart) +
      entry.escaped +
      nextHtml.slice(entry.span.innerEnd);
  }
  return { ok: true, html: nextHtml };
}

interface SavedAppRow {
  readonly app_id: string;
  readonly thread_id: string | null;
  readonly title: string;
  readonly current_version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SavedAppVersionRow {
  readonly id: string;
  readonly app_id: string;
  readonly version: number;
  readonly title: string;
  readonly html: string;
  readonly verification_json: string | null;
  readonly theme_overrides_json: string | null;
  readonly change_summary: string | null;
  readonly created_at: string;
}

function toSavedAppVersion(row: SavedAppVersionRow): SavedAppVersion {
  const verification =
    row.verification_json === null
      ? null
      : Option.getOrNull(decodeVerificationJson(row.verification_json));
  const themeOverrides =
    row.theme_overrides_json === null
      ? undefined
      : Option.getOrUndefined(decodeThemeOverridesJson(row.theme_overrides_json));
  return {
    appId: row.app_id,
    version: row.version,
    title: row.title,
    html: row.html,
    createdAt: row.created_at,
    verification,
    ...(themeOverrides === undefined ? {} : { themeOverrides }),
    ...(row.change_summary === null ? {} : { changeSummary: row.change_summary }),
  };
}

function toSavedAppRecord(
  app: SavedAppRow,
  versions: ReadonlyArray<SavedAppVersionRow>,
): SavedAppRecord {
  const mappedVersions = versions.map(toSavedAppVersion);
  const parsedThreadId =
    app.thread_id !== null && app.thread_id.trim().length > 0
      ? ThreadId.make(app.thread_id)
      : undefined;
  return {
    appId: app.app_id,
    ...(parsedThreadId === undefined ? {} : { threadId: parsedThreadId }),
    title: app.title,
    currentVersion: app.current_version,
    versions: mappedVersions,
    updatedAt: app.updated_at,
  };
}

function buildSelfHealPrompt(report: AppVerificationReport, attempt: number): string {
  const errors = report.messages
    .filter((entry) => entry.level === "error")
    .map((entry) => `- ${entry.text}`)
    .slice(0, 10);
  const detail = errors.length > 0 ? errors.join("\n") : "- Unknown runtime/render error.";
  return (
    `The HTML app failed headless browser verification (attempt ${Math.min(attempt + 1, 2)} of 2). ` +
    `Fix the following browser console/runtime errors and republish cleanly:\n${detail}`
  );
}

export class AppStudioStore extends Context.Service<
  AppStudioStore,
  {
    readonly verifyAndPublish: (
      input: AppStudioVerifyAndPublishInput,
    ) => Effect.Effect<AppStudioVerifyAndPublishResult, AppStudioError>;
    readonly saveApp: (
      input: AppStudioSaveAppInput,
    ) => Effect.Effect<SavedAppRecord, AppStudioError>;
    readonly listApps: (
      input: AppStudioListAppsInput,
    ) => Effect.Effect<AppStudioListAppsResult, AppStudioError>;
    readonly getApp: (input: AppStudioGetAppInput) => Effect.Effect<SavedAppRecord, AppStudioError>;
    readonly updateAppText: (
      input: AppStudioUpdateAppTextInput,
    ) => Effect.Effect<SavedAppRecord, AppStudioError>;
    readonly updateAppTheme: (
      input: AppStudioUpdateAppThemeInput,
    ) => Effect.Effect<SavedAppRecord, AppStudioError>;
    readonly restoreVersion: (
      input: AppStudioRestoreVersionInput,
    ) => Effect.Effect<SavedAppRecord, AppStudioError>;
  }
>()("@alstead/server/htmlRender/AppStudioStore") {}

const isAppStudioError = Schema.is(AppStudioError);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const htmlRender = yield* HtmlRender.HtmlRender;
  const crypto = yield* Crypto.Crypto;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const mapSqlError = (operation: string) => (cause: unknown) =>
    isAppStudioError(cause)
      ? cause
      : new AppStudioError({
          code: "storage_error",
          message: `App Studio ${operation} failed.`,
        });

  const loadAppRecord = (appId: string): Effect.Effect<SavedAppRecord, AppStudioError> =>
    Effect.gen(function* () {
      const appRows = yield* sql<SavedAppRow>`
        SELECT app_id, thread_id, title, current_version, created_at, updated_at
        FROM saved_apps
        WHERE app_id = ${appId}
        LIMIT 1
      `;
      const app = appRows[0];
      if (!app) {
        return yield* new AppStudioError({
          code: "not_found",
          message: `Saved app "${appId}" was not found.`,
        });
      }
      const versionRows = yield* sql<SavedAppVersionRow>`
        SELECT id, app_id, version, title, html, verification_json, theme_overrides_json, change_summary, created_at
        FROM saved_app_versions
        WHERE app_id = ${appId}
        ORDER BY version DESC
      `;
      return toSavedAppRecord(app, versionRows);
    }).pipe(Effect.mapError(mapSqlError("loadAppRecord")));

  const insertNewVersion = (input: {
    readonly appId: string;
    readonly threadId?: ThreadId | undefined;
    readonly title: string;
    readonly html: string;
    readonly verification: AppVerificationReport | null;
    readonly themeOverrides?: Readonly<Record<string, string>> | undefined;
    readonly changeSummary?: string | undefined;
  }): Effect.Effect<SavedAppRecord, AppStudioError> =>
    Effect.gen(function* () {
      const cleanTitle =
        input.title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH) || "Untitled App";
      if (Buffer.byteLength(input.html, "utf8") > MAX_HTML_BYTES) {
        return yield* new AppStudioError({
          code: "payload_too_large",
          message: "HTML document exceeds the 2 MiB App Studio limit.",
        });
      }
      const timestamp = yield* nowIso;
      const versionRowId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
      const verificationJson =
        input.verification === null ? null : encodeVerificationJson(input.verification);
      const themeOverridesJson =
        input.themeOverrides === undefined
          ? null
          : encodeThemeOverridesJson(sanitizeHtmlRenderThemeOverrides(input.themeOverrides));

      yield* sql.withTransaction(
        Effect.gen(function* () {
          const existing = yield* sql<{ readonly current_version: number }>`
            SELECT current_version FROM saved_apps WHERE app_id = ${input.appId} LIMIT 1
          `;
          const nextVersion = existing[0] ? existing[0].current_version + 1 : 1;
          if (existing[0]) {
            yield* sql`
              UPDATE saved_apps
              SET title = ${cleanTitle},
                  current_version = ${nextVersion},
                  updated_at = ${timestamp}
              WHERE app_id = ${input.appId}
            `;
          } else {
            yield* sql`
              INSERT INTO saved_apps (app_id, thread_id, title, current_version, created_at, updated_at)
              VALUES (${input.appId}, ${input.threadId ?? null}, ${cleanTitle}, ${nextVersion}, ${timestamp}, ${timestamp})
            `;
          }
          yield* sql`
            INSERT INTO saved_app_versions (
              id, app_id, version, title, html, verification_json, theme_overrides_json, change_summary, created_at
            ) VALUES (
              ${versionRowId},
              ${input.appId},
              ${nextVersion},
              ${cleanTitle},
              ${input.html},
              ${verificationJson},
              ${themeOverridesJson},
              ${input.changeSummary ?? null},
              ${timestamp}
            )
          `;
        }),
      );

      return yield* loadAppRecord(input.appId);
    }).pipe(Effect.mapError(mapSqlError("saveVersion")));

  const saveApp = Effect.fn("AppStudioStore.saveApp")(function* (input: AppStudioSaveAppInput) {
    const appId =
      input.appId ??
      `app_${(yield* crypto.randomUUIDv4.pipe(Effect.orDie)).replaceAll("-", "").slice(0, 16)}`;
    return yield* insertNewVersion({
      appId,
      threadId: input.threadId,
      title: input.title,
      html: input.html,
      verification: input.verification ?? null,
      themeOverrides: input.themeOverrides,
      changeSummary: input.changeSummary,
    });
  });

  const verifyAndPublish = Effect.fn("AppStudioStore.verifyAndPublish")(function* (
    input: AppStudioVerifyAndPublishInput,
  ) {
    const report = yield* htmlRender
      .verifyHtmlDocument({
        html: input.html,
        ...(input.height !== undefined ? { fallbackHeight: input.height } : {}),
      })
      .pipe(
        Effect.mapError(
          (err) => new AppStudioError({ code: "invalid_html", message: err.message }),
        ),
      );

    if (!report.passed) {
      return {
        report,
        selfHealPrompt: buildSelfHealPrompt(report, input.autoFixAttempt ?? 0),
      } satisfies AppStudioVerifyAndPublishResult;
    }

    if (input.appId !== undefined) {
      const existing = yield* sql<{ readonly app_id: string }>`
        SELECT app_id FROM saved_apps WHERE app_id = ${input.appId} LIMIT 1
      `.pipe(Effect.mapError(mapSqlError("verifyAndPublish")));
      if (existing[0]) {
        const record = yield* insertNewVersion({
          appId: input.appId,
          threadId: input.threadId,
          title: input.title,
          html: input.html,
          verification: report,
          changeSummary:
            report.status === "passed"
              ? "Verified in headless browser"
              : "Saved unverified (headless browser unavailable)",
        });
        const savedVersion = record.versions.find((v) => v.version === record.currentVersion);
        return {
          report,
          ...(savedVersion === undefined ? {} : { savedVersion }),
        } satisfies AppStudioVerifyAndPublishResult;
      }
    }

    return { report } satisfies AppStudioVerifyAndPublishResult;
  });

  const listApps = Effect.fn("AppStudioStore.listApps")(function* (input: AppStudioListAppsInput) {
    const limit = Math.min(input.limit ?? 50, MAX_APPS_LIMIT);
    const appRows = yield* (
      input.threadId !== undefined
        ? sql<SavedAppRow>`
            SELECT app_id, thread_id, title, current_version, created_at, updated_at
            FROM saved_apps
            WHERE thread_id = ${input.threadId}
            ORDER BY updated_at DESC
            LIMIT ${limit}
          `
        : sql<SavedAppRow>`
            SELECT app_id, thread_id, title, current_version, created_at, updated_at
            FROM saved_apps
            ORDER BY updated_at DESC
            LIMIT ${limit}
          `
    ).pipe(Effect.mapError(mapSqlError("listApps")));

    const apps = yield* Effect.forEach(
      appRows,
      (app) =>
        sql<SavedAppVersionRow>`
          SELECT id, app_id, version, title, html, verification_json, theme_overrides_json, change_summary, created_at
          FROM saved_app_versions
          WHERE app_id = ${app.app_id}
          ORDER BY version DESC
        `.pipe(
          Effect.map((versions) => toSavedAppRecord(app, versions)),
          Effect.mapError(mapSqlError("listApps.versions")),
        ),
      { concurrency: 4 },
    );

    return { apps } satisfies AppStudioListAppsResult;
  });

  const getApp = Effect.fn("AppStudioStore.getApp")(function* (input: AppStudioGetAppInput) {
    return yield* loadAppRecord(input.appId);
  });

  const updateAppText = Effect.fn("AppStudioStore.updateAppText")(function* (
    input: AppStudioUpdateAppTextInput,
  ) {
    const record = yield* loadAppRecord(input.appId);
    const current = record.versions.find((v) => v.version === record.currentVersion);
    if (!current) {
      return yield* new AppStudioError({
        code: "not_found",
        message: `Current version v${record.currentVersion} not found for app "${input.appId}".`,
      });
    }
    const patched = patchHtmlTextNodes(current.html, input.patches);
    if (!patched.ok) {
      return yield* new AppStudioError({
        code: "invalid_text_patch",
        message: patched.message,
      });
    }
    return yield* insertNewVersion({
      appId: record.appId,
      threadId: record.threadId,
      title: record.title,
      html: patched.html,
      verification: null,
      themeOverrides: current.themeOverrides,
      changeSummary: input.changeSummary ?? `Edited ${input.patches.length} text field(s)`,
    });
  });

  const updateAppTheme = Effect.fn("AppStudioStore.updateAppTheme")(function* (
    input: AppStudioUpdateAppThemeInput,
  ) {
    const record = yield* loadAppRecord(input.appId);
    const current = record.versions.find((v) => v.version === record.currentVersion);
    if (!current) {
      return yield* new AppStudioError({
        code: "not_found",
        message: `Current version v${record.currentVersion} not found for app "${input.appId}".`,
      });
    }
    const mergedOverrides = {
      ...current.themeOverrides,
      ...input.themeOverrides,
    };
    const sanitized = sanitizeHtmlRenderThemeOverrides(mergedOverrides);
    if (Object.keys(input.themeOverrides).length > 0 && Object.keys(sanitized).length === 0) {
      return yield* new AppStudioError({
        code: "invalid_theme",
        message: "No valid theme CSS custom properties were provided.",
      });
    }
    const themedHtml = injectHtmlRenderThemeOverrides(current.html, sanitized);
    return yield* insertNewVersion({
      appId: record.appId,
      threadId: record.threadId,
      title: record.title,
      html: themedHtml,
      verification: current.verification,
      themeOverrides: sanitized,
      changeSummary: input.changeSummary ?? "Updated theme colors",
    });
  });

  const restoreVersion = Effect.fn("AppStudioStore.restoreVersion")(function* (
    input: AppStudioRestoreVersionInput,
  ) {
    const record = yield* loadAppRecord(input.appId);
    const target = record.versions.find((v) => v.version === input.version);
    if (!target) {
      return yield* new AppStudioError({
        code: "not_found",
        message: `Version v${input.version} not found for app "${input.appId}".`,
      });
    }
    return yield* insertNewVersion({
      appId: record.appId,
      threadId: record.threadId,
      title: target.title,
      html: target.html,
      verification: target.verification,
      themeOverrides: target.themeOverrides,
      changeSummary: `Restored from v${input.version}`,
    });
  });

  return AppStudioStore.of({
    verifyAndPublish,
    saveApp,
    listApps,
    getApp,
    updateAppText,
    updateAppTheme,
    restoreVersion,
  });
});

export const layer = Layer.effect(AppStudioStore, make);
