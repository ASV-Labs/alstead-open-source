import type { RepositoryIdentity } from "@alstead/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const DEFAULT_CACHE_CAPACITY = 512;
const DEFAULT_MAX_PENDING = 512;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SUCCESS_TTL = Duration.minutes(1);
// A favicon scan checks about 20 files. Shell reads (and PR sync through them) ask for every
// linked project about once a minute, and icons rarely change, so a resolved favicon is kept
// longer than the identity, which is only a hit on RepositoryIdentityResolver's own cache.
// Moving a project's workspace root, and deleting it, invalidate both at once.
const DEFAULT_FAVICON_TTL = Duration.minutes(15);
const DEFAULT_FAILURE_TTL = Duration.seconds(5);
// Deleted/moved project directories should not be hammered every 5 seconds, yet should
// automatically recover once the directory reappears on disk.
const DEFAULT_MISSING_WORKSPACE_TTL = Duration.minutes(1);

type EnrichmentField = "repositoryIdentity" | "faviconPath";

const isWorkspaceRootNotExistsError = Schema.is(WorkspacePaths.WorkspaceRootNotExistsError);
const isProjectFaviconResolutionError = Schema.is(
  ProjectFaviconResolver.ProjectFaviconResolutionError,
);

/**
 * True when an enrichment failure indicates the project directory no longer exists on disk
 * (`WorkspaceRootNotExistsError`, Effect `NotFound`, or Node `ENOENT`).
 */
export function isMissingWorkspaceError(error: unknown, depth = 0): boolean {
  if (depth > 6 || error === null || error === undefined) return false;
  if (isWorkspaceRootNotExistsError(error)) return true;
  if (isProjectFaviconResolutionError(error)) {
    return ProjectFaviconResolver.isMissingWorkspaceRoot(error);
  }
  if (typeof error === "string") {
    return /\bENOENT\b/.test(error) || error.includes("Workspace root does not exist");
  }
  if (typeof error === "object") {
    const record = error as {
      readonly code?: unknown;
      readonly _tag?: unknown;
      readonly reason?: { readonly _tag?: unknown } | undefined;
      readonly message?: unknown;
      readonly cause?: unknown;
    };
    if (record.code === "ENOENT") return true;
    if (record._tag === "PlatformError" && record.reason?._tag === "NotFound") return true;
    if (record.cause !== undefined && isMissingWorkspaceError(record.cause, depth + 1)) {
      return true;
    }
    if (
      typeof record.message === "string" &&
      (/\bENOENT\b/.test(record.message) ||
        record.message.includes("Workspace root does not exist"))
    ) {
      return true;
    }
  }
  return false;
}

function isMissingWorkspaceExit<A, E>(result: Exit.Exit<A, E>): boolean {
  if (Exit.isSuccess(result)) return false;
  if (Option.exists(Exit.findErrorOption(result), isMissingWorkspaceError)) return true;
  return isMissingWorkspaceError(Cause.squash(result.cause));
}

export interface ProjectEnrichment {
  readonly repositoryIdentity: RepositoryIdentity | null;
  readonly faviconPath: string | null;
  /** True when identity resolution completed successfully, including cached null. */
  readonly repositoryIdentityResolved: boolean;
  /** True when the workspace directory on disk was detected as missing/unavailable. */
  readonly workspaceMissing?: boolean;
}

export interface ProjectEnrichmentChange {
  readonly workspaceRoot: string;
  readonly enrichment: ProjectEnrichment;
  readonly repositoryIdentityResolved: boolean;
}

export interface ProjectEnrichmentServiceOptions {
  readonly cacheCapacity?: number;
  /** Maximum active and queued roots for each enrichment field. */
  readonly maxPending?: number;
  /** Worker concurrency for each enrichment field. */
  readonly concurrency?: number;
  readonly successTtl?: Duration.Input;
  readonly faviconTtl?: Duration.Input;
  readonly failureTtl?: Duration.Input;
  readonly missingWorkspaceTtl?: Duration.Input;
}

export class ProjectEnrichmentService extends Context.Service<
  ProjectEnrichmentService,
  {
    /** Read resolved metadata without starting or awaiting filesystem work. */
    readonly peek: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    /** Schedule missing metadata for bounded background resolution. */
    readonly request: (workspaceRoot: string) => Effect.Effect<void>;
    /** Read immediately available metadata and schedule anything missing. */
    readonly getAvailable: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    /** Invalidate workspace-derived metadata. */
    readonly invalidate: (workspaceRoots: Iterable<string>) => Effect.Effect<void>;
    /** Subscribe to ephemeral completion notifications. */
    readonly subscribeChanges: Effect.Effect<
      PubSub.Subscription<ProjectEnrichmentChange>,
      never,
      Scope.Scope
    >;
  }
>()("@alstead/server/project/ProjectEnrichmentService") {}

function availableValue<A, E>(cached: Option.Option<Exit.Exit<A, E>>): A | null {
  return Option.match(cached, {
    onNone: () => null,
    onSome: (exit) =>
      Exit.match(exit, {
        onFailure: () => null,
        onSuccess: (value) => value,
      }),
  });
}

function isSuccessfullyResolved<A, E>(cached: Option.Option<Exit.Exit<A, E>>): boolean {
  return Option.match(cached, {
    onNone: () => false,
    onSome: (exit) => Exit.isSuccess(exit),
  });
}

interface EnrichmentWorkLane {
  readonly pendingRoots: Ref.Ref<ReadonlySet<string>>;
  readonly queue: Queue.Queue<string>;
}

export const make = Effect.fn("ProjectEnrichmentService.make")(function* (
  options: ProjectEnrichmentServiceOptions = {},
) {
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
  const cacheCapacity = Math.max(1, options.cacheCapacity ?? DEFAULT_CACHE_CAPACITY);
  const maxPending = Math.max(1, options.maxPending ?? DEFAULT_MAX_PENDING);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const successTtl = options.successTtl ?? DEFAULT_SUCCESS_TTL;
  const failureTtl = options.failureTtl ?? DEFAULT_FAILURE_TTL;
  const faviconTtl = options.faviconTtl ?? DEFAULT_FAVICON_TTL;
  const missingWorkspaceTtl = options.missingWorkspaceTtl ?? DEFAULT_MISSING_WORKSPACE_TTL;
  const missingWorkspaceRoots = yield* Ref.make<ReadonlyMap<string, ReadonlySet<EnrichmentField>>>(
    new Map(),
  );

  const repositoryIdentityCache = yield* Cache.makeWith(
    (workspaceRoot: string) => Effect.exit(repositoryIdentityResolver.resolve(workspaceRoot)),
    {
      capacity: cacheCapacity,
      timeToLive: Exit.match({
        onFailure: () => failureTtl,
        onSuccess: (result) =>
          Exit.isSuccess(result)
            ? successTtl
            : isMissingWorkspaceExit(result)
              ? missingWorkspaceTtl
              : failureTtl,
      }),
    },
  );
  const faviconCache = yield* Cache.makeWith(
    (workspaceRoot: string) => Effect.exit(faviconResolver.resolvePath(workspaceRoot)),
    {
      capacity: cacheCapacity,
      timeToLive: Exit.match({
        onFailure: () => failureTtl,
        onSuccess: (result) =>
          Exit.isSuccess(result)
            ? faviconTtl
            : isMissingWorkspaceExit(result)
              ? missingWorkspaceTtl
              : failureTtl,
      }),
    },
  );
  const makeWorkLane = Effect.gen(function* () {
    const pendingRoots = yield* Ref.make<ReadonlySet<string>>(new Set());
    const queue = yield* Effect.acquireRelease(Queue.dropping<string>(maxPending), (queue) =>
      Queue.shutdown(queue),
    );
    return { pendingRoots, queue } satisfies EnrichmentWorkLane;
  });
  const repositoryIdentityLane = yield* makeWorkLane;
  const faviconLane = yield* makeWorkLane;
  const changes = yield* Effect.acquireRelease(
    PubSub.sliding<ProjectEnrichmentChange>(256),
    (pubsub) => PubSub.shutdown(pubsub),
  );

  const markMissingWorkspace = (workspaceRoot: string, field: EnrichmentField) =>
    Ref.modify(missingWorkspaceRoots, (current) => {
      const existing = current.get(workspaceRoot);
      if (existing?.has(field)) return [false, current] as const;
      const next = new Map(current);
      const nextFields = new Set(existing);
      nextFields.add(field);
      next.set(workspaceRoot, nextFields);
      return [existing === undefined, next] as const;
    }).pipe(
      Effect.flatMap((newlyMissing) =>
        newlyMissing
          ? Effect.logDebug(
              "Project workspace directory is missing on disk; suppressing repeated refresh errors until it reappears",
              { workspaceRoot, field },
            )
          : Effect.void,
      ),
    );

  const clearMissingWorkspace = (workspaceRoot: string, field: EnrichmentField | "all") =>
    Ref.modify(missingWorkspaceRoots, (current) => {
      const existing = current.get(workspaceRoot);
      if (existing === undefined) return [false, current] as const;
      const next = new Map(current);
      if (field === "all") {
        next.delete(workspaceRoot);
        return [true, next] as const;
      }
      if (!existing.has(field)) return [false, current] as const;
      const nextFields = new Set(existing);
      nextFields.delete(field);
      if (nextFields.size === 0) {
        next.delete(workspaceRoot);
        return [true, next] as const;
      }
      next.set(workspaceRoot, nextFields);
      return [false, next] as const;
    }).pipe(
      Effect.flatMap((recovered) =>
        recovered
          ? Effect.logDebug("Project workspace directory reappeared on disk", { workspaceRoot })
          : Effect.void,
      ),
    );

  const isWorkspaceMarkedMissing = (workspaceRoot: string) =>
    Ref.get(missingWorkspaceRoots).pipe(Effect.map((current) => current.has(workspaceRoot)));

  const removePending = (lane: EnrichmentWorkLane, workspaceRoot: string) =>
    Ref.update(lane.pendingRoots, (current) => {
      if (!current.has(workspaceRoot)) return current;
      const next = new Set(current);
      next.delete(workspaceRoot);
      return next;
    });

  const reservePending = (lane: EnrichmentWorkLane, workspaceRoot: string) =>
    Ref.modify(lane.pendingRoots, (current) => {
      if (current.has(workspaceRoot) || current.size >= maxPending) {
        return [false, current] as const;
      }
      const next = new Set(current);
      next.add(workspaceRoot);
      return [true, next] as const;
    });

  const logFailure = <A, E>(
    workspaceRoot: string,
    field: EnrichmentField,
    result: Exit.Exit<A, E>,
  ) =>
    Exit.isFailure(result)
      ? Effect.logWarning("Failed to enrich optional project metadata", {
          workspaceRoot,
          field,
          cause: Cause.pretty(result.cause),
        })
      : Effect.void;

  const resolveRepositoryIdentity = Effect.fn("ProjectEnrichmentService.resolveRepositoryIdentity")(
    function* (workspaceRoot: string) {
      const repositoryIdentity = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
      if (isMissingWorkspaceExit(repositoryIdentity)) {
        yield* markMissingWorkspace(workspaceRoot, "repositoryIdentity");
      } else if (Exit.isSuccess(repositoryIdentity)) {
        yield* clearMissingWorkspace(
          workspaceRoot,
          repositoryIdentity.value !== null ? "all" : "repositoryIdentity",
        );
      } else {
        yield* logFailure(workspaceRoot, "repositoryIdentity", repositoryIdentity);
      }
      const faviconPath = yield* Cache.getSuccess(faviconCache, workspaceRoot);
      const workspaceMissing = yield* isWorkspaceMarkedMissing(workspaceRoot);
      const repositoryIdentityResolved = Exit.isSuccess(repositoryIdentity);
      yield* PubSub.publish(changes, {
        workspaceRoot,
        repositoryIdentityResolved,
        enrichment: {
          repositoryIdentity: availableValue(Option.some(repositoryIdentity)),
          faviconPath: availableValue(faviconPath),
          repositoryIdentityResolved,
          workspaceMissing,
        },
      });
    },
  );

  const resolveFavicon = Effect.fn("ProjectEnrichmentService.resolveFavicon")(function* (
    workspaceRoot: string,
  ) {
    const faviconPath = yield* Cache.get(faviconCache, workspaceRoot);
    if (isMissingWorkspaceExit(faviconPath)) {
      yield* markMissingWorkspace(workspaceRoot, "faviconPath");
      return;
    }
    if (Exit.isSuccess(faviconPath)) {
      yield* clearMissingWorkspace(workspaceRoot, "all");
      return;
    }
    yield* logFailure(workspaceRoot, "faviconPath", faviconPath);
  });

  const startWorkers = (
    lane: EnrichmentWorkLane,
    resolve: (workspaceRoot: string) => Effect.Effect<void>,
  ) => {
    const worker = Queue.take(lane.queue).pipe(
      Effect.flatMap((workspaceRoot) =>
        resolve(workspaceRoot).pipe(Effect.ensuring(removePending(lane, workspaceRoot))),
      ),
      Effect.forever,
    );
    return Effect.forEach(Array.from({ length: concurrency }), () => Effect.forkScoped(worker), {
      discard: true,
    });
  };
  yield* Effect.all(
    [
      startWorkers(repositoryIdentityLane, resolveRepositoryIdentity),
      startWorkers(faviconLane, resolveFavicon),
    ],
    { concurrency: "unbounded", discard: true },
  );

  const requestLane = Effect.fn("ProjectEnrichmentService.requestLane")(function* (
    lane: EnrichmentWorkLane,
    workspaceRoot: string,
    field: EnrichmentField,
  ) {
    if (!(yield* reservePending(lane, workspaceRoot))) return;
    if (!(yield* Queue.offer(lane.queue, workspaceRoot))) {
      yield* removePending(lane, workspaceRoot);
      yield* Effect.logWarning("Project metadata enrichment queue is full", {
        workspaceRoot,
        field,
      });
    }
  });

  const peek: ProjectEnrichmentService["Service"]["peek"] = Effect.fn(
    "ProjectEnrichmentService.peek",
  )(function* (workspaceRoot) {
    const [repositoryIdentity, faviconPath, workspaceMissing] = yield* Effect.all(
      [
        Cache.getSuccess(repositoryIdentityCache, workspaceRoot),
        Cache.getSuccess(faviconCache, workspaceRoot),
        isWorkspaceMarkedMissing(workspaceRoot),
      ] as const,
      { concurrency: "unbounded" },
    );
    return {
      repositoryIdentity: availableValue(repositoryIdentity),
      faviconPath: availableValue(faviconPath),
      repositoryIdentityResolved: isSuccessfullyResolved(repositoryIdentity),
      workspaceMissing,
    };
  });

  const request: ProjectEnrichmentService["Service"]["request"] = Effect.fn(
    "ProjectEnrichmentService.request",
  )(function* (workspaceRoot) {
    const [hasRepositoryIdentity, hasFaviconPath] = yield* Effect.all(
      [Cache.has(repositoryIdentityCache, workspaceRoot), Cache.has(faviconCache, workspaceRoot)],
      { concurrency: "unbounded" },
    );
    yield* Effect.all(
      [
        hasRepositoryIdentity
          ? Effect.void
          : requestLane(repositoryIdentityLane, workspaceRoot, "repositoryIdentity"),
        hasFaviconPath ? Effect.void : requestLane(faviconLane, workspaceRoot, "faviconPath"),
      ],
      { concurrency: "unbounded", discard: true },
    );
  });

  const getAvailable: ProjectEnrichmentService["Service"]["getAvailable"] = Effect.fn(
    "ProjectEnrichmentService.getAvailable",
  )(function* (workspaceRoot) {
    const available = yield* peek(workspaceRoot);
    yield* request(workspaceRoot);
    return available;
  });

  const invalidate: ProjectEnrichmentService["Service"]["invalidate"] = Effect.fn(
    "ProjectEnrichmentService.invalidate",
  )(function* (workspaceRoots) {
    const uniqueRoots = new Set(workspaceRoots);
    yield* Ref.update(missingWorkspaceRoots, (current) => {
      let changed = false;
      const next = new Map(current);
      for (const workspaceRoot of uniqueRoots) {
        if (next.delete(workspaceRoot)) changed = true;
      }
      return changed ? next : current;
    });
    yield* Effect.forEach(
      uniqueRoots,
      (workspaceRoot) =>
        Effect.all(
          [
            Cache.invalidate(repositoryIdentityCache, workspaceRoot),
            Cache.invalidate(faviconCache, workspaceRoot),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      { discard: true },
    );
  });

  return ProjectEnrichmentService.of({
    peek,
    request,
    getAvailable,
    invalidate,
    subscribeChanges: PubSub.subscribe(changes),
  });
});

export const layer = Layer.effect(ProjectEnrichmentService, make());
