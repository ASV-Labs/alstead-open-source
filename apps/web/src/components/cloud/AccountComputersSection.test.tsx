import type { EnvironmentId } from "@alstead/contracts";
import type { RelayClientEnvironmentRecord } from "@alstead/contracts/relay";
import { RegistryProvider } from "@effect/atom-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { AccountComputersSection, T3ConnectEnvironmentRow } from "./AccountComputersSection";

const environment: RelayClientEnvironmentRecord = {
  environmentId: "environment-1" as EnvironmentId,
  label: "Studio Mac",
  endpoint: {
    httpBaseUrl: "https://studio.example.com",
    wsBaseUrl: "wss://studio.example.com",
    providerKind: "cloudflare_tunnel",
  },
  linkedAt: "2026-08-12T12:00:00.000Z",
};

function renderRow({
  confirmationOpen = false,
  mutationPending = false,
}: {
  readonly confirmationOpen?: boolean;
  readonly mutationPending?: boolean;
} = {}) {
  return renderToStaticMarkup(
    <T3ConnectEnvironmentRow
      environment={environment}
      confirmationOpen={confirmationOpen}
      mutationPending={mutationPending}
      onConfirmationChange={vi.fn()}
      onDeregister={vi.fn()}
    />,
  );
}

describe("account computer row", () => {
  it("keeps deregistration confirmation inline and collapsed by default", () => {
    const markup = renderRow();

    expect(markup).toContain("Studio Mac");
    expect(markup).toContain("Deregister");
    expect(markup).not.toContain("Deregister computer");
    expect(markup).not.toContain("Confirm deregistration of Studio Mac");
  });

  it("expands the confirmation content beneath the computer row", () => {
    const markup = renderRow({ confirmationOpen: true });

    expect(markup).toContain("Deregister computer");
    expect(markup).toContain("“Studio Mac” will be removed from this account.");
    expect(markup).toContain("Confirm deregistration of Studio Mac");
    expect(markup).toContain("Local connections on your devices are not changed.");
    expect(markup).toContain("Cancel");
  });

  it("locks the confirmation actions while deregistration is pending", () => {
    const markup = renderRow({ confirmationOpen: true, mutationPending: true });

    expect(markup).toContain("Deregistering…");
    expect(markup.match(/ disabled=""/g)).toHaveLength(3);
  });

  it("mounts ComputeClusterPanel inside AccountComputersSection", () => {
    const markup = renderToStaticMarkup(
      <RegistryProvider>
        <AccountComputersSection />
      </RegistryProvider>,
    );

    expect(markup).toContain("Computers");
    expect(markup).toContain("Compute Cluster");
    expect(markup).toContain("Memory you can use");
  });
});
