plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Apply Google Services plugin only when google-services.json is present.
// This lets the APK compile for local alarm testing before Firebase is configured,
// and automatically activates FCM once google-services.json (or the GitHub secret) is added.
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
} else {
    logger.lifecycle("[LoginAutoAlarm] app/google-services.json not found — building without FCM plugin (alarm test mode).")
}

val ciVersionCode = (project.findProperty("appVersionCode") as String?)?.toIntOrNull() ?: 1
val ciVersionName = (project.findProperty("appVersionName") as String?)?.takeIf { it.isNotBlank() } ?: "1.0.1"

val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
val keystorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
val keyAliasEnv = System.getenv("ANDROID_KEY_ALIAS")
val keyPasswordEnv = System.getenv("ANDROID_KEY_PASSWORD")
val hasCustomKeystore = !keystorePath.isNullOrBlank() &&
    file(keystorePath).exists() &&
    !keystorePassword.isNullOrBlank() &&
    !keyAliasEnv.isNullOrBlank() &&
    !keyPasswordEnv.isNullOrBlank()

android {
    namespace = "com.loginauto.alarm"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.loginauto.alarm"
        minSdk = 24
        targetSdk = 35
        versionCode = ciVersionCode
        versionName = ciVersionName
    }

    if (hasCustomKeystore) {
        signingConfigs {
            create("persistent") {
                storeFile = file(keystorePath!!)
                storePassword = keystorePassword
                keyAlias = keyAliasEnv
                keyPassword = keyPasswordEnv
            }
        }
    }

    buildTypes {
        debug {
            if (hasCustomKeystore) {
                signingConfig = signingConfigs.getByName("persistent")
            }
        }
        release {
            isMinifyEnabled = false
            if (hasCustomKeystore) {
                signingConfig = signingConfigs.getByName("persistent")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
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
        viewBinding = true
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.constraintlayout:constraintlayout:2.2.0")
    implementation("androidx.recyclerview:recyclerview:1.3.2")

    // Firebase Cloud Messaging (BOM manages compatible versions)
    implementation(platform("com.google.firebase:firebase-bom:33.7.0"))
    implementation("com.google.firebase:firebase-messaging-ktx")
}
