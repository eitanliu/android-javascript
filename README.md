# Android JavaScript

[![JitPack](https://jitpack.io/v/eitanliu/android-javascript.svg)](https://jitpack.io/#eitanliu/android-javascript)

基于 Android 系统 WebView 提供程序的 Kotlin JavaScript 运行库。无页面脚本使用 `:runtime`，需要 DOM 的脚本使用 `:webview`，`:app` 提供可运行示例。

[实施计划](docs/plans/ROADMAP.md) · [工程结构](docs/ARCHITECTURE.md) · [Node.js 模块兼容清单](docs/NODE_MODULES.md) · [Node.js 兼容性验证](docs/NODE_OFFICIAL.md) · [剩余接口复核](docs/NODE_FOLLOWUP.md) · [测试规范](docs/TESTING.md)

构建使用 Gradle 9.9.4、AGP 9.5.3、Kotlin 2.5.0、Android SDK 37.1、NDK 30.0.16248370 和 CMake 4.4.5。Gradle 守护进程按工程配置使用 JDK 25，Android 编译目标为 Java 17。在 Android Studio 直接运行 `app`，或在根目录执行 `./gradlew :app:assembleDebug`。首次构建时 Gradle 自动下载 Node.js 24.24.0 和配套 npm，缓存到项目的 `.gradle/nodejs/`，并按锁文件安装 JavaScript 依赖。接口对照使用相同版本的 Node.js。

## 接入

### JitPack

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

在模块的 `build.gradle.kts` 中按需选择依赖。`main-SNAPSHOT` 跟随主分支，也可以换成 Git 标签或提交短哈希。

```kotlin
dependencies {
    implementation("com.github.eitanliu.android-javascript:runtime:main-SNAPSHOT")
    implementation("com.github.eitanliu.android-javascript:webview:main-SNAPSHOT")
    implementation("com.github.eitanliu.android-javascript:gecko:main-SNAPSHOT")
}
```

JitPack 只发布三个库的 Release AAR。`gecko` 是客户端，使用时还需单独安装提供程序 APK。

### 本地接入

在 Android 工程中按需依赖 `implementation(project(":runtime"))` 或 `implementation(project(":webview"))`。示例位于 [Examples.kt](app/src/main/java/com/eitanliu/javascript/sample/Examples.kt)。单独拷贝 AAR 需另行提供其 Gradle 依赖，库不内嵌 V8、Node 或 Chromium。

### 系统沙箱

在协程中使用，进程内共享一个连接，为不同脚本创建独立会话。最低 API 26，还要求系统 WebView 提供 Promise、可终止 isolate、超出 Binder 单次传输限制的脚本求值和消息端口。可用 `JavaScriptRuntime.inspect(context)` 查看提供程序及基础支持情况，完整特性在连接和创建会话时检查。

```kotlin
val options = SessionOptions(
    functions = mapOf("echo" to { args -> args.first() }),
    onConsole = { message -> println(message) },
)
JavaScriptRuntime.connect(context).use { runtime ->
    runtime.openSession(options).use { session ->
        val value = session.evaluate("6 * 7")
        val result = session.execute(
            """
            await require('node:timers/promises').setTimeout(10)
            host.echo({ answer: 42 })
            """.trimIndent(),
        )
    }
}
```

示例默认用 `execute`，支持顶层 `await`，省略 `return` 时返回最后一条表达式语句的值。末尾是声明或控制语句时不会推测内部结果，仍可显式返回。对象字面量作为独立表达式时请加括号。`evaluate` 按普通脚本读取完成值。两者都等待返回的 Promise。字符串原样返回，对象按 JSON 返回，其他基本值转为文本。没有返回值时结果是 `"undefined"`。脚本应显式等待需要完成的异步任务，关闭不会等待后台定时器。

默认不设求值时限，堆大小由系统引擎选择。需要时可通过 `SessionOptions` 的 `timeoutMillis` 和 `heapBytes` 分别指定，显式设置堆大小需要提供程序支持。语法错误和 Promise 拒绝以异常返回。超时或主动取消当前求值会关闭该会话。宿主函数接收 JsonArray，返回 JsonElement，需配合协程取消。

### Node.js 与 npm

示例的代码编辑区只按手动换行分行，长行可横向滚动。进入「Node.js」可选择两种交互示例。

- **REPL** 使用 `node:repl` 的 `useGlobal` 模式。输入 `let n = 6` 再输入 `n * 7` 得到 42。支持多行输入、历史、`_`、`.help` 和 `.exit`。示例的 `.clear` 会重建会话，保留工作文件。
- **终端** 使用真实 PTY 启动 `/system/bin/sh`，可用 `tty`、`pwd` 和 `id` 检查终端、工作目录和身份。命令具有示例应用自身的全部权限。采用按行交互，支持 Ctrl+C 和 Ctrl+D，不提供全屏终端仿真。旋转保留会话，返回或重启时关闭会话。

在「Node.js → 工作目录」选择应用私有目录或手机共享目录，Node.js 编辑器、REPL、终端、Pi AI 模型查询脚本和 Pi Roam 直接读写同一批文件。默认使用应用私有目录。用终端执行 `echo hello > note.txt` 后，可在 REPL 输入 `await require('node:fs/promises').readFile('note.txt', 'utf8')`。编辑器和 REPL 的 `/`、Roam 的 `/home` 对应选定目录，终端从真实路径启动。

Android 11 起，选择手机目录需在系统中为示例应用开启[所有文件访问权限](https://developer.android.com/training/data-storage/manage-all-files)，旧系统按需申请存储权限。授权失效时请重新选择。该权限仅在示例应用声明，应用身份的 Shell 可访问所选目录之外的其他已授权位置，普通 Node.js 文件接口仍受会话目录约束。

在开发机安装项目依赖后，将所需的纯 JavaScript 项目放入应用私有目录。只导入明确要交给脚本的代码与 JSON，目录中的配置文件也可能被脚本读取。

```kotlin
val options = SessionOptions(
    modules = NodeProject.load(projectDir),
    fileAccess = FileAccess(dataDir, writable = false),
    networkAccess = NetworkAccess(setOf("https://api.example.org")),
)
runtime.openSession(options).use { session ->
    val result = session.runModule()
}
```

根入口按 package.json 的 main 或 index.js 解析，也可指定 `session.runModule("./app.mjs")`。支持 CommonJS、ES 模块、作用域包、子路径、条件 exports、包内 imports 和简单星号映射。没有顶层 await 的静态 ES 模块依赖树可用 require 加载，支持 `module-sync` 条件。存在顶层等待时请使用 `await import(...)`。ESM 加载 JSON 需声明 `with { type: 'json' }`，CommonJS 仍可直接使用 require。

默认 `process.release.name` 为 `android-javascript`，`process.version` 为空。依赖 Node.js 发行信息的 npm 包可用 `runtime.openSession(options.copy(useNodeReleaseMetadata = true))` 单独开启兼容模式。版本、LTS 代号和源码、头文件地址来自构建运行库时的 Node.js，仅用于兼容判断。设备平台、系统引擎与原生扩展支持保持不变。详见[发行信息](docs/NODE_MODULES.md)。

项目导入读取 js、cjs、mjs、json 和 map 文件，默认不限制文件数量和总字节数。将 `NodeProject.load` 的结果直接交给会话时，项目内的 npm 工作区链接和文件别名按真实路径加载，共用模块缓存。复制成普通 Map 会丢失链接信息。项目外、失效和循环链接不会导入。大型项目、复杂 ESM 循环与 TypeScript 可先在开发机运行以下命令，将产物作为 CommonJS 模块导入。

```sh
node js/bundle.mjs /path/to/project/src/main.ts /path/to/output/main.cjs
```

打包时提取的许可注释随运行库各自的 `NOTICE.txt` 发布。独立打包命令将许可注释写入输出文件旁的 `main.cjs.LEGAL.txt`，分发时请一并保留。示例直接复制的 npm 文件保持原样。

运行期文件与网络均默认关闭。文件绝对路径以授权的私有目录为根，不能越过该目录。文件读写和 HTTP 正文不设固定字节配额。文件流、`fetch`、`node:http` 和 `node:https` 支持分段读写。网络按协议、主机、端口匹配，不自动跟随重定向。脚本联网需要应用具有 INTERNET 权限、宿主显式授予 NetworkAccess，并遵守 Android 网络安全策略。

使用 `FileAccess` 时，可识别的同步调用会在脚本执行前自动转换。下例每次读取宿主授权目录中的真实文件，脚本可直接使用返回值或捕获读取错误。

```kotlin
runtime.openSession(SessionOptions(fileAccess = FileAccess(dataDir))).use { session ->
    val text = session.execute(
        """
        const fs = require('node:fs')
        fs.readFileSync('settings.json', 'utf8')
        """.trimIndent(),
    )
}
```

消息端口等待期间，其他事件仍可执行。动态生成的代码、无法追踪的别名和要求即时返回的同步回调可能无法转换，详见[同步调用条件与逐项限制](docs/NODE_API_144.md)。要在会话内直接同步读写，可使用 `SessionOptions(modules = NodeProject.load(projectDir), memoryFileSystem = true)`。虚拟目录由项目内容初始化，写入默认只保留在当前会话。需要同时访问磁盘时，可用 `fileAccess` 和 `fileMount = "/work"` 将授权目录挂到空的 `/work`。 多个目录可用 `fileMounts` 分别授权，详见[文件与 SQLite](docs/NODE_MODULES.md)。

需要切换存储时，为 `SessionOptions` 或 `ScriptCommand` 传入 `fileAccess = storage.writableDirectory(dir)`。`storage` 默认可用 `NodeStorage.Disk`，改用 `NodeStorage(NodeStorage.Mode.Memory)` 并复用该实例即可在内存中连续打开同一目录。两种存储相互独立，切换请重新打开会话。

进程相关权限默认关闭。通过 `ProcessAccess(identity = true)` 读取宿主应用自身的用户、组和补充组，或用 `ProcessAccess(resources = true)` 读取应用进程、主线程和 Java 堆统计。

仅向可信脚本单独授予变更权限，例如 `SessionOptions(processAccess = ProcessAccess(changePriority = true))`。changePriority 可修改应用主线程的 nice 值，changeIdentity 允许请求修改应用自身的用户或组。实际变更受 Android 权限约束，可能影响同一应用的其他会话，关闭后不会自动还原。普通应用不能借此获得额外系统权限。详见[逐项行为和数据来源](docs/NODE_API_144.md)。

使用 `execute` 可直接导入模块。以下示例要求项目已装入相应 npm 包。

```js
import { add } from 'lodash-es'
const { default: ms } = await import('ms')
add(ms('1s'), 20)
```

DNS 和出站套接字通过 `SessionOptions.socketAccess` 单独授权。域名查询与连接权限独立，授权 HTTP 来源不会允许任意套接字连接。

```kotlin
val sockets = SocketAccess(
    endpoints = setOf(SocketEndpoint("api.example.org", 443, Transport.TLS)),
    lookups = setOf("api.example.org"),
)
```

### Node.js 网络与流

在宿主创建会话时传入 `SessionOptions(networkAccess = NetworkAccess(setOf("https://example.com")))`，即可用标准模块处理该来源的响应。用 `session.execute` 运行下列脚本。

```js
const { Readable } = require('node:stream')
const { text } = require('node:stream/consumers')
const response = await fetch('https://example.com/')
await text(Readable.fromWeb(response.body))
```

[独立网络用例](app/src/androidTest/assets/node-client.cjs)可以在原生 Node.js 和系统引擎中直接运行。它在同一来源对照 `http.get()` 或 `https.get()` 与 `fetch()`，不需要第三方 npm 包。流式读写、错误与证书策略见[兼容清单](docs/NODE_MODULES.md)。

### 回环服务

创建服务对象不会自动监听。宿主通过 `SocketAccess.listeners` 授权允许绑定的本机 IP 和端口，出站与域名查询权限不包含监听权限。下面的示例只允许系统在 `127.0.0.1` 分配临时端口，脚本通过 `address()` 取得实际端口。

```kotlin
val options = SessionOptions(
    socketAccess = SocketAccess(listeners = setOf(ListenEndpoint(port = 0))),
)
runtime.openSession(options).use { session ->
    val port = session.execute(
        """
        const server = globalThis.server = require('node:http').createServer((req, res) => {
          res.end('hello')
        })
        await new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', resolve)
        })
        server.address().port
        """.trimIndent(),
    ).toInt()
    // 在会话存活期间使用 port 访问服务。
    session.execute("await new Promise(resolve => server.close(resolve))")
}
```

接入应用需要 INTERNET 权限。端口 0 不授权任意固定端口。为 `ListenEndpoint` 传入带服务端证书的 `tlsContext` 后，该项只允许 TLS 或 HTTPS。宿主密钥留在宿主，脚本也可为已授权的连接提供自有证书和密钥。回环地址仍可能被同一设备上的其他应用访问，授权通配地址还可能允许其他设备接入，涉及私有数据的服务应验证客户端身份。

需要让脚本切换和恢复 TLS 或 HTTPS 服务端会话时，可传入 `ListenEndpoint(port = 0, tlsContextFactory = { createServerContext() })`，由宿主的 `createServerContext()` 每次创建具有相同证书和信任策略的新 SSLContext。也可由脚本提供证书与私钥。`getTicketKeys()` 返回的 48 字节 Buffer 只在当前脚本会话内标识系统上下文，`setTicketKeys()` 只影响后续握手。系统票据密钥不会交给脚本。详见[监听与连接](docs/NODE_MODULES.md)。

### WebView 页面

直接打开 HTTP 或 HTTPS 网址，或传入本地 HTML。两种页面都可以加载网络资源、点击链接和跟随重定向。联网需要宿主声明 `INTERNET` 权限，HTTP 遵循应用的网络安全配置。

```kotlin
WebPage.openUrl(context, "https://example.org/").use { page ->
    val title = page.evaluate("document.title")
}
```

```kotlin
WebPage.open(
    context,
    html = "<button id='count'>41</button>",
    documentStart = "window.step = 1",
).use { page ->
    val result = page.execute(
        """
        const button = document.querySelector('#count')
        button.textContent = Number(button.textContent) + window.step
        button.textContent
        """.trimIndent(),
    )
}
```

显示页面时将 `page.view` 挂到界面，使用结束后调用 `close()`。`documentStart` 只在与入口同源的文档中执行。跳转到新文档会中断旧文档未完成的求值，加载后可以继续调用 `evaluate` 和 `execute`。

示例的「DOM」页可输入网址，留空运行本地计数器。网页脚本默认读取标题，点击链接后再次运行可读取当前页面。有浏览历史时，系统返回键先回到上一页。

### 官方 WebView 渠道

Android 9 起，示例的「内核」列表显示设备配置中已安装、已启用且签名匹配的渠道，如 Stable、Beta、Dev 和 Canary。选定后重启应用生效，选择「跟随系统」可恢复。切换只影响当前应用，不改系统首选项。不同渠道分别保存站点数据。接入条件与非 SDK 接口限制见[内核切换说明](docs/GECKO.md)。

### Gecko WebView

Android 11 起可选用独立的 `:gecko-provider` APK。构建该模块还需要 Android SDK 37.2。执行 `./gradlew :gecko-provider:assembleDebug :app:assembleDebug`，在同一设备上安装两个 Debug APK，在示例顶部选择「内核」。

- 仅 DOM 使用 Gecko。新页面通过 `GeckoProvider(GeckoProvider.DEBUG).create(context)` 创建，不更换进程工厂，沙箱和 Node.js 继续使用系统服务。
- 整个应用使用 Gecko。保存选择并冷启动主进程，原生 `WebView(context)` 走 Gecko。该方式依赖非 SDK 接口，适合在受控设备验证。
- 系统切换。需要设备预先认可提供程序的包和签名，普通设备安装 APK 不会自动增加系统候选。

Gecko 提供页面与 DOM，不实现 AndroidX JavaScriptEngine 的独立沙箱。签名校验、正式包、接入代码、数据隔离、系统切换与还原见 [Gecko WebView 与内核切换](docs/GECKO.md)。

### Pi AI 示例

打开「Pi AI → 示例菜单 → Pi 版本」，选择官方 npm 版本后点击「下载并编译」。应用在本机安装 Pi AI、Durable、Roam 和依赖，验证启动后统一切换。已有版本可离线切换，也可随时选回内置版。详见[应用内更新和项目编译](docs/PI_UPDATE.md)。

在「Pi AI」点击「连接设置」，选择协议并填写 Base URL、API Key 和模型。普通对话、Durable 和 Roam 共用一份连接配置，重启后自动恢复。保存和清除时同步更新应用私有的 Android 偏好和 Roam 的 `models.json`。两处密钥均未额外加密。进入「在线对话」发送消息，或用「工具示例」查看乘法调用和结果回传。「运行」执行无需密钥的离线示例。

在「Pi AI」的示例菜单选择「Pi Durable」提交消息并读取助手记录，选择「挂起与恢复」或「SQLite 恢复」在新会话中接续工具任务，选择「Code Mode」在默认 Worker 的内置 QuickJS 沙箱中执行可编辑代码。普通对话、Durable 日志、SQLite 和 Code Mode 状态默认保存到磁盘。点击「磁盘」可切换到共用的临时内存卷。切回磁盘时恢复原记录，临时数据随之释放。进入「Durable 对话」可用同一份连接配置测试真实模型、流式回复和嵌套工具。原生 Node.js 与 Android 双向恢复及复测命令见 [Pi Durable 接入说明](docs/PI_AI.md)。

选择「Pi AI → 示例菜单 → Pi Roam」启动本机服务并进入官方网页。工作文件直接读写「Node.js → 工作目录」中选定的目录。Roam 默认允许执行系统命令和连接已配置的 MCP 服务。Shell 具有应用权限，可访问工作目录以外的应用私有文件。请只使用可信的工作目录和程序。

切换存储会重启服务，连接配置和工作目录不变。退出示例后服务停止。重开后可以从侧栏继续原会话。MCP 配置、两种协议下的多轮工具调用和重启验证见 [Pi Roam 运行说明](docs/PI_ROAM.md)。

主分支与 `sqlite-wasm` 使用官方 SQLite WASM，支持 `node:sqlite` 的同步语句和回调。文件写入在脚本交付结果前完成。独立的 `sqlite-native` 分支使用宿主 SQLite 实时访问文件。选型、共享内存和同步调用限制见 [Worker 与 SQLite 双端对照](docs/WORKER_SQLITE.md)。

调试版可以使用[设置脚本](scripts/save_ai_config.py)读取本项目的 `local.properties`。执行 `python3 scripts/save_ai_config.py --list-models` 查询模型，设备选择、导入和验证见[配置说明](docs/AI本地代理配置.md)。

执行 `./gradlew testPiAi` 可重跑原生 Node.js 与隔离环境对照。示例使用 [Pi AI](https://docs.earendil.com/pi/latest/ai) 原始 npm 模块。开发机配置导入、直接调用和真实服务验证见[运行说明](docs/PI_AI.md)。

[兼容范围](docs/COMPATIBILITY.md) · [验证记录](docs/TESTING.md)
