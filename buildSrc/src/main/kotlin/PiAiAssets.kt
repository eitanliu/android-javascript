import org.gradle.api.Project
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.provider.Property
import org.gradle.api.tasks.Exec
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.TaskAction
import org.gradle.api.tasks.TaskProvider
import org.gradle.kotlin.dsl.register
import java.io.File

// npm 的 .manifest.json 与 _vendor 是实际依赖。仅在装入 npm 目录的 APK 中放开点文件和下划线目录。
val npmAssetExcludes = listOf("!.svn", "!.git", "!.ds_store", "!*.scc", "!CVS", "!thumbs.db", "!picasa.ini", "!*~")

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

fun Project.piAiAssets(
    variantName: String,
    target: String,
    nodeExecutable: File,
    installPiAi: TaskProvider<*>,
) =
    tasks.register<PiAiAssets>("prepare${variantName}PiAiAssets") {
        val piAi = rootProject.layout.projectDirectory.dir("js/examples/pi-ai")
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
            piAi.file("endpoint.mjs"),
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
