// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { describe, expect, it } from "@effect/vitest";
import { CoworkError, EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { appendAgentCommitTrailers } from "@t3tools/shared/agentAttribution";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";

import { runMigrations } from "../persistence/Migrations.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as CoworkService from "./CoworkService.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const isCoworkError = Schema.is(CoworkError);

const makeSqliteLayer = () =>
  Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

async function makeTempRepo(prefix: string): Promise<string> {
  return NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
}

async function runGit(cwd: string, args: ReadonlyArray<string>): Promise<void> {
  await execFileAsync("git", ["-C", cwd, ...args]);
}

describe("CoworkService (RFC-001)", () => {
  it.effect("defaults unsaved projects to L0 (Off) and rejects external queries", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = CoworkService.makeCoworkService(sql);

      const err = yield* service
        .query(
          {
            projectCwd: "/tmp/unconfigured-project",
            callerHandle: "@alice",
            prompt: "How does checkout work?",
          },
          { authenticatedCallerId: "sess-alice", authenticatedCallerLabel: "@alice" },
        )
        .pipe(Effect.flip);

      expect(isCoworkError(err)).toBe(true);
      expect(err.code).toBe("access_denied");
    }).pipe(Effect.provide(makeSqliteLayer())),
  );

  it.effect(
    'enforces typed confirmation when enabling L4 ("No Rules") policy and guest sessions',
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fixedNow = DateTime.toDate(DateTime.makeUnsafe("2026-12-13T10:00:00.000Z"));
        const service = CoworkService.makeCoworkService(sql, { now: () => fixedNow });

        // L4 policy rejected without confirmFullAccess === true
        const policyErr = yield* service
          .upsertPolicy({
            projectCwd: "/tmp/flagship",
            projectName: "Flagship",
            accessTier: "L4",
          })
          .pipe(Effect.flip);
        expect(isCoworkError(policyErr)).toBe(true);
        expect(policyErr.code).toBe("confirmation_required");

        // L2 policy cannot create guest sessions
        yield* service.upsertPolicy({
          projectCwd: "/tmp/flagship",
          projectName: "Flagship",
          accessTier: "L2",
        });
        const l2GuestErr = yield* service
          .createGuestSession({
            projectCwd: "/tmp/flagship",
            projectName: "Flagship",
            ownerHandle: "@alice",
            delegatedByHandle: "@bob",
            agentId: "claude-sonnet",
            slug: "fix-webhook",
            accessTier: "L3",
          })
          .pipe(Effect.flip);
        expect(l2GuestErr.code).toBe("access_denied");

        // L3 policy allows L3 guest sessions, rejects L4 guest sessions
        yield* service.upsertPolicy({
          projectCwd: "/tmp/flagship",
          projectName: "Flagship",
          accessTier: "L3",
        });
        const l4OnL3Err = yield* service
          .createGuestSession({
            projectCwd: "/tmp/flagship",
            projectName: "Flagship",
            ownerHandle: "@alice",
            delegatedByHandle: "@bob",
            agentId: "claude-sonnet",
            slug: "full-access-attempt",
            accessTier: "L4",
            confirmFullAccess: true,
          })
          .pipe(Effect.flip);
        expect(l4OnL3Err.code).toBe("access_denied");

        const l3Session = yield* service.createGuestSession({
          projectCwd: "/tmp/flagship",
          projectName: "Flagship",
          ownerHandle: "Alice Smith",
          delegatedByHandle: "@charles",
          agentId: "claude-4-6",
          agentDisplayName: "Alice Claude",
          provider: "claudeAgent",
          model: "claude-sonnet-4-6",
          slug: "Fix Webhook!!",
          accessTier: "L3",
          leaseHours: 4,
        });

        expect(l3Session.worktreeRelPath).toBe(".alstead/guest-worktrees/alice-smith/fix-webhook");
        expect(l3Session.branchName).toBe("cowork/alice-smith/fix-webhook");
        expect(l3Session.status).toBe("active");
        expect(l3Session.leaseExpiresAt).toBe("2026-12-13T14:00:00.000Z");

        // Instant freeze -> revoke controls
        const frozen = yield* service.freezeGuestSession({ sessionId: l3Session.sessionId });
        expect(frozen.status).toBe("frozen");

        const revoked = yield* service.revokeGuestSession({ sessionId: l3Session.sessionId });
        expect(revoked.status).toBe("revoked");

        // Cannot freeze a revoked session
        const invalidErr = yield* service
          .freezeGuestSession({ sessionId: l3Session.sessionId })
          .pipe(Effect.flip);
        expect(invalidErr.code).toBe("invalid_state");

        // Active list excludes revoked by default; includeRevoked returns it
        expect((yield* service.listGuestSessions()).length).toBe(0);
        expect((yield* service.listGuestSessions({ includeRevoked: true })).length).toBe(1);

        // L4 policy + L4 guest session with confirmFullAccess=true
        const l4Policy = yield* service.upsertPolicy({
          projectCwd: "/tmp/flagship",
          projectName: "Flagship",
          accessTier: "L4",
          confirmFullAccess: true,
        });
        expect(l4Policy.accessTier).toBe("L4");

        const l4NoConfirm = yield* service
          .createGuestSession({
            projectCwd: "/tmp/flagship",
            projectName: "Flagship",
            ownerHandle: "@alice",
            delegatedByHandle: "@charles",
            agentId: "codex",
            slug: "hotfix",
            accessTier: "L4",
          })
          .pipe(Effect.flip);
        expect(l4NoConfirm.code).toBe("confirmation_required");

        const l4Session = yield* service.createGuestSession({
          projectCwd: "/tmp/flagship",
          projectName: "Flagship",
          ownerHandle: "@alice",
          delegatedByHandle: "@charles",
          agentId: "codex",
          slug: "hotfix",
          accessTier: "L4",
          confirmFullAccess: true,
        });
        expect(l4Session.accessTier).toBe("L4");
      }).pipe(Effect.provide(makeSqliteLayer())),
  );

  it.effect(
    "enforces anti-loop guard, caller allowlist, daily query cap, L1 summary isolation, and mandatory outbound secret scrubbing",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = CoworkService.makeCoworkService(sql);
        const repoDir = yield* Effect.promise(() => makeTempRepo("alstead-cowork-l1-"));

        try {
          // Put a file in projectCwd that L1 MUST NEVER read
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(repoDir, "INTERNAL_SECRET_DESIGN.md"),
              "QuantumFluxEngine only lives in repo files, never in publishedSummary.\n",
              "utf8",
            ),
          );

          const fakeApiKey = ["sk", "ant", "api03", `${"Ab12".repeat(4)}${"Cd34".repeat(4)}`].join(
            "-",
          );
          yield* service.upsertPolicy({
            projectCwd: repoDir,
            projectName: "Payments",
            agentHandle: "@payments-concierge",
            accessTier: "L1",
            publishedSummary: [
              "Payments service uses Stripe webhooks with idempotency keys.",
              `Staging billing ANTHROPIC_API_KEY=${fakeApiKey}`,
              "Internal codename ProjectNebula launches Q4.",
            ].join("\n"),
            allowedHandles: ["@alice", "@bob"],
            dailyQueryCapPerCaller: 2,
            enforceOutboundScrubber: true,
          });

          const aliceAuth = {
            authenticatedCallerId: "sess-alice",
            authenticatedCallerLabel: "@alice",
          } as const;
          const bobAuth = {
            authenticatedCallerId: "sess-bob",
            authenticatedCallerLabel: "@bob",
          } as const;
          const malloryAuth = {
            authenticatedCallerId: "sess-mallory",
            authenticatedCallerLabel: "@mallory",
          } as const;

          // Blank authenticated principal fails closed (no fallback to untrusted callerHandle)
          const blankPrincipalErr = yield* service
            .query(
              {
                projectCwd: repoDir,
                callerHandle: "@alice",
                prompt: "How do webhooks work?",
              },
              { authenticatedCallerId: "   ", authenticatedCallerLabel: "@alice" },
            )
            .pipe(Effect.flip);
          expect(blankPrincipalErr.code).toBe("access_denied");

          // Anti-loop: hopCount >= 2 rejected
          const hopErr = yield* service
            .query(
              {
                projectCwd: repoDir,
                callerHandle: "@alice",
                prompt: "How do webhooks work?",
                hopCount: 2,
              },
              aliceAuth,
            )
            .pipe(Effect.flip);
          expect(hopErr.code).toBe("loop_detected");

          // Anti-loop: circular visitedAgents rejected
          const cycleErr = yield* service
            .query(
              {
                projectCwd: repoDir,
                callerHandle: "@alice",
                prompt: "How do webhooks work?",
                visitedAgents: ["@billing-agent", "payments-concierge"],
              },
              aliceAuth,
            )
            .pipe(Effect.flip);
          expect(cycleErr.code).toBe("loop_detected");

          // Caller allowlist check
          const callerErr = yield* service
            .query(
              {
                projectCwd: repoDir,
                callerHandle: "@mallory",
                prompt: "How do webhooks work?",
              },
              malloryAuth,
            )
            .pipe(Effect.flip);
          expect(callerErr.code).toBe("caller_not_allowed");

          // L1 query scrubs API key + custom watchlist keyword
          const scrubbedReply = yield* service.query(
            {
              projectCwd: repoDir,
              callerHandle: "@alice",
              prompt: "Tell me about Stripe webhooks, staging billing token, and ProjectNebula",
              customWatchlist: ["ProjectNebula"],
            },
            aliceAuth,
          );
          expect(scrubbedReply.confidence).toBe("high");
          expect(scrubbedReply.needsHumanEscalation).toBe(false);
          expect(scrubbedReply.redactionsApplied).toBeGreaterThanOrEqual(2);
          expect(scrubbedReply.answer).not.toContain(fakeApiKey);
          expect(scrubbedReply.answer).not.toContain("ProjectNebula");
          expect(scrubbedReply.answer).toContain("[redacted-by-alstead-security]");

          // L1 NEVER reads project files: querying QuantumFluxEngine escalates with low confidence!
          const l1IsolationReply = yield* service.query(
            {
              projectCwd: repoDir,
              callerHandle: "@alice",
              prompt: "Explain QuantumFluxEngine architecture",
            },
            aliceAuth,
          );
          expect(l1IsolationReply.confidence).toBe("low");
          expect(l1IsolationReply.needsHumanEscalation).toBe(true);
          expect(l1IsolationReply.escalationId).not.toBeNull();
          expect(l1IsolationReply.answer).not.toContain("QuantumFluxEngine");

          // Daily query cap (2 per caller reached for @alice)
          const rateErr = yield* service
            .query(
              {
                projectCwd: repoDir,
                callerHandle: "@alice",
                prompt: "Third question about Stripe webhooks",
              },
              aliceAuth,
            )
            .pipe(Effect.flip);
          expect(rateErr.code).toBe("rate_limited");

          // Resolve escalation and save to Concierge memory -> future @bob query gets deflected!
          const resolved = yield* service.resolveEscalation({
            escalationId: l1IsolationReply.escalationId!,
            status: "answered",
            resolutionAnswer: "QuantumFluxEngine is deprecated; use PaymentRouter v2 instead.",
            saveToConciergeMemory: true,
          });
          expect(resolved.status).toBe("answered");

          const learnedReply = yield* service.query(
            {
              projectCwd: repoDir,
              callerHandle: "@bob",
              prompt: "Explain QuantumFluxEngine architecture",
            },
            bobAuth,
          );
          expect(learnedReply.needsHumanEscalation).toBe(false);
          expect(learnedReply.answer).toContain("PaymentRouter v2");
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(repoDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(makeSqliteLayer())),
  );

  it.effect(
    "L2 inspects confined docs/source files skipping .env and keys, and getTeamworkDigest aggregates deflections, escalations, guest worktrees, and attributed git commits",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = CoworkService.makeCoworkService(sql);
        const repoDir = yield* Effect.promise(() => makeTempRepo("alstead-cowork-l2-"));

        try {
          yield* Effect.promise(async () => {
            await runGit(repoDir, ["init"]);
            await runGit(repoDir, ["config", "user.name", "Charles"]);
            await runGit(repoDir, ["config", "user.email", "charles@example.com"]);
            await NodeFSP.mkdir(NodePath.join(repoDir, "src"), { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(repoDir, "src", "rateLimiter.ts"),
              "export function computeRetryBackoff(attempt: number) {\n  return Math.min(30_000, 500 * 2 ** attempt);\n}\n",
              "utf8",
            );
            await NodeFSP.writeFile(
              NodePath.join(repoDir, ".env"),
              "COMPUTE_RETRY_BACKOFF_SECRET=super-secret-env-value\n",
              "utf8",
            );
            await runGit(repoDir, ["add", "src/rateLimiter.ts"]);
            const commitMsg = appendAgentCommitTrailers("feat: add retry backoff", {
              agents: [
                {
                  agentId: "claude-sonnet",
                  displayName: "Claude Sonnet",
                  provider: "claudeAgent",
                  model: "claude-sonnet-4-6",
                  ownerHandle: "@alice",
                },
              ],
              operatorHandle: "@charles",
              delegatedByHandle: "@alice",
              accessTier: "L3",
              sessionId: "cws_digest_test",
            });
            await runGit(repoDir, ["commit", "-m", commitMsg]);
          });

          yield* service.upsertPolicy({
            projectCwd: repoDir,
            projectName: "Gateway",
            agentHandle: "@gateway-agent",
            accessTier: "L3",
          });

          const l2Reply = yield* service.query(
            {
              projectCwd: repoDir,
              callerHandle: "@alice",
              prompt: "Where is computeRetryBackoff implemented?",
            },
            { authenticatedCallerId: "sess-alice", authenticatedCallerLabel: "@alice" },
          );

          expect(l2Reply.confidence).toBe("high");
          expect(l2Reply.needsHumanEscalation).toBe(false);
          expect(l2Reply.citations.some((c) => c.path === "src/rateLimiter.ts")).toBe(true);
          expect(l2Reply.citations.some((c) => c.path === ".env")).toBe(false);
          expect(l2Reply.answer).not.toContain("super-secret-env-value");
          expect(l2Reply.citations[0]?.commitSha).toBeTruthy();

          // Create an open escalation & an active guest session
          yield* service.query(
            {
              projectCwd: repoDir,
              callerHandle: "@bob",
              prompt: "What is the unknownZx99Protocol handshake?",
            },
            { authenticatedCallerId: "sess-bob", authenticatedCallerLabel: "@bob" },
          );
          yield* service.createGuestSession({
            projectCwd: repoDir,
            projectName: "Gateway",
            ownerHandle: "@alice",
            delegatedByHandle: "@charles",
            agentId: "claude-sonnet",
            slug: "retry-fix",
            accessTier: "L3",
          });

          const digest = yield* service.getTeamworkDigest([
            { projectName: "Gateway", cwd: repoDir },
          ]);
          expect(digest.questionsDeflectedLast24h).toBe(1);
          expect(digest.pendingEscalationsCount).toBe(1);
          expect(digest.activeGuestWorktreesCount).toBe(1);
          expect(digest.attributedCommits.length).toBe(1);
          expect(digest.attributedCommits[0]?.subject).toBe("feat: add retry backoff");
          expect(digest.attributedCommits[0]?.agents[0]).toContain("claude-sonnet@alice");
          expect(digest.attributedCommits[0]?.operatorHandle).toBe("@charles");
          expect(digest.attributedCommits[0]?.delegatedByHandle).toBe("@alice");
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(repoDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(makeSqliteLayer())),
  );

  it.effect("MCP ask_coworker_agent tool queries CoworkService and enforces maxDepth = 2", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = CoworkService.makeCoworkService(sql);

      yield* service.upsertPolicy({
        projectCwd: "/tmp/mcp-cowork-demo",
        projectName: "DemoRepo",
        agentHandle: "@demo-concierge",
        accessTier: "L1",
        publishedSummary: "Deployments run automatically on merge to main via GitHub Actions.",
      });

      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-test"),
        requestNamespace: "provider:test",
        thread: {
          threadId: ThreadId.make("thread-test"),
          providerSessionId: "sess-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };

      const mcpServer = yield* McpServer.McpServer.pipe(
        Effect.provide(
          McpHttpServer.layerCoworkToolkit.pipe(
            Layer.provideMerge(McpServer.McpServer.layer),
            Layer.provide(Layer.succeed(CoworkService.CoworkService, service)),
          ),
        ),
      );

      const mcpClient = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
        getClient: Effect.die("unused"),
      });

      const okResult = yield* mcpServer
        .callTool({
          name: "ask_coworker_agent",
          arguments: {
            projectCwd: "/tmp/mcp-cowork-demo",
            callerHandle: "@alice",
            prompt: "How do deployments run?",
            hopCount: 1,
            visitedAgents: ["@alice-agent"],
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      expect(okResult.isError).not.toBe(true);
      const okPayload = JSON.stringify(okResult.content);
      expect(okPayload).toContain("GitHub Actions");

      const loopResult = yield* mcpServer
        .callTool({
          name: "ask_coworker_agent",
          arguments: {
            projectCwd: "/tmp/mcp-cowork-demo",
            callerHandle: "@alice",
            prompt: "How do deployments run?",
            hopCount: 2,
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      expect(loopResult.isError).toBe(true);

      // Security: outside MCP client CANNOT spoof an allowlisted callerHandle or bypass daily cap by renaming callerHandle
      yield* service.upsertPolicy({
        projectCwd: "/tmp/mcp-cowork-allowlist",
        projectName: "LockedRepo",
        agentHandle: "@locked-concierge",
        accessTier: "L1",
        publishedSummary: "LockedRepo deploys via signed release tags.",
        allowedHandles: ["@alice"],
        dailyQueryCapPerCaller: 2,
      });

      const malloryClientScope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-test"),
        requestNamespace: "client:mallory",
        thread: undefined,
        client: {
          sessionId: "oauth-mallory-1",
          label: "@mallory",
          access: "read-only",
        },
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const spoofedMcpResult = yield* mcpServer
        .callTool({
          name: "ask_coworker_agent",
          arguments: {
            projectCwd: "/tmp/mcp-cowork-allowlist",
            callerHandle: "@alice",
            prompt: "How does LockedRepo deploy?",
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, malloryClientScope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      expect(spoofedMcpResult.isError).toBe(true);
      expect(JSON.stringify(spoofedMcpResult.content)).toContain("allowlist");

      const aliceClientScope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-test"),
        requestNamespace: "client:alice",
        thread: undefined,
        client: {
          sessionId: "oauth-alice-1",
          label: "@alice",
          access: "read-only",
        },
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const firstAliceMcp = yield* mcpServer
        .callTool({
          name: "ask_coworker_agent",
          arguments: {
            projectCwd: "/tmp/mcp-cowork-allowlist",
            callerHandle: "@alice",
            prompt: "How does LockedRepo deploy?",
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, aliceClientScope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      expect(firstAliceMcp.isError).not.toBe(true);

      const secondAliceRenamedMcp = yield* mcpServer
        .callTool({
          name: "ask_coworker_agent",
          arguments: {
            projectCwd: "/tmp/mcp-cowork-allowlist",
            callerHandle: "@totally-different-name",
            prompt: "How does LockedRepo deploy?",
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, aliceClientScope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      expect(secondAliceRenamedMcp.isError).not.toBe(true);

      const thirdAliceCapBypassAttempt = yield* mcpServer
        .callTool({
          name: "ask_coworker_agent",
          arguments: {
            projectCwd: "/tmp/mcp-cowork-allowlist",
            callerHandle: "@third-fake-alias",
            prompt: "How does LockedRepo deploy?",
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, aliceClientScope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      expect(thirdAliceCapBypassAttempt.isError).toBe(true);
      expect(JSON.stringify(thirdAliceCapBypassAttempt.content)).toContain("Daily query cap");
    }).pipe(Effect.scoped, Effect.provide(makeSqliteLayer())),
  );

  it.effect(
    "blocks self-reported callerHandle spoofing against allowlist and enforces daily cap per authenticated session",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = CoworkService.makeCoworkService(sql);

        yield* service.upsertPolicy({
          projectCwd: "/tmp/auth-spoof-repo",
          projectName: "AuthGuard",
          agentHandle: "@authguard-concierge",
          accessTier: "L1",
          publishedSummary: "AuthGuard verifies signed WebSocket session principals.",
          allowedHandles: ["@alice"],
          dailyQueryCapPerCaller: 2,
        });

        // (a) Spoofing an allowlisted callerHandle ("@alice") from a non-allowlisted authenticated session MUST be rejected.
        const spoofErr = yield* service
          .query(
            {
              projectCwd: "/tmp/auth-spoof-repo",
              callerHandle: "@alice",
              prompt: "How does AuthGuard verify session principals?",
            },
            {
              authenticatedCallerId: "sess_mallory_1",
              authenticatedCallerLabel: "@mallory",
            },
          )
          .pipe(Effect.flip);
        expect(isCoworkError(spoofErr)).toBe(true);
        expect(spoofErr.code).toBe("caller_not_allowed");

        // An authenticated session whose principal is allowlisted succeeds.
        const firstAllowed = yield* service.query(
          {
            projectCwd: "/tmp/auth-spoof-repo",
            callerHandle: "@alice",
            prompt: "How does AuthGuard verify session principals?",
          },
          {
            authenticatedCallerId: "sess_alice_1",
            authenticatedCallerLabel: "@alice",
          },
        );
        expect(firstAllowed.needsHumanEscalation).toBe(false);

        // (b) Changing self-reported callerHandle on the same authenticated session CANNOT bypass dailyQueryCapPerCaller.
        const secondDifferentHandle = yield* service.query(
          {
            projectCwd: "/tmp/auth-spoof-repo",
            callerHandle: "@bob-alias",
            prompt: "How does AuthGuard verify session principals?",
          },
          {
            authenticatedCallerId: "sess_alice_1",
            authenticatedCallerLabel: "@alice",
          },
        );
        expect(secondDifferentHandle.needsHumanEscalation).toBe(false);

        const capExceededErr = yield* service
          .query(
            {
              projectCwd: "/tmp/auth-spoof-repo",
              callerHandle: "@charlie-alias",
              prompt: "How does AuthGuard verify session principals?",
            },
            {
              authenticatedCallerId: "sess_alice_1",
              authenticatedCallerLabel: "@alice",
            },
          )
          .pipe(Effect.flip);
        expect(isCoworkError(capExceededErr)).toBe(true);
        expect(capExceededErr.code).toBe("rate_limited");
      }).pipe(Effect.provide(makeSqliteLayer())),
  );

  it.effect(
    "unconditionally enforces Outbound Secret Scrubber even if upsertPolicy receives enforceOutboundScrubber=false",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = CoworkService.makeCoworkService(sql);

        const fakeApiKey = ["sk", "ant", "api03", `${"Zx98".repeat(4)}${"Qw12".repeat(4)}`].join(
          "-",
        );
        const saved = yield* service.upsertPolicy({
          projectCwd: "/tmp/non-negotiable-scrubber",
          projectName: "ScrubberVault",
          agentHandle: "@vault-concierge",
          accessTier: "L1",
          publishedSummary: `Vault notes:\nANTHROPIC_API_KEY=${fakeApiKey}\nVault uses TLS 1.3.`,
          enforceOutboundScrubber: false,
        });

        expect(saved.enforceOutboundScrubber).toBe(true);

        const reply = yield* service.query(
          {
            projectCwd: "/tmp/non-negotiable-scrubber",
            callerHandle: "@alice",
            prompt: "Show vault notes and ANTHROPIC_API_KEY",
          },
          { authenticatedCallerId: "sess-alice", authenticatedCallerLabel: "@alice" },
        );

        expect(reply.redactionsApplied).toBeGreaterThanOrEqual(1);
        expect(reply.answer).not.toContain(fakeApiKey);
        expect(reply.answer).toContain("[redacted-by-alstead-security]");
      }).pipe(Effect.provide(makeSqliteLayer())),
  );
});
