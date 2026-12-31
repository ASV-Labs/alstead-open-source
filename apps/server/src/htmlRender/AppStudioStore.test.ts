import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId, type AppVerificationReport } from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as AppStudioStore from "./AppStudioStore.ts";
import * as HtmlRender from "./HtmlRender.ts";

const makeTestLayer = (mockVerification?: AppVerificationReport) => {
  const htmlRenderLayer =
    mockVerification === undefined
      ? HtmlRender.layer.pipe(
          Layer.provide(
            Layer.succeed(
              PreviewBrowser.PreviewBrowser,
              PreviewBrowser.PreviewBrowser.of({
                executable: Effect.die("unused"),
                installed: Effect.succeedNone,
              }),
            ),
          ),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-app-studio-" })),
          Layer.provideMerge(NodeServices.layer),
        )
      : Layer.succeed(
          HtmlRender.HtmlRender,
          HtmlRender.HtmlRender.of({
            prepare: (html) => Effect.succeed(html),
            verifyHtmlDocument: () => Effect.succeed(mockVerification),
            publish: () => Effect.die("unused"),
            preview: () => Effect.die("unused"),
          }),
        );

  return AppStudioStore.layer.pipe(
    Layer.provideMerge(htmlRenderLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );
};

describe("AppStudioStore", () => {
  it.effect("saves, lists, fetches, updates text & theme, and restores versions", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* AppStudioStore.AppStudioStore;
      const threadId = ThreadId.make("thread-app-studio-1");

      const initialHtml = [
        "<!doctype html>",
        "<html>",
        '<head><title>Metrics</title><style id="alstead-theme">:root{--accent:#346bf1;}</style></head>',
        "<body>",
        "<header><h1>Quarterly Revenue</h1><p>Updated Q4</p></header>",
        '<main><div class="card"><span>Total</span><strong>$1.2M</strong></div></main>',
        "<script>const keep = '<h1>Not a leaf</h1>';</script>",
        "</body>",
        "</html>",
      ].join("");

      const saved = yield* store.saveApp({
        threadId,
        title: "Revenue Dashboard",
        html: initialHtml,
        changeSummary: "Initial save",
      });
      expect(saved.currentVersion).toBe(1);
      expect(saved.versions).toHaveLength(1);
      expect(saved.threadId).toBe(threadId);

      const list = yield* store.listApps({ threadId });
      expect(list.apps.map((app) => app.appId)).toEqual([saved.appId]);

      const loaded = yield* store.getApp({ appId: saved.appId });
      expect(loaded.title).toBe("Revenue Dashboard");

      // Patch leaf text nodes: index 0 = <h1>, index 1 = <p>, index 3 = <strong>
      const textUpdated = yield* store.updateAppText({
        appId: saved.appId,
        patches: [
          { textPath: "0", newText: "Annual Revenue & Margin <2026>" },
          { textPath: "3", newText: "$2.4M" },
        ],
      });
      expect(textUpdated.currentVersion).toBe(2);
      const v2 = textUpdated.versions.find((v) => v.version === 2)!;
      expect(v2.html).toContain("<h1>Annual Revenue &amp; Margin &lt;2026&gt;</h1>");
      expect(v2.html).toContain("<strong>$2.4M</strong>");
      expect(v2.html).toContain("const keep = '<h1>Not a leaf</h1>'");

      // Apply safe theme color overrides
      const themed = yield* store.updateAppTheme({
        appId: saved.appId,
        themeOverrides: {
          "--accent": "#10b981",
          "--background": "#0b1120",
        },
      });
      expect(themed.currentVersion).toBe(3);
      const v3 = themed.versions.find((v) => v.version === 3)!;
      expect(v3.themeOverrides).toEqual({
        "--accent": "#10b981",
        "--background": "#0b1120",
      });
      expect(v3.html).toContain(
        '<style id="alstead-theme-overrides">:root{--accent:#10b981;--background:#0b1120;}</style>',
      );

      // Restore back to version 1 (non-destructive v4)
      const restored = yield* store.restoreVersion({
        appId: saved.appId,
        version: 1,
      });
      expect(restored.currentVersion).toBe(4);
      const v4 = restored.versions.find((v) => v.version === 4)!;
      expect(v4.html).toBe(initialHtml);
      expect(v4.changeSummary).toBe("Restored from v1");
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "rejects script/HTML/attribute injection in updateAppText and unsafe CSS in updateAppTheme",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* AppStudioStore.AppStudioStore;
        const saved = yield* store.saveApp({
          title: "Security Check",
          html: "<body><h1>Safe Title</h1><p>Body copy</p></body>",
        });

        for (const dangerous of [
          "<script>alert(1)</script>",
          "<img src=x onerror=alert(1)>",
          "Click me onclick=alert(1)",
          "javascript:alert(1)",
        ]) {
          const err = yield* store
            .updateAppText({
              appId: saved.appId,
              patches: [{ textPath: "0", newText: dangerous }],
            })
            .pipe(Effect.flip);
          expect(err._tag).toBe("AppStudioError");
          expect(err.code).toBe("invalid_text_patch");
        }

        const missingPathErr = yield* store
          .updateAppText({
            appId: saved.appId,
            patches: [{ textPath: "99", newText: "Nope" }],
          })
          .pipe(Effect.flip);
        expect(missingPathErr.code).toBe("invalid_text_patch");

        const unsafeThemeErr = yield* store
          .updateAppTheme({
            appId: saved.appId,
            themeOverrides: {
              "--accent": "#fff; } body { background: url(javascript:alert(1))",
            },
          })
          .pipe(Effect.flip);
        expect(unsafeThemeErr.code).toBe("invalid_theme");

        // Mixed valid + malicious CSS override must strip the malicious value without injecting CSS
        const mixedTheme = yield* store.updateAppTheme({
          appId: saved.appId,
          themeOverrides: {
            "--accent": "#10b981",
            "--background": "#fff; } body { background: red }",
          },
        });
        const mixedVersion = mixedTheme.versions.find(
          (v) => v.version === mixedTheme.currentVersion,
        )!;
        expect(mixedVersion.themeOverrides).toEqual({ "--accent": "#10b981" });
        expect(mixedVersion.html).not.toContain("background: red");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "verifyAndPublish returns selfHealPrompt on errors and saves verified versions on pass",
    () => {
      const failedReport: AppVerificationReport = {
        verifiedAt: "2026-12-31T00:00:00.000Z",
        status: "failed",
        passed: false,
        consoleErrorCount: 1,
        runtimeErrorCount: 1,
        messages: [
          { level: "error", text: "chart data undefined" },
          { level: "error", text: "ReferenceError: Chart is not defined" },
        ],
        contentHeight: 200,
      };

      const passedReport: AppVerificationReport = {
        verifiedAt: "2026-12-31T00:01:00.000Z",
        status: "passed",
        passed: true,
        consoleErrorCount: 0,
        runtimeErrorCount: 0,
        messages: [],
        contentHeight: 360,
      };

      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          yield* runMigrations();
          const store = yield* AppStudioStore.AppStudioStore;
          const failRes = yield* store.verifyAndPublish({
            title: "Broken Widget",
            html: "<body><p>Oops</p></body>",
            autoFixAttempt: 0,
          });
          expect(failRes.report.passed).toBe(false);
          expect(failRes.selfHealPrompt).toContain("chart data undefined");
          expect(failRes.selfHealPrompt).toContain("ReferenceError: Chart is not defined");
          expect(failRes.savedVersion).toBeUndefined();
        }).pipe(Effect.provide(makeTestLayer(failedReport)));

        yield* Effect.gen(function* () {
          yield* runMigrations();
          const store = yield* AppStudioStore.AppStudioStore;
          const saved = yield* store.saveApp({
            title: "Working Widget",
            html: "<body><p>Clean</p></body>",
          });
          const passRes = yield* store.verifyAndPublish({
            appId: saved.appId,
            title: "Working Widget",
            html: "<body><p>Clean v2</p></body>",
          });
          expect(passRes.report.passed).toBe(true);
          expect(passRes.selfHealPrompt).toBeUndefined();
          expect(passRes.savedVersion?.version).toBe(2);
          expect(passRes.savedVersion?.verification?.status).toBe("passed");
        }).pipe(Effect.provide(makeTestLayer(passedReport)));
      });
    },
  );
});
