import {
  ALSTEAD_DARK_THEME_COLORS,
  ALSTEAD_LIGHT_THEME_COLORS,
  ALSTEAD_THEME,
  type ThemeDefinition,
} from "@t3tools/shared/themePalettes";

import { readEmbedHost, readHostAppearance, type HostAppearance } from "./hostAppearance";

/**
 * Alstead's look for each host appearance. The palettes are the built-in Alstead theme (also the
 * default theme), so the frame and a fresh install wear the same tokens. While Alstead frames
 * the client, the host's appearance picks the variant and replaces the theme chosen in
 * Settings → Appearance.
 */
const ALSTEAD_HOST_THEMES: Readonly<Record<HostAppearance, ThemeDefinition>> = {
  dark: ALSTEAD_THEME,
  light: {
    ...ALSTEAD_THEME,
    appearance: "light",
    colors: ALSTEAD_LIGHT_THEME_COLORS,
    variants: { dark: ALSTEAD_DARK_THEME_COLORS },
  },
};

/** The palette the framing host asks for, or null when the client wears the user's theme. */
export function hostThemeDefinition(): ThemeDefinition | null {
  if (readEmbedHost() !== "alstead") return null;
  return ALSTEAD_HOST_THEMES[readHostAppearance()];
}
