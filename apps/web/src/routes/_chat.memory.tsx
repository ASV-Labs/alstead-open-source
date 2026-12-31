import { createFileRoute } from "@tanstack/react-router";

import { MemoryHubPage } from "../components/memory/MemoryHubPage";

export const Route = createFileRoute("/_chat/memory")({
  component: MemoryHubPage,
});
