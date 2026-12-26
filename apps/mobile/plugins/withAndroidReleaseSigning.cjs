const { withAppBuildGradle } = require("expo/config-plugins");

const RELEASE_SIGNING_MARKER = "ALSTEAD_ANDROID_KEYSTORE_PATH";

const RELEASE_SIGNING_CONFIG_BLOCK = `        release {
            def releaseStorePath = System.getenv("ALSTEAD_ANDROID_KEYSTORE_PATH") ?: findProperty("alstead.release.storeFile")
            if (releaseStorePath) {
                def releaseStorePassword = System.getenv("ALSTEAD_ANDROID_KEYSTORE_PASSWORD") ?: findProperty("alstead.release.storePassword")
                def releaseKeyAlias = System.getenv("ALSTEAD_ANDROID_KEY_ALIAS") ?: findProperty("alstead.release.keyAlias")
                def releaseKeyPassword = System.getenv("ALSTEAD_ANDROID_KEY_PASSWORD") ?: findProperty("alstead.release.keyPassword")
                if (!releaseStorePassword || !releaseKeyAlias || !releaseKeyPassword) {
                    throw new GradleException("Incomplete Android release signing configuration: set ALSTEAD_ANDROID_KEYSTORE_PASSWORD, ALSTEAD_ANDROID_KEY_ALIAS, and ALSTEAD_ANDROID_KEY_PASSWORD.")
                }
                storeFile file(releaseStorePath)
                storePassword releaseStorePassword
                keyAlias releaseKeyAlias
                keyPassword releaseKeyPassword
            } else if (gradle.startParameter.taskNames.any { it.toLowerCase().contains("release") } && System.getenv("ALSTEAD_ALLOW_DEBUG_RELEASE_SIGNING") != "1") {
                throw new GradleException("Refusing to sign Android release build with the debug keystore. Set ALSTEAD_ANDROID_KEYSTORE_PATH (or ALSTEAD_ALLOW_DEBUG_RELEASE_SIGNING=1 explicitly for local testing).")
            }
        }`;

const RELEASE_SIGNING_LINE =
  '            signingConfig = (System.getenv("ALSTEAD_ANDROID_KEYSTORE_PATH") || findProperty("alstead.release.storeFile")) ? signingConfigs.release : signingConfigs.debug';

/**
 * Adds an env-driven `signingConfigs.release` block to `android/app/build.gradle`
 * so `expo prebuild --clean` keeps release signing intact without storing any
 * keystore paths or credentials inside the repository.
 */
module.exports = function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    if (nextConfig.modResults.language !== "groovy") {
      return nextConfig;
    }

    let contents = nextConfig.modResults.contents;
    if (contents.includes(RELEASE_SIGNING_MARKER)) {
      return nextConfig;
    }

    const debugSigningPattern = /(signingConfigs\s*\{\s*\n\s*debug\s*\{[\s\S]*?\n\s*\})/;
    if (!debugSigningPattern.test(contents)) {
      throw new Error(
        "android/app/build.gradle is missing the expected signingConfigs.debug block.",
      );
    }

    contents = contents.replace(debugSigningPattern, `$1\n${RELEASE_SIGNING_CONFIG_BLOCK}`);

    const releaseSigningPattern =
      /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)(\s*signingConfig signingConfigs\.debug)/;
    if (!releaseSigningPattern.test(contents)) {
      throw new Error(
        "android/app/build.gradle is missing the expected buildTypes.release signingConfig line.",
      );
    }

    contents = contents.replace(releaseSigningPattern, `$1\n${RELEASE_SIGNING_LINE}`);

    nextConfig.modResults.contents = contents;
    return nextConfig;
  });
};
