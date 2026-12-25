import com.android.build.api.variant.ApplicationAndroidComponentsExtension
import com.android.build.api.variant.LibraryAndroidComponentsExtension

plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.android.library) apply false
    alias(libs.plugins.compose.compiler) apply false
}

val installJavaScript = tasks.register<Exec>("installJavaScript") {
    workingDir("js")
    inputs.files("js/package.json", "js/package-lock.json")
    outputs.dir("js/node_modules")
    commandLine("npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund")
}

val testJavaScript = tasks.register<Exec>("testJavaScript") {
    dependsOn(installJavaScript)
    workingDir("js")
    commandLine("npm", "test")
}

val piAi = layout.projectDirectory.dir("js/examples/pi-ai")
val installPiAi = tasks.register<Exec>("installPiAi") {
    workingDir(piAi)
    inputs.files(piAi.file("package.json"), piAi.file("package-lock.json"))
    outputs.dir(piAi.dir("node_modules"))
    commandLine("npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund")
}

val testPiAi = tasks.register<Exec>("testPiAi") {
    dependsOn(installPiAi, testJavaScript)
    workingDir(piAi)
    commandLine("npm", "test")
}

abstract class PiAiAssets : Exec() {
    @get:Input
    abstract val profile: Property<String>

    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    override fun exec() {
        commandLine("node", "prepare.mjs", outputDirectory.get().asFile, profile.get())
        super.exec()
    }
}

fun Project.piAiAssets(variantName: String, target: String) =
    tasks.register<PiAiAssets>("prepare${variantName}PiAiAssets") {
        dependsOn(installPiAi)
        workingDir(piAi)
        profile.set(target)
        inputs.files(
            piAi.file("package-lock.json"),
            piAi.file("prepare.mjs"),
            piAi.file("lookup.mjs"),
            piAi.file("chat.mjs"),
            piAi.file("LICENSE.pi"),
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
        commandLine("node", "build.mjs", outputDirectory.get().asFile, moduleName.get())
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
        val js = rootProject.layout.projectDirectory.dir("js")
        val module = project.name
        val usesJavaScriptBundle = module in setOf("runtime", "webview")
        extensions.getByType<LibraryAndroidComponentsExtension>().onVariants { variant ->
            if (!usesJavaScriptBundle) return@onVariants
            val variantName = variant.name.replaceFirstChar { it.uppercase() }
            val bundle = tasks.register<BundleJavaScript>("bundle${variantName}JavaScript") {
                dependsOn(installJavaScript)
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
