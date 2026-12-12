import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { LoaderCircleIcon, MicIcon, SquareIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function tooltipFor(state: VoiceInputState): string {
  switch (state.phase) {
    case "preparing":
      return "Getting ready…";
    case "recording":
      return "Stop and add to your message";
    case "transcribing":
      return "Writing it out…";
    case "post-processing":
      return "Cleaning it up…";
    default:
      return "Dictate";
  }
}

/**
 * The composer's mic. Speech is turned into text on the computer the draft belongs to, by the
 * engine set up in Settings → Voice (`useEnvironmentSpeechInput`), so it works the same from the
 * desktop app, a browser, or another device. The text lands at the caret when you stop.
 */
export function ComposerDictationButton(props: {
  readonly state: VoiceInputState;
  readonly disabled?: boolean;
  readonly shortcutLabel?: string | null;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onCancel: () => void;
}) {
  const { state } = props;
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
  const label = tooltipFor(state);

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
