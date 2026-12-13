import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  type CoworkAccessTier,
  type CoworkEscalation,
  type CoworkGuestSession,
  type CoworkProjectPolicy,
  type CoworkResolveEscalationInput,
  type CoworkUpsertPolicyInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { normalizeHandle } from "@t3tools/shared/agentAttribution";
import {
  AlertTriangleIcon,
  BotIcon,
  HelpCircleIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  UsersIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  coworkFreezeGuestSessionCommand,
  coworkListEscalationsCommand,
  coworkListGuestSessionsCommand,
  coworkListPoliciesCommand,
  coworkResolveEscalationCommand,
  coworkRevokeGuestSessionCommand,
  coworkUpsertPolicyCommand,
} from "~/lib/coworkPrefs";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { WorktreeOwnerBadge } from "../WorktreeOwnerBadge";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SettingsSection } from "./settingsLayout";

export const L4_CONFIRMATION_PHRASE = "NO RULES";

interface TrustTierOption {
  readonly tier: CoworkAccessTier;
  readonly shortLabel: string;
  readonly title: string;
  readonly description: string;
}

const TRUST_LADDER_OPTIONS: ReadonlyArray<TrustTierOption> = [
  {
    tier: "L0",
    shortLabel: "L0 Off",
    title: "L0 Off (Private)",
    description: "Default zero-egress mode. No teammate agents can query or enter this project.",
  },
  {
    tier: "L1",
    shortLabel: "L1 Concierge",
    title: "L1 Concierge",
    description: "Answers teammate questions strictly from your published L1 summary and notes.",
  },
  {
    tier: "L2",
    shortLabel: "L2 Read-Only Repo",
    title: "L2 Read-Only Repo",
    description:
      "Confined read-only repo Q&A inside this single project root with secret scrubbing.",
  },
  {
    tier: "L3",
    shortLabel: "L3 Guest Worktree",
    title: "L3 Guest Worktree",
    description:
      "Supervised isolated cowork/<owner>/<slug> worktree with enforced commit attribution.",
  },
  {
    tier: "L4",
    shortLabel: "L4 Trusted Co-Operator",
    title: "L4 Trusted Co-Operator / No Rules",
    description:
      "Full-access break-glass opt-in with revocable lease. Requires typed confirmation.",
  },
];

interface ProjectChoice {
  readonly cwd: string;
  readonly name: string;
}

interface PolicyDraft {
  readonly accessTier: CoworkAccessTier;
  readonly agentHandle: string;
  readonly publishedSummary: string;
  readonly allowedHandlesText: string;
  readonly preferLocalModel: boolean;
  readonly enforceOutboundScrubber: boolean;
  readonly l4ConfirmText: string;
}

export interface CoworkSettingsRpcClient {
  readonly listPolicies: () => Promise<ReadonlyArray<CoworkProjectPolicy>>;
  readonly upsertPolicy: (input: CoworkUpsertPolicyInput) => Promise<CoworkProjectPolicy>;
  readonly listGuestSessions: () => Promise<ReadonlyArray<CoworkGuestSession>>;
  readonly freezeGuestSession: (sessionId: string) => Promise<CoworkGuestSession>;
  readonly revokeGuestSession: (sessionId: string) => Promise<CoworkGuestSession>;
  readonly listEscalations: () => Promise<ReadonlyArray<CoworkEscalation>>;
  readonly resolveEscalation: (input: CoworkResolveEscalationInput) => Promise<CoworkEscalation>;
}

export interface CoworkSettingsSectionProps {
  /** Optional override for deterministic testing. */
  readonly environmentId?: EnvironmentId | null;
  /** Optional project list override for deterministic testing. */
  readonly projectsOverride?: ReadonlyArray<ProjectChoice>;
  /** Optional RPC client override for deterministic testing. */
  readonly rpcClient?: CoworkSettingsRpcClient;
}

function defaultAgentHandleForProject(projectName: string): string {
  return `@${normalizeHandle(projectName)}`;
}

function buildDraftFromPolicy(
  project: ProjectChoice,
  policy: CoworkProjectPolicy | undefined,
): PolicyDraft {
  if (!policy) {
    return {
      accessTier: "L0",
      agentHandle: defaultAgentHandleForProject(project.name),
      publishedSummary: "",
      allowedHandlesText: "",
      preferLocalModel: true,
      enforceOutboundScrubber: true,
      l4ConfirmText: "",
    };
  }
  return {
    accessTier: policy.accessTier,
    agentHandle: policy.agentHandle,
    publishedSummary: policy.publishedSummary,
    allowedHandlesText: policy.allowedHandles.join(", "),
    preferLocalModel: policy.preferLocalModel,
    enforceOutboundScrubber: policy.enforceOutboundScrubber,
    l4ConfirmText: policy.accessTier === "L4" ? L4_CONFIRMATION_PHRASE : "",
  };
}

function parseAllowedHandles(raw: string): string[] {
  const seen = new Set<string>();
  const handles: string[] = [];
  for (const part of raw.split(/[,\n]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const normalized = `@${normalizeHandle(trimmed)}`;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      handles.push(normalized);
    }
  }
  return handles;
}

function tierBadgeVariant(tier: CoworkAccessTier) {
  if (tier === "L4") return "destructive" as const;
  if (tier === "L3") return "warning" as const;
  if (tier === "L2") return "info" as const;
  if (tier === "L1") return "success" as const;
  return "secondary" as const;
}

export function CoworkSettingsSection({
  environmentId: environmentIdProp,
  projectsOverride,
  rpcClient,
}: CoworkSettingsSectionProps = {}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = environmentIdProp !== undefined ? environmentIdProp : primaryEnvironmentId;
  const allProjects = useProjects();

  const canRead =
    useEnvironmentScope(environmentId, AuthOrchestrationReadScope) || Boolean(rpcClient);
  const canWritePolicy =
    useEnvironmentScope(environmentId, AuthSettingsWriteScope) || Boolean(rpcClient);
  const canOperate =
    useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) || Boolean(rpcClient);
  const canOperateTerminal =
    useEnvironmentScope(environmentId, AuthTerminalOperateScope) || Boolean(rpcClient);

  const listPoliciesCmd = useAtomCommand(coworkListPoliciesCommand, { reportFailure: false });
  const upsertPolicyCmd = useAtomCommand(coworkUpsertPolicyCommand, { reportFailure: false });
  const listSessionsCmd = useAtomCommand(coworkListGuestSessionsCommand, { reportFailure: false });
  const freezeSessionCmd = useAtomCommand(coworkFreezeGuestSessionCommand, {
    reportFailure: false,
  });
  const revokeSessionCmd = useAtomCommand(coworkRevokeGuestSessionCommand, {
    reportFailure: false,
  });
  const listEscalationsCmd = useAtomCommand(coworkListEscalationsCommand, { reportFailure: false });
  const resolveEscalationCmd = useAtomCommand(coworkResolveEscalationCommand, {
    reportFailure: false,
  });

  const liveRpc = useMemo<CoworkSettingsRpcClient | null>(() => {
    if (rpcClient) return rpcClient;
    if (environmentId === null) return null;
    const unwrap = <T,>(
      result:
        | { readonly _tag: "Success"; readonly value: T }
        | { readonly _tag: "Failure"; readonly cause: unknown },
      fallback: string,
    ): T => {
      if (result._tag === "Success") return result.value;
      if (isAtomCommandInterrupted(result as never)) {
        throw new Error("Request interrupted.");
      }
      const err = squashAtomCommandFailure(result as never);
      throw new Error(err instanceof Error && err.message.trim() ? err.message : fallback);
    };
    return {
      listPolicies: async () =>
        unwrap(
          await listPoliciesCmd({ environmentId, input: {} }),
          "Could not load Co-Work policies.",
        ),
      upsertPolicy: async (input) =>
        unwrap(await upsertPolicyCmd({ environmentId, input }), "Could not save Co-Work policy."),
      listGuestSessions: async () =>
        unwrap(
          await listSessionsCmd({ environmentId, input: { includeRevoked: false } }),
          "Could not load guest worktree sessions.",
        ),
      freezeGuestSession: async (sessionId) =>
        unwrap(
          await freezeSessionCmd({ environmentId, input: { sessionId } }),
          "Could not freeze guest worktree.",
        ),
      revokeGuestSession: async (sessionId) =>
        unwrap(
          await revokeSessionCmd({ environmentId, input: { sessionId } }),
          "Could not revoke guest worktree.",
        ),
      listEscalations: async () =>
        unwrap(
          await listEscalationsCmd({ environmentId, input: { status: "open" } }),
          "Could not load open escalations.",
        ),
      resolveEscalation: async (input) =>
        unwrap(
          await resolveEscalationCmd({ environmentId, input }),
          "Could not resolve escalation.",
        ),
    };
  }, [
    environmentId,
    freezeSessionCmd,
    listEscalationsCmd,
    listPoliciesCmd,
    listSessionsCmd,
    resolveEscalationCmd,
    revokeSessionCmd,
    rpcClient,
    upsertPolicyCmd,
  ]);

  const [policies, setPolicies] = useState<ReadonlyArray<CoworkProjectPolicy>>([]);
  const [guestSessions, setGuestSessions] = useState<ReadonlyArray<CoworkGuestSession>>([]);
  const [escalations, setEscalations] = useState<ReadonlyArray<CoworkEscalation>>([]);
  const [loading, setLoading] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [busyEscalationId, setBusyEscalationId] = useState<string | null>(null);
  const [escalationAnswers, setEscalationAnswers] = useState<Record<string, string>>({});
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const projectChoices = useMemo<ReadonlyArray<ProjectChoice>>(() => {
    const byCwd = new Map<string, ProjectChoice>();
    const sourceProjects: ReadonlyArray<ProjectChoice> = projectsOverride
      ? projectsOverride
      : allProjects
          .filter((project) => environmentId === null || project.environmentId === environmentId)
          .map((project) => ({ cwd: project.workspaceRoot, name: project.title }));

    for (const proj of sourceProjects) {
      if (proj.cwd.trim()) {
        byCwd.set(proj.cwd, proj);
      }
    }
    for (const policy of policies) {
      if (!byCwd.has(policy.projectCwd)) {
        byCwd.set(policy.projectCwd, { cwd: policy.projectCwd, name: policy.projectName });
      }
    }
    return Array.from(byCwd.values());
  }, [allProjects, environmentId, policies, projectsOverride]);

  const [selectedProjectCwd, setSelectedProjectCwd] = useState<string | null>(null);
  const effectiveSelectedCwd =
    selectedProjectCwd !== null && projectChoices.some((p) => p.cwd === selectedProjectCwd)
      ? selectedProjectCwd
      : (projectChoices[0]?.cwd ?? null);

  const selectedProject = useMemo(
    () => projectChoices.find((p) => p.cwd === effectiveSelectedCwd) ?? null,
    [effectiveSelectedCwd, projectChoices],
  );
  const savedPolicy = useMemo(
    () =>
      effectiveSelectedCwd
        ? policies.find((policy) => policy.projectCwd === effectiveSelectedCwd)
        : undefined,
    [effectiveSelectedCwd, policies],
  );

  const [draft, setDraft] = useState<PolicyDraft>(() =>
    selectedProject
      ? buildDraftFromPolicy(selectedProject, savedPolicy)
      : {
          accessTier: "L0",
          agentHandle: "",
          publishedSummary: "",
          allowedHandlesText: "",
          preferLocalModel: true,
          enforceOutboundScrubber: true,
          l4ConfirmText: "",
        },
  );

  useEffect(() => {
    if (!selectedProject) return;
    setDraft(buildDraftFromPolicy(selectedProject, savedPolicy));
  }, [selectedProject, savedPolicy]);

  const refreshAll = useCallback(async () => {
    if (!liveRpc || !canRead) return;
    setLoading(true);
    setErrorMessage(null);
    try {
      const [nextPolicies, nextSessions, nextEscalations] = await Promise.all([
        liveRpc.listPolicies(),
        liveRpc.listGuestSessions(),
        liveRpc.listEscalations(),
      ]);
      setPolicies(nextPolicies);
      setGuestSessions(nextSessions);
      setEscalations(nextEscalations);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "Could not load Co-Work & Team Agents state.",
      );
    } finally {
      setLoading(false);
    }
  }, [canRead, liveRpc]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const requiresL4Confirmation = draft.accessTier === "L4";
  const isL4Confirmed = draft.l4ConfirmText.trim() === L4_CONFIRMATION_PHRASE;
  const canSubmitL4 = !requiresL4Confirmation || (isL4Confirmed && canOperateTerminal);
  const canSavePolicy =
    Boolean(liveRpc && selectedProject && canWritePolicy && canSubmitL4) && !savingPolicy;

  const handleSavePolicy = useCallback(async () => {
    if (!liveRpc || !selectedProject || !canSavePolicy) return;
    setSavingPolicy(true);
    setErrorMessage(null);
    try {
      const cleanHandle = draft.agentHandle.trim();
      const input: CoworkUpsertPolicyInput = {
        projectCwd: selectedProject.cwd,
        projectName: selectedProject.name,
        ...(cleanHandle ? { agentHandle: cleanHandle } : {}),
        accessTier: draft.accessTier,
        publishedSummary: draft.publishedSummary,
        allowedHandles: parseAllowedHandles(draft.allowedHandlesText),
        preferLocalModel: draft.preferLocalModel,
        enforceOutboundScrubber: draft.enforceOutboundScrubber,
        ...(draft.accessTier === "L4" ? { confirmFullAccess: true } : {}),
      };
      const updated = await liveRpc.upsertPolicy(input);
      setPolicies((prev) => {
        const exists = prev.some((item) => item.projectCwd === updated.projectCwd);
        return exists
          ? prev.map((item) => (item.projectCwd === updated.projectCwd ? updated : item))
          : [...prev, updated];
      });
      toastManager.add({
        type: "success",
        title: `Saved ${updated.projectName} Co-Work policy (${updated.accessTier})`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not save Co-Work policy.";
      setErrorMessage(message);
      toastManager.add({
        type: "error",
        title: "Could not save Co-Work policy",
        description: message,
      });
    } finally {
      setSavingPolicy(false);
    }
  }, [canSavePolicy, draft, liveRpc, selectedProject]);

  const handleFreezeSession = useCallback(
    async (sessionId: string) => {
      if (!liveRpc || !canOperate) return;
      setBusySessionId(sessionId);
      setErrorMessage(null);
      try {
        const updated = await liveRpc.freezeGuestSession(sessionId);
        setGuestSessions((prev) =>
          prev.map((session) => (session.sessionId === updated.sessionId ? updated : session)),
        );
        toastManager.add({
          type: "info",
          title: `Frozen guest worktree for ${updated.ownerHandle}`,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not freeze guest worktree.";
        setErrorMessage(message);
      } finally {
        setBusySessionId(null);
      }
    },
    [canOperate, liveRpc],
  );

  const handleRevokeSession = useCallback(
    async (sessionId: string) => {
      if (!liveRpc || !canOperate) return;
      setBusySessionId(sessionId);
      setErrorMessage(null);
      try {
        const updated = await liveRpc.revokeGuestSession(sessionId);
        setGuestSessions((prev) =>
          prev.filter((session) => session.sessionId !== updated.sessionId),
        );
        toastManager.add({
          type: "warning",
          title: `Revoked guest worktree for ${updated.ownerHandle}`,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not revoke guest worktree.";
        setErrorMessage(message);
      } finally {
        setBusySessionId(null);
      }
    },
    [canOperate, liveRpc],
  );

  const handleResolveEscalation = useCallback(
    async (
      escalation: CoworkEscalation,
      status: "answered" | "dismissed",
      saveToConciergeMemory: boolean,
    ) => {
      if (!liveRpc || !canOperate) return;
      const resolutionAnswer = (escalationAnswers[escalation.escalationId] ?? "").trim();
      if (status === "answered" && !resolutionAnswer) return;

      setBusyEscalationId(escalation.escalationId);
      setErrorMessage(null);
      try {
        await liveRpc.resolveEscalation({
          escalationId: escalation.escalationId,
          status,
          ...(status === "answered" ? { resolutionAnswer } : {}),
          ...(saveToConciergeMemory ? { saveToConciergeMemory: true } : {}),
        });
        setEscalations((prev) =>
          prev.filter((item) => item.escalationId !== escalation.escalationId),
        );
        setEscalationAnswers((prev) => {
          const next = { ...prev };
          delete next[escalation.escalationId];
          return next;
        });
        if (saveToConciergeMemory) {
          const refreshedPolicies = await liveRpc.listPolicies();
          setPolicies(refreshedPolicies);
        }
        toastManager.add({
          type: "success",
          title:
            status === "dismissed"
              ? "Escalation dismissed"
              : saveToConciergeMemory
                ? "Answered & saved to L1 Concierge memory"
                : "Escalation answered",
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not resolve escalation.";
        setErrorMessage(message);
      } finally {
        setBusyEscalationId(null);
      }
    },
    [canOperate, escalationAnswers, liveRpc],
  );

  const activeGuestSessions = useMemo(
    () => guestSessions.filter((session) => session.status !== "revoked"),
    [guestSessions],
  );
  const openEscalations = useMemo(
    () => escalations.filter((item) => item.status === "open"),
    [escalations],
  );

  const refreshButton = (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost-muted"
      disabled={loading || !liveRpc}
      aria-label="Refresh Co-Work settings"
      onClick={() => {
        void refreshAll();
      }}
    >
      <RefreshCwIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} aria-hidden />
    </Button>
  );

  return (
    <SettingsSection
      id="cowork-team-agents"
      title="Co-Work & Team Agents"
      headerAction={refreshButton}
    >
      {environmentId === null && !rpcClient ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          Connect a computer to configure per-project L0–L4 Co-Work trust tiers, live guest
          worktrees, and concierge escalations.
        </p>
      ) : (
        <div className="divide-y divide-border/60">
          {errorMessage ? (
            <div
              role="alert"
              data-cowork-settings-error="true"
              className="flex items-center gap-2 bg-destructive/8 px-4 py-2.5 text-xs text-destructive-foreground"
            >
              <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden />
              <span>{errorMessage}</span>
            </div>
          ) : null}

          {/* Per-Project L0–L4 Trust Ladder */}
          <div className="space-y-4 px-4 py-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                  <BotIcon className="size-4 text-primary" aria-hidden />
                  <span>Per-project Trust Ladder (L0–L4)</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Every project defaults to{" "}
                  <strong className="font-medium text-foreground">L0 Off</strong> (strictly private,
                  zero egress). Explicitly choose how teammates and their agents may interact with
                  each project.
                </p>
              </div>
              {selectedProject ? (
                <Badge variant={tierBadgeVariant(draft.accessTier)} size="sm">
                  {draft.accessTier}
                </Badge>
              ) : null}
            </div>

            {projectChoices.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border/80 bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
                Open a project in Workshop first to configure its Co-Work trust tier.
              </p>
            ) : (
              <>
                {/* Project selector pills */}
                <div
                  className="flex flex-wrap items-center gap-1.5"
                  role="group"
                  aria-label="Select project"
                >
                  {projectChoices.map((project) => {
                    const projectPolicy = policies.find((p) => p.projectCwd === project.cwd);
                    const isSelected = project.cwd === effectiveSelectedCwd;
                    return (
                      <Button
                        key={project.cwd}
                        type="button"
                        size="xs"
                        variant={isSelected ? "default" : "outline"}
                        data-cowork-project-selector={project.cwd}
                        onClick={() => setSelectedProjectCwd(project.cwd)}
                      >
                        <span>{project.name}</span>
                        <Badge
                          variant={tierBadgeVariant(projectPolicy?.accessTier ?? "L0")}
                          size="sm"
                        >
                          {projectPolicy?.accessTier ?? "L0"}
                        </Badge>
                      </Button>
                    );
                  })}
                </div>

                {/* Five-tier L0-L4 selector */}
                <div
                  className="grid grid-cols-1 gap-2 sm:grid-cols-5"
                  role="radiogroup"
                  aria-label="Trust tier"
                >
                  {TRUST_LADDER_OPTIONS.map((option) => {
                    const isSelected = draft.accessTier === option.tier;
                    return (
                      <button
                        key={option.tier}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        data-cowork-tier-option={option.tier}
                        disabled={!canWritePolicy || savingPolicy}
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            accessTier: option.tier,
                            l4ConfirmText:
                              option.tier === "L4"
                                ? prev.accessTier === "L4"
                                  ? prev.l4ConfirmText
                                  : ""
                                : "",
                          }))
                        }
                        className={
                          isSelected
                            ? option.tier === "L4"
                              ? "flex cursor-pointer flex-col items-start gap-1 rounded-lg border border-destructive bg-destructive/8 p-2.5 text-left transition-colors"
                              : "flex cursor-pointer flex-col items-start gap-1 rounded-lg border border-primary bg-primary/8 p-2.5 text-left transition-colors"
                            : "flex cursor-pointer flex-col items-start gap-1 rounded-lg border border-border/80 bg-background p-2.5 text-left transition-colors hover:bg-muted/40"
                        }
                      >
                        <span className="font-medium text-xs text-foreground">
                          {option.shortLabel}
                        </span>
                        <span className="text-2xs leading-snug text-muted-foreground">
                          {option.description}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* Typed break-glass confirmation for L4 ("NO RULES") */}
                {requiresL4Confirmation ? (
                  <div
                    data-cowork-l4-gate="true"
                    className="space-y-2 rounded-lg border border-destructive/45 bg-destructive/8 px-3.5 py-3"
                  >
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-destructive-foreground">
                      <ShieldAlertIcon className="size-4 shrink-0" aria-hidden />
                      <span>
                        L4 Trusted Co-Operator (&quot;No Rules&quot;) break-glass confirmation
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Grants trusted co-operators broad execution access under a revocable lease.
                      Type <code className="font-mono font-semibold text-foreground">NO RULES</code>{" "}
                      below to enable L4.
                    </p>
                    <Input
                      size="compact"
                      value={draft.l4ConfirmText}
                      onChange={(event) =>
                        setDraft((prev) => ({ ...prev, l4ConfirmText: event.target.value }))
                      }
                      placeholder='Type "NO RULES" to enable L4'
                      aria-label='Type "NO RULES" to enable L4'
                      data-cowork-l4-confirm-input="true"
                      className="max-w-xs"
                    />
                  </div>
                ) : null}

                {/* $0 Local JEV Triage toggle */}
                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-sm font-medium text-foreground">$0 Local JEV Triage</div>
                    <p className="text-xs text-muted-foreground">
                      Routes incoming L1/L2 teammate queries to your local $0 JEV model first before
                      ever considering cloud escalation.
                    </p>
                  </div>
                  <Switch
                    checked={draft.preferLocalModel}
                    disabled={!canWritePolicy || savingPolicy}
                    aria-label="$0 Local JEV Triage"
                    data-cowork-prefer-local="true"
                    onCheckedChange={(checked) =>
                      setDraft((prev) => ({ ...prev, preferLocalModel: checked }))
                    }
                  />
                </div>

                {/* Outbound Secret Scrubber toggle with break-glass warning */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                        <ShieldCheckIcon className="size-3.5 text-primary" aria-hidden />
                        <span>Outbound Secret Scrubber</span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Runs Alstead&apos;s deterministic secret &amp; confidential hygiene scrubber
                        before any Co-Work reply leaves your machine.
                      </p>
                    </div>
                    <Switch
                      checked={draft.enforceOutboundScrubber}
                      disabled={!canWritePolicy || savingPolicy}
                      aria-label="Outbound Secret Scrubber"
                      data-cowork-scrubber-toggle="true"
                      onCheckedChange={(checked) =>
                        setDraft((prev) => ({ ...prev, enforceOutboundScrubber: checked }))
                      }
                    />
                  </div>

                  {!draft.enforceOutboundScrubber ? (
                    <div
                      role="alert"
                      data-cowork-scrubber-warning="true"
                      className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
                    >
                      <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                      <span>
                        Break-glass warning: Disabling the Outbound Secret Scrubber removes
                        automatic redaction of API keys, private paths, and confidential watchlist
                        terms from outbound Co-Work replies.
                      </span>
                    </div>
                  ) : null}
                </div>

                {/* Agent Handle & Allowed Handles */}
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-xs font-medium text-foreground">
                      Project Concierge Handle
                    </span>
                    <Input
                      size="compact"
                      value={draft.agentHandle}
                      disabled={!canWritePolicy || savingPolicy}
                      onChange={(event) =>
                        setDraft((prev) => ({ ...prev, agentHandle: event.target.value }))
                      }
                      placeholder="@project-concierge"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs font-medium text-foreground">
                      Allowed Teammate Handles (comma-separated)
                    </span>
                    <Input
                      size="compact"
                      value={draft.allowedHandlesText}
                      disabled={!canWritePolicy || savingPolicy}
                      onChange={(event) =>
                        setDraft((prev) => ({ ...prev, allowedHandlesText: event.target.value }))
                      }
                      placeholder="@alice, @bob (blank = workspace members)"
                    />
                  </label>
                </div>

                {/* Published L1 Summary */}
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-foreground">
                    Published L1 Summary (Concierge Memory)
                  </span>
                  <p className="text-xs text-muted-foreground">
                    Opt-in architecture notes, API contracts, and FAQ answers exposed to L1
                    Concierge and Cloud Shadow when your laptop is offline.
                  </p>
                  <Textarea
                    rows={3}
                    value={draft.publishedSummary}
                    disabled={!canWritePolicy || savingPolicy}
                    data-cowork-published-summary="true"
                    placeholder="Document architecture notes, ownership boundaries, and common answers for teammates…"
                    onChange={(event) =>
                      setDraft((prev) => ({ ...prev, publishedSummary: event.target.value }))
                    }
                  />
                </label>

                <div className="flex items-center justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={!canSavePolicy}
                    data-cowork-save-policy="true"
                    onClick={() => {
                      void handleSavePolicy();
                    }}
                  >
                    {savingPolicy ? "Saving…" : "Save Policy"}
                  </Button>
                </div>
              </>
            )}
          </div>

          {/* Active Guest Worktrees */}
          <div className="space-y-3 px-4 py-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <UsersIcon className="size-4 text-primary" aria-hidden />
                <span>Active Guest Worktrees</span>
                {activeGuestSessions.length > 0 ? (
                  <Badge variant="warning" size="sm">
                    {activeGuestSessions.length}
                  </Badge>
                ) : null}
              </div>
            </div>

            {activeGuestSessions.length === 0 ? (
              <p data-cowork-guests-empty="true" className="text-xs text-muted-foreground">
                No active foreign guest worktrees in your codebases.
              </p>
            ) : (
              <ul role="list" data-cowork-guests-list="true" className="space-y-2">
                {activeGuestSessions.map((session) => (
                  <li
                    key={session.sessionId}
                    data-cowork-guest-row={session.sessionId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/25 px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="font-medium text-foreground">{session.projectName}</span>
                        <span className="text-muted-foreground/60" aria-hidden>
                          ·
                        </span>
                        <span className="text-muted-foreground">{session.agentDisplayName}</span>
                      </div>
                      <code className="block truncate font-mono text-2xs text-muted-foreground">
                        {session.branchName} ({session.worktreeRelPath})
                      </code>
                    </div>
                    <WorktreeOwnerBadge
                      branchName={session.branchName}
                      guestSession={session}
                      onFreeze={canOperate ? handleFreezeSession : undefined}
                      onRevoke={canOperate ? handleRevokeSession : undefined}
                      busy={busySessionId === session.sessionId}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Open Escalations Inbox */}
          <div className="space-y-3 px-4 py-4">
            <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <HelpCircleIcon className="size-4 text-primary" aria-hidden />
              <span>Open Escalations</span>
              {openEscalations.length > 0 ? (
                <Badge variant="warning" size="sm">
                  {openEscalations.length}
                </Badge>
              ) : null}
            </div>

            {openEscalations.length === 0 ? (
              <p data-cowork-escalations-empty="true" className="text-xs text-muted-foreground">
                No open escalations waiting for your answer.
              </p>
            ) : (
              <ul role="list" data-cowork-escalations-list="true" className="space-y-2.5">
                {openEscalations.map((escalation) => {
                  const answerValue = escalationAnswers[escalation.escalationId] ?? "";
                  const isBusy = busyEscalationId === escalation.escalationId;
                  return (
                    <li
                      key={escalation.escalationId}
                      data-cowork-escalation-row={escalation.escalationId}
                      className="space-y-2 rounded-lg border border-border/80 bg-muted/25 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">
                            {escalation.callerHandle}
                          </span>
                          <span className="text-muted-foreground/60" aria-hidden>
                            →
                          </span>
                          <span className="text-muted-foreground">
                            {escalation.projectName} ({escalation.agentHandle})
                          </span>
                        </div>
                        <Badge variant="warning" size="sm">
                          Needs human answer
                        </Badge>
                      </div>
                      <p className="text-xs font-medium text-foreground">{escalation.question}</p>
                      {escalation.draftAnswer ? (
                        <p className="rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-2xs text-muted-foreground">
                          Concierge draft: {escalation.draftAnswer}
                        </p>
                      ) : null}
                      <Textarea
                        rows={2}
                        value={answerValue}
                        disabled={!canOperate || isBusy}
                        data-cowork-escalation-input={escalation.escalationId}
                        placeholder="Write your authoritative answer…"
                        onChange={(event) =>
                          setEscalationAnswers((prev) => ({
                            ...prev,
                            [escalation.escalationId]: event.target.value,
                          }))
                        }
                      />
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={!canOperate || isBusy}
                          data-cowork-escalation-dismiss={escalation.escalationId}
                          onClick={() => {
                            void handleResolveEscalation(escalation, "dismissed", false);
                          }}
                        >
                          Dismiss
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={!canOperate || isBusy || !answerValue.trim()}
                          data-cowork-escalation-answer={escalation.escalationId}
                          onClick={() => {
                            void handleResolveEscalation(escalation, "answered", false);
                          }}
                        >
                          Answer Once
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          disabled={!canOperate || isBusy || !answerValue.trim()}
                          data-cowork-escalation-save-memory={escalation.escalationId}
                          onClick={() => {
                            void handleResolveEscalation(escalation, "answered", true);
                          }}
                        >
                          Answer &amp; Save to Concierge Memory
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </SettingsSection>
  );
}
