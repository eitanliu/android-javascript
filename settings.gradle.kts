pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com[.]android.*")
                includeGroupByRegex("com[.]google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        exclusiveContent {
            forRepository {
                ivy("https://www.sqlite.org/2026") {
                    patternLayout {
                        artifact("[artifact]-[revision].[ext]")
                    }
                    metadataSources { artifact() }
                }
            }
            filter { includeModule("org.sqlite", "sqlite-amalgamation") }
        }
        exclusiveContent {
            forRepository {
                ivy("https://nodejs.org/dist") {
                    patternLayout {
                        artifact("v[revision]/[artifact]-v[revision]-[classifier].[ext]")
                    }
                    metadataSources {
                        artifact()
                    }
                }
            }
            filter {
                includeModule("org.nodejs", "node")
            }
        }
        exclusiveContent {
            forRepository {
                maven("https://maven.mozilla.org/maven2/")
            }
            filter {
                includeGroup("org.mozilla.geckoview")
            }
        }
    }
}

rootProject.name = "AndroidJavaScript"
include(":runtime", ":webview", ":gecko", ":gecko-provider", ":app")
