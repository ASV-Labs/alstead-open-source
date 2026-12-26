import {
  ActivityIcon,
  ArrowLeftIcon,
  ChartNoAxesColumnIcon,
  SquareKanbanIcon,
  SettingsIcon,
  SquarePenIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { memo, useCallback } from "react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";

import { useHaloBridge, useHaloQuickToggle, useHaloState } from "../../hooks/useHalo";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { usePullRequestsSupported } from "../../state/environments";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
  useSidebarPagePresentation,
} from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { HaloIcon, HaloStatusDot } from "../halo/HaloIcon";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { threadLightOf } from "@alstead/client-runtime/state/thread-light";
import { countNeedsYou } from "../../projectLights";
import { useThreadShells } from "../../state/entities";
import { ThreadLightDot } from "../ThreadLight";

/** How many threads are blocked on you, across every project and computer.
    Hidden at zero; a click opens Live agents. The Dock badge carries a count
    while the window is in the background; this one is for when it's in front. */
function SidebarNeedsYouChip() {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const threads = useThreadShells();
  const count = countNeedsYou(threads);
  if (count === 0) return null;
  const label = count === 1 ? "1 thread needs you" : `${count} threads need you`;
  return (
    <div className="relative z-10 flex shrink-0 items-center">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="xs"
              variant="outline"
              aria-label={`${label}. Open Live agents`}
              onClick={() => {
                if (isMobile) setOpenMobile(false);
                void navigate({ to: "/live" });
              }}
            >
              <ThreadLightDot light={threadLightOf("approval")} />
              {count}
            </Button>
          }
        />
        <TooltipPopup side="bottom">{label}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
  onNewThread,
  newThreadDisabled = false,
}: {
  isElectron: boolean;
  /** Shown as a labeled action when the sidebar is the phone's thread list screen. */
  onNewThread?: (() => void) | undefined;
  newThreadDisabled?: boolean;
}) {
  const page = useSidebarPagePresentation();
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode === "artwork",
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    // The titlebar row, not a padded SidebarHeader: it aligns to the window controls.
    <div
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      {/* Match the fixed control's inset and border compensation inside the sheet's safe area.
          A phone screen has no sheet to toggle. */}
      {page ? null : (
        <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)+1px-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
          <SidebarTrigger
            // Over the stage artwork: the media viewer's control-on-imagery treatment.
            variant={backdropVariant ? "media-navigation" : "ghost"}
            className="relative top-auto translate-y-0"
            aria-label="Toggle main sidebar"
          />
        </div>
      )}
      {/* One visible line: the pill wraps onto the clipped second line once it no longer fits.
          The padding keeps the brand's focus ring inside the clip. */}
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
        <SidebarBrand onBackdrop={backdropVariant !== null} page={page} />
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
      <SidebarNeedsYouChip />
      {page && onNewThread ? (
        <div className="relative z-10 flex shrink-0 items-center">
          <Button disabled={newThreadDisabled} onClick={onNewThread} size="sm">
            <SquarePenIcon />
            New thread
          </Button>
        </div>
      ) : null}
    </div>
  );
});

// Measures the brand at its titlebar inset, plus the header's right padding and the
// sidebar border, so the sidebar minimum follows font size, zoom and macOS window controls.
export function SidebarBrandWidthProbe({
  onWidthChange,
}: {
  onWidthChange: (width: number) => void;
}) {
  const observeWidth = useCallback(
    (probe: HTMLDivElement) => {
      return observeResize(probe, ([entry]) => {
        if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
      });
    },
    [onWidthChange],
  );

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex">
        <SidebarBrandMark onBackdrop={false} />
      </div>
    </div>
  );
}

function SidebarBrand({ onBackdrop, page }: { onBackdrop: boolean; page: boolean }) {
  return (
    <Link
      aria-label="Go to threads"
      className={cn(
        "relative z-10 h-7 w-fit min-w-0 shrink-0 items-center overflow-hidden rounded-md outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
        // A phone screen has no titlebar control before the brand, so it starts at the gutter.
        page
          ? "ml-(--workspace-gutter) flex"
          : "ml-[var(--workspace-titlebar-content-left)] hidden md:flex",
        onBackdrop ? "text-white" : "text-foreground",
      )}
      to="/"
    >
      <SidebarBrandMark onBackdrop={onBackdrop} />
    </Link>
  );
}

function SidebarBrandMark({ onBackdrop }: { onBackdrop: boolean }) {
  return (
    // Center the visible capitals, without the font's ascender/descender space.
    // Padding keeps ascenders and round-letter overshoot inside the truncation clip.
    <span className="inline-flex min-w-0 items-baseline gap-1 text-sm font-medium tracking-tight">
      <span
        className={cn(
          "truncate [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1",
          onBackdrop ? "text-white" : "text-foreground",
        )}
      >
        Alstead Workshop
      </span>
    </span>
  );
}

// Always icon-only: 6 utility destinations in a horizontal footer row cannot fit full labels
// on narrow 390px mobile viewports without mid-word truncation ("S...", "Pull ...", "Liv...").
// Accessible names and native hover titles preserve clarity across desktop and touch devices.
function SidebarUtilityItem({
  icon,
  label,
  tooltip,
  onClick,
  onContextMenu,
}: {
  icon: ReactNode;
  label: string;
  tooltip?: string;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onContextMenu?: (event: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const hoverLabel = tooltip ?? label;
  return (
    <SidebarMenuItem className="shrink-0">
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              aria-label={label}
              title={hoverLabel}
              onClick={onClick}
              onContextMenu={onContextMenu}
              size="icon"
              className="size-7"
            >
              {icon}
            </SidebarMenuButton>
          }
        />
        <TooltipPopup side="top">{hoverLabel}</TooltipPopup>
      </Tooltip>
    </SidebarMenuItem>
  );
}

export const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, setOpenMobile } = useSidebar();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const halo = useHaloState();
  const quickToggleHalo = useHaloQuickToggle();
  const pullRequestsSupported = usePullRequestsSupported();
  const closeMobileSidebar = useCallback(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
  }, [isMobile, setOpenMobile]);
  const handlePullRequestsClick = useCallback(() => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  }, [closeMobileSidebar, navigate]);
  const handleSettingsClick = useCallback(() => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  }, [closeMobileSidebar, navigate]);

  const handleUsageClick = useCallback(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage" });
  }, [isMobile, navigate, setOpenMobile]);

  const handleLiveClick = useCallback(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/live" });
  }, [isMobile, navigate, setOpenMobile]);

  const handleBoardClick = useCallback(() => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/board" });
  }, [isMobile, navigate, setOpenMobile]);

  const handleHaloClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      closeMobileSidebar();
      if (event.shiftKey || event.altKey || event.metaKey) {
        void navigate({ to: "/halo" });
        return;
      }
      void quickToggleHalo().then((outcome) => {
        if (outcome === "needs_setup") {
          void navigate({ to: "/halo" });
        }
      });
    },
    [closeMobileSidebar, navigate, quickToggleHalo],
  );

  const handleHaloContextMenu = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      closeMobileSidebar();
      void navigate({ to: "/halo" });
    },
    [closeMobileSidebar, navigate],
  );

  const handleBackClick = useCallback(() => {
    closeMobileSidebar();
    void navigateToMainApp();
  }, [closeMobileSidebar, navigateToMainApp]);

  const haloNeedsApproval = halo.pendingApprovals.length > 0 || halo.status === "awaiting_approval";
  const haloError = halo.status === "error";
  const haloUserTakeover = halo.status === "user_takeover";
  const haloActive = halo.armed || halo.status === "armed" || halo.status === "acting";
  const haloLabel = haloNeedsApproval
    ? "HALO — Approval needed"
    : haloError
      ? "HALO — Error"
      : haloUserTakeover
        ? "HALO — Paused (user takeover)"
        : haloActive
          ? "HALO — Live hands-free (click to stop, right-click for settings)"
          : "HALO — Click to start hands-free control (right-click for settings)";

  return (
    <SidebarMenu
      className={cn(
        "flex-row flex-wrap items-center",
        !isOnUtilityPage && "max-sm:justify-between",
      )}
    >
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>Back</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        <>
          <SidebarUtilityItem
            icon={<SettingsIcon />}
            label="Settings"
            onClick={handleSettingsClick}
          />
          {pullRequestsSupported ? (
            <SidebarUtilityItem
              icon={<PullRequestGlyph.pullRequest />}
              label="Pull Requests"
              onClick={handlePullRequestsClick}
            />
          ) : null}
          <SidebarUtilityItem
            icon={<ActivityIcon />}
            label="Live agents"
            onClick={handleLiveClick}
          />
          <SidebarUtilityItem
            icon={<SquareKanbanIcon />}
            label="Board"
            onClick={handleBoardClick}
          />
          <SidebarUtilityItem
            icon={<ChartNoAxesColumnIcon />}
            label="Usage"
            onClick={handleUsageClick}
          />
          <SidebarUtilityItem
            icon={
              <span
                className={cn(
                  "relative inline-flex items-center justify-center rounded-sm",
                  haloNeedsApproval
                    ? "text-warning-foreground"
                    : haloError
                      ? "text-destructive"
                      : haloUserTakeover
                        ? "text-warning-foreground"
                        : haloActive
                          ? "text-success-foreground"
                          : "text-(--sidebar-icon-color) group-hover/menu-item:text-sidebar-foreground",
                )}
              >
                <HaloIcon />
                <HaloStatusDot
                  status={halo.status}
                  armed={halo.armed}
                  pendingApprovalsCount={halo.pendingApprovals.length}
                  className="absolute -top-1 -right-1 size-2 ring-2 ring-sidebar"
                />
              </span>
            }
            label={haloLabel}
            tooltip="HALO"
            onClick={handleHaloClick}
            onContextMenu={handleHaloContextMenu}
          />
        </>
      )}
      <SidebarUpdatePill />
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter() {
  useHaloBridge();
  return (
    <SidebarFooter>
      <SidebarThreadUndoNotice />
      <SidebarProviderUpdatePill />
      <SidebarUpdateArchitectureWarning />
      <SidebarUtilityMenu />
    </SidebarFooter>
  );
});
