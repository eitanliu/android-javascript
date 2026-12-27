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
    @get:Inject
    abstract val fileSystem: FileSystemOperations

    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    override fun exec() {
        // 仪器测试按目录枚举脚本，重建前先移除本任务生成的旧文件，避免已迁移的契约重复执行。
        fileSystem.delete { delete(outputDirectory) }
        args("test/android-assets.mjs", outputDirectory.get().asFile)
        super.exec()
    }
}

val nodeExecutable = rootProject.extra["nodeExecutable"] as File
val js = rootProject.layout.projectDirectory.dir("js")
val installPiAi = rootProject.tasks.named("installPiAi")

androidComponents.onVariants { variant ->
    val variantName = variant.name.replaceFirstChar { it.uppercase() }
    val bundle = tasks.register<BundleJavaScript>("bundle${variantName}JavaScript") {
        dependsOn(":installJavaScript")
        executable(nodeExecutable)
        moduleName.set(project.name)
        workingDir(js)
        inputs.property("nodeVersion", libs.versions.nodejs)
        inputs.files(js.file("package-lock.json"), js.file("build.mjs"))
        inputs.dir(js.dir("src"))
        inputs.dir(js.dir("licenses"))
    }
    variant.sources.assets?.addGeneratedSourceDirectory(bundle, BundleJavaScript::outputDirectory)

    val androidTest = variant.androidTest ?: return@onVariants
    androidTest.androidResources.ignoreAssetsPatterns.set(npmAssetExcludes)
    val assets = androidTest.sources.assets ?: return@onVariants
    assets.addGeneratedSourceDirectory(
        piAiAssets(variantName, "test", nodeExecutable, installPiAi),
        PiAiAssets::outputDirectory,
    )

    val fixtures = tasks.register<NpmTestAssets>("prepare${variantName}NpmTestAssets") {
        dependsOn(":installJavaScript")
        executable(nodeExecutable)
        workingDir(js)
        inputs.property("nodeVersion", libs.versions.nodejs)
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
            js.file("test/audit/fetch-diagnostics.cjs"),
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

tasks.named("check").configure {
    dependsOn(":testJavaScript")
}
