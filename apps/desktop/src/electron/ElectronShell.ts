import { MAC_PERMISSION_SETTINGS_URLS } from "../permissions/MacPermission.ts";
import {
  REMOTE_CAPABLE_EDITOR_IDS,
  remoteSchemeForEditor,
  type SystemSettingsPane,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";

// Remote open-in-editor deep links (`vscode://vscode-remote/ssh-remote+…`,
// `zed://ssh/<host>/<path>`, `jetbrains://gateway/ssh/environment?h=…`) must
// reach the OS handler; every other non-web scheme stays blocked.
const SAFE_WEB_PROTOCOLS = new Set(["http:", "https:"]);
const REMOTE_EDITOR_PROTOCOLS = new Set(
  REMOTE_CAPABLE_EDITOR_IDS.flatMap((id) => {
    const scheme = remoteSchemeForEditor(id);
    return scheme === undefined ? [] : [`${scheme}:`];
  }),
);

// Zed's host sits in the first path segment; decode before validating userinfo/delimiters.
const ZED_SSH_PATHNAME = /^\/([^/]+)\/.*$/;
// oxlint-disable-next-line no-control-regex -- intentionally rejecting C0/DEL control chars in SSH hosts.
const SAFE_SSH_HOST = /^(?!-)[^\s\x00-\x1f\x7f@/\\]+$/;
const SAFE_SSH_PORT = /^\d{1,5}$/;

const decodeHostSegment = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

const isSafeSshHost = (raw: string | null): boolean =>
  raw !== null && raw.length > 0 && SAFE_SSH_HOST.test(raw);

const isSafeSshPortParam = (raw: string): boolean => {
  if (!SAFE_SSH_PORT.test(raw)) return false;
  const port = Number.parseInt(raw, 10);
  return port >= 1 && port <= 65535;
};

const isRemoteEditorUrl = (url: URL) => {
  if (
    !REMOTE_EDITOR_PROTOCOLS.has(url.protocol) ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    return false;
  }
  if (url.protocol === "zed:") {
    const match = ZED_SSH_PATHNAME.exec(url.pathname);
    const decodedHost = match ? decodeHostSegment(match[1]!) : null;
    return (
      url.host === "ssh" &&
      decodedHost !== null &&
      !decodedHost.includes(":") &&
      isSafeSshHost(decodedHost)
    );
  }
  if (url.protocol === "jetbrains:") {
    if (url.host !== "gateway" || url.pathname !== "/ssh/environment") {
      return false;
    }
    const hosts = url.searchParams.getAll("h");
    if (hosts.length === 0 || !hosts.every((host) => isSafeSshHost(host))) {
      return false;
    }
    if (url.searchParams.has("u") && !url.searchParams.getAll("u").every((u) => isSafeSshHost(u))) {
      return false;
    }
    if (
      url.searchParams.has("p") &&
      !url.searchParams.getAll("p").every((p) => isSafeSshPortParam(p))
    ) {
      return false;
    }
    return true;
  }
  if (url.host !== "vscode-remote" || !url.pathname.startsWith("/ssh-remote+")) {
    return false;
  }
  const rest = url.pathname.slice("/ssh-remote+".length);
  const slashIndex = rest.indexOf("/");
  const rawHost = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  return isSafeSshHost(decodeHostSegment(rawHost));
};

export function parseSafeExternalUrl(rawUrl: unknown): Option.Option<string> {
  if (typeof rawUrl !== "string") {
    return Option.none();
  }

  try {
    const url = new URL(rawUrl);
    return SAFE_WEB_PROTOCOLS.has(url.protocol) || isRemoteEditorUrl(url)
      ? Option.some(url.href)
      : Option.none();
  } catch {
    return Option.none();
  }
}

export class ElectronShell extends Context.Service<
  ElectronShell,
  {
    readonly openExternal: (rawUrl: unknown) => Effect.Effect<boolean>;
    /** Opens a known System Settings pane by identifier, not by URL. */
    readonly openSystemSettings: (pane: SystemSettingsPane) => Effect.Effect<boolean>;
    readonly copyText: (text: string) => Effect.Effect<void>;
  }
>()("@alstead/desktop/electron/ElectronShell") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = ElectronShell.of({
  openExternal: (rawUrl) =>
    Option.match(parseSafeExternalUrl(rawUrl), {
      onNone: () => Effect.succeed(false),
      onSome: (externalUrl) =>
        Effect.promise(() =>
          Electron.shell.openExternal(externalUrl).then(
            () => true,
            () => false,
          ),
        ),
    }),
  openSystemSettings: (pane) =>
    Effect.promise(() =>
      Electron.shell.openExternal(MAC_PERMISSION_SETTINGS_URLS[pane]).then(
        () => true,
        () => false,
      ),
    ),
  copyText: (text) =>
    Effect.promise(() => Electron.clipboard.writeText(text).catch(() => undefined)),
});

export const layer = Layer.succeed(ElectronShell, make);
