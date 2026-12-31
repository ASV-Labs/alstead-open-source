import {
  DEFAULT_MORNING_BRIEF_POLICY,
  MORNING_BRIEF_WS_METHODS,
  PERSISTENT_WS_METHODS,
  type EnvironmentId,
  type MorningBriefAction,
  type MorningBriefDismissInput,
  type MorningBriefGenerateNowInput,
  type MorningBriefOvernightRunItem,
  type MorningBriefSchedulePolicy,
  type MorningBriefSchedulePolicyPatch,
  type MorningBriefSnapshot,
  type MorningBriefStateResponse,
  type MorningBriefTeamworkReport,
  type PersistentSessionStatus,
  type TaskLane,
} from "@alstead/contracts";
import { createEnvironmentRpcCommand } from "@alstead/client-runtime/state/runtime";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  CpuIcon,
  FileTextIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  HelpCircleIcon,
  Loader2Icon,
  MoonIcon,
  PlayIcon,
  PowerOffIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SparklesIcon,
  SunriseIcon,
  UsersIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useId, useMemo, useState } from "react";

import { cn } from "~/lib/utils";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironment } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { EffortPreset } from "./EffortPresetPills";

const morningBriefGetLatestCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "morning-brief:get-latest",
  tag: MORNING_BRIEF_WS_METHODS.morningBriefGetLatest,
  concurrency: {
    mode: "singleFlight",
    key: ({ environmentId }) => environmentId,
  },
});

const morningBriefGenerateNowCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "morning-brief:generate-now",
  tag: MORNING_BRIEF_WS_METHODS.morningBriefGenerateNow,
});

const morningBriefUpdatePolicyCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "morning-brief:update-policy",
  tag: MORNING_BRIEF_WS_METHODS.morningBriefUpdatePolicy,
});

const morningBriefDismissCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "morning-brief:dismiss",
  tag: MORNING_BRIEF_WS_METHODS.morningBriefDismiss,
});

const resumeOvernightSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "morning-brief:resume-overnight",
  tag: PERSISTENT_WS_METHODS.persistentResumeSession,
});

const INITIAL_MORNING_BRIEF_STATE: MorningBriefStateResponse = {
  policy: DEFAULT_MORNING_BRIEF_POLICY,
  latest: null,
};

const MAX_VISIBLE_ACTIONS = 4;
const NIGHTLY_HOUR_OPTIONS: readonly number[] = Array.from({ length: 24 }, (_, hour) => hour);

export interface MorningBriefRpcClient {
  readonly getLatest: () => Promise<MorningBriefStateResponse | null>;
  readonly generateNow: (
    input?: MorningBriefGenerateNowInput,
  ) => Promise<MorningBriefStateResponse | null>;
  readonly updatePolicy: (
    patch: MorningBriefSchedulePolicyPatch,
  ) => Promise<MorningBriefStateResponse | null>;
  readonly dismiss: (input: MorningBriefDismissInput) => Promise<MorningBriefStateResponse | null>;
}

export interface MorningDeskBriefController {
  readonly state: MorningBriefStateResponse;
  readonly busy?: boolean;
  readonly generating?: boolean;
  readonly errorMessage?: string | null;
  readonly onGenerate: (force?: boolean) => void | Promise<void>;
  readonly onUpdatePolicy: (patch: MorningBriefSchedulePolicyPatch) => void | Promise<void>;
  readonly onDismiss: (briefId: string) => void | Promise<void>;
}

export interface MorningDeskBriefCardProps {
  readonly environmentId?: EnvironmentId | null;
  /** Optional injected controller for deterministic testing or custom transports. */
  readonly controller?: MorningDeskBriefController;
  /** Optional injected live RPC client override for deterministic testing. */
  readonly rpcClient?: MorningBriefRpcClient;
  /** Invoked when a user clicks one of the brief's 1-click actions to prefill the composer. */
  readonly onSelectAction: (action: MorningBriefAction) => void;
  /** Optional handler for 1-click "Open thread" on an overnight run item. */
  readonly onOpenOvernightThread?: (run: MorningBriefOvernightRunItem) => void;
  /** Optional handler for 1-click "Review diff" on an overnight run item. */
  readonly onReviewOvernightDiff?: (run: MorningBriefOvernightRunItem) => void;
  /** Optional handler for 1-click "Resume" on a paused/capped overnight run item. */
  readonly onResumeOvernightRun?: (run: MorningBriefOvernightRunItem) => void | Promise<void>;
  /** Optional handler for clicking a deliverable link on an overnight run item. */
  readonly onOpenOvernightArtifact?: (
    run: MorningBriefOvernightRunItem,
    artifactPath: string,
  ) => void;
  /** Controls visibility; returns `null` when `false`. Defaults to `true`. */
  readonly visible?: boolean;
  readonly disabled?: boolean;
  readonly className?: string;
}

export function mapMorningBriefLaneToEffort(lane: TaskLane): EffortPreset {
  switch (lane) {
    case "quick":
      return "QUICK";
    case "deep":
      return "DEEP";
    case "code":
    case "vision":
      return "THINK";
  }
}

function formatNormalizedRunHour(hour: number): number {
  return ((Math.trunc(hour) % 24) + 24) % 24;
}

export function formatRunHourLabel(hour: number): string {
  const normalized = formatNormalizedRunHour(hour);
  if (normalized === 0) return "12 AM";
  if (normalized < 12) return `${normalized} AM`;
  if (normalized === 12) return "12 PM";
  return `${normalized - 12} PM`;
}

function NightlyHourSelect({
  value,
  disabled,
  onChange,
}: {
  readonly value: number;
  readonly disabled: boolean;
  readonly onChange: (hour: number) => void;
}) {
  const normalized = formatNormalizedRunHour(value);
  return (
    <select
      aria-label="Nightly brief hour"
      data-morning-brief-run-hour="true"
      value={normalized}
      disabled={disabled}
      onChange={(event) => {
        const nextHour = Number(event.currentTarget.value);
        if (Number.isInteger(nextHour) && nextHour >= 0 && nextHour <= 23) {
          onChange(nextHour);
        }
      }}
      className={cn(
        "h-5 cursor-pointer rounded border border-border/80 bg-background/80 px-1 font-mono text-3xs leading-none text-foreground transition-colors hover:border-border",
        "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        "disabled:pointer-events-none disabled:opacity-50",
      )}
    >
      {NIGHTLY_HOUR_OPTIONS.map((hour) => (
        <option key={hour} value={hour}>
          {formatRunHourLabel(hour)}
        </option>
      ))}
    </select>
  );
}

type MorningBriefSnapshotWithFallback = MorningBriefSnapshot & {
  readonly fallbackReason?: string | null;
};

function resolveModelBadgeLabel(brief: MorningBriefSnapshot): string {
  if (brief.mode === "local-llm" && brief.modelUsed) {
    return brief.modelUsed;
  }
  return "Offline deterministic";
}

function resolveFallbackReason(brief: MorningBriefSnapshot): string | null {
  if (brief.mode !== "deterministic-offline") {
    return null;
  }
  const raw = (brief as MorningBriefSnapshotWithFallback).fallbackReason;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mergeMorningBriefPolicyPatch(
  current: MorningBriefSchedulePolicy,
  patch: MorningBriefSchedulePolicyPatch,
): MorningBriefSchedulePolicy {
  return {
    enabled: patch.enabled ?? current.enabled,
    runHourLocal: patch.runHourLocal ?? current.runHourLocal,
    maxProjects: patch.maxProjects ?? current.maxProjects,
    localOnly: patch.localOnly ?? current.localOnly,
    autoUnloadAfterRun: patch.autoUnloadAfterRun ?? current.autoUnloadAfterRun,
  };
}

type MorningBriefReportTab = "personal" | "teamwork";

function hasTeamworkActivity(report: MorningBriefTeamworkReport | null | undefined): boolean {
  if (!report) return false;
  return (
    report.questionsDeflectedLast24h > 0 ||
    report.pendingEscalationsCount > 0 ||
    report.activeGuestWorktreesCount > 0 ||
    report.activeGuestWorktrees.length > 0 ||
    report.pendingEscalations.length > 0 ||
    report.attributedCommits.length > 0
  );
}

function tierBadgeVariant(tier: "L0" | "L1" | "L2" | "L3" | "L4") {
  if (tier === "L4") return "destructive" as const;
  if (tier === "L3") return "warning" as const;
  if (tier === "L2") return "info" as const;
  return "secondary" as const;
}

function guestStatusBadgeVariant(status: "active" | "frozen" | "revoked") {
  if (status === "frozen") return "info" as const;
  if (status === "revoked") return "error" as const;
  return "success" as const;
}

function MorningBriefTeamworkView({
  report,
}: {
  readonly report: MorningBriefTeamworkReport | null;
}) {
  if (!report || !hasTeamworkActivity(report)) {
    return (
      <div
        data-morning-brief-teamwork-panel="true"
        data-morning-brief-teamwork-empty="true"
        className="flex flex-col items-start gap-1.5 rounded-lg border border-dashed border-border/80 bg-muted/30 px-3.5 py-3 text-left"
      >
        <div className="flex items-center gap-1.5 font-sans font-medium text-xs text-foreground">
          <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          <span>Solo mode (L0 Off — Private by default)</span>
        </div>
        <p className="font-sans text-xs leading-relaxed text-muted-foreground">
          No foreign guest worktrees, deflected teammate questions, pending escalations, or
          agent-attributed teamwork commits in the last 24h. Enable Co-Work &amp; Team Agents per
          project in Settings → Connections whenever you want teammates to collaborate with your
          local concierge.
        </p>
      </div>
    );
  }

  return (
    <div data-morning-brief-teamwork-panel="true" className="space-y-3">
      {report.summary.trim() ? (
        <p
          data-morning-brief-teamwork-summary="true"
          className="font-sans text-xs leading-relaxed text-card-foreground/85"
        >
          {report.summary}
        </p>
      ) : null}

      {/* Compact 24h teamwork metrics */}
      <div className="grid grid-cols-3 gap-2">
        <div
          data-morning-brief-teamwork-deflected="true"
          className="rounded-lg border border-border/80 bg-muted/45 px-2.5 py-2"
        >
          <div className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
            Deflected (24h)
          </div>
          <div className="mt-0.5 font-sans font-semibold text-sm tabular-nums text-foreground">
            {report.questionsDeflectedLast24h}
          </div>
        </div>
        <div
          data-morning-brief-teamwork-guests-count="true"
          className="rounded-lg border border-border/80 bg-muted/45 px-2.5 py-2"
        >
          <div className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
            Guest Worktrees
          </div>
          <div className="mt-0.5 font-sans font-semibold text-sm tabular-nums text-foreground">
            {report.activeGuestWorktreesCount}
          </div>
        </div>
        <div
          data-morning-brief-teamwork-escalations-count="true"
          className="rounded-lg border border-border/80 bg-muted/45 px-2.5 py-2"
        >
          <div className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
            Escalations
          </div>
          <div className="mt-0.5 font-sans font-semibold text-sm tabular-nums text-foreground">
            {report.pendingEscalationsCount}
          </div>
        </div>
      </div>

      {/* Active Foreign Guest Worktrees */}
      {report.activeGuestWorktrees.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 font-mono text-3xs uppercase tracking-wide text-muted-foreground">
            <UsersIcon aria-hidden="true" className="size-3 shrink-0" />
            <span>Active Foreign Guest Worktrees</span>
          </div>
          <ul
            role="list"
            aria-label="Active foreign guest worktrees"
            data-morning-brief-teamwork-guests="true"
            className="space-y-1.5"
          >
            {report.activeGuestWorktrees.map((guest) => (
              <li
                key={guest.sessionId}
                data-morning-brief-guest={guest.sessionId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-surface-raised/80 px-2.5 py-2"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-sans font-medium text-xs text-foreground">
                      {guest.ownerHandle}
                    </span>
                    <span className="text-muted-foreground/60" aria-hidden="true">
                      ·
                    </span>
                    <span className="truncate font-sans text-xs text-muted-foreground">
                      {guest.projectName} ({guest.agentDisplayName})
                    </span>
                  </div>
                  <div className="flex items-center gap-1 font-mono text-3xs text-muted-foreground">
                    <GitBranchIcon aria-hidden="true" className="size-2.5 shrink-0" />
                    <span className="truncate">{guest.branchName}</span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Badge variant={tierBadgeVariant(guest.accessTier)} size="sm">
                    {guest.accessTier}
                  </Badge>
                  <Badge variant={guestStatusBadgeVariant(guest.status)} size="sm">
                    {guest.status}
                  </Badge>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Pending Escalations */}
      {report.pendingEscalations.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 font-mono text-3xs uppercase tracking-wide text-muted-foreground">
            <HelpCircleIcon aria-hidden="true" className="size-3 shrink-0" />
            <span>Pending Escalations</span>
          </div>
          <ul
            role="list"
            aria-label="Pending escalations"
            data-morning-brief-teamwork-escalations="true"
            className="space-y-1.5"
          >
            {report.pendingEscalations.map((item) => (
              <li
                key={item.escalationId}
                data-morning-brief-escalation={item.escalationId}
                className="space-y-1 rounded-lg border border-border/80 bg-surface-raised/80 px-2.5 py-2"
              >
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="font-medium text-foreground">{item.callerHandle}</span>
                  <span className="text-muted-foreground/60" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-muted-foreground">{item.projectName}</span>
                </div>
                <p className="font-sans text-xs leading-snug text-card-foreground/90">
                  {item.question}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Recent Agent-Attributed Commits */}
      {report.attributedCommits.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 font-mono text-3xs uppercase tracking-wide text-muted-foreground">
            <GitCommitHorizontalIcon aria-hidden="true" className="size-3 shrink-0" />
            <span>Recent Agent-Attributed Commits</span>
          </div>
          <ul
            role="list"
            aria-label="Recent agent-attributed commits"
            data-morning-brief-teamwork-commits="true"
            className="space-y-1.5"
          >
            {report.attributedCommits.map((commit) => (
              <li
                key={`${commit.projectName}:${commit.commitSha}`}
                data-morning-brief-commit={commit.commitSha}
                className="space-y-1.5 rounded-lg border border-border/80 bg-surface-raised/80 px-2.5 py-2"
              >
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <code className="font-mono text-3xs text-muted-foreground">
                    {commit.commitSha.slice(0, 7)}
                  </code>
                  <span className="font-medium text-foreground">{commit.subject}</span>
                  <span className="text-muted-foreground/60" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-2xs text-muted-foreground">{commit.projectName}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {commit.agents.map((agent) => (
                    <Badge key={agent} variant="info" size="sm">
                      Alstead-Agent: {agent}
                    </Badge>
                  ))}
                  {commit.operatorHandle ? (
                    <Badge variant="outline" size="sm">
                      Alstead-Operator: {commit.operatorHandle}
                    </Badge>
                  ) : null}
                  {commit.delegatedByHandle ? (
                    <Badge variant="warning" size="sm">
                      Delegated: {commit.delegatedByHandle}
                    </Badge>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function overnightStatusBadgeVariant(status: PersistentSessionStatus) {
  if (status === "completed") return "success" as const;
  if (status.startsWith("paused_")) return "warning" as const;
  if (status === "deadline_exceeded" || status === "budget_exceeded" || status === "failed") {
    return "error" as const;
  }
  return "secondary" as const;
}

function isResumableOvernightStatus(status: PersistentSessionStatus): boolean {
  return (
    status.startsWith("paused_") || status === "deadline_exceeded" || status === "budget_exceeded"
  );
}

function MorningBriefOvernightRunsSection({
  runs,
  disabled,
  onSelectAction,
  onOpenOvernightThread,
  onReviewOvernightDiff,
  onResumeOvernightRun,
  onOpenOvernightArtifact,
}: {
  readonly runs: ReadonlyArray<MorningBriefOvernightRunItem>;
  readonly disabled: boolean;
  readonly onSelectAction: (action: MorningBriefAction) => void;
  readonly onOpenOvernightThread?: ((run: MorningBriefOvernightRunItem) => void) | undefined;
  readonly onReviewOvernightDiff?: ((run: MorningBriefOvernightRunItem) => void) | undefined;
  readonly onResumeOvernightRun?:
    | ((run: MorningBriefOvernightRunItem) => void | Promise<void>)
    | undefined;
  readonly onOpenOvernightArtifact?:
    | ((run: MorningBriefOvernightRunItem, artifactPath: string) => void)
    | undefined;
}) {
  if (runs.length === 0) return null;

  return (
    <div data-morning-brief-overnight-runs="true" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-mono text-3xs uppercase tracking-wide text-muted-foreground">
          <MoonIcon aria-hidden="true" className="size-3 shrink-0" />
          <span>Overnight Runs</span>
        </div>
        <Badge variant="secondary" size="sm">
          {runs.length}
        </Badge>
      </div>

      <ul role="list" aria-label="Overnight Runs" className="space-y-2">
        {runs.map((run) => {
          const resumable = isResumableOvernightStatus(run.status);
          return (
            <li
              key={run.sessionId}
              data-morning-brief-overnight-run={run.sessionId}
              className="space-y-2 rounded-lg border border-border/80 bg-surface-raised/80 px-3 py-2.5"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-sans font-medium text-xs text-foreground">
                      {run.title}
                    </span>
                    <Badge
                      variant={overnightStatusBadgeVariant(run.status)}
                      size="sm"
                      data-morning-brief-overnight-status={run.status}
                    >
                      {run.status.replace(/_/g, " ")}
                    </Badge>
                    <Badge
                      variant={
                        run.verificationPassed === true
                          ? "success"
                          : run.verificationPassed === false
                            ? "error"
                            : "secondary"
                      }
                      size="sm"
                      data-morning-brief-overnight-verdict={
                        run.verificationPassed === true
                          ? "passed"
                          : run.verificationPassed === false
                            ? "failed"
                            : "unverified"
                      }
                    >
                      {run.verificationPassed === true ? (
                        <CheckCircle2Icon className="mr-1 size-2.5" aria-hidden="true" />
                      ) : run.verificationPassed === false ? (
                        <XCircleIcon className="mr-1 size-2.5" aria-hidden="true" />
                      ) : null}
                      {run.verificationPassed === true
                        ? "Tests passed"
                        : run.verificationPassed === false
                          ? "Verification failed"
                          : "Not verified"}
                    </Badge>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-3xs text-muted-foreground">
                    {run.branchName ? (
                      <span className="inline-flex items-center gap-1">
                        <GitBranchIcon aria-hidden="true" className="size-2.5 shrink-0" />
                        <span>{run.branchName}</span>
                      </span>
                    ) : null}
                    <span>
                      {run.commitsCount} {run.commitsCount === 1 ? "commit" : "commits"}
                    </span>
                    {run.verificationSummary ? (
                      <span className="truncate font-sans text-2xs text-muted-foreground">
                        · {run.verificationSummary}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>

              {run.artifactPaths.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1">
                  <span className="font-mono text-3xs text-muted-foreground">Deliverables:</span>
                  {run.artifactPaths.map((artifactPath) => (
                    <button
                      key={artifactPath}
                      type="button"
                      disabled={disabled}
                      data-morning-brief-overnight-artifact={artifactPath}
                      onClick={() => {
                        if (disabled) return;
                        if (onOpenOvernightArtifact) {
                          onOpenOvernightArtifact(run, artifactPath);
                        } else {
                          onSelectAction({
                            id: `act_overnight_artifact_${run.sessionId}_${artifactPath}`,
                            title: `Open ${artifactPath} from ${run.title}`,
                            description: `Inspect overnight deliverable ${artifactPath}`,
                            prompt: `Read and summarize the overnight deliverable "${artifactPath}" from session ${run.sessionId}.`,
                            lane: "quick",
                          });
                        }
                      }}
                      className="inline-flex cursor-pointer items-center gap-1 rounded border border-border/80 bg-background/80 px-1.5 py-0.5 font-mono text-3xs text-foreground hover:bg-accent disabled:opacity-50"
                    >
                      <FileTextIcon className="size-2.5 shrink-0 text-primary" aria-hidden="true" />
                      <span>{artifactPath}</span>
                    </button>
                  ))}
                </div>
              ) : null}

              {run.openQuestions.length > 0 ? (
                <div className="space-y-0.5 rounded border border-border/60 bg-muted/35 px-2.5 py-1.5">
                  <div className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                    Open questions
                  </div>
                  <ul className="list-disc space-y-0.5 pl-4 text-2xs text-card-foreground/90">
                    {run.openQuestions.map((question) => (
                      <li key={`${run.sessionId}-q-${question}`}>{question}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={disabled}
                  data-morning-brief-overnight-open-thread={run.sessionId}
                  onClick={() => {
                    if (disabled) return;
                    if (onOpenOvernightThread) {
                      onOpenOvernightThread(run);
                    } else {
                      onSelectAction({
                        id: `act_overnight_open_${run.sessionId}`,
                        title: `Open thread for ${run.title}`,
                        description: `Continue from overnight session ${run.sessionId}`,
                        prompt: `Open and summarize overnight session ${run.sessionId} (${run.title}) and present the final results.`,
                        lane: "quick",
                      });
                    }
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-background px-2 py-1 font-sans font-medium text-2xs text-foreground hover:bg-accent disabled:opacity-50"
                >
                  <span>Open thread</span>
                  <ArrowUpRightIcon className="size-3" aria-hidden="true" />
                </button>

                <button
                  type="button"
                  disabled={disabled}
                  data-morning-brief-overnight-review-diff={run.sessionId}
                  onClick={() => {
                    if (disabled) return;
                    if (onReviewOvernightDiff) {
                      onReviewOvernightDiff(run);
                    } else {
                      onSelectAction({
                        id: `act_overnight_diff_${run.sessionId}`,
                        title: `Review diff for ${run.title}`,
                        description: run.branchName
                          ? `Inspect changes on ${run.branchName}`
                          : `Inspect changes from ${run.sessionId}`,
                        prompt: `Review the git diff and CHANGES.diff for overnight run ${run.sessionId}${run.branchName ? ` on branch ${run.branchName}` : ""}, flag any risks, and recommend next steps.`,
                        lane: "code",
                      });
                    }
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-background px-2 py-1 font-sans font-medium text-2xs text-foreground hover:bg-accent disabled:opacity-50"
                >
                  <GitCommitHorizontalIcon className="size-3" aria-hidden="true" />
                  <span>Review diff</span>
                </button>

                {resumable ? (
                  <button
                    type="button"
                    disabled={disabled}
                    data-morning-brief-overnight-resume={run.sessionId}
                    onClick={() => {
                      if (disabled) return;
                      if (onResumeOvernightRun) {
                        void onResumeOvernightRun(run);
                      } else {
                        onSelectAction({
                          id: `act_overnight_resume_${run.sessionId}`,
                          title: `Resume ${run.title}`,
                          description: `Resume paused/capped overnight run ${run.sessionId}`,
                          prompt: `Resume overnight session ${run.sessionId} (${run.title}) and address any remaining open questions.`,
                          lane: "code",
                        });
                      }
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-1 font-sans font-medium text-2xs text-primary hover:bg-primary/15 disabled:opacity-50"
                  >
                    <PlayIcon className="size-3" aria-hidden="true" />
                    <span>Resume</span>
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Pure presentational Morning Desk Brief bar/card used by both live and controlled modes. */
export const MorningDeskBriefCardView = memo(function MorningDeskBriefCardView({
  controller,
  onSelectAction,
  onOpenOvernightThread,
  onReviewOvernightDiff,
  onResumeOvernightRun,
  onOpenOvernightArtifact,
  disabled = false,
  className,
}: {
  readonly controller: MorningDeskBriefController;
  readonly onSelectAction: (action: MorningBriefAction) => void;
  readonly onOpenOvernightThread?: ((run: MorningBriefOvernightRunItem) => void) | undefined;
  readonly onReviewOvernightDiff?: ((run: MorningBriefOvernightRunItem) => void) | undefined;
  readonly onResumeOvernightRun?:
    | ((run: MorningBriefOvernightRunItem) => void | Promise<void>)
    | undefined;
  readonly onOpenOvernightArtifact?:
    | ((run: MorningBriefOvernightRunItem, artifactPath: string) => void)
    | undefined;
  readonly disabled?: boolean;
  readonly className?: string;
}) {
  const headingId = useId();
  const nightlyToggleId = useId();
  const [activeTab, setActiveTab] = useState<MorningBriefReportTab>("personal");
  const { state, busy = false, generating = false, errorMessage = null } = controller;
  const { policy, latest } = state;
  const activeBrief = latest !== null && latest.dismissedAt === null ? latest : null;
  const runHourLabel = formatRunHourLabel(policy.runHourLocal);

  if (activeBrief === null) {
    return (
      <section
        aria-label="Morning Desk Brief"
        data-morning-brief-card="true"
        data-morning-brief-state="collapsed"
        className={cn("mx-auto w-full max-w-(--chat-content-max-width)", className)}
      >
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card/85 px-3 py-2 text-card-foreground backdrop-blur-xs transition-colors",
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <SunriseIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning-foreground" />
            <span className="truncate font-sans font-medium text-xs tracking-tight">
              Morning Desk Brief
            </span>
            <span className="text-muted-foreground/50" aria-hidden="true">
              ·
            </span>
            <span
              data-morning-brief-cost="true"
              className="inline-flex shrink-0 items-center rounded-full border border-success/35 bg-success/12 px-1.5 py-0.5 font-mono font-medium text-3xs leading-none text-success-foreground"
            >
              $0 Local
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="inline-flex items-center gap-1.5 font-mono text-3xs text-muted-foreground">
              <label
                htmlFor={nightlyToggleId}
                className="inline-flex cursor-pointer items-center gap-1.5"
              >
                <MoonIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                <span>Nightly</span>
                <Switch
                  id={nightlyToggleId}
                  size="sm"
                  data-morning-brief-nightly-toggle="true"
                  aria-label={`Nightly ${runHourLabel} dreaming schedule`}
                  checked={policy.enabled}
                  disabled={busy}
                  onCheckedChange={(checked) => {
                    void controller.onUpdatePolicy({ enabled: checked });
                  }}
                />
              </label>
              <NightlyHourSelect
                value={policy.runHourLocal}
                disabled={busy}
                onChange={(runHourLocal) => {
                  void controller.onUpdatePolicy({ runHourLocal });
                }}
              />
            </div>

            <button
              type="button"
              data-morning-brief-generate="true"
              disabled={busy || disabled}
              onClick={() => {
                if (busy || disabled) return;
                void controller.onGenerate(true);
              }}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-foreground/15 bg-foreground px-2.5 py-1 font-sans font-medium text-2xs leading-none text-background transition-colors hover:bg-foreground/90",
                "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                "disabled:pointer-events-none disabled:opacity-50",
              )}
            >
              {generating ? (
                <Loader2Icon aria-hidden="true" className="size-3 shrink-0 animate-spin" />
              ) : (
                <SparklesIcon aria-hidden="true" className="size-3 shrink-0" />
              )}
              <span>{generating ? "Generating…" : "Generate Brief"}</span>
            </button>
          </div>
        </div>

        {errorMessage ? (
          <p
            role="status"
            data-morning-brief-error="true"
            className="mt-1 px-1 font-mono text-3xs text-error-foreground"
          >
            {errorMessage}
          </p>
        ) : null}
      </section>
    );
  }

  const modelBadgeLabel = resolveModelBadgeLabel(activeBrief);
  const fallbackReason = resolveFallbackReason(activeBrief);
  const visibleActions = activeBrief.actions.slice(0, MAX_VISIBLE_ACTIONS);
  const teamworkReport = activeBrief.teamwork ?? null;
  const teamworkAttentionCount =
    (teamworkReport?.pendingEscalationsCount ?? 0) +
    (teamworkReport?.activeGuestWorktreesCount ?? 0);

  return (
    <section
      aria-labelledby={headingId}
      data-morning-brief-card="true"
      data-morning-brief-state="expanded"
      data-morning-brief-id={activeBrief.briefId}
      className={cn("mx-auto w-full max-w-(--chat-content-max-width)", className)}
    >
      <div
        className={cn(
          "space-y-3 rounded-xl border border-border/80 bg-card/90 p-3.5 text-card-foreground backdrop-blur-xs transition-colors",
        )}
      >
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <SunriseIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-warning-foreground"
              />
              <span
                data-morning-brief-cost="true"
                className="inline-flex items-center rounded-full border border-success/35 bg-success/12 px-1.5 py-0.5 font-mono font-medium text-3xs leading-none text-success-foreground"
              >
                $0 Local
              </span>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      data-morning-brief-model="true"
                      className="inline-flex max-w-56 items-center gap-1 truncate rounded-full border border-border bg-muted/70 px-2 py-0.5 font-mono text-3xs leading-none text-muted-foreground"
                    >
                      <CpuIcon aria-hidden="true" className="size-2.5 shrink-0 opacity-75" />
                      <span className="truncate">{modelBadgeLabel}</span>
                    </span>
                  }
                />
                <TooltipPopup>{activeBrief.engine ?? modelBadgeLabel}</TooltipPopup>
              </Tooltip>
              {activeBrief.unloadedAfterRun ? (
                <span
                  data-morning-brief-unloaded="true"
                  className="inline-flex items-center gap-1 rounded-full border border-info/30 bg-info/12 px-1.5 py-0.5 font-mono text-3xs leading-none text-info-foreground"
                >
                  <PowerOffIcon aria-hidden="true" className="size-2.5 shrink-0" />
                  <span>RAM Unloaded</span>
                </span>
              ) : null}
            </div>
            <h3
              id={headingId}
              data-morning-brief-headline="true"
              className="font-sans font-semibold text-sm leading-snug tracking-tight"
            >
              {activeBrief.headline}
            </h3>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <div
              role="tablist"
              aria-label="Morning Desk Brief report view"
              data-morning-brief-tabs="true"
              className="inline-flex items-center rounded-lg border border-border/80 bg-muted/50 p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "personal"}
                data-morning-brief-tab="personal"
                onClick={() => setActiveTab("personal")}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 font-sans font-medium text-2xs leading-none transition-colors",
                  activeTab === "personal"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>Personal</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "teamwork"}
                data-morning-brief-tab="teamwork"
                onClick={() => setActiveTab("teamwork")}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 font-sans font-medium text-2xs leading-none transition-colors",
                  activeTab === "teamwork"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>Teamwork</span>
                {teamworkAttentionCount > 0 ? (
                  <Badge variant="warning" size="sm" data-morning-brief-teamwork-badge="true">
                    {teamworkAttentionCount}
                  </Badge>
                ) : null}
              </button>
            </div>

            <div className="inline-flex items-center gap-1.5 rounded-lg border border-border/80 px-2 py-1 font-mono text-3xs text-muted-foreground">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <label
                      htmlFor={nightlyToggleId}
                      className="inline-flex cursor-pointer items-center gap-1.5"
                    >
                      <MoonIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                      <span>Nightly</span>
                      <Switch
                        id={nightlyToggleId}
                        size="sm"
                        data-morning-brief-nightly-toggle="true"
                        aria-label={`Nightly ${runHourLabel} dreaming schedule`}
                        checked={policy.enabled}
                        disabled={busy}
                        onCheckedChange={(checked) => {
                          void controller.onUpdatePolicy({ enabled: checked });
                        }}
                      />
                    </label>
                  }
                />
                <TooltipPopup>{`Nightly ${runHourLabel} ($0 Local)`}</TooltipPopup>
              </Tooltip>
              <NightlyHourSelect
                value={policy.runHourLocal}
                disabled={busy}
                onChange={(runHourLocal) => {
                  void controller.onUpdatePolicy({ runHourLocal });
                }}
              />
            </div>

            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-morning-brief-refresh="true"
                    aria-label="Refresh Morning Desk Brief"
                    disabled={busy || disabled}
                    onClick={() => {
                      if (busy || disabled) return;
                      void controller.onGenerate(true);
                    }}
                    className={cn(
                      "inline-flex size-7 cursor-pointer items-center justify-center rounded-lg border border-border/80 text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground",
                      "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      "disabled:pointer-events-none disabled:opacity-50",
                    )}
                  >
                    <RefreshCwIcon
                      aria-hidden="true"
                      className={cn("size-3.5", generating && "animate-spin")}
                    />
                  </button>
                }
              />
              <TooltipPopup>Refresh Morning Desk Brief</TooltipPopup>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-morning-brief-dismiss="true"
                    aria-label="Dismiss Morning Desk Brief"
                    disabled={busy}
                    onClick={() => {
                      if (busy) return;
                      void controller.onDismiss(activeBrief.briefId);
                    }}
                    className={cn(
                      "inline-flex size-7 cursor-pointer items-center justify-center rounded-lg border border-border/80 text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground",
                      "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      "disabled:pointer-events-none disabled:opacity-50",
                    )}
                  >
                    <XIcon aria-hidden="true" className="size-3.5" />
                  </button>
                }
              />
              <TooltipPopup>Dismiss Morning Desk Brief</TooltipPopup>
            </Tooltip>
          </div>
        </div>

        {activeTab === "teamwork" ? (
          <MorningBriefTeamworkView report={teamworkReport} />
        ) : (
          <>
            {/* Summary */}
            <div className="space-y-1">
              <p
                data-morning-brief-summary="true"
                className="whitespace-pre-line font-sans text-xs leading-relaxed text-card-foreground/85"
              >
                {activeBrief.summary}
              </p>
              {fallbackReason ? (
                <p
                  data-morning-brief-fallback-reason="true"
                  className="font-mono text-3xs leading-snug text-muted-foreground"
                >
                  Offline fallback: {fallbackReason}
                </p>
              ) : null}
            </div>

            {/* Project Pulses */}
            {activeBrief.projects.length > 0 ? (
              <ul
                role="list"
                aria-label="Project pulses"
                data-morning-brief-pulses="true"
                className="flex flex-wrap gap-1.5"
              >
                {activeBrief.projects.map((project) => (
                  <li
                    key={project.projectId}
                    data-morning-brief-project={project.projectId}
                    className={cn(
                      "inline-flex flex-wrap items-center gap-1.5 rounded-lg border border-border/80 bg-muted/60 px-2 py-1 font-mono text-3xs leading-none text-muted-foreground",
                    )}
                  >
                    <span className="font-sans font-medium text-2xs text-foreground">
                      {project.projectName}
                    </span>
                    {project.branch ? (
                      <span className="inline-flex items-center gap-0.5 text-muted-foreground">
                        <GitBranchIcon aria-hidden="true" className="size-2.5 shrink-0" />
                        <span className="max-w-30 truncate">{project.branch}</span>
                      </span>
                    ) : null}
                    <span className="opacity-35" aria-hidden="true">
                      ·
                    </span>
                    <span>
                      {project.commitsLast24h} {project.commitsLast24h === 1 ? "commit" : "commits"}
                    </span>
                    <span className="opacity-35" aria-hidden="true">
                      ·
                    </span>
                    <span>{project.dirtyFileCount} modified</span>
                    <span className="opacity-35" aria-hidden="true">
                      ·
                    </span>
                    <span>{project.openBoardCards} board</span>
                  </li>
                ))}
              </ul>
            ) : null}

            {/* Overnight Runs Digest */}
            {activeBrief.overnightRuns && activeBrief.overnightRuns.length > 0 ? (
              <MorningBriefOvernightRunsSection
                runs={activeBrief.overnightRuns}
                disabled={disabled || busy}
                onSelectAction={onSelectAction}
                onOpenOvernightThread={onOpenOvernightThread}
                onReviewOvernightDiff={onReviewOvernightDiff}
                onResumeOvernightRun={onResumeOvernightRun}
                onOpenOvernightArtifact={onOpenOvernightArtifact}
              />
            ) : null}

            {/* 1-click Actions */}
            {visibleActions.length > 0 ? (
              <ul
                role="list"
                aria-label="Morning Desk Brief actions"
                className="grid grid-cols-1 gap-2 sm:grid-cols-2"
              >
                {visibleActions.map((action) => (
                  <li key={action.id} className="min-w-0">
                    <button
                      type="button"
                      disabled={disabled}
                      data-morning-brief-action={action.id}
                      data-morning-brief-action-lane={action.lane}
                      onClick={() => {
                        if (disabled) return;
                        onSelectAction(action);
                      }}
                      className={cn(
                        "group flex min-h-14 w-full cursor-pointer flex-col justify-between rounded-lg border border-border/80 bg-surface-raised/80 px-3 py-2 text-left text-foreground transition-colors duration-150 hover:border-border hover:bg-accent/70",
                        "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                        "disabled:pointer-events-none disabled:opacity-50",
                      )}
                    >
                      <div className="flex w-full min-w-0 items-center justify-between gap-2">
                        <span className="truncate font-sans font-medium text-xs leading-tight tracking-tight">
                          {action.title}
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1">
                          <span className="rounded border border-border px-1.5 py-0.5 font-mono text-3xs leading-none uppercase tracking-wide text-muted-foreground">
                            {action.lane}
                          </span>
                          <ArrowUpRightIcon
                            aria-hidden="true"
                            className="size-3 shrink-0 opacity-50 transition-opacity group-hover:opacity-100"
                          />
                        </span>
                      </div>
                      <span className="mt-1 line-clamp-1 font-sans text-2xs leading-snug text-muted-foreground">
                        {action.description}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        )}

        {errorMessage ? (
          <p
            role="status"
            data-morning-brief-error="true"
            className="font-mono text-3xs text-error-foreground"
          >
            {errorMessage}
          </p>
        ) : null}
      </div>
    </section>
  );
});

function ConnectedMorningDeskBriefCard({
  environmentId,
  rpcClient,
  onSelectAction,
  onOpenOvernightThread,
  onReviewOvernightDiff,
  onResumeOvernightRun,
  onOpenOvernightArtifact,
  disabled = false,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly rpcClient?: MorningBriefRpcClient;
  readonly onSelectAction: (action: MorningBriefAction) => void;
  readonly onOpenOvernightThread?: ((run: MorningBriefOvernightRunItem) => void) | undefined;
  readonly onReviewOvernightDiff?: ((run: MorningBriefOvernightRunItem) => void) | undefined;
  readonly onResumeOvernightRun?:
    | ((run: MorningBriefOvernightRunItem) => void | Promise<void>)
    | undefined;
  readonly onOpenOvernightArtifact?:
    | ((run: MorningBriefOvernightRunItem, artifactPath: string) => void)
    | undefined;
  readonly disabled?: boolean;
  readonly className?: string;
}) {
  const rpcGetLatest = useAtomCommand(morningBriefGetLatestCommand, {
    label: "read morning desk brief",
    reportFailure: false,
  });
  const rpcGenerateNow = useAtomCommand(morningBriefGenerateNowCommand, {
    label: "generate morning desk brief",
    reportFailure: false,
  });
  const rpcUpdatePolicy = useAtomCommand(morningBriefUpdatePolicyCommand, {
    label: "update morning desk brief policy",
    reportFailure: false,
  });
  const rpcDismiss = useAtomCommand(morningBriefDismissCommand, {
    label: "dismiss morning desk brief",
    reportFailure: false,
  });
  const rpcResumeOvernight = useAtomCommand(resumeOvernightSessionCommand, {
    label: "resume overnight run",
    reportFailure: false,
  });

  const liveRpc = useMemo<MorningBriefRpcClient>(
    () =>
      rpcClient ?? {
        getLatest: async () => {
          const res = await rpcGetLatest({ environmentId, input: {} }).catch(() => null);
          return res && res._tag === "Success" ? res.value : null;
        },
        generateNow: async (input = {}) => {
          const res = await rpcGenerateNow({ environmentId, input }).catch(() => null);
          return res && res._tag === "Success" ? res.value : null;
        },
        updatePolicy: async (patch) => {
          const res = await rpcUpdatePolicy({ environmentId, input: patch }).catch(() => null);
          return res && res._tag === "Success" ? res.value : null;
        },
        dismiss: async (input) => {
          const res = await rpcDismiss({ environmentId, input }).catch(() => null);
          return res && res._tag === "Success" ? res.value : null;
        },
      },
    [environmentId, rpcClient, rpcDismiss, rpcGenerateNow, rpcGetLatest, rpcUpdatePolicy],
  );

  const environment = useEnvironment(environmentId);
  const isEnvironmentConnected =
    Boolean(rpcClient) || environment?.connection.phase === "connected";

  const [state, setState] = useState<MorningBriefStateResponse>(INITIAL_MORNING_BRIEF_STATE);
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!isEnvironmentConnected) return;
    let cancelled = false;
    void liveRpc.getLatest().then((remote) => {
      if (cancelled || remote === null) return;
      setState(remote);
    });
    return () => {
      cancelled = true;
    };
  }, [isEnvironmentConnected, liveRpc]);

  const handleGenerate = useCallback(
    async (force = true) => {
      setBusy(true);
      setGenerating(true);
      setErrorMessage(null);
      try {
        const remote = await liveRpc.generateNow({ force });
        if (remote !== null) {
          setState(remote);
        } else {
          setErrorMessage("Unable to generate Morning Desk Brief.");
          toastManager.add({
            type: "warning",
            title: "Unable to generate Morning Desk Brief",
          });
        }
      } finally {
        setBusy(false);
        setGenerating(false);
      }
    },
    [liveRpc],
  );

  const handleUpdatePolicy = useCallback(
    async (patch: MorningBriefSchedulePolicyPatch) => {
      let previousPolicy = state.policy;
      setState((prev) => {
        previousPolicy = prev.policy;
        return {
          ...prev,
          policy: mergeMorningBriefPolicyPatch(prev.policy, patch),
        };
      });
      setBusy(true);
      setErrorMessage(null);
      try {
        const remote = await liveRpc.updatePolicy(patch);
        if (remote !== null) {
          setState(remote);
        } else {
          setState((prev) => ({ ...prev, policy: previousPolicy }));
          setErrorMessage("Unable to update nightly schedule.");
          toastManager.add({
            type: "warning",
            title: "Unable to update nightly schedule",
          });
        }
      } finally {
        setBusy(false);
      }
    },
    [liveRpc, state.policy],
  );

  const handleDismiss = useCallback(
    async (briefId: string) => {
      setBusy(true);
      setErrorMessage(null);
      try {
        const remote = await liveRpc.dismiss({ briefId });
        if (remote !== null) {
          setState(remote);
        } else {
          setErrorMessage("Unable to dismiss Morning Desk Brief.");
          toastManager.add({
            type: "warning",
            title: "Unable to dismiss Morning Desk Brief",
          });
        }
      } finally {
        setBusy(false);
      }
    },
    [liveRpc],
  );

  const controller = useMemo<MorningDeskBriefController>(
    () => ({
      state,
      busy,
      generating,
      errorMessage,
      onGenerate: handleGenerate,
      onUpdatePolicy: handleUpdatePolicy,
      onDismiss: handleDismiss,
    }),
    [busy, errorMessage, generating, handleDismiss, handleGenerate, handleUpdatePolicy, state],
  );

  const handleDefaultResumeOvernight = useCallback(
    async (run: MorningBriefOvernightRunItem) => {
      if (onResumeOvernightRun) {
        await onResumeOvernightRun(run);
        return;
      }
      setBusy(true);
      setErrorMessage(null);
      try {
        const res = await rpcResumeOvernight({
          environmentId,
          input: { sessionId: run.sessionId },
        }).catch(() => null);
        if (res && res._tag === "Success") {
          toastManager.add({
            type: "success",
            title: `Resumed overnight run: ${run.title}`,
          });
          const refreshed = await liveRpc.generateNow({ force: true });
          if (refreshed !== null) setState(refreshed);
        } else {
          setErrorMessage(`Unable to resume overnight run "${run.title}".`);
        }
      } finally {
        setBusy(false);
      }
    },
    [environmentId, liveRpc, onResumeOvernightRun, rpcResumeOvernight],
  );

  return (
    <MorningDeskBriefCardView
      controller={controller}
      onSelectAction={onSelectAction}
      onOpenOvernightThread={onOpenOvernightThread}
      onReviewOvernightDiff={onReviewOvernightDiff}
      onResumeOvernightRun={handleDefaultResumeOvernight}
      onOpenOvernightArtifact={onOpenOvernightArtifact}
      disabled={disabled}
      {...(className ? { className } : {})}
    />
  );
}

export const MorningDeskBriefCard = memo(function MorningDeskBriefCard({
  environmentId,
  controller,
  rpcClient,
  onSelectAction,
  onOpenOvernightThread,
  onReviewOvernightDiff,
  onResumeOvernightRun,
  onOpenOvernightArtifact,
  visible = true,
  disabled = false,
  className,
}: MorningDeskBriefCardProps) {
  if (!visible) return null;
  if (controller !== undefined) {
    return (
      <MorningDeskBriefCardView
        controller={controller}
        onSelectAction={onSelectAction}
        onOpenOvernightThread={onOpenOvernightThread}
        onReviewOvernightDiff={onReviewOvernightDiff}
        onResumeOvernightRun={onResumeOvernightRun}
        onOpenOvernightArtifact={onOpenOvernightArtifact}
        disabled={disabled}
        {...(className ? { className } : {})}
      />
    );
  }
  if (!environmentId) return null;
  return (
    <ConnectedMorningDeskBriefCard
      environmentId={environmentId}
      onSelectAction={onSelectAction}
      onOpenOvernightThread={onOpenOvernightThread}
      onReviewOvernightDiff={onReviewOvernightDiff}
      onResumeOvernightRun={onResumeOvernightRun}
      onOpenOvernightArtifact={onOpenOvernightArtifact}
      disabled={disabled}
      {...(rpcClient ? { rpcClient } : {})}
      {...(className ? { className } : {})}
    />
  );
});
