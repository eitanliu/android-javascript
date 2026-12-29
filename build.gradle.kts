import com.android.build.api.dsl.LibraryExtension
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

val piRoam = layout.projectDirectory.dir("js/examples/pi-roam")
tasks.register<NpmTask>("installPiRoam") {
    workingDir.set(piRoam.asFile)
    inputs.files(piRoam.file("package.json"), piRoam.file("package-lock.json"))
    outputs.dir(piRoam.dir("node_modules"))
    npmCommand.set(listOf("ci", "--ignore-scripts", "--no-audit", "--no-fund"))
}

val dsh = layout.projectDirectory.dir("js/examples/dsh")
val installDshTest = tasks.register<NpmTask>("installDshTest") {
    workingDir.set(dsh.asFile)
    inputs.files(dsh.file("package.json"), dsh.file("package-lock.json"))
    outputs.dir(dsh.dir("node_modules"))
    npmCommand.set(listOf("ci", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund"))
}

tasks.register<NpmTask>("testDsh") {
    dependsOn(installDshTest)
    workingDir.set(dsh.asFile)
    npmCommand.set(listOf("test"))
}

subprojects {
    pluginManager.withPlugin("com.android.library") {
        extensions.configure<LibraryExtension> {
            publishing.singleVariant("release")
        }
        configureJitPackPublishing()
        configureArchitectureCheck()
    }
}
