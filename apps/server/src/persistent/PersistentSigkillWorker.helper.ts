// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalConsole:off globalConsoleInEffect:off
/**
 * Standalone child worker invoked by PersistentMode.integration.test.ts to prove real OS `SIGKILL`
 * process-interruption recovery with zero duplicate work across distinct OS processes.
 */
import * as NodeProcess from "node:process";

import {
  InferenceServerId,
  type InferenceServerSnapshot,
  type ServerSettings,
} from "@alstead/contracts";
import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as InferenceServerRegistry from "../inference/InferenceServerRegistry.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as PersistentModeStore from "../persistence/PersistentModeStore.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { createApprovedLocalChatCompleter } from "./LocalGatewayHarness.ts";
import * as PersistentModeService from "./PersistentModeService.ts";

const [, , mode, dbPath, artDir, endpointUrl, workerId, existingSessionId] = NodeProcess.argv;

if (!mode || !dbPath || !artDir || !endpointUrl || !workerId) {
  console.error(
    "Usage: PersistentSigkillWorker.helper.ts <start|resume> <dbPath> <artDir> <endpointUrl> <workerId> [sessionId]",
  );
  NodeProcess.exit(2);
}

const serverId = InferenceServerId.make("ollama");
const snapshot: InferenceServerSnapshot = {
  id: serverId,
  displayName: "Mock Local Loopback",
  baseUrl: endpointUrl,
  enabled: true,
  status: "ready",
  checkedAt: null,
  models: [{ id: "mock-local-model", servedContextWindow: 32768 }],
  apiProtocols: ["chat-completions"],
  onThisComputer: true,
};

const sqlLayer = NodeSqliteClient.layer({ filename: dbPath });
const registryLayer = Layer.succeed(InferenceServerRegistry.InferenceServerRegistry, {
  current: Effect.succeed([snapshot]),
  streamChanges: Stream.empty,
  refresh: () => Effect.succeed([snapshot]),
  servedContextWindow: () => Effect.succeed(32768),
  publishGatewayQueue: () => Effect.void,
  unloadModel: () =>
    Effect.succeed({
      unloaded: true,
      serverId,
      modelId: "mock-local-model",
      message: "Unloaded",
    }),
});
const settingsLayer = Layer.succeed(ServerSettingsService.ServerSettingsService, {
  start: Effect.void,
  ready: Effect.void,
  getSettings: Effect.succeed({
    inferenceServers: {
      [serverId]: {
        baseUrl: endpointUrl,
        enabled: true,
        displayName: "Mock Local Loopback",
      },
    },
  } as unknown as ServerSettings),
  updateSettings: () => Effect.die("unused"),
  updateProviderInstance: () => Effect.die("unused"),
  withSettingsSnapshot: () => Effect.die("unused"),
  subscribeChanges: Effect.die("unused"),
  streamChanges: Stream.empty,
} as unknown as ServerSettingsService.ServerSettingsService["Service"]);

const storeLayer = PersistentModeStore.layer.pipe(Layer.provide(sqlLayer));
const serviceLayer = Layer.effect(
  PersistentModeService.PersistentModeService,
  PersistentModeService.makeWith({
    workerId,
    leaseTtlMs: 250,
    completer: createApprovedLocalChatCompleter(),
    disableSchedulerRegistration: true,
    disableRuntimeProbe: true,
    resourceSnapshotProvider: async () => ({
      battery: { onBattery: false, percent: 100 },
      thermalState: "nominal",
      memoryPressure: "normal",
    }),
  }),
).pipe(Layer.provide(storeLayer), Layer.provide(registryLayer), Layer.provide(settingsLayer));

const env = Layer.mergeAll(sqlLayer, storeLayer, serviceLayer, registryLayer, settingsLayer);

const program = Effect.gen(function* () {
  yield* runMigrations();
  const svc = yield* PersistentModeService.PersistentModeService;

  let sessionId = existingSessionId ?? "";
  if (mode === "start") {
    const created = yield* svc.createSession({
      taskKind: "general",
      timeMode: "until_complete",
      executionPolicy: "offline",
      executionMode: "solo",
      objective: "Produce RESULT.md with Summary section across a real OS SIGKILL crash",
      acceptanceCriteria: ["Write NOTES.md in iteration 1 and verified RESULT.md after recovery"],
      harnessId: "local_gateway",
      serverId,
      approvedEndpointUrl: endpointUrl,
      model: "mock-local-model",
      artifactDir: artDir,
      enableEvidenceVerifier: false,
      enableRubricVerifier: false,
      requiredDeliverables: [
        {
          relativePath: "RESULT.md",
          requiredHeadings: ["Summary"],
          minBytes: 40,
        },
      ],
    });
    sessionId = created.session.id;
    NodeProcess.stdout.write(`SESSION_ID=${sessionId}\n`);
  }

  for (let i = 0; i < 8; i += 1) {
    const detail = yield* svc.stepSessionOnce(sessionId);
    if (!detail) {
      NodeProcess.stdout.write("LEASE_BUSY\n");
      break;
    }
    const status = detail.session.status;
    NodeProcess.stdout.write(`STEP_STATUS=${status}:ITER=${detail.session.currentIteration}\n`);
    if (
      status === "completed" ||
      status === "failed" ||
      status === "cancelled" ||
      status === "deadline_exceeded" ||
      status === "budget_exceeded" ||
      status === "paused_stalled"
    ) {
      NodeProcess.stdout.write(`FINAL_STATUS=${status}\n`);
      break;
    }
  }
}).pipe(Effect.provide(env));

await Effect.runPromise(program);
