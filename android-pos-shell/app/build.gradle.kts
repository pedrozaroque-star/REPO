plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.tacosgavilan.pos"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.tacosgavilan.pos"
        minSdk = 26
        targetSdk = 34
        versionCode = 10
        versionName = "1.3.5"

        buildConfigField("String", "DEFAULT_LOCAL_BASE", "\"http://192.168.0.204:3000\"")
        buildConfigField("String", "DEFAULT_CLOUD_BASE", "\"https://tacosgavilan.vercel.app\"")
        buildConfigField("String", "DEFAULT_LOCAL_URL", "\"http://192.168.0.204:3000/gavilan-pos/terminal?station=caja_1&store=14\"")
        buildConfigField("String", "DEFAULT_CLOUD_URL", "\"https://tacosgavilan.vercel.app/gavilan-pos/terminal?station=caja_1&store=14\"")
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
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.11.0")
    testImplementation("junit:junit:4.13.2")
}
