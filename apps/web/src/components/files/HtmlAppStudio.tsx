import {
  APP_STUDIO_WS_METHODS,
  type AppStudioGetAppInput,
  type AppStudioListAppsInput,
  type AppStudioListAppsResult,
  type AppStudioRestoreVersionInput,
  type AppStudioSaveAppInput,
  type AppStudioTextPatch,
  type AppStudioUpdateAppTextInput,
  type AppStudioUpdateAppThemeInput,
  type AppStudioVerifyAndPublishInput,
  type AppStudioVerifyAndPublishResult,
  type AppVerificationReport,
  type EnvironmentId,
  type SavedAppRecord,
  type ThreadId,
} from "@alstead/contracts";
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@alstead/client-runtime/state/runtime";
import {
  htmlRenderEditModeToggleMessage,
  htmlRenderFileName,
  htmlRenderResult,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  injectHtmlRenderThemeOverrides,
  readHtmlRenderLinkRequest,
  readHtmlRenderTextChangedMessage,
  sanitizeHtmlRenderThemeOverrides,
} from "@alstead/shared/htmlRender";
import {
  AlertTriangleIcon,
  BookmarkCheckIcon,
  CheckCircle2Icon,
  Code2Icon,
  DownloadIcon,
  EyeIcon,
  GitCompareArrowsIcon,
  HistoryIcon,
  InfoIcon,
  PaletteIcon,
  PencilIcon,
  RefreshCwIcon,
  SparklesIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { cn } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";

import { formatVerificationBadgeLabel } from "../chat/HtmlRenderFrame";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { FileSurfaceLoading } from "./fileSurfaceChrome";

const SourcePreview = lazy(() => import("./ReadOnlySourcePreview"));

export type AppStudioTab = "preview" | "code" | "changes";

export interface AppStudioRpcClient {
  readonly verifyAndPublish: (
    input: AppStudioVerifyAndPublishInput,
  ) => Promise<AppStudioVerifyAndPublishResult>;
  readonly saveApp: (input: AppStudioSaveAppInput) => Promise<SavedAppRecord>;
  readonly listApps: (input: AppStudioListAppsInput) => Promise<AppStudioListAppsResult>;
  readonly getApp: (input: AppStudioGetAppInput) => Promise<SavedAppRecord>;
  readonly updateAppText: (input: AppStudioUpdateAppTextInput) => Promise<SavedAppRecord>;
  readonly updateAppTheme: (input: AppStudioUpdateAppThemeInput) => Promise<SavedAppRecord>;
  readonly restoreVersion: (input: AppStudioRestoreVersionInput) => Promise<SavedAppRecord>;
}

const verifyAndPublishCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "appStudio:verify-and-publish",
  tag: APP_STUDIO_WS_METHODS.appStudioVerifyAndPublish,
});
const saveAppCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "appStudio:save-app",
  tag: APP_STUDIO_WS_METHODS.appStudioSaveApp,
});
const listAppsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "appStudio:list-apps",
  tag: APP_STUDIO_WS_METHODS.appStudioListApps,
});
const getAppCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "appStudio:get-app",
  tag: APP_STUDIO_WS_METHODS.appStudioGetApp,
});
const updateAppTextCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "appStudio:update-app-text",
  tag: APP_STUDIO_WS_METHODS.appStudioUpdateAppText,
});
const updateAppThemeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "appStudio:update-app-theme",
  tag: APP_STUDIO_WS_METHODS.appStudioUpdateAppTheme,
});
const restoreVersionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "appStudio:restore-version",
  tag: APP_STUDIO_WS_METHODS.appStudioRestoreVersion,
});

export interface HtmlDiffLine {
  readonly kind: "context" | "added" | "removed";
  readonly text: string;
}

/**
 * Computes a clean line-by-line diff between two HTML revisions using LCS
 * (falling back to a simple slice diff if documents exceed line caps).
 */
export function computeHtmlLineDiff(
  before: string,
  after: string,
): {
  readonly addedCount: number;
  readonly removedCount: number;
  readonly lines: ReadonlyArray<HtmlDiffLine>;
} {
  if (before === after) {
    return { addedCount: 0, removedCount: 0, lines: [] };
  }
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const MAX_LCS_LINES = 600;
  if (a.length > MAX_LCS_LINES || b.length > MAX_LCS_LINES) {
    const lines: Array<HtmlDiffLine> = [
      ...a.map((text) => ({ kind: "removed" as const, text })),
      ...b.map((text) => ({ kind: "added" as const, text })),
    ];
    return { addedCount: b.length, removedCount: a.length, lines };
  }

  const m = a.length;
  const n = b.length;
  const dp: Array<Uint16Array> = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j -= 1) {
      row[j] = a[i] === b[j] ? nextRow[j + 1]! + 1 : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }

  const lines: Array<HtmlDiffLine> = [];
  let addedCount = 0;
  let removedCount = 0;
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({ kind: "context", text: a[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push({ kind: "removed", text: a[i]! });
      removedCount += 1;
      i += 1;
    } else {
      lines.push({ kind: "added", text: b[j]! });
      addedCount += 1;
      j += 1;
    }
  }
  while (i < m) {
    lines.push({ kind: "removed", text: a[i++]! });
    removedCount += 1;
  }
  while (j < n) {
    lines.push({ kind: "added", text: b[j++]! });
    addedCount += 1;
  }
  return { addedCount, removedCount, lines };
}

export const APP_STUDIO_THEME_PRESETS: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly overrides: Readonly<Record<string, string>>;
}> = [
  { id: "default", label: "Default", overrides: {} },
  {
    id: "emerald",
    label: "Emerald",
    overrides: { "--accent": "#10b981", "--primary": "#059669", "--ring": "#10b981" },
  },
  {
    id: "amber",
    label: "Amber",
    overrides: { "--accent": "#f59e0b", "--primary": "#d97706", "--ring": "#f59e0b" },
  },
  {
    id: "rose",
    label: "Rose",
    overrides: { "--accent": "#f43f5e", "--primary": "#e11d48", "--ring": "#f43f5e" },
  },
  {
    id: "slate",
    label: "Slate",
    overrides: {
      "--accent": "#64748b",
      "--primary": "#475569",
      "--background": "#0f172a",
      "--card": "#1e293b",
      "--foreground": "#f8fafc",
    },
  },
];

function buildStudioSelfHealPrompt(report: AppVerificationReport, attempt: number): string {
  const errors = report.messages
    .filter((entry) => entry.level === "error")
    .map((entry) => `- ${entry.text}`)
    .slice(0, 10);
  const details = errors.length > 0 ? errors.join("\n") : "- Unknown runtime/render error.";
  return (
    `Please auto-fix the HTML app (attempt ${Math.min(attempt + 1, 2)} of 2). ` +
    `Browser verification detected the following errors:\n${details}`
  );
}

function unwrapCommandResult<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag === "Success") {
    return result.value;
  }
  const err = squashAtomCommandFailure(result);
  throw err instanceof Error ? err : new Error(String(err));
}

function formatErrorMessage(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

export interface HtmlAppStudioProps {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly html: string;
  readonly src?: string | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly initialAppId?: string | undefined;
  readonly initialVerification?: AppVerificationReport | null | undefined;
  readonly rpcClient?: AppStudioRpcClient | undefined;
  readonly onAutoFixWithAgent?: ((prompt: string) => void | Promise<void>) | undefined;
  readonly onHtmlUpdated?: ((nextHtml: string) => void) | undefined;
  readonly className?: string;
}

export function HtmlAppStudio({
  environmentId,
  title,
  html,
  src,
  threadId,
  initialAppId,
  initialVerification,
  rpcClient,
  onAutoFixWithAgent,
  onHtmlUpdated,
  className,
}: HtmlAppStudioProps) {
  const baseTheme = useHtmlRenderTheme();
  const frameRef = useRef<HTMLIFrameElement>(null);

  const runVerifyAndPublish = useAtomCommand(verifyAndPublishCommand, { reportFailure: false });
  const runSaveApp = useAtomCommand(saveAppCommand, { reportFailure: false });
  const runListApps = useAtomCommand(listAppsCommand, { reportFailure: false });
  const runGetApp = useAtomCommand(getAppCommand, { reportFailure: false });
  const runUpdateText = useAtomCommand(updateAppTextCommand, { reportFailure: false });
  const runUpdateTheme = useAtomCommand(updateAppThemeCommand, { reportFailure: false });
  const runRestoreVersion = useAtomCommand(restoreVersionCommand, { reportFailure: false });

  const invokeVerifyAndPublish = useCallback(
    (input: AppStudioVerifyAndPublishInput) =>
      rpcClient
        ? rpcClient.verifyAndPublish(input)
        : runVerifyAndPublish({ environmentId, input }).then(unwrapCommandResult),
    [environmentId, rpcClient, runVerifyAndPublish],
  );
  const invokeSaveApp = useCallback(
    (input: AppStudioSaveAppInput) =>
      rpcClient
        ? rpcClient.saveApp(input)
        : runSaveApp({ environmentId, input }).then(unwrapCommandResult),
    [environmentId, rpcClient, runSaveApp],
  );
  const invokeListApps = useCallback(
    (input: AppStudioListAppsInput) =>
      rpcClient
        ? rpcClient.listApps(input)
        : runListApps({ environmentId, input }).then(unwrapCommandResult),
    [environmentId, rpcClient, runListApps],
  );
  const invokeGetApp = useCallback(
    (input: AppStudioGetAppInput) =>
      rpcClient
        ? rpcClient.getApp(input)
        : runGetApp({ environmentId, input }).then(unwrapCommandResult),
    [environmentId, rpcClient, runGetApp],
  );
  const invokeUpdateText = useCallback(
    (input: AppStudioUpdateAppTextInput) =>
      rpcClient
        ? rpcClient.updateAppText(input)
        : runUpdateText({ environmentId, input }).then(unwrapCommandResult),
    [environmentId, rpcClient, runUpdateText],
  );
  const invokeUpdateTheme = useCallback(
    (input: AppStudioUpdateAppThemeInput) =>
      rpcClient
        ? rpcClient.updateAppTheme(input)
        : runUpdateTheme({ environmentId, input }).then(unwrapCommandResult),
    [environmentId, rpcClient, runUpdateTheme],
  );
  const invokeRestoreVersion = useCallback(
    (input: AppStudioRestoreVersionInput) =>
      rpcClient
        ? rpcClient.restoreVersion(input)
        : runRestoreVersion({ environmentId, input }).then(unwrapCommandResult),
    [environmentId, rpcClient, runRestoreVersion],
  );

  const [activeTab, setActiveTab] = useState<AppStudioTab>("preview");
  const [savedApp, setSavedApp] = useState<SavedAppRecord | null>(null);
  const [localHtmlState, setLocalHtmlState] = useState<{
    readonly sourceProp: string;
    readonly value: string;
  } | null>(null);
  const [verificationState, setVerificationState] = useState<{
    readonly sourceProp: AppVerificationReport | null | undefined;
    readonly value: AppVerificationReport | null;
  } | null>(null);
  const [themeOpen, setThemeOpen] = useState(false);
  const [themeOverrides, setThemeOverrides] = useState<Record<string, string>>({});
  const [editMode, setEditMode] = useState(false);
  const [pendingPatches, setPendingPatches] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [autoFixAttempt, setAutoFixAttempt] = useState(0);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const localHtml =
    localHtmlState !== null && localHtmlState.sourceProp === html ? localHtmlState.value : html;
  const setLocalHtml = useCallback(
    (nextHtml: string) => setLocalHtmlState({ sourceProp: html, value: nextHtml }),
    [html],
  );
  const verification =
    verificationState !== null && verificationState.sourceProp === initialVerification
      ? verificationState.value
      : (initialVerification ?? null);
  const setVerification = useCallback(
    (nextReport: AppVerificationReport | null) =>
      setVerificationState({ sourceProp: initialVerification, value: nextReport }),
    [initialVerification],
  );

  useEffect(() => {
    if (!initialAppId) return;
    let cancelled = false;
    void invokeGetApp({ appId: initialAppId })
      .then((record) => {
        if (cancelled) return;
        setSavedApp(record);
        const current = record.versions.find((v) => v.version === record.currentVersion);
        if (current) {
          setLocalHtml(current.html);
          setThemeOverrides(current.themeOverrides ?? {});
          if (current.verification) setVerification(current.verification);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [initialAppId, invokeGetApp, setLocalHtml, setVerification]);

  const currentVersionRecord = useMemo(() => {
    if (!savedApp) return null;
    return savedApp.versions.find((v) => v.version === savedApp.currentVersion) ?? null;
  }, [savedApp]);

  const previousVersionRecord = useMemo(() => {
    if (!savedApp || savedApp.versions.length < 2) return null;
    return (
      savedApp.versions.find((v) => v.version === savedApp.currentVersion - 1) ??
      savedApp.versions.find((v) => v.version !== savedApp.currentVersion) ??
      null
    );
  }, [savedApp]);

  const currentHtml = currentVersionRecord?.html ?? localHtml;
  const previousHtml = previousVersionRecord?.html ?? html;

  const effectiveTheme = useMemo(() => {
    const sanitized = sanitizeHtmlRenderThemeOverrides(themeOverrides);
    if (Object.keys(sanitized).length === 0) return baseTheme;
    return {
      ...baseTheme,
      variables: {
        ...baseTheme.variables,
        ...sanitized,
      },
    };
  }, [baseTheme, themeOverrides]);

  const [blobEntry, setBlobEntry] = useState<{ readonly key: string; readonly url: string } | null>(
    null,
  );
  const useCustomDocument =
    src === undefined ||
    savedApp !== null ||
    currentHtml !== html ||
    Object.keys(themeOverrides).length > 0;
  const renderedDocumentHtml = useMemo(
    () => (useCustomDocument ? injectHtmlRenderThemeOverrides(currentHtml, themeOverrides) : null),
    [currentHtml, themeOverrides, useCustomDocument],
  );

  useEffect(() => {
    if (renderedDocumentHtml === null || typeof URL.createObjectURL !== "function") {
      return;
    }
    const blob = new Blob([renderedDocumentHtml], { type: "text/html" });
    const objectUrl = URL.createObjectURL(blob);
    // oxlint-disable-next-line react/set-state-in-effect -- Publishes a Blob URL paired with its revoke cleanup.
    setBlobEntry({ key: renderedDocumentHtml, url: objectUrl });
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [renderedDocumentHtml]);

  const blobPreviewUrl =
    renderedDocumentHtml !== null && blobEntry?.key === renderedDocumentHtml ? blobEntry.url : null;

  const iframeSrc = useMemo(() => {
    const fragment = htmlRenderThemeFragment(effectiveTheme);
    if (useCustomDocument && blobPreviewUrl) {
      return `${blobPreviewUrl}${fragment}`;
    }
    if (src) {
      return `${src.split("#", 1)[0]}${fragment}`;
    }
    return undefined;
  }, [blobPreviewUrl, effectiveTheme, src, useCustomDocument]);

  const iframeSrcDoc = useMemo(() => {
    if (iframeSrc !== undefined) return undefined;
    return injectHtmlRenderThemeOverrides(currentHtml, themeOverrides);
  }, [currentHtml, iframeSrc, themeOverrides]);

  const postThemeToFrame = useCallback(() => {
    frameRef.current?.contentWindow?.postMessage(htmlRenderThemeMessage(effectiveTheme), "*");
  }, [effectiveTheme]);

  useEffect(() => {
    postThemeToFrame();
  }, [postThemeToFrame]);

  const postEditModeToFrame = useCallback(() => {
    frameRef.current?.contentWindow?.postMessage(htmlRenderEditModeToggleMessage(editMode), "*");
  }, [editMode]);

  useEffect(() => {
    postEditModeToFrame();
  }, [postEditModeToFrame]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;

      const textPatch = readHtmlRenderTextChangedMessage(event.data);
      if (textPatch !== undefined) {
        setPendingPatches((current) => ({
          ...current,
          [textPatch.textPath]: textPatch.newText,
        }));
        return;
      }

      const linkRequest = readHtmlRenderLinkRequest(event.data);
      if (
        linkRequest !== undefined &&
        document.activeElement === frame &&
        navigator.userActivation?.isActive !== false
      ) {
        window.open(linkRequest.url, "_blank", "noopener,noreferrer");
        frame.contentWindow?.postMessage(htmlRenderResult(linkRequest.id), "*");
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  const lineDiff = useMemo(
    () => computeHtmlLineDiff(previousHtml, currentHtml),
    [previousHtml, currentHtml],
  );

  const applySavedRecord = useCallback(
    (record: SavedAppRecord) => {
      setSavedApp(record);
      const current = record.versions.find((v) => v.version === record.currentVersion);
      if (current) {
        setLocalHtml(current.html);
        setThemeOverrides(current.themeOverrides ?? {});
        if (current.verification) {
          setVerification(current.verification);
        }
        onHtmlUpdated?.(current.html);
      }
    },
    [onHtmlUpdated, setLocalHtml, setVerification],
  );

  const ensureSavedApp = useCallback(async (): Promise<SavedAppRecord> => {
    if (savedApp) return savedApp;
    const created = await invokeSaveApp({
      ...(threadId ? { threadId } : {}),
      title,
      html: currentHtml,
      ...(verification !== null ? { verification } : {}),
      ...(Object.keys(themeOverrides).length > 0 ? { themeOverrides } : {}),
      changeSummary: "Initial save",
    });
    applySavedRecord(created);
    return created;
  }, [
    applySavedRecord,
    currentHtml,
    invokeSaveApp,
    savedApp,
    themeOverrides,
    threadId,
    title,
    verification,
  ]);

  const handleSaveAsApp = async () => {
    setBusyAction("save");
    setErrorBanner(null);
    try {
      const record = await invokeSaveApp({
        ...(savedApp ? { appId: savedApp.appId } : {}),
        ...(threadId ? { threadId } : {}),
        title,
        html: currentHtml,
        ...(verification !== null ? { verification } : {}),
        ...(Object.keys(themeOverrides).length > 0 ? { themeOverrides } : {}),
        changeSummary: savedApp ? `Saved v${savedApp.currentVersion + 1}` : "Saved to App Studio",
      });
      applySavedRecord(record);
      toastManager.add({
        type: "success",
        title: `Saved "${record.title}"`,
        description: `Version v${record.currentVersion}`,
      });
    } catch (cause) {
      const message = formatErrorMessage(cause);
      setErrorBanner(message);
      toastManager.add({ type: "error", title: "Could not save app", description: message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleVerify = async () => {
    setBusyAction("verify");
    setErrorBanner(null);
    try {
      const res = await invokeVerifyAndPublish({
        ...(savedApp ? { appId: savedApp.appId } : {}),
        ...(threadId ? { threadId } : {}),
        title,
        html: injectHtmlRenderThemeOverrides(currentHtml, themeOverrides),
        autoFixAttempt,
      });
      setVerification(res.report);
      const resolvedAppId = res.appId ?? res.savedVersion?.appId ?? savedApp?.appId;
      if (resolvedAppId && (res.savedVersion || res.appId)) {
        const refreshed = await invokeGetApp({ appId: resolvedAppId });
        applySavedRecord(refreshed);
      }
      if (res.report.passed) {
        setAutoFixAttempt(0);
      }
    } catch (cause) {
      const message = formatErrorMessage(cause);
      setErrorBanner(message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleAutoFix = async () => {
    if (!verification || verification.passed) return;
    setBusyAction("autofix");
    setErrorBanner(null);
    try {
      let prompt = buildStudioSelfHealPrompt(verification, autoFixAttempt);
      try {
        const res = await invokeVerifyAndPublish({
          ...(savedApp ? { appId: savedApp.appId } : {}),
          ...(threadId ? { threadId } : {}),
          title,
          html: injectHtmlRenderThemeOverrides(currentHtml, themeOverrides),
          autoFixAttempt,
        });
        setVerification(res.report);
        if (res.report.passed) {
          setAutoFixAttempt(0);
          return;
        }
        if (res.selfHealPrompt) {
          prompt = res.selfHealPrompt;
        }
      } catch {
        // Use locally constructed prompt if verification RPC is offline.
      }
      setAutoFixAttempt((prev) => prev + 1);
      await onAutoFixWithAgent?.(prompt);
    } finally {
      setBusyAction(null);
    }
  };

  const handleApplyTextEdits = async () => {
    const patches: Array<AppStudioTextPatch> = Object.entries(pendingPatches).map(
      ([textPath, newText]) => ({ textPath, newText }),
    );
    if (patches.length === 0) {
      setEditMode(false);
      return;
    }
    setBusyAction("text");
    setErrorBanner(null);
    try {
      const app = await ensureSavedApp();
      const updated = await invokeUpdateText({
        appId: app.appId,
        patches,
      });
      applySavedRecord(updated);
      setPendingPatches({});
      setEditMode(false);
    } catch (cause) {
      const message = formatErrorMessage(cause);
      setErrorBanner(message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveTheme = async () => {
    setBusyAction("theme");
    setErrorBanner(null);
    try {
      const sanitized = sanitizeHtmlRenderThemeOverrides(themeOverrides);
      const app = await ensureSavedApp();
      const updated = await invokeUpdateTheme({
        appId: app.appId,
        themeOverrides: sanitized,
      });
      applySavedRecord(updated);
      setThemeOpen(false);
    } catch (cause) {
      const message = formatErrorMessage(cause);
      setErrorBanner(message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestoreVersion = async (version: number) => {
    if (!savedApp || version === savedApp.currentVersion) return;
    setBusyAction("restore");
    setErrorBanner(null);
    try {
      const updated = await invokeRestoreVersion({
        appId: savedApp.appId,
        version,
      });
      applySavedRecord(updated);
      setPendingPatches({});
    } catch (cause) {
      const message = formatErrorMessage(cause);
      setErrorBanner(message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleExportHtml = () => {
    const exportSource = injectHtmlRenderThemeOverrides(currentHtml, themeOverrides);
    const blob = new Blob([exportSource], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = htmlRenderFileName(title);
      anchor.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
  };

  useEffect(() => {
    if (initialAppId || !threadId) return;
    let cancelled = false;
    void invokeListApps({ threadId, limit: 10 })
      .then((result) => {
        if (cancelled) return;
        const matching = result.apps.find((item) => item.title === title);
        if (matching) {
          setSavedApp((current) => {
            if (current !== null) return current;
            const latest = matching.versions.find((v) => v.version === matching.currentVersion);
            if (latest) {
              setLocalHtml(latest.html);
              setThemeOverrides(latest.themeOverrides ?? {});
              if (latest.verification) {
                setVerification(latest.verification);
              }
              onHtmlUpdated?.(latest.html);
            }
            return matching;
          });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [initialAppId, invokeListApps, onHtmlUpdated, setLocalHtml, setVerification, threadId, title]);

  const pendingPatchCount = Object.keys(pendingPatches).length;
  const hasErrors =
    verification !== null &&
    (verification.status === "failed" ||
      verification.consoleErrorCount + verification.runtimeErrorCount > 0);

  return (
    <div
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden bg-background", className)}
      data-testid="html-app-studio"
    >
      {/* Studio toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-background/95 px-3 py-1.5">
        <div className="flex items-center gap-1" role="tablist" aria-label="App Studio views">
          {(
            [
              { id: "preview", label: "Preview", Icon: EyeIcon },
              { id: "code", label: "Code", Icon: Code2Icon },
              { id: "changes", label: "Changes", Icon: GitCompareArrowsIcon },
            ] as const
          ).map(({ id, label, Icon }) => (
            <Button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              size="compact"
              variant={activeTab === id ? "secondary" : "ghost-muted"}
              onClick={() => setActiveTab(id)}
            >
              <Icon className="size-3.5" />
              {label}
              {id === "changes" && (lineDiff.addedCount > 0 || lineDiff.removedCount > 0) ? (
                <span className="ml-0.5 text-3xs text-muted-foreground">
                  +{lineDiff.addedCount}/-{lineDiff.removedCount}
                </span>
              ) : null}
            </Button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {verification ? (
            <Badge
              size="sm"
              variant={
                verification.status === "passed"
                  ? "success"
                  : verification.status === "failed"
                    ? "error"
                    : "outline"
              }
              data-studio-verification={verification.status}
            >
              {verification.status === "passed" ? (
                <CheckCircle2Icon className="size-3" />
              ) : verification.status === "failed" ? (
                <AlertTriangleIcon className="size-3" />
              ) : (
                <InfoIcon className="size-3" />
              )}
              {formatVerificationBadgeLabel(verification)}
            </Badge>
          ) : null}

          <Button
            type="button"
            size="compact"
            variant="ghost-muted"
            disabled={busyAction !== null}
            onClick={() => void handleVerify()}
            aria-label="Verify in browser"
          >
            <RefreshCwIcon className={cn("size-3.5", busyAction === "verify" && "animate-spin")} />
            Test
          </Button>

          {hasErrors && onAutoFixWithAgent ? (
            <Button
              type="button"
              size="compact"
              variant="warning-outline"
              disabled={busyAction !== null || autoFixAttempt >= 2}
              onClick={() => void handleAutoFix()}
            >
              <SparklesIcon className="size-3.5" />
              Auto-fix with agent
            </Button>
          ) : null}

          <Button
            type="button"
            size="compact"
            variant={editMode ? "secondary" : "ghost-muted"}
            disabled={busyAction !== null}
            aria-pressed={editMode}
            onClick={() => {
              if (activeTab !== "preview") setActiveTab("preview");
              setEditMode((prev) => !prev);
            }}
          >
            <PencilIcon className="size-3.5" />
            Edit text
          </Button>

          <Button
            type="button"
            size="compact"
            variant={themeOpen ? "secondary" : "ghost-muted"}
            disabled={busyAction !== null}
            aria-pressed={themeOpen}
            onClick={() => setThemeOpen((prev) => !prev)}
          >
            <PaletteIcon className="size-3.5" />
            Theme colors
          </Button>

          <Button
            type="button"
            size="compact"
            variant="outline"
            disabled={busyAction !== null}
            onClick={() => void handleSaveAsApp()}
          >
            <BookmarkCheckIcon className="size-3.5" />
            {savedApp ? `Save v${savedApp.currentVersion + 1}` : "Save as App"}
          </Button>

          {savedApp && savedApp.versions.length > 0 ? (
            <label className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <HistoryIcon className="size-3.5" />
              <select
                aria-label="History"
                className="h-7 rounded-md border border-input bg-background px-1.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                value={savedApp.currentVersion}
                disabled={busyAction !== null}
                onChange={(event) => void handleRestoreVersion(Number(event.target.value))}
              >
                {savedApp.versions.map((ver) => (
                  <option key={ver.version} value={ver.version}>
                    v{ver.version}
                    {ver.changeSummary ? ` · ${ver.changeSummary}` : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <Button type="button" size="compact" variant="ghost-muted" onClick={handleExportHtml}>
            <DownloadIcon className="size-3.5" />
            Export (.html)
          </Button>
        </div>
      </div>

      {/* Inline text edit save bar */}
      {editMode ? (
        <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-accent/10 px-3 py-1.5 text-xs">
          <span className="text-muted-foreground">
            Click any text inside the preview to edit directly.
            {pendingPatchCount > 0 ? ` (${pendingPatchCount} pending)` : ""}
          </span>
          <div className="flex items-center gap-1.5">
            {pendingPatchCount > 0 ? (
              <Button
                type="button"
                size="compact"
                variant="default"
                disabled={busyAction !== null}
                onClick={() => void handleApplyTextEdits()}
              >
                Save text edits
              </Button>
            ) : null}
            <Button
              type="button"
              size="compact"
              variant="ghost-muted"
              onClick={() => {
                setPendingPatches({});
                setEditMode(false);
              }}
            >
              Done
            </Button>
          </div>
        </div>
      ) : null}

      {/* Inline Theme Colors palette bar */}
      {themeOpen ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 bg-muted/40 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-foreground">Palette:</span>
            {APP_STUDIO_THEME_PRESETS.map((preset) => (
              <Button
                key={preset.id}
                type="button"
                size="micro"
                variant="outline"
                onClick={() => setThemeOverrides({ ...preset.overrides })}
              >
                {preset.overrides["--accent"] ? (
                  <span
                    className="size-2.5 rounded-full border border-border/60"
                    style={{ backgroundColor: preset.overrides["--accent"] }}
                  />
                ) : null}
                {preset.label}
              </Button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { key: "--accent", label: "Accent" },
                { key: "--background", label: "Background" },
                { key: "--foreground", label: "Text" },
              ] as const
            ).map(({ key, label }) => (
              <label key={key} className="inline-flex items-center gap-1 text-muted-foreground">
                <span>{label}</span>
                <input
                  type="color"
                  aria-label={`Theme ${label}`}
                  className="h-5 w-6 cursor-pointer rounded border border-input bg-transparent p-0"
                  value={themeOverrides[key] ?? baseTheme.variables[key] ?? "#346bf1"}
                  onChange={(event) =>
                    setThemeOverrides((prev) => ({
                      ...prev,
                      [key]: event.target.value,
                    }))
                  }
                />
              </label>
            ))}

            <Button
              type="button"
              size="compact"
              variant="default"
              disabled={busyAction !== null}
              onClick={() => void handleSaveTheme()}
            >
              Apply theme
            </Button>
          </div>
        </div>
      ) : null}

      {errorBanner ? (
        <div
          role="alert"
          className="border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive-foreground"
        >
          {errorBanner}
        </div>
      ) : null}

      {/* Main view */}
      {activeTab === "preview" ? (
        <iframe
          ref={frameRef}
          src={iframeSrc}
          srcDoc={iframeSrcDoc}
          title={title}
          // Never allow-same-origin: keeps rendered apps isolated from Workshop's origin.
          sandbox="allow-scripts allow-forms"
          onLoad={() => {
            postThemeToFrame();
            postEditModeToFrame();
          }}
          className="min-h-0 flex-1 border-0 bg-white"
        />
      ) : activeTab === "code" ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <Suspense fallback={<FileSurfaceLoading className="p-4" />}>
            <SourcePreview name={htmlRenderFileName(title)} text={currentHtml} />
          </Suspense>
        </div>
      ) : (
        <div
          className="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs"
          data-testid="html-app-diff"
        >
          {lineDiff.lines.length === 0 ? (
            <p className="py-8 text-center font-sans text-muted-foreground">
              No changes compared to{" "}
              {previousVersionRecord ? `v${previousVersionRecord.version}` : "initial version"}.
            </p>
          ) : (
            <div className="space-y-0.5 rounded-md border border-border/60 bg-muted/20 p-2">
              {
                lineDiff.lines.reduce<{
                  readonly nodes: Array<ReactNode>;
                  readonly counts: Map<string, number>;
                }>(
                  (acc, line) => {
                    const signature = `${line.kind}:${line.text}`;
                    const occurrence = (acc.counts.get(signature) ?? 0) + 1;
                    acc.counts.set(signature, occurrence);
                    acc.nodes.push(
                      <div
                        key={`${signature}#${occurrence}`}
                        className={cn(
                          "whitespace-pre-wrap break-all px-2 py-0.5 rounded-xs",
                          line.kind === "added" && "bg-success/15 text-success-foreground",
                          line.kind === "removed" &&
                            "bg-destructive/15 text-destructive-foreground",
                          line.kind === "context" && "text-muted-foreground",
                        )}
                      >
                        <span className="mr-2 select-none opacity-60">
                          {line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}
                        </span>
                        {line.text}
                      </div>,
                    );
                    return acc;
                  },
                  { nodes: [], counts: new Map() },
                ).nodes
              }
            </div>
          )}
        </div>
      )}
    </div>
  );
}
