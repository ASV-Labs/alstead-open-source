import type {
  DesktopHaloApprovalDecisionEvent,
  DesktopHaloHudActionEvent,
  HaloOverlayEvent,
} from "@alstead/contracts";
import { contextBridge, ipcRenderer } from "electron";

import {
  HALO_OVERLAY_APPROVAL_DECISION_CHANNEL,
  HALO_OVERLAY_EMERGENCY_KILL_CHANNEL,
  HALO_OVERLAY_EVENT_CHANNEL,
  HALO_OVERLAY_HUD_ACTION_CHANNEL,
  HALO_OVERLAY_INTERACTIVE_CHANNEL,
} from "../ipc/channels.ts";

export interface HaloOverlayPreloadApi {
  readonly onOverlayEvent: (callback: (event: HaloOverlayEvent) => void) => () => void;
  readonly sendApprovalDecision: (decision: DesktopHaloApprovalDecisionEvent) => void;
  readonly sendEmergencyKill: () => void;
  readonly sendHudAction: (action: DesktopHaloHudActionEvent["action"]) => void;
  readonly setInteractiveRegion: (interactive: boolean) => void;
}

// This preload belongs strictly to the sandboxed click-through HALO overlay window.
// No general desktop bridge or Node APIs are exposed.
const api: HaloOverlayPreloadApi = {
  onOverlayEvent: (callback) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      if (typeof payload !== "object" || payload === null) return;
      callback(payload as HaloOverlayEvent);
    };
    ipcRenderer.on(HALO_OVERLAY_EVENT_CHANNEL, wrapped);
    return () => {
      ipcRenderer.removeListener(HALO_OVERLAY_EVENT_CHANNEL, wrapped);
    };
  },
  sendApprovalDecision: (decision) => {
    if (typeof decision !== "object" || decision === null) return;
    if (typeof decision.id !== "string" || decision.id.trim().length === 0) return;
    if (decision.decision !== "allow" && decision.decision !== "deny") return;
    ipcRenderer.send(HALO_OVERLAY_APPROVAL_DECISION_CHANNEL, {
      id: decision.id.trim(),
      decision: decision.decision,
      ...(typeof decision.grantForConversation === "boolean"
        ? { grantForConversation: decision.grantForConversation }
        : {}),
    });
  },
  sendEmergencyKill: () => {
    ipcRenderer.send(HALO_OVERLAY_EMERGENCY_KILL_CHANNEL);
  },
  sendHudAction: (action) => {
    if (action !== "toggle-mute" && action !== "open-settings" && action !== "disarm") return;
    ipcRenderer.send(HALO_OVERLAY_HUD_ACTION_CHANNEL, { action });
  },
  setInteractiveRegion: (interactive) => {
    ipcRenderer.send(HALO_OVERLAY_INTERACTIVE_CHANNEL, Boolean(interactive));
  },
};

contextBridge.exposeInMainWorld("haloOverlay", api);
