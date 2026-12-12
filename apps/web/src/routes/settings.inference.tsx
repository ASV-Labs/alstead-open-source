import { createFileRoute, redirect } from "@tanstack/react-router";

import { validateLocalModelsSearch } from "./settings.local-models";

// Inference became part of Settings → Local models in 1.3.0. Old links, bookmarks and the
// desktop's saved last page still land here, so send them on with their request.
export const Route = createFileRoute("/settings/inference")({
  validateSearch: validateLocalModelsSearch,
  beforeLoad: ({ search }) => {
    throw redirect({ to: "/settings/local-models", search, replace: true });
  },
});
