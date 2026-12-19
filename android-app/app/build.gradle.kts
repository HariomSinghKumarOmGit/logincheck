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

android {
    namespace = "com.loginauto.alarm"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.loginauto.alarm"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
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
