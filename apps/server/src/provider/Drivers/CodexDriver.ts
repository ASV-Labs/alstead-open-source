/**
 * CodexDriver — first concrete `ProviderDriver` in the new per-instance model.
 *
 * A driver is a plain value (not a Context.Service) whose `create()` returns
 * one `ProviderInstance` bundling:
 *   - `snapshot`   — the live `ManagedServerProvider` for this instance;
 *   - `adapter`    — the Codex session/turn/approval runtime;
 *   - `textGeneration` — commit/PR/branch/title generation via `codex exec`.
 *
 * Each call to `create()` captures the `codexConfig` argument in closures
 * owned by the returned instance. Two instances created with different
 * `homePath`s (e.g. `codex_personal` + `codex_work`) therefore run with
 * fully independent Codex app-server processes and `CODEX_HOME`
 * environments — no shared mutable state.
 *
 * Resource lifecycle: `create()` runs in a scope handed in by the registry.
 * Closing that scope releases the adapter's child processes, the managed
 * snapshot's refresh fibre, and the text-generation binaries' transient
 * scratch files. The registry uses this to tear down an instance when its
 * `providerInstances` entry disappears or its config changes.
 *
 * @module provider/Drivers/CodexDriver
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { CodexSettings, ProviderDriverKind } from "@alstead/contracts";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderLatestVersions from "@alstead/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@alstead/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@alstead/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@alstead/provider-core/server/ProviderEventLoggers";
import {
  createCodexAdapterV2,
  type CodexAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkCodexProviderStatus,
  makePendingCodexProvider,
  probeCodexSkillsForCwd,
  withCodexAppServerClient,
} from "../CodexProvider.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import { makeCodexGatewaySource, withCodexGatewayStatus } from "../codexGateway.ts";
import { makeManagedServerProvider } from "@alstead/provider-core/server/managedProvider";
import * as ModelCatalog from "@alstead/provider-core/server/ModelCatalog";
import { applyCodexModelCatalog } from "../codexModelCatalog.ts";
import type { ProviderDriver, ProviderInstance } from "@alstead/provider-core/server/driver";
import { withInstanceIdentity } from "@alstead/provider-core/server/instanceIdentity";
import {
  mergeProviderInstanceEnvironment,
  providerEnvAllowlistForDriver,
} from "@alstead/provider-core/server/instanceEnvironment";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@alstead/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@alstead/provider-core/server/snapshotSettings";
import {
  codexContinuationIdentity,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
} from "./CodexHomeLayout.ts";
import { makeManagedCodexProvider } from "./CodexManagedProvider.ts";
import { codexUsageReader } from "./codexUsage.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as HostProcess from "@alstead/shared/HostProcess";
import { resolveCommandPath } from "@alstead/shared/shell";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DRIVER_KIND = ProviderDriverKind.make("codex");
// The standalone installer lays out `<CODEX_HOME>/packages/standalone/…`;
// CODEX_HOME is not always `~/.codex`.
function isCodexStandaloneCommandPath(commandPath: string): boolean {
  return normalizeCommandPath(commandPath).includes("/packages/standalone/");
}

/**
 * `codex update` replaces the standalone tree under `CODEX_HOME`. That tree
 * lives in the shared home even when an auth-overlay shadow home is in use
 * (the overlay only carries auth and a few local entries), so the updater
 * runs against `sharedHomePath` rather than the instance's effective home.
 */
function makeCodexMaintenanceResolver(sharedHomePath: string) {
  return makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER_KIND,
    npmPackageName: "@openai/codex",
    nativeUpdate: {
      args: ["update"],
      isCommandPath: isCodexStandaloneCommandPath,
      env: { CODEX_HOME: sharedHomePath },
    },
  });
}

/**
 * Services the driver needs to materialize an instance. Surfaced as the
 * driver's `R` so the registry layer aggregates these across every
 * registered driver and the runtime satisfies them once.
 */
export type CodexDriverEnv =
  | CodexAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | Crypto.Crypto
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig
  | ServerSecretStore.ServerSecretStore
  | ServerEnvironment.ServerEnvironmentIdentity
  | CodexInstallation.CodexInstallation;

export const CodexDriver: ProviderDriver<CodexSettings, CodexDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Codex",
    supportsMultipleInstances: true,
  },
  configSchema: CodexSettings,
  defaultConfig: (): CodexSettings => decodeCodexSettings({}),
  usage: codexUsageReader,
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      if (config.setupMode === "managed")
        return yield* makeManagedCodexProvider({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config,
        });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const httpClient = yield* HttpClient.HttpClient;
      const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      const modelCatalog = yield* ModelCatalog.ModelCatalog;
      const currentCatalog = modelCatalog.current(DRIVER_KIND);
      const processEnv = yield* mergeProviderInstanceEnvironment(environment, undefined, {
        allowlist: providerEnvAllowlistForDriver(DRIVER_KIND),
      });
      const homeLayout = yield* resolveCodexHomeLayout(config);
      const continuationIdentity = codexContinuationIdentity(homeLayout);
      const stampIdentity = withInstanceIdentity({
        instanceId,
        driverKind: DRIVER_KIND,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      yield* materializeCodexShadowHome(homeLayout).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: cause.message,
              cause,
            }),
        ),
      );
      const hostPlatform = yield* HostProcess.Platform;
      const homeDir = yield* HostProcess.HomeDirectory;
      const expandedBinaryPath = expandHomePath(config.binaryPath, homeDir);
      const isDefaultCodexBinary =
        expandedBinaryPath === "codex" || expandedBinaryPath.toLowerCase() === "codex.exe";
      const codexInstallationOption = yield* Effect.serviceOption(
        CodexInstallation.CodexInstallation,
      );
      let resolvedBinaryPath = expandedBinaryPath;
      if (isDefaultCodexBinary) {
        const isRealNonEmptyFile = (filePath: string): boolean => {
          try {
            const st = NodeFS.statSync(filePath);
            return st.isFile() && st.size > 0;
          } catch {
            return false;
          }
        };
        const compareStorePackageNamesDesc = (a: string, b: string): number => {
          const verA = (a.split("_")[1] ?? "").split(".").map((n) => Number.parseInt(n, 10) || 0);
          const verB = (b.split("_")[1] ?? "").split(".").map((n) => Number.parseInt(n, 10) || 0);
          const len = Math.max(verA.length, verB.length);
          for (let i = 0; i < len; i += 1) {
            const diff = (verB[i] ?? 0) - (verA[i] ?? 0);
            if (diff !== 0) return diff;
          }
          return b.localeCompare(a);
        };
        const pathResolved = yield* resolveCommandPath(expandedBinaryPath, {
          env: processEnv,
        }).pipe(Effect.option);
        const pathIsUsable =
          Option.isSome(pathResolved) &&
          (hostPlatform !== "win32" ||
            (!/\\Microsoft\\WindowsApps\\/i.test(pathResolved.value) &&
              isRealNonEmptyFile(pathResolved.value)));
        if (!pathIsUsable) {
          let discoveredOffPath: string | undefined;
          // 1. Check real non-alias Windows user/program paths first.
          if (hostPlatform === "win32") {
            const winCandidates: Array<string> = [
              NodePath.win32.join(homeDir, ".local", "bin", "codex.exe"),
              ...(processEnv.LOCALAPPDATA
                ? [
                    NodePath.win32.join(
                      processEnv.LOCALAPPDATA,
                      "Programs",
                      "OpenAI",
                      "Codex",
                      "bin",
                      "codex.exe",
                    ),
                  ]
                : []),
            ];
            for (const candidate of winCandidates) {
              if (isRealNonEmptyFile(candidate)) {
                discoveredOffPath = candidate;
                break;
              }
            }
          }
          // 2. Check Workshop's managed Codex install next.
          if (discoveredOffPath === undefined && Option.isSome(codexInstallationOption)) {
            const managed = yield* codexInstallationOption.value.resolve().pipe(Effect.option);
            if (Option.isSome(managed)) {
              discoveredOffPath = managed.value.executablePath;
            }
          }
          // 3. On Windows, probe Microsoft Store OpenAI.Codex package (`app\resources\codex.exe`)
          //    with numeric version sorting and async PowerShell fallback (never 0-byte WindowsApps alias).
          if (discoveredOffPath === undefined && hostPlatform === "win32") {
            const programFiles = processEnv.ProgramFiles ?? "C:\\Program Files";
            const windowsAppsDir = NodePath.win32.join(programFiles, "WindowsApps");
            try {
              const entries = NodeFS.readdirSync(windowsAppsDir);
              const storeDirs = entries
                .filter((name) => /^OpenAI\.Codex_/i.test(name))
                .toSorted(compareStorePackageNamesDesc);
              for (const dir of storeDirs) {
                const candidate = NodePath.win32.join(
                  windowsAppsDir,
                  dir,
                  "app",
                  "resources",
                  "codex.exe",
                );
                if (isRealNonEmptyFile(candidate)) {
                  discoveredOffPath = candidate;
                  break;
                }
              }
            } catch {
              const sysRoot = processEnv.SystemRoot ?? "C:\\Windows";
              const psExe = NodePath.win32.join(
                sysRoot,
                "System32",
                "WindowsPowerShell",
                "v1.0",
                "powershell.exe",
              );
              const installLocation = yield* Effect.promise(
                () =>
                  new Promise<string | undefined>((resolve) => {
                    NodeChildProcess.execFile(
                      psExe,
                      [
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "(Get-AppxPackage -Name OpenAI.Codex | Sort-Object { [version]$_.Version } -Descending | Select-Object -First 1 -ExpandProperty InstallLocation)",
                      ],
                      { encoding: "utf8", timeout: 3_000, windowsHide: true },
                      (err, stdout) => {
                        if (err || !stdout) {
                          resolve(undefined);
                          return;
                        }
                        const lastLine = stdout
                          .split(/\r?\n/)
                          .map((line) => line.trim())
                          .filter((line) => line.length > 0)
                          .at(-1);
                        resolve(lastLine);
                      },
                    );
                  }),
              );
              if (installLocation) {
                const candidate = NodePath.win32.join(
                  installLocation,
                  "app",
                  "resources",
                  "codex.exe",
                );
                if (isRealNonEmptyFile(candidate)) {
                  discoveredOffPath = candidate;
                }
              }
            }
          }
          if (discoveredOffPath !== undefined) {
            resolvedBinaryPath = discoveredOffPath;
          }
        }
      }
      const effectiveConfig = {
        ...config,
        enabled,
        binaryPath: resolvedBinaryPath,
        homePath: homeLayout.effectiveHomePath ?? "",
      } satisfies CodexSettings;
      const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
        resolveProviderMaintenanceCapabilitiesEffect(
          makeCodexMaintenanceResolver(homeLayout.sharedHomePath),
          {
            binaryPath: effectiveConfig.binaryPath,
            env: processEnv,
          },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
        ),
      );

      const orchestrationAdapter = yield* createCodexAdapterV2(
        {
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: {
            ...config,
            binaryPath: resolvedBinaryPath,
          },
        },
        {
          onUsageLimits: (update) => snapshot.applyUsageLimits(update),
          codexVersion: Effect.suspend(() => snapshot.getSnapshot).pipe(
            Effect.map((provider) => provider.version ?? undefined),
          ),
        },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: "Failed to build Codex orchestration adapter.",
              cause,
            }),
        ),
      );

      // Build a managed snapshot whose settings never change — mutations come
      // in as instance rebuilds from the registry rather than in-place
      // updates. Pre-provide `ChildProcessSpawner` so the check fits
      // `makeManagedServerProvider.checkProvider`'s `R = never`.
      // Kick the TTL-gated manifest refresh in the background and classify
      // with the in-memory manifest, so a slow or hung fetch never delays the
      // provider check. A refresh that lands mid-probe applies on the next one.
      const gateway = yield* makeCodexGatewaySource(instanceId);
      const checkProvider = modelCatalog.refreshInBackground.pipe(
        Effect.andThen(
          Effect.all(
            [
              checkCodexProviderStatus(effectiveConfig, undefined, processEnv),
              currentCatalog,
              gateway.resolution,
            ],
            { concurrency: "unbounded" },
          ),
        ),
        Effect.map(([draft, catalog, resolution]) =>
          stampIdentity(withCodexGatewayStatus(applyCodexModelCatalog(draft, catalog), resolution)),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      );
      const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
      const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodexSettings>>({
        resolveMaintenance,
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: (settings) =>
          Effect.zipWith(
            makePendingCodexProvider(settings.provider),
            currentCatalog,
            (draft, catalog) => stampIdentity(applyCodexModelCatalog(draft, catalog)),
          ),
        checkProvider,
        enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
          resolveMaintenance().pipe(
            Effect.flatMap((maintenanceCapabilities) =>
              enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
                enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              }),
            ),
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
          ),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: `Failed to build Codex snapshot: ${cause.message ?? String(cause)}`,
              cause,
            }),
        ),
      );
      const textGeneration = yield* makeCodexTextGeneration(
        effectiveConfig,
        processEnv,
        snapshot.getSnapshot.pipe(Effect.map((value) => value.models)),
        undefined,
        gateway,
      );
      const snapshotForCwd = (cwd: string) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              probeCodexSkillsForCwd({
                binaryPath: effectiveConfig.binaryPath,
                homePath: effectiveConfig.homePath,
                launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
                cwd,
                environment: processEnv,
              }).pipe(
                Effect.scoped,
                Effect.timeout("20 seconds"),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              ),
            ]).pipe(
              Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills })),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail: `Failed to probe Codex skills for '${cwd}'`,
                    cause,
                  }),
              ),
            );

      // Redemption spends something on the user's account. It serialises on
      // the account (instances sharing a Codex home share the credit), keeps
      // one idempotency key until Codex reports an outcome, and is bounded so
      // a hung app-server cannot hold the account lock.
      // Keyed on the directory holding auth.json: an auth-overlay instance has
      // its own account under `effectiveHomePath`, while plain instances share
      // the common home. The continuation key would conflate the two.
      const accountKey = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
      const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = () =>
        resetCreditCoordinator
          .redeem(accountKey, (idempotencyKey) =>
            Effect.gen(function* () {
              const { client } = yield* withCodexAppServerClient({
                binaryPath: effectiveConfig.binaryPath,
                homePath: effectiveConfig.homePath,
                launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
                // Account-level request; any directory serves, same as the status probe.
                cwd: process.cwd(),
                environment: processEnv,
              });
              const response = yield* client.request("account/rateLimitResetCredit/consume", {
                idempotencyKey,
              });
              return response.outcome;
            }).pipe(Effect.scoped, Effect.timeout("20 seconds")),
          )
          .pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: "Codex could not redeem the reset credit.",
                  cause,
                }),
            ),
            // The windows just changed; re-probe so the snapshot says so. A
            // failed probe republishes the pre-redemption limits rather than
            // marking them failed, so "confirmed" means `checkedAt` moved
            // past what was published before the redemption started. Only a
            // reset claims the limits changed, so only a reset reports an
            // unconfirmed refresh.
            Effect.tap((outcome) =>
              Effect.gen(function* () {
                const before = (yield* snapshot.getSnapshot).usageLimits?.checkedAt;
                const refreshed = yield* snapshot.refresh;
                const after = refreshed.usageLimits?.checkedAt;
                if (
                  outcome === "reset" &&
                  (after === undefined ||
                    after === before ||
                    refreshed.usageLimits?.unavailable?.reason === "probeFailed")
                ) {
                  return yield* new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail:
                      "The reset was applied, but Codex could not confirm the new limits. Refresh to check.",
                  });
                }
              }),
            ),
          );

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        snapshotForCwd,
        consumeResetCredit,
        orchestrationAdapter,
        textGeneration,
      } satisfies ProviderInstance;
    }),
};
