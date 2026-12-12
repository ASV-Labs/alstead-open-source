const { withInfoPlist } = require("expo/config-plugins");

/**
 * Opts iOS into multi-window scenes (UIApplicationSupportsMultipleScenes = true)
 * so Apple iPhone Duo and iPad can run Split View and two side-by-side Alstead
 * windows (for example, two live threads simultaneously).
 *
 * Disabled during showcase capture builds where programmatic rotation requires
 * full-screen single-scene mode.
 */
module.exports = function withIosMultiWindowScenes(config) {
  if (process.env.T3_SHOWCASE_CAPTURE_BUILD === "1") {
    return config;
  }

  return withInfoPlist(config, (nextConfig) => {
    const existing = nextConfig.modResults.UIApplicationSceneManifest;
    const manifest =
      existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
    nextConfig.modResults.UIApplicationSceneManifest = {
      ...manifest,
      UIApplicationSupportsMultipleScenes: true,
    };
    return nextConfig;
  });
};
