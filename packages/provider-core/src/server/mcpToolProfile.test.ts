import { assert, describe, it } from "@effect/vitest";

import {
  LEAN_MCP_TOOL_NAMES,
  LEAN_ORCHESTRATION_INSTRUCTIONS,
  isMcpToolInProfile,
  sessionToolProfile,
} from "./mcpToolProfile.ts";
import {
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPromptForFirstRun,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("MCP tool profiles", () => {
  it("full lists every tool, a later one included", () => {
    for (const name of ["delegate_task", "device_open", "alstead_future_tool"]) {
      assert.isTrue(isMcpToolInProfile(name, "full"), name);
    }
  });

  it("lean keeps orchestration, thread, project, worktree, secret and scheduling tools", () => {
    for (const name of [
      "orchestrator_capabilities",
      "delegate_task",
      "request_secret",
      "schedule_task",
      "update_scheduled_task",
      "alstead_thread_launch",
      "alstead_thread_configuration",
      "alstead_pending_request_respond",
      "alstead_project_update",
      "alstead_worktree_status",
    ]) {
      assert.isTrue(isMcpToolInProfile(name, "lean"), name);
    }
  });

  it("lean leaves out device, preview, HTML, pull request and other tools", () => {
    for (const name of [
      "device_list",
      "preview_open",
      "alstead_preview_list",
      "html_preview",
      "html_render",
      "link_pull_request",
      "write_pull_request_guides",
      "alstead_attachment_prepare_upload",
      "alstead_environment_preferences_update",
      "alstead_queue_list",
      "alstead_workflow_stop",
      "alstead_thread_fork",
      "alstead_thread_merge_back",
      "alstead_thread_transfers",
    ]) {
      assert.isFalse(isMcpToolInProfile(name, "lean"), name);
      assert.isTrue(isMcpToolInProfile(name, "full"), name);
    }
  });

  it("a tool added later stays out of lean until it is listed", () => {
    assert.isFalse(isMcpToolInProfile("alstead_future_tool", "lean"));
  });

  it("lists each lean tool once", () => {
    assert.strictEqual(new Set(LEAN_MCP_TOOL_NAMES).size, LEAN_MCP_TOOL_NAMES.length);
  });
});

describe("session tool profile", () => {
  const codexOnModelServer = {
    agentToolProfile: "full",
    localCodexToolProfile: "lean",
    driver: "codex",
    linkedToModelServer: true,
  } as const;

  it("gives Codex on a model server the local Codex profile", () => {
    assert.strictEqual(sessionToolProfile(codexOnModelServer), "lean");
    assert.strictEqual(
      sessionToolProfile({ ...codexOnModelServer, localCodexToolProfile: "full" }),
      "full",
    );
  });

  it("keeps Codex without a model server and other drivers on a model server full", () => {
    assert.strictEqual(
      sessionToolProfile({ ...codexOnModelServer, linkedToModelServer: false }),
      "full",
    );
    for (const driver of ["claudeAgent", "opencode", undefined]) {
      assert.strictEqual(sessionToolProfile({ ...codexOnModelServer, driver }), "full", driver);
    }
  });

  it("is lean everywhere when the agent tool profile is lean", () => {
    for (const driver of ["codex", "claudeAgent"]) {
      for (const linkedToModelServer of [true, false]) {
        assert.strictEqual(
          sessionToolProfile({
            agentToolProfile: "lean",
            localCodexToolProfile: "full",
            driver,
            linkedToModelServer,
          }),
          "lean",
        );
      }
    }
  });
});

describe("lean orchestration instructions", () => {
  it("are the full text without the visuals section", () => {
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "### Showing visuals");
    assert.notInclude(LEAN_ORCHESTRATION_INSTRUCTIONS, "html_");
    assert.notInclude(LEAN_ORCHESTRATION_INSTRUCTIONS, "Showing visuals");
    assert.isTrue(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS.startsWith(LEAN_ORCHESTRATION_INSTRUCTIONS.trimEnd()),
    );
  });

  it("name only tools lean lists", () => {
    const named = [...LEAN_ORCHESTRATION_INSTRUCTIONS.matchAll(/`([a-z0-9]+_[a-z0-9_]+)`/g)]
      .map(([, name]) => name!)
      .filter((name) => !name.startsWith("mcp__"));
    assert.isNotEmpty(named);
    for (const name of named) assert.isTrue(isMcpToolInProfile(name, "lean"), name);
  });

  it("reach every provider channel only for a lean session", () => {
    const prompt = "Inspect the repository.";
    assert.strictEqual(t3OrchestrationSystemPrompt(true), T3_CODE_ORCHESTRATION_INSTRUCTIONS);
    assert.strictEqual(
      t3OrchestrationSystemPrompt(true, "full"),
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
    );
    assert.strictEqual(t3OrchestrationSystemPrompt(true, "lean"), LEAN_ORCHESTRATION_INSTRUCTIONS);
    assert.include(
      t3OrchestrationPromptForFirstRun({ prompt, runOrdinal: 1, hasT3Mcp: true }),
      "html_render",
    );
    assert.notInclude(
      t3OrchestrationPromptForFirstRun({
        prompt,
        runOrdinal: 1,
        hasT3Mcp: true,
        toolProfile: "lean",
      }),
      "html_render",
    );
    const acp = (toolProfile?: "lean") =>
      t3AcpPromptWithInstructions({
        prompt,
        state: { interactionMode: "default", hasT3Mcp: true, toolProfile },
      });
    assert.include(acp(), "preview_status");
    assert.include(acp(), "html_render");
    // Lean lists no preview tools, so the browser text goes with the visuals section.
    assert.notInclude(acp("lean"), "preview_status");
    assert.notInclude(acp("lean"), "html_render");
  });
});
