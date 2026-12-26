import * as NodeChildProcess from "node:child_process";
import type { ExpoConfig } from "expo/config";

import { BRAND_ASSET_PATHS } from "../../scripts/lib/brand-assets.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";
import { APP_VARIANT_IDENTITY, type AppVariant } from "../../scripts/lib/mobile-app-identity.ts";
import {
  resolveAlsteadAuthConfig,
  verifiedRedirectFrom,
  verifiedRedirectNativeConfig,
} from "./src/features/cloud/AlsteadAuthConfig.ts";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);

const APP_VARIANT = resolveAppVariant(repoEnv.APP_VARIANT);
const isIosPersonalTeamBuild = repoEnv.ALSTEAD_IOS_PERSONAL_TEAM === "1";
const runtimeVersionPolicy =
  process.env.MOBILE_VERSION_POLICY ??
  (APP_VARIANT === "development" ? "appVersion" : "fingerprint");

const personalTeamBundleIdentifier = repoEnv.ALSTEAD_IOS_PERSONAL_TEAM_BUNDLE_ID?.trim();
const appleTeamId = repoEnv.ALSTEAD_APPLE_TEAM_ID?.trim() || undefined;
const alsteadEasProjectId = repoEnv.ALSTEAD_MOBILE_EAS_PROJECT_ID?.trim() || undefined;
const alsteadUpdatesUrl = alsteadEasProjectId
  ? `https://u.expo.dev/${alsteadEasProjectId}`
  : undefined;
const IOS_BUNDLE_IDENTIFIER_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

// Sign in with Alstead over a verified https redirect (Android App Links, iOS associated domains)
// instead of the variant's custom scheme, which any app can register. Unset keeps the scheme.
// Personal-team iOS builds cannot carry associated domains, so they keep the scheme too.
const alsteadIssuerOrigin = (() => {
  try {
    return repoEnv.ALSTEAD_AUTH_URL ? new URL(repoEnv.ALSTEAD_AUTH_URL).origin : null;
  } catch {
    return null;
  }
})();
const alsteadVerifiedRedirect = (() => {
  const raw = repoEnv.ALSTEAD_MOBILE_REDIRECT_URL?.trim();
  if (!raw || isIosPersonalTeamBuild) return null;
  try {
    if (!alsteadIssuerOrigin) throw new Error();
    return verifiedRedirectFrom(raw, alsteadIssuerOrigin);
  } catch {
    throw new Error(
      "ALSTEAD_MOBILE_REDIRECT_URL must be an https URL on the ALSTEAD_AUTH_URL origin with a plain path and no query, such as https://alstead.example.com/connect/callback/mobile.",
    );
  }
})();
const alsteadVerifiedRedirectNative = alsteadVerifiedRedirect
  ? verifiedRedirectNativeConfig(alsteadVerifiedRedirect)
  : null;

const fromRepoRoot = (relativePath: string) => `../../${relativePath}`;
// Android layers are rendered by scripts/export-android-icons.ts from the Icon Composer sources.
// The wordmark sits inside the adaptive safe zone; the variant artwork is a full-bleed background.
const androidAdaptiveForeground = "./assets/android-icon-foreground.png";

if (
  isIosPersonalTeamBuild &&
  (!personalTeamBundleIdentifier ||
    !IOS_BUNDLE_IDENTIFIER_PATTERN.test(personalTeamBundleIdentifier))
) {
  throw new Error(
    "ALSTEAD_IOS_PERSONAL_TEAM_BUNDLE_ID must be a reverse-DNS identifier such as com.example.alstead when ALSTEAD_IOS_PERSONAL_TEAM=1.",
  );
}

const DEVELOPMENT_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.developmentIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.developmentIconComposerProject),
  splashIcon: fromRepoRoot(BRAND_ASSET_PATHS.developmentIosIconPng),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#347FF8",
  androidAdaptiveBackgroundImage: "./assets/android-icon-background-dev.png",
  androidSplashIcon: "./assets/android-splash-icon-dev.png",
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#00639B",
} as const;

const PREVIEW_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.nightlyIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.nightlyIconComposerProject),
  splashIcon: fromRepoRoot(BRAND_ASSET_PATHS.nightlyIosIconPng),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#111533",
  androidAdaptiveBackgroundImage: "./assets/android-icon-background-nightly.png",
  androidSplashIcon: "./assets/android-splash-icon-nightly.png",
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#7565C7",
} as const;

const RELEASE_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIconComposerProject),
  splashIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIosIconPng),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#000000",
  androidAdaptiveBackgroundImage: undefined,
  androidSplashIcon: "./assets/android-splash-icon-prod.png",
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#FFFFFF",
} as const;

const VARIANT_CONFIG = {
  development: { ...APP_VARIANT_IDENTITY.development, assets: DEVELOPMENT_ASSETS },
  preview: { ...APP_VARIANT_IDENTITY.preview, assets: PREVIEW_ASSETS },
  production: { ...APP_VARIANT_IDENTITY.production, assets: RELEASE_ASSETS },
} as const;

function resolveAppVariant(value: string | undefined): AppVariant {
  switch (value) {
    case "development":
    case "preview":
    case "production":
      return value;
    default:
      return "production";
  }
}

const variant = VARIANT_CONFIG[APP_VARIANT];

/**
 * The root `.env` usually carries the web and desktop issuer. With only one of the issuer and the
 * mobile client ID the app would throw at launch, so a development build drops sign-in with a
 * warning and a preview or production build fails here, at build time.
 */
function resolveBuildStamp(): { readonly gitSha: string; readonly dirty: boolean } {
  try {
    const gitSha = NodeChildProcess.execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const porcelain = NodeChildProcess.execFileSync("git", ["status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { gitSha: gitSha || "unknown", dirty: porcelain.length > 0 };
  } catch {
    return { gitSha: "unknown", dirty: false };
  }
}

function resolveAlsteadBuildConfig() {
  const issuer = repoEnv.ALSTEAD_AUTH_URL?.trim() || null;
  const clientId = repoEnv.ALSTEAD_MOBILE_CLIENT_ID?.trim() || null;
  const relayUrl = repoEnv.ALSTEAD_RELAY_URL?.trim() || null;
  const allowNoCloud =
    repoEnv.ALSTEAD_MOBILE_ALLOW_NO_CLOUD === "1" ||
    process.env.ALSTEAD_MOBILE_ALLOW_NO_CLOUD === "1" ||
    process.env.VITEST === "true" ||
    process.env.NODE_ENV === "test";
  if (Boolean(issuer) !== Boolean(clientId)) {
    const message =
      "Mobile Sign in with Alstead needs both ALSTEAD_AUTH_URL and ALSTEAD_MOBILE_CLIENT_ID; only one is set.";
    if (APP_VARIANT !== "development") throw new Error(message);
    console.warn(message);
    return { issuer: null, clientId: null, redirectUri: null };
  }
  if ((!issuer || !clientId || !relayUrl) && APP_VARIANT === "production" && !allowNoCloud) {
    throw new Error(
      "Production mobile build requires ALSTEAD_AUTH_URL, ALSTEAD_MOBILE_CLIENT_ID, and ALSTEAD_RELAY_URL (Sign in with Alstead & Relay). Pass all three, or set ALSTEAD_MOBILE_ALLOW_NO_CLOUD=1 explicitly for direct-pairing builds.",
    );
  }
  const config = {
    issuer,
    clientId,
    redirectUri: `${variant.schemes[0]}://auth/callback`,
    ...(alsteadVerifiedRedirect ? { verifiedRedirectUri: alsteadVerifiedRedirect } : {}),
  };
  // The app runs the same check at launch; failing it here keeps a bad value out of a build.
  resolveAlsteadAuthConfig(config);
  return config;
}

const iosBundleIdentifier = isIosPersonalTeamBuild
  ? personalTeamBundleIdentifier!
  : variant.iosBundleIdentifier;

const ibmPlexFonts = {
  regular: "@expo-google-fonts/ibm-plex-sans/400Regular/IBMPlexSans_400Regular.ttf",
  medium: "@expo-google-fonts/ibm-plex-sans/500Medium/IBMPlexSans_500Medium.ttf",
  bold: "@expo-google-fonts/ibm-plex-sans/700Bold/IBMPlexSans_700Bold.ttf",
  monoRegular: "@expo-google-fonts/ibm-plex-mono/400Regular/IBMPlexMono_400Regular.ttf",
  monoMedium: "@expo-google-fonts/ibm-plex-mono/500Medium/IBMPlexMono_500Medium.ttf",
} as const;

const widgetsPlugin: NonNullable<ExpoConfig["plugins"]>[number] = [
  "expo-widgets",
  {
    bundleIdentifier: `${iosBundleIdentifier}.widgets`,
    groupIdentifier: `group.${iosBundleIdentifier}`,
    enablePushNotifications: true,
    // Agent activity can update many times an hour; without the
    // frequent-updates entitlement iOS throttles the update budget sooner.
    frequentUpdates: true,
    enableAndroid: true,
    widgets: [
      {
        name: "SubscriptionUsage",
        displayName: "Subscription usage",
        description: "Subscription quotas from your connected Workshop computers.",
        ios: {
          configuration: {
            title: "Subscription usage",
            description:
              "Both shows Session and Weekly when available. The Lock Screen shows the tightest selected limit.",
            parameters: {
              codexPeriod: {
                title: "Codex limits",
                type: "enum",
                default: "auto",
                values: [
                  { name: "Both", value: "auto" },
                  { name: "Session", value: "session" },
                  { name: "Weekly", value: "weekly" },
                ],
              },
              claudePeriod: {
                title: "Claude limits",
                type: "enum",
                default: "auto",
                values: [
                  { name: "Both", value: "auto" },
                  { name: "Session", value: "session" },
                  { name: "Weekly", value: "weekly" },
                ],
              },
            },
          },
          supportedFamilies: [
            "systemSmall",
            "systemMedium",
            "systemLarge",
            "systemExtraLarge",
            "accessoryRectangular",
          ],
        },
        android: {
          minWidth: 250,
          minHeight: 180,
          targetCellWidth: 4,
          targetCellHeight: 3,
          resizeMode: "both",
          // Embeds the layout in the APK so the widget renders before the app
          // has run once; the app replaces it with stored props on publish.
          initialLayout: "./src/widgets/SubscriptionUsage.android.tsx",
        },
      },
      {
        name: "AgentActivity",
        displayName: "Agent Activity",
        description: "Shows the current state of active Workshop agents.",
        // Live Activity companion; there is no Android presentation for it.
        android: null,
        ios: { supportedFamilies: ["systemSmall", "systemMedium", "accessoryRectangular"] },
      },
    ],
  },
];

const sharingPlugin: NonNullable<ExpoConfig["plugins"]>[number] = [
  "expo-sharing",
  {
    ios: {
      // Personal Teams cannot sign App Groups or extension targets. Keep the
      // reduced-capability local build usable while release builds expose the
      // real system share target.
      enabled: !isIosPersonalTeamBuild,
      extensionBundleIdentifier: `${iosBundleIdentifier}.sharing`,
      appGroupId: `group.${iosBundleIdentifier}`,
      activationRule: {
        supportsText: true,
        supportsWebUrlWithMaxCount: 1,
        supportsImageWithMaxCount: 8,
        supportsMovieWithMaxCount: 8,
        supportsFileWithMaxCount: 8,
      },
    },
    android: {
      enabled: true,
      singleShareMimeTypes: ["*/*"],
      multipleShareMimeTypes: ["*/*"],
    },
  },
];

// These aliases match the fonts' PostScript names on iOS. Register the same
// names on Android so React Native and the native composer use one set of
// family names without waiting for runtime font loading.

const config: ExpoConfig = {
  name: variant.appName,
  slug: "haven",
  platforms: ["ios", "android"],
  scheme: [...variant.schemes],
  version: "2.0.0",
  runtimeVersion: {
    // Development manifests resolve on every launch, so avoid fingerprint's
    // expensive native-project calculation there. Preview and production stay
    // fingerprinted so OTAs only reach binaries with matching native projects.
    policy: runtimeVersionPolicy,
  },
  orientation: "portrait",
  icon: variant.assets.appIcon,
  userInterfaceStyle: "automatic",
  // Over-the-air updates only come from an EAS project you own. Alstead ships
  // none by default; a hosted project URL here would pull remote JS into Alstead.
  updates: {
    enabled: Boolean(alsteadUpdatesUrl) && repoEnv.ALSTEAD_MOBILE_UPDATES_ENABLED !== "0",
    ...(alsteadUpdatesUrl ? { url: alsteadUpdatesUrl } : {}),
    checkAutomatically: "ON_LOAD",
    fallbackToCacheTimeout: 0,
  },
  ios: {
    icon: variant.assets.iosIcon,
    buildNumber: "2",
    supportsTablet: true,
    // Multitasking-capable iPad apps cannot rotate programmatically, so the
    // showcase capture build requires full screen (see infoPlist below).
    requireFullScreen: process.env.T3_SHOWCASE_CAPTURE_BUILD === "1",
    bundleIdentifier: iosBundleIdentifier,
    // Your Apple team signs device builds (ALSTEAD_APPLE_TEAM_ID). Simulator
    // builds need none. The only associated domains (applinks and
    // webcredentials) are for the optional verified Sign in with Alstead redirect.
    ...(appleTeamId ? { appleTeamId } : {}),
    ...(alsteadVerifiedRedirectNative
      ? { associatedDomains: alsteadVerifiedRedirectNative.iosAssociatedDomains }
      : {}),
    entitlements: {
      "keychain-access-groups": [`$(AppIdentifierPrefix)${variant.iosBundleIdentifier}`],
    },
    infoPlist: {
      UISupportedInterfaceOrientations: [
        "UIInterfaceOrientationPortrait",
        "UIInterfaceOrientationLandscapeLeft",
        "UIInterfaceOrientationLandscapeRight",
      ],
      NSAppTransportSecurity: {
        NSAllowsArbitraryLoads: true,
      },
      NSLocalNetworkUsageDescription:
        "Allow Alstead to connect to Workshop servers on your local network.",
      NSPhotoLibraryAddUsageDescription: "Allow Alstead to save images to your photo library.",
      // "Audio, AirPlay, and Picture in Picture": the browser screen's system
      // picture in picture needs it to start and to stay up outside the app.
      UIBackgroundModes: ["audio"],
      ITSAppUsesNonExemptEncryption: false,
      // The App Store screenshot harness rotates the iPad interface from
      // inside the app (CI denies osascript the Accessibility access that
      // Simulator menu scripting needs), and iPadOS ignores programmatic
      // orientation requests for multitasking-capable apps — so the capture
      // build opts out of multitasking and declares landscape support.
      ...(process.env.T3_SHOWCASE_CAPTURE_BUILD === "1"
        ? {
            "UISupportedInterfaceOrientations~ipad": [
              "UIInterfaceOrientationPortrait",
              "UIInterfaceOrientationPortraitUpsideDown",
              "UIInterfaceOrientationLandscapeLeft",
              "UIInterfaceOrientationLandscapeRight",
            ],
          }
        : {}),
    },
  },
  android: {
    icon: variant.assets.appIcon,
    package: variant.androidPackage,
    versionCode: 2,
    ...(repoEnv.ALSTEAD_ANDROID_GOOGLE_SERVICES_FILE
      ? { googleServicesFile: repoEnv.ALSTEAD_ANDROID_GOOGLE_SERVICES_FILE }
      : {}),
    adaptiveIcon: {
      backgroundColor: variant.assets.androidAdaptiveBackgroundColor,
      ...(variant.assets.androidAdaptiveBackgroundImage
        ? { backgroundImage: variant.assets.androidAdaptiveBackgroundImage }
        : {}),
      foregroundImage: variant.assets.androidAdaptiveForeground,
      monochromeImage: variant.assets.androidMonochromeIcon,
    },
    // Opts into OnBackInvokedCallback-based back dispatch (Android 13+).
    // JS back handling survives it via react-native's Android 16 shim plus
    // withAndroidPredictiveBackCompat on Android 13-15.
    predictiveBackGestureEnabled: true,
    // expo-sensors declares ACTIVITY_RECOGNITION for its pedometer (unused);
    // strip SYSTEM_ALERT_WINDOW from non-dev manifests so release APKs never request overlay access.
    blockedPermissions: [
      "android.permission.ACTIVITY_RECOGNITION",
      ...(APP_VARIANT !== "development" ? ["android.permission.SYSTEM_ALERT_WINDOW"] : []),
    ],
    ...(alsteadVerifiedRedirectNative
      ? { intentFilters: [alsteadVerifiedRedirectNative.androidIntentFilter] }
      : {}),
  },
  web: {
    favicon: variant.assets.appIcon,
  },
  plugins: [
    // Must stay first so its withXcodeProject mod runs AFTER expo-sharing and expo-widgets
    // to give each extension group a unique Info.plist PBXFileReference (required by Xcode 27+).
    "./plugins/withIosUniqueExtensionFileRefs.cjs",
    "expo-asset",
    [
      "expo-font",
      {
        ios: {
          fonts: [
            ibmPlexFonts.regular,
            ibmPlexFonts.medium,
            ibmPlexFonts.bold,
            ibmPlexFonts.monoRegular,
            ibmPlexFonts.monoMedium,
          ],
        },
        android: {
          fonts: [
            {
              fontFamily: "IBMPlexSans-Regular",
              fontDefinitions: [{ path: ibmPlexFonts.regular, weight: 400 }],
            },
            {
              fontFamily: "IBMPlexSans-Medium",
              fontDefinitions: [{ path: ibmPlexFonts.medium, weight: 500 }],
            },
            {
              fontFamily: "IBMPlexSans-Bold",
              fontDefinitions: [{ path: ibmPlexFonts.bold, weight: 700 }],
            },
            {
              fontFamily: "IBMPlexMono-Regular",
              fontDefinitions: [{ path: ibmPlexFonts.monoRegular, weight: 400 }],
            },
            {
              fontFamily: "IBMPlexMono-Medium",
              fontDefinitions: [{ path: ibmPlexFonts.monoMedium, weight: 500 }],
            },
          ],
        },
      },
    ],
    "expo-secure-store",
    "expo-sqlite",
    ...(isIosPersonalTeamBuild
      ? [sharingPlugin]
      : ["./plugins/withShareExtensionDisplayName.cjs", sharingPlugin]),
    [
      "expo-notifications",
      {
        icon: variant.assets.androidNotificationIcon,
        color: variant.assets.androidNotificationColor,
        mode: APP_VARIANT === "development" ? "development" : "production",
      },
    ],
    "expo-web-browser",
    [
      "expo-quick-actions",
      {
        // Adaptive launcher-shortcut icon; referenced by resource name from
        // the shortcut items set in src/features/shortcuts.
        androidIcons: {
          shortcut_icon: {
            foregroundImage: variant.assets.androidAdaptiveForeground,
            backgroundColor: variant.assets.androidAdaptiveBackgroundColor,
            ...(variant.assets.androidAdaptiveBackgroundImage
              ? { backgroundImage: variant.assets.androidAdaptiveBackgroundImage }
              : {}),
          },
        },
      },
    ],
    [
      "expo-audio",
      {
        microphonePermission: "Allow Alstead to use your microphone for voice input.",
        recordAudioAndroid: false,
        enableBackgroundPlayback: false,
        enableBackgroundRecording: false,
      },
    ],
    [
      "expo-camera",
      {
        cameraPermission: "Allow Alstead to access your camera so you can scan pairing QR codes.",
        microphonePermission: false,
        barcodeScannerEnabled: true,
        recordAudioAndroid: false,
      },
    ],
    ["expo-image-picker", { photosPermission: false, microphonePermission: false }],
    [
      "expo-splash-screen",
      {
        image: variant.assets.splashIcon,
        resizeMode: "contain",
        backgroundColor: "#ffffff",
        imageWidth: 220,
        dark: {
          image: variant.assets.splashIcon,
          backgroundColor: "#0a0a0a",
        },
        android: {
          // Android 12+ masks the splash icon to a circle over the central two thirds of
          // its 288dp canvas, so the iOS export's corners get cut. A full-canvas image of
          // the composed adaptive layers puts the wordmark in the same frame the launcher
          // icon uses.
          image: variant.assets.androidSplashIcon,
          imageWidth: 288,
          dark: { image: variant.assets.androidSplashIcon },
        },
      },
    ],
    [
      "expo-build-properties",
      {
        android: {
          // Keep the supported floor explicit and covered by native notification tests.
          minSdkVersion: 24,
          // kotlinx-io uses Kotlin 2.3's return-value checker annotation, while
          // SDK 58 builds with Kotlin 2.2. It has no runtime behavior.
          //
          // WorkManager 2.9 keeps InputMerger classes but not their constructors,
          // and R8 full mode no longer keeps a default constructor implicitly.
          // Without it no work request can start, so the Glance session behind
          // the widget never renders and it stays on "Loading widget". WorkManager
          // 2.10 ships this rule itself; drop it once the resolved version gets there.
          extraProguardRules: [
            "-dontwarn kotlin.MustUseReturnValues",
            "-keep class * extends androidx.work.InputMerger { <init>(); }",
          ].join("\n"),
        },
        ios: {
          deploymentTarget: "18.0",
          // AppCheckCore 11.3+ includes Swift and needs module maps for these Objective-C dependencies.
          extraPods: [
            { name: "GoogleUtilities", modular_headers: true },
            { name: "RecaptchaInterop", modular_headers: true },
          ],
        },
      },
    ],
    "./plugins/withIosCocoaPodsUuidCache.cjs",
    // Only the accelerometer is used (device viewer shake). Compile out the
    // pedometer so iOS needs no motion purpose string.
    ["expo-sensors", { motionPermission: false }],
    // Must be listed BEFORE expo-widgets: same-type mods run last-registered-
    // first, so registering earlier makes this plugin's mods run AFTER
    // expo-widgets' — its dangerous mod wipes ios/ExpoWidgetsTarget/ (which
    // would delete the asset catalog) and its xcodeproj mod creates the widget
    // target (which must exist before the compile phase can be attached).
    ...(!isIosPersonalTeamBuild ? ["./plugins/withWidgetLogoAsset.cjs", widgetsPlugin] : []),
    "./plugins/withAndroidCleartextTraffic.cjs",
    "./plugins/withAndroidGradleHeap.cjs",
    "./plugins/withAndroidInputBackground.cjs",
    "./plugins/withAndroidModernPopupMenu.cjs",
    "./plugins/withAndroidModernAlertDialog.cjs",
    "./plugins/withAndroidPredictiveBackCompat.cjs",
    "./plugins/withAndroidTabletOrientation.cjs",
    "./plugins/withAndroidFoldableContinuity.cjs",
    "./plugins/withAndroidReleaseSigning.cjs",
    "./plugins/withIosMultiWindowScenes.cjs",
    ...(isIosPersonalTeamBuild ? ["./plugins/withoutIosPersonalTeamCapabilities.cjs"] : []),
  ],
  extra: {
    // Sign in with Alstead (PKCE in the system browser). The redirect is the
    // verified https URL when set (iOS before 17.4 falls back), otherwise this
    // variant's own scheme, which the top-level `scheme` list registers on iOS
    // and as an Android intent filter. Unset issuer and client ID: no sign-in.
    alstead: resolveAlsteadBuildConfig(),
    appVariant: APP_VARIANT,
    buildStamp: resolveBuildStamp(),
    iosPersonalTeamBuild: isIosPersonalTeamBuild,
    relay: {
      url: repoEnv.ALSTEAD_RELAY_URL ?? null,
    },
    ...(alsteadEasProjectId ? { eas: { projectId: alsteadEasProjectId } } : {}),
  },
};

export default config;
