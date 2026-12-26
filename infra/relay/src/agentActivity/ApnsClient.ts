import type { RelayAgentActivityAggregateState } from "@alstead/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ApnsEnvironment, type ApnsCredentials } from "../Config.ts";
import type { ApnsLiveActivityAlert, ApnsNotificationPayload } from "./apnsDeliveryJobs.ts";
import type { ApnsJwtEncodingError, ApnsJwtSigningError } from "./apnsJwt.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";

export { ApnsJwtEncodingError, ApnsJwtSigningError } from "./apnsJwt.ts";

const LIVE_ACTIVITY_NAME = "AgentActivity";
// Bound sending and reading separately so neither stage can hold a batch open.
const APNS_HTTP_STAGE_TIMEOUT = "10 seconds";
// Updates only flow on domain events, so a healthy agent can be silent for
// minutes (long tool calls, pending approvals). Two minutes made iOS dim
// perfectly healthy activities; ten minutes still bounds how long a dead
// environment can look alive.
const STALE_AFTER_SECONDS = 10 * 60;
const DISMISS_AFTER_SECONDS = 5 * 60;
// An end without a final content-state leaves whatever the card last showed
// frozen on the lock screen until dismissal — get it off quickly instead of
// parading stale state for the full window.
const CONTENTLESS_DISMISS_AFTER_SECONDS = 15;

const ApnsLiveActivityEventSchema = Schema.Literals(["start", "update", "end"]);
export type ApnsLiveActivityEvent = typeof ApnsLiveActivityEventSchema.Type;

const ApnsRequestKindSchema = Schema.Literals(["live-activity", "push-notification"]);

interface ApnsLiveActivityRequest {
  readonly token: string;
  readonly event: ApnsLiveActivityEvent;
  readonly priority: "5" | "10";
  readonly payload: unknown;
}

interface ApnsPushNotificationRequest {
  readonly token: string;
  readonly priority: "10";
  readonly payload: unknown;
}

export interface ApnsDeliveryResult {
  readonly ok: boolean;
  readonly status: number;
  readonly reason?: string;
  readonly apnsId: string | null;
}

export class ApnsHttpRequestError extends Schema.TaggedError<ApnsHttpRequestError>()(
  "ApnsHttpRequestError",
  {
    requestKind: ApnsRequestKindSchema,
    event: Schema.NullOr(ApnsLiveActivityEventSchema),
    environment: ApnsEnvironment,
    bundleId: Schema.String,
    tokenSuffix: Schema.String,
    stage: Schema.Literals(["send", "read-response"]),
    status: Schema.NullOr(Schema.Number),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `APNs ${this.requestKind} request failed during ${this.stage} in ${this.environment}.`;
  }
}

export type ApnsError = ApnsJwtEncodingError | ApnsJwtSigningError | ApnsHttpRequestError;

const decodeApnsErrorResponseJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      reason: Schema.optional(Schema.String),
    }),
  ),
);
const APNS_MAX_PAYLOAD_BYTES = 4_096;
const utf8Encoder = new TextEncoder();

function jsonByteLength(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).length;
}

function truncateCodePoints(value: string, ratio: number): string {
  const chars = Array.from(value);
  if (chars.length <= 5) return value;
  const keep = Math.max(4, Math.floor(chars.length * ratio));
  return `${chars.slice(0, keep).join("").trimEnd()}…`;
}

function shrinkCodePoints(value: string, ratio = 0.5): string {
  const chars = Array.from(value);
  if (chars.length === 0) return "";
  if (chars.length === 1) return "";
  return chars.slice(0, Math.max(0, Math.floor(chars.length * ratio))).join("");
}

function contentState(state: RelayAgentActivityAggregateState) {
  return {
    name: LIVE_ACTIVITY_NAME,
    props: JSON.stringify(state),
  };
}

function buildLiveActivityPayload(
  input: MakeLiveActivityRequestInput,
  state: RelayAgentActivityAggregateState | null,
  alert: ApnsLiveActivityAlert | null = input.alert ?? null,
) {
  const timestamp = input.nowEpochSeconds;
  if (input.event === "end") {
    return {
      aps: {
        timestamp,
        event: "end",
        ...(state ? { "content-state": contentState(state) } : {}),
        ...(alert ? liveActivityAlertPayload(alert) : {}),
        "dismissal-date":
          timestamp + (state ? DISMISS_AFTER_SECONDS : CONTENTLESS_DISMISS_AFTER_SECONDS),
      },
    };
  }
  const activeState = state!;
  return {
    aps: {
      timestamp,
      event: input.event,
      ...(input.event === "start"
        ? {
            "attributes-type": "LiveActivityAttributes",
            attributes: {},
            "input-push-token": 1,
            alert: {
              title: activeState.title,
              body: activeState.subtitle,
            },
          }
        : {}),
      ...(input.event === "update" && alert ? liveActivityAlertPayload(alert) : {}),
      "content-state": contentState(activeState),
      "stale-date": timestamp + STALE_AFTER_SECONDS,
    },
  };
}

/**
 * Bound the serialized APNs Live Activity JSON payload to APNs' 4,096 UTF-8 byte limit.
 * Shrinks human-readable text first, then shortens deepLinks, then drops trailing
 * lower-priority activity rows, and finally shrinks static header fields so the
 * payload is always accepted by APNs.
 */
export function fitApnsLiveActivityState(
  state: RelayAgentActivityAggregateState,
  buildPayload: (candidate: RelayAgentActivityAggregateState) => unknown,
): RelayAgentActivityAggregateState {
  if (jsonByteLength(buildPayload(state)) <= APNS_MAX_PAYLOAD_BYTES) {
    return state;
  }
  const activities = state.activities.map((activity) => ({ ...activity }));
  let currentTitle = state.title;
  let currentSubtitle = state.subtitle;
  let currentUpdatedAt = state.updatedAt;
  const snapshot = (): RelayAgentActivityAggregateState => ({
    ...state,
    title: currentTitle,
    subtitle: currentSubtitle,
    updatedAt: currentUpdatedAt,
    activities,
  });

  // Phase 1: shrink human-readable text fields across rows and header.
  for (
    let pass = 0;
    pass < 32 && jsonByteLength(buildPayload(snapshot())) > APNS_MAX_PAYLOAD_BYTES;
    pass += 1
  ) {
    let changed = false;
    for (const activity of activities) {
      for (const field of ["threadTitle", "projectTitle", "modelTitle", "status"] as const) {
        if (Array.from(activity[field]).length > 8) {
          const shortened = truncateCodePoints(activity[field], 0.75);
          if (shortened !== activity[field]) {
            activity[field] = shortened;
            changed = true;
          }
        }
      }
    }
    if (Array.from(currentSubtitle).length > 8) {
      const shortened = truncateCodePoints(currentSubtitle, 0.75);
      if (shortened !== currentSubtitle) {
        currentSubtitle = shortened;
        changed = true;
      }
    }
    if (Array.from(currentTitle).length > 8) {
      const shortened = truncateCodePoints(currentTitle, 0.75);
      if (shortened !== currentTitle) {
        currentTitle = shortened;
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Phase 2: shorten deepLinks back to "/" if still over limit.
  if (jsonByteLength(buildPayload(snapshot())) > APNS_MAX_PAYLOAD_BYTES) {
    for (const activity of activities) {
      if (activity.deepLink !== "/") {
        activity.deepLink = "/";
      }
    }
  }

  // Phase 3: drop trailing lower-priority activity rows until it fits.
  while (
    activities.length > 0 &&
    jsonByteLength(buildPayload(snapshot())) > APNS_MAX_PAYLOAD_BYTES
  ) {
    activities.pop();
  }

  // Phase 4: shrink static header fields (including updatedAt and short escaped
  // title/subtitle strings) if the payload still exceeds the APNs hard limit.
  while (jsonByteLength(buildPayload(snapshot())) > APNS_MAX_PAYLOAD_BYTES) {
    const subtitleBytes = jsonByteLength(currentSubtitle);
    const titleBytes = jsonByteLength(currentTitle);
    const updatedAtBytes = jsonByteLength(currentUpdatedAt);
    if (
      updatedAtBytes >= subtitleBytes &&
      updatedAtBytes >= titleBytes &&
      currentUpdatedAt.length > 0
    ) {
      currentUpdatedAt = shrinkCodePoints(currentUpdatedAt);
    } else if (subtitleBytes >= titleBytes && currentSubtitle.length > 0) {
      currentSubtitle = shrinkCodePoints(currentSubtitle);
    } else if (currentTitle.length > 0) {
      currentTitle = shrinkCodePoints(currentTitle);
    } else {
      break;
    }
  }

  return snapshot();
}

const APNS_LIVE_ACTIVITY_ALERT_SOFT_BYTES = 512;

function shrinkLiveActivityAlert(
  alert: ApnsLiveActivityAlert,
  exceedsLimit: (candidate: ApnsLiveActivityAlert) => boolean,
): ApnsLiveActivityAlert {
  let title = alert.title;
  let body = alert.body;
  while (exceedsLimit({ title, body })) {
    if (jsonByteLength(body) >= jsonByteLength(title) && body.length > 0) {
      body = shrinkCodePoints(body, 0.75);
    } else if (title.length > 0) {
      title = shrinkCodePoints(title, 0.75);
    } else {
      break;
    }
  }
  return { title, body };
}

interface LiveActivityRequestBase {
  readonly token: string;
  readonly nowEpochSeconds: number;
  readonly nowIso: string;
}

type MakeLiveActivityRequestInput =
  | (LiveActivityRequestBase & {
      readonly event: "end";
      readonly state: RelayAgentActivityAggregateState | null;
      readonly alert?: ApnsLiveActivityAlert | null;
    })
  | (LiveActivityRequestBase & {
      readonly event: "start" | "update";
      readonly state: RelayAgentActivityAggregateState;
      readonly alert?: ApnsLiveActivityAlert | null;
    });

// An alert dict on an update/end makes it an "alerting" update: iOS wakes the
// screen and plays the haptic (the Apple Sports score-change behavior) instead
// of silently redrawing the activity.
function liveActivityAlertPayload(alert: ApnsLiveActivityAlert) {
  return {
    alert: {
      title: alert.title,
      body: alert.body,
      sound: "default",
    },
  };
}

function fitAlertAndState(
  input: MakeLiveActivityRequestInput,
  state: RelayAgentActivityAggregateState | null,
): {
  readonly fittedState: RelayAgentActivityAggregateState | null;
  readonly fittedAlert: ApnsLiveActivityAlert | null;
} {
  let currentAlert = input.alert ?? null;
  if (
    currentAlert &&
    jsonByteLength(buildLiveActivityPayload(input, state, currentAlert)) > APNS_MAX_PAYLOAD_BYTES &&
    jsonByteLength(liveActivityAlertPayload(currentAlert)) > APNS_LIVE_ACTIVITY_ALERT_SOFT_BYTES
  ) {
    currentAlert = shrinkLiveActivityAlert(
      currentAlert,
      (candidate) =>
        jsonByteLength(liveActivityAlertPayload(candidate)) > APNS_LIVE_ACTIVITY_ALERT_SOFT_BYTES &&
        jsonByteLength(buildLiveActivityPayload(input, state, candidate)) > APNS_MAX_PAYLOAD_BYTES,
    );
  }

  const fittedState = state
    ? fitApnsLiveActivityState(state, (candidate) =>
        buildLiveActivityPayload(input, candidate, currentAlert),
      )
    : null;

  if (
    currentAlert &&
    jsonByteLength(buildLiveActivityPayload(input, fittedState, currentAlert)) >
      APNS_MAX_PAYLOAD_BYTES
  ) {
    currentAlert = shrinkLiveActivityAlert(
      currentAlert,
      (candidate) =>
        jsonByteLength(buildLiveActivityPayload(input, fittedState, candidate)) >
        APNS_MAX_PAYLOAD_BYTES,
    );
    if (
      jsonByteLength(buildLiveActivityPayload(input, fittedState, currentAlert)) >
      APNS_MAX_PAYLOAD_BYTES
    ) {
      currentAlert = null;
    }
  }

  return { fittedState, fittedAlert: currentAlert };
}

function makeLiveActivityRequest(input: MakeLiveActivityRequestInput): ApnsLiveActivityRequest {
  if (input.event === "end") {
    const { fittedState, fittedAlert } = fitAlertAndState(input, input.state);
    return {
      token: input.token,
      event: input.event,
      priority: "10",
      payload: buildLiveActivityPayload(input, fittedState, fittedAlert),
    };
  }

  const { fittedState, fittedAlert } = fitAlertAndState(input, input.state);
  return {
    token: input.token,
    event: input.event,
    // Alerting updates must land immediately; routine redraws stay at the
    // budget-friendly low priority.
    priority: input.event === "update" && !fittedAlert ? "5" : "10",
    payload: buildLiveActivityPayload(input, fittedState, fittedAlert),
  };
}

function notificationThreadId(notification: ApnsNotificationPayload): string {
  return notification.threadId.length > 0
    ? `${notification.environmentId}/${notification.threadId}`
    : "t3-agent-alerts";
}

function makePushNotificationRequest(input: {
  readonly token: string;
  readonly notification: ApnsNotificationPayload;
}): ApnsPushNotificationRequest {
  let notification = input.notification;
  const build = (candidate: ApnsNotificationPayload) => ({
    aps: {
      alert: {
        title: candidate.title,
        body: candidate.body,
      },
      sound: "default",
      // Notification Center stacks alerts by thread so a chatty thread does
      // not bury the others; a grouped alert for several threads stays alone.
      "thread-id": notificationThreadId(candidate),
    },
    environmentId: candidate.environmentId,
    threadId: candidate.threadId,
    deepLink: candidate.deepLink,
  });

  if (jsonByteLength(build(notification)) > APNS_MAX_PAYLOAD_BYTES) {
    let body = notification.body;
    let title = notification.title;
    while (jsonByteLength(build({ ...notification, title, body })) > APNS_MAX_PAYLOAD_BYTES) {
      if (Array.from(body).length > 8) {
        body = truncateCodePoints(body, 0.75);
      } else if (Array.from(title).length > 8) {
        title = truncateCodePoints(title, 0.75);
      } else {
        break;
      }
    }
    notification = { ...notification, title, body };
    if (jsonByteLength(build(notification)) > APNS_MAX_PAYLOAD_BYTES) {
      notification = { ...notification, deepLink: "/" };
    }
    // If escaped short text or oversized environmentId/threadId (also echoed in
    // aps["thread-id"]) still exceeds the APNs hard limit, shrink those fields.
    if (jsonByteLength(build(notification)) > APNS_MAX_PAYLOAD_BYTES) {
      let { environmentId, threadId } = notification;
      while (
        jsonByteLength(build({ ...notification, title, body, environmentId, threadId })) >
        APNS_MAX_PAYLOAD_BYTES
      ) {
        const bodyBytes = jsonByteLength(body);
        const titleBytes = jsonByteLength(title);
        const envBytes = jsonByteLength(environmentId);
        const threadBytes = jsonByteLength(threadId);
        if (
          bodyBytes >= titleBytes &&
          bodyBytes >= envBytes &&
          bodyBytes >= threadBytes &&
          body.length > 0
        ) {
          body = shrinkCodePoints(body);
        } else if (titleBytes >= envBytes && titleBytes >= threadBytes && title.length > 0) {
          title = shrinkCodePoints(title);
        } else if (threadBytes >= envBytes && threadId.length > 0) {
          threadId = shrinkCodePoints(threadId);
        } else if (environmentId.length > 0) {
          environmentId = shrinkCodePoints(environmentId);
        } else {
          break;
        }
      }
      notification = { ...notification, title, body, environmentId, threadId };
    }
  }

  return {
    token: input.token,
    priority: "10",
    payload: build(notification),
  };
}

function apnsReasonFromBody(body: string): string | undefined {
  if (body.trim().length === 0) {
    return undefined;
  }
  return Option.match(decodeApnsErrorResponseJson(body), {
    onNone: () => body,
    onSome: (parsed) => parsed.reason ?? body,
  });
}

export class ApnsClient extends Context.Service<
  ApnsClient,
  {
    readonly makeLiveActivityRequest: typeof makeLiveActivityRequest;
    readonly makePushNotificationRequest: typeof makePushNotificationRequest;
    readonly sendLiveActivityRequest: (input: {
      readonly credentials: ApnsCredentials;
      readonly request: ApnsLiveActivityRequest;
      readonly issuedAtUnixSeconds: number;
    }) => Effect.Effect<ApnsDeliveryResult, ApnsError>;
    readonly sendPushNotificationRequest: (input: {
      readonly credentials: ApnsCredentials;
      readonly request: ApnsPushNotificationRequest;
      readonly issuedAtUnixSeconds: number;
    }) => Effect.Effect<ApnsDeliveryResult, ApnsError>;
  }
>()("t3code-relay/agentActivity/ApnsClient") {}

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const providerTokens = yield* ApnsProviderTokens.ApnsProviderTokens;

  const sendLiveActivityRequest: ApnsClient["Service"]["sendLiveActivityRequest"] = Effect.fn(
    "relay.apns.send_live_activity_request",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan({ "relay.apns.event": input.request.event });
    const jwt = yield* providerTokens.getJwt({
      ...input.credentials,
      issuedAtUnixSeconds: input.issuedAtUnixSeconds,
    });
    const host =
      input.credentials.environment === "production"
        ? "https://api.push.apple.com"
        : "https://api.sandbox.push.apple.com";
    const response = yield* HttpClientRequest.post(`${host}/3/device/${input.request.token}`).pipe(
      HttpClientRequest.setHeaders({
        authorization: `bearer ${jwt}`,
        "apns-priority": input.request.priority,
        "apns-push-type": "liveactivity",
        "apns-topic": `${input.credentials.bundleId}.push-type.liveactivity`,
      }),
      HttpClientRequest.bodyJson(input.request.payload),
      Effect.flatMap(httpClient.execute),
      Effect.timeout(APNS_HTTP_STAGE_TIMEOUT),
      Effect.mapError(
        (cause) =>
          new ApnsHttpRequestError({
            requestKind: "live-activity",
            event: input.request.event,
            environment: input.credentials.environment,
            bundleId: input.credentials.bundleId,
            tokenSuffix: input.request.token.slice(-8),
            stage: "send",
            status: null,
            cause,
          }),
      ),
    );
    const responseText = yield* response.text.pipe(
      Effect.timeout(APNS_HTTP_STAGE_TIMEOUT),
      Effect.mapError(
        (cause) =>
          new ApnsHttpRequestError({
            requestKind: "live-activity",
            event: input.request.event,
            environment: input.credentials.environment,
            bundleId: input.credentials.bundleId,
            tokenSuffix: input.request.token.slice(-8),
            stage: "read-response",
            status: response.status,
            cause,
          }),
      ),
    );
    const reason = apnsReasonFromBody(responseText);
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      ...(reason === undefined ? {} : { reason }),
      apnsId: Option.getOrNull(Headers.get(response.headers, "apns-id")),
    };
  });

  const sendPushNotificationRequest: ApnsClient["Service"]["sendPushNotificationRequest"] =
    Effect.fn("relay.apns.send_push_notification_request")(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.apns.event": "push_notification" });
      const jwt = yield* providerTokens.getJwt({
        ...input.credentials,
        issuedAtUnixSeconds: input.issuedAtUnixSeconds,
      });
      const host =
        input.credentials.environment === "production"
          ? "https://api.push.apple.com"
          : "https://api.sandbox.push.apple.com";
      const response = yield* HttpClientRequest.post(
        `${host}/3/device/${input.request.token}`,
      ).pipe(
        HttpClientRequest.setHeaders({
          authorization: `bearer ${jwt}`,
          "apns-priority": input.request.priority,
          "apns-push-type": "alert",
          "apns-topic": input.credentials.bundleId,
        }),
        HttpClientRequest.bodyJson(input.request.payload),
        Effect.flatMap(httpClient.execute),
        Effect.timeout(APNS_HTTP_STAGE_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new ApnsHttpRequestError({
              requestKind: "push-notification",
              event: null,
              environment: input.credentials.environment,
              bundleId: input.credentials.bundleId,
              tokenSuffix: input.request.token.slice(-8),
              stage: "send",
              status: null,
              cause,
            }),
        ),
      );
      const responseText = yield* response.text.pipe(
        Effect.timeout(APNS_HTTP_STAGE_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new ApnsHttpRequestError({
              requestKind: "push-notification",
              event: null,
              environment: input.credentials.environment,
              bundleId: input.credentials.bundleId,
              tokenSuffix: input.request.token.slice(-8),
              stage: "read-response",
              status: response.status,
              cause,
            }),
        ),
      );
      const reason = apnsReasonFromBody(responseText);
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        ...(reason === undefined ? {} : { reason }),
        apnsId: Option.getOrNull(Headers.get(response.headers, "apns-id")),
      };
    });

  return ApnsClient.of({
    makeLiveActivityRequest,
    makePushNotificationRequest,
    sendLiveActivityRequest,
    sendPushNotificationRequest,
  });
});

export const layer = Layer.effect(ApnsClient, make);
