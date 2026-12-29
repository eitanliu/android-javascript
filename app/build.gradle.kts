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
    sourceSets.getByName("androidTest").assets.directories.add("../js/examples/dsh/test/assets")
}

val nodeExecutable = rootProject.extra["nodeExecutable"] as File
val installPiAi = rootProject.tasks.named("installPiAi")
val piRoam = rootProject.layout.projectDirectory.dir("js/examples/pi-roam")
val dsh = rootProject.layout.projectDirectory.dir("js/examples/dsh")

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

abstract class UpdateAssets : Sync() {
    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty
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
    // 只提供设备编译所需的项目入口、依赖锁与许可。官方模块和编译产物由设备安装。
    val update = tasks.register<UpdateAssets>("prepare${variantName}UpdateAssets") {
        into(outputDirectory)
        into("pi-update") {
            from(piRoam.file("package-lock.json"), piRoam.file("../pi-ai/LICENSE.pi"), piRoam.file("../pi-ai/LICENSE.quickjs"))
            into("entries") {
                from(piRoam.file("android.mjs"), piRoam.file("server.mjs"), piRoam.file("mcp-origins.mjs"))
                from(piRoam.file("../pi-ai/endpoint.mjs"))
            }
        }
        into("dsh-install") {
            from(dsh.file("package-lock.json"), dsh.file("host.mjs"), dsh.file("compile.mjs"), dsh.file("android.patch.yml"))
        }
    }
    variant.sources.assets?.addGeneratedSourceDirectory(update, UpdateAssets::outputDirectory)
    variant.androidTest?.sources?.assets?.addGeneratedSourceDirectory(
        piAiAssets("${variantName}AndroidTest", "workspace", nodeExecutable, installPiAi),
        PiAiAssets::outputDirectory,
    )
}

val roamFixtures = layout.buildDirectory.dir("test-fixtures/roam")
val prepareRoamFixtures = tasks.register<Exec>("prepareRoamFixtures") {
    dependsOn(":installPiRoam")
    executable(nodeExecutable)
    workingDir(piRoam)
    inputs.files(
        piRoam.file("package-lock.json"), piRoam.file("prepare.mjs"),
        piRoam.file("server.mjs"), piRoam.file("android.mjs"), piRoam.file("mcp-origins.mjs"),
    )
    outputs.dir(roamFixtures)
    args("prepare.mjs", roamFixtures.get().asFile)
}

tasks.register<Exec>("testPiRoam") {
    dependsOn(prepareRoamFixtures, ":testJavaScript")
    workingDir(piRoam)
    executable(nodeExecutable)
    args("--test", "test/server.test.mjs", "test/mcp.test.mjs", "test/sdk.test.mjs")
    environment("ROAM_ASSETS", roamFixtures.get().asFile)
}

tasks.named("check").configure {
    dependsOn(":testPiAi", "testPiRoam", ":testDsh")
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
