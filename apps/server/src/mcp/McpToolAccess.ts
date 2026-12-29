import {
  OrchestratorMcpFailure,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@alstead/contracts";
import { isMcpToolInProfile } from "@alstead/provider-core/server/mcpToolProfile";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Struct from "effect/Struct";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type { Tool, Toolkit } from "effect/ai";

import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./OrchestratorMcpService.ts";
import {
  assertFullAccess,
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  cannotControlThreads,
  loadCaller,
  readCaller,
  unavailable,
} from "./threadAccess.ts";

// Only the classes below assign these, from their static blocks, so nothing
// outside this module can build a declaration or a handlers layer.

/**
 * Both constructors demand this. Their private constructors only stop the type
 * checker; this also stops `Reflect.construct` and friends at runtime.
 */
const builtHere: unique symbol = Symbol("@alstead/server/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

/** Builds a declaration; only the declaration functions below call it. */
let declare: <P, A, E, R>(
  audience: ToolAudience,
  handle: (params: P) => Effect.Effect<A, E, R>,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;

/** Reads a declaration's audience; only `toLayer` below calls it. */
let audienceOf: (declaration: Declaration<unknown>) => ToolAudience;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

/** Turns each declaration back into the handler it checks, keeping its type. */
interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

/** Only `toLayer` below builds one. */
let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
  audiences: ReadonlyMap<string, ToolAudience>,
) => HandlersLayer<Tools, EX, RX>;

/**
 * What a tool asks of the credential that calls it, judged from the
 * credential alone. `credentialRefusal` turns it into the refusal, and both a
 * declaration's own check and `/mcp`'s listing read that one answer, so
 * `tools/list` never offers a tool its call refuses for these reasons. A
 * thread caller's modes and live run change while it works, so they stay
 * call-time checks and never hide a tool.
 */
export interface ToolAudience {
  /** Reads or acts as the calling Haven thread, which only an agent inside one has. */
  readonly threadCaller?: true;
  /** Changes something, which a client approved read-only may not. */
  readonly changes?: true;
  /** Controls threads, which needs the orchestration capability. */
  readonly controlsThreads?: true;
  /** Changes projects or environment settings, which a client needs full access for. */
  readonly environment?: true;
  /**
   * A capability of the calling thread the whole toolkit acts through, set by
   * `toLayer`. Its handlers check it themselves with
   * `requireThreadMcpCapability`, which reads the same predicate.
   */
  readonly threadCapability?: "preview" | "device" | "halo";
}

const readOnlyClient = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "This tool changes the environment, and this MCP client was approved for read-only access.",
  });

const fullAccessRequired =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";

/** Why `scope` may not call a tool for `audience`, or undefined when its credential may. */
const credentialRefusal = (
  audience: ToolAudience,
  scope: McpInvocationContext.McpInvocationScope,
): OrchestratorMcpFailure | undefined => {
  if (audience.threadCaller === true && scope.thread === undefined) {
    return McpInvocationContext.threadCallerRequired("This tool");
  }
  if (audience.changes === true && scope.client?.access === "read-only") return readOnlyClient();
  if (audience.controlsThreads === true && !scope.capabilities.has("orchestration")) {
    return cannotControlThreads();
  }
  if (
    audience.environment === true &&
    scope.client !== undefined &&
    scope.client.access !== "full-access"
  ) {
    return new OrchestratorMcpFailure({ code: "capability_denied", message: fullAccessRequired });
  }
  if (
    audience.threadCapability !== undefined &&
    !McpInvocationContext.hasThreadCapability(scope, audience.threadCapability)
  ) {
    return new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `This credential has no ${audience.threadCapability} access.`,
    });
  }
  return undefined;
};

/** Fails with the credential's refusal for `audience`, if any. */
const admit = (audience: ToolAudience) =>
  McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) => {
      const refusal = credentialRefusal(audience, scope);
      return refusal === undefined ? Effect.void : Effect.fail(refusal);
    }),
  );

/**
 * Who may call a Haven MCP tool. Every handler is built by one of the
 * declarations below, which say what the tool does. `toLayer` accepts only
 * declarations, and `/mcp` registers only layers `toLayer` built, so a tool
 * without a decision here does not compile. Both are nominal classes, so a
 * handler or layer cannot pass for one by copying its fields. Effect's own
 * registration functions accept any handler, so the
 * `t3code/no-raw-mcp-registration` lint rule keeps Effect's `McpServer` inside
 * McpHttpServer.
 *
 * Parameters choose the target; the caller sets the limits: a thread caller
 * its own runtime and interaction modes, an outside client the ceiling it was
 * approved with. Nothing a caller starts or changes may run with broader
 * modes, and a thread caller changes things only while its own run is live.
 * A refusal is an `OrchestratorMcpFailure`, so the compiler requires it in the
 * tool's failure schema, and `ThreadManagementService` in its dependencies.
 *
 * The declaration checks the caller before the handler runs. Handlers still
 * check what only they can see, such as a queued run belonging to its thread.
 */
export class Declaration<out Handler> {
  // A private field makes the class nominal, and only this module can build
  // one: its constructor is private and the static block hands the only way
  // in to module-scoped functions. Copying a declaration's fields onto
  // anything else fails to typecheck and, at runtime, to run.
  readonly #handle: Handler;
  readonly #audience: ToolAudience;
  private constructor(token: typeof builtHere, audience: ToolAudience, handle: Handler) {
    refuseOutsideConstruction(token);
    this.#audience = audience;
    this.#handle = handle;
  }
  static {
    declare = (audience, handle) => new Declaration(builtHere, audience, handle);
    audienceOf = (declaration) => declaration.#audience;
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
  }
}

const changes: ToolAudience = { changes: true };

/**
 * The caller of a tool that changes something. Tools that act for a
 * capability of their own (preview, device, worktree, pull requests) check it
 * themselves.
 */
const writingCaller = (audience: ToolAudience) =>
  admit(audience).pipe(Effect.andThen(loadCaller()), Effect.tap(assertLiveCaller));

/** The same, for tools whose only capability is controlling threads. */
const orchestratingCaller = (audience: ToolAudience) =>
  admit(audience).pipe(Effect.andThen(readCaller()), Effect.tap(assertLiveCaller));

/** Changes nothing, so every caller may call it. */
export const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare({}, (params: P) => handle(params));

/** Reads what belongs to the calling Haven thread, such as its preview tabs or devices. */
export const readsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) => {
  const audience: ToolAudience = { threadCaller: true };
  return declare(audience, (params: P) =>
    admit(audience).pipe(Effect.flatMap(() => handle(params))),
  );
};

/**
 * Acts as the calling Haven thread (its subagents, preview tabs, devices,
 * worktree) while that thread's run is live. Only an agent running inside a
 * Haven thread has one.
 */
export const actsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) => {
  const audience: ToolAudience = { threadCaller: true, changes: true };
  return declare(audience, (params: P) =>
    writingCaller(audience).pipe(Effect.flatMap(() => handle(params))),
  );
};

/** Changes something that belongs to no thread, such as a pending upload or a scheduled task. */
export const writes = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) => {
  const audience: ToolAudience = { changes: true, controlsThreads: true };
  return declare(audience, (params: P) =>
    orchestratingCaller(audience).pipe(Effect.flatMap(() => handle(params))),
  );
};

/**
 * Changes something that belongs to no thread under a capability of the tool's own, such as
 * writing a pull request's review guide. Unlike `writes` it does not need thread control; the
 * handler checks its capability, as the capability toolkits do.
 */
export const writesWithCapability = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(changes, (params: P) =>
    writingCaller(changes).pipe(Effect.flatMap(() => handle(params))),
  );

/**
 * Changes the threads `threads` names. An omitted id is the caller's own
 * thread; any other thread must run within the caller's modes, checked here
 * and again by the orchestrator when it applies each command. A thread that
 * does not exist is the handler's to report.
 */
export const writesThreads = <P, A, E, R>(
  threads: (params: P) => ReadonlyArray<ThreadId | undefined>,
  handle: (params: P) => Effect.Effect<A, E, R>,
) =>
  declare(changes, (params: P) =>
    Effect.gen(function* () {
      const caller = yield* writingCaller(changes);
      for (const threadId of threads(params)) {
        if (threadId === undefined || threadId === caller.scope.thread?.threadId) continue;
        const target = yield* caller.threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(unavailable));
        if (target !== null && target.deletedAt === null) {
          yield* assertTargetWithinLimits(caller.limits, target);
        }
      }
      // The target's user can raise its modes after the check above; the
      // orchestrator checks again under the thread's lock and records its
      // refusal here, since handlers wrap dispatch errors their own way.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      return yield* handle(params).pipe(
        Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail<E | OrchestratorMcpFailure>(
              refusal === undefined ? error : escalationDenied(refusal),
            ),
          ),
        ),
      );
    }),
  );

/** How an agent hears that a thread it targets was raised above its modes mid-call. */
const escalationDenied = (refusal: DispatchModeRefusal) =>
  new OrchestratorMcpFailure({
    code:
      refusal.mode === "runtime"
        ? "runtime_mode_escalation_denied"
        : "interaction_mode_escalation_denied",
    message: `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's. Its user changed it while this call ran.`,
  });

/** The modes a started thread runs with: those requested, else the caller's own. */
export interface StartedModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/** Starts threads with the modes `modes` requests, which may not be broader than the caller's. */
export const startsThreads = <P, A, E, R>(
  modes: (params: P) => {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
  handle: (params: P, modes: StartedModes) => Effect.Effect<A, E, R>,
) =>
  declare(changes, (params: P) =>
    Effect.gen(function* () {
      const { limits } = yield* writingCaller(changes);
      const requested = modes(params);
      const started: StartedModes = {
        runtimeMode: yield* resolveRuntimeMode(limits.runtimeMode, requested.runtimeMode),
        interactionMode: yield* resolveInteractionMode(
          limits.interactionMode,
          requested.interactionMode,
        ),
      };
      return yield* handle(params, started);
    }),
  );

/**
 * Changes projects or environment settings, which needs a full-access/default
 * caller. `check` re-checks the caller wherever the handler waits before
 * writing, such as for a lock, since the caller's modes can change meanwhile.
 */
export const writesEnvironment = <P, A, E, R>(
  handle: (
    params: P,
    check: Effect.Effect<Caller, OrchestratorMcpFailure, CheckServices>,
  ) => Effect.Effect<A, E, R>,
) => {
  const audience: ToolAudience = { changes: true, controlsThreads: true, environment: true };
  const check = orchestratingCaller(audience).pipe(
    Effect.tap((caller) => assertFullAccess(caller, fullAccessRequired)),
  );
  return declare(audience, (params: P) => check.pipe(Effect.flatMap(() => handle(params, check))));
};

/** What a declaration's own check needs. */
type CheckServices = Effect.Services<ReturnType<typeof orchestratingCaller>>;

/**
 * Each handler of `Handlers`, built by one of the declarations above. A
 * declaration is never callable, which rules out a handler function wearing a
 * declaration's fields.
 */
type Declarations<Handlers> = {
  readonly [Name in keyof Handlers]: Declaration<Handlers[Name]> & NotCallable;
};

/** Anything but a function. */
type NotCallable = { readonly call?: never } & { readonly apply?: never };

/** A toolkit's handlers, each built by one of the declarations above. */
export type Handlers<Tools extends Record<string, Tool.Any>> = Declarations<
  Toolkit.HandlersFrom<Tools>
>;

/**
 * A toolkit's handler layer built by `toLayer`, the only kind `/mcp`
 * registers. Like a declaration it is nominal, so nothing else passes for one.
 */
export class HandlersLayer<Tools extends Record<string, Tool.Any>, EX = never, RX = never> {
  readonly #layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>;
  /** Each tool's audience, known once the handlers are built. */
  readonly #audiences: ReadonlyMap<string, ToolAudience>;
  private constructor(
    token: typeof builtHere,
    layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
    audiences: ReadonlyMap<string, ToolAudience>,
  ) {
    refuseOutsideConstruction(token);
    this.#layer = layer;
    this.#audiences = audiences;
  }
  static {
    handlersLayer = (layer, audiences) => new HandlersLayer(builtHere, layer, audiences);
  }
  /** The handlers, for registering this toolkit on the MCP server. */
  static layer<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
  ) {
    return handlers.#layer;
  }
  /**
   * Whether `scope`'s credential may call `tool`: the answer its declaration
   * checks first, within the credential's tool profile. `/mcp` lists only
   * these tools and refuses the rest as not found. A tool whose handlers are
   * not built yet is never offered.
   */
  static admits<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
    tool: string,
    scope: McpInvocationContext.McpInvocationScope,
  ) {
    const audience = handlers.#audiences.get(tool);
    return (
      audience !== undefined &&
      (isMcpToolInProfile(tool, scope.toolProfile ?? "full") ||
        (audience.threadCapability === "halo" && scope.capabilities.has("halo"))) &&
      credentialRefusal(audience, scope) === undefined
    );
  }
}

const checkedHandlers = <Handlers>(declarations: Declarations<Handlers>): Handlers =>
  Struct.map(declarations, checkedHandler);

/**
 * `Toolkit.toLayer` for handlers that all declare their access.
 * `threadCapability` is the capability of the calling thread every tool in the
 * toolkit acts through, such as its preview or devices.
 */
export const toLayer = <Tools extends Record<string, Tool.Any>, EX = never, RX = never>(
  toolkit: Toolkit.Toolkit<Tools>,
  build: Handlers<Tools> | Effect.Effect<Handlers<Tools>, EX, RX>,
  options: { readonly threadCapability?: ToolAudience["threadCapability"] } = {},
): HandlersLayer<Tools, EX, Exclude<RX, Scope.Scope>> => {
  const audiences = new Map<string, ToolAudience>();
  const record = <Handlers>(declarations: Declarations<Handlers>) => {
    for (const [tool, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
      audiences.set(tool, {
        ...audienceOf(declaration),
        ...(options.threadCapability === undefined
          ? {}
          : { threadCapability: options.threadCapability }),
      });
    }
    return checkedHandlers(declarations);
  };
  return handlersLayer(
    toolkit.toLayer(
      Effect.isEffect(build)
        ? Effect.map(build, record<Toolkit.HandlersFrom<Tools>>)
        : record(build),
    ),
    audiences,
  );
};
