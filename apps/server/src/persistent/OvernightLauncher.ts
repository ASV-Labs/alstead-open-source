/**
 * OvernightLauncher — Streamlined 1-click "Overnight Work" preset launcher built on top of
 * PersistentModeService and ScheduledTaskService.
 *
 * Responsibilities:
 * - Expand 4 Overnight presets (`code_cleanup`, `bug_hunt`, `feature_build`, `research_report`)
 *   into safe Persistent Mode session configs (`operatingProfile: "overnight"`, isolated Git
 *   worktree for development presets, default verification checks, 1–12h runtime window).
 * - Resolve omitted `serverId`, `approvedEndpointUrl`, and `model` from
 *   `InferenceServerRegistry` + `ServerSettingsService` + `@alstead/contracts` catalog fit,
 *   failing closed with `endpoint_unapproved` if no ready local inference server exists.
 * - Propagate `tokenBudget` (`maxTotalTokens`) and safe `runtimeMode` ceiling
 *   (`"approval-required"` default vs explicit `"auto"`, never `"full-access"`).
 * - Upsert recurring nightly schedules via `ScheduledTaskService` + 5-field cron metadata
 *   when `scheduleCron` is provided.
 *
 * @module persistent/OvernightLauncher
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  InferenceServerId,
  type InferenceServerSnapshot,
  type OvernightLaunchInput,
  type OvernightRunPreset,
  type PersistentCreateSessionInput,
  PersistentModeError,
  type PersistentSafeRuntimeMode,
  type PersistentSessionRecord,
  type ProjectId,
  ProviderInstanceId,
  rateUnifiedCatalog,
  type ScheduledTaskId,
  type ServerSettings,
  modelBudgetBytes,
} from "@alstead/contracts";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as InferenceServerRegistry from "../inference/InferenceServerRegistry.ts";
import { discoverLoopbackInferenceServers } from "../inference/loopbackOllama.ts";
import { isStrictLoopbackUrl } from "../inference/loopbackUrl.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { parseCronExpression } from "../scheduledTasks/Schedule.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { normalizeApprovedEndpointUrl } from "./HarnessCapabilities.ts";
import * as PersistentModeService from "./PersistentModeService.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

export interface OvernightPresetDefaults {
  readonly preset: OvernightRunPreset;
  readonly label: string;
  readonly titlePrefix: string;
  readonly taskKind: PersistentCreateSessionInput["taskKind"];
  readonly executionPolicy: PersistentCreateSessionInput["executionPolicy"];
  readonly defaultVerificationCommand?: string;
  readonly protectedPaths: ReadonlyArray<string>;
  readonly acceptanceCriteria: ReadonlyArray<string>;
}

const PRESET_DEFAULTS: Readonly<Record<OvernightRunPreset, OvernightPresetDefaults>> = {
  code_cleanup: {
    preset: "code_cleanup",
    label: "Code Cleanup",
    titlePrefix: "Overnight Cleanup",
    taskKind: "development",
    executionPolicy: "offline",
    defaultVerificationCommand: "pnpm test",
    protectedPaths: ["tests"],
    acceptanceCriteria: [
      "Clean up dead code, lint issues, and readability problems without altering public behavior.",
      "Pass verification checks without weakening or modifying protected tests.",
    ],
  },
  bug_hunt: {
    preset: "bug_hunt",
    label: "Bug Hunt",
    titlePrefix: "Overnight Bug Hunt",
    taskKind: "development",
    executionPolicy: "offline",
    defaultVerificationCommand: "pnpm test",
    protectedPaths: ["tests"],
    acceptanceCriteria: [
      "Isolate root causes for bugs in scope and implement minimal, well-scoped fixes.",
      "Pass verification checks without modifying protected test suites.",
    ],
  },
  feature_build: {
    preset: "feature_build",
    label: "Feature Build",
    titlePrefix: "Overnight Feature",
    taskKind: "development",
    executionPolicy: "offline",
    defaultVerificationCommand: "pnpm test",
    protectedPaths: ["tests"],
    acceptanceCriteria: [
      "Implement the requested feature cleanly following repository conventions.",
      "Pass verification checks cleanly.",
    ],
  },
  research_report: {
    preset: "research_report",
    label: "Research Report",
    titlePrefix: "Overnight Research",
    taskKind: "research",
    executionPolicy: "local_with_web",
    protectedPaths: [],
    acceptanceCriteria: [
      "Deliver a structured REPORT.md covering Executive Summary, Findings, Contradictions, and Opportunities.",
      "Cite verified sources and passages for all material claims.",
    ],
  },
};

export function getOvernightPresetDefaults(preset: OvernightRunPreset): OvernightPresetDefaults {
  return PRESET_DEFAULTS[preset];
}

function normalizeModelSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/:latest$/, "");
}

function deriveFallbackTimeOfDayFromCron(cronExpression: string): string {
  const parts = cronExpression.trim().split(/\s+/);
  if (parts.length === 5) {
    const min = Number(parts[0]);
    const hour = Number(parts[1]);
    if (
      Number.isInteger(min) &&
      min >= 0 &&
      min <= 59 &&
      Number.isInteger(hour) &&
      hour >= 0 &&
      hour <= 23
    ) {
      return `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
    }
  }
  return "02:00";
}

function buildOvernightScheduledPrompt(input: {
  readonly preset: OvernightPresetDefaults;
  readonly goal: string;
  readonly verificationCommand?: string;
}): string {
  const parts = [
    `[Overnight Work · ${input.preset.label}]`,
    input.goal,
    "Operating constraints: local inference only, approval-required safety ceiling, produce a concise summary of verified outcomes and open questions.",
  ];
  if (input.verificationCommand) {
    parts.push(`Verification command: ${input.verificationCommand}`);
  }
  return parts.join("\n\n");
}

async function isGitRepository(dirPath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", NodePath.resolve(dirPath), "rev-parse", "--is-inside-work-tree"],
      { timeout: 3_000 },
    );
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

export interface OvernightLauncherOptions {
  readonly defaultRepoPath?: string | undefined;
  readonly setTaskCronMetadata?:
    | ((input: {
        readonly taskId: ScheduledTaskId;
        readonly cronExpression: string;
      }) => Effect.Effect<void, PersistentModeError>)
    | undefined;
}

export class OvernightLauncher extends Context.Service<
  OvernightLauncher,
  {
    readonly launchOvernight: (
      input: OvernightLaunchInput,
    ) => Effect.Effect<PersistentSessionRecord, PersistentModeError>;
  }
>()("@alstead/server/persistent/OvernightLauncher") {}

interface CandidateLocalServer {
  readonly id: InferenceServerId;
  readonly baseUrl: string;
  readonly models: ReadonlyArray<string>;
}

function resolveBestCatalogModel(
  installedModelIds: ReadonlyArray<string>,
  platform: string,
  arch: string,
): string | null {
  if (installedModelIds.length === 0) return null;
  const totalMemoryBytes = NodeOS.totalmem();
  const unifiedMemory = platform === "darwin" && arch === "arm64";
  const gpuMemoryBytes = null;
  const hardware = {
    platform,
    arch,
    cpuModel: NodeOS.cpus()[0]?.model?.trim() ?? "Unknown",
    cpuCount: NodeOS.cpus().length,
    totalMemoryBytes,
    unifiedMemory,
    gpuName: unifiedMemory ? (NodeOS.cpus()[0]?.model?.trim() ?? null) : null,
    gpuMemoryBytes,
    freeDiskBytes: null,
    modelBudgetBytes: modelBudgetBytes({
      totalMemoryBytes,
      unifiedMemory,
      gpuMemoryBytes,
    }),
  };

  const rated = rateUnifiedCatalog(hardware, installedModelIds);
  const findActualModelId = (catalogTag: string): string | undefined => {
    const normCatalog = normalizeModelSlug(catalogTag);
    return (
      installedModelIds.find((id) => id === catalogTag) ??
      installedModelIds.find((id) => normalizeModelSlug(id) === normCatalog)
    );
  };

  // 1. Recommended standard tool-calling model that fits
  if (rated.recommendedTag) {
    const match = findActualModelId(rated.recommendedTag);
    if (match) return match;
  }

  // 2. Any installed standard model that fits with toolCalling
  for (const entry of rated.models) {
    if (entry.catalogKind === "abliterated" || !entry.installed || entry.fit !== "fits") continue;
    if (!entry.toolCalling) continue;
    const match = findActualModelId(entry.tag);
    if (match) return match;
  }

  // 3. Any installed standard model that fits or is tight
  for (const entry of rated.models) {
    if (entry.catalogKind === "abliterated" || !entry.installed || entry.fit === "too_big") {
      continue;
    }
    const match = findActualModelId(entry.tag);
    if (match) return match;
  }

  // 4. First installed model on the local server
  return installedModelIds[0] ?? null;
}

export const makeWith = (options: OvernightLauncherOptions = {}) =>
  Effect.gen(function* () {
    const persistentMode = yield* PersistentModeService.PersistentModeService;
    const registryOption = yield* Effect.serviceOption(
      InferenceServerRegistry.InferenceServerRegistry,
    );
    const settingsOption = yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService);
    const projectStoreOption = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    const scheduledTaskOption = yield* Effect.serviceOption(
      ScheduledTaskService.ScheduledTaskService,
    );
    const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
    const platformOption = yield* Effect.serviceOption(HostProcess.Platform);
    const archOption = yield* Effect.serviceOption(HostProcess.Architecture);

    const resolveLocalServerAndModel = (input: {
      readonly requestedServerId?: InferenceServerId | undefined;
      readonly requestedModel?: string | undefined;
    }) =>
      Effect.gen(function* () {
        const snapshots: ReadonlyArray<InferenceServerSnapshot> = Option.isSome(registryOption)
          ? yield* registryOption.value.current.pipe(Effect.orElseSucceed(() => []))
          : [];
        const settings: ServerSettings | undefined = Option.isSome(settingsOption)
          ? yield* settingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
          : undefined;

        const candidates: Array<CandidateLocalServer> = [];
        for (const snap of snapshots) {
          const cfg = settings?.inferenceServers[snap.id];
          const enabled = snap.enabled && (cfg ? cfg.enabled : true);
          const baseUrl = cfg?.baseUrl ?? snap.baseUrl;
          if (!enabled || snap.status !== "ready" || snap.onThisComputer === false) {
            continue;
          }
          if (normalizeApprovedEndpointUrl(baseUrl) === null) {
            continue;
          }
          candidates.push({
            id: snap.id,
            baseUrl,
            models: snap.models.map((m) => m.id),
          });
        }

        // Fall back to strict loopback discovery (Ollama, llama.cpp, LM Studio, vLLM, SGLang)
        // when no registered local server has ready models (e.g. llama.cpp on :8080 while Ollama has 0 models).
        if (!candidates.some((c) => c.models.length > 0)) {
          const discovered = yield* Effect.promise((signal) =>
            discoverLoopbackInferenceServers({
              existingBaseUrls: candidates.map((c) => c.baseUrl),
              signal,
            }),
          ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<InferenceServerSnapshot>));
          for (const snap of discovered) {
            if (normalizeApprovedEndpointUrl(snap.baseUrl) === null) continue;
            candidates.push({
              id: snap.id,
              baseUrl: snap.baseUrl,
              models: snap.models.map((m) => m.id),
            });
          }
        }

        // Sort strict loopback servers first
        candidates.sort((a, b) => {
          const aLoop = isStrictLoopbackUrl(a.baseUrl) ? 0 : 1;
          const bLoop = isStrictLoopbackUrl(b.baseUrl) ? 0 : 1;
          return aLoop - bLoop;
        });

        let selected: CandidateLocalServer | undefined;
        if (input.requestedServerId !== undefined) {
          selected = candidates.find((c) => c.id === input.requestedServerId);
          if (selected === undefined) {
            return yield* new PersistentModeError({
              code: "endpoint_unapproved",
              message: `Local inference server "${input.requestedServerId}" is not registered, enabled, and ready on this computer.`,
            });
          }
        } else {
          const requestedModel = input.requestedModel?.trim();
          if (requestedModel) {
            selected =
              candidates.find((c) => c.models.includes(requestedModel)) ??
              candidates.find((c) => c.models.length > 0) ??
              candidates[0];
          } else {
            selected = candidates.find((c) => c.models.length > 0) ?? candidates[0];
          }
          if (selected === undefined) {
            return yield* new PersistentModeError({
              code: "endpoint_unapproved",
              message:
                "No ready local inference server is available. Register and start a local inference server before launching Overnight Work.",
            });
          }
        }

        const explicitModel = input.requestedModel?.trim();
        const platform = Option.getOrElse(platformOption, () => "unknown");
        const arch = Option.getOrElse(archOption, () => "unknown");
        const resolvedModel =
          explicitModel && explicitModel.length > 0
            ? explicitModel
            : resolveBestCatalogModel(selected.models, platform, arch);

        if (!resolvedModel) {
          return yield* new PersistentModeError({
            code: "endpoint_unapproved",
            message: `Local inference server "${selected.id}" has no ready models discovered. Pull or load a local model first.`,
          });
        }

        // Resolve providerInstanceId if configured for ScheduledTaskService modelSelection
        let providerInstanceId = ProviderInstanceId.make(selected.id);
        if (settings) {
          for (const [instId, inst] of Object.entries(settings.providerInstances)) {
            if (!inst.enabled) continue;
            const cfg = inst.config;
            if (
              cfg &&
              typeof cfg === "object" &&
              "inferenceServerId" in cfg &&
              (cfg as { readonly inferenceServerId?: unknown }).inferenceServerId === selected.id
            ) {
              providerInstanceId = ProviderInstanceId.make(instId);
              break;
            }
          }
        }

        return {
          serverId: selected.id,
          approvedEndpointUrl: selected.baseUrl,
          model: resolvedModel,
          providerInstanceId,
        };
      });

    const launchOvernight: OvernightLauncher["Service"]["launchOvernight"] = Effect.fn(
      "OvernightLauncher.launchOvernight",
    )(function* (input) {
      if ((input.runtimeMode as string | undefined) === "full-access") {
        return yield* new PersistentModeError({
          code: "policy_violation",
          message:
            'Overnight Work does not permit "full-access" runtimeMode; use "approval-required" or "auto".',
        });
      }
      const safeRuntimeMode: PersistentSafeRuntimeMode =
        input.runtimeMode === "auto" ? "auto" : "approval-required";

      const goal = input.goal.trim();
      if (goal.length === 0) {
        return yield* new PersistentModeError({
          code: "invalid_config",
          message: "Overnight goal must be a non-empty string.",
        });
      }

      if (!Number.isFinite(input.maxHours) || input.maxHours < 0.08 || input.maxHours > 12) {
        return yield* new PersistentModeError({
          code: "invalid_config",
          message: `Overnight maxHours must be between 0.08 (5 min) and 12 (received ${String(input.maxHours)}).`,
        });
      }

      const trimmedCron = input.scheduleCron?.trim();
      if (trimmedCron !== undefined && trimmedCron.length > 0) {
        if (parseCronExpression(trimmedCron) === null) {
          return yield* new PersistentModeError({
            code: "invalid_config",
            message: `Invalid nightly schedule cron expression: "${trimmedCron}".`,
          });
        }
        if (Option.isNone(scheduledTaskOption)) {
          return yield* new PersistentModeError({
            code: "internal_error",
            message: "ScheduledTaskService is unavailable to register nightly schedule.",
          });
        }
      }

      const preset = getOvernightPresetDefaults(input.preset);

      // Resolve project & repo path when projectId is provided (or fallback when scheduling)
      let resolvedProjectId: ProjectId | undefined = input.projectId;
      let resolvedWorkspaceRoot: string | undefined = options.defaultRepoPath;

      if (input.projectId !== undefined && Option.isSome(projectStoreOption)) {
        const projectRow = yield* projectStoreOption.value.get(input.projectId).pipe(
          Effect.mapError(
            (cause) =>
              new PersistentModeError({
                code: "internal_error",
                message: `Failed to look up project "${input.projectId}": ${cause.message}`,
              }),
          ),
        );
        if (Option.isNone(projectRow)) {
          return yield* new PersistentModeError({
            code: "invalid_config",
            message: `Project "${input.projectId}" not found.`,
          });
        }
        resolvedWorkspaceRoot = projectRow.value.workspaceRoot;
      } else if (
        resolvedProjectId === undefined &&
        trimmedCron !== undefined &&
        trimmedCron.length > 0 &&
        Option.isSome(projectStoreOption)
      ) {
        const rows = yield* projectStoreOption.value.list().pipe(Effect.orElseSucceed(() => []));
        const firstActive = rows.find((r) => r.workspaceRoot.trim().length > 0);
        if (firstActive) {
          resolvedProjectId = firstActive.projectId;
          if (!resolvedWorkspaceRoot) {
            resolvedWorkspaceRoot = firstActive.workspaceRoot;
          }
        }
      }

      if (trimmedCron !== undefined && trimmedCron.length > 0 && resolvedProjectId === undefined) {
        return yield* new PersistentModeError({
          code: "invalid_config",
          message: "A projectId is required when scheduling a recurring nightly Overnight run.",
        });
      }

      const { serverId, approvedEndpointUrl, model, providerInstanceId } =
        yield* resolveLocalServerAndModel({
          requestedServerId: input.serverId,
          requestedModel: input.model,
        });

      const requestedBranch = input.worktreeBranch?.trim();
      const verificationCommand =
        input.verificationCommand?.trim() || preset.defaultVerificationCommand;

      let useDevelopmentWorktree = false;
      if (preset.taskKind === "development") {
        const hasGitRepo =
          resolvedWorkspaceRoot !== undefined && resolvedWorkspaceRoot.trim().length > 0
            ? yield* Effect.tryPromise(() => isGitRepository(resolvedWorkspaceRoot!)).pipe(
                Effect.orElseSucceed(() => false),
              )
            : false;
        if (hasGitRepo) {
          useDevelopmentWorktree = true;
        } else if (requestedBranch && requestedBranch.length > 0) {
          return yield* new PersistentModeError({
            code: "invalid_config",
            message:
              "An active Git repository project is required to create an isolated worktree branch.",
          });
        }
      }

      const shortId = NodeCrypto.randomUUID().slice(0, 8);
      const goalSnippet = goal.replace(/\s+/g, " ").slice(0, 44);
      const title = `${preset.titlePrefix}: ${goalSnippet}`;
      const maxRuntimeMs = Math.max(300_000, Math.round(input.maxHours * 3_600_000));

      const createInput: PersistentCreateSessionInput = {
        title,
        ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
        ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
        taskKind: useDevelopmentWorktree
          ? "development"
          : preset.taskKind === "research"
            ? "research"
            : "general",
        timeMode: "time_boxed",
        executionPolicy: preset.executionPolicy,
        objective: goal,
        acceptanceCriteria: [...preset.acceptanceCriteria],
        harnessId: "local_gateway",
        serverId,
        approvedEndpointUrl,
        model,
        operatingProfile: "overnight",
        maxRuntimeMs,
        ...(input.tokenBudget !== undefined ? { maxTotalTokens: input.tokenBudget } : {}),
        runtimeMode: safeRuntimeMode,
        ...(useDevelopmentWorktree && resolvedWorkspaceRoot
          ? {
              enableShellVerifier: Boolean(verificationCommand),
              enableArtifactVerifier: !verificationCommand,
              ...(!verificationCommand
                ? { requiredDeliverables: [{ relativePath: "REPORT.md", minBytes: 200 }] }
                : {}),
              feedbackMode: "diagnostic" as const,
              development: {
                sourceRepoPath: resolvedWorkspaceRoot,
                worktreeBranch:
                  requestedBranch && requestedBranch.length > 0
                    ? requestedBranch
                    : `overnight/${input.preset.replace(/_/g, "-")}-${shortId}`,
                protectedPaths: [...preset.protectedPaths],
                shellChecks: verificationCommand
                  ? [
                      {
                        id: "overnight_verify",
                        label: "Overnight verification",
                        kind: "test" as const,
                        command: verificationCommand,
                      },
                    ]
                  : [],
                allowTestFileEdits: false,
                autoCheckpointCommits: true,
              },
            }
          : preset.taskKind !== "research"
            ? {
                requiredDeliverables: [{ relativePath: "REPORT.md", minBytes: 200 }],
              }
            : {}),
      };

      const sessionDetail = yield* persistentMode.createSession(createInput);

      if (
        trimmedCron !== undefined &&
        trimmedCron.length > 0 &&
        Option.isSome(scheduledTaskOption)
      ) {
        const scheduledTasks = scheduledTaskOption.value;
        const dev = sessionDetail.session.config.development;
        const upserted = yield* scheduledTasks
          .upsert({
            title,
            prompt: buildOvernightScheduledPrompt({
              preset,
              goal,
              ...(verificationCommand ? { verificationCommand } : {}),
            }),
            enabled: true,
            schedule: {
              type: "fixed_time",
              timeOfDay: deriveFallbackTimeOfDayFromCron(trimmedCron),
            },
            projectId: resolvedProjectId!,
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            workspaceStrategy: dev
              ? {
                  type: "existing_worktree",
                  worktreePath: dev.worktreePath,
                  branch: dev.worktreeBranch,
                }
              : { type: "root" },
            modelSelection: {
              instanceId: providerInstanceId,
              model,
            },
            runtimeMode: safeRuntimeMode,
            interactionMode: "default",
            creationSource: "web",
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new PersistentModeError({
                  code: "internal_error",
                  message: `Failed to register nightly schedule: ${cause.message}`,
                }),
            ),
          );

        if (options.setTaskCronMetadata) {
          yield* options
            .setTaskCronMetadata({
              taskId: upserted.task.id,
              cronExpression: trimmedCron,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new PersistentModeError({
                    code: "internal_error",
                    message: `Failed to save nightly cron metadata: ${String(cause)}`,
                  }),
              ),
            );
        } else if (Option.isSome(sqlOption)) {
          yield* ScheduledTaskService.setTaskScheduleMetadata({
            taskId: upserted.task.id,
            cronExpression: trimmedCron,
          }).pipe(
            Effect.provideService(SqlClient.SqlClient, sqlOption.value),
            Effect.mapError(
              (cause) =>
                new PersistentModeError({
                  code: "internal_error",
                  message: `Failed to save nightly cron metadata: ${cause.message}`,
                }),
            ),
          );
        }

        return {
          session: sessionDetail,
          scheduledTaskId: upserted.task.id,
        } satisfies PersistentSessionRecord;
      }

      return {
        session: sessionDetail,
      } satisfies PersistentSessionRecord;
    });

    return OvernightLauncher.of({
      launchOvernight,
    });
  });

export const layer = Layer.effect(OvernightLauncher, makeWith());
