import com.android.build.api.dsl.LibraryExtension
import com.android.build.api.variant.ApplicationAndroidComponentsExtension
import com.android.build.api.variant.LibraryAndroidComponentsExtension
import com.github.gradle.node.npm.task.NpmTask

plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.android.library) apply false
    alias(libs.plugins.compose.compiler) apply false
    alias(libs.plugins.node)
}

val jitpackNode = providers.environmentVariable("JITPACK_NODE").orNull
node {
    version.set(libs.versions.nodejs)
    download.set(jitpackNode == null)
    // 下载仓库统一在 settings.gradle.kts 中声明。
    distBaseUrl.unset()
    nodeProjectDir.set(layout.projectDirectory.dir("js"))
}

val nodeCommand = if (node.resolvedPlatform.get().isWindows()) "node.exe" else "bin/node"
val nodeExecutable = jitpackNode?.let { file(it) } ?: node.resolvedNodeDir.get().file(nodeCommand).asFile
extra.set("nodeExecutable", nodeExecutable)

tasks.withType<NpmTask>().configureEach {
    inputs.property("nodeVersion", libs.versions.nodejs)
}

val installJavaScript = tasks.register<NpmTask>("installJavaScript") {
    inputs.files("js/package.json", "js/package-lock.json")
    outputs.dir("js/node_modules")
    npmCommand.set(listOf("ci", "--ignore-scripts", "--no-audit", "--no-fund"))
}

val testJavaScript = tasks.register<NpmTask>("testJavaScript") {
    dependsOn(installJavaScript)
    npmCommand.set(listOf("test"))
}

val piAi = layout.projectDirectory.dir("js/examples/pi-ai")
val installPiAi = tasks.register<NpmTask>("installPiAi") {
    workingDir.set(piAi.asFile)
    inputs.files(piAi.file("package.json"), piAi.file("package-lock.json"))
    outputs.dir(piAi.dir("node_modules"))
    npmCommand.set(listOf("ci", "--ignore-scripts", "--no-audit", "--no-fund"))
}

val testPiAi = tasks.register<NpmTask>("testPiAi") {
    dependsOn(installPiAi, testJavaScript)
    workingDir.set(piAi.asFile)
    npmCommand.set(listOf("test"))
}

abstract class PiAiAssets : Exec() {
    @get:Input
    abstract val profile: Property<String>

    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    override fun exec() {
        args("prepare.mjs", outputDirectory.get().asFile, profile.get())
        super.exec()
    }
}

fun Project.piAiAssets(variantName: String, target: String) =
    tasks.register<PiAiAssets>("prepare${variantName}PiAiAssets") {
        dependsOn(installPiAi)
        executable(nodeExecutable)
        workingDir(piAi)
        profile.set(target)
        inputs.files(
            piAi.file("package-lock.json"),
            piAi.file("prepare.mjs"),
            piAi.file("lookup.mjs"),
            piAi.file("quick-start.mjs"),
            piAi.file("chat.mjs"),
            piAi.file("durable.mjs"),
            piAi.file("durable-chat.mjs"),
            piAi.file("codemode.mjs"),
            piAi.file("isolated.mjs"),
            piAi.file("codemode-worker.mjs"),
            piAi.file("recovery.mjs"),
            piAi.file("LICENSE.pi"),
            piAi.file("LICENSE.quickjs"),
        )
        if (target == "test") inputs.dir(piAi.dir("test"))
    }

abstract class BundleJavaScript : Exec() {
    @get:Inject
    abstract val fileSystem: FileSystemOperations

    @get:Input
    abstract val moduleName: Property<String>

    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    override fun exec() {
        // 每个变体独占此生成目录，重新打包时移除已改名或删除的资源。
        fileSystem.delete { delete(outputDirectory) }
        args("build.mjs", outputDirectory.get().asFile, moduleName.get())
        super.exec()
    }
}

// npm 的 .manifest.json 与 _vendor 是实际依赖。仅在装入 npm 目录的 APK 中放开点文件和下划线目录。
val npmAssetExcludes = listOf("!.svn", "!.git", "!.ds_store", "!*.scc", "!CVS", "!thumbs.db", "!picasa.ini", "!*~")

subprojects {
    pluginManager.withPlugin("com.android.application") {
        if (project.name != "app") return@withPlugin
        extensions.getByType<ApplicationAndroidComponentsExtension>().onVariants { variant ->
            variant.androidResources.ignoreAssetsPatterns.set(npmAssetExcludes)
            val bundle = piAiAssets(variant.name.replaceFirstChar { it.uppercase() }, "sample")
            variant.sources.assets?.addGeneratedSourceDirectory(bundle, PiAiAssets::outputDirectory)
        }
        tasks.named("check").configure { dependsOn(testPiAi) }
    }
    pluginManager.withPlugin("com.android.library") {
        pluginManager.apply("maven-publish")
        if (providers.environmentVariable("JITPACK").orNull.toBoolean()) {
            val owner = providers.environmentVariable("GROUP").get()
            val repository = providers.environmentVariable("ARTIFACT").get()
            group = "$owner.$repository"
            version = providers.environmentVariable("VERSION").get()
        } else {
            group = providers.gradleProperty("ARTIFACT_GROUP").get()
            version = providers.gradleProperty("ARTIFACT_VERSION").get()
        }
        extensions.configure<LibraryExtension> {
            publishing.singleVariant("release")
        }
        afterEvaluate {
            val release = components["release"]
            extensions.configure<PublishingExtension> {
                publications.create<MavenPublication>("release") {
                    from(release)
                }
            }
        }

        val js = rootProject.layout.projectDirectory.dir("js")
        val module = project.name
        val usesJavaScriptBundle = module in setOf("runtime", "webview")
        extensions.getByType<LibraryAndroidComponentsExtension>().onVariants { variant ->
            if (!usesJavaScriptBundle) return@onVariants
            val variantName = variant.name.replaceFirstChar { it.uppercase() }
            val bundle = tasks.register<BundleJavaScript>("bundle${variantName}JavaScript") {
                dependsOn(installJavaScript)
                executable(nodeExecutable)
                moduleName.set(module)
                workingDir(js)
                inputs.files(js.file("package-lock.json"), js.file("build.mjs"))
                inputs.dir(js.dir("src"))
            }
            variant.sources.assets?.addGeneratedSourceDirectory(bundle, BundleJavaScript::outputDirectory)
            if (module == "runtime") {
                variant.androidTest?.androidResources?.ignoreAssetsPatterns?.set(npmAssetExcludes)
                variant.androidTest?.sources?.assets?.addGeneratedSourceDirectory(
                    piAiAssets(variantName, "test"),
                    PiAiAssets::outputDirectory,
                )
            }
        }

        val architectureCheck = tasks.register("architectureCheck") {
            for (variant in listOf("debug", "release")) {
                val dependencies = configurations.named("${variant}CompileClasspath").map { configuration ->
                    configuration.allDependencies.withType<ProjectDependency>().map { it.path }
                }
                inputs.property("${variant}Dependencies", dependencies)
                doLast {
                    check(dependencies.get().isEmpty()) {
                        "运行库必须可以独立接入，发现跨模块依赖 ${dependencies.get()}"
                    }
                }
            }
        }
        tasks.named("check").configure {
            dependsOn(architectureCheck)
            if (usesJavaScriptBundle) dependsOn(testJavaScript)
        }
    }
}
