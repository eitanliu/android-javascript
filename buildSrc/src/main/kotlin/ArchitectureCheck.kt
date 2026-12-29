import org.gradle.api.Project
import org.gradle.api.artifacts.ProjectDependency
import org.gradle.kotlin.dsl.withType

fun Project.configureArchitectureCheck() {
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
    }
}
