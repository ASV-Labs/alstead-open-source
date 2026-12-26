import type { McpInvocationScope } from "./McpInvocationContext.ts";

/**
 * The MCP `initialize` instructions for an agent that connects from outside
 * Haven: what Haven is, what this session may do, where to start, and its
 * limits. Built from the session's own access so it never claims a tool the
 * session cannot call. Agents Haven launched inside a thread learn Haven from
 * their provider instructions (`@alstead/provider-core`'s
 * orchestrationInstructions), so they get none here.
 */
export const outsideAgentInstructions = (scope: McpInvocationScope | undefined) => {
  const client = scope?.thread === undefined ? scope?.client : undefined;
  if (client === undefined) return undefined;
  const intro =
    "Alstead Workshop is its owner's always-on environment for coding agents. A project is a directory on the Alstead Workshop host. A thread is a durable conversation in a project where an agent such as Codex or Claude Code works; it keeps its timeline, results, and the pull requests it opened. You are connected from outside Alstead Workshop as an MCP client the owner approved, so you have no thread of your own: pass projectId and threadId explicitly, and tool text about this thread or the calling thread does not apply to you.";
  const access =
    client.access === "read-only"
      ? "Your access is read-only. You can observe projects, threads and their results, see which providers and models are available, and read pull request links and review guides. You cannot start, message, stop, or change anything."
      : `You may operate threads up to runtime mode \`${client.access}\`. You can read everything, start threads with alstead_thread_launch, message and steer them with alstead_thread_send, interrupt them with alstead_thread_interrupt, and answer their questions. ${
          client.access === "full-access"
            ? "You may also manage projects and environment preferences, and run scheduled tasks on demand."
            : `A thread you start or change runs with at most \`${client.access}\`; threads that run with broader permissions are read-only to you. Managing projects and environment preferences needs full access.`
        }`;
  const start =
    client.access === "read-only"
      ? "Start with alstead_project_list, then alstead_thread_list with a projectId, and alstead_thread_read to read a thread. alstead_thread_wait follows a running one."
      : "Start with alstead_project_list and orchestrator_capabilities (providers and models), then alstead_thread_list with a projectId and alstead_thread_read. Follow work you start with alstead_thread_wait.";
  const limits =
    "This session reaches Alstead Workshop only through these tools on /mcp; it is not a sign-in to the host or to the Alstead Workshop app. When a task needs access you do not have, say so and ask the owner to grant it rather than working around the limit.";
  return [intro, access, start, limits].join("\n\n");
};
