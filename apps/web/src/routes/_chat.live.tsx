import { createFileRoute } from "@tanstack/react-router";

import { LiveAgentsPage } from "../components/liveAgents/LiveAgentsPage";

export const Route = createFileRoute("/_chat/live")({
  component: LiveAgentsPage,
});
