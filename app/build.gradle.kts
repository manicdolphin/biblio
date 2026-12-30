plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.manicdolphin.biblio"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.manicdolphin.biblio"
        minSdk = 30
        targetSdk = 34
        versionCode = 14
        versionName = "1.13"
    }
    // Fixed key so each new build installs as an update.
    signingConfigs {
        create("editor") {
            storeFile = file("biblio.keystore")
            storePassword = "biblio"
            keyAlias = "biblio"
            keyPassword = "biblio"
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("editor")
        }
        debug { signingConfig = signingConfigs.getByName("editor") }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
}
