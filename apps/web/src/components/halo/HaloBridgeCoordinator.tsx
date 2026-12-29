import { useHaloBridge } from "../../hooks/useHalo";
import { useHaloVoiceSession } from "../../hooks/useHaloVoice";

/**
 * App-shell coordinator keeping the HALO state stream, click-through
 * desktop overlay forwarding, live hands-free Skydive voice session, and
 * global emergency kill switches active across all routes.
 */
export function HaloBridgeCoordinator() {
  const isLeader = useHaloBridge();
  useHaloVoiceSession(isLeader);
  return null;
}
