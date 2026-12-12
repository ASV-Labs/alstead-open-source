import {
  BACKGROUND_SCENE_GALLERY_IDS,
  type BackgroundScene,
  MAX_BACKGROUND_PANEL_OPACITY,
  MIN_BACKGROUND_PANEL_OPACITY,
} from "@t3tools/contracts";

/**
 * The photographs behind the window. They are the same owned collection as
 * Alstead's desk, bundled with the app so nothing is fetched from anywhere.
 * Provenance lives with the Alstead desk's photo-gallery manifest.
 */
type GalleryScene = (typeof BACKGROUND_SCENE_GALLERY_IDS)[number];

const GALLERY_TITLES: Record<GalleryScene, { title: string; position: string }> = {
  "lake-clouds": { title: "Lake & clouds", position: "50% 55%" },
  "forest-mist": { title: "Forest mist", position: "50% 55%" },
  "quiet-boardwalk": { title: "Quiet boardwalk", position: "50% 60%" },
  "moss-garden": { title: "Moss garden", position: "50% 60%" },
  "forest-path": { title: "Forest path", position: "50% 65%" },
  "autumn-reflections": { title: "Autumn reflections", position: "50% 65%" },
  "open-sky": { title: "Open sky", position: "50% 50%" },
  "golden-evening": { title: "Golden evening", position: "50% 70%" },
  "above-the-clouds": { title: "Above the clouds", position: "50% 55%" },
  "coastal-blue": { title: "Coastal blue", position: "50% 55%" },
  "quiet-shore": { title: "Quiet shore", position: "50% 60%" },
  "winter-waterfront": { title: "Winter waterfront", position: "50% 55%" },
};

const assetBase = () => import.meta.env.BASE_URL.replace(/\/$/, "");

export interface ScenePhoto {
  readonly id: GalleryScene | "alpine";
  readonly title: string;
  readonly src: string;
  readonly thumbnail: string;
  readonly position: string;
}

/** Photos in the order the picker shows them: the gallery, then Alpine. */
export function scenePhotos(): ReadonlyArray<ScenePhoto> {
  const base = assetBase();
  return [
    ...BACKGROUND_SCENE_GALLERY_IDS.map((id) => ({
      id,
      title: GALLERY_TITLES[id].title,
      src: `${base}/scenes/${id}.webp`,
      thumbnail: `${base}/scenes/thumbs/${id}.webp`,
      position: GALLERY_TITLES[id].position,
    })),
    {
      id: "alpine" as const,
      title: "Alpine",
      src: `${base}/scenes/alpine.jpg`,
      thumbnail: `${base}/scenes/thumbs/alpine.webp`,
      position: "50% 55%",
    },
  ];
}

export type ResolvedScene =
  | { readonly kind: "none" }
  | { readonly kind: "midnight" }
  | { readonly kind: "photo"; readonly src: string; readonly position: string };

/** What to paint behind the window. A custom scene without a saved image paints nothing. */
export function resolveScene(scene: BackgroundScene, customImage: string | null): ResolvedScene {
  if (scene === "none") return { kind: "none" };
  if (scene === "midnight") return { kind: "midnight" };
  if (scene === "custom") {
    return customImage
      ? { kind: "photo", src: customImage, position: "50% 50%" }
      : { kind: "none" };
  }
  const photo = scenePhotos().find((candidate) => candidate.id === scene);
  return photo ? { kind: "photo", src: photo.src, position: photo.position } : { kind: "none" };
}

// The custom photograph stays in this browser only: it can be megabytes, so it
// never rides along with synced settings.
export const CUSTOM_SCENE_STORAGE_KEY = "alstead-workshop:background-custom-image";
export const CUSTOM_SCENE_MAX_LENGTH = 3_000_000;
const CUSTOM_SCENE_PATTERN = /^data:image\/(jpeg|png|webp);base64,[a-z0-9+/]+={0,2}$/i;
const CUSTOM_SCENE_CHANGED_EVENT = "alstead-workshop:background-custom-image-changed";

export function isValidCustomSceneImage(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= CUSTOM_SCENE_MAX_LENGTH &&
    CUSTOM_SCENE_PATTERN.test(value)
  );
}

export function readCustomSceneImage(storage: Pick<Storage, "getItem"> | null): string | null {
  try {
    const value = storage?.getItem(CUSTOM_SCENE_STORAGE_KEY) ?? null;
    return isValidCustomSceneImage(value) ? value : null;
  } catch {
    return null;
  }
}

/** Returns false when the browser refused to store it (quota, private mode). */
export function writeCustomSceneImage(
  storage: Pick<Storage, "setItem" | "removeItem"> | null,
  image: string | null,
): boolean {
  if (!storage) return false;
  try {
    if (image === null) storage.removeItem(CUSTOM_SCENE_STORAGE_KEY);
    else if (isValidCustomSceneImage(image)) storage.setItem(CUSTOM_SCENE_STORAGE_KEY, image);
    else return false;
  } catch {
    return false;
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CUSTOM_SCENE_CHANGED_EVENT));
  return true;
}

export function onCustomSceneImageChange(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === CUSTOM_SCENE_STORAGE_KEY) listener();
  };
  window.addEventListener(CUSTOM_SCENE_CHANGED_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CUSTOM_SCENE_CHANGED_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Scales a picked file to at most 1920px on its long edge and re-encodes it as JPEG. */
export async function prepareCustomSceneImage(file: Blob): Promise<string | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext("2d");
    if (!context) {
      bitmap.close();
      return null;
    }
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const image = canvas.toDataURL("image/jpeg", 0.82);
    return isValidCustomSceneImage(image) ? image : null;
  } catch {
    return null;
  }
}

/**
 * How much the glass blurs the photo. A more see-through panel blurs less, so
 * lowering the panel opacity shows the photo itself, not just its colours.
 */
export function sceneBlurPx(panelOpacity: number): number {
  const span = MAX_BACKGROUND_PANEL_OPACITY - MIN_BACKGROUND_PANEL_OPACITY;
  const ratio = Math.min(1, Math.max(0, (panelOpacity - MIN_BACKGROUND_PANEL_OPACITY) / span));
  return Math.round(2 + ratio * 18);
}
