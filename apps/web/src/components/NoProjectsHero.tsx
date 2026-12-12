import { Link } from "@tanstack/react-router";
import {
  BotIcon,
  CheckIcon,
  CircleDashedIcon,
  LinkIcon,
  MessageSquareDashedIcon,
  PlusIcon,
} from "lucide-react";

import { openAddProjectDialog } from "./AddProjectDialog";
import { isElectron } from "../env";
import { useScratchProject } from "../hooks/useScratchProject";
import { cn } from "../lib/utils";
import { getOnboardingProviderState } from "../onboarding/providerReadiness.logic";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useActiveEnvironmentId, useServerConfigs } from "../state/entities";
import {
  getNoProjectsProviderSearch,
  getNoProjectsHeroPresentation,
  selectNoProjectsReadinessEnvironmentId,
} from "./NoProjectsHero.logic";
import { Button } from "./ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

export function NoProjectsHero() {
  const { isReady: environmentsReady } = useEnvironments();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const activeEnvironmentId = useActiveEnvironmentId();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  const readinessEnvironmentId = selectNoProjectsReadinessEnvironmentId({
    activeEnvironmentId,
    primaryEnvironmentId,
    connectedEnvironmentIds,
  });
  const serverConfig =
    readinessEnvironmentId === null ? null : (serverConfigs.get(readinessEnvironmentId) ?? null);
  const providers = serverConfig?.providers ?? [];
  const { scratchEnvironmentId, startScratchThread } = useScratchProject();
  const scratchTargetEnvironmentId = scratchEnvironmentId(readinessEnvironmentId);
  const hasReadyProvider = providers.some(
    (provider) => getOnboardingProviderState(provider) === "ready",
  );
  const presentation = getNoProjectsHeroPresentation({
    environmentsReady,
    connectedEnvironmentCount: connectedEnvironmentIds.length,
    providerSnapshotReady: serverConfig !== null,
    hasReadyProvider,
    canStartScratch: scratchTargetEnvironmentId !== null,
  });

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="scene-see-through flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <Empty size="hero" className="flex-1">
          <div className="w-full max-w-xl px-6 py-12 sm:px-8">
            <EmptyHeader className="max-w-none">
              <WorkspaceReadinessSteps
                state={presentation.state}
                connectionReady={connectedEnvironmentIds.length > 0}
                providerReady={hasReadyProvider}
              />
              <EmptyTitle>{presentation.title}</EmptyTitle>
              <EmptyDescription>{presentation.description}</EmptyDescription>
              <div className="mt-6 flex flex-wrap justify-center gap-2">
                {presentation.primaryAction === null ? (
                  <Button size="sm" disabled aria-live="polite">
                    <CircleDashedIcon className="size-4" />
                    Checking readiness
                  </Button>
                ) : presentation.primaryAction.kind === "link" ? (
                  <Button
                    render={
                      <Link
                        to={presentation.primaryAction.to}
                        search={
                          presentation.primaryAction.to === "/settings/providers" &&
                          readinessEnvironmentId !== null
                            ? getNoProjectsProviderSearch(readinessEnvironmentId)
                            : {}
                        }
                      />
                    }
                    size="sm"
                  >
                    {presentation.state === "connection" ? (
                      <LinkIcon className="size-4" />
                    ) : (
                      <BotIcon className="size-4" />
                    )}
                    {presentation.primaryAction.label}
                  </Button>
                ) : (
                  <Button size="sm" onClick={openAddProjectDialog}>
                    <PlusIcon className="size-4" />
                    {presentation.primaryAction.label}
                  </Button>
                )}
                {presentation.showScratchAction && scratchTargetEnvironmentId !== null ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void startScratchThread(scratchTargetEnvironmentId)}
                  >
                    <MessageSquareDashedIcon className="size-4" />
                    Start a scratch thread
                  </Button>
                ) : null}
              </div>
            </EmptyHeader>
          </div>
        </Empty>
      </div>
    </SidebarInset>
  );
}

function WorkspaceReadinessSteps({
  state,
  connectionReady,
  providerReady,
}: {
  readonly state: ReturnType<typeof getNoProjectsHeroPresentation>["state"];
  readonly connectionReady: boolean;
  readonly providerReady: boolean;
}) {
  const steps = [
    { label: "Connection", complete: connectionReady, active: state === "connection" },
    { label: "Agent", complete: providerReady, active: state === "provider" },
    { label: "Project", complete: false, active: state === "project" },
  ];

  return (
    <ol
      aria-label="Setup readiness"
      className="mb-6 grid w-full grid-cols-[1.2fr_0.8fr_1fr] overflow-hidden rounded-xl border border-border/70 bg-card/35 text-left sm:grid-cols-3"
    >
      {steps.map((step, index) => (
        <li
          key={step.label}
          aria-current={step.active ? "step" : undefined}
          className={cn(
            "flex min-w-0 items-center gap-1.5 px-2 py-2.5 text-xs sm:gap-2 sm:px-3",
            index > 0 && "border-l border-border/70",
            step.active ? "bg-accent/55 text-foreground" : "text-muted-foreground",
          )}
        >
          <span
            className={cn(
              "flex size-5 shrink-0 items-center justify-center rounded-full border",
              step.complete
                ? "border-primary/30 bg-primary/10 text-primary"
                : step.active
                  ? "border-foreground/25 bg-background text-foreground"
                  : "border-border bg-background/50",
            )}
          >
            {step.complete ? <CheckIcon className="size-3" aria-hidden /> : index + 1}
          </span>
          <span className="truncate font-medium">{step.label}</span>
        </li>
      ))}
    </ol>
  );
}
