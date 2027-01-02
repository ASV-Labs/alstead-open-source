import { createFileRoute } from "@tanstack/react-router";

import { AppStudioPage } from "../components/files/AppStudioPage";

export const Route = createFileRoute("/_chat/apps")({
  component: AppStudioPage,
});
