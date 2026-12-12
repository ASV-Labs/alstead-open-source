import { createFileRoute } from "@tanstack/react-router";
import { useCallback } from "react";

import { LocalModelsSettingsPanel } from "../components/settings/LocalModelsSettings";

export interface LocalModelsSettingsSearch {
  /** Opens Use a local model. */
  readonly setup?: "local";
  /** Opens Find server for this model server id. */
  readonly find?: string;
}

export function validateLocalModelsSearch(raw: Record<string, unknown>): LocalModelsSettingsSearch {
  return {
    ...(raw.setup === "local" ? { setup: "local" } : {}),
    ...(typeof raw.find === "string" && raw.find !== "" ? { find: raw.find } : {}),
  };
}

function SettingsLocalModelsRoute() {
  const { setup, find } = Route.useSearch();
  const navigate = Route.useNavigate();
  const clearRequest = useCallback(
    () =>
      void navigate({
        search: ({ setup: _setup, find: _find, ...rest }) => rest,
        replace: true,
      }),
    [navigate],
  );
  return (
    <LocalModelsSettingsPanel
      request={
        setup === "local"
          ? { kind: "setup" }
          : find !== undefined
            ? { kind: "find", serverId: find }
            : null
      }
      onRequestHandled={clearRequest}
    />
  );
}

export const Route = createFileRoute("/settings/local-models")({
  validateSearch: validateLocalModelsSearch,
  component: SettingsLocalModelsRoute,
});
