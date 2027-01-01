import {
  InferenceServerId,
  PERSISTENT_WS_METHODS,
  PositiveInt,
  type EnvironmentId,
  type InferenceServerSnapshot,
  type OvernightLaunchInput,
  type OvernightRunPreset,
  type PersistentSafeRuntimeMode,
  type PersistentSessionRecord,
  type ProjectId,
  type ThreadId,
} from "@alstead/contracts";
import { createEnvironmentRpcCommand } from "@alstead/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import {
  BookOpenTextIcon,
  BugIcon,
  ClockIcon,
  GitBranchIcon,
  LayersIcon,
  Loader2Icon,
  MoonStarIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "lucide-react";
import { useCallback, useMemo, useState, type ComponentType, type SVGProps } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

const launchOvernightCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "persistent:launch-overnight",
  tag: PERSISTENT_WS_METHODS.persistentLaunchOvernight,
});

const NO_INFERENCE_SERVERS: ReadonlyArray<InferenceServerSnapshot> = [];

export interface OvernightPresetOption {
  readonly id: OvernightRunPreset;
  readonly label: string;
  readonly description: string;
  readonly defaultVerificationCommand: string;
  readonly defaultGoalPlaceholder: string;
  readonly isDevelopment: boolean;
  readonly icon: ComponentType<SVGProps<SVGSVGElement>>;
}

export const OVERNIGHT_PRESET_OPTIONS: ReadonlyArray<OvernightPresetOption> = [
  {
    id: "code_cleanup",
    label: "Code Cleanup",
    description: "Trim dead code, fix lint warnings, and improve clarity in an isolated worktree.",
    defaultVerificationCommand: "pnpm test",
    defaultGoalPlaceholder:
      "Clean up unused exports and simplify error handling across src/ without changing behavior.",
    isDevelopment: true,
    icon: SparklesIcon,
  },
  {
    id: "bug_hunt",
    label: "Bug Hunt",
    description: "Isolate root causes, write minimal fixes, and verify against protected tests.",
    defaultVerificationCommand: "pnpm test",
    defaultGoalPlaceholder:
      "Investigate intermittent failures or edge-case regressions and patch with targeted tests.",
    isDevelopment: true,
    icon: BugIcon,
  },
  {
    id: "feature_build",
    label: "Feature Build",
    description: "Implement a scoped feature overnight on a dedicated branch with verification.",
    defaultVerificationCommand: "pnpm test",
    defaultGoalPlaceholder:
      "Build the scoped feature on an isolated branch and verify typecheck + test suites.",
    isDevelopment: true,
    icon: LayersIcon,
  },
  {
    id: "research_report",
    label: "Research Report",
    description: "Local-first deep research with citations producing REPORT.md.",
    defaultVerificationCommand: "",
    defaultGoalPlaceholder:
      "Research tradeoffs, cite verified primary sources, and produce a structured REPORT.md.",
    isDevelopment: false,
    icon: BookOpenTextIcon,
  },
];

function formatLaunchError(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  const match = /PersistentModeError:\s*([^\])]+)/.exec(raw);
  if (match?.[1]) return match[1].trim();
  return raw;
}

export interface OvernightWorkDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly threadId?: ThreadId | null | undefined;
  readonly gitCwd?: string | null | undefined;
  readonly inferenceServers?: ReadonlyArray<InferenceServerSnapshot> | undefined;
  readonly initialGoal?: string | undefined;
  readonly initialPreset?: OvernightRunPreset | undefined;
  readonly launchOvernight?:
    | ((input: OvernightLaunchInput) => Promise<PersistentSessionRecord>)
    | undefined;
  readonly onLaunched?: ((record: PersistentSessionRecord) => void) | undefined;
}

export function OvernightWorkDialog({
  open,
  onOpenChange,
  environmentId,
  projectId,
  threadId,
  gitCwd,
  inferenceServers,
  initialGoal = "",
  initialPreset,
  launchOvernight,
  onLaunched,
}: OvernightWorkDialogProps) {
  const defaultPreset: OvernightRunPreset =
    initialPreset ?? (gitCwd ? "code_cleanup" : "research_report");

  const [preset, setPreset] = useState<OvernightRunPreset>(defaultPreset);
  const [goal, setGoal] = useState(initialGoal);
  const [worktreeBranch, setWorktreeBranch] = useState("");
  const [verificationCommand, setVerificationCommand] = useState(
    OVERNIGHT_PRESET_OPTIONS.find((p) => p.id === defaultPreset)?.defaultVerificationCommand ?? "",
  );
  const [maxHours, setMaxHours] = useState(8);
  const [tokenBudgetText, setTokenBudgetText] = useState("");
  const [runtimeMode, setRuntimeMode] = useState<PersistentSafeRuntimeMode>("approval-required");
  const [scheduleCron, setScheduleCron] = useState("");
  const [serverId, setServerId] = useState("");
  const [model, setModel] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const liveServers =
    useAtomValue(serverEnvironment.inferenceServersValueAtom(environmentId)) ??
    NO_INFERENCE_SERVERS;
  const localReadyServers = useMemo(
    () =>
      (inferenceServers ?? liveServers).filter(
        (s) => s.enabled && s.status === "ready" && s.onThisComputer !== false,
      ),
    [inferenceServers, liveServers],
  );

  const selectedPreset = useMemo(
    () => OVERNIGHT_PRESET_OPTIONS.find((p) => p.id === preset) ?? OVERNIGHT_PRESET_OPTIONS[0]!,
    [preset],
  );

  const selectedServerObj = useMemo(
    () => (serverId ? (localReadyServers.find((s) => s.id === serverId) ?? null) : null),
    [localReadyServers, serverId],
  );

  const runLaunch = useAtomCommand(launchOvernightCommand, {
    label: "launch overnight work",
    reportFailure: false,
  });

  const handleSelectPreset = useCallback(
    (nextPreset: OvernightRunPreset) => {
      const prevDef = OVERNIGHT_PRESET_OPTIONS.find((p) => p.id === preset);
      const nextDef = OVERNIGHT_PRESET_OPTIONS.find((p) => p.id === nextPreset);
      setPreset(nextPreset);
      setErrorText(null);
      if (nextDef) {
        if (
          !verificationCommand.trim() ||
          verificationCommand === prevDef?.defaultVerificationCommand
        ) {
          setVerificationCommand(nextDef.defaultVerificationCommand);
        }
      }
    },
    [preset, verificationCommand],
  );

  const handleSubmit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      const trimmedGoal = goal.trim();
      if (!trimmedGoal) {
        setErrorText("Describe the goal for this overnight run before launching.");
        return;
      }

      const clampedHours = Math.max(
        0.08,
        Math.min(
          12,
          Number.isFinite(maxHours) && maxHours > 0 ? Math.round(maxHours * 100) / 100 : 8,
        ),
      );
      let parsedTokenBudget: typeof PositiveInt.Type | undefined;
      if (tokenBudgetText.trim().length > 0) {
        const numeric = Number(tokenBudgetText.trim());
        if (!Number.isInteger(numeric) || numeric <= 0) {
          setErrorText("Token budget must be a positive whole number.");
          return;
        }
        parsedTokenBudget = PositiveInt.make(numeric);
      }

      const payload: OvernightLaunchInput = {
        ...(projectId ? { projectId } : {}),
        ...(threadId ? { threadId } : {}),
        preset,
        goal: trimmedGoal as OvernightLaunchInput["goal"],
        ...(serverId ? { serverId: InferenceServerId.make(serverId) } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(selectedPreset.isDevelopment && worktreeBranch.trim()
          ? { worktreeBranch: worktreeBranch.trim() }
          : {}),
        ...(selectedPreset.isDevelopment && verificationCommand.trim()
          ? { verificationCommand: verificationCommand.trim() }
          : {}),
        maxHours: clampedHours,
        ...(parsedTokenBudget !== undefined ? { tokenBudget: parsedTokenBudget } : {}),
        ...(scheduleCron.trim() ? { scheduleCron: scheduleCron.trim() } : {}),
        runtimeMode,
      };

      setSubmitting(true);
      setErrorText(null);
      try {
        let record: PersistentSessionRecord;
        if (launchOvernight) {
          record = await launchOvernight(payload);
        } else {
          const res = await runLaunch({ environmentId, input: payload });
          if (res._tag !== "Success") {
            setErrorText(formatLaunchError(res.cause));
            return;
          }
          record = res.value;
        }
        onLaunched?.(record);
        onOpenChange(false);
      } catch (cause) {
        setErrorText(formatLaunchError(cause));
      } finally {
        setSubmitting(false);
      }
    },
    [
      environmentId,
      goal,
      launchOvernight,
      maxHours,
      model,
      onLaunched,
      onOpenChange,
      preset,
      projectId,
      runLaunch,
      runtimeMode,
      scheduleCron,
      selectedPreset.isDevelopment,
      serverId,
      threadId,
      tokenBudgetText,
      verificationCommand,
      worktreeBranch,
    ],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup data-overnight-work-dialog="true" className="max-w-xl">
        <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-col">
          <DialogHeader>
            <div className="flex items-center gap-2">
              <MoonStarIcon className="size-4 text-primary" aria-hidden="true" />
              <DialogTitle>Overnight Work</DialogTitle>
              <span className="rounded-full border border-success/35 bg-success/12 px-2 py-0.5 font-mono text-3xs font-medium text-success-foreground">
                $0 Local
              </span>
            </div>
            <DialogDescription>
              Launch an autonomous local run with preset guardrails, isolated Git worktree, and a
              structured Morning Brief digest.
            </DialogDescription>
          </DialogHeader>

          <DialogPanel>
            {errorText ? (
              <div
                role="alert"
                data-overnight-error="true"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {errorText}
              </div>
            ) : null}

            {/* 4 Preset Cards */}
            <div className="space-y-1.5">
              <div className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                Preset
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {OVERNIGHT_PRESET_OPTIONS.map((option) => {
                  const Icon = option.icon;
                  const active = preset === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      data-overnight-preset={option.id}
                      aria-pressed={active}
                      onClick={() => handleSelectPreset(option.id)}
                      className={cn(
                        "flex cursor-pointer flex-col gap-1 rounded-lg border p-2.5 text-left transition-colors",
                        active
                          ? "border-primary/60 bg-primary/8 text-foreground"
                          : "border-border/80 bg-background/60 text-muted-foreground hover:border-border hover:bg-accent/60 hover:text-foreground",
                      )}
                    >
                      <div className="flex items-center gap-1.5 font-sans font-medium text-xs text-foreground">
                        <Icon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                        <span>{option.label}</span>
                      </div>
                      <span className="text-2xs leading-snug text-muted-foreground">
                        {option.description}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Goal */}
            <label className="block space-y-1.5">
              <span className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                Goal
              </span>
              <textarea
                aria-label="Overnight goal"
                data-overnight-goal="true"
                rows={3}
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                placeholder={selectedPreset.defaultGoalPlaceholder}
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
              />
            </label>

            {/* Branch & Verification (development presets) */}
            {selectedPreset.isDevelopment ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="inline-flex items-center gap-1 font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                    <GitBranchIcon className="size-3" aria-hidden="true" />
                    Worktree branch
                  </span>
                  <input
                    type="text"
                    aria-label="Worktree branch"
                    data-overnight-branch="true"
                    value={worktreeBranch}
                    onChange={(e) => setWorktreeBranch(e.target.value)}
                    placeholder={`overnight/${preset.replace(/_/g, "-")}`}
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                    Verification command
                  </span>
                  <input
                    type="text"
                    aria-label="Verification command"
                    data-overnight-verification="true"
                    value={verificationCommand}
                    onChange={(e) => setVerificationCommand(e.target.value)}
                    placeholder="pnpm test"
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground"
                  />
                </label>
              </div>
            ) : null}

            {/* Budgets & Approval Ceiling */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="block space-y-1">
                <span className="inline-flex items-center gap-1 font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                  <ClockIcon className="size-3" aria-hidden="true" />
                  Max hours (0.1–12)
                </span>
                <input
                  type="number"
                  aria-label="Time budget (hours)"
                  data-overnight-max-hours="true"
                  min={0.08}
                  max={12}
                  step="any"
                  value={maxHours}
                  onChange={(e) => setMaxHours(Number(e.target.value))}
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                  Token budget
                </span>
                <input
                  type="number"
                  aria-label="Token budget (optional)"
                  data-overnight-token-budget="true"
                  min={1000}
                  step={1000}
                  value={tokenBudgetText}
                  onChange={(e) => setTokenBudgetText(e.target.value)}
                  placeholder="Unlimited"
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground"
                />
              </label>

              <label className="block space-y-1">
                <span className="inline-flex items-center gap-1 font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                  <ShieldCheckIcon className="size-3" aria-hidden="true" />
                  Approval ceiling
                </span>
                <select
                  aria-label="Approval ceiling"
                  data-overnight-runtime-mode="true"
                  value={runtimeMode}
                  onChange={(e) =>
                    setRuntimeMode(e.target.value === "auto" ? "auto" : "approval-required")
                  }
                  className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                >
                  <option value="approval-required">Approval required (Safe)</option>
                  <option value="auto">Auto (Worktree confined)</option>
                </select>
              </label>
            </div>

            {/* Optional Nightly Cron & Local Server Override */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                  Nightly schedule cron (optional)
                </span>
                <input
                  type="text"
                  aria-label="Nightly cron schedule (optional)"
                  data-overnight-schedule-cron="true"
                  value={scheduleCron}
                  onChange={(e) => setScheduleCron(e.target.value)}
                  placeholder="e.g. 0 2 * * *"
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                  Local inference server
                </span>
                <select
                  aria-label="Local inference server"
                  data-overnight-server="true"
                  value={serverId}
                  onChange={(e) => {
                    setServerId(e.target.value);
                    setModel("");
                  }}
                  className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                >
                  <option value="">Auto-select best ready local server</option>
                  {localReadyServers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.displayName} ({s.models.length} models)
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {selectedServerObj && selectedServerObj.models.length > 0 ? (
              <label className="block space-y-1">
                <span className="font-mono text-3xs uppercase tracking-wide text-muted-foreground">
                  Model override (optional)
                </span>
                <select
                  aria-label="Local model override"
                  data-overnight-model="true"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                >
                  <option value="">Auto-select catalog fit</option>
                  {selectedServerObj.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </DialogPanel>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" data-overnight-submit="true" disabled={submitting}>
              {submitting ? (
                <>
                  <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
                  <span>Launching…</span>
                </>
              ) : (
                <>
                  <MoonStarIcon className="size-3.5" aria-hidden="true" />
                  <span>Start Overnight Run</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
