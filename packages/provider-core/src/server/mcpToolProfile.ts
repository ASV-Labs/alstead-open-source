import type { AgentToolProfile } from "@t3tools/contracts";

import { T3_CODE_LEAN_ORCHESTRATION_INSTRUCTIONS } from "./orchestrationInstructions.ts";

/**
 * Which of Workshop's MCP tools a session lists, as the `agentToolProfile` setting picks it. Tool
 * text is the same in every profile: lean only leaves tools out, so a lean tool accepts everything
 * its full counterpart does, and a session never sees both.
 */
export type McpToolProfile = AgentToolProfile;

/**
 * Tools a lean session lists: orchestration, threads, pending questions, projects, worktrees,
 * secrets and scheduling, which the orchestration instructions name. Device, preview, HTML, pull
 * request, attachment, environment, queue, fork, merge-back, transfer and workflow tools are left
 * out, not deferred.
 * An allowlist, so a new tool stays out of lean until someone weighs its schema cost here.
 */
export const LEAN_MCP_TOOL_NAMES: ReadonlyArray<string> = [
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "request_secret",
  "schedule_task",
  "list_scheduled_tasks",
  "update_scheduled_task",
  "delete_scheduled_task",
  "create_threads",
  "t3_thread_launch",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_update",
  "t3_thread_send",
  "t3_thread_wait",
  "t3_thread_interrupt",
  "t3_thread_search",
  "t3_thread_configuration",
  "t3_thread_configure",
  "t3_thread_organize",
  "t3_pending_request_list",
  "t3_pending_request_read",
  "t3_pending_request_respond",
  "t3_project_list",
  "t3_project_read",
  "t3_project_create",
  "t3_project_update",
  "t3_project_delete",
  "t3_project_clone",
  "t3_worktree_handoff",
  "t3_worktree_status",
  "t3_worktree_list",
];

const LEAN = new Set(LEAN_MCP_TOOL_NAMES);

/** Whether a profile lists a tool, by its bare name. */
export const isMcpToolInProfile = (name: string, profile: McpToolProfile) =>
  profile === "full" || LEAN.has(name);

/**
 * The profile a new provider session gets. `agentToolProfile: "lean"` forces lean everywhere;
 * otherwise Codex linked to an enabled model server follows `localCodexToolProfile`, since a
 * local model pays most for a long tool list, and every other session is full.
 */
export const sessionToolProfile = (input: {
  readonly agentToolProfile: McpToolProfile;
  readonly localCodexToolProfile: McpToolProfile;
  readonly driver: string | undefined;
  readonly linkedToModelServer: boolean;
}): McpToolProfile => {
  if (input.agentToolProfile === "lean") return "lean";
  return input.driver === "codex" && input.linkedToModelServer
    ? input.localCodexToolProfile
    : "full";
};

/**
 * The orchestration text a lean session gets instead of the full one: it lists no HTML render or
 * preview tools, so the visuals section is left out. The tool-use eval reads it from here.
 */
export const LEAN_ORCHESTRATION_INSTRUCTIONS = T3_CODE_LEAN_ORCHESTRATION_INSTRUCTIONS;
