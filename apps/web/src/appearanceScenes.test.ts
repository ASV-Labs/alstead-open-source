import {
  BACKGROUND_SCENE_GALLERY_IDS,
  MAX_BACKGROUND_PANEL_OPACITY,
  MIN_BACKGROUND_PANEL_OPACITY,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  CUSTOM_SCENE_MAX_LENGTH,
  CUSTOM_SCENE_STORAGE_KEY,
  isValidCustomSceneImage,
  readCustomSceneImage,
  resolveScene,
  sceneBlurPx,
  scenePhotos,
  writeCustomSceneImage,
} from "./appearanceScenes";

const tinyJpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2w==";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

describe("scene photos", () => {
  it("offers every gallery scene plus Alpine, each bundled with the app", () => {
    const photos = scenePhotos();
    expect(photos.map((photo) => photo.id)).toEqual([...BACKGROUND_SCENE_GALLERY_IDS, "alpine"]);
    for (const photo of photos) {
      expect(photo.src).toMatch(/^\/scenes\/[a-z-]+\.(webp|jpg)$/);
      expect(photo.thumbnail).toMatch(/^\/scenes\/thumbs\/[a-z-]+\.webp$/);
    }
  });
});

describe("resolveScene", () => {
  it("paints nothing for none", () => {
    expect(resolveScene("none", tinyJpeg)).toEqual({ kind: "none" });
  });

  it("paints a solid colour for midnight", () => {
    expect(resolveScene("midnight", null)).toEqual({ kind: "midnight" });
  });

  it("paints a gallery photo with its framing", () => {
    expect(resolveScene("golden-evening", null)).toEqual({
      kind: "photo",
      src: "/scenes/golden-evening.webp",
      position: "50% 70%",
    });
  });

  it("paints the custom photo only when one is saved", () => {
    expect(resolveScene("custom", tinyJpeg)).toMatchObject({ kind: "photo", src: tinyJpeg });
    expect(resolveScene("custom", null)).toEqual({ kind: "none" });
  });
});

describe("custom scene storage", () => {
  it("accepts only image data URLs within the size limit", () => {
    expect(isValidCustomSceneImage(tinyJpeg)).toBe(true);
    expect(isValidCustomSceneImage("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
    expect(isValidCustomSceneImage("https://example.com/photo.jpg")).toBe(false);
    expect(
      isValidCustomSceneImage(`data:image/png;base64,${"A".repeat(CUSTOM_SCENE_MAX_LENGTH)}`),
    ).toBe(false);
  });

  it("ignores anything stored under the key that isn't a valid photo", () => {
    expect(
      readCustomSceneImage(memoryStorage({ [CUSTOM_SCENE_STORAGE_KEY]: "javascript:alert(1)" })),
    ).toBeNull();
    expect(readCustomSceneImage(memoryStorage({ [CUSTOM_SCENE_STORAGE_KEY]: tinyJpeg }))).toBe(
      tinyJpeg,
    );
  });

  it("saves, replaces and removes the photo", () => {
    const storage = memoryStorage();
    expect(writeCustomSceneImage(storage, tinyJpeg)).toBe(true);
    expect(storage.values.get(CUSTOM_SCENE_STORAGE_KEY)).toBe(tinyJpeg);
    expect(writeCustomSceneImage(storage, null)).toBe(true);
    expect(storage.values.has(CUSTOM_SCENE_STORAGE_KEY)).toBe(false);
  });

  it("reports a refused save instead of pretending it worked", () => {
    const full = {
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
      removeItem: () => {},
    };
    expect(writeCustomSceneImage(full, tinyJpeg)).toBe(false);
    expect(writeCustomSceneImage(memoryStorage(), "not an image")).toBe(false);
  });
});

describe("sceneBlurPx", () => {
  it("blurs least when the panel is most see-through, so the photo stays a photo", () => {
    expect(sceneBlurPx(MIN_BACKGROUND_PANEL_OPACITY)).toBe(2);
    expect(sceneBlurPx(MAX_BACKGROUND_PANEL_OPACITY)).toBe(20);
    expect(sceneBlurPx(60)).toBeGreaterThan(sceneBlurPx(40));
  });

  it("clamps values outside the setting's range", () => {
    expect(sceneBlurPx(0)).toBe(2);
    expect(sceneBlurPx(150)).toBe(20);
  });
});
