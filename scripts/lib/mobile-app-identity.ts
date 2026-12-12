// Names and identifiers of each mobile build variant. apps/mobile/app.config.ts builds the
// Expo config from these, and the simulator scripts read them so a rename
// lands everywhere at once. Keep this module free of side effects and imports.

export type AppVariant = "development" | "preview" | "production";

// The first scheme is the app's own. The legacy `haven` schemes stay registered
// because prompt links (`promptLinkDeepLink`), saved links and pairing links
// still use them, and the desktop app owns `haven://` on computers.
export const APP_VARIANT_IDENTITY = {
  development: {
    appName: "Alstead Dev",
    schemes: ["alstead-dev", "haven-dev"],
    iosBundleIdentifier: "com.asaltyvet.alstead.dev",
    androidPackage: "com.asaltyvet.alstead.dev",
  },
  preview: {
    appName: "Alstead Preview",
    schemes: ["alstead-preview", "haven-preview"],
    iosBundleIdentifier: "com.asaltyvet.alstead.preview",
    androidPackage: "com.asaltyvet.alstead.preview",
  },
  production: {
    appName: "Alstead",
    schemes: ["alstead", "haven"],
    iosBundleIdentifier: "com.asaltyvet.alstead",
    androidPackage: "com.asaltyvet.alstead",
  },
} as const;

/**
 * The name `expo prebuild` gives the iOS project, workspace, scheme and .app for
 * an app name: letters and digits only ("Alstead Dev" becomes "AlsteadDev").
 * Mirrors `sanitizedName` in @expo/config-plugins for ASCII names.
 */
export function expoIosProjectName(appName: string): string {
  return (
    appName
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^A-Za-z0-9]/g, "") || "app"
  );
}
