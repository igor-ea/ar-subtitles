import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The keys already in the repo's .env become the app's defaults, so they do
// not have to be typed on a phone keyboard. They end up inside the APK: keep
// the APK to yourself. Settings in the app override them.
val env = Properties().apply {
    val file = rootProject.file("../.env")
    if (file.exists()) {
        file.forEachLine { raw ->
            val line = raw.trim()
            if (line.isEmpty() || line.startsWith("#") || "=" !in line) return@forEachLine
            val (key, value) = line.split("=", limit = 2)
            setProperty(key.trim(), value.trim().removeSurrounding("\"").removeSurrounding("'"))
        }
    }
}

fun envString(key: String): String =
    "\"" + (env.getProperty(key) ?: "").replace("\\", "\\\\").replace("\"", "\\\"") + "\""

android {
    namespace = "dev.arglasses"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.arglasses"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1"
        // Only 64-bit ARM: every phone this will run on, and ML Kit's native
        // translation libraries for the other three ABIs tripled the APK.
        ndk { abiFilters += "arm64-v8a" }
        buildConfigField("String", "DEEPGRAM_KEY", envString("DEEPGRAM_API_KEY"))
        buildConfigField("String", "ANTHROPIC_KEY", envString("ANTHROPIC_API_KEY"))
        buildConfigField("String", "GOOGLE_KEY", envString("GOOGLE_TRANSLATE_API_KEY"))
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.9.0")
    // Google's on-device translation models.
    implementation("com.google.mlkit:translate:17.0.3")
}
