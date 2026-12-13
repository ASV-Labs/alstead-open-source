// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SourceControlProviderError, SourceControlProviderKind } from "@t3tools/contracts";
import {
  appendAgentCommitTrailers,
  parseAgentCommitTrailers,
} from "@t3tools/shared/agentAttribution";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

async function runGit(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout;
}

describe("GitManager enforced agent commit attribution (RFC-001)", () => {
  it.effect(
    "appends standardized multi-agent trailers on runStackedAction commit and stays idempotent",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-git-attr-")),
        );

        try {
          yield* Effect.promise(async () => {
            await runGit(repoDir, ["init"]);
            await runGit(repoDir, ["config", "user.name", "Charles"]);
            await runGit(repoDir, ["config", "user.email", "charles@example.com"]);
            await NodeFSP.writeFile(NodePath.join(repoDir, "README.md"), "# Demo\n", "utf8");
            await runGit(repoDir, ["add", "README.md"]);
            await runGit(repoDir, ["commit", "-m", "chore: init"]);
            await NodeFSP.writeFile(
              NodePath.join(repoDir, "feature.ts"),
              "export const x = 1;\n",
              "utf8",
            );
          });

          const layerServerConfig = ServerConfig.layerTest(repoDir, {
            prefix: "t3-git-attr-",
          }).pipe(Layer.provide(NodeServices.layer));
          const layerVcsDriver = GitVcsDriver.layer.pipe(
            Layer.provideMerge(VcsProcess.layer),
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(layerServerConfig),
          );
          const layerStores = Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
            Layer.provideMerge(SqlitePersistence.layerMemory),
          );
          const layerManager = Layer.mergeAll(
            Layer.mock(TextGeneration.TextGeneration)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([]),
            }),
            Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
              runForThread: () => Effect.succeed({ status: "no-script" as const }),
            }),
            ServerSettings.layerTest({}),
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              resolveLink: () => undefined,
              resolve: ({ cwd }) =>
                Effect.fail(
                  new SourceControlProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "resolve",
                    cwd,
                    detail: "no remote in test",
                  }),
                ),
              discover: Effect.succeed([]),
            }),
          ).pipe(
            Layer.provideMerge(layerVcsDriver),
            Layer.provideMerge(layerStores),
            Layer.provideMerge(NodeServices.layer),
          );

          const manager = yield* GitManager.make.pipe(Effect.provide(layerManager));

          const attribution = {
            agents: [
              {
                agentId: "claude-sonnet",
                displayName: "Claude Sonnet",
                provider: "claudeAgent",
                model: "claude-sonnet-4-6",
                ownerHandle: "@alice",
              },
              {
                agentId: "codex-reviewer",
                displayName: "Codex Reviewer",
                provider: "codex",
                model: "gpt-5.4",
                ownerHandle: "@charles",
              },
            ],
            operatorHandle: "@charles",
            delegatedByHandle: "@alice",
            accessTier: "L3" as const,
            sessionId: "cws_multi_agent_1",
          };

          const first = yield* manager.runStackedAction({
            actionId: "attr-commit-1",
            cwd: repoDir,
            action: "commit",
            commitMessage: "feat: implement shared rate limiter\n\nIncludes backoff jitter.",
            commitAttribution: attribution,
          });

          expect(first.commit.status).toBe("created");
          const firstRawMsg = yield* Effect.promise(() =>
            runGit(repoDir, ["log", "-1", "--format=%B"]),
          );
          const parsedFirst = parseAgentCommitTrailers(firstRawMsg);
          expect(parsedFirst.coAuthors).toEqual([
            "Claude Sonnet <agent+claudeagent@alstead.local>",
            "Codex Reviewer <agent+codex@alstead.local>",
          ]);
          expect(parsedFirst.agents).toEqual([
            "claude-sonnet@alice [claude-sonnet-4-6]",
            "codex-reviewer@charles [gpt-5.4]",
          ]);
          expect(parsedFirst.operatorHandle).toBe("@charles");
          expect(parsedFirst.delegatedByHandle).toBe("@alice");
          expect(parsedFirst.accessTier).toBe("L3");
          expect(parsedFirst.sessionId).toBe("cws_multi_agent_1");

          // Second commit: commitMessage already carries the exact trailers -> idempotent (no duplicates!)
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(repoDir, "feature.ts"),
              "export const x = 2;\n",
              "utf8",
            ),
          );
          const preAttributedMsg = appendAgentCommitTrailers(
            "fix: tune backoff ceiling",
            attribution,
          );
          const second = yield* manager.runStackedAction({
            actionId: "attr-commit-2",
            cwd: repoDir,
            action: "commit",
            commitMessage: preAttributedMsg,
            commitAttribution: attribution,
          });

          expect(second.commit.status).toBe("created");
          const secondRawMsg = yield* Effect.promise(() =>
            runGit(repoDir, ["log", "-1", "--format=%B"]),
          );
          const parsedSecond = parseAgentCommitTrailers(secondRawMsg);
          expect(parsedSecond.coAuthors.length).toBe(2);
          expect(parsedSecond.agents.length).toBe(2);
          expect(secondRawMsg.match(/^Alstead-Session:/gm)?.length).toBe(1);
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(repoDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.scoped),
  );
});
