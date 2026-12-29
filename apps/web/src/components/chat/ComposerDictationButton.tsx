import type { VoiceInputState } from "@alstead/client-runtime/voice-input";
import { LoaderCircleIcon, MicIcon, SparklesIcon, SquareIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function tooltipFor(state: VoiceInputState, promptMode: boolean): string {
  switch (state.phase) {
    case "preparing":
      return "Getting ready…";
    case "recording":
      return promptMode
        ? "Stop and shape into a structured prompt"
        : "Stop and add to your message";
    case "transcribing":
      return "Writing it out…";
    case "post-processing":
      return promptMode ? "Shaping prompt…" : "Cleaning it up…";
    default:
      return promptMode ? "Dictate (Slop-to-Prompt on)" : "Dictate";
  }
}

/**
 * One-tap override toggle that turns loose spoken dictation into a structured AI prompt.
 * Overrides everyday cleanup settings (even when background cleanup is off) and prompts
 * the user to configure a model if none is ready.
 */
export function ComposerPromptModeToggle(props: {
  readonly active: boolean;
  readonly ready: boolean;
  readonly unavailableReason?: string | null;
  readonly disabled?: boolean;
  readonly shortcutLabel?: string | null;
  readonly onToggle: () => void;
}) {
  const { active, ready, unavailableReason, shortcutLabel } = props;
  const label = active ? "Slop-to-Prompt: On" : "Slop-to-Prompt: Off";
  const detail = active
    ? "Dictated speech will be shaped into a structured prompt (overrides everyday cleanup)."
    : ready
      ? "Turn loose spoken speech into a structured AI prompt."
      : (unavailableReason ?? "Select a local or API model in Voice settings to enable.");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant={active ? "secondary" : "ghost"}
            size="icon-sm"
            disabled={props.disabled === true}
            onPointerDown={(event) => event.preventDefault()}
            onClick={props.onToggle}
            aria-label={label}
            aria-pressed={active}
            data-dictation-prompt-mode={active ? "on" : "off"}
          />
        }
      >
        <SparklesIcon
          className={cn(
            "size-3.5 transition-colors",
            active && "fill-current text-primary",
            !active && !ready && "opacity-65",
          )}
        />
      </TooltipTrigger>
      <TooltipPopup>
        <div className="max-w-64 space-y-0.5">
          <div className="font-medium">
            {label}
            {shortcutLabel ? ` (${shortcutLabel})` : ""}
          </div>
          <div className="text-xs opacity-80">{detail}</div>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * The composer's mic. Speech is turned into text on the computer the draft belongs to, by the
 * engine set up in Settings → Voice (`useEnvironmentSpeechInput`), so it works the same from the
 * desktop app, a browser, or another device. The text lands at the caret when you stop.
 */
export function ComposerDictationButton(props: {
  readonly state: VoiceInputState;
  readonly promptMode?: boolean;
  readonly disabled?: boolean;
  readonly shortcutLabel?: string | null;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onCancel: () => void;
}) {
  const { state, promptMode = false } = props;
  const toastedError = useRef<VoiceInputState | null>(null);

  useEffect(() => {
    if (state.phase !== "error" || !state.error || toastedError.current === state) return;
    toastedError.current = state;
    toastManager.add({
      type: "error",
      title: "Dictation",
      description:
        state.errorAction === "settings"
          ? `${state.error} Check Settings → Voice, or allow Alstead Workshop under System Settings → Privacy & Security → Microphone.`
          : state.error,
    });
  }, [state]);

  const busy =
    state.phase === "preparing" ||
    state.phase === "transcribing" ||
    state.phase === "post-processing";
  const recording = state.phase === "recording";
  const label = tooltipFor(state, promptMode);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant={recording ? "ghost-destructive" : "ghost"}
            size="icon-sm"
            disabled={props.disabled === true && !recording && !busy}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              if (recording) props.onStop();
              else if (busy) props.onCancel();
              else props.onStart();
            }}
            aria-label={recording ? "Stop dictation" : busy ? "Cancel dictation" : "Dictate"}
            aria-pressed={recording}
            data-dictation-phase={state.phase}
          />
        }
      >
        {recording ? (
          <SquareIcon className="animate-pulse fill-current" />
        ) : busy ? (
          <LoaderCircleIcon className="animate-spin" />
        ) : (
          <MicIcon />
        )}
      </TooltipTrigger>
      <TooltipPopup>
        {label}
        {state.phase === "idle" && props.shortcutLabel ? ` (${props.shortcutLabel})` : ""}
      </TooltipPopup>
    </Tooltip>
  );
}
