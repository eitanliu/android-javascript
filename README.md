# Android JavaScript

[![JitPack](https://jitpack.io/v/eitanliu/android-javascript.svg)](https://jitpack.io/#eitanliu/android-javascript)

Android JavaScript 为 Android 应用提供**轻量级的 Node.js 兼容环境**。你可以在独立沙箱中运行 CommonJS 和 ES 模块，使用 `Buffer`、`fs`、`stream`、`http` 等常用 Node.js API，复用纯 JavaScript 编写的 npm 包。

为了减小 APK 体积，运行库直接复用系统 WebView 的 JavaScript 引擎和页面渲染能力，无需随应用打包 Node.js 运行时或另一套 Chromium 内核。文件访问、网络连接和 TLS 握手使用 Android 系统接口，SQLite 等 WebAssembly 模块按需加载。

你可以用 Kotlin 协程执行脚本、等待 Promise 结果，向脚本提供 Kotlin 函数，并按会话授权访问指定目录和网络地址。需要操作 DOM 时，可以使用 `webview` 模块加载本地 HTML 或网页。

[Kotlin 接入指南](docs/USAGE.md) · [示例应用](app/README.md) · [Node.js 模块与限制](docs/NODE_MODULES.md) · [双端验证结果](docs/NODE_OFFICIAL.md)

## 选择模块

三个模块通过 JitPack 分别发布 Release AAR，可独立接入，最低支持 Android 8.0（API 26）。

| 模块 | 适用场景 | 入口与运行条件 |
| --- | --- | --- |
| `runtime` | 无需创建页面，直接运行脚本和 npm 项目 | `JavaScriptRuntime` 通过 AndroidX JavaScriptEngine 连接系统沙箱 |
| `webview` | 加载本地 HTML 或网址，读取 DOM、触发页面事件 | `WebPage` 使用 AndroidX WebKit，可将页面挂到界面 |
| `gecko` | 为应用选择 WebView 渠道，或为单个页面使用 Gecko | Android 9 起可选官方渠道。使用 Gecko 需要 Android 11 及独立的[提供程序 APK](docs/GECKO.md) |

## 快速接入

在宿主工程的 `settings.gradle.kts` 中添加 JitPack 仓库。

```kotlin
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
        maven { url = uri("https://jitpack.io") }
    }
}
```

在应用模块的 `build.gradle.kts` 中按需添加依赖。下面以 `runtime` 为例，也可以将模块名替换为 `webview` 或 `gecko`。`main-SNAPSHOT` 跟随主分支，可用 Git 标签或提交短哈希固定版本。

```kotlin
dependencies {
    implementation("com.github.eitanliu.android-javascript:runtime:main-SNAPSHOT")
}
```

在协程中调用下面的函数，无需安装 npm 包或申请网络权限。脚本使用内置定时器等待 10 毫秒，得到数值 `42`，Kotlin 端收到字符串 `"42"`。

```kotlin
import android.content.Context
import com.eitanliu.javascript.JavaScriptRuntime

suspend fun runScript(context: Context): String =
    JavaScriptRuntime.connect(context).use { runtime ->
        runtime.openSession().use { session ->
            session.execute("await require('node:timers/promises').setTimeout(10, 42)")
        }
    }
```

`execute` 支持顶层 `await`，省略 `return` 时取最后一条表达式语句的值。同一进程同时只能打开一个连接。并行执行多个脚本时，复用连接并分别调用 `openSession()`。每个会话拥有独立的全局对象和模块缓存。

## 运行条件与兼容性

- **设备支持**　用 `JavaScriptRuntime.inspect(context)` 初步检查系统沙箱，连接和创建会话时还会检查所需特性。沙箱没有 DOM，Gecko 也不提供系统沙箱服务。
- **宿主授权**　沙箱默认不能访问宿主目录、联网或启动系统命令。通过 `SessionOptions` 按需开放。网页遵循应用的网络配置，不继承沙箱授权。
- **npm 兼容性**　可加载带有 `node_modules` 的纯 JavaScript 项目，不支持加载 `.node` 原生扩展。项目以 Node.js 24 的实际行为为准，逐项对照 Android 系统引擎。同步磁盘操作、Worker 共享内存和系统 TLS 等仍有差异。

## 运行示例

在 Android Studio 中运行 `app`，或在仓库根目录执行 `./gradlew :app:assembleDebug` 构建 APK。安装后打开「沙箱」，点击「运行」即可离线试用。

源码构建使用 JDK 25、Android SDK 37.1、NDK 30.0.16248370 和 CMake 4.4.5，Android 编译目标为 Java 17。首次构建时 Gradle 自动下载 Node.js 和 npm，按锁文件安装依赖。具体版本见[版本目录](gradle/libs.versions.toml)和 [Gradle Wrapper](gradle/wrapper/gradle-wrapper.properties)。

[工程结构](docs/ARCHITECTURE.md) · [阶段计划](docs/plans/ROADMAP.md) · [测试规范](docs/TESTING.md) · [常见问题](docs/PITFALLS.md)
