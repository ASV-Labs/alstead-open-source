import {
  BookOpenIcon,
  ChevronRightIcon,
  LightbulbIcon,
  SearchIcon,
  WifiOffIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useCallback, useMemo, useState } from "react";

import {
  OFFLINE_GUIDES,
  OFFLINE_GUIDE_CATEGORIES,
  OFFLINE_GUIDE_CATEGORY_LABELS,
  searchOfflineGuides,
  type OfflineGuideCategory,
  type OfflineGuideEntry,
} from "@t3tools/shared/offlineGuides";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";

type CategoryFilter = OfflineGuideCategory | "all";

/**
 * Renders inline `` `code` `` spans in offline guide copy as styled `<code>`
 * elements so technical identifiers never display literal backticks.
 */
export function renderOfflineGuideText(text: string): ReactNode {
  if (!text.includes("`")) return text;
  const segments = text.split(/(`[^`]+`)/g);
  return segments.map((segment, index) => {
    if (segment.startsWith("`") && segment.endsWith("`") && segment.length > 2) {
      return (
        <code
          key={`code-${String(index)}`}
          className="rounded bg-muted px-1 py-px font-mono text-[11px] text-foreground"
        >
          {segment.slice(1, -1)}
        </code>
      );
    }
    return segment;
  });
}

function OfflineGuideCard({
  guide,
  open,
  onOpenChange,
}: {
  readonly guide: OfflineGuideEntry;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <article className="rounded-lg border border-border/60 bg-background/50 transition-colors hover:border-border">
        <CollapsibleTrigger className="group flex w-full items-start gap-2.5 px-3 py-2.5 text-left">
          <ChevronRightIcon
            aria-hidden
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90"
          />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-sm font-medium text-foreground">{guide.title}</h4>
              <Badge variant="outline" size="sm">
                {OFFLINE_GUIDE_CATEGORY_LABELS[guide.category]}
              </Badge>
            </div>
            <p className="text-xs leading-normal text-muted-foreground">
              {renderOfflineGuideText(guide.summary)}
            </p>
          </div>
        </CollapsibleTrigger>

        <CollapsiblePanel>
          {open ? (
            <div className="space-y-3 border-t border-border/50 px-3 pt-3 pb-3.5 pl-9">
              <ol className="space-y-2">
                {guide.steps.map((step, index) => (
                  <li
                    key={`${guide.id}-step-${String(index)}`}
                    className="flex items-start gap-2.5 text-xs leading-relaxed text-foreground/90"
                  >
                    <span
                      aria-hidden
                      className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-3xs font-medium text-muted-foreground tabular-nums"
                    >
                      {index + 1}
                    </span>
                    <span className="min-w-0 flex-1">{renderOfflineGuideText(step)}</span>
                  </li>
                ))}
              </ol>

              {guide.tips && guide.tips.length > 0 ? (
                <div className="space-y-1.5 rounded-md border border-border/50 bg-muted/30 px-3 py-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground/85">
                    <LightbulbIcon
                      aria-hidden
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                    <span>Tips</span>
                  </div>
                  <ul className="space-y-1">
                    {guide.tips.map((tip, index) => (
                      <li
                        key={`${guide.id}-tip-${String(index)}`}
                        className="text-xs leading-relaxed text-muted-foreground"
                      >
                        • {renderOfflineGuideText(tip)}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
        </CollapsiblePanel>
      </article>
    </Collapsible>
  );
}

export function OfflineGuidesSection() {
  const [query, setQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<CategoryFilter>("all");
  const [openGuideIds, setOpenGuideIds] = useState<ReadonlySet<string>>(() => new Set());

  const filteredGuides = useMemo(
    () => searchOfflineGuides(query, selectedCategory),
    [query, selectedCategory],
  );

  const isFiltered = query.trim().length > 0 || selectedCategory !== "all";
  const resultCountLabel = isFiltered
    ? `${String(filteredGuides.length)} of ${String(OFFLINE_GUIDES.length)} offline guides · works without internet`
    : `${String(OFFLINE_GUIDES.length)} offline guides · works without internet`;

  const handleToggleGuide = useCallback((guideId: string, nextOpen: boolean) => {
    setOpenGuideIds((previous) => {
      const next = new Set(previous);
      if (nextOpen) {
        next.add(guideId);
      } else {
        next.delete(guideId);
      }
      return next;
    });
  }, []);

  const handleResetFilters = useCallback(() => {
    setQuery("");
    setSelectedCategory("all");
  }, []);

  return (
    <div id="offline-guides" className="space-y-3.5 px-3 py-3.5 sm:px-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1.5">
            <BookOpenIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <h3 className="text-sm font-medium text-foreground">Offline Guides &amp; Manuals</h3>
          </div>
          <p className="max-w-xl text-xs leading-normal text-muted-foreground/80">
            Searchable how-to guides, shortcuts, workflows, and troubleshooting built directly into
            Workshop.
          </p>
        </div>
        <Badge variant="secondary" size="sm">
          <WifiOffIcon aria-hidden />
          <span>{resultCountLabel}</span>
        </Badge>
      </div>

      <InputGroup>
        <InputGroupAddon>
          <SearchIcon aria-hidden className="size-3.5" />
        </InputGroupAddon>
        <InputGroupInput
          aria-label="Search offline guides"
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query.length > 0) {
              event.preventDefault();
              setQuery("");
            }
          }}
          placeholder="Search offline guides, shortcuts, local models, security…"
          size="sm"
          type="search"
          value={query}
        />
        {query.length > 0 ? (
          <InputGroupAddon align="inline-end">
            <Button
              aria-label="Clear guide search"
              onClick={() => setQuery("")}
              size="icon-micro"
              variant="ghost-muted"
            >
              <XIcon aria-hidden className="size-3" />
            </Button>
          </InputGroupAddon>
        ) : null}
      </InputGroup>

      <div
        aria-label="Guide categories"
        className="flex flex-wrap items-center gap-1.5"
        role="group"
      >
        <Button
          aria-pressed={selectedCategory === "all"}
          onClick={() => setSelectedCategory("all")}
          size="xs"
          variant={selectedCategory === "all" ? "secondary" : "outline"}
        >
          All ({OFFLINE_GUIDES.length})
        </Button>
        {OFFLINE_GUIDE_CATEGORIES.map((category) => {
          const isSelected = selectedCategory === category.id;
          return (
            <Button
              key={category.id}
              aria-pressed={isSelected}
              onClick={() => setSelectedCategory(category.id)}
              size="xs"
              variant={isSelected ? "secondary" : "outline"}
            >
              {category.label}
            </Button>
          );
        })}
      </div>

      {filteredGuides.length > 0 ? (
        <div className="space-y-2">
          {filteredGuides.map((guide) => (
            <OfflineGuideCard
              key={guide.id}
              guide={guide}
              open={openGuideIds.has(guide.id)}
              onOpenChange={(nextOpen) => handleToggleGuide(guide.id, nextOpen)}
            />
          ))}
        </div>
      ) : (
        <div className="flex flex-col items-start gap-2.5 rounded-lg border border-dashed border-border/60 bg-muted/20 px-3.5 py-4">
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-foreground">No matching offline guides</p>
            <p className="text-xs text-muted-foreground">
              Try a broader keyword (such as VRAM, Tailscale, Patchline, or Escape) or reset your
              category filter.
            </p>
          </div>
          <Button onClick={handleResetFilters} size="xs" variant="outline">
            Reset filters
          </Button>
        </div>
      )}
    </div>
  );
}
