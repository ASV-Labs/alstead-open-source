// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  makeLocalFileTracer,
  makeTraceSink,
  type EffectTraceRecord,
  type OtlpTraceRecord,
  type TraceRecord,
} from "@alstead/shared/observability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import * as BrowserTraceCollector from "./BrowserTraceCollector.ts";
import {
  DEFAULT_SLOW_SPAN_THRESHOLD_MS,
  makeThrottledTraceSink,
  resolveTraceThrottlePolicy,
  shouldExportTraceRecord,
} from "./TraceThrottling.ts";

function makeEffectRecord(overrides: Partial<EffectTraceRecord> = {}): EffectTraceRecord {
  return {
    type: "effect-span",
    name: "test.span",
    kind: "internal",
    traceId: "trace-1",
    spanId: "span-1",
    sampled: true,
    startTimeUnixNano: "1000000000",
    endTimeUnixNano: "1005000000",
    durationMs: 5,
    attributes: {},
    events: [],
    links: [],
    exit: { _tag: "Success" },
    ...overrides,
  };
}

function makeOtlpRecord(overrides: Partial<OtlpTraceRecord> = {}): OtlpTraceRecord {
  return {
    type: "otlp-span",
    name: "browser.span",
    kind: "client",
    traceId: "trace-2",
    spanId: "span-2",
    sampled: true,
    startTimeUnixNano: "1000000000",
    endTimeUnixNano: "1005000000",
    durationMs: 5,
    attributes: {},
    resourceAttributes: {},
    scope: { attributes: {} },
    events: [],
    links: [],
    status: { code: "1" },
    ...overrides,
  };
}

function readNdjsonRecords(filePath: string): ReadonlyArray<TraceRecord> {
  if (!NodeFS.existsSync(filePath)) {
    return [];
  }
  const content = NodeFS.readFileSync(filePath, "utf8").trim();
  if (content.length === 0) {
    return [];
  }
  return content.split("\n").map((line) => JSON.parse(line) as TraceRecord);
}

describe("TraceThrottling (PERF-003)", () => {
  describe("resolveTraceThrottlePolicy", () => {
    it("defaults to throttled mode with a 250ms slow-span threshold", () => {
      const policy = resolveTraceThrottlePolicy({});
      assert.deepEqual(policy, {
        verbose: false,
        slowSpanThresholdMs: DEFAULT_SLOW_SPAN_THRESHOLD_MS,
      });
      assert.equal(DEFAULT_SLOW_SPAN_THRESHOLD_MS, 250);
    });

    it("enables verbose mode only for ALSTEAD_TRACE_VERBOSE=1 or true", () => {
      assert.isTrue(resolveTraceThrottlePolicy({ ALSTEAD_TRACE_VERBOSE: "1" }).verbose);
      assert.isTrue(resolveTraceThrottlePolicy({ ALSTEAD_TRACE_VERBOSE: "true" }).verbose);
      assert.isTrue(resolveTraceThrottlePolicy({ ALSTEAD_TRACE_VERBOSE: " TRUE " }).verbose);

      assert.isFalse(resolveTraceThrottlePolicy({ ALSTEAD_TRACE_VERBOSE: "0" }).verbose);
      assert.isFalse(resolveTraceThrottlePolicy({ ALSTEAD_TRACE_VERBOSE: "false" }).verbose);
      assert.isFalse(resolveTraceThrottlePolicy({ ALSTEAD_TRACE_VERBOSE: "" }).verbose);
      assert.isFalse(resolveTraceThrottlePolicy({ ALSTEAD_TRACE_VERBOSE: "yes" }).verbose);
    });

    it("parses ALSTEAD_TRACE_SLOW_MS and falls back to default on invalid values", () => {
      assert.equal(
        resolveTraceThrottlePolicy({ ALSTEAD_TRACE_SLOW_MS: "100" }).slowSpanThresholdMs,
        100,
      );
      assert.equal(
        resolveTraceThrottlePolicy({ ALSTEAD_TRACE_SLOW_MS: "0" }).slowSpanThresholdMs,
        0,
      );
      assert.equal(
        resolveTraceThrottlePolicy({ ALSTEAD_TRACE_SLOW_MS: " 500.5 " }).slowSpanThresholdMs,
        500.5,
      );
      assert.equal(
        resolveTraceThrottlePolicy({ ALSTEAD_TRACE_SLOW_MS: "-10" }).slowSpanThresholdMs,
        DEFAULT_SLOW_SPAN_THRESHOLD_MS,
      );
      assert.equal(
        resolveTraceThrottlePolicy({ ALSTEAD_TRACE_SLOW_MS: "not-a-number" }).slowSpanThresholdMs,
        DEFAULT_SLOW_SPAN_THRESHOLD_MS,
      );
      assert.equal(
        resolveTraceThrottlePolicy({ ALSTEAD_TRACE_SLOW_MS: "Infinity" }).slowSpanThresholdMs,
        DEFAULT_SLOW_SPAN_THRESHOLD_MS,
      );
      assert.equal(
        resolveTraceThrottlePolicy({ ALSTEAD_TRACE_SLOW_MS: "   " }).slowSpanThresholdMs,
        DEFAULT_SLOW_SPAN_THRESHOLD_MS,
      );
    });
  });

  describe("shouldExportTraceRecord", () => {
    const defaultPolicy = resolveTraceThrottlePolicy({});

    it("skips fast normal effect spans by default", () => {
      assert.isFalse(shouldExportTraceRecord(makeEffectRecord({ durationMs: 0 }), defaultPolicy));
      assert.isFalse(shouldExportTraceRecord(makeEffectRecord({ durationMs: 42 }), defaultPolicy));
      assert.isFalse(shouldExportTraceRecord(makeEffectRecord({ durationMs: 250 }), defaultPolicy));
    });

    it("exports slow effect spans exceeding the threshold", () => {
      assert.isTrue(
        shouldExportTraceRecord(makeEffectRecord({ durationMs: 250.1 }), defaultPolicy),
      );
      assert.isTrue(shouldExportTraceRecord(makeEffectRecord({ durationMs: 500 }), defaultPolicy));
    });

    it("respects custom ALSTEAD_TRACE_SLOW_MS threshold", () => {
      const customPolicy = resolveTraceThrottlePolicy({ ALSTEAD_TRACE_SLOW_MS: "50" });
      assert.isFalse(shouldExportTraceRecord(makeEffectRecord({ durationMs: 50 }), customPolicy));
      assert.isTrue(shouldExportTraceRecord(makeEffectRecord({ durationMs: 51 }), customPolicy));
    });

    it("exports fast error/failed and interrupted effect spans", () => {
      assert.isTrue(
        shouldExportTraceRecord(
          makeEffectRecord({
            durationMs: 1,
            exit: { _tag: "Failure", cause: "boom" },
          }),
          defaultPolicy,
        ),
      );
      assert.isTrue(
        shouldExportTraceRecord(
          makeEffectRecord({
            durationMs: 1,
            exit: { _tag: "Interrupted", cause: "interrupted" },
          }),
          defaultPolicy,
        ),
      );
    });

    it("filters OTLP browser spans by status error or slow duration", () => {
      assert.isFalse(
        shouldExportTraceRecord(
          makeOtlpRecord({ durationMs: 10, status: { code: "0" } }),
          defaultPolicy,
        ),
      );
      assert.isFalse(
        shouldExportTraceRecord(
          makeOtlpRecord({ durationMs: 10, status: { code: "1" } }),
          defaultPolicy,
        ),
      );
      assert.isTrue(
        shouldExportTraceRecord(
          makeOtlpRecord({ durationMs: 1, status: { code: "2", message: "failed" } }),
          defaultPolicy,
        ),
      );
      assert.isTrue(
        shouldExportTraceRecord(
          makeOtlpRecord({ durationMs: 1, status: { code: "ERROR" } }),
          defaultPolicy,
        ),
      );
      assert.isTrue(
        shouldExportTraceRecord(
          makeOtlpRecord({ durationMs: 300, status: { code: "1" } }),
          defaultPolicy,
        ),
      );
    });

    it("exports all spans including fast normal ones when verbose is enabled", () => {
      const verboseOne = resolveTraceThrottlePolicy({ ALSTEAD_TRACE_VERBOSE: "1" });
      const verboseTrue = resolveTraceThrottlePolicy({ ALSTEAD_TRACE_VERBOSE: "true" });

      assert.isTrue(shouldExportTraceRecord(makeEffectRecord({ durationMs: 1 }), verboseOne));
      assert.isTrue(shouldExportTraceRecord(makeEffectRecord({ durationMs: 1 }), verboseTrue));
      assert.isTrue(shouldExportTraceRecord(makeOtlpRecord({ durationMs: 1 }), verboseOne));
    });
  });

  describe("server.trace.ndjson integration", () => {
    it.effect(
      "skips fast normal spans, exports error spans and slow >250ms spans, and still delegates all spans",
      () => {
        const tempDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "alstead-trace-throttle-"),
        );
        const tracePath = NodePath.join(tempDir, "server.trace.ndjson");

        return Effect.gen(function* () {
          const delegatedNames: Array<string> = [];
          const delegate = Tracer.make({
            span: (options) => {
              delegatedNames.push(options.name);
              return new Tracer.NativeSpan(options);
            },
          });

          const rawSink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes: 1024 * 1024,
            maxFiles: 2,
            batchWindowMs: 60_000,
          });
          const sink = makeThrottledTraceSink(rawSink, resolveTraceThrottlePolicy({}));
          const tracer = yield* makeLocalFileTracer({
            filePath: tracePath,
            maxBytes: 1024 * 1024,
            maxFiles: 2,
            batchWindowMs: 60_000,
            sink,
            delegate,
          });

          // 1. Fast normal span -> should be skipped in NDJSON, still delegated
          yield* Effect.void.pipe(Effect.withSpan("span.fast.ok"), Effect.withTracer(tracer));

          // 2. Fast error span -> should be exported in NDJSON
          yield* Effect.fail("boom").pipe(
            Effect.withSpan("span.fast.error"),
            Effect.withTracer(tracer),
            Effect.ignore,
          );

          // 3. Slow span (>250ms) -> deterministic timestamps via tracer.span
          const slowSpan = tracer.span({
            name: "span.slow.ok",
            parent: Option.none(),
            annotations: Context.empty(),
            links: [],
            startTime: 1_000_000_000n,
            kind: "internal",
            root: true,
            sampled: true,
          });
          slowSpan.end(1_260_000_000n, Exit.void);

          // 4. Boundary 250ms normal span -> should be skipped
          const boundarySpan = tracer.span({
            name: "span.boundary.ok",
            parent: Option.none(),
            annotations: Context.empty(),
            links: [],
            startTime: 2_000_000_000n,
            kind: "internal",
            root: true,
            sampled: true,
          });
          boundarySpan.end(2_250_000_000n, Exit.void);

          // 5. Browser OTLP spans via BrowserTraceCollector
          const browserCollector = BrowserTraceCollector.make(sink);
          yield* browserCollector.record([
            makeOtlpRecord({ name: "browser.fast.ok", durationMs: 12, status: { code: "1" } }),
            makeOtlpRecord({ name: "browser.fast.error", durationMs: 3, status: { code: "2" } }),
            makeOtlpRecord({ name: "browser.slow.ok", durationMs: 300, status: { code: "1" } }),
          ]);

          yield* sink.flush;

          const records = readNdjsonRecords(tracePath);
          assert.deepEqual(
            records.map((record) => record.name),
            ["span.fast.error", "span.slow.ok", "browser.fast.error", "browser.slow.ok"],
          );
          assert.deepEqual(delegatedNames, [
            "span.fast.ok",
            "span.fast.error",
            "span.slow.ok",
            "span.boundary.ok",
          ]);
        }).pipe(
          Effect.scoped,
          Effect.ensuring(
            Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
          ),
        );
      },
    );

    it.effect("exports all spans including fast normal spans when ALSTEAD_TRACE_VERBOSE=1", () => {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alstead-trace-verbose-"));
      const tracePath = NodePath.join(tempDir, "server.trace.ndjson");

      return Effect.gen(function* () {
        const rawSink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 60_000,
        });
        const sink = makeThrottledTraceSink(
          rawSink,
          resolveTraceThrottlePolicy({ ALSTEAD_TRACE_VERBOSE: "1" }),
        );
        const tracer = yield* makeLocalFileTracer({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 60_000,
          sink,
        });

        yield* Effect.void.pipe(Effect.withSpan("span.verbose.fast.1"), Effect.withTracer(tracer));
        yield* Effect.void.pipe(Effect.withSpan("span.verbose.fast.2"), Effect.withTracer(tracer));
        yield* Effect.fail("err").pipe(
          Effect.withSpan("span.verbose.error"),
          Effect.withTracer(tracer),
          Effect.ignore,
        );

        yield* sink.flush;

        const records = readNdjsonRecords(tracePath);
        assert.deepEqual(
          records.map((record) => record.name),
          ["span.verbose.fast.1", "span.verbose.fast.2", "span.verbose.error"],
        );
      }).pipe(
        Effect.scoped,
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
        ),
      );
    });

    it.effect("skips attribute serialization for dropped fast non-error spans", () => {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alstead-trace-lazy-"));
      const tracePath = NodePath.join(tempDir, "server.trace.ndjson");

      return Effect.gen(function* () {
        const rawSink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 60_000,
        });
        const sink = makeThrottledTraceSink(rawSink, resolveTraceThrottlePolicy({}));
        const tracer = yield* makeLocalFileTracer({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 60_000,
          sink,
        });

        let droppedAttrSerialized = 0;
        let errorAttrSerialized = 0;

        yield* Effect.annotateCurrentSpan("payload", {
          get value() {
            droppedAttrSerialized += 1;
            return "should-not-serialize";
          },
        }).pipe(Effect.withSpan("span.fast.dropped"), Effect.withTracer(tracer));

        yield* Effect.annotateCurrentSpan("payload", {
          get value() {
            errorAttrSerialized += 1;
            return "should-serialize";
          },
        }).pipe(
          Effect.andThen(Effect.fail("boom")),
          Effect.withSpan("span.fast.error"),
          Effect.withTracer(tracer),
          Effect.ignore,
        );

        yield* sink.flush;

        assert.equal(droppedAttrSerialized, 0);
        assert.isAbove(errorAttrSerialized, 0);
        const records = readNdjsonRecords(tracePath);
        assert.deepEqual(
          records.map((record) => record.name),
          ["span.fast.error"],
        );
      }).pipe(
        Effect.scoped,
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
        ),
      );
    });
  });
});
