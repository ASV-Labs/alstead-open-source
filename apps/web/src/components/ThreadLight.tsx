import type { ThreadLight, ThreadLightTone } from "@t3tools/client-runtime/state/thread-light";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";

/**
 * The status light, drawn the same wherever a thread's state shows: same
 * colors and glyphs as the sidebar's thread rows. Still: nothing here animates.
 */
export const THREAD_LIGHT_TEXT: Record<ThreadLightTone, string> = {
  warning: "text-warning-foreground",
  indigo: "text-indigo-600 dark:text-indigo-300",
  error: "text-error",
  info: "text-info",
  success: "text-success",
  muted: "text-muted-foreground",
};

export const THREAD_LIGHT_DOT: Record<ThreadLightTone, string> = {
  warning: "bg-warning",
  indigo: "bg-indigo-500 dark:bg-indigo-300",
  error: "bg-error",
  info: "bg-info",
  success: "bg-success",
  muted: "bg-muted-foreground/60",
};

/** A small dot, for tight spots like the project picker. */
export function ThreadLightDot(props: {
  readonly light: ThreadLight;
  readonly className?: string;
}) {
  return (
    <span
      role="img"
      aria-label={props.light.label}
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        THREAD_LIGHT_DOT[props.light.tone],
        props.className,
      )}
    />
  );
}

/** The glyph the sidebar uses for the same state. */
export function ThreadLightIcon(props: {
  readonly light: ThreadLight;
  readonly className?: string;
}) {
  const className = cn("size-4 shrink-0", THREAD_LIGHT_TEXT[props.light.tone], props.className);
  switch (props.light.kind) {
    case "approval":
      return <ShieldQuestionIcon aria-hidden className={className} />;
    case "input":
      return <MessageCircleQuestionIcon aria-hidden className={className} />;
    case "failed":
    case "limited":
      return <CircleAlertIcon aria-hidden className={className} />;
    case "working":
      return <CircleDashedIcon aria-hidden className={className} />;
    case "done":
      return <CircleCheckIcon aria-hidden className={className} />;
    default:
      return <CircleIcon aria-hidden className={className} />;
  }
}
