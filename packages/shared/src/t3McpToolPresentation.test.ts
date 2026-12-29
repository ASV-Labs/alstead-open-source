import { describe, expect, it } from "vite-plus/test";

import { T3_MCP_TOOL_NAMES, resolveT3McpToolPresentation } from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every Alstead Workshop tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__alstead__",
        "mcp__alstead-workshop__",
        "mcp__alstead_workshop__",
        "Alstead.",
        "alstead/",
        "alstead-workshop:",
        "mcp_alstead_",
        "Alstead Workshop ",
        "alstead · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
  it("pretty prints Claude and Cursor Workshop MCP tool names", () => {
    expect(resolveT3McpToolPresentation("mcp__alstead__alstead_thread_read")).toEqual({
      displayName: "Read a Workshop thread",
      logo: "alstead",
    });
  });

  it("pretty prints Codex Workshop MCP tool names", () => {
    expect(resolveT3McpToolPresentation("alstead.create_threads")).toEqual({
      displayName: "Create Workshop threads",
      logo: "alstead",
    });
  });

  it("pretty prints thread metadata updates", () => {
    expect(resolveT3McpToolPresentation("mcp__alstead__alstead_thread_update")).toEqual({
      displayName: "Update Workshop thread metadata",
      logo: "alstead",
    });
  });

  it("pretty prints bare Workshop MCP toolkit names", () => {
    expect(resolveT3McpToolPresentation("list_scheduled_tasks")).toEqual({
      displayName: "List scheduled tasks",
      logo: "alstead",
    });
  });

  it("pretty prints worktree Workshop MCP tool names", () => {
    expect(resolveT3McpToolPresentation("mcp__alstead__alstead_worktree_handoff")).toEqual({
      displayName: "Hand off thread to a git worktree",
      logo: "alstead",
    });
    expect(resolveT3McpToolPresentation("alstead.alstead_worktree_status")).toEqual({
      displayName: "Get thread worktree status",
      logo: "alstead",
    });
  });

  it("pretty prints preview Workshop MCP tool names", () => {
    expect(resolveT3McpToolPresentation("Alstead.preview_open")).toEqual({
      displayName: "Open a page in the preview browser",
      logo: "alstead",
    });
    expect(resolveT3McpToolPresentation("mcp__alstead__preview_status")).toEqual({
      displayName: "Get preview browser status",
      logo: "alstead",
    });
  });

  it("matches the separator variants ACP registry agents emit", () => {
    for (const name of [
      "mcp_alstead_delegate_task",
      "alstead:delegate_task",
      "alstead-workshop/delegate_task",
      "alstead delegate_task",
      "Alstead Workshop delegate_task",
      "alstead__delegate_task",
    ]) {
      expect(resolveT3McpToolPresentation(name)?.displayName).toBe("Delegate a child task");
    }
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveT3McpToolPresentation("alstead-thread_opencode2-adapter_delegate_task")?.displayName,
    ).toBe("Delegate a child task");
    expect(resolveT3McpToolPresentation("alstead-thread_opencode2-adapter_not_a_tool")).toBeNull();
  });

  it("keeps unknown MCP tools on the generic renderer path", () => {
    expect(resolveT3McpToolPresentation("mcp__github__search_issues")).toBeNull();
    expect(resolveT3McpToolPresentation("alstead.not_a_real_tool")).toBeNull();
  });
});
