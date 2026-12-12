import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { memo, useCallback, useRef, type KeyboardEvent } from "react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ComposerControlSize } from "./ComposerControl";

export type EffortPreset = "QUICK" | "THINK" | "DEEP";

export const EFFORT_PRESETS: readonly EffortPreset[] = ["QUICK", "THINK", "DEEP"] as const;

export const EFFORT_PRESET_DESCRIPTIONS: Readonly<Record<EffortPreset, string>> = {
  QUICK: "Fastest responses with minimal reasoning overhead",
  THINK: "Balanced reasoning for everyday coding and reviews",
  DEEP: "Maximum reasoning depth for architecture and hard bugs",
};

const REASONING_DESCRIPTOR_IDS: ReadonlySet<string> = new Set([
  "reasoningEffort",
  "reasoning",
  "effort",
  "variant",
  "thinking",
  "thinkingLevel",
]);

const QUICK_CANDIDATES: readonly string[] = [
  "none",
  "off",
  "disabled",
  "minimal",
  "min",
  "fast",
  "quick",
  "low",
  "lite",
  "default",
  "medium",
];

const THINK_CANDIDATES: readonly string[] = [
  "medium",
  "med",
  "balanced",
  "standard",
  "normal",
  "default",
  "auto",
  "thinking",
  "high",
  "low",
];

const DEEP_CANDIDATES: readonly string[] = [
  "ultra",
  "ultrathink",
  "max",
  "extreme",
  "xhigh",
  "extra_high",
  "extra-high",
  "extra high",
  "very_high",
  "very-high",
  "high",
  "deep",
  "thinking",
  "medium",
  "default",
];

const QUICK_TOKENS: ReadonlySet<string> = new Set([
  "none",
  "off",
  "disabled",
  "minimal",
  "min",
  "fast",
  "quick",
  "low",
  "lite",
]);

const THINK_TOKENS: ReadonlySet<string> = new Set([
  "medium",
  "med",
  "balanced",
  "standard",
  "normal",
  "default",
  "auto",
  "thinking",
]);

const DEEP_TOKENS: ReadonlySet<string> = new Set([
  "high",
  "xhigh",
  "extra_high",
  "extra-high",
  "extra high",
  "very_high",
  "very-high",
  "max",
  "extreme",
  "ultra",
  "ultrathink",
  "deep",
]);

function normalizeEffortToken(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Find the select descriptor that controls reasoning / effort for a model,
 * preferring known reasoning descriptor IDs before falling back to nothing.
 */
export function findReasoningEffortDescriptor(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): Extract<ProviderOptionDescriptor, { type: "select" }> | null {
  for (const descriptor of descriptors) {
    if (
      descriptor.type === "select" &&
      REASONING_DESCRIPTOR_IDS.has(descriptor.id) &&
      descriptor.options.length > 0
    ) {
      return descriptor;
    }
  }
  return null;
}

/**
 * Deterministically map a unified Workshop effort preset (`QUICK` | `THINK` | `DEEP`)
 * onto a provider/model's advertised effort option IDs.
 *
 * Returns `null` when the model exposes no configurable effort options (e.g. fixed-effort local models).
 */
export function mapEffortPresetToProviderEffort(
  preset: EffortPreset,
  availableEfforts: ReadonlyArray<string>,
): string | null {
  const cleaned: string[] = [];
  const lookup = new Map<string, string>();
  for (const raw of availableEfforts) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizeEffortToken(trimmed);
    if (!lookup.has(key)) {
      lookup.set(key, trimmed);
      cleaned.push(trimmed);
    }
  }

  if (cleaned.length === 0) {
    return null;
  }
  if (cleaned.length === 1) {
    return cleaned[0] ?? null;
  }

  const candidates =
    preset === "QUICK" ? QUICK_CANDIDATES : preset === "THINK" ? THINK_CANDIDATES : DEEP_CANDIDATES;

  for (const candidate of candidates) {
    const matched = lookup.get(candidate);
    if (matched !== undefined) {
      return matched;
    }
  }

  if (preset === "QUICK") {
    return cleaned[0] ?? null;
  }
  if (preset === "DEEP") {
    return cleaned[cleaned.length - 1] ?? null;
  }
  return cleaned[Math.floor(cleaned.length / 2)] ?? null;
}

/**
 * Infer the unified Workshop effort preset (`QUICK` | `THINK` | `DEEP`)
 * corresponding to a provider's raw effort value.
 *
 * When `availableEfforts` is supplied, exact preset mappings for that model take
 * precedence so intermediate tiers (e.g. `high` on a `low/medium/high/max` model)
 * stay consistent with the model's full scale.
 */
export function inferEffortPresetFromProviderEffort(
  effort: string | null | undefined,
  availableEfforts?: ReadonlyArray<string>,
): EffortPreset | null {
  if (typeof effort !== "string") {
    return null;
  }
  const normalized = normalizeEffortToken(effort);
  if (!normalized) {
    return null;
  }

  if (availableEfforts && availableEfforts.length > 0) {
    const deepMapped = mapEffortPresetToProviderEffort("DEEP", availableEfforts);
    if (deepMapped !== null && normalizeEffortToken(deepMapped) === normalized) {
      return "DEEP";
    }
    const quickMapped = mapEffortPresetToProviderEffort("QUICK", availableEfforts);
    if (quickMapped !== null && normalizeEffortToken(quickMapped) === normalized) {
      return "QUICK";
    }
    const thinkMapped = mapEffortPresetToProviderEffort("THINK", availableEfforts);
    if (thinkMapped !== null && normalizeEffortToken(thinkMapped) === normalized) {
      return "THINK";
    }
  }

  if (QUICK_TOKENS.has(normalized)) {
    return "QUICK";
  }
  if (THINK_TOKENS.has(normalized)) {
    return "THINK";
  }
  if (DEEP_TOKENS.has(normalized)) {
    return "DEEP";
  }
  return null;
}

export interface EffortPresetPillsProps {
  /** Currently active preset, or `null` if unknown / unsupported by the active model. */
  readonly activePreset: EffortPreset | null;
  /** Optional provider effort values used to resolve concrete provider values on click. */
  readonly availableEfforts?: ReadonlyArray<string>;
  /** Invoked when a preset pill is activated with the preset and mapped provider effort (or `null`). */
  readonly onSelectPreset: (preset: EffortPreset, mappedEffort: string | null) => void;
  readonly size?: ComposerControlSize;
  readonly disabled?: boolean;
  readonly className?: string;
}

export const EffortPresetPills = memo(function EffortPresetPills({
  activePreset,
  availableEfforts,
  onSelectPreset,
  size = "sm",
  disabled = false,
  className,
}: EffortPresetPillsProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hasEffortCatalog = availableEfforts !== undefined;

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") {
      return;
    }
    event.preventDefault();
    const direction = event.key === "ArrowRight" ? 1 : -1;
    const count = EFFORT_PRESETS.length;
    for (let step = 1; step <= count; step += 1) {
      const nextIndex = (index + direction * step + count) % count;
      const nextButton = buttonRefs.current[nextIndex];
      if (nextButton && !nextButton.disabled) {
        nextButton.focus();
        break;
      }
    }
  }, []);

  return (
    <div
      role="group"
      aria-label="Reasoning effort preset"
      data-effort-preset-pills="true"
      className={cn(
        "inline-flex shrink-0 items-center rounded-(--control-radius) border border-border/80 bg-muted/75 p-0.5",
        size === "xs" ? "h-6 gap-0.5" : "h-7 gap-0.5",
        className,
      )}
    >
      {EFFORT_PRESETS.map((preset, index) => {
        const mappedEffort = hasEffortCatalog
          ? mapEffortPresetToProviderEffort(preset, availableEfforts)
          : null;
        const isPresetDisabled = disabled || (hasEffortCatalog && mappedEffort === null);
        const isActive = activePreset === preset;
        const tooltipLabel = mappedEffort
          ? `${EFFORT_PRESET_DESCRIPTIONS[preset]} (${mappedEffort})`
          : EFFORT_PRESET_DESCRIPTIONS[preset];

        return (
          <Tooltip key={preset}>
            <TooltipTrigger
              render={
                <button
                  ref={(node) => {
                    buttonRefs.current[index] = node;
                  }}
                  type="button"
                  data-effort-preset={preset}
                  data-mapped-effort={mappedEffort ?? undefined}
                  aria-pressed={isActive}
                  disabled={isPresetDisabled}
                  onKeyDown={(event) => handleKeyDown(event, index)}
                  onClick={() => {
                    if (isPresetDisabled) return;
                    onSelectPreset(preset, mappedEffort);
                  }}
                  className={cn(
                    "relative inline-flex cursor-pointer items-center justify-center rounded-sm font-mono font-medium uppercase tracking-wide transition-colors duration-150",
                    "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                    "disabled:pointer-events-none disabled:opacity-45",
                    "pointer-coarse:after:absolute pointer-coarse:after:inset-0 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11",
                    size === "xs" ? "h-5 px-1.5 text-3xs" : "h-6 px-2 text-3xs sm:text-2xs",
                    isActive
                      ? "bg-foreground text-background shadow-2xs"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  {preset}
                </button>
              }
            />
            <TooltipPopup>{tooltipLabel}</TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
});
