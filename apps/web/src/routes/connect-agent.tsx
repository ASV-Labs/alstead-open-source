import { createFileRoute } from "@tanstack/react-router";
import { useMemo } from "react";

import { AuthSurfaceShell } from "../components/auth/AuthSurfaceShell";
import { ConnectAgentSurface } from "../components/auth/ConnectAgentSurface";

const REQUIRED_AUTHORIZATION_PARAMS = ["client_id", "redirect_uri"] as const;

function hasRequiredAuthorizationParams(search: string): boolean {
  const params = new URLSearchParams(search);
  return REQUIRED_AUTHORIZATION_PARAMS.every((key) => {
    const value = params.get(key);
    return value !== null && value.trim().length > 0;
  });
}

function ConnectAgentRoute() {
  const hasParams = useMemo(() => hasRequiredAuthorizationParams(window.location.search), []);

  if (!hasParams) {
    return (
      <AuthSurfaceShell>
        <p className="text-3xs font-semibold tracking-widest text-primary uppercase">
          Agent sign-in
        </p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
          This sign-in cannot continue
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          This link is missing required sign-in details.
        </p>
        <p className="mt-4 text-sm text-muted-foreground">
          Close this page and start the sign-in again from your agent.
        </p>
      </AuthSurfaceShell>
    );
  }

  return <ConnectAgentSurface />;
}

export const Route = createFileRoute("/connect-agent")({
  component: ConnectAgentRoute,
});
