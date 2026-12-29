# Android JavaScript 示例应用

在 Android Studio 中运行 `app`，或在[仓库根目录](../README.md)执行 `./gradlew :app:assembleDebug`，将 `app/build/outputs/apk/debug/app-debug.apk` 安装到设备。通过[示例索引](src/main/java/com/eitanliu/javascript/sample/editor/Example.kt)可定位各示例的脚本和 Kotlin 调用入口。

## 先试离线示例

选择标签后点击「运行」。编辑区保留手动换行，长行可横向滚动。

| 入口 | 观察结果 |
| --- | --- |
| 沙箱 | 脚本通过 `host.echo` 调用 Kotlin，等待定时器后得到 `42` |
| Node.js | 使用 `node:path` 和内置的 [math-demo](src/main/assets/node-demo/node_modules/math-demo/lib/sum.js)，返回路径 `lib/sum.js` 和计算结果 `42` |
| DOM | 网址留空时打开本地计数器，脚本点击按钮并读取文字。输入网址后可读取网页标题，跟随链接后可再次运行 |
| Pi AI | 使用本地模拟服务查询模型信息，无需配置 API Key |

## Node.js 工作目录

在「Node.js → 工作目录」选择应用私有目录或手机共享目录。默认使用应用私有目录。编辑器、REPL、终端、Pi AI 模型查询脚本、Pi Roam 和 DSH 使用同一批文件。编辑器和 REPL 的 `/`、Roam 的 `/home`、DSH 的 `/workspace` 对应选定目录，终端从真实路径启动。

- **npm 安装** 选择包含 `package.json` 的项目根目录，安装 `dependencies` 和 `devDependencies` 到项目的 `node_modules`。优先使用 `package-lock.json` 中匹配的锁定版本，复用已有的兼容包，保留无关文件。仅从官方 npm 源下载，不执行安装脚本。
- **esbuild 编译运行** 可选项目入口或编辑器代码。文件只读预览，切回编辑器时保留草稿。产物直接交给系统引擎执行，不覆盖项目文件。普通「运行」跳过编译。ARM64 优先使用随应用提供的编译器，其他架构首次编译时下载 WASM 版。
- **REPL** 使用 `node:repl` 的 `useGlobal` 模式。先输入 `let n = 6`，再输入 `n * 7` 得到 `42`。支持多行输入、历史、`_`、`.help` 和 `.exit`。`.clear` 重建会话并保留工作文件。
- **终端** 使用真实 PTY 启动 `/system/bin/sh`。用 `tty`、`pwd` 和 `id` 可查看终端、工作目录和身份。支持按行交互、Ctrl+C 和 Ctrl+D，旋转保留会话，返回或重启时关闭会话。

没有现成项目时，选择「工作目录 → npm 示例项目」，依次点击「npm 安装」和「esbuild 编译运行」。示例从 `src/main.ts` 调用 `ms` 包，输出 `2m = 120000 ms`。

要验证两个入口共享文件，可以在终端运行 `echo hello > note.txt`，再在 REPL 输入 `await require('node:fs/promises').readFile('note.txt', 'utf8')`。请先确认工作目录中没有要保留的同名文件。

Android 11 起，选择手机共享目录需要为示例应用开启[所有文件访问权限](https://developer.android.com/training/data-storage/manage-all-files)，旧系统按需申请存储权限。授权失效时请重新选择。普通 Node.js 文件操作受会话目录约束，终端命令和原生编译器以应用身份运行，可访问工作目录之外的应用私有文件。请选择可信项目。

## 页面与内核

「DOM」页有浏览历史时，系统返回键先回到上一页。Android 9 起，可从顶部「内核」选择设备上可用的官方 WebView 渠道，重启后仅对当前应用生效。不同渠道分别保存站点数据，选择「跟随系统」可恢复。

Android 11 起可另行安装 Gecko 提供程序。要同时使用沙箱、Node.js、Pi AI 或 DSH，请选择「仅 DOM 使用 Gecko」。选择「整个应用使用 Gecko」后，应用将无法使用系统 JavaScript 沙箱。构建、安装和切换条件见[内核接入说明](../docs/GECKO.md)。

## Pi AI 与工具调用

点击「连接设置」，选择协议并填写 Base URL、API Key 和模型。普通对话、Durable 和 Roam 共用 `no_backup/pi/config/models.json`。密钥以明文保存，应用身份的终端可读取。调试版也可以通过[设置脚本](../scripts/save_ai_config.py)读取项目的 `local.properties`，详见[配置说明](../docs/AI本地代理配置.md)。

| 操作 | 入口与说明 |
| --- | --- |
| 流式回复和工具调用 | 进入「在线对话」，点击「工具示例」尝试调用乘法工具。协议和复测命令见 [Pi AI](../docs/PI_AI.md) |
| 挂起与恢复 | 在示例菜单中选择「Pi Durable」「挂起与恢复」或「SQLite 恢复」。选择「Code Mode」可在默认 Worker 的 QuickJS 沙箱中执行代码。详见 [Pi Durable 双端对照](../docs/PI_DURABLE.md) |
| 启动本机服务 | 在示例菜单中选择「Pi Roam」进入网页，退出时停止服务。默认允许执行系统命令和连接已配置的 MCP 服务，只使用可信程序和工作目录。详见 [Pi Roam](../docs/PI_ROAM.md) |
| 切换版本 | 在示例菜单中选择「Pi 版本」，下载并编译官方 npm 版本，或切回已安装的版本。详见[版本管理](../docs/PI_UPDATE.md) |

三个入口默认把会话记录保存到磁盘。点击「磁盘」可切换至临时内存卷，切回磁盘或退出进程会释放临时数据。切换存储会重启 Roam 服务，连接配置和真实工作目录保持不变。

## DeepSeek Harness

选择「DSH」，首次使用时联网下载并在设备上编译，随后自动打开官方网页。安装后可离线重开工作区。模型和凭据在 DSH 中单独设置，右上角「版本」可检查更新或切换本地版本。详见 [DSH 使用与验证](../docs/DSH.md)。
