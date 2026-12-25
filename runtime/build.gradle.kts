plugins {
    alias(libs.plugins.android.library)
}

android {
    namespace = "com.eitanliu.javascript"
    ndkVersion = libs.versions.androidNdk.get()
    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = libs.versions.cmake.get()
        }
    }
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

dependencies {
    implementation(libs.androidx.annotation)
    implementation(libs.androidx.webkit)
    implementation(libs.androidx.javascriptengine)
    implementation(libs.coroutines.android)
    implementation(libs.androidx.concurrent)
    implementation(libs.okhttp)
    api(libs.serialization.json)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.okhttp.tls)
}

abstract class NpmTestAssets : Exec() {
    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    override fun exec() {
        commandLine("node", "test/android-assets.mjs", outputDirectory.get().asFile)
        super.exec()
    }
}

// 目标版本影响运行库内的兼容信息以及测试基线。切换构建用 Node.js 时重新生成两者。
val nodeRelease = providers.exec {
    commandLine("node", "-p", "JSON.stringify([process.version, process.release])")
}.standardOutput.asText

androidComponents.onVariants { variant ->
    val assets = variant.androidTest?.sources?.assets ?: return@onVariants
    val js = rootProject.layout.projectDirectory.dir("js")
    val variantName = variant.name.replaceFirstChar { it.uppercase() }
    val fixtures = tasks.register<NpmTestAssets>("prepare${variantName}NpmTestAssets") {
        dependsOn(":installJavaScript")
        workingDir(js)
        inputs.property("nodeRelease", nodeRelease)
        inputs.dir(js.dir("test/contracts"))
        inputs.dir(js.dir("test/host-contracts"))
        inputs.dir(js.dir("test/process-exit"))
        inputs.files(
            js.file("package-lock.json"),
            js.file("bundle.mjs"),
            js.file("test/android-assets.mjs"),
            js.file("test/npm-project.mjs"),
            js.file("test/entry.ts"),
            js.file("test/audit/snapshot.cjs"),
            js.file("test/audit/release.cjs"),
            js.file("test/audit/addon.cjs"),
            js.file("test/audit/histograms.cjs"),
            js.file("test/audit/http-exchange.cjs"),
            js.file("test/audit/http-stream.cjs"),
            js.file("test/audit/http-upload.cjs"),
            js.file("test/audit/fetch-failures.cjs"),
            js.file("test/audit/fetch-encoding.cjs"),
            js.file("test/audit/dns-wire.cjs"),
            js.file("test/audit/tls-export.cjs"),
            js.file("test/audit/tls-identity.cjs"),
            js.file("test/audit/tls-resume.cjs"),
            js.file("test/audit/process-control.cjs"),
            js.file("test/audit/supplement.cjs"),
            js.file("test/audit/module-sync.cjs"),
            js.file("test/audit/workspace.cjs"),
            js.file("test/audit/key-exchange.cjs"),
            js.file("test/audit/rsa.cjs"),
            js.file("test/audit/rsa-fixture.cjs"),
            js.file("src/digests.mjs"),
        )
    }
    assets.addGeneratedSourceDirectory(fixtures, NpmTestAssets::outputDirectory)
}

tasks.withType<Exec>().matching { it.name.startsWith("bundle") && it.name.endsWith("JavaScript") }.configureEach {
    inputs.property("nodeRelease", nodeRelease)
    inputs.dir(rootProject.layout.projectDirectory.dir("js/licenses"))
}
