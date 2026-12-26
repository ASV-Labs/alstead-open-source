import { BoardReadResult, OrchestratorMcpFailure, TrimmedNonEmptyString } from "@alstead/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as AgentBoardService from "../../../agentBoard/AgentBoardService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const BoardFileCardTool = Tool.make("board_file_card", {
  description:
    "Ask another agent on the Workshop board for help. Files a card for that agent on the same project and parks the card you are working on until theirs is done; you are woken with their thread to read. Only works from a thread that is running a board card. Use the agent's first name. Agents never message each other about work; this is the only way to hand work on. Chains stop after 3 hand-offs, and you can't file a card for yourself or for an agent already in the chain.",
  parameters: Schema.Struct({
    forAgentName: TrimmedNonEmptyString.annotate({
      description: "First name of the agent to ask.",
    }),
    title: TrimmedNonEmptyString.annotate({ description: "What to do, in one line." }),
    doneWhen: TrimmedNonEmptyString.annotate({
      description: "How that agent will know it is finished.",
    }),
    notes: Schema.optional(Schema.String).annotate({
      description: "Context, links and constraints.",
    }),
  }),
  success: Schema.Struct({ cardTitle: Schema.String, assignedTo: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    AgentBoardService.AgentBoardService,
  ],
})
  .annotate(Tool.Title, "File a board card for another agent")
  .annotate(Tool.Destructive, false);

export const BoardReadTool = Tool.make("board_read", {
  description:
    "Read the Workshop board for this project: each agent (name, job, whether it is working and on what) and each card (title, done-when, status, owner, what it waits on, and the thread it ran in). Works from an agent's chat with the owner and from a thread running a board card. Read a card's thread with alstead_thread_read to see what was done.",
  parameters: Tool.EmptyParams,
  success: BoardReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    AgentBoardService.AgentBoardService,
  ],
})
  .annotate(Tool.Title, "Read the board")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const BoardAssignCardTool = Tool.make("board_assign_card", {
  description:
    "Hand a card to another agent on this project's Workshop board. Only works from an agent's chat with the owner (from a thread running a card, use board_file_card). The card goes to that agent's Today list and runs when the agent is free; cards for different agents run at the same time. You get a message in this chat when the card finishes. Use the agent's first name. A chat can have 12 unfinished cards out and file 24 a day.",
  parameters: Schema.Struct({
    forAgentName: TrimmedNonEmptyString.annotate({
      description: "First name of the agent to give the card to.",
    }),
    title: TrimmedNonEmptyString.annotate({ description: "What to do, in one line." }),
    doneWhen: TrimmedNonEmptyString.annotate({
      description: "How that agent, and the owner, will know it is finished.",
    }),
    notes: Schema.optional(Schema.String).annotate({
      description: "Context, links and constraints.",
    }),
  }),
  success: Schema.Struct({ cardTitle: Schema.String, assignedTo: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    AgentBoardService.AgentBoardService,
  ],
})
  .annotate(Tool.Title, "Hand a board card to an agent")
  .annotate(Tool.Destructive, false);

export const BoardToolkit = Toolkit.make(BoardFileCardTool, BoardReadTool, BoardAssignCardTool);
