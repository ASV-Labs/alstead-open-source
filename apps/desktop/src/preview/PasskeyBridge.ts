import type { ContextBridge, WebFrame } from "electron";
import type { CreateCredentialResult, GetCredentialResult } from "electron-webauthn";

import { PASSKEY_CREATE_CHANNEL, PASSKEY_GET_CHANNEL } from "./GuestProtocol.ts";

/** What the main process answers a guest passkey ceremony with. */
export type PasskeyCeremonyResult =
  | Extract<CreateCredentialResult, { success: true }>
  | Extract<GetCredentialResult, { success: true }>
  | { readonly success: false; readonly error: string };

type PasskeyChannel = typeof PASSKEY_CREATE_CHANNEL | typeof PASSKEY_GET_CHANNEL;
// Credential Management Level 1 added `mediation` to creation requests.
type CreationOptions = CredentialCreationOptions & {
  readonly mediation?: CredentialMediationRequirement;
};
type InvokePasskeyCeremony = (channel: PasskeyChannel, publicKey: unknown) => Promise<unknown>;

/** Main-world `window` key exposing the narrow passkey transport via `contextBridge`. */
export const PASSKEY_BRIDGE_MAIN_WORLD_KEY = "__alsteadPasskeyBridge";

/** Narrow main-world bridge surface exposed by the isolated preload. */
export interface PasskeyBridgeTransport {
  readonly create: (publicKey: unknown) => Promise<PasskeyCeremonyResult>;
  readonly get: (publicKey: unknown) => Promise<PasskeyCeremonyResult>;
}

/** Electron preload APIs used to install the passkey bridge across `contextIsolation`. */
export interface PasskeyBridgeContext {
  readonly contextBridge: Pick<ContextBridge, "exposeInMainWorld">;
  readonly webFrame: Pick<WebFrame, "executeJavaScriptInIsolatedWorld">;
  readonly invoke: InvokePasskeyCeremony;
  readonly bridgeKey?: string;
}

const isArrayBufferLike = (value: unknown): value is ArrayBuffer =>
  value instanceof ArrayBuffer || Object.prototype.toString.call(value) === "[object ArrayBuffer]";

/**
 * Copies request options into plain IPC-cloneable data. Chromium ignores
 * members it does not know, so functions and other uncloneable values drop out
 * here instead of failing the whole ceremony. Tracks active ancestors so cyclic
 * graphs from untrusted pages cannot overflow the preload stack.
 */
const toCloneable = (value: unknown, seen = new WeakSet<object>()): unknown => {
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (isArrayBufferLike(value)) return ArrayBuffer.prototype.slice.call(value, 0);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => toCloneable(item, seen));
      }
      return Object.fromEntries(
        Object.entries(value).flatMap(([key, member]) => {
          if (typeof member === "function" || typeof member === "symbol" || member === undefined) {
            return [];
          }
          const cloned = toCloneable(member, seen);
          return cloned === undefined ? [] : [[key, cloned]];
        }),
      );
    } finally {
      seen.delete(value);
    }
  }
  return value;
};

const isPasskeyCeremonyResult = (value: unknown): value is PasskeyCeremonyResult => {
  if (typeof value !== "object" || value === null || !("success" in value)) {
    return false;
  }
  const candidate = value as {
    readonly success?: unknown;
    readonly data?: unknown;
    readonly error?: unknown;
  };
  if (candidate.success === true) {
    return typeof candidate.data === "object" && candidate.data !== null;
  }
  if (candidate.success === false) {
    return typeof candidate.error === "string";
  }
  return false;
};

/**
 * Builds the narrow `{ create, get }` transport exposed to the page's main world
 * via `contextBridge.exposeInMainWorld`. Channels are fixed in preload closure
 * scope (never caller-controlled), arguments are validated and sanitized before
 * IPC, and raw Electron IPC error details never cross back into the page.
 */
export const createPasskeyBridgeTransport = (
  invoke: InvokePasskeyCeremony,
): PasskeyBridgeTransport => {
  const dispatch = async (
    channel: PasskeyChannel,
    publicKey: unknown,
  ): Promise<PasskeyCeremonyResult> => {
    if (typeof publicKey !== "object" || publicKey === null || Array.isArray(publicKey)) {
      return { success: false, error: "TypeError" };
    }
    const sanitized = toCloneable(publicKey);
    if (typeof sanitized !== "object" || sanitized === null || Array.isArray(sanitized)) {
      return { success: false, error: "TypeError" };
    }
    try {
      const value = await invoke(channel, sanitized);
      return isPasskeyCeremonyResult(value) ? value : { success: false, error: "NotAllowedError" };
    } catch {
      // No handler yet (or any more) for this guest: answer like a refusal without
      // leaking internal Electron IPC error strings to the page.
      return { success: false, error: "NotAllowedError" };
    }
  };
  return {
    create: (publicKey) => dispatch(PASSKEY_CREATE_CHANNEL, publicKey),
    get: (publicKey) => dispatch(PASSKEY_GET_CHANNEL, publicKey),
  };
};

/**
 * Patches `CredentialsContainer.prototype` and `PublicKeyCredential` inside the
 * page's main world (`worldId: 0`), delegating ceremonies exclusively to the
 * narrow `{ create, get }` bridge exposed via `contextBridge.exposeInMainWorld`.
 *
 * IMPORTANT: Serialized with `.toString()` and evaluated in world 0 via
 * `webFrame.executeJavaScriptInIsolatedWorld`. Must remain strictly
 * self-contained with zero references to outer module bindings.
 */
export function installPasskeyBridgeInMainWorld(bridgeKey: string): void {
  // Insecure contexts have no WebAuthn to bridge.
  if (typeof CredentialsContainer === "undefined" || typeof PublicKeyCredential === "undefined") {
    return;
  }

  const exposed = (globalThis as Record<string, unknown>)[bridgeKey] as
    | {
        readonly create?: (publicKey: unknown) => Promise<PasskeyCeremonyResult>;
        readonly get?: (publicKey: unknown) => Promise<PasskeyCeremonyResult>;
      }
    | undefined;
  if (!exposed || typeof exposed.create !== "function" || typeof exposed.get !== "function") {
    return;
  }

  const bridgeCreate = exposed.create.bind(exposed);
  const bridgeGet = exposed.get.bind(exposed);

  const NOT_ALLOWED_MESSAGE =
    "The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.";
  const DOM_EXCEPTION_NAMES = new Set([
    "AbortError",
    "InvalidStateError",
    "NotAllowedError",
    "NotSupportedError",
    "SecurityError",
  ]);

  const objectCreate = Object.create;
  const objectDefineProperty = Object.defineProperty;
  const objectEntries = Object.entries;
  const objectFromEntries = Object.fromEntries;
  const objectToString = Object.prototype.toString;
  const reflectApply = Reflect.apply;
  const arrayBufferSlice = ArrayBuffer.prototype.slice;
  const publicKeyCredentialProto = PublicKeyCredential.prototype;
  const attestationResponseProto =
    typeof AuthenticatorAttestationResponse === "undefined"
      ? Object.prototype
      : AuthenticatorAttestationResponse.prototype;
  const assertionResponseProto =
    typeof AuthenticatorAssertionResponse === "undefined"
      ? Object.prototype
      : AuthenticatorAssertionResponse.prototype;

  const isBuffer = (value: unknown): value is ArrayBuffer =>
    value instanceof ArrayBuffer || objectToString.call(value) === "[object ArrayBuffer]";

  const fromBase64Url = (value: string) => {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0)).buffer;
  };

  const toBase64Url = (buffer: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(buffer)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/u, "");

  const ceremonyError = (name: string) =>
    name === "TypeError"
      ? new TypeError("The passkey request options are invalid.")
      : new DOMException(
          NOT_ALLOWED_MESSAGE,
          DOM_EXCEPTION_NAMES.has(name) ? name : "NotAllowedError",
        );

  const cloneForBridge = (value: unknown, seen = new WeakSet<object>()): unknown => {
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    if (isBuffer(value)) return arrayBufferSlice.call(value, 0);
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    }
    if (typeof value === "object" && value !== null) {
      if (seen.has(value)) return undefined;
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          return value.map((item) => cloneForBridge(item, seen));
        }
        return objectFromEntries(
          objectEntries(value).flatMap(([key, member]) => {
            if (
              typeof member === "function" ||
              typeof member === "symbol" ||
              member === undefined
            ) {
              return [];
            }
            const cloned = cloneForBridge(member, seen);
            return cloned === undefined ? [] : [[key, cloned]];
          }),
        );
      } finally {
        seen.delete(value);
      }
    }
    return value;
  };

  // The objects below borrow the native prototypes so `instanceof` checks pass.
  // Their own properties shadow the native getters, which only work on objects
  // Chromium created itself.
  const withValues = <T extends object>(target: T, values: Record<string, unknown>) => {
    for (const [key, value] of objectEntries(values)) {
      objectDefineProperty(target, key, { value, enumerable: true, configurable: true });
    }
    return target;
  };

  const prfOutputs = (prf: {
    readonly enabled?: boolean;
    readonly results?: { readonly first?: string; readonly second?: string };
  }): AuthenticationExtensionsPRFOutputs => {
    const first = prf.results?.first;
    const second = prf.results?.second;
    return {
      ...(prf.enabled === undefined ? {} : { enabled: prf.enabled }),
      ...(first === undefined
        ? {}
        : {
            results: {
              first: fromBase64Url(first),
              ...(second === undefined ? {} : { second: fromBase64Url(second) }),
            },
          }),
    };
  };

  const extensionResultsJson = (results: AuthenticationExtensionsClientOutputs) =>
    JSON.parse(
      JSON.stringify(results, (_key, value: unknown) =>
        isBuffer(value) ? toBase64Url(value) : value,
      ),
    ) as unknown;

  const makeCredential = (input: {
    readonly id: string;
    readonly authenticatorAttachment: AuthenticatorAttachment | null;
    readonly response: AuthenticatorResponse;
    readonly responseJson: Record<string, unknown>;
    readonly extensionResults: AuthenticationExtensionsClientOutputs;
  }) =>
    withValues(objectCreate(publicKeyCredentialProto) as PublicKeyCredential, {
      id: input.id,
      rawId: fromBase64Url(input.id),
      type: "public-key",
      authenticatorAttachment: input.authenticatorAttachment,
      response: input.response,
      getClientExtensionResults: () => input.extensionResults,
      toJSON: () => ({
        id: input.id,
        rawId: input.id,
        type: "public-key",
        ...(input.authenticatorAttachment === null
          ? {}
          : { authenticatorAttachment: input.authenticatorAttachment }),
        response: input.responseJson,
        clientExtensionResults: extensionResultsJson(input.extensionResults),
      }),
    });

  const credentialFromCreateResult = (
    data: Extract<CreateCredentialResult, { success: true }>["data"],
  ) => {
    const transports = [...data.transports];
    const publicKey = data.publicKey.length > 0 ? data.publicKey : null;
    const extensionResults: AuthenticationExtensionsClientOutputs = {
      ...(data.extensions.credProps ? { credProps: { ...data.extensions.credProps } } : {}),
      ...(data.extensions.prf ? { prf: prfOutputs(data.extensions.prf) } : {}),
      ...(data.extensions.largeBlob ? { largeBlob: { ...data.extensions.largeBlob } } : {}),
    };
    return makeCredential({
      id: data.credentialId,
      // The native layer cannot tell a synced passkey from a security key.
      authenticatorAttachment: null,
      response: withValues(
        objectCreate(attestationResponseProto) as AuthenticatorAttestationResponse,
        {
          clientDataJSON: fromBase64Url(data.clientDataJSON),
          attestationObject: fromBase64Url(data.attestationObject),
          getTransports: () => [...transports],
          getAuthenticatorData: () => fromBase64Url(data.authData),
          getPublicKey: () => (publicKey === null ? null : fromBase64Url(publicKey)),
          getPublicKeyAlgorithm: () => data.publicKeyAlgorithm,
        },
      ),
      responseJson: {
        clientDataJSON: data.clientDataJSON,
        attestationObject: data.attestationObject,
        authenticatorData: data.authData,
        transports,
        ...(publicKey === null ? {} : { publicKey }),
        publicKeyAlgorithm: data.publicKeyAlgorithm,
      },
      extensionResults,
    });
  };

  const credentialFromGetResult = (
    data: Extract<GetCredentialResult, { success: true }>["data"],
  ) => {
    const userHandle = data.userHandle.length > 0 ? data.userHandle : null;
    const { prf, largeBlob } = data.extensions ?? {};
    const extensionResults: AuthenticationExtensionsClientOutputs = {
      ...(prf ? { prf: prfOutputs(prf) } : {}),
      ...(largeBlob
        ? {
            largeBlob: {
              ...(largeBlob.blob === undefined ? {} : { blob: fromBase64Url(largeBlob.blob) }),
              ...(largeBlob.written === undefined ? {} : { written: largeBlob.written }),
            },
          }
        : {}),
    };
    return makeCredential({
      id: data.credentialId,
      authenticatorAttachment: null,
      response: withValues(objectCreate(assertionResponseProto) as AuthenticatorAssertionResponse, {
        clientDataJSON: fromBase64Url(data.clientDataJSON),
        authenticatorData: fromBase64Url(data.authenticatorData),
        signature: fromBase64Url(data.signature),
        userHandle: userHandle === null ? null : fromBase64Url(userHandle),
      }),
      responseJson: {
        clientDataJSON: data.clientDataJSON,
        authenticatorData: data.authenticatorData,
        signature: data.signature,
        ...(userHandle === null ? {} : { userHandle }),
      },
      extensionResults,
    });
  };

  const abortReason = (signal: AbortSignal) =>
    signal.reason ?? new DOMException("The operation was aborted.", "AbortError");

  const run = async (
    method: (publicKey: unknown) => Promise<PasskeyCeremonyResult>,
    publicKey: unknown,
    signal: AbortSignal | undefined,
  ): Promise<PublicKeyCredential> => {
    if (signal?.aborted) throw abortReason(signal);
    const ceremony = Promise.resolve()
      .then(() => method(cloneForBridge(publicKey)))
      .then(
        (value) => {
          if (typeof value !== "object" || value === null || !("success" in value)) {
            throw ceremonyError("NotAllowedError");
          }
          const result = value as PasskeyCeremonyResult;
          if (!result.success) throw ceremonyError(result.error);
          return "attestationObject" in result.data
            ? credentialFromCreateResult(result.data)
            : credentialFromGetResult(result.data);
        },
        // No handler yet (or any more) for this guest: answer like a refusal.
        (error: unknown) => {
          throw error instanceof DOMException || error instanceof TypeError
            ? error
            : ceremonyError("NotAllowedError");
        },
      );
    if (!signal) return ceremony;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortReason(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      ceremony.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  };

  const container = CredentialsContainer.prototype;
  const nativeCreate = container.create;
  const nativeGet = container.get;
  const define = (target: object, key: string, value: unknown) =>
    objectDefineProperty(target, key, { value, configurable: true, writable: true });

  define(
    container,
    "create",
    function create(this: CredentialsContainer, options?: CreationOptions) {
      return options?.publicKey && options.mediation !== "conditional"
        ? run(bridgeCreate, options.publicKey, options.signal)
        : reflectApply(nativeCreate, this, [options]);
    },
  );
  define(
    container,
    "get",
    function get(this: CredentialsContainer, options?: CredentialRequestOptions) {
      return options?.publicKey && options.mediation !== "conditional"
        ? run(bridgeGet, options.publicKey, options.signal)
        : reflectApply(nativeGet, this, [options]);
    },
  );

  define(PublicKeyCredential, "isUserVerifyingPlatformAuthenticatorAvailable", async () => true);
  define(PublicKeyCredential, "isConditionalMediationAvailable", async () => false);
  const nativeCapabilities = PublicKeyCredential.getClientCapabilities;
  if (typeof nativeCapabilities === "function") {
    define(PublicKeyCredential, "getClientCapabilities", async () => ({
      ...(await reflectApply(nativeCapabilities, PublicKeyCredential, [])),
      conditionalCreate: false,
      conditionalGet: false,
      hybridTransport: true,
      passkeyPlatformAuthenticator: true,
      userVerifyingPlatformAuthenticator: true,
    }));
  }
}

/** Builds the self-contained script evaluated in the page's main world (`worldId: 0`). */
export const buildPasskeyBridgeMainWorldScript = (
  bridgeKey: string = PASSKEY_BRIDGE_MAIN_WORLD_KEY,
): string => `(${installPasskeyBridgeInMainWorld.toString()})(${JSON.stringify(bridgeKey)});`;

/**
 * Routes a preview guest page's WebAuthn ceremonies to the system passkey sheet
 * through the main process, which supplies the frame's real origin.
 *
 * Works with Electron `contextIsolation: true`, `sandbox: true`, and
 * `nodeIntegration: false`: exposes a narrow, strictly validated `{ create, get }`
 * transport via `contextBridge.exposeInMainWorld` (never exposing raw
 * `ipcRenderer` or arbitrary IPC channels) and injects the main-world
 * `CredentialsContainer` / `PublicKeyCredential` patch into world 0 via
 * `webFrame.executeJavaScriptInIsolatedWorld` before any page script runs.
 * Conditional (autofill and automatic upgrade) requests stay native: the system
 * sheet is modal and must not open on its own.
 */
export function installPasskeyBridge({
  contextBridge,
  webFrame,
  invoke,
  bridgeKey = PASSKEY_BRIDGE_MAIN_WORLD_KEY,
}: PasskeyBridgeContext): Promise<unknown> {
  contextBridge.exposeInMainWorld(bridgeKey, createPasskeyBridgeTransport(invoke));
  return Promise.resolve(
    webFrame.executeJavaScriptInIsolatedWorld(0, [
      { code: buildPasskeyBridgeMainWorldScript(bridgeKey) },
    ]),
  ).catch(() => undefined);
}
