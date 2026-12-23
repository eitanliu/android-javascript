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

abstract class BundleJavaScript : Exec() {
    @get:Input
    abstract val moduleName: Property<String>

    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty

    @TaskAction
    override fun exec() {
        commandLine("node", "build.mjs", outputDirectory.get().asFile, moduleName.get())
        super.exec()
    }
}

subprojects {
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
