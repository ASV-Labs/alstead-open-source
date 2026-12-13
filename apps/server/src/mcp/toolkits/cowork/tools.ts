import {
  CoworkReplyReceipt,
  NonNegativeInt,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as CoworkService from "../../../cowork/CoworkService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const AskCoworkerAgentTool = Tool.make("ask_coworker_agent", {
  description:
    "Ask a teammate's opted-in Alstead Co-Work Concierge agent a read-only question about their project. Enforces the host project's L0-L4 trust ladder, mandatory outbound secret scrubbing, and a hard agent-to-agent anti-loop cap (maxDepth = 2).",
  parameters: Schema.Struct({
    projectCwd: TrimmedNonEmptyString.annotate({
      description: "Project directory of the teammate's opted-in Co-Work agent.",
    }),
    callerHandle: TrimmedNonEmptyString.annotate({
      description: "Caller handle (for example, @alice).",
    }),
    prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)).annotate({
      description: "Question to ask the teammate's Co-Work Concierge agent.",
    }),
    callerAgentId: Schema.optional(TrimmedNonEmptyString).annotate({
      description: "Optional identifier of the calling agent.",
    }),
    hopCount: Schema.optional(NonNegativeInt).annotate({
      description: "Current agent-to-agent hop count (hard-capped at maxDepth = 2).",
    }),
    visitedAgents: Schema.optional(Schema.Array(TrimmedNonEmptyString)).annotate({
      description: "List of already-visited agent handles to prevent circular loops.",
    }),
  }),
  success: CoworkReplyReceipt,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, CoworkService.CoworkService],
})
  .annotate(Tool.Title, "Ask a coworker's agent")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const CoworkToolkit = Toolkit.make(AskCoworkerAgentTool);
