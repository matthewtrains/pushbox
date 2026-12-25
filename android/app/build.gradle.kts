plugins { id("com.android.application") }

// CI passes the version and the signing key. The key must stay the same for ever: Android only
// installs an update over an app that was signed with the same one.
val keystore = providers.environmentVariable("ANDROID_KEYSTORE").orNull
val keystorePassword = providers.environmentVariable("ANDROID_KEYSTORE_PASSWORD").orNull

android {
    namespace = "io.github.matthewtrains.pushbox"
    compileSdk = 36
    defaultConfig {
        applicationId = "io.github.matthewtrains.pushbox"
        minSdk = 29
        targetSdk = 36
        versionCode = providers.gradleProperty("appVersionCode").orNull?.toInt() ?: 1
        versionName = providers.gradleProperty("appVersionName").orNull ?: "dev"
    }
    signingConfigs {
        if (keystore != null) create("release") {
            storeFile = file(keystore)
            storePassword = keystorePassword
            keyAlias = "pushbox"
            keyPassword = keystorePassword
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies { implementation("com.squareup.okhttp3:okhttp:5.3.2") }
