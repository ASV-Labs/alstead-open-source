// @effect-diagnostics nodeBuiltinImport:off - Tests execute the main-world script inside an isolated node:vm context.
import * as NodeVM from "node:vm";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { PASSKEY_CREATE_CHANNEL, PASSKEY_GET_CHANNEL } from "./GuestProtocol.ts";
import {
  PASSKEY_BRIDGE_MAIN_WORLD_KEY,
  createPasskeyBridgeTransport,
  installPasskeyBridge,
} from "./PasskeyBridge.ts";

const base64Url = (bytes: ReadonlyArray<number>) => Buffer.from(bytes).toString("base64url");
const bytesOf = (buffer: ArrayBuffer | null) => (buffer ? [...new Uint8Array(buffer)] : null);

const assertionData = {
  credentialId: base64Url([1, 2, 3]),
  clientDataJSON: base64Url([4]),
  authenticatorData: base64Url([5]),
  signature: base64Url([6, 7]),
  userHandle: base64Url([8]),
  extensions: { prf: { results: { first: base64Url([9]) } } },
};

const attestationData = {
  credentialId: base64Url([1, 2, 3]),
  clientDataJSON: base64Url([4]),
  attestationObject: base64Url([10]),
  authData: base64Url([11]),
  publicKey: base64Url([12]),
  publicKeyAlgorithm: -7,
  transports: [],
  extensions: { credProps: { rk: true } },
};

const creationOptions: PublicKeyCredentialCreationOptions = {
  challenge: new Uint8Array([1]),
  rp: { name: "Example" },
  user: { id: new Uint8Array([2]), name: "alice", displayName: "Alice" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }],
};

interface MainWorldHarness {
  readonly CredentialsContainer: { prototype: CredentialsContainer };
  readonly PublicKeyCredential: typeof PublicKeyCredential;
  readonly AuthenticatorAttestationResponse: typeof AuthenticatorAttestationResponse;
  readonly AuthenticatorAssertionResponse: typeof AuthenticatorAssertionResponse;
  readonly DOMException: typeof DOMException;
  readonly MainTypeError: typeof TypeError;
  readonly credentials: CredentialsContainer;
  readonly nativeCreate: ReturnType<typeof vi.fn>;
  readonly nativeGet: ReturnType<typeof vi.fn>;
  readonly nativeCapabilities: ReturnType<typeof vi.fn>;
}

/**
 * Simulates Electron `contextIsolation: true`:
 * - The preload world runs in the test realm with its own DOM stand-ins.
 * - The page's main world (`worldId: 0`) runs in a fresh `node:vm` context with
 *   independent DOM classes and zero access to preload bindings or `ipcRenderer`.
 * - `contextBridge.exposeInMainWorld` freezes and attaches the exposed API onto
 *   the main-world global.
 * - `webFrame.executeJavaScriptInIsolatedWorld(0, scripts)` evaluates scripts in
 *   the main-world VM context.
 */
const installInIsolatedWorld = async (
  respond: (channel: string, publicKey: unknown) => unknown,
) => {
  const nativeCreate = vi.fn(async () => "native-create");
  const nativeGet = vi.fn(async () => "native-get");
  const nativeCapabilities = vi.fn(async () => ({
    conditionalCreate: true,
    conditionalGet: true,
    relatedOrigins: true,
  }));

  const mainWorldContext = NodeVM.createContext({
    atob,
    btoa,
    DOMException,
    __nativeCreate: nativeCreate,
    __nativeGet: nativeGet,
    __nativeCapabilities: nativeCapabilities,
  });

  NodeVM.runInContext(
    `
    const illegalInvocation = () => {
      throw new TypeError("Illegal invocation");
    };
    class CredentialsContainer {
      create() {
        return __nativeCreate();
      }
      get() {
        return __nativeGet();
      }
    }
    class PublicKeyCredential {
      static getClientCapabilities() {
        return __nativeCapabilities();
      }
      get id() {
        return illegalInvocation();
      }
      get response() {
        return illegalInvocation();
      }
    }
    class AuthenticatorAttestationResponse {
      get clientDataJSON() {
        return illegalInvocation();
      }
    }
    class AuthenticatorAssertionResponse {
      get signature() {
        return illegalInvocation();
      }
    }
    globalThis.CredentialsContainer = CredentialsContainer;
    globalThis.PublicKeyCredential = PublicKeyCredential;
    globalThis.AuthenticatorAttestationResponse = AuthenticatorAttestationResponse;
    globalThis.AuthenticatorAssertionResponse = AuthenticatorAssertionResponse;
    globalThis.MainTypeError = TypeError;
    globalThis.credentials = new CredentialsContainer();
    `,
    mainWorldContext,
  );

  // Separate stand-in in the preload realm to prove the preload world is NOT mutated.
  class PreloadCredentialsContainer {
    create() {
      return "preload-create";
    }
    get() {
      return "preload-get";
    }
  }
  const originalPreloadCreate = PreloadCredentialsContainer.prototype.create;
  const originalPreloadGet = PreloadCredentialsContainer.prototype.get;

  const exposedGlobals = new Map<string, unknown>();
  const exposeInMainWorld = vi.fn((key: string, api: unknown) => {
    const frozenApi = typeof api === "object" && api !== null ? Object.freeze({ ...api }) : api;
    exposedGlobals.set(key, frozenApi);
    Object.defineProperty(mainWorldContext, key, {
      value: frozenApi,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  });

  const executeJavaScriptInIsolatedWorld = vi.fn(
    async (worldId: number, scripts: ReadonlyArray<{ readonly code: string }>) => {
      assert.strictEqual(worldId, 0, "main-world patch must target worldId 0");
      let lastResult: unknown;
      for (const script of scripts) {
        lastResult = NodeVM.runInContext(script.code, mainWorldContext);
      }
      return lastResult;
    },
  );

  const invoke = vi.fn(async (channel: string, publicKey: unknown) => respond(channel, publicKey));

  await installPasskeyBridge({
    contextBridge: { exposeInMainWorld },
    webFrame: { executeJavaScriptInIsolatedWorld },
    invoke,
  });

  const mainWorld = mainWorldContext as unknown as MainWorldHarness;
  return {
    invoke,
    exposeInMainWorld,
    executeJavaScriptInIsolatedWorld,
    exposedGlobals,
    mainWorldContext,
    credentials: mainWorld.credentials,
    nativeCreate,
    nativeGet,
    nativeCapabilities,
    MainPublicKeyCredential: mainWorld.PublicKeyCredential,
    MainAttestationResponse: mainWorld.AuthenticatorAttestationResponse,
    MainAssertionResponse: mainWorld.AuthenticatorAssertionResponse,
    MainTypeError: mainWorld.MainTypeError,
    preloadUnchanged:
      PreloadCredentialsContainer.prototype.create === originalPreloadCreate &&
      PreloadCredentialsContainer.prototype.get === originalPreloadGet,
  };
};

describe("installPasskeyBridge (contextIsolation: true)", () => {
  it("exposes only narrow create/get methods via contextBridge without leaking ipcRenderer", async () => {
    const {
      exposeInMainWorld,
      executeJavaScriptInIsolatedWorld,
      exposedGlobals,
      mainWorldContext,
      preloadUnchanged,
    } = await installInIsolatedWorld(() => ({ success: true, data: assertionData }));

    assert.isTrue(preloadUnchanged);
    assert.strictEqual(exposeInMainWorld.mock.calls.length, 1);
    assert.strictEqual(executeJavaScriptInIsolatedWorld.mock.calls.length, 1);
    assert.deepStrictEqual([...exposedGlobals.keys()], [PASSKEY_BRIDGE_MAIN_WORLD_KEY]);

    const exposed = exposedGlobals.get(PASSKEY_BRIDGE_MAIN_WORLD_KEY) as Record<string, unknown>;
    assert.deepStrictEqual(Object.keys(exposed).toSorted(), ["create", "get"]);
    assert.strictEqual(typeof exposed.create, "function");
    assert.strictEqual(typeof exposed.get, "function");
    assert.isUndefined(exposed.ipcRenderer);
    assert.isUndefined(exposed.invoke);
    assert.isUndefined((mainWorldContext as Record<string, unknown>).ipcRenderer);
  });

  it("serves passkey sign-in across contextIsolation with a credential pages can verify", async () => {
    const { invoke, credentials, MainPublicKeyCredential, MainAssertionResponse } =
      await installInIsolatedWorld(() => ({
        success: true,
        data: assertionData,
      }));
    const challenge = new Uint8Array([0, 1, 2, 3]).subarray(1);

    const credential = (await credentials.get({
      publicKey: {
        challenge,
        rpId: "example.com",
        allowCredentials: [{ type: "public-key", id: new Uint8Array([1, 2, 3]) }],
        // Unknown members the page adds must not break contextBridge/IPC cloning.
        extensions: { onHint: () => {} } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential;

    assert.deepStrictEqual(invoke.mock.calls[0], [
      PASSKEY_GET_CHANNEL,
      {
        challenge: new Uint8Array([1, 2, 3]),
        rpId: "example.com",
        allowCredentials: [{ type: "public-key", id: new Uint8Array([1, 2, 3]) }],
        extensions: {},
      },
    ]);
    const response = credential.response as AuthenticatorAssertionResponse;
    assert.instanceOf(credential, MainPublicKeyCredential);
    assert.instanceOf(response, MainAssertionResponse);
    assert.strictEqual(credential.id, assertionData.credentialId);
    assert.deepStrictEqual(bytesOf(credential.rawId), [1, 2, 3]);
    assert.deepStrictEqual(bytesOf(response.signature), [6, 7]);
    assert.deepStrictEqual(bytesOf(response.userHandle), [8]);
    assert.deepStrictEqual(
      bytesOf(credential.getClientExtensionResults().prf?.results?.first as ArrayBuffer),
      [9],
    );
    assert.deepStrictEqual(credential.toJSON(), {
      id: assertionData.credentialId,
      rawId: assertionData.credentialId,
      type: "public-key",
      response: {
        clientDataJSON: assertionData.clientDataJSON,
        authenticatorData: assertionData.authenticatorData,
        signature: assertionData.signature,
        userHandle: assertionData.userHandle,
      },
      clientExtensionResults: { prf: { results: { first: base64Url([9]) } } },
    });
  });

  it("returns registrations with their attestation and public key", async () => {
    const { invoke, credentials, MainAttestationResponse } = await installInIsolatedWorld(() => ({
      success: true,
      data: attestationData,
    }));

    const credential = (await credentials.create({
      publicKey: creationOptions,
    })) as PublicKeyCredential;

    assert.strictEqual(invoke.mock.calls[0]?.[0], PASSKEY_CREATE_CHANNEL);
    const response = credential.response as AuthenticatorAttestationResponse;
    assert.instanceOf(response, MainAttestationResponse);
    assert.isNull(credential.authenticatorAttachment);
    assert.deepStrictEqual(bytesOf(response.attestationObject), [10]);
    assert.deepStrictEqual(bytesOf(response.getAuthenticatorData()), [11]);
    assert.deepStrictEqual(bytesOf(response.getPublicKey()), [12]);
    assert.strictEqual(response.getPublicKeyAlgorithm(), -7);
    assert.deepStrictEqual(credential.getClientExtensionResults(), { credProps: { rk: true } });
    assert.deepStrictEqual(credential.toJSON(), {
      id: attestationData.credentialId,
      rawId: attestationData.credentialId,
      type: "public-key",
      response: {
        clientDataJSON: attestationData.clientDataJSON,
        attestationObject: attestationData.attestationObject,
        authenticatorData: attestationData.authData,
        transports: [],
        publicKey: attestationData.publicKey,
        publicKeyAlgorithm: -7,
      },
      clientExtensionResults: { credProps: { rk: true } },
    });
  });

  it("leaves autofill and non-passkey requests to Chromium and patches capabilities", async () => {
    const { invoke, credentials, nativeCreate, nativeGet, MainPublicKeyCredential } =
      await installInIsolatedWorld(() => ({
        success: true,
        data: assertionData,
      }));

    await credentials.get({
      mediation: "conditional",
      publicKey: { challenge: new Uint8Array([1]) },
    });
    await credentials.get({ password: true } as CredentialRequestOptions);
    // Conditional create upgrades a password sign-in silently; no modal sheet.
    const upgrade = { mediation: "conditional", publicKey: creationOptions } as const;
    await credentials.create(upgrade);
    await credentials.create({ password: {} } as CredentialCreationOptions);
    assert.strictEqual(invoke.mock.calls.length, 0);
    assert.strictEqual(nativeGet.mock.calls.length, 2);
    assert.strictEqual(nativeCreate.mock.calls.length, 2);
    assert.isFalse(await MainPublicKeyCredential.isConditionalMediationAvailable());
    assert.isTrue(await MainPublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
    assert.deepStrictEqual(await MainPublicKeyCredential.getClientCapabilities(), {
      conditionalCreate: false,
      conditionalGet: false,
      relatedOrigins: true,
      hybridTransport: true,
      passkeyPlatformAuthenticator: true,
      userVerifyingPlatformAuthenticator: true,
    });
  });

  it("rejects with the WebAuthn error the ceremony ended with", async () => {
    const { credentials, MainTypeError } = await installInIsolatedWorld((channel) => ({
      success: false,
      error: channel === PASSKEY_CREATE_CHANNEL ? "InvalidStateError" : "TypeError",
    }));
    const created = await credentials
      .create({ publicKey: creationOptions })
      .catch((error: unknown) => error);
    assert.instanceOf(created, DOMException);
    assert.strictEqual((created as DOMException).name, "InvalidStateError");
    const fetched = await credentials
      .get({ publicKey: { challenge: new Uint8Array([1]) } })
      .catch((error: unknown) => error);
    assert.instanceOf(fetched, MainTypeError);
  });

  it("refuses when the main process has no handler without leaking IPC error details", async () => {
    const { credentials } = await installInIsolatedWorld(() => {
      throw new Error("Error invoking remote method 'preview:passkey-get': No handler registered");
    });

    const error = await credentials
      .get({ publicKey: { challenge: new Uint8Array([1]) } })
      .catch((caught: unknown) => caught);
    assert.instanceOf(error, DOMException);
    assert.strictEqual((error as DOMException).name, "NotAllowedError");
    assert.notInclude((error as DOMException).message, "preview:passkey-get");
  });

  it("rejects as soon as the page aborts, without waiting on the system sheet", async () => {
    const { credentials } = await installInIsolatedWorld(() => new Promise(() => {}));
    const controller = new AbortController();

    const pending = credentials
      .get({ publicKey: { challenge: new Uint8Array([1]) }, signal: controller.signal })
      .catch((error: unknown) => error);
    controller.abort();

    const error = await pending;
    assert.instanceOf(error, DOMException);
    assert.strictEqual((error as DOMException).name, "AbortError");
  });

  it("validates untrusted arguments and cyclic graphs at the preload transport boundary", async () => {
    const invoke = vi.fn(async () => ({ success: true, data: assertionData }));
    const transport = createPasskeyBridgeTransport(invoke);

    assert.deepStrictEqual(await transport.get(null), { success: false, error: "TypeError" });
    assert.deepStrictEqual(await transport.create("not-an-object"), {
      success: false,
      error: "TypeError",
    });
    assert.deepStrictEqual(await transport.get([1, 2, 3]), { success: false, error: "TypeError" });
    assert.strictEqual(invoke.mock.calls.length, 0);

    const cyclic: Record<string, unknown> = { rpId: "example.com" };
    cyclic.self = cyclic;
    const result = await transport.get(cyclic);
    assert.deepStrictEqual(result, { success: true, data: assertionData });
    assert.deepStrictEqual(invoke.mock.calls[0], [PASSKEY_GET_CHANNEL, { rpId: "example.com" }]);
  });
});
