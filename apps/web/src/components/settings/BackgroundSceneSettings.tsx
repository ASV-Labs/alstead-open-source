import {
  type BackgroundScene,
  DEFAULT_UNIFIED_SETTINGS,
  MAX_BACKGROUND_DIM,
  MAX_BACKGROUND_PANEL_OPACITY,
  MIN_BACKGROUND_DIM,
  MIN_BACKGROUND_PANEL_OPACITY,
} from "@t3tools/contracts";
import { CheckIcon, ImagePlusIcon } from "lucide-react";
import { type CSSProperties, type ReactNode, useRef, useState } from "react";

import {
  prepareCustomSceneImage,
  scenePhotos,
  writeCustomSceneImage,
} from "../../appearanceScenes";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { cn } from "../../lib/utils";
import { useCustomSceneImage } from "../SceneBackdrop";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

function sliderStyle(value: number, min: number, max: number): CSSProperties {
  const ratio = (value - min) / (max - min);
  return {
    "--settings-slider-progress": `${ratio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
}

function SceneTile({
  label,
  active,
  onSelect,
  children,
}: {
  label: string;
  active: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      aria-label={`Use ${label} as the background${active ? ", currently active" : ""}`}
      aria-pressed={active}
      className={cn(
        "flex cursor-pointer flex-col items-stretch gap-1.5 rounded-xl border p-1.5 outline-none transition-colors focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring",
        active
          ? "border-transparent bg-accent/30"
          : "border-border/70 bg-card/60 hover:bg-accent/10",
      )}
      style={active ? { boxShadow: "inset 0 0 0 1px var(--ring)" } : undefined}
      onClick={onSelect}
      type="button"
    >
      <span className="relative block aspect-[42/26] overflow-hidden rounded-lg">
        {children}
        {active ? (
          <span className="absolute right-1 top-1 flex size-5 items-center justify-center rounded-full bg-background/90 text-foreground shadow-sm">
            <CheckIcon className="size-3" />
          </span>
        ) : null}
      </span>
      <span
        className={cn(
          "truncate px-0.5 text-center text-xs font-medium",
          active ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {label}
      </span>
    </button>
  );
}

/**
 * Background: the same photographs as the Alstead desk, behind Workshop's own
 * layout. A custom photo stays in this browser; the choice itself syncs like
 * any other client setting.
 */
export function BackgroundSceneSettings() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const customImage = useCustomSceneImage();
  const uploadRef = useRef<HTMLInputElement>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const scene = settings.backgroundScene;
  const choose = (backgroundScene: BackgroundScene) => {
    setUploadError(null);
    updateSettings({ backgroundScene });
  };

  const onFile = async (file: File | undefined) => {
    if (uploadRef.current) uploadRef.current.value = "";
    if (!file) return;
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
      setUploadError("Choose a JPG, PNG or WebP image.");
      return;
    }
    const image = await prepareCustomSceneImage(file);
    if (!image) {
      setUploadError("This image could not be opened. Try another JPG, PNG or WebP.");
      return;
    }
    if (!writeCustomSceneImage(window.localStorage, image)) {
      setUploadError("This browser has no room to keep the photo. Try a smaller one.");
      return;
    }
    choose("custom");
  };

  const removeCustomImage = () => {
    writeCustomSceneImage(window.localStorage, null);
    if (scene === "custom") choose("none");
  };

  const usesPhoto = scene !== "none" && scene !== "midnight";

  return (
    <SettingsSection id="appearance-background" title="Background">
      <SettingsRow
        {...searchableSetting("background-scene")}
        description="Put an Alstead photo behind Workshop. The sidebar and main panel turn to frosted glass."
        resetAction={
          scene !== DEFAULT_UNIFIED_SETTINGS.backgroundScene ? (
            <SettingResetButton label="background" onClick={() => choose("none")} />
          ) : null
        }
      >
        <div
          aria-label="Background"
          className="grid grid-cols-3 gap-2 pt-3 pb-2 sm:grid-cols-5"
          role="group"
        >
          <SceneTile active={scene === "none"} label="None" onSelect={() => choose("none")}>
            <span className="block size-full bg-muted" />
          </SceneTile>
          {scenePhotos().map((photo) => (
            <SceneTile
              active={scene === photo.id}
              key={photo.id}
              label={photo.title}
              onSelect={() => choose(photo.id)}
            >
              <img
                alt=""
                className="block size-full object-cover"
                decoding="async"
                loading="lazy"
                src={photo.thumbnail}
              />
            </SceneTile>
          ))}
          <SceneTile
            active={scene === "midnight"}
            label="Midnight"
            onSelect={() => choose("midnight")}
          >
            <span className="block size-full bg-scene-midnight" />
          </SceneTile>
          <SceneTile
            active={scene === "custom"}
            label={customImage ? "Your photo" : "Upload a photo"}
            onSelect={() => (customImage ? choose("custom") : uploadRef.current?.click())}
          >
            {customImage ? (
              <img alt="" className="block size-full object-cover" src={customImage} />
            ) : (
              <span className="flex size-full items-center justify-center bg-muted text-muted-foreground">
                <ImagePlusIcon className="size-5" />
              </span>
            )}
          </SceneTile>
        </div>
        <input
          accept="image/jpeg,image/png,image/webp"
          className="hidden"
          onChange={(event) => void onFile(event.currentTarget.files?.[0])}
          ref={uploadRef}
          type="file"
        />
        {customImage || uploadError ? (
          <div className="flex flex-wrap items-center gap-3 pb-2 text-xs">
            {uploadError ? <p className="text-destructive-foreground">{uploadError}</p> : null}
            {customImage ? (
              <>
                <button
                  className="cursor-pointer text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  onClick={() => uploadRef.current?.click()}
                  type="button"
                >
                  Replace your photo
                </button>
                <button
                  className="cursor-pointer text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  onClick={removeCustomImage}
                  type="button"
                >
                  Remove your photo
                </button>
              </>
            ) : null}
          </div>
        ) : null}
      </SettingsRow>

      {usesPhoto ? (
        <SettingsRow
          {...searchableSetting("setting-background-dim")}
          description="Darken the photo so the panels stand out."
          resetAction={
            settings.backgroundDim !== DEFAULT_UNIFIED_SETTINGS.backgroundDim ? (
              <SettingResetButton
                label="background dim"
                onClick={() =>
                  updateSettings({ backgroundDim: DEFAULT_UNIFIED_SETTINGS.backgroundDim })
                }
              />
            ) : null
          }
          control={
            <div className="flex w-full items-center gap-3 sm:w-52">
              <output
                className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                htmlFor="background-dim"
              >
                {settings.backgroundDim}%
              </output>
              <input
                aria-label="Background dim"
                className="settings-slider min-w-0 flex-1"
                id="background-dim"
                max={MAX_BACKGROUND_DIM}
                min={MIN_BACKGROUND_DIM}
                onChange={(event) => {
                  const backgroundDim = Number(event.currentTarget.value);
                  if (
                    Number.isInteger(backgroundDim) &&
                    backgroundDim >= MIN_BACKGROUND_DIM &&
                    backgroundDim <= MAX_BACKGROUND_DIM
                  ) {
                    updateSettings({ backgroundDim });
                  }
                }}
                step={1}
                style={sliderStyle(settings.backgroundDim, MIN_BACKGROUND_DIM, MAX_BACKGROUND_DIM)}
                type="range"
                value={settings.backgroundDim}
              />
            </div>
          }
        />
      ) : null}

      {scene !== "none" ? (
        <SettingsRow
          {...searchableSetting("setting-background-panel-opacity")}
          description="Lower values let more of the background show through the sidebar and main panel. Light themes enforce a minimum contrast floor so text and controls stay readable."
          resetAction={
            settings.backgroundPanelOpacity !== DEFAULT_UNIFIED_SETTINGS.backgroundPanelOpacity ? (
              <SettingResetButton
                label="panel opacity"
                onClick={() =>
                  updateSettings({
                    backgroundPanelOpacity: DEFAULT_UNIFIED_SETTINGS.backgroundPanelOpacity,
                  })
                }
              />
            ) : null
          }
          control={
            <div className="flex w-full items-center gap-3 sm:w-52">
              <output
                className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                htmlFor="background-panel-opacity"
              >
                {settings.backgroundPanelOpacity}%
              </output>
              <input
                aria-label="Panel opacity"
                className="settings-slider min-w-0 flex-1"
                id="background-panel-opacity"
                max={MAX_BACKGROUND_PANEL_OPACITY}
                min={MIN_BACKGROUND_PANEL_OPACITY}
                onChange={(event) => {
                  const backgroundPanelOpacity = Number(event.currentTarget.value);
                  if (
                    Number.isInteger(backgroundPanelOpacity) &&
                    backgroundPanelOpacity >= MIN_BACKGROUND_PANEL_OPACITY &&
                    backgroundPanelOpacity <= MAX_BACKGROUND_PANEL_OPACITY
                  ) {
                    updateSettings({ backgroundPanelOpacity });
                  }
                }}
                step={1}
                style={sliderStyle(
                  settings.backgroundPanelOpacity,
                  MIN_BACKGROUND_PANEL_OPACITY,
                  MAX_BACKGROUND_PANEL_OPACITY,
                )}
                type="range"
                value={settings.backgroundPanelOpacity}
              />
            </div>
          }
        />
      ) : null}
    </SettingsSection>
  );
}
