import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

plugins {
    alias(libs.plugins.android.application)
}

val geckoVersion = libs.versions.mozillaGeckoview.get()
val geckoBuild = LocalDateTime.parse(geckoVersion.substringAfterLast('.'), DateTimeFormatter.ofPattern("uuuuMMddHHmmss"))

android {
    namespace = "com.eitanliu.javascript.gecko.provider"
    compileSdk {
        version = release(37) {
            minorApiLevel = 2
        }
    }
    defaultConfig {
        applicationId = "com.eitanliu.javascript.gecko.provider"
        minSdk = 30
        targetSdk = 37
        versionCode = Math.toIntExact(geckoBuild.toEpochSecond(ZoneOffset.UTC))
        versionName = geckoVersion
        providers.gradleProperty("geckoAbi").orNull?.let { abi ->
            require(abi in setOf("arm64-v8a", "armeabi-v7a", "x86_64"))
            ndk.abiFilters += abi
        }
    }
    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
        }
        create("aosp") {
            initWith(getByName("debug"))
            matchingFallbacks += "debug"
        }
    }
    buildFeatures {
        buildConfig = true
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

androidComponents {
    onVariants { variant ->
        variant.compileConfiguration.resolutionStrategy.activateDependencyLocking()
        variant.runtimeConfiguration.resolutionStrategy.activateDependencyLocking()
    }

    // 仅用于已预留 AOSP WebView 测试位的 userdebug 镜像。
    onVariants(selector().withBuildType("aosp")) { variant ->
        variant.applicationId.set("com.android.webview")
    }
}

// 系统实现接口不在公开 SDK 中。它们由设备框架提供，不得打入 APK。
val compileFrameworkApi = tasks.register<JavaCompile>("compileFrameworkApi") {
    source("src/framework/java")
    destinationDirectory.set(layout.buildDirectory.dir("framework-api"))
    classpath = files(androidComponents.sdkComponents.bootClasspath)
    options.release.set(17)
}

val frameworkApi = tasks.register<Jar>("frameworkApi") {
    archiveFileName.set("webview-framework.jar")
    destinationDirectory.set(layout.buildDirectory.dir("compile-only"))
    from(compileFrameworkApi.flatMap { it.destinationDirectory })
}

dependencies {
    compileOnly(files(frameworkApi))
    implementation(project(":gecko"))
    implementation(libs.mozilla.geckoview)
}
