import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.FileSystemOperations
import org.gradle.api.provider.Property
import org.gradle.api.tasks.Exec
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.TaskAction
import javax.inject.Inject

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
