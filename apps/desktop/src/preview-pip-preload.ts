import type { DesktopPreviewRecordingFrame } from "@alstead/contracts";
import { contextBridge, ipcRenderer } from "electron";

import { PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL } from "./ipc/channels.ts";

// Drive the Picture-in-Picture frame image directly from the isolated preload so the
// PiP HTML document enforces `script-src 'none'` with zero inline scripts.
const bindFrameRenderer = (): void => {
  let latestData: string | null = null;
  const applyFrame = (data: string): void => {
    const frame = document.getElementById("preview-frame");
    if (frame instanceof HTMLImageElement) {
      frame.src = `data:image/jpeg;base64,${data}`;
    } else {
      latestData = data;
    }
  };
  ipcRenderer.on(PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL, (_event, frame: unknown) => {
    if (
      typeof frame === "object" &&
      frame !== null &&
      "data" in frame &&
      typeof (frame as { readonly data?: unknown }).data === "string"
    ) {
      applyFrame((frame as { readonly data: string }).data);
    }
  });
  window.addEventListener(
    "DOMContentLoaded",
    () => {
      if (latestData !== null) {
        const pending = latestData;
        latestData = null;
        applyFrame(pending);
      }
    },
    { once: true },
  );
};

bindFrameRenderer();

contextBridge.exposeInMainWorld("previewPictureInPicture", {
  onFrame: (listener: (frame: DesktopPreviewRecordingFrame) => void) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, frame: unknown) => {
      if (typeof frame !== "object" || frame === null) return;
      listener(frame as DesktopPreviewRecordingFrame);
    };
    ipcRenderer.on(PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL, wrappedListener);
    return () =>
      ipcRenderer.removeListener(PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL, wrappedListener);
  },
});
