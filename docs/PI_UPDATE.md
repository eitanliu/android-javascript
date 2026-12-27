# 应用内更新 Pi 和编译项目

## 选择版本

打开「Pi AI → 示例菜单 → Pi 版本」。应用向[官方 npm](https://www.npmjs.com/package/@earendil-works/pi-roam)查询同时提供 Pi AI、Durable、Code Mode 和 Roam 的稳定版本。内置版与 npm 版可以同号。选中官方 npm 版本后点「下载并编译」，选中本地版本后点「切换版本」。

下载、校验、编译和启动检查在手机上完成，无需模型密钥。首次更新会下载依赖和 [esbuild WASM](https://www.npmjs.com/package/esbuild-wasm)。版本选择在应用重启后保留。取消或失败时继续使用原版本，已校验的压缩包可以复用。网络不可用时仍可选回内置版或已经安装的版本。

切换只改变后续使用的程序。模型配置、工作目录、会话和数据库另行保存。旧程序未必能读取新程序升级后的数据库，切回旧版本不会还原数据库。Roam 可启动具有应用权限的命令，请只使用可信的程序和工作目录。

## 下载与编译

[安装器](../app/src/main/java/com/eitanliu/javascript/sample/NpmRegistry.kt)使用 npm semver 解析常规依赖和必要的对等依赖，优先复用随应用提供的锁文件。包只从官方 npm 下载。解包前校验发布清单提供的完整性摘要，不执行依赖的安装脚本。此流程不安装可选原生扩展，不处理 Git 仓库、本地链接或私有仓库。

[Pi 编译流程](../app/src/main/java/com/eitanliu/javascript/sample/PiCompiler.kt)将入口文件、npm 模块、Worker、插件和网页分开保存。编译插件时调用下载版本的 Chord 构建接口，CSS 模块的临时类名表在交给独立脚本环境前转为普通对象。每个编译阶段结束后关闭编译会话。启动检查使用独立的临时目录。

| 数据 | 应用内位置 |
| --- | --- |
| 版本目录 | `no_backup/pi/versions/<版本>/` |
| 依赖压缩包缓存 | `cache/npm/` |
| 按需安装的 WASM 编译器 | `no_backup/node-tools/esbuild-wasm/<版本>/` |
| 当前选择 | 私有偏好 `pi_versions`，使用内置版时不保存外部版本号 |

## 给其他示例使用

[Esbuild](../app/src/main/java/com/eitanliu/javascript/sample/Esbuild.kt) 和 npm 安装器可以单独使用。下例在已有 `src/main.ts` 且尚未安装依赖的应用私有目录中打包 TypeScript 项目。安装失败时不交付半成品，编译失败会向调用方报告异常。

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

## 复测

安装调试应用和仪器测试 APK 后，在目标设备执行以下测试。带有 `npmLive` 的用例会访问官方 npm、下载依赖和运行编译器。

```sh
adb -s "$ANDROID_SERIAL" shell am instrument -w \
  -e class com.eitanliu.javascript.sample.NodeToolsTest,com.eitanliu.javascript.sample.PiUpdateTest \
  -e npmLive true -e piVersion 1.12.0 \
  com.eitanliu.javascript.sample.test/androidx.test.runner.AndroidJUnitRunner
```

[独立项目测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/NodeToolsTest.kt)检查版本冲突、下载与打包后执行。[版本更新测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/PiUpdateTest.kt)检查取消与失败、选中和重开、离线切换、Code Mode、网页登录入口和独立 Worker。测试使用自己的安装目录和版本偏好。
