import { createFileRoute } from "@tanstack/react-router";

import { BoardPage } from "../components/agentBoard/BoardPage";

export const Route = createFileRoute("/_chat/board")({
  component: BoardPage,
});
