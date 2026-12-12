import { X } from "lucide-react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

interface PanelTabCloseButtonProps {
  label: string;
  onClick: () => void;
  tooltip?: string;
  /** The active tab always shows its close action; others show it on hover or focus. */
  active?: boolean;
}

/**
 * The trailing close action of a `group/tab` row. It sits after the title, never over the tab's
 * icon, so aiming at a tab can't close it. The 20px target keeps its space while hidden, so the
 * tab doesn't shift when the X appears.
 */
export function PanelTabCloseButton({ label, onClick, tooltip, active }: PanelTabCloseButtonProps) {
  const button = (
    <button
      type="button"
      className={
        "cursor-pointer relative flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover/tab:opacity-100 " +
        (active ? "opacity-100" : "opacity-0")
      }
      aria-label={label}
      onClick={(event) => {
        // The tab activates on click; closing must not also activate it.
        event.stopPropagation();
        onClick();
      }}
    >
      <X className="size-3" />
    </button>
  );

  if (!tooltip) return button;

  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipPopup>{tooltip}</TooltipPopup>
    </Tooltip>
  );
}
