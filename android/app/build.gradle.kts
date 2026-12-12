plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.doanduy.duytai"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.doanduy.duytai"
        minSdk = 26
        targetSdk = 35
        versionCode = 70905
        versionName = "7.9.5"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        create("release") {
            val ksPath = System.getenv("DUYTAI_KEYSTORE_PATH") ?: "duytai-release.jks"
            val ksFile = file(ksPath)
            val ksPass = System.getenv("DUYTAI_KEYSTORE_PASSWORD")
            val kAlias = System.getenv("DUYTAI_KEY_ALIAS") ?: "duytai"
            val kPass = System.getenv("DUYTAI_KEY_PASSWORD") ?: ksPass
            if (ksFile.exists() && !ksPass.isNullOrBlank()) {
                storeFile = ksFile
                storePassword = ksPass
                keyAlias = kAlias
                keyPassword = kPass
            }
            enableV1Signing = true
            enableV2Signing = true
            enableV3Signing = true
            enableV4Signing = true
        }
    }

    buildTypes {
        debug {
        }
        release {
            val releaseSign = signingConfigs.getByName("release")
            signingConfig = if (releaseSign.storeFile != null) releaseSign else signingConfigs.getByName("debug")
            isMinifyEnabled = true
            isShrinkResources = true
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
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    testImplementation("junit:junit:4.13.2")
}
