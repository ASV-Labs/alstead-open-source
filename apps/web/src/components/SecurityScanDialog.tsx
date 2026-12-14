import type {
  EnvironmentId,
  SecurityScanCategory,
  SecurityScanFinding,
  SecurityScanPolicy,
  SecurityScanResult,
  SecurityScanScope,
  SecurityScanSeverity,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CheckCircle2Icon,
  CopyIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  FileWarningIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import {
  MAX_CUSTOM_SECURITY_KEYWORDS,
  addCustomSecurityKeywords,
  getSecurityScanPreferences,
  removeCustomSecurityKeyword,
  securityScanAllowlistFindingCommand,
  securityScanRunCommand,
  securityScanUnstageAndIgnoreCommand,
  updateSecurityScanPreferences,
  useSecurityScanPreferences,
} from "~/lib/securityScanPrefs";
import { useAtomCommand } from "~/state/use-atom-command";

type CategoryFilter = "all" | "secrets" | "files" | "code-agent" | "keywords-hygiene" | "patchline";

export interface SecurityScanDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly initialScope?: SecurityScanScope;
  readonly initialResult?: SecurityScanResult | null;
  /** When non-null, the dialog was opened by the Pre-Commit/Push Gate. */
  readonly preCommitGate?: {
    readonly actionLabel: string;
    readonly onProceedAnyway: () => void;
  } | null;
  readonly onResultChange?: (result: SecurityScanResult) => void;
}

function severityBadgeVariant(
  severity: SecurityScanSeverity,
): "error" | "warning" | "info" | "secondary" {
  switch (severity) {
    case "critical":
      return "error";
    case "high":
      return "warning";
    case "medium":
      return "info";
    case "low":
      return "secondary";
  }
}

function matchesCategoryFilter(category: SecurityScanCategory, filter: CategoryFilter): boolean {
  if (filter === "all") return true;
  if (filter === "secrets") return category === "secret";
  if (filter === "files") return category === "sensitive-file";
  if (filter === "code-agent") return category === "code-sast" || category === "agent-security";
  if (filter === "keywords-hygiene") return category === "confidential-term";
  return category === "patchline-advisory" || category === "patchline-hardening";
}

export interface PreCommitGateBannerState {
  readonly tone: "destructive" | "warning" | "success";
  readonly message: string;
  readonly isBlocking: boolean;
}

export function resolvePreCommitGateBanner(input: {
  readonly actionLabel: string;
  readonly policy: SecurityScanPolicy;
  readonly counts: Pick<
    SecurityScanResult["counts"],
    "critical" | "high" | "medium" | "low" | "total"
  > | null;
}): PreCommitGateBannerState {
  const criticalHighCount = (input.counts?.critical ?? 0) + (input.counts?.high ?? 0);
  const mediumLowCount = (input.counts?.medium ?? 0) + (input.counts?.low ?? 0);

  if (criticalHighCount > 0) {
    const mediumLowNote =
      input.policy === "warn" && mediumLowCount > 0
        ? ` and ${mediumLowCount} medium/low ${mediumLowCount === 1 ? "warning" : "warnings"}`
        : "";
    return {
      tone: "destructive",
      isBlocking: true,
      message: `${input.actionLabel} paused — ${criticalHighCount} critical/high security ${criticalHighCount === 1 ? "finding" : "findings"}${mediumLowNote} detected in your changes. Fix, unstage, or allowlist below, then re-scan — or explicitly override to continue.`,
    };
  }

  if (input.policy === "warn") {
    if (mediumLowCount > 0) {
      return {
        tone: "warning",
        isBlocking: false,
        message: `${input.actionLabel} paused — ${mediumLowCount} medium/low security ${mediumLowCount === 1 ? "warning" : "warnings"} remaining (Warn All policy). Fix or allowlist below, then re-scan — or continue with ${input.actionLabel}.`,
      };
    }
    return {
      tone: "success",
      isBlocking: false,
      message: `All security findings are cleared! You can safely continue with ${input.actionLabel}.`,
    };
  }

  if (mediumLowCount > 0) {
    return {
      tone: "success",
      isBlocking: false,
      message: `All critical/high findings are cleared (${mediumLowCount} medium/low ${mediumLowCount === 1 ? "warning" : "warnings"} noted below). You can safely continue with ${input.actionLabel}.`,
    };
  }

  return {
    tone: "success",
    isBlocking: false,
    message: `All critical/high findings are cleared! You can safely continue with ${input.actionLabel}.`,
  };
}

export function SecurityScanDialog({
  open,
  onOpenChange,
  environmentId,
  cwd,
  initialScope = "changes",
  initialResult = null,
  preCommitGate = null,
  onResultChange,
}: SecurityScanDialogProps) {
  const prefs = useSecurityScanPreferences();
  const [scopeOverride, setScopeOverride] = useState<SecurityScanScope | null>(null);
  const [filter, setFilter] = useState<CategoryFilter>("all");
  const [scannedResult, setScannedResult] = useState<SecurityScanResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [busyFindingId, setBusyFindingId] = useState<string | null>(null);
  const [keywordDraft, setKeywordDraft] = useState("");

  const scope = scopeOverride ?? initialScope;
  const result = scannedResult ?? initialResult;

  const runScanCmd = useAtomCommand(securityScanRunCommand);
  const unstageCmd = useAtomCommand(securityScanUnstageAndIgnoreCommand);
  const allowlistCmd = useAtomCommand(securityScanAllowlistFindingCommand);

  const executeScan = useCallback(
    async (
      targetScope: SecurityScanScope,
      overrides?: {
        readonly includePatchline?: boolean;
        readonly includeBuiltInDictionary?: boolean;
        readonly customKeywords?: readonly string[];
      },
    ) => {
      if (!environmentId || !cwd) return;
      const currentPrefs = getSecurityScanPreferences();
      setErrorText(null);
      setIsScanning(true);
      try {
        const outcome = await runScanCmd({
          environmentId,
          input: {
            cwd,
            scope: targetScope,
            includePatchline: overrides?.includePatchline ?? currentPrefs.includePatchline,
            includeBuiltInDictionary:
              overrides?.includeBuiltInDictionary ?? currentPrefs.includeBuiltInDictionary,
            customKeywords: overrides?.customKeywords ?? currentPrefs.customKeywords,
          },
        });
        if (outcome._tag === "Failure") {
          const err = squashAtomCommandFailure(outcome);
          setErrorText(err instanceof Error ? err.message : "Security scan failed.");
          return;
        }
        setScannedResult(outcome.value);
        onResultChange?.(outcome.value);
      } finally {
        setIsScanning(false);
      }
    },
    [cwd, environmentId, onResultChange, runScanCmd],
  );

  useEffect(() => {
    if (!open || initialResult !== null) return;
    void executeScan(initialScope);
  }, [executeScan, initialResult, initialScope, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setScopeOverride(null);
      setScannedResult(null);
      setFilter("all");
      setErrorText(null);
      setKeywordDraft("");
    }
    onOpenChange(nextOpen);
  };

  const handleAddWatchlistKeywords = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = keywordDraft.trim();
    if (trimmed.length < 2) return;
    const nextPrefs = addCustomSecurityKeywords(trimmed);
    setKeywordDraft("");
    void executeScan(scope, { customKeywords: nextPrefs.customKeywords });
  };

  const handleRemoveWatchlistKeyword = (keyword: string) => {
    const nextPrefs = removeCustomSecurityKeyword(keyword);
    void executeScan(scope, { customKeywords: nextPrefs.customKeywords });
  };

  const filteredFindings = useMemo(() => {
    if (!result) return [];
    return result.findings.filter((finding) => matchesCategoryFilter(finding.category, filter));
  }, [filter, result]);

  const blockingCount = (result?.counts.critical ?? 0) + (result?.counts.high ?? 0);
  const mediumLowCount = (result?.counts.medium ?? 0) + (result?.counts.low ?? 0);
  const hasWarnOnlyFindings = blockingCount === 0 && prefs.policy === "warn" && mediumLowCount > 0;
  const preCommitGateBanner = preCommitGate
    ? resolvePreCommitGateBanner({
        actionLabel: preCommitGate.actionLabel,
        policy: prefs.policy,
        counts: result?.counts ?? null,
      })
    : null;

  const handleUnstageAndIgnore = async (finding: SecurityScanFinding) => {
    if (!environmentId || !cwd) return;
    setBusyFindingId(finding.id);
    try {
      const outcome = await unstageCmd({
        environmentId,
        input: {
          cwd,
          filePath: finding.filePath,
        },
      });
      if (outcome._tag === "Failure") {
        const err = squashAtomCommandFailure(outcome);
        toastManager.add({
          type: "error",
          title: "Could not update .gitignore",
          description: err instanceof Error ? err.message : "Failed to unstage file.",
        });
        return;
      }
      toastManager.add({
        type: "success",
        title: "Protected sensitive file",
        description: `Unstaged ${finding.filePath} and added it to .gitignore.`,
      });
      await executeScan(scope);
    } finally {
      setBusyFindingId(null);
    }
  };

  const handleAllowlist = async (finding: SecurityScanFinding) => {
    if (!environmentId || !cwd) return;
    setBusyFindingId(finding.id);
    try {
      const outcome = await allowlistCmd({
        environmentId,
        input: {
          cwd,
          fingerprint: finding.id,
          note: `${finding.ruleId} (${finding.filePath})`,
        },
      });
      if (outcome._tag === "Failure") {
        const err = squashAtomCommandFailure(outcome);
        toastManager.add({
          type: "error",
          title: "Allowlist failed",
          description:
            err instanceof Error ? err.message : "Could not write .alstead-security-ignore.",
        });
        return;
      }
      toastManager.add({
        type: "success",
        title: "Finding allowlisted",
        description: "Saved exact fingerprint to .alstead-security-ignore.",
      });
      await executeScan(scope);
    } finally {
      setBusyFindingId(null);
    }
  };

  const handleCopyFixPrompt = async (finding: SecurityScanFinding) => {
    try {
      await navigator.clipboard.writeText(finding.fixPrompt);
      toastManager.add({
        type: "success",
        title: "Fix prompt copied",
        description:
          "Paste directly into your Alstead agent composer (raw secrets are never included).",
      });
    } catch {
      toastManager.add({
        type: "error",
        title: "Clipboard unavailable",
        description: "Could not copy fix prompt to clipboard.",
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex flex-wrap items-center gap-2">
              {blockingCount > 0 ? (
                <ShieldAlertIcon className="size-4 text-destructive" aria-hidden />
              ) : hasWarnOnlyFindings ? (
                <ShieldAlertIcon className="size-4 text-warning" aria-hidden />
              ) : (
                <ShieldCheckIcon className="size-4 text-success" aria-hidden />
              )}
              <span>Alstead Security Scan</span>
              {result?.patchline.enabled ? (
                <Badge variant="outline">
                  <SparklesIcon className="mr-1 size-3" aria-hidden />
                  Patchline ·{" "}
                  {result.patchline.source === "live" || result.patchline.source === "cached"
                    ? `${result.patchline.advisoriesChecked} advisories`
                    : "Offline"}
                </Badge>
              ) : null}
            </span>
          </DialogTitle>
          <DialogDescription>
            Built-in deterministic secret detection, sensitive-file guard, static security checks,
            AI-agent injection checks, and optional ASV Labs Patchline advisories. Raw secrets are
            always masked.
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            {preCommitGateBanner ? (
              <div
                className={cn(
                  "rounded-lg border px-3.5 py-2.5 text-xs",
                  preCommitGateBanner.tone === "destructive"
                    ? "border-destructive/40 bg-destructive/10 text-foreground"
                    : preCommitGateBanner.tone === "warning"
                      ? "border-warning/40 bg-warning/10 text-foreground"
                      : "border-success/40 bg-success/10 text-foreground",
                )}
              >
                <p className="font-medium">{preCommitGateBanner.message}</p>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant={scope === "changes" ? "default" : "ghost"}
                  disabled={isScanning}
                  onClick={() => {
                    setScopeOverride("changes");
                    void executeScan("changes");
                  }}
                >
                  Changes
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={scope === "project" ? "default" : "ghost"}
                  disabled={isScanning}
                  onClick={() => {
                    setScopeOverride("project");
                    void executeScan("project");
                  }}
                >
                  Full Project
                </Button>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <Switch
                    checked={prefs.includeBuiltInDictionary}
                    onCheckedChange={(checked) => {
                      updateSecurityScanPreferences({ includeBuiltInDictionary: checked });
                      void executeScan(scope, { includeBuiltInDictionary: checked });
                    }}
                  />
                  <span>Built-in Hygiene Dictionary</span>
                </label>

                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <Switch
                    checked={prefs.includePatchline}
                    onCheckedChange={(checked) => {
                      updateSecurityScanPreferences({ includePatchline: checked });
                      void executeScan(scope, { includePatchline: checked });
                    }}
                  />
                  <span>Patchline Advisories</span>
                </label>

                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={isScanning || !cwd || !environmentId}
                  onClick={() => void executeScan(scope)}
                >
                  {isScanning ? (
                    <Spinner className="mr-1 size-3" />
                  ) : (
                    <RefreshCwIcon className="mr-1 size-3" aria-hidden />
                  )}
                  Re-scan
                </Button>
              </div>
            </div>

            <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-medium text-foreground">Custom Watchlist</span>
                  <span className="text-muted-foreground">
                    Local-only · never committed ({prefs.customKeywords.length}/
                    {MAX_CUSTOM_SECURITY_KEYWORDS})
                  </span>
                </div>
                <form onSubmit={handleAddWatchlistKeywords} className="flex items-center gap-1.5">
                  <Input
                    size="compact"
                    value={keywordDraft}
                    onChange={(event) => setKeywordDraft(event.target.value)}
                    placeholder="Add codename, client, or internal host…"
                    aria-label="Add custom watchlist keyword"
                    className="w-56"
                    disabled={prefs.customKeywords.length >= MAX_CUSTOM_SECURITY_KEYWORDS}
                  />
                  <Button
                    type="submit"
                    size="xs"
                    variant="outline"
                    disabled={
                      keywordDraft.trim().length < 2 ||
                      prefs.customKeywords.length >= MAX_CUSTOM_SECURITY_KEYWORDS
                    }
                  >
                    <PlusIcon className="mr-1 size-3" aria-hidden />
                    Add
                  </Button>
                </form>
              </div>

              {prefs.customKeywords.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {prefs.customKeywords.map((keyword) => (
                    <span
                      key={keyword}
                      className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background px-2 py-0.5 font-mono text-2xs text-foreground"
                    >
                      <span>{keyword}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveWatchlistKeyword(keyword)}
                        aria-label={`Remove ${keyword} from watchlist`}
                        className="rounded-sm text-muted-foreground transition-colors hover:text-foreground"
                      >
                        <XIcon className="size-3" aria-hidden />
                      </button>
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-2xs text-muted-foreground">
                  Flag private project codenames, client names, or internal hostnames as
                  high-severity findings before committing.
                </p>
              )}
            </div>

            {result ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="error">Critical: {result.counts.critical}</Badge>
                  <Badge variant="warning">High: {result.counts.high}</Badge>
                  <Badge variant="info">Medium: {result.counts.medium}</Badge>
                  <Badge variant="secondary">Low: {result.counts.low}</Badge>
                </div>
                <span className="font-mono text-2xs text-muted-foreground">
                  {result.filesScanned} files · {Math.round(result.durationMs)} ms
                  {result.ignoredCount > 0 ? ` · ${result.ignoredCount} allowlisted` : ""}
                </span>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  ["all", "All"],
                  ["secrets", "Secrets"],
                  ["files", "Files & Env"],
                  ["code-agent", "Code & Agent"],
                  ["keywords-hygiene", "Keywords & Hygiene"],
                  ["patchline", "Patchline"],
                ] as const
              ).map(([key, label]) => (
                <Button
                  key={key}
                  type="button"
                  size="xs"
                  variant={filter === key ? "secondary" : "ghost"}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </Button>
              ))}
            </div>

            {errorText ? (
              <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                {errorText}
              </div>
            ) : isScanning && !result ? (
              <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
                <Spinner className="size-4" />
                <span>Scanning repository for secrets, SAST risks &amp; Patchline advisories…</span>
              </div>
            ) : filteredFindings.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-border/60 bg-muted/20 py-10 text-center">
                <CheckCircle2Icon className="size-8 text-success" aria-hidden />
                <p className="text-sm font-medium">No security findings in this view</p>
                <p className="max-w-md text-xs text-muted-foreground">
                  {scope === "changes"
                    ? "Your uncommitted changes look clean. Switch to Full Project to audit the entire repository and Patchline hardening checks."
                    : "Scanned cleanly with zero unignored findings."}
                </p>
              </div>
            ) : (
              <div className="max-h-[420px] space-y-2.5 overflow-y-auto pr-1">
                {filteredFindings.map((finding) => {
                  const isBusy = busyFindingId === finding.id;
                  return (
                    <div
                      key={finding.id}
                      className="space-y-2 rounded-lg border border-border/70 bg-card/60 p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={severityBadgeVariant(finding.severity)}>
                              {finding.severity.toUpperCase()}
                            </Badge>
                            {finding.patchlineCisaKev ? (
                              <Badge variant="destructive">CISA KEV</Badge>
                            ) : null}
                            {finding.patchlineUrgency ? (
                              <Badge variant="outline">{finding.patchlineUrgency}</Badge>
                            ) : null}
                            <span className="text-xs font-semibold text-foreground">
                              {finding.title}
                            </span>
                          </div>
                          <p className="font-mono text-2xs text-muted-foreground">
                            {finding.filePath}
                            {finding.line > 0 ? `:${finding.line}` : ""} · {finding.ruleId}
                          </p>
                        </div>
                      </div>

                      {finding.redactedSnippet ? (
                        <pre className="overflow-x-auto rounded bg-muted/60 px-2.5 py-1.5 font-mono text-2xs text-foreground">
                          {finding.redactedSnippet}
                        </pre>
                      ) : null}

                      <p className="text-xs text-muted-foreground">{finding.explanation}</p>
                      <p className="text-xs text-foreground/90">
                        <span className="font-medium">Fix:</span> {finding.remediation}
                      </p>

                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {finding.canUnstageAndGitignore ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="default"
                            disabled={isBusy}
                            onClick={() => void handleUnstageAndIgnore(finding)}
                          >
                            <FileWarningIcon className="mr-1 size-3" aria-hidden />
                            Unstage &amp; .gitignore
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => void handleCopyFixPrompt(finding)}
                        >
                          <CopyIcon className="mr-1 size-3" aria-hidden />
                          Copy Fix Prompt
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() => void handleAllowlist(finding)}
                        >
                          <EyeOffIcon className="mr-1 size-3" aria-hidden />
                          Allowlist
                        </Button>
                        {finding.patchlineUrl ? (
                          <a
                            href={finding.patchlineUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="ml-auto inline-flex items-center gap-1 text-2xs text-primary hover:underline"
                          >
                            <span>Patchline</span>
                            <ExternalLinkIcon className="size-3" aria-hidden />
                          </a>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
            Close
          </Button>
          {preCommitGate ? (
            <Button
              type="button"
              variant={blockingCount > 0 ? "destructive" : "default"}
              onClick={() => {
                handleOpenChange(false);
                preCommitGate.onProceedAnyway();
              }}
            >
              {blockingCount > 0
                ? `Override & ${preCommitGate.actionLabel}`
                : `Continue ${preCommitGate.actionLabel}`}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
