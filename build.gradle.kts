buildscript {
    dependencies {
        classpath(libs.android.shortcut.gradle)
        classpath("com.android.tools.build:gradle:8.9.1")
    }
}

plugins {
    alias(kotlinx.plugins.serialization) apply false
    alias(libs.plugins.aboutLibraries) apply false
    alias(libs.plugins.moko) apply false
    alias(libs.plugins.sqldelight) apply false
    id("com.chaquo.python") version "17.2.0" apply false
}

tasks.register<Delete>("clean") {
    delete(rootProject.layout.buildDirectory)
}
