import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

export interface DesktopIpcFrame {
  readonly url: string;
}

export interface DesktopIpcSender {
  readonly id: number;
  readonly mainFrame?: DesktopIpcFrame | null;
}

export interface DesktopIpcInvokeEvent {
  readonly sender: DesktopIpcSender;
  readonly senderFrame?: DesktopIpcFrame | null;
}

export interface DesktopIpcSyncEvent {
  readonly sender?: DesktopIpcSender;
  readonly senderFrame?: DesktopIpcFrame | null;
  returnValue: unknown;
}

export interface DesktopIpcSenderValidationOptions {
  readonly isDevelopment?: boolean;
  readonly devServerUrl?: string | null;
  /**
   * Optional verifier checking whether `sender.id` belongs to a trusted app window
   * (e.g., main window webContents.id). Rejects guest webviews and popups even on
   * matching origins.
   */
  readonly isTrustedWebContentsId?: (webContentsId: number) => boolean;
  /**
   * When true, requires the sender's webContents.id to be registered as the main
   * window via `registerTrustedMainWebContentsId` (or approved by `isTrustedWebContentsId`).
   */
  readonly requireMainWindow?: boolean;
}

const LOOPBACK_DEV_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const trustedMainWebContentsIds = new Set<number>();

/** Registers a main BrowserWindow's `webContents.id` for privileged IPC verification. */
export function registerTrustedMainWebContentsId(webContentsId: number): () => void {
  trustedMainWebContentsIds.add(webContentsId);
  return () => {
    trustedMainWebContentsIds.delete(webContentsId);
  };
}

/** Clears registered main window `webContents.id` entries (intended for tests/shutdown). */
export function clearTrustedMainWebContentsIds(): void {
  trustedMainWebContentsIds.clear();
}

export function isRegisteredMainWebContentsId(webContentsId: number): boolean {
  return trustedMainWebContentsIds.has(webContentsId);
}

const isDefaultDevelopmentMode = (): boolean => resolvePinnedDevOrigin() !== null;

const resolvePinnedDevOrigin = (options?: DesktopIpcSenderValidationOptions): string | null => {
  const rawDevUrl =
    options?.devServerUrl !== undefined
      ? options.devServerUrl
      : typeof process !== "undefined"
        ? process.env.VITE_DEV_SERVER_URL
        : undefined;
  const trimmed = rawDevUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      LOOPBACK_DEV_HOSTS.has(parsed.hostname.toLowerCase()) &&
      parsed.username === "" &&
      parsed.password === ""
    ) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
};

/**
 * Verifies that an IPC sender frame URL belongs to a trusted desktop app origin
 * (`haven://app` / `alstead://app`, plus `haven-dev://app` / `alstead-dev://app`
 * and the exact pinned `VITE_DEV_SERVER_URL` loopback origin in development).
 */
export function isTrustedDesktopIpcOrigin(
  frameUrl: string,
  options?: DesktopIpcSenderValidationOptions,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(frameUrl);
  } catch {
    return false;
  }

  const isDevelopment = options?.isDevelopment ?? isDefaultDevelopmentMode();

  if (parsed.protocol === "haven:" || parsed.protocol === "alstead:") {
    return parsed.hostname === "app" && parsed.port === "";
  }

  if (isDevelopment) {
    if (parsed.protocol === "haven-dev:" || parsed.protocol === "alstead-dev:") {
      return parsed.hostname === "app" && parsed.port === "";
    }
    const pinnedDevOrigin = resolvePinnedDevOrigin(options);
    if (pinnedDevOrigin !== null && parsed.origin === pinnedDevOrigin) {
      return true;
    }
  }

  return false;
}

export class DesktopIpcUntrustedSenderError extends Schema.TaggedError<DesktopIpcUntrustedSenderError>()(
  "DesktopIpcUntrustedSenderError",
  {
    channel: Schema.String,
    frameUrl: Schema.NullOr(Schema.String),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Rejected untrusted desktop IPC call on "${this.channel}": ${this.reason}.`;
  }
}

export function validateDesktopIpcSender(
  event: DesktopIpcInvokeEvent | DesktopIpcSyncEvent | undefined,
  channel: string,
  options?: DesktopIpcSenderValidationOptions,
): DesktopIpcUntrustedSenderError | null {
  const frame = event?.senderFrame ?? null;
  const sender = event?.sender;
  const mainFrame = sender?.mainFrame ?? null;
  if (frame === null || mainFrame === null || sender === undefined) {
    return new DesktopIpcUntrustedSenderError({
      channel,
      frameUrl: frame?.url ?? null,
      reason: "missing sender frame",
    });
  }
  if (frame !== mainFrame) {
    return new DesktopIpcUntrustedSenderError({
      channel,
      frameUrl: frame.url,
      reason: "sender frame is not the main frame",
    });
  }
  if (!isTrustedDesktopIpcOrigin(frame.url, options)) {
    return new DesktopIpcUntrustedSenderError({
      channel,
      frameUrl: frame.url,
      reason: "sender origin is not a trusted desktop origin",
    });
  }
  if (options?.isTrustedWebContentsId !== undefined) {
    if (!options.isTrustedWebContentsId(sender.id)) {
      return new DesktopIpcUntrustedSenderError({
        channel,
        frameUrl: frame.url,
        reason: "sender webContents is not authorized for this IPC channel",
      });
    }
  } else if (options?.requireMainWindow === true && !isRegisteredMainWebContentsId(sender.id)) {
    return new DesktopIpcUntrustedSenderError({
      channel,
      frameUrl: frame.url,
      reason: "sender webContents is not the trusted main window",
    });
  }
  return null;
}

export type DesktopIpcHandleListener = (
  event: DesktopIpcInvokeEvent,
  raw: unknown,
) => unknown | Promise<unknown>;

export type DesktopIpcSyncListener = (event: DesktopIpcSyncEvent) => void;

export interface DesktopIpcMain {
  removeHandler(channel: string): void;
  handle(channel: string, listener: DesktopIpcHandleListener): void;
  removeAllListeners(channel: string): void;
  on(channel: string, listener: DesktopIpcSyncListener): void;
}

export class DesktopIpcRegistrationError extends Schema.TaggedError<DesktopIpcRegistrationError>()(
  "DesktopIpcRegistrationError",
  {
    handlerKind: Schema.Literals(["invoke", "sync"]),
    channel: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to register the ${this.handlerKind} IPC handler for ${this.channel}.`;
  }
}

export class DesktopIpcUnregistrationError extends Schema.TaggedError<DesktopIpcUnregistrationError>()(
  "DesktopIpcUnregistrationError",
  {
    handlerKind: Schema.Literals(["invoke", "sync"]),
    channel: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to unregister the ${this.handlerKind} IPC handler for ${this.channel}.`;
  }
}

export const DesktopIpcError = Schema.Union([
  DesktopIpcRegistrationError,
  DesktopIpcUnregistrationError,
]);
export type DesktopIpcError = typeof DesktopIpcError.Type;

export interface DesktopIpcMethod<E, R> {
  readonly channel: string;
  readonly requireMainWindow?: boolean;
  readonly handler: (raw: unknown, event?: DesktopIpcInvokeEvent) => Effect.Effect<unknown, E, R>;
}

export interface DesktopSyncIpcMethod<E, R> {
  readonly channel: string;
  readonly requireMainWindow?: boolean;
  readonly handler: () => Effect.Effect<unknown, E, R>;
}

export class DesktopIpc extends Context.Service<
  DesktopIpc,
  {
    readonly handle: <E, R>(
      input: DesktopIpcMethod<E, R>,
    ) => Effect.Effect<void, DesktopIpcRegistrationError, R | Scope.Scope>;
    readonly handleSync: <E, R>(
      input: DesktopSyncIpcMethod<E, R>,
    ) => Effect.Effect<void, DesktopIpcRegistrationError, R | Scope.Scope>;
  }
>()("@alstead/desktop/ipc/DesktopIpc") {}

export const make = (
  ipcMain: DesktopIpcMain,
  options?: DesktopIpcSenderValidationOptions,
): DesktopIpc["Service"] =>
  DesktopIpc.of({
    handle: Effect.fn("desktop.ipc.registerInvoke")(function* <E, R>({
      channel,
      requireMainWindow,
      handler,
    }: DesktopIpcMethod<E, R>) {
      yield* Effect.annotateCurrentSpan({ channel });
      const context = yield* Effect.context<R>();
      const runPromise = Effect.runPromiseWith(context);
      const effectiveOptions: DesktopIpcSenderValidationOptions | undefined =
        requireMainWindow === undefined ? options : { ...options, requireMainWindow };

      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, (event, raw) => {
              const senderError = validateDesktopIpcSender(event, channel, effectiveOptions);
              if (senderError !== null) {
                return Promise.reject(senderError);
              }
              return runPromise(
                Effect.gen(function* () {
                  yield* Effect.annotateCurrentSpan({ channel });
                  return yield* handler(raw, event);
                }).pipe(Effect.annotateLogs({ channel }), Effect.withSpan("desktop.ipc.invoke")),
              );
            });
          },
          catch: (cause) =>
            new DesktopIpcRegistrationError({ handlerKind: "invoke", channel, cause }),
        }),
        () =>
          Effect.try({
            try: () => ipcMain.removeHandler(channel),
            catch: (cause) =>
              new DesktopIpcUnregistrationError({ handlerKind: "invoke", channel, cause }),
          }).pipe(Effect.orDie),
      );
    }),

    handleSync: Effect.fn("desktop.ipc.registerSync")(function* <E, R>({
      channel,
      requireMainWindow,
      handler,
    }: DesktopSyncIpcMethod<E, R>) {
      yield* Effect.annotateCurrentSpan({ channel });
      const context = yield* Effect.context<R>();
      const runSync = Effect.runSyncWith(context);
      const effectiveOptions: DesktopIpcSenderValidationOptions | undefined =
        requireMainWindow === undefined ? options : { ...options, requireMainWindow };

      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            ipcMain.removeAllListeners(channel);
            ipcMain.on(channel, (event) => {
              const senderError = validateDesktopIpcSender(event, channel, effectiveOptions);
              if (senderError !== null) {
                event.returnValue = undefined;
                throw senderError;
              }
              event.returnValue = runSync(
                Effect.gen(function* () {
                  yield* Effect.annotateCurrentSpan({ channel });
                  return yield* handler();
                }).pipe(
                  Effect.annotateLogs({ channel }),
                  Effect.withSpan("desktop.ipc.invokeSync"),
                ),
              );
            });
          },
          catch: (cause) =>
            new DesktopIpcRegistrationError({ handlerKind: "sync", channel, cause }),
        }),
        () =>
          Effect.try({
            try: () => ipcMain.removeAllListeners(channel),
            catch: (cause) =>
              new DesktopIpcUnregistrationError({ handlerKind: "sync", channel, cause }),
          }).pipe(Effect.orDie),
      );
    }),
  });

export const layer = (ipcMain: DesktopIpcMain, options?: DesktopIpcSenderValidationOptions) =>
  Layer.succeed(DesktopIpc, make(ipcMain, options));

/**
 * Convenience helpers for creating IPC methods
 */

export interface DesktopIpcMethodRegistration<
  Payload,
  EncodedPayload,
  Result,
  EncodedResult,
  E,
  R,
  PayloadDecodingServices = never,
  PayloadEncodingServices = never,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
> {
  readonly channel: string;
  readonly requireMainWindow?: boolean;
  readonly payload: Schema.Codec<
    Payload,
    EncodedPayload,
    PayloadDecodingServices,
    PayloadEncodingServices
  >;
  readonly result: Schema.Codec<
    Result,
    EncodedResult,
    ResultDecodingServices,
    ResultEncodingServices
  >;
  readonly handler: (input: Payload, event?: DesktopIpcInvokeEvent) => Effect.Effect<Result, E, R>;
}

export const makeIpcMethod = <
  Payload,
  EncodedPayload,
  Result,
  EncodedResult,
  E,
  R,
  PayloadDecodingServices = never,
  PayloadEncodingServices = never,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
>(
  method: DesktopIpcMethodRegistration<
    Payload,
    EncodedPayload,
    Result,
    EncodedResult,
    E,
    R,
    PayloadDecodingServices,
    PayloadEncodingServices,
    ResultDecodingServices,
    ResultEncodingServices
  >,
): DesktopIpcMethod<
  E | Schema.SchemaError,
  R | PayloadDecodingServices | ResultEncodingServices
> => {
  const decode = Schema.decodeUnknownEffect(method.payload);
  const encode = Schema.encodeUnknownEffect(method.result);

  return {
    channel: method.channel,
    ...(method.requireMainWindow === undefined
      ? {}
      : { requireMainWindow: method.requireMainWindow }),
    handler: (raw, event) =>
      decode(raw).pipe(
        Effect.flatMap((input) => method.handler(input, event)),
        Effect.flatMap(encode),
        Effect.withSpan("desktop.ipc.method", { attributes: { channel: method.channel } }),
      ),
  };
};

export interface DesktopSyncIpcMethodRegistration<
  Result,
  EncodedResult,
  E,
  R,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
> {
  readonly channel: string;
  readonly requireMainWindow?: boolean;
  readonly result: Schema.Codec<
    Result,
    EncodedResult,
    ResultDecodingServices,
    ResultEncodingServices
  >;
  readonly handler: () => Effect.Effect<Result, E, R>;
}

export const makeSyncIpcMethod = <
  Result,
  EncodedResult,
  E,
  R,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
>(
  method: DesktopSyncIpcMethodRegistration<
    Result,
    EncodedResult,
    E,
    R,
    ResultDecodingServices,
    ResultEncodingServices
  >,
): DesktopSyncIpcMethod<E | Schema.SchemaError, R | ResultEncodingServices> => {
  const encode = Schema.encodeUnknownEffect(method.result);

  return {
    channel: method.channel,
    ...(method.requireMainWindow === undefined
      ? {}
      : { requireMainWindow: method.requireMainWindow }),
    handler: () =>
      method
        .handler()
        .pipe(
          Effect.flatMap(encode),
          Effect.withSpan("desktop.ipc.method", { attributes: { channel: method.channel } }),
        ),
  };
};
