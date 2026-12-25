plugins {
    alias(libs.plugins.android.library)
}

android {
    namespace = "com.eitanliu.javascript.webview"
    compileSdk {
        version = release(37) {
            minorApiLevel = 1
        }
    }
    defaultConfig {
        minSdk = 26
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

val nodeExecutable = rootProject.extra["nodeExecutable"] as File
val js = rootProject.layout.projectDirectory.dir("js")

androidComponents.onVariants { variant ->
    val variantName = variant.name.replaceFirstChar { it.uppercase() }
    val bundle = tasks.register<BundleJavaScript>("bundle${variantName}JavaScript") {
        dependsOn(":installJavaScript")
        executable(nodeExecutable)
        moduleName.set(project.name)
        workingDir(js)
        inputs.files(js.file("package-lock.json"), js.file("build.mjs"))
        inputs.dir(js.dir("src"))
    }
    variant.sources.assets?.addGeneratedSourceDirectory(bundle, BundleJavaScript::outputDirectory)
}

tasks.named("check").configure {
    dependsOn(":testJavaScript")
}

dependencies {
    implementation(libs.androidx.webkit)
    implementation(libs.coroutines.android)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
}
