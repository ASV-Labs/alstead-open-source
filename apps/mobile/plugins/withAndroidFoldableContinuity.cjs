const { withAndroidManifest } = require("expo/config-plugins");

/**
 * Ensures Android foldables (Galaxy Z Fold 8, Fold 8 Ultra, etc.), Multi-Window,
 * and DeX resize the main activity in place without recreating it. Keeping the
 * activity alive preserves the active WebSocket session, open thread, scroll
 * position, and unsent composer draft across every fold and unfold.
 */
const REQUIRED_CONFIG_CHANGES = [
  "keyboard",
  "keyboardHidden",
  "orientation",
  "screenLayout",
  "screenSize",
  "smallestScreenSize",
  "uiMode",
  "density",
  "fontScale",
];

function mergeConfigChanges(existing) {
  const tokens = new Set(
    String(existing ?? "")
      .split("|")
      .map((part) => part.trim())
      .filter(Boolean),
  );
  for (const token of REQUIRED_CONFIG_CHANGES) {
    tokens.add(token);
  }
  return Array.from(tokens).join("|");
}

module.exports = function withAndroidFoldableContinuity(config) {
  return withAndroidManifest(config, (nextConfig) => {
    const manifest = nextConfig.modResults.manifest;
    const app = manifest.application?.[0];
    if (!app) return nextConfig;

    app.$ = app.$ ?? {};
    app.$["android:resizeableActivity"] = "true";

    const activities = app.activity ?? [];
    for (const activity of activities) {
      const name = activity.$?.["android:name"];
      if (name === ".MainActivity" || name?.endsWith(".MainActivity")) {
        activity.$["android:resizeableActivity"] = "true";
        activity.$["android:configChanges"] = mergeConfigChanges(
          activity.$["android:configChanges"],
        );
      }
    }

    return nextConfig;
  });
};
