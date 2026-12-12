import { createFileRoute } from "@tanstack/react-router";

import { HerdPanel } from "../components/herd/HerdPanel";

/** The Herd panel's page, shown in its own small window from the menu bar. */
export const Route = createFileRoute("/herd")({
  component: HerdRouteView,
});

function HerdRouteView() {
  const { authGateState } = Route.useRouteContext();
  return (
    <HerdPanel
      connected={
        authGateState.status === "authenticated" || authGateState.status === "hosted-static"
      }
    />
  );
}
