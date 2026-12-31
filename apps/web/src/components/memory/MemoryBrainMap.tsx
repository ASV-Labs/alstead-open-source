import {
  MEMORY_CATEGORIES,
  type MemoryCategory,
  type MemoryHubCategoryCount,
} from "@alstead/contracts";
import { useMemo } from "react";

import { cn } from "~/lib/utils";

export interface MemoryBrainMapProps {
  readonly categoryCounts: ReadonlyArray<MemoryHubCategoryCount>;
  readonly selectedCategory?: MemoryCategory | null;
  readonly onSelectCategory?: (category: MemoryCategory | null) => void;
  readonly className?: string;
}

interface NodePosition {
  readonly category: MemoryCategory;
  readonly label: string;
  readonly subtitle: string;
  readonly hemisphere: "left" | "right";
  readonly cx: number;
  readonly cy: number;
  readonly color: string;
  readonly glowColor: string;
}

const BRAIN_NODES: ReadonlyArray<NodePosition> = [
  {
    category: "identity",
    label: "Identity",
    subtitle: "Who you are",
    hemisphere: "left",
    cx: 122,
    cy: 92,
    color: "#6366f1",
    glowColor: "rgba(99, 102, 241, 0.35)",
  },
  {
    category: "people",
    label: "People",
    subtitle: "Collaborators",
    hemisphere: "left",
    cx: 128,
    cy: 178,
    color: "#0ea5e9",
    glowColor: "rgba(14, 165, 233, 0.35)",
  },
  {
    category: "work",
    label: "Work",
    subtitle: "Projects & stack",
    hemisphere: "right",
    cx: 278,
    cy: 92,
    color: "#10b981",
    glowColor: "rgba(16, 185, 129, 0.35)",
  },
  {
    category: "preferences",
    label: "Preferences",
    subtitle: "Style & rules",
    hemisphere: "right",
    cx: 272,
    cy: 178,
    color: "#f59e0b",
    glowColor: "rgba(245, 158, 11, 0.35)",
  },
];

export function MemoryBrainMap({
  categoryCounts,
  selectedCategory = null,
  onSelectCategory,
  className,
}: MemoryBrainMapProps) {
  const countMap = useMemo(() => {
    const map = new Map<MemoryCategory, number>();
    for (const cat of MEMORY_CATEGORIES) map.set(cat, 0);
    for (const entry of categoryCounts) {
      map.set(entry.category, entry.count);
    }
    return map;
  }, [categoryCounts]);

  const maxCount = useMemo(() => Math.max(1, ...Array.from(countMap.values())), [countMap]);

  const handleToggle = (category: MemoryCategory) => {
    if (!onSelectCategory) return;
    onSelectCategory(selectedCategory === category ? null : category);
  };

  const leftLit = (countMap.get("identity") ?? 0) + (countMap.get("people") ?? 0) > 0;
  const rightLit = (countMap.get("work") ?? 0) + (countMap.get("preferences") ?? 0) > 0;
  const bridgeLit = leftLit && rightLit;

  return (
    <div
      className={cn("rounded-xl border border-border/80 bg-card/60 p-4 shadow-xs/5", className)}
      data-slot="memory-brain-map"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">Memory Brain Map</h3>
          <p className="text-xs text-muted-foreground">
            Click a region to filter memories across Identity, People, Work, and Preferences.
          </p>
        </div>
        {selectedCategory ? (
          <button
            type="button"
            className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => onSelectCategory?.(null)}
          >
            Clear filter
          </button>
        ) : null}
      </div>

      <div className="grid items-center gap-4 md:grid-cols-[minmax(260px,400px)_1fr]">
        <svg
          viewBox="0 0 400 260"
          className="h-auto w-full select-none"
          role="img"
          aria-label="Interactive dual-hemisphere Memory Brain Map"
        >
          {/* Left hemisphere silhouette */}
          <path
            d="M 192 42 C 138 36, 76 68, 66 122 C 58 166, 84 218, 138 224 C 166 227, 186 210, 192 192 Z"
            fill={leftLit ? "rgba(99, 102, 241, 0.08)" : "rgba(148, 163, 184, 0.05)"}
            stroke="currentColor"
            strokeOpacity={leftLit ? 0.32 : 0.16}
            strokeWidth={1.75}
            className="text-foreground transition-colors"
          />
          {/* Right hemisphere silhouette */}
          <path
            d="M 208 42 C 262 36, 324 68, 334 122 C 342 166, 316 218, 262 224 C 234 227, 214 210, 208 192 Z"
            fill={rightLit ? "rgba(16, 185, 129, 0.08)" : "rgba(148, 163, 184, 0.05)"}
            stroke="currentColor"
            strokeOpacity={rightLit ? 0.32 : 0.16}
            strokeWidth={1.75}
            className="text-foreground transition-colors"
          />

          {/* Synaptic connections */}
          <line
            x1="122"
            y1="92"
            x2="128"
            y2="178"
            stroke="currentColor"
            className="text-info-foreground"
            strokeOpacity={leftLit ? 0.45 : 0.14}
            strokeWidth={1.5}
            strokeDasharray="4 3"
          />
          <line
            x1="278"
            y1="92"
            x2="272"
            y2="178"
            stroke="currentColor"
            className="text-success-foreground"
            strokeOpacity={rightLit ? 0.45 : 0.14}
            strokeWidth={1.5}
            strokeDasharray="4 3"
          />
          <path
            d="M 122 92 Q 200 72 278 92"
            fill="none"
            stroke="currentColor"
            strokeOpacity={bridgeLit ? 0.42 : 0.12}
            strokeWidth={1.5}
            className="text-foreground"
          />
          <path
            d="M 128 178 Q 200 198 272 178"
            fill="none"
            stroke="currentColor"
            strokeOpacity={bridgeLit ? 0.42 : 0.12}
            strokeWidth={1.5}
            className="text-foreground"
          />

          {/* Region nodes */}
          {BRAIN_NODES.map((node) => {
            const count = countMap.get(node.category) ?? 0;
            const lit = count > 0;
            const selected = selectedCategory === node.category;
            const radius = lit ? 22 + Math.round((count / maxCount) * 8) : 20;

            return (
              <g
                key={node.category}
                role="button"
                tabIndex={0}
                aria-label={`${node.label}: ${count} ${count === 1 ? "memory" : "memories"}`}
                aria-pressed={selected}
                data-category={node.category}
                data-lit={lit ? "true" : "false"}
                className="cursor-pointer outline-none"
                onClick={() => handleToggle(node.category)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    handleToggle(node.category);
                  }
                }}
              >
                {lit || selected ? (
                  <circle
                    cx={node.cx}
                    cy={node.cy}
                    r={radius + 9}
                    fill={node.glowColor}
                    opacity={selected ? 0.9 : 0.55}
                  />
                ) : null}
                <circle
                  cx={node.cx}
                  cy={node.cy}
                  r={radius}
                  fill={lit ? node.color : "rgba(148, 163, 184, 0.25)"}
                  fillOpacity={lit ? 0.92 : 0.45}
                  stroke={selected ? "#ffffff" : node.color}
                  strokeWidth={selected ? 3 : 1.5}
                  strokeOpacity={lit || selected ? 1 : 0.45}
                />
                <text
                  x={node.cx}
                  y={node.cy - 2}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill={lit ? "#ffffff" : "currentColor"}
                  className="text-xs font-semibold"
                >
                  {count}
                </text>
                <text
                  x={node.cx}
                  y={node.cy + radius + 14}
                  textAnchor="middle"
                  fill="currentColor"
                  className="text-2xs font-medium"
                >
                  {node.label}
                </text>
              </g>
            );
          })}
        </svg>

        <div className="grid grid-cols-2 gap-2.5">
          {BRAIN_NODES.map((node) => {
            const count = countMap.get(node.category) ?? 0;
            const selected = selectedCategory === node.category;
            return (
              <button
                key={node.category}
                type="button"
                aria-pressed={selected}
                onClick={() => handleToggle(node.category)}
                className={cn(
                  "flex flex-col items-start rounded-lg border p-3 text-left transition-colors",
                  selected
                    ? "border-primary bg-primary/8"
                    : "border-border/70 bg-background/60 hover:bg-muted/50",
                )}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <span
                      className="size-2 rounded-full"
                      style={{
                        backgroundColor: count > 0 ? node.color : "rgba(148, 163, 184, 0.5)",
                      }}
                    />
                    {node.label}
                  </span>
                  <span className="text-xs font-medium text-muted-foreground">{count}</span>
                </div>
                <span className="mt-1 text-2xs text-muted-foreground">{node.subtitle}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
