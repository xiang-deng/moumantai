plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
    id("com.squareup.wire")
    id("com.diffplug.spotless")
}

android {
    namespace = "com.moumantai.glasses"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.moumantai.glasses"
        minSdk = 28
        // YodaOS-Sprite runs Android 12 (API 32, Go / low-RAM).
        targetSdk = 32
        versionCode = 2
        versionName = "0.2.1"

        // Optional build-time default host URL (pass `-PhostUrl=ws://<lan-ip>:3000`
        // for cable-free sideload builds; keeps LAN IPs out of git).
        val defaultHostUrl = providers.gradleProperty("hostUrl").getOrElse("ws://10.0.2.2:3000")
        buildConfigField("String", "DEFAULT_HOST_URL", "\"$defaultHostUrl\"")

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        create("release") {
            val ksPath = System.getenv("MOUMANTAI_KEYSTORE_PATH")
                ?: providers.gradleProperty("moumantai.keystorePath").orNull
            if (!ksPath.isNullOrBlank()) {
                storeFile = file(ksPath)
                storePassword = System.getenv("MOUMANTAI_KEYSTORE_PASSWORD")
                    ?: providers.gradleProperty("moumantai.keystorePassword").orNull
                keyAlias = System.getenv("MOUMANTAI_KEY_ALIAS")
                    ?: providers.gradleProperty("moumantai.keyAlias").orNull
                keyPassword = System.getenv("MOUMANTAI_KEY_PASSWORD")
                    ?: providers.gradleProperty("moumantai.keyPassword").orNull
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            val releaseSigning = signingConfigs.getByName("release")
            if (releaseSigning.storeFile != null) {
                signingConfig = releaseSigning
            }
        }
    }

    lint {
        // YodaOS-Sprite runs Android 12 Go (API 32) and this APK is sideloaded via ADB, not distributed on Google Play.
        disable += "ExpiredTargetSdkVersion"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }

    kotlinOptions {
        jvmTarget = "11"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    // Pull shared hand-written Kotlin (BinaryFrame, AudioPlayer, etc.) and
    // design-system codegen (DesignSystem.kt) from the cross-language SSOT.
    sourceSets {
        getByName("main") {
            java.srcDir(rootProject.file("../../shared/protocol/kotlin"))
            java.srcDir(rootProject.file("../../shared/protocol/design-system/generated"))
        }
    }
}

// ---------------------------------------------------------------------------
// Wire — generate Kotlin bindings from the shared .proto SSOT
// ---------------------------------------------------------------------------
wire {
    sourcePath {
        srcDir(rootProject.file("../../shared/protocol/proto"))
    }
    kotlin {
        out = providers.gradleProperty("wireOut").getOrElse("${projectDir}/src/main/java")
        android = true
    }
}

// ---------------------------------------------------------------------------
// Spotless — ktlint formatting (Orchestrated by `task rokid-glasses:format`)
// ---------------------------------------------------------------------------
spotless {
    kotlin {
        target("src/**/*.kt")
        targetExclude("**/com/moumantai/protocol/**", "**/generated/**")
        ktlint().editorConfigOverride(
            mapOf(
                "ktlint_standard_function-naming" to "disabled",
                "ktlint_standard_backing-property-naming" to "disabled",
                "ktlint_standard_no-consecutive-comments" to "disabled",
                "ktlint_standard_no-empty-file" to "disabled",
            ),
        )
    }
}

dependencies {
    // Kotlin
    implementation("org.jetbrains.kotlin:kotlin-stdlib:2.0.21")

    // Lean Compose stack (pure-black monochrome green HUD; avoids heavy icon packs / image loaders)
    implementation(platform("androidx.compose:compose-bom:2024.10.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.ui:ui-tooling-preview")
    debugImplementation("androidx.compose.ui:ui-tooling")

    // AndroidX core + lifecycle
    implementation("androidx.core:core-ktx:1.12.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.7.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.7.0")
    implementation("androidx.activity:activity-compose:1.8.2")

    // Networking + Wire protobuf + settings persistence
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    implementation("com.squareup.wire:wire-runtime:5.1.0")
    implementation("androidx.datastore:datastore-preferences:1.1.1")

    // Unit testing
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.7.3")
}

tasks.matching { it.name.startsWith("spotless") }.configureEach {
    mustRunAfter(tasks.matching { it.name.contains("Protos") })
}
