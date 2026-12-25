import org.gradle.api.Project
import org.gradle.api.publish.PublishingExtension
import org.gradle.api.publish.maven.MavenPublication
import org.gradle.kotlin.dsl.configure
import org.gradle.kotlin.dsl.create

fun Project.configureJitPackPublishing() {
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
    afterEvaluate {
        val release = components.getByName("release")
        extensions.configure<PublishingExtension> {
            publications.create<MavenPublication>("release") {
                from(release)
            }
        }
    }
}
