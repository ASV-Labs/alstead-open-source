import {
  buildAgentsDashboard,
  dashboardCardMatches,
  type DashboardCard,
  type DashboardColumn,
} from "@alstead/client-runtime/state/agents-dashboard";
import type { EnvironmentId } from "@alstead/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";

import { cn } from "~/lib/utils";
import { deriveProviderEntriesByEnvironment } from "../../providerInstances";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "../../state/environments";
import { useProjects, useServerConfigs, useThreadShells } from "../../state/entities";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { THREAD_LIGHT_TEXT, ThreadLightDot, ThreadLightIcon } from "../ThreadLight";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { isElectron } from "../../env";
import { WorkspaceBackButton } from "../WorkspaceBackButton";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { canRestartThread, useRestartThread } from "./useRestartThread";

const COLUMNS: ReadonlyArray<{ readonly key: DashboardColumn; readonly label: string }> = [
  { key: "needs-you", label: "Needs you" },
  { key: "working", label: "Working" },
  { key: "done", label: "Done" },
  { key: "idle", label: "Idle" },
];

/** Cards that need you tint amber and finished ones green, as in Orca. */
const COLUMN_TINT: Record<DashboardColumn, string> = {
  "needs-you": "bg-warning-surface/70",
  working: "bg-card/80",
  done: "bg-success/10",
  idle: "bg-card/60",
};

/** Re-renders once a minute so ages and the idle cutoff stay true. */
function useMinuteTick(): string {
  const [now, setNow] = useState(() => new Date().toISOString());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date().toISOString()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/**
 * Live agents: every thread across every project and computer, in Needs you /
 * Working / Done / Idle. Idle is hidden until asked for. Clicking a card opens
 * the thread; subagents are listed under their parent.
 */
export function LiveAgentsPage() {
  const navigate = useNavigate();
  const threads = useThreadShells();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const environments = useEnvironmentIdentities();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const now = useMinuteTick();
  const [query, setQuery] = useState("");
  const [showIdle, setShowIdle] = useState(false);
  const restartThread = useRestartThread();
  const [restarting, setRestarting] = useState<ReadonlySet<string>>(new Set());
  const restart = async (card: DashboardCard) => {
    setRestarting((keys) => new Set(keys).add(card.key));
    const result = await restartThread(card.thread);
    setRestarting((keys) => {
      const next = new Set(keys);
      next.delete(card.key);
      return next;
    });
    if (!result.ok) {
      toastManager.add({ type: "error", title: "Couldn't restart", description: result.error });
    }
  };

  const board = useMemo(
    () =>
      buildAgentsDashboard(threads, {
        now,
        supportsSettlement: (environmentId) =>
          serverConfigs.get(environmentId as EnvironmentId)?.environment.capabilities
            ?.threadSettlement === true,
        supportsSnooze: (environmentId) =>
          serverConfigs.get(environmentId as EnvironmentId)?.environment.capabilities
            ?.threadSnooze === true,
      }),
    [now, serverConfigs, threads],
  );
  const projectTitles = useMemo(
    () =>
      new Map(projects.map((project) => [`${project.environmentId}:${project.id}`, project.title])),
    [projects],
  );
  const providerEntries = useMemo(
    () =>
      deriveProviderEntriesByEnvironment(
        [...serverConfigs].map(
          ([environmentId, config]) => [environmentId, config.providers, config.settings] as const,
        ),
      ),
    [serverConfigs],
  );
  const environmentLabels = useMemo(
    () =>
      new Map(environments.map((environment) => [environment.environmentId, environment.label])),
    [environments],
  );

  const labelsFor = (card: DashboardCard) => ({
    project: projectTitles.get(`${card.thread.environmentId}:${card.thread.projectId}`) ?? null,
    agent:
      providerEntries.get(card.thread.environmentId)?.get(card.thread.providerInstanceId)
        ?.displayName ?? null,
  });

  const open = (card: Pick<DashboardCard, "thread">) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: card.thread.environmentId, threadId: card.thread.id },
    });

  const visible = COLUMNS.filter((column) => column.key !== "idle" || showIdle);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none isolate">
      <div className="flex h-full min-h-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
          <WorkspaceBackButton />
          <h1 className="text-sm font-semibold">Live agents</h1>
          <div className="ms-auto flex items-center gap-2">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search by thread, project or agent"
              aria-label="Search live agents"
              className="h-8 w-56 sm:w-64"
            />
            <Button
              size="sm"
              variant="outline"
              aria-pressed={showIdle}
              onClick={() => setShowIdle((value) => !value)}
            >
              {showIdle ? "Hide idle" : `Show idle (${board.idle.length})`}
            </Button>
          </div>
        </WorkspacePageHeader>
        <div
          className="grid min-h-0 flex-1 gap-3 p-4"
          style={{ gridTemplateColumns: `repeat(${visible.length}, minmax(14rem, 1fr))` }}
        >
          {visible.map((column) => {
            const cards = board[column.key].filter((card) =>
              dashboardCardMatches(card, query, labelsFor(card)),
            );
            return (
              <section
                key={column.key}
                aria-label={column.label}
                className="flex min-h-0 flex-col gap-2 rounded-xl bg-muted/40 p-2.5"
              >
                <h2 className="flex items-center justify-between px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {column.label}
                  <span>{cards.length}</span>
                </h2>
                {cards.length === 0 ? (
                  <p className="px-1 text-xs text-muted-foreground">Nothing here.</p>
                ) : (
                  <ul className="flex min-h-0 flex-col gap-2 overflow-y-auto">
                    {cards.map((card) => {
                      const labels = labelsFor(card);
                      const host =
                        card.thread.environmentId !== primaryEnvironmentId
                          ? (environmentLabels.get(card.thread.environmentId) ?? null)
                          : null;
                      const preview = card.thread.latestVisibleMessage?.text.trim() ?? "";
                      return (
                        <li key={card.key}>
                          <button
                            type="button"
                            onClick={() => open(card)}
                            className={cn(
                              "flex w-full flex-col gap-1 rounded-lg p-2.5 text-left text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
                              COLUMN_TINT[card.column],
                            )}
                          >
                            <span className="flex items-center gap-1.5">
                              <ThreadLightIcon light={card.light} className="size-3.5" />
                              <span
                                className={cn(
                                  "text-xs font-medium",
                                  THREAD_LIGHT_TEXT[card.light.tone],
                                )}
                              >
                                {card.light.label}
                              </span>
                              <span className="ml-auto text-xs text-muted-foreground">
                                {formatRelativeTimeLabel(card.activeAt)}
                              </span>
                            </span>
                            <span className="line-clamp-2 font-medium">{card.thread.title}</span>
                            <span className="truncate text-xs text-muted-foreground">
                              {[labels.agent, labels.project, host].filter(Boolean).join(" · ")}
                            </span>
                            {preview ? (
                              <span className="line-clamp-2 text-xs text-muted-foreground">
                                {preview}
                              </span>
                            ) : null}
                          </button>
                          {canRestartThread(card.thread) ? (
                            <Button
                              size="xs"
                              variant="outline"
                              className="mt-1"
                              disabled={restarting.has(card.key)}
                              onClick={() => void restart(card)}
                            >
                              {restarting.has(card.key) ? "Restarting…" : "Restart"}
                            </Button>
                          ) : null}
                          {card.subagents.length > 0 ? (
                            <ul aria-label="Subagents" className="mt-1 ml-3 flex flex-col gap-0.5">
                              {card.subagents.map((sub) => (
                                <li key={sub.key}>
                                  <button
                                    type="button"
                                    onClick={() => open(sub)}
                                    className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs hover:bg-accent"
                                  >
                                    <ThreadLightDot light={sub.light} />
                                    <span className="truncate">{sub.thread.title}</span>
                                  </button>
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </SidebarInset>
  );
}
