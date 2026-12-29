version = "5.1.0"

plugins {
    id("com.android.library")
}

android {
    namespace = "eu.davidea.flexibleadapter"
    compileSdk = 36

    defaultConfig {
        minSdk = 26
        buildConfigField("String", "VERSION_NAME", "\"5.1.0\"")
    }

    buildFeatures {
        buildConfig = true
    }

    lint {
        abortOnError = false
    }
}

dependencies {
    implementation("androidx.recyclerview:recyclerview:1.3.2")
}
