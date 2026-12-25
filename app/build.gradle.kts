plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose.compiler)
}

android {
    namespace = "com.eitanliu.javascript.sample"
    compileSdk {
        version = release(37) {
            minorApiLevel = 1
        }
    }
    defaultConfig {
        applicationId = "com.eitanliu.javascript.sample"
        minSdk = 26
        targetSdk = 37
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        versionCode = 1
        versionName = "1.0"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        buildConfig = true
        compose = true
    }
}

val nodeExecutable = rootProject.extra["nodeExecutable"] as File
val installPiAi = rootProject.tasks.named("installPiAi")

androidComponents.onVariants { variant ->
    variant.androidResources.ignoreAssetsPatterns.set(npmAssetExcludes)
    val variantName = variant.name.replaceFirstChar { it.uppercase() }
    val bundle = piAiAssets(variantName, "sample", nodeExecutable, installPiAi)
    variant.sources.assets?.addGeneratedSourceDirectory(bundle, PiAiAssets::outputDirectory)
}

tasks.named("check").configure {
    dependsOn(":testPiAi")
}

dependencies {
    implementation(project(":gecko"))
    implementation(project(":runtime"))
    implementation(project(":webview"))
    implementation(libs.coroutines.android)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.tooling.preview)
    debugImplementation(libs.androidx.compose.ui.tooling)
    implementation(libs.androidx.compose.material3)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
}
