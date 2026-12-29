# 应用内更新 Pi 和编译项目

## 选择版本

Pi AI、Durable 和 Code Mode 的默认 SDK 可以离线使用。APK 不含 [Pi Roam](PI_ROAM.md)。首次打开 Roam 或在版本菜单安装时，应用会下载并编译所需文件。已有同版安装时直接复用本地目录。

打开「Pi AI → 示例菜单 → Pi 版本」。应用向[官方 npm](https://www.npmjs.com/package/@earendil-works/pi-roam)查询同时提供 Pi AI、Durable、Code Mode 和 Roam 的稳定版本。每个版本号只列一次，分别标出当前 SDK 和 Roam 安装状态。当前版本显示「Roam 未安装」时，可直接点「下载并编译」，无需切换 SDK。

下载、校验、编译和启动检查在手机上完成，无需模型密钥。ARM64 优先使用随 APK 提供的[官方 Android 编译器](https://www.npmjs.com/package/@esbuild/android-arm64)。没有匹配的程序时，首次使用会下载对应版本的 [esbuild WASM](https://www.npmjs.com/package/esbuild-wasm)。版本选择在应用重启后保留。取消或失败时继续使用原版本，已校验的压缩包可以复用。网络不可用时仍可切回默认 SDK 或已经安装的版本。

切换只改变后续使用的程序。模型配置、工作目录、会话和数据库另行保存。旧程序未必能读取新程序升级后的数据库，切回旧版本不会还原数据库。Roam 可启动具有应用权限的命令，请只使用可信的程序和工作目录。

## 下载与编译

[安装文件下载器](../app/src/main/java/com/eitanliu/javascript/sample/pi/update/RoamSources.kt)从本项目 GitHub 仓库的固定提交读取三个入口脚本、[编译脚本](../js/examples/pi-roam/compile.mjs)和依赖锁。下载和缓存复用时均核对 SHA-256。更新这些文件时，需要先发布对应提交，再同步下载器中的提交号、文件路径和摘要。

[安装器](../app/src/main/java/com/eitanliu/javascript/sample/node/NpmRegistry.kt)使用 npm semver 解析常规依赖和必要的对等依赖，优先复用锁定版本。包只从官方 npm 下载。解包前校验发布清单提供的完整性摘要，不执行依赖的安装脚本。此流程不安装可选原生扩展，不处理 Git 仓库、本地链接或私有仓库。

原生程序由[构建脚本](../js/examples/esbuild/prepare.mjs)打包，依次核对锁文件中的 npm 压缩包摘要和同版 esbuild 发布的可执行文件摘要。应用只允许该编译会话启动安装目录内的同版 esbuild 服务，关闭会话时回收进程。原生程序具有应用权限，构建时只能使用可信的入口和插件。

[Pi 编译流程](../app/src/main/java/com/eitanliu/javascript/sample/pi/update/PiCompiler.kt)将入口文件、npm 模块、Worker、插件和网页分开保存。编译插件时，Chord 通过 `HostExports` 在当前安装目录解析宿主模块的导出，按服务端、Worker 和网页各自的环境检查导入。CSS 模块的临时类名表在交给独立脚本环境前转为普通对象。每个编译阶段结束后关闭编译会话。启动检查使用独立的临时目录。

| 数据 | 应用内位置 |
| --- | --- |
| 版本目录 | `no_backup/pi/versions/sqlite-native-wasm/<版本>/`。同版本的不同 SQLite 实现使用独立的编译入口，下载缓存按文件摘要复用 |
| Roam 安装脚本与依赖锁缓存 | `cache/pi-sources/` |
| 依赖压缩包缓存 | `cache/npm/` |
| 按需安装的 WASM 编译器 | `no_backup/node-tools/esbuild-wasm/<版本>/` |
| 当前选择 | 私有偏好 `pi_versions`，使用默认 SDK 时不保存外部版本号 |

## 给其他示例使用

[Esbuild](../app/src/main/java/com/eitanliu/javascript/sample/node/Esbuild.kt) 和 npm 安装器可以单独使用。下例在已有 `src/main.ts` 且尚未安装依赖的应用私有目录中打包 TypeScript 项目。安装失败时不交付半成品，编译失败会向调用方报告异常。

```kotlin
val registry = NpmRegistry(context)
val packages = registry.resolve(mapOf("ms" to "2.1.3"))
registry.install(project, packages)
val compiler = Esbuild.prepare(context, "0.28.2")
val outputs = compiler.build(project, buildJsonObject {
    putJsonArray("entryPoints") { add("src/main.ts") }
    put("outfile", "dist/main.cjs")
    put("platform", "node")
    put("format", "cjs")
    put("bundle", true)
})
```

`build` 将产物写入项目目录并返回相对路径。需要自定义插件时，使用 `withCompiler` 在独立会话里通过 `require('esbuild')` 调用异步 `build` 和 `transform`。会话内使用 `workingDirectory` 定位项目，构建结果由 `outputFiles` 交付。传入的模块和插件应由宿主信任，不对接联网模型。

## 两种编译方案的设备对照

2026-12-27，API 35 ARM64 模拟器，4 核、4 GiB 内存，系统 WebView 159.0.8154.107，esbuild 0.28.2。分别检出 `esbuild-wasm` 和 `esbuild-native`，使用各自的调试应用和测试 APK 安装 Pi 1.12.0。两个分支均完成真实 npm 下载、校验、编译、启动、重开和回退。以下三轮计时复用同一批已校验的依赖压缩包，每轮重新解包并完整编译。

| 测量项 | esbuild-wasm | esbuild-native |
| --- | ---: | ---: |
| 编译第 1 轮 | 57.38 秒 | 27.66 秒 |
| 编译第 2 轮 | 58.23 秒 | 29.98 秒 |
| 编译第 3 轮 | 57.77 秒 | 27.70 秒 |
| 编译中位数 | 57.77 秒 | 27.70 秒 |
| 从解析依赖到安装完成的中位数 | 67.05 秒 | 37.09 秒 |
| 编译期间 RSS 合计峰值的中位数 | 1,127 MiB | 1,107 MiB |
| 通用 Release APK 大小 | 32.86 MiB | 36.95 MiB |

编译时间从开始准备 SDK 入口到开始验证启动，包含模块整理与写盘。每轮生成 109 份插件脚本和 443 个网页文件，网页入口摘要均为 `8c70c103f6982ce1`。另测 1.11.0，两个分支的网页摘要均为 `ee517416f840885c`。ARM64 原生编译在 1.12.0 上缩短约 52%，因此优先使用原生程序。

运行内存按约 0.5 秒间隔采集应用、系统脚本进程及原生编译器的 RSS，并取同一时刻的合计峰值。共享页可能重复计数。两组峰值接近，无法据此保证原生更省内存。磁盘占用另计，测试中每个完整 Pi 版本约 103 MiB，安装期间还要容纳依赖压缩包和临时解包目录。

两种版本均验证了独立 TypeScript 项目，打包导入 npm 的 `ms` 并执行得到 `120000`。原生分支还用不含 ARM64 程序的安装目录验证自动回退，实际运行 WASM 编译。未在其他 CPU 架构的设备上测量。

[跨版本测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/PiUpgradeTest.kt)先用 1.11.0 挂起 JSONL 和 SQLite 任务，再用 1.12.0 打开原目录。两种存储都接续得到 47，后续任务返回 84，已完成的乘法没有重跑。原 Roam 会话编号可重新启动 Worker，连接设置、聊天记录和工作文件均保留。该结果只覆盖这次向前升级。

## 复测

安装调试应用和仪器测试 APK 后，在目标设备执行以下测试。带有 `npmLive` 的用例会访问官方 npm、下载依赖和运行编译器。

```sh
adb -s "$ANDROID_SERIAL" shell am instrument -w \
  -e class com.eitanliu.javascript.sample.NodeToolsTest,com.eitanliu.javascript.sample.PiUpdateTest \
  -e npmLive true -e piVersion 1.12.0 \
  com.eitanliu.javascript.sample.test/androidx.test.runner.AndroidJUnitRunner
```

[独立项目测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/NodeToolsTest.kt)检查版本冲突、下载与打包后执行。[版本更新测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/PiUpdateTest.kt)检查取消与失败、选中和重开、离线切换、Code Mode、网页登录入口和独立 Worker。测试使用自己的安装目录和版本偏好。

单独验证跨版本接续时，使用 `-e class com.eitanliu.javascript.sample.PiUpgradeTest -e piUpgrade true`。该用例在测试目录依次安装两个版本，不覆盖应用当前选择。
