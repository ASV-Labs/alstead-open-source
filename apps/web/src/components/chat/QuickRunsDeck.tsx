import {
  ArrowRightIcon,
  BugIcon,
  LayersIcon,
  LockIcon,
  ShieldAlertIcon,
  XIcon,
} from "lucide-react";
import { memo, useId, useState, type ComponentType, type SVGProps } from "react";

import { cn } from "~/lib/utils";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import type { EffortPreset } from "./EffortPresetPills";

export type QuickRunLane = "quick" | "code" | "deep";

export type QuickRunRecipeId = "review-pr" | "triage-bug" | "design-feature" | "private-local";

export interface QuickRunRecipe {
  readonly id: QuickRunRecipeId;
  readonly title: string;
  readonly description: string;
  readonly prompt: string;
  readonly suggestedLane: QuickRunLane;
  readonly suggestedEffort: EffortPreset;
  readonly localOnly?: boolean;
}

export interface LocalQuickRunProviderCandidate<TInstanceId extends string = string> {
  readonly enabled: boolean;
  readonly isAvailable: boolean;
  readonly instanceId: TInstanceId;
  readonly snapshot: {
    readonly inferenceServerId?: string | undefined;
  };
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly isDefault?: boolean | undefined;
  }>;
}

export interface LocalQuickRunTarget<TInstanceId extends string = string> {
  readonly instanceId: TInstanceId;
  readonly model: string;
}

/**
 * Resolves an enabled, available on-device inference provider + model for
 * `localOnly` Quick Runs. Returns `null` when only cloud providers are
 * available so a local-only Quick Run can never silently route to the cloud.
 */
export function resolveLocalQuickRunTarget<TInstanceId extends string>(
  entries: ReadonlyArray<LocalQuickRunProviderCandidate<TInstanceId>>,
): LocalQuickRunTarget<TInstanceId> | null {
  const localEntry = entries.find(
    (entry) =>
      entry.enabled &&
      entry.isAvailable &&
      entry.snapshot.inferenceServerId !== undefined &&
      entry.models.length > 0,
  );
  if (!localEntry) {
    return null;
  }
  const localModel =
    localEntry.models.find((candidate) => candidate.isDefault)?.slug ??
    localEntry.models[0]?.slug ??
    null;
  if (!localModel) {
    return null;
  }
  return {
    instanceId: localEntry.instanceId,
    model: localModel,
  };
}

export const QUICK_RUN_RECIPES: readonly QuickRunRecipe[] = [
  {
    id: "review-pr",
    title: "Review open PRs / diff",
    description: "Inspect changes, catch regressions, and verify edge cases.",
    prompt:
      "Review the current git diff or open PR in this repository. Summarize key changes, call out correctness, security, or performance risks, and propose concrete fixes.",
    suggestedLane: "code",
    suggestedEffort: "THINK",
  },
  {
    id: "triage-bug",
    title: "Triage & fix a bug",
    description: "Isolate root cause, patch cleanly, and lock in a regression test.",
    prompt:
      "Help me triage and fix a bug in this codebase. Inspect the failure, isolate the root cause, implement a minimal fix, and add a focused regression test.",
    suggestedLane: "code",
    suggestedEffort: "THINK",
  },
  {
    id: "design-feature",
    title: "Design & build a feature",
    description: "Plan architecture tradeoffs, then implement end-to-end with tests.",
    prompt:
      "Let's design and build a new feature. First inspect the relevant architecture and conventions in this repo, propose a concise plan with tradeoffs, and then implement it with tests.",
    suggestedLane: "deep",
    suggestedEffort: "DEEP",
  },
  {
    id: "private-local",
    title: "Private local chat",
    description: "100% on-device local model — zero cloud model inference.",
    prompt: "Using an on-device local model, help me work through ",
    suggestedLane: "quick",
    suggestedEffort: "QUICK",
    localOnly: true,
  },
] as const;

const RECIPE_ICONS: Readonly<Record<QuickRunRecipeId, ComponentType<SVGProps<SVGSVGElement>>>> = {
  "review-pr": PullRequestGlyph.pullRequest,
  "triage-bug": BugIcon,
  "design-feature": LayersIcon,
  "private-local": LockIcon,
};

export interface QuickRunsDeckProps {
  /** Controls deck visibility; returns `null` when `false`. Defaults to `true`. */
  readonly visible?: boolean;
  /** Invoked when a user clicks or activates a Quick Run card. */
  readonly onSelectQuickRun: (recipe: QuickRunRecipe) => void;
  /**
   * Whether at least one enabled, available local inference server has a ready
   * model. When `false`, clicking a `localOnly` recipe blocks prefill so it can
   * never silently send to a cloud model and surfaces setup guidance instead.
   */
  readonly hasLocalModel?: boolean;
  /** Opens Settings -> Local models when the user activates the setup CTA. */
  readonly onOpenLocalModelSettings?: () => void;
  /** Optional recipe override; defaults to the canonical 4 engineering Quick Runs. */
  readonly recipes?: ReadonlyArray<QuickRunRecipe>;
  readonly disabled?: boolean;
  readonly className?: string;
}

export const QuickRunsDeck = memo(function QuickRunsDeck({
  visible = true,
  onSelectQuickRun,
  hasLocalModel = true,
  onOpenLocalModelSettings,
  recipes = QUICK_RUN_RECIPES,
  disabled = false,
  className,
}: QuickRunsDeckProps) {
  const headingId = useId();
  const [localModelNoticeOpen, setLocalModelNoticeOpen] = useState(false);

  if (!visible || recipes.length === 0) {
    return null;
  }

  const showLocalModelNotice = localModelNoticeOpen && !hasLocalModel;

  return (
    <div
      data-quick-runs-deck="true"
      className={cn("mx-auto w-full max-w-(--chat-content-max-width)", className)}
    >
      <div className="mb-2 flex items-center justify-between px-1">
        <p
          id={headingId}
          className="font-mono font-medium text-3xs text-muted-foreground uppercase tracking-wider"
        >
          Quick runs
        </p>
        <span className="font-mono text-3xs text-muted-foreground/80">
          Click or press Enter to prefill
        </span>
      </div>
      <ul role="list" aria-labelledby={headingId} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {recipes.map((recipe) => {
          const Icon = RECIPE_ICONS[recipe.id] ?? LayersIcon;
          const requiresLocalSetup = Boolean(recipe.localOnly && !hasLocalModel);
          const badgeLabel = recipe.localOnly
            ? requiresLocalSetup
              ? "local · setup"
              : `local · ${recipe.suggestedEffort}`
            : `${recipe.suggestedLane} · ${recipe.suggestedEffort}`;

          return (
            <li key={recipe.id} className="min-w-0">
              <button
                type="button"
                disabled={disabled}
                data-quick-run-card={recipe.id}
                data-quick-run-lane={recipe.suggestedLane}
                data-quick-run-effort={recipe.suggestedEffort}
                data-quick-run-local-blocked={requiresLocalSetup ? "true" : undefined}
                onClick={() => {
                  if (disabled) return;
                  if (requiresLocalSetup) {
                    setLocalModelNoticeOpen(true);
                    return;
                  }
                  setLocalModelNoticeOpen(false);
                  onSelectQuickRun(recipe);
                }}
                className={cn(
                  "group flex min-h-15 w-full cursor-pointer flex-col justify-between rounded-xl border border-border/80 bg-card/85 px-3 py-2.5 text-left text-card-foreground backdrop-blur-xs transition-colors duration-150",
                  "hover:border-border hover:bg-card",
                  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                  "disabled:pointer-events-none disabled:opacity-50",
                )}
              >
                <div className="flex w-full min-w-0 items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Icon
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
                    />
                    <span className="truncate font-sans font-medium text-xs leading-tight tracking-tight">
                      {recipe.title}
                    </span>
                  </span>
                  <span
                    className={cn(
                      "shrink-0 rounded border px-1.5 py-0.5 font-mono text-3xs leading-none uppercase tracking-wide",
                      requiresLocalSetup
                        ? "border-warning/40 bg-warning-surface text-warning-foreground"
                        : recipe.localOnly
                          ? "border-success/35 bg-success/12 text-success-foreground"
                          : "border-border text-muted-foreground",
                    )}
                  >
                    {badgeLabel}
                  </span>
                </div>
                <span className="mt-1 line-clamp-1 font-sans text-muted-foreground text-xs leading-snug">
                  {requiresLocalSetup
                    ? "Requires a local Ollama server in Settings → Local models."
                    : recipe.description}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {showLocalModelNotice ? (
        <div
          role="alert"
          data-quick-run-local-required="true"
          className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning-surface px-3 py-2 text-xs text-warning-foreground backdrop-blur-xs"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <ShieldAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <p className="leading-snug">
              Link a local Ollama server in Settings → Local models to start a private on-device
              chat — nothing was sent to the cloud.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {onOpenLocalModelSettings ? (
              <button
                type="button"
                data-quick-run-open-local-settings="true"
                onClick={onOpenLocalModelSettings}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-warning/45 bg-card/85 px-2.5 py-1 font-sans font-medium text-2xs leading-none text-foreground transition-colors hover:bg-card focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                <span>Open Settings → Local models</span>
                <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0" />
              </button>
            ) : null}
            <button
              type="button"
              aria-label="Dismiss local model setup notice"
              data-quick-run-dismiss-local-notice="true"
              onClick={() => setLocalModelNoticeOpen(false)}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-warning-foreground/80 transition-colors hover:bg-warning/15 hover:text-warning-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            >
              <XIcon aria-hidden="true" className="size-3.5" />
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
});
