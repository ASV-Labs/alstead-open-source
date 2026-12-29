import { assert, it } from "@effect/vitest";
import {
  NodeId,
  OrchestrationV2ProviderFailure,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@alstead/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  classifyProviderFailure,
  extractProviderFailureDetail,
  isNonRetryableSessionOpenError,
  makeProviderFailure,
  makeProviderFailureTurnItem,
  MAX_PROVIDER_FAILURE_CODE_LENGTH,
  MAX_PROVIDER_FAILURE_MESSAGE_LENGTH,
  ContextHandoffBudgetError,
} from "./failure.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProviderAdapter from "@alstead/provider-core/server/ProviderAdapter";

it("redacts credentials and URL secrets from provider failures", () => {
  const failure = makeProviderFailure({
    message:
      'request failed: Authorization: Bearer bearer-secret https://user:pass@example.test/path?access_token=url-secret#fragment {"token":"json-secret"} api_key=key-secret sk-abcdefghijklmnop',
    code: "provider_rejected",
    class: "provider_error",
  });

  assert.equal(failure.class, "provider_error");
  assert.equal(failure.code, "provider_rejected");
  assert.include(failure.message, "[REDACTED]");
  assert.include(failure.message, "https://example.test/path");
  assert.notInclude(failure.message, "bearer-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "url-secret");
  assert.notInclude(failure.message, "json-secret");
  assert.notInclude(failure.message, "key-secret");
  assert.notInclude(failure.message, "sk-abcdefghijklmnop");
});

it("replaces unsafe control characters without stripping whitespace", () => {
  const failure = makeProviderFailure({ message: "before\u0000\u0007\t\nafter\u007f" });

  assert.equal(failure.message, "before  \t\nafter");
});

it("bounds provider-controlled failure strings", () => {
  const failure = makeProviderFailure({
    message: "m".repeat(MAX_PROVIDER_FAILURE_MESSAGE_LENGTH + 500),
    code: "c".repeat(MAX_PROVIDER_FAILURE_CODE_LENGTH + 50),
  });

  assert.equal(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
  assert.equal(failure.code?.length, MAX_PROVIDER_FAILURE_CODE_LENGTH);
  assert.match(failure.message, /…$/u);
  assert.match(failure.code ?? "", /…$/u);
});

it("does not split a surrogate pair at the truncation boundary", () => {
  const failure = makeProviderFailure({
    message: `${"a".repeat(MAX_PROVIDER_FAILURE_MESSAGE_LENGTH - 2)}🚀tail`,
  });

  assert.equal(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH - 1);
  assert.equal(failure.message.at(-1), "…");
  assert.notMatch(failure.message.slice(0, -1), /[\uD800-\uDBFF]$/u);
});

it("does not expose arbitrary cause messages and preserves explicit messages", () => {
  const cause = new Error("Adapter failed", {
    cause: new Error("Session expired. Sign in again."),
  });
  for (const value of [
    cause,
    Cause.fail(cause),
    "Session expired. Sign in again.",
    { message: "Session expired. Sign in again." },
  ]) {
    assert.equal(makeProviderFailure({ cause: value }).message, "Provider turn failed.");
    assert.equal(
      makeProviderFailure({ cause: value, message: "Provider connection closed." }).message,
      "Provider connection closed.",
    );
  }
});

it("preserves actionable handoff errors wrapped by turn startup", () => {
  const cause = new ProviderAdapter.ProviderAdapterTurnStartError({
    driver: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make("thread:handoff-error"),
    providerThreadId: ProviderThreadId.make("provider-thread:handoff-error"),
    runId: RunId.make("run:handoff-error"),
    cause: new ContextHandoffBudgetError(),
  });
  assert.equal(
    makeProviderFailure({ cause: Cause.fail(cause) }).message,
    new ContextHandoffBudgetError().message,
  );
});

it("does not expose defect text nested inside a known error category", () => {
  const failure = makeProviderFailure({
    cause: {
      _tag: "ProviderAdapterEventStreamError",
      cause: new Error(
        `Session rejected: Bearer nested-secret https://user:pass@example.test/path?token=secret ${"x".repeat(5000)}`,
      ),
    },
  });
  assert.include(failure.message, "provider event stream closed unexpectedly");
  assert.notInclude(failure.message, "Session rejected:");
  assert.notInclude(failure.message, "nested-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "token=secret");
  assert.isBelow(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
});

it("handles cyclic causes and throwing accessors", () => {
  const cyclic: { message: string; cause?: unknown } = {
    message: "Provider disconnected. Retry the turn.",
  };
  cyclic.cause = cyclic;
  assert.equal(makeProviderFailure({ cause: cyclic }).message, "Provider turn failed.");
  assert.equal(
    makeProviderFailure({
      cause: {
        get message() {
          throw new Error("unreadable");
        },
        get cause() {
          throw new Error("unreadable");
        },
      },
    }).message,
    "Provider turn failed.",
  );
});

it("falls back when inspecting a provider cause throws", () => {
  const cause = new Proxy(
    {},
    {
      has() {
        throw new Error("unreadable provider cause");
      },
    },
  );
  assert.equal(makeProviderFailure({ cause }).message, "Provider turn failed.");
});

it("does not serialize arbitrary provider causes", () => {
  const failure = makeProviderFailure({
    cause: {
      payload: { authorization: "Bearer nested-secret" },
      stack: "private provider stack",
    },
    class: "transport_error",
  });

  assert.deepEqual(failure, {
    class: "transport_error",
    message: "Provider turn failed.",
    code: null,
    retryable: null,
  });
});

it.effect("keys terminal failure items by provider turn across retries and fallback paths", () =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const driver = ProviderDriverKind.make("codex");
    const runId = RunId.make("run:provider-failure-id");
    const base = {
      idAllocator,
      driver,
      threadId: ThreadId.make("thread:provider-failure-id"),
      runId,
      nodeId: NodeId.make("node:provider-failure-id"),
      providerThreadId: ProviderThreadId.make("provider-thread:provider-failure-id"),
      itemOrdinal: 101,
      failure: makeProviderFailure({ message: "Provider failed" }),
      occurredAt: DateTime.makeUnsafe("2026-06-22T12:00:00.000Z"),
    } as const;
    const firstTurnId = ProviderTurnId.make("provider-turn:provider-failure-id:first");
    const secondTurnId = ProviderTurnId.make("provider-turn:provider-failure-id:second");

    const firstAttempt = makeProviderFailureTurnItem({
      ...base,
      providerTurnId: firstTurnId,
    });
    const retriedAttempt = makeProviderFailureTurnItem({
      ...base,
      providerTurnId: secondTurnId,
    });
    const ingestorFallback = makeProviderFailureTurnItem({
      ...base,
      runId: null,
      nodeId: null,
      providerTurnId: firstTurnId,
    });

    assert.notEqual(firstAttempt.id, retriedAttempt.id);
    assert.equal(firstAttempt.id, ingestorFallback.id);
    assert.equal(firstAttempt.ordinal, 101);
  }).pipe(Effect.provide(IdAllocator.layer)),
);

it("unwraps nested session-open wrappers and ACP data details while redacting secrets", () => {
  const econnrefused = {
    _tag: "ProviderSessionOpenError",
    message: "Failed to open provider instance acp-local session provider-session:1.",
    cause: {
      _tag: "ProviderAdapterOpenSessionError",
      message: "Failed to open acpRegistry provider session provider-session:1.",
      cause: {
        _tag: "AcpRequestError",
        code: -32603,
        method: "session/new",
        errorMessage: "Internal error",
        data: {
          message: `connect ECONNREFUSED http://user:secret@127.0.0.1:8080/v1?api_key=${["sk", "abcdefghijklmnop1234"].join("-")} Authorization: Bearer live-token`,
        },
      },
    },
  };

  const detail = extractProviderFailureDetail(econnrefused);
  assert.isDefined(detail);
  assert.include(detail!, "ECONNREFUSED");
  assert.include(detail!, "http://127.0.0.1:8080/v1");
  assert.include(detail!, "[REDACTED]");
  assert.notInclude(detail!, "user:secret");
  assert.notInclude(detail!, ["sk", "abcdefghijklmnop1234"].join("-"));
  assert.notInclude(detail!, "live-token");
  assert.notInclude(detail!, "Failed to open acpRegistry provider session");

  const modelRejected = {
    _tag: "ProviderSessionOpenError",
    message: "Failed to open provider instance acp-local session provider-session:2.",
    cause: {
      _tag: "ProviderAdapterOpenSessionError",
      message: "Failed to open acpRegistry provider session provider-session:2.",
      cause: {
        _tag: "AcpRequestError",
        code: -32602,
        method: "session/set_config_option",
        errorMessage:
          'Invalid value "mlx-community/missing-model" for session config option "model": expected one of claude-sonnet-4, gpt-5',
      },
    },
  };

  assert.equal(
    extractProviderFailureDetail(modelRejected),
    'Invalid value "mlx-community/missing-model" for session config option "model": expected one of claude-sonnet-4, gpt-5',
  );

  const missingBinary = {
    _tag: "ProviderAdapterOpenSessionError",
    message: "Failed to open acpRegistry provider session provider-session:3.",
    cause: {
      _tag: "AcpSpawnError",
      message: "Failed to spawn ACP process for command: /usr/local/bin/missing-agent",
      cause: Object.assign(new Error("spawn /usr/local/bin/missing-agent ENOENT"), {
        code: "ENOENT",
      }),
    },
  };

  const spawnDetail = extractProviderFailureDetail(missingBinary);
  assert.include(spawnDetail ?? "", "/usr/local/bin/missing-agent");
  assert.include(spawnDetail ?? "", "ENOENT");
});

it("classifies non-retryable session-open errors and keeps transient errors retryable", () => {
  // Non-retryable: invalid model / set_config_option rejection
  assert.isTrue(
    isNonRetryableSessionOpenError({
      _tag: "ProviderSessionOpenError",
      cause: {
        _tag: "ProviderAdapterOpenSessionError",
        cause: {
          _tag: "AcpRequestError",
          code: -32602,
          method: "session/set_config_option",
          errorMessage: 'Invalid value "bad-model" for session config option "model"',
        },
      },
    }),
  );
  // Non-retryable: ECONNREFUSED hidden under generic JSON-RPC Internal error
  assert.isTrue(
    isNonRetryableSessionOpenError({
      _tag: "ProviderSessionOpenError",
      cause: {
        _tag: "ProviderAdapterOpenSessionError",
        cause: {
          _tag: "AcpRequestError",
          code: -32603,
          method: "session/new",
          errorMessage: "Internal error",
          data: { message: "connect ECONNREFUSED 127.0.0.1:8080" },
        },
      },
    }),
  );
  // Non-retryable: missing binary ENOENT
  assert.isTrue(
    isNonRetryableSessionOpenError({
      _tag: "AcpSpawnError",
      cause: Object.assign(new Error("spawn missing-cli ENOENT"), { code: "ENOENT" }),
    }),
  );
  // Non-retryable: 4xx auth/config errors (400, 401, 403, 404, 422, -32000)
  assert.isTrue(
    isNonRetryableSessionOpenError({
      _tag: "AcpRequestError",
      code: -32603,
      errorMessage: "Internal error",
      data: { http_status: 401, message: "Invalid API key" },
    }),
  );
  assert.isTrue(
    isNonRetryableSessionOpenError({
      _tag: "AcpRequestError",
      code: -32000,
      errorMessage: "Authentication required",
    }),
  );
  // Transient: MUST remain retryable
  assert.isFalse(isNonRetryableSessionOpenError(new Error("provider session rejected")));
  assert.isFalse(isNonRetryableSessionOpenError(new Error("ETIMEDOUT connecting to upstream")));
  assert.isFalse(isNonRetryableSessionOpenError(new Error("ECONNRESET socket hang up")));
  assert.isFalse(
    isNonRetryableSessionOpenError({
      _tag: "AcpRequestError",
      code: -32603,
      method: "session/new",
      errorMessage: "Internal error",
      data: { http_status: 503, message: "Service temporarily unavailable" },
    }),
  );
  assert.isFalse(
    isNonRetryableSessionOpenError({
      _tag: "AcpRequestError",
      code: -32603,
      method: "session/new",
      errorMessage: "Internal error",
      data: { http_status: 429, message: "Rate limit exceeded" },
    }),
  );
  assert.isFalse(
    isNonRetryableSessionOpenError({
      _tag: "AcpRequestError",
      code: -32603,
      method: "session/new",
      errorMessage: "Internal error",
      data: { http_status: 408, message: "Request timeout" },
    }),
  );
  assert.isFalse(
    isNonRetryableSessionOpenError({
      _tag: "EventSinkWriteError",
      cause: new Error("database unavailable"),
    }),
  );
});

it("classifies rate limits with Retry-After seconds, HTTP dates, and resetAt", () => {
  const nowMs = Date.parse("2026-08-10T12:00:00.000Z");

  const withRetryAfterSeconds = classifyProviderFailure(
    {
      status: 429,
      message: "Too Many Requests",
      headers: { "Retry-After": "90" },
    },
    { nowMs },
  );
  assert.equal(withRetryAfterSeconds.category, "rate_limit");
  assert.equal(withRetryAfterSeconds.failureClass, "usage_limit");
  assert.equal(withRetryAfterSeconds.authRequired, false);
  assert.equal(withRetryAfterSeconds.retryable, true);
  assert.equal(withRetryAfterSeconds.resetAt, "2026-08-10T12:01:30.000Z");
  assert.equal(withRetryAfterSeconds.failure.class, "usage_limit");
  assert.equal(withRetryAfterSeconds.failure.resetAt, "2026-08-10T12:01:30.000Z");
  assert.equal(withRetryAfterSeconds.failure.retryable, true);
  assert.isTrue(Schema.is(OrchestrationV2ProviderFailure)(withRetryAfterSeconds.failure));

  const withHttpDate = classifyProviderFailure(
    {
      response: {
        status: 429,
        headers: new Headers({ "retry-after": "Mon, 10 Aug 2026 12:05:00 GMT" }),
      },
      message: "Rate limit exceeded",
    },
    { nowMs },
  );
  assert.equal(withHttpDate.failureClass, "usage_limit");
  assert.equal(withHttpDate.resetAt, "2026-08-10T12:05:00.000Z");
  assert.equal(withHttpDate.failure.resetAt, "2026-08-10T12:05:00.000Z");

  const withTextHint = classifyProviderFailure(
    new Error("Rate limit hit; try again in 45 seconds"),
    { nowMs },
  );
  assert.equal(withTextHint.category, "rate_limit");
  assert.equal(withTextHint.resetAt, "2026-08-10T12:00:45.000Z");
});

it("classifies auth failures (401/403, ACP -32000, invalid API key) with authRequired=true", () => {
  for (const cause of [
    { status: 401, message: "Unauthorized: invalid API key sk-secret1234567890123456" },
    { statusCode: 403, message: "Forbidden" },
    { _tag: "AcpRequestError", code: -32000, errorMessage: "Authentication required" },
    new Error("Authentication failed: invalid credentials"),
  ]) {
    const classified = classifyProviderFailure(cause);
    assert.equal(classified.category, "auth_required");
    assert.equal(classified.failureClass, "permission_error");
    assert.equal(classified.authRequired, true);
    assert.equal(classified.retryable, false);
    assert.isTrue(Schema.is(OrchestrationV2ProviderFailure)(classified.failure));
    assert.notInclude(classified.failure.message, "sk-secret1234567890123456");
  }
});

it("classifies validation/invalid-model errors as non-retryable and transport/timeout as retryable", () => {
  const invalidModel = classifyProviderFailure({
    _tag: "AcpRequestError",
    code: -32602,
    method: "session/set_model",
    errorMessage: "Unsupported model 'gpt-99'",
  });
  assert.equal(invalidModel.category, "validation");
  assert.equal(invalidModel.failureClass, "validation_error");
  assert.equal(invalidModel.retryable, false);
  assert.equal(invalidModel.authRequired, false);
  assert.isTrue(Schema.is(OrchestrationV2ProviderFailure)(invalidModel.failure));

  const timeout = classifyProviderFailure(
    Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
  );
  assert.equal(timeout.category, "timeout");
  assert.equal(timeout.failureClass, "transport_error");
  assert.equal(timeout.retryable, true);
  assert.isTrue(Schema.is(OrchestrationV2ProviderFailure)(timeout.failure));

  const transport = classifyProviderFailure({ status: 503, message: "Service Unavailable" });
  assert.equal(transport.category, "transport");
  assert.equal(transport.failureClass, "transport_error");
  assert.equal(transport.retryable, true);
  assert.isTrue(Schema.is(OrchestrationV2ProviderFailure)(transport.failure));

  const connRefusedText = classifyProviderFailure(new Error("connect ECONNREFUSED 127.0.0.1:8080"));
  assert.equal(connRefusedText.category, "transport");
  assert.equal(connRefusedText.retryable, false);

  const localFsPermissionDenied = classifyProviderFailure(
    Object.assign(new Error("EACCES: permission denied, open '/etc/shadow'"), { code: "EACCES" }),
  );
  assert.notEqual(localFsPermissionDenied.category, "auth_required");
  assert.equal(localFsPermissionDenied.authRequired, false);
  assert.equal(localFsPermissionDenied.category, "validation");
  assert.equal(localFsPermissionDenied.retryable, false);

  const plainAccessDenied = classifyProviderFailure(
    new Error("fs.readFile failed: access denied on /var/log/protected.log"),
  );
  assert.notEqual(plainAccessDenied.category, "auth_required");
  assert.equal(plainAccessDenied.authRequired, false);
});

it("redacts GitHub, GitLab, Google, AWS, and xAI tokens from provider failure messages", () => {
  const ghp = ["ghp", "1234567890abcdefABCDEF"].join("_");
  const gho = ["gho", "abcdef1234567890ABCDEF"].join("_");
  const pat = ["github", "pat", "11AAAAAA_0123456789abcdef"].join("_");
  const glpat = ["glpat", "abcdef1234567890ABCD"].join("-");
  const aiza = ["AIza", "SyA1234567890abcdefghijk"].join("");
  const akia = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
  const xai = ["xai", "1234567890abcdefghij"].join("-");

  const classified = classifyProviderFailure(
    new Error(`Leaked tokens: ${ghp} ${gho} ${pat} ${glpat} ${aiza} ${akia} ${xai}`),
  );
  for (const secret of [ghp, gho, pat, glpat, aiza, akia, xai]) {
    assert.notInclude(classified.failure.message, secret);
  }
  assert.include(classified.failure.message, "[REDACTED]");
});
