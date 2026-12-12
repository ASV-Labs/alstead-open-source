import org.gradle.api.GradleException

plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
  id("org.jetbrains.kotlin.plugin.compose")
}

val explicitAppId = providers.gradleProperty("alsteadApplicationId")
  .orNull
  ?.trim()
  ?.takeIf { it.isNotEmpty() }

// Wear OS Data Layer requires the watch APK and phone APK to share BOTH the same
// applicationId AND the same signing certificate.
// - `release` defaults cleanly to `com.asaltyvet.alstead` (no `.preview`) and REQUIRES
//   explicit release signing environment variables (never silently signed with debug.keystore).
// - `preview` / `debug` are for local sideloading and reuse the phone app's debug keystore
//   when present so local pairing works out of the box.
val phoneDebugKeystore = file("../../mobile/android/app/debug.keystore")

val releaseKeystorePath = providers.environmentVariable("ALSTEAD_WEAR_KEYSTORE_PATH")
  .orNull
  ?.trim()
  ?.takeIf { it.isNotEmpty() }
val releaseKeystorePassword = providers.environmentVariable("ALSTEAD_WEAR_KEYSTORE_PASSWORD")
  .orNull
  ?.takeIf { it.isNotEmpty() }
val releaseKeyAlias = providers.environmentVariable("ALSTEAD_WEAR_KEY_ALIAS")
  .orNull
  ?.trim()
  ?.takeIf { it.isNotEmpty() }
val releaseKeyPassword = providers.environmentVariable("ALSTEAD_WEAR_KEY_PASSWORD")
  .orNull
  ?.takeIf { it.isNotEmpty() }

val missingReleaseSigningVars = buildList {
  if (releaseKeystorePath == null) add("ALSTEAD_WEAR_KEYSTORE_PATH")
  if (releaseKeystorePassword == null) add("ALSTEAD_WEAR_KEYSTORE_PASSWORD")
  if (releaseKeyAlias == null) add("ALSTEAD_WEAR_KEY_ALIAS")
  if (releaseKeyPassword == null) add("ALSTEAD_WEAR_KEY_PASSWORD")
}
val hasAllReleaseSigningEnv = missingReleaseSigningVars.isEmpty()

fun verifyReleaseSigningOrThrow() {
  if (missingReleaseSigningVars.isNotEmpty()) {
    throw GradleException(
      "Refusing to build a Wear OS release artifact without explicit release signing credentials. " +
        "Missing environment variables: ${missingReleaseSigningVars.joinToString(", ")}. " +
        "Never sign release builds with debug.keystore; use the 'preview' or 'debug' buildType for local sideloading."
    )
  }
  val keystoreFile = file(releaseKeystorePath!!)
  if (!keystoreFile.isFile) {
    throw GradleException(
      "ALSTEAD_WEAR_KEYSTORE_PATH does not point to an existing keystore file: $releaseKeystorePath"
    )
  }
}

val isReleaseBuildRequested = gradle.startParameter.taskNames.any { task ->
  val simpleName = task.substringAfterLast(':')
  (simpleName.contains("Release", ignoreCase = false) ||
    simpleName.equals("release", ignoreCase = true)) &&
    !simpleName.contains("Test", ignoreCase = false) &&
    !simpleName.contains("Preview", ignoreCase = false)
}
if (isReleaseBuildRequested) {
  verifyReleaseSigningOrThrow()
}

android {
  namespace = "com.asaltyvet.alstead.wear"
  compileSdk = 35

  defaultConfig {
    applicationId = explicitAppId ?: "com.asaltyvet.alstead"
    minSdk = 30
    targetSdk = 35
    versionCode = 4
    versionName = "2.2.1"
  }

  signingConfigs {
    create("alsteadSharedDebug") {
      if (phoneDebugKeystore.exists()) {
        storeFile = phoneDebugKeystore
        storePassword = "android"
        keyAlias = "androiddebugkey"
        keyPassword = "android"
      }
    }
    if (hasAllReleaseSigningEnv) {
      create("release") {
        storeFile = file(releaseKeystorePath!!)
        storePassword = releaseKeystorePassword!!
        keyAlias = releaseKeyAlias!!
        keyPassword = releaseKeyPassword!!
      }
    }
  }

  buildTypes {
    release {
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(
        getDefaultProguardFile("proguard-android-optimize.txt"),
        "proguard-rules.pro"
      )
      // Fail closed: never fall back to debug.keystore for release builds.
      signingConfig = if (hasAllReleaseSigningEnv) {
        signingConfigs.getByName("release")
      } else {
        null
      }
    }
    create("preview") {
      initWith(getByName("release"))
      matchingFallbacks += listOf("release", "debug")
      if (explicitAppId == null) {
        applicationIdSuffix = ".preview"
      }
      signingConfig = if (phoneDebugKeystore.exists()) {
        signingConfigs.getByName("alsteadSharedDebug")
      } else {
        signingConfigs.getByName("debug")
      }
    }
    debug {
      if (explicitAppId == null) {
        applicationIdSuffix = ".dev"
      }
      if (phoneDebugKeystore.exists()) {
        signingConfig = signingConfigs.getByName("alsteadSharedDebug")
      }
    }
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  kotlinOptions {
    jvmTarget = "17"
  }
  buildFeatures {
    compose = true
  }
}

// Guard composite builds (e.g. `./gradlew build`) that invoke release packaging indirectly.
tasks.configureEach {
  if (
    name == "assembleRelease" ||
    name == "bundleRelease" ||
    name == "packageRelease" ||
    name == "installRelease"
  ) {
    doFirst {
      verifyReleaseSigningOrThrow()
    }
  }
}

dependencies {
  implementation("androidx.core:core-ktx:1.15.0")
  implementation("androidx.fragment:fragment-ktx:1.8.6")
  implementation("androidx.activity:activity-compose:1.10.1")
  implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
  implementation("androidx.wear.compose:compose-foundation:1.4.1")
  implementation("androidx.wear.compose:compose-material:1.4.1")
  implementation("androidx.compose.ui:ui:1.7.8")
  implementation("androidx.compose.ui:ui-tooling-preview:1.7.8")
  implementation("androidx.wear.tiles:tiles:1.4.1")
  implementation("androidx.wear.protolayout:protolayout:1.2.1")
  implementation("androidx.wear.protolayout:protolayout-material:1.2.1")
  implementation("androidx.wear.watchface:watchface-complications-data-source-ktx:1.2.1")
  implementation("com.google.android.gms:play-services-wearable:19.0.0")
  implementation("com.google.guava:guava:33.3.1-android")
  implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
  implementation("org.jetbrains.kotlinx:kotlinx-coroutines-guava:1.9.0")
  implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.9.0")

  testImplementation("junit:junit:4.13.2")
  testImplementation("org.json:json:20240303")
}
