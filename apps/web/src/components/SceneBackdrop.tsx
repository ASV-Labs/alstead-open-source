import { useEffect, useSyncExternalStore } from "react";

import {
  onCustomSceneImageChange,
  readCustomSceneImage,
  resolveScene,
  sceneBlurPx,
  type ResolvedScene,
} from "../appearanceScenes";
import { useClientSettings } from "../hooks/useSettings";

const browserStorage = () => (typeof window === "undefined" ? null : window.localStorage);

// The photo can be megabytes; read it from storage once per change, not per render.
let cachedCustomImage: { readonly value: string | null } | null = null;
// Registered before any component subscribes, so the cache is cleared first.
if (typeof window !== "undefined") {
  onCustomSceneImageChange(() => {
    cachedCustomImage = null;
  });
}

const subscribeCustomImage = onCustomSceneImageChange;

function customImageSnapshot(): string | null {
  cachedCustomImage ??= { value: readCustomSceneImage(browserStorage()) };
  return cachedCustomImage.value;
}

/** The custom photograph saved in this browser, kept current across tabs. */
export function useCustomSceneImage(): string | null {
  return useSyncExternalStore(subscribeCustomImage, customImageSnapshot, () => null);
}

/** What sits behind the window right now, from the Background setting. */
export function useResolvedScene(): ResolvedScene {
  const scene = useClientSettings((settings) => settings.backgroundScene);
  const customImage = useCustomSceneImage();
  return resolveScene(scene, scene === "custom" ? customImage : null);
}

/**
 * Paints the chosen photograph behind the whole window and marks the document
 * so the shell panels turn to frosted glass (see `html[data-scene]` in
 * index.css). Renders nothing when no scene is chosen.
 */
export function SceneBackdrop() {
  const resolved = useResolvedScene();
  const dim = useClientSettings((settings) => settings.backgroundDim);
  const panelOpacity = useClientSettings((settings) => settings.backgroundPanelOpacity);
  const active = resolved.kind !== "none";

  useEffect(() => {
    const root = document.documentElement;
    if (!active) {
      delete root.dataset.scene;
      root.style.removeProperty("--scene-panel-opacity");
      root.style.removeProperty("--scene-blur");
      return;
    }
    root.dataset.scene = resolved.kind;
    root.style.setProperty("--scene-panel-opacity", `${panelOpacity}%`);
    root.style.setProperty("--scene-blur", `${sceneBlurPx(panelOpacity)}px`);
    return () => {
      delete root.dataset.scene;
      root.style.removeProperty("--scene-panel-opacity");
      root.style.removeProperty("--scene-blur");
    };
  }, [active, panelOpacity, resolved.kind]);

  if (resolved.kind === "none") return null;
  return (
    <div
      aria-hidden="true"
      className="scene-backdrop"
      data-kind={resolved.kind}
      style={
        resolved.kind === "photo"
          ? {
              backgroundImage: `url("${resolved.src}")`,
              backgroundPosition: resolved.position,
              ["--scene-dim" as string]: dim / 100,
            }
          : undefined
      }
    />
  );
}
