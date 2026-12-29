// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import {
  AuthAdministrativeScopes,
  AuthSessionId,
  AuthStandardClientScopes,
  COWORK_WS_METHODS,
  MORNING_BRIEF_WS_METHODS,
} from "@alstead/contracts";
import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { rpcInstrumentationLayer } from "../observability/RpcInstrumentation.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layerWsWorkshopRpc, ServerWsWorkshopRpcGroup } from "../ws.ts";
import * as CoworkService from "./CoworkService.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

function buildLayerWithFallbackContext<ROut, E, RIn>(
  layer: Layer.Layer<ROut, E, RIn>,
  serviceMap: ReadonlyMap<string, unknown>,
) {
  return Layer.build(layer).pipe(Effect.provideContext(Context.makeUnsafe<RIn>(serviceMap)));
}

const unstubbedServiceProxy = new Proxy(
  {},
  {
    get(_target, property) {
      if (property === "then") return undefined;
      return () => {
        throw new Error(`unexpected call to unstubbed service method: ${String(property)}`);
      };
    },
  },
);

it.effect(
  "wires boundPrincipalId in coworkCreateGuestSession and gates coworkListPolicies, coworkListGuestSessions, and coworkListEscalations against cross-tenant exposure",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cowork = CoworkService.makeCoworkService(sql);
      const repoAlpha = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-cowork-ws-alpha-")),
      );
      const repoPrivate = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-cowork-ws-private-")),
      );
      const repoRestricted = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-cowork-ws-restricted-")),
      );

      try {
        yield* Effect.promise(async () => {
          for (const dir of [repoAlpha, repoPrivate, repoRestricted]) {
            await execFileAsync("git", ["-C", dir, "init"]);
            await execFileAsync("git", ["-C", dir, "config", "user.name", "Tester"]);
            await execFileAsync("git", ["-C", dir, "config", "user.email", "tester@example.com"]);
            await NodeFSP.writeFile(NodePath.join(dir, "README.md"), "# Test\n");
            await execFileAsync("git", ["-C", dir, "add", "README.md"]);
            await execFileAsync("git", ["-C", dir, "commit", "-m", "init"]);
          }
        });

        yield* cowork.upsertPolicy({
          projectCwd: repoAlpha,
          projectName: "Alpha",
          agentHandle: "@alpha-agent",
          accessTier: "L3",
          publishedSummary: "Alpha uses signed builds.",
          allowedHandles: ["@alice", "@bob"],
        });
        yield* cowork.upsertPolicy({
          projectCwd: repoPrivate,
          projectName: "PrivateOff",
          agentHandle: "@private-agent",
          accessTier: "L0",
          publishedSummary: "Secret L0 project.",
        });
        yield* cowork.upsertPolicy({
          projectCwd: repoRestricted,
          projectName: "RestrictedBobOnly",
          agentHandle: "@bob-only",
          accessTier: "L2",
          publishedSummary: "Bob only notes.",
          allowedHandles: ["@bob"],
        });

        const serverSettings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.provide(ServerSettings.ServerSettingsService.layerTest({})),
        );

        const aliceSessionId = AuthSessionId.make("sess-guest-alice");
        const bobSessionId = AuthSessionId.make("sess-guest-bob");
        const hostSessionId = AuthSessionId.make("sess-host-owner");

        const activeSessions = [
          {
            sessionId: hostSessionId,
            subject: "host-owner",
            scopes: AuthAdministrativeScopes,
            client: { label: "host" },
          },
          {
            sessionId: aliceSessionId,
            subject: "alice",
            scopes: AuthStandardClientScopes,
            client: { label: "alice-laptop" },
          },
          {
            sessionId: bobSessionId,
            subject: "bob",
            scopes: AuthStandardClientScopes,
            client: { label: "bob-laptop" },
          },
        ];

        const baseContext = yield* Effect.context<never>();
        const workshopEntries: ReadonlyArray<readonly [string, unknown]> = [
          [CoworkService.CoworkService.key, cowork],
          [ServerSettings.ServerSettingsService.key, serverSettings],
          [
            SessionStore.SessionStore.key,
            {
              listActive: () => Effect.succeed(activeSessions),
            },
          ],
          [
            ProjectStore.ProjectStoreV2.key,
            {
              listShells: () =>
                Effect.succeed([
                  { workspaceRoot: repoAlpha },
                  { workspaceRoot: repoPrivate },
                  { workspaceRoot: repoRestricted },
                ]),
            },
          ],
          [
            ThreadManagementService.ThreadManagementService.key,
            {
              readShellSnapshot: () => Effect.succeed(Effect.succeed({ threads: [] })),
            },
          ],
        ];

        const makeClientFor = (session: {
          readonly sessionId: AuthSessionId;
          readonly subject: string;
          readonly scopes: typeof AuthAdministrativeScopes | typeof AuthStandardClientScopes;
        }) =>
          Effect.gen(function* () {
            const serviceMap = new Map<string, unknown>([
              ...baseContext.mapUnsafe,
              ["@alstead/server/agentBoard/AgentBoardService", unstubbedServiceProxy],
              ["@alstead/server/alsteadBoardSync/AlsteadBoardSync", unstubbedServiceProxy],
              ["@alstead/server/localModels/LocalModels", unstubbedServiceProxy],
              [
                "@alstead/server/morningBrief/MorningBriefService",
                {
                  getLatest: () =>
                    Effect.succeed({
                      policy: { enabled: false, runHourLocal: 7, localOnly: true },
                      latest: {
                        briefId: "brief-1",
                        generatedAt: "2026-06-01T07:00:00.000Z",
                        headline: "Secret host brief with escalations",
                      },
                    }),
                  generateNow: () =>
                    Effect.succeed({
                      policy: { enabled: false, runHourLocal: 7, localOnly: true },
                      latest: {
                        briefId: "brief-2",
                        generatedAt: "2026-06-01T08:00:00.000Z",
                        headline: "Fresh secret host brief",
                      },
                    }),
                  updatePolicy: () =>
                    Effect.succeed({
                      policy: { enabled: true, runHourLocal: 8, localOnly: true },
                      latest: null,
                    }),
                  dismiss: () =>
                    Effect.succeed({
                      policy: { enabled: false, runHourLocal: 7, localOnly: true },
                      latest: null,
                    }),
                },
              ],
              ["@alstead/server/security/SecurityScanService", unstubbedServiceProxy],
              ["@alstead/server/inference/LocalComputeTelemetry", unstubbedServiceProxy],
              ...workshopEntries,
            ]);
            const built = yield* buildLayerWithFallbackContext(
              layerWsWorkshopRpc({
                ...session,
                method: "bearer-access-token" as const,
              }),
              serviceMap,
            );
            return yield* RpcTest.makeClient(ServerWsWorkshopRpcGroup).pipe(
              Effect.provide(
                Layer.mergeAll(
                  Layer.succeedContext(built),
                  RpcAuthorization.layer(session.scopes),
                  rpcInstrumentationLayer,
                ),
              ),
            );
          });

        const hostClient = yield* makeClientFor({
          sessionId: hostSessionId,
          subject: "host-owner",
          scopes: AuthAdministrativeScopes,
        });
        const aliceClient = yield* makeClientFor({
          sessionId: aliceSessionId,
          subject: "alice",
          scopes: AuthStandardClientScopes,
        });
        const bobClient = yield* makeClientFor({
          sessionId: bobSessionId,
          subject: "bob",
          scopes: AuthStandardClientScopes,
        });

        // 1. Host owner creates guest sessions for Alice & Bob -> server wires boundPrincipalId!
        const aliceGuest = yield* hostClient[COWORK_WS_METHODS.coworkCreateGuestSession]({
          projectCwd: repoAlpha,
          projectName: "Alpha",
          ownerHandle: "@alice",
          delegatedByHandle: "@host",
          agentId: "codex",
          slug: "alice-branch",
          accessTier: "L3",
        });
        assert.strictEqual(aliceGuest.boundPrincipalId, aliceSessionId);

        const bobGuest = yield* hostClient[COWORK_WS_METHODS.coworkCreateGuestSession]({
          projectCwd: repoAlpha,
          projectName: "Alpha",
          ownerHandle: "@bob",
          delegatedByHandle: "@host",
          agentId: "codex",
          slug: "bob-branch",
          accessTier: "L3",
        });
        assert.strictEqual(bobGuest.boundPrincipalId, bobSessionId);

        // 2. coworkListPolicies: Alice ONLY sees Alpha (not PrivateOff L0, not RestrictedBobOnly)
        //    AND Alpha's allowedHandles AND projectCwd are redacted (MINOR-15).
        const alicePolicies = yield* aliceClient[COWORK_WS_METHODS.coworkListPolicies]({});
        assert.deepEqual(
          alicePolicies.map((p) => p.projectName),
          ["Alpha"],
        );
        assert.deepEqual(alicePolicies[0]?.allowedHandles, []);
        assert.strictEqual(alicePolicies[0]?.projectCwd, "");

        const hostPolicies = yield* hostClient[COWORK_WS_METHODS.coworkListPolicies]({});
        assert.strictEqual(hostPolicies.length, 3);
        assert.isTrue(hostPolicies.every((p) => p.projectCwd.length > 0));

        // 3. coworkListGuestSessions: Alice ONLY sees her own bound session, never Bob's!
        const aliceSessions = yield* aliceClient[COWORK_WS_METHODS.coworkListGuestSessions]({});
        assert.deepEqual(
          aliceSessions.map((s) => s.sessionId),
          [aliceGuest.sessionId],
        );
        const bobSessions = yield* bobClient[COWORK_WS_METHODS.coworkListGuestSessions]({});
        assert.deepEqual(
          bobSessions.map((s) => s.sessionId),
          [bobGuest.sessionId],
        );
        const hostSessions = yield* hostClient[COWORK_WS_METHODS.coworkListGuestSessions]({});
        assert.strictEqual(hostSessions.length, 2);

        // 4. coworkListEscalations: non-owners are denied; host owner sees escalations.
        const aliceEscResult = yield* aliceClient[COWORK_WS_METHODS.coworkListEscalations]({}).pipe(
          Effect.result,
        );
        assert.isTrue(Result.isFailure(aliceEscResult));

        const hostEscalations = yield* hostClient[COWORK_WS_METHODS.coworkListEscalations]({});
        assert.deepEqual(hostEscalations, []);

        // 5. morningBriefGetLatest: non-owners receive latest: null so host escalations & other
        //    guests' worktrees never leak; host owner receives full brief (MINOR-15).
        const aliceBrief = yield* aliceClient[MORNING_BRIEF_WS_METHODS.morningBriefGetLatest]({});
        assert.isNull(aliceBrief.latest);
        const hostBrief = yield* hostClient[MORNING_BRIEF_WS_METHODS.morningBriefGetLatest]({});
        assert.isNotNull(hostBrief.latest);

        // 5b. morningBriefGenerateNow / UpdatePolicy / Dismiss MUST reject non-owner guests
        //     with access_denied even when they hold AuthStandardClientScopes (BLOCKER-1).
        const aliceGenResult = yield* aliceClient[MORNING_BRIEF_WS_METHODS.morningBriefGenerateNow](
          {},
        ).pipe(Effect.result);
        assert.isTrue(Result.isFailure(aliceGenResult));
        if (Result.isFailure(aliceGenResult)) {
          assert.strictEqual((aliceGenResult.failure as { code?: string }).code, "access_denied");
        }
        const alicePolicyResult = yield* aliceClient[
          MORNING_BRIEF_WS_METHODS.morningBriefUpdatePolicy
        ]({ enabled: true }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(alicePolicyResult));
        if (Result.isFailure(alicePolicyResult)) {
          assert.strictEqual(
            (alicePolicyResult.failure as { code?: string }).code,
            "access_denied",
          );
        }
        const aliceDismissResult = yield* aliceClient[MORNING_BRIEF_WS_METHODS.morningBriefDismiss](
          {},
        ).pipe(Effect.result);
        assert.isTrue(Result.isFailure(aliceDismissResult));
        if (Result.isFailure(aliceDismissResult)) {
          assert.strictEqual(
            (aliceDismissResult.failure as { code?: string }).code,
            "access_denied",
          );
        }

        // Host owner succeeds on all three Morning Brief mutations.
        const hostGen = yield* hostClient[MORNING_BRIEF_WS_METHODS.morningBriefGenerateNow]({});
        assert.isNotNull(hostGen.latest);
        const hostUpdated = yield* hostClient[MORNING_BRIEF_WS_METHODS.morningBriefUpdatePolicy]({
          enabled: true,
        });
        assert.isTrue(hostUpdated.policy.enabled);
        const hostDismissed = yield* hostClient[MORNING_BRIEF_WS_METHODS.morningBriefDismiss]({});
        assert.isNull(hostDismissed.latest);

        // 6. coworkQuery via WS rejects tampered hop:<bad> tokens end-to-end (MAJOR-7).
        const tamperedHopResult = yield* hostClient[COWORK_WS_METHODS.coworkQuery]({
          projectCwd: repoAlpha,
          callerHandle: "@host",
          callerAgentId: "hop:tampered.signature",
          prompt: "How does Alpha sign builds?",
        }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(tamperedHopResult));
      } finally {
        yield* Effect.promise(() =>
          Promise.all([
            NodeFSP.rm(repoAlpha, { recursive: true, force: true }),
            NodeFSP.rm(repoPrivate, { recursive: true, force: true }),
            NodeFSP.rm(repoRestricted, { recursive: true, force: true }),
          ]),
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
);
