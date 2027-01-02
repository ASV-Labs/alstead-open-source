import { APP_STUDIO_WS_METHODS, type SavedAppRecord } from "@alstead/contracts";
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import { AppWindowIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

import { WorkspaceBackButton } from "../WorkspaceBackButton";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { HtmlAppStudio } from "./HtmlAppStudio";

const listAppsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "appStudio:page-list-apps",
  tag: APP_STUDIO_WS_METHODS.appStudioListApps,
});

const STARTER_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>New App</title>
    <style>
      body { font-family: system-ui, sans-serif; margin: 0; padding: 24px; background: #0f172a; color: #e2e8f0; }
      main { max-width: 640px; margin: 0 auto; }
      h1 { margin: 0 0 8px; font-size: 1.5rem; }
      p { margin: 0; color: #94a3b8; }
    </style>
  </head>
  <body>
    <main>
      <h1>Alstead App Studio</h1>
      <p>Edit this app, verify it in the headless browser, or open any saved app from the list.</p>
    </main>
  </body>
</html>`;

export function AppStudioPage() {
  const primaryEnvironment = usePrimaryEnvironment();
  const environmentId = primaryEnvironment?.environmentId ?? null;
  const runListApps = useAtomCommand(listAppsCommand, { reportFailure: false });

  const [apps, setApps] = useState<ReadonlyArray<SavedAppRecord>>([]);
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [draftKey, setDraftKey] = useState(0);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const refreshApps = useCallback(async () => {
    if (!environmentId) return;
    setLoading(true);
    setErrorMessage(null);
    try {
      const result = await runListApps({ environmentId, input: { limit: 50 } });
      if (result._tag === "Success") {
        setApps(result.value.apps);
        setSelectedAppId((current) => {
          if (current && result.value.apps.some((a) => a.appId === current)) {
            return current;
          }
          return result.value.apps[0]?.appId ?? null;
        });
      } else {
        const err = squashAtomCommandFailure(result);
        setErrorMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setLoading(false);
    }
  }, [environmentId, runListApps]);

  useEffect(() => {
    void refreshApps();
  }, [refreshApps]);

  const selectedApp = useMemo(
    () => apps.find((app) => app.appId === selectedAppId) ?? null,
    [apps, selectedAppId],
  );
  const latestVersion = useMemo(() => {
    if (!selectedApp) return null;
    return (
      selectedApp.versions.find((v) => v.version === selectedApp.currentVersion) ??
      selectedApp.versions.at(-1) ??
      null
    );
  }, [selectedApp]);

  return (
    <SidebarInset className="flex h-full min-h-0 flex-col">
      <WorkspacePageHeader className={isElectron ? "drag-region" : undefined}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <WorkspaceBackButton />
          <WorkspaceBreadcrumb ariaLabel="App Studio">
            <WorkspaceBreadcrumbItem current>App Studio</WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setSelectedAppId(null);
              setDraftKey((k) => k + 1);
            }}
          >
            <PlusIcon className="mr-1 size-3.5" aria-hidden />
            New app
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={loading || !environmentId}
            onClick={() => void refreshApps()}
          >
            <RefreshCwIcon className={cn("mr-1 size-3.5", loading && "animate-spin")} aria-hidden />
            Refresh
          </Button>
        </div>
      </WorkspacePageHeader>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside className="flex w-64 shrink-0 flex-col border-r border-border bg-card/30">
          <div className="flex items-center justify-between border-b border-border px-3 py-2">
            <span className="text-xs font-semibold text-foreground">Saved Apps</span>
            <Badge variant="outline" size="sm">
              {apps.length}
            </Badge>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {errorMessage ? (
              <p className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                {errorMessage}
              </p>
            ) : apps.length === 0 ? (
              <p className="px-2 py-4 text-xs text-muted-foreground">
                No saved apps yet. Verify &amp; publish an HTML app from chat or click{" "}
                <strong>New app</strong> to start in App Studio.
              </p>
            ) : (
              <div className="space-y-1">
                {apps.map((app) => {
                  const active = app.appId === selectedAppId;
                  return (
                    <button
                      key={app.appId}
                      type="button"
                      onClick={() => setSelectedAppId(app.appId)}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors",
                        active
                          ? "bg-accent text-accent-foreground font-medium"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <AppWindowIcon className="size-3.5 shrink-0" aria-hidden />
                        <span className="truncate">{app.title}</span>
                      </span>
                      <Badge variant="outline" size="sm">
                        v{app.currentVersion}
                      </Badge>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </aside>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {environmentId ? (
            <HtmlAppStudio
              key={
                selectedApp
                  ? `${selectedApp.appId}:v${selectedApp.currentVersion}`
                  : `draft:${draftKey}`
              }
              environmentId={environmentId}
              title={selectedApp?.title ?? "New HTML App"}
              html={latestVersion?.html ?? STARTER_HTML}
              initialAppId={selectedApp?.appId}
              initialVerification={latestVersion?.verification ?? null}
              className="min-h-0 flex-1"
            />
          ) : (
            <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
              Connect an environment to open App Studio.
            </div>
          )}
        </main>
      </div>
    </SidebarInset>
  );
}
