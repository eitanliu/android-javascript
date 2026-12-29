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
    packaging.jniLibs {
        useLegacyPackaging = true
        keepDebugSymbols.add("**/libandroid_esbuild.so")
    }
    sourceSets.getByName("androidTest").assets.directories.add("../js/examples/pi-roam/test/assets")
}

val nodeExecutable = rootProject.extra["nodeExecutable"] as File
val installPiAi = rootProject.tasks.named("installPiAi")
val piRoam = rootProject.layout.projectDirectory.dir("js/examples/pi-roam")

abstract class NodeToolsAssets : DefaultTask() {
    @get:InputDirectory
    abstract val semver: DirectoryProperty

    @get:InputDirectory
    abstract val esbuild: DirectoryProperty

    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @get:Inject
    abstract val fileSystem: FileSystemOperations

    @TaskAction
    fun prepare() {
        fileSystem.sync {
            from(semver) {
                include("**/*.js", "package.json", "LICENSE")
                into("node-tools/node_modules/semver")
            }
            from(esbuild) {
                include("lib/main.js", "bin/esbuild", "package.json", "LICENSE.md")
                into("esbuild-service")
            }
            into(outputDirectory)
        }
    }
}

abstract class EsbuildNative : Exec() {
    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    override fun exec() {
        args("examples/esbuild/prepare.mjs", outputDirectory.get().asFile)
        super.exec()
    }
}

abstract class RoamAssets : Exec() {
    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    override fun exec() {
        args("prepare.mjs", outputDirectory.get().asFile)
        super.exec()
    }
}

androidComponents.onVariants { variant ->
    variant.androidResources.ignoreAssetsPatterns.set(npmAssetExcludes)
    val variantName = variant.name.replaceFirstChar { it.uppercase() }
    val tools = tasks.register<NodeToolsAssets>("prepare${variantName}NodeTools") {
        dependsOn(":installJavaScript")
        semver.set(rootProject.layout.projectDirectory.dir("js/node_modules/semver"))
        esbuild.set(rootProject.layout.projectDirectory.dir("js/node_modules/esbuild"))
    }
    variant.sources.assets?.addGeneratedSourceDirectory(tools, NodeToolsAssets::outputDirectory)
    val nativeTool = tasks.register<EsbuildNative>("prepare${variantName}EsbuildNative") {
        dependsOn(":installJavaScript")
        val js = rootProject.layout.projectDirectory.dir("js")
        executable(nodeExecutable)
        workingDir(js)
        inputs.files(js.file("examples/esbuild/prepare.mjs"), js.file("package-lock.json"), js.file("node_modules/esbuild/package.json"))
    }
    variant.sources.jniLibs?.addGeneratedSourceDirectory(nativeTool, EsbuildNative::outputDirectory)
    val bundle = piAiAssets(variantName, "sample", nodeExecutable, installPiAi)
    variant.sources.assets?.addGeneratedSourceDirectory(bundle, PiAiAssets::outputDirectory)
    val roam = tasks.register<RoamAssets>("prepare${variantName}PiRoamAssets") {
        dependsOn(":installPiRoam")
        executable(nodeExecutable)
        workingDir(piRoam)
        inputs.files(
            piRoam.file("package-lock.json"), piRoam.file("prepare.mjs"),
            piRoam.file("server.mjs"), piRoam.file("android.mjs"),
            piRoam.file("mcp-origins.mjs"),
            piRoam.file("../pi-ai/endpoint.mjs"),
            piRoam.file("../pi-ai/LICENSE.pi"), piRoam.file("../pi-ai/LICENSE.quickjs"),
        )
    }
    variant.sources.assets?.addGeneratedSourceDirectory(roam, RoamAssets::outputDirectory)
    if (variant.name == "debug") {
        tasks.register<Exec>("testPiRoam") {
            dependsOn(roam, ":testJavaScript")
            workingDir(piRoam)
            executable(nodeExecutable)
            args("--test", "test/server.test.mjs", "test/mcp.test.mjs", "test/sdk.test.mjs")
            environment("ROAM_ASSETS", roam.get().outputDirectory.get().asFile)
        }
    }
}

tasks.named("check").configure {
    dependsOn(":testPiAi", "testPiRoam")
}

dependencies {
    implementation(project(":gecko"))
    implementation(project(":runtime"))
    implementation(project(":webview"))
    implementation(libs.coroutines.android)
    implementation(libs.okhttp)
    implementation(libs.commons.compress)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.tooling.preview)
    debugImplementation(libs.androidx.compose.ui.tooling)
    implementation(libs.androidx.compose.material3)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
}
