# Kotlin 接入指南

先按[项目首页](../README.md)添加需要的依赖。在本仓库内可直接使用 `implementation(project(":runtime"))` 或 `implementation(project(":webview"))`。单独拷贝 AAR 时还需提供相应的 Gradle 依赖。

## 系统沙箱

`JavaScriptRuntime`、`JavaScriptSession`、`SessionOptions` 和 `NodeProject` 位于 `android.jsruntime`。调用 `JavaScriptRuntime.inspect(context)` 可以查看提供程序及基础支持情况。连接和创建会话时还会检查 Promise、可终止的 isolate、超出 Binder 单次传输限制的脚本求值和消息端口。缺少必要能力时不会自动切换到网页执行。

同一进程同时只能有一个连接。下面的代码在协程中打开会话，向脚本提供一个 Kotlin 函数，并接收控制台消息。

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

| 入口 | 适合的代码 | 如何取得结果 |
| --- | --- | --- |
| `execute` | 带顶层 `await` 或 `import` 的代码片段 | 省略 `return` 时取最后一条表达式语句的值。末尾是声明或控制语句时没有隐式结果，独立的对象字面量要加括号 |
| `evaluate` | 普通脚本 | 默认读取脚本完成值。触发同步宿主调用转换时，按 `execute` 的尾表达式规则返回 |
| `runModule` | 已导入的项目 | 等待 CommonJS 导出值或 ES 模块初始化，后者返回模块命名空间的 JSON 表示 |

以上入口会等待返回的 Promise。字符串原样返回，对象按 JSON 返回，其他基本值转为文本。没有返回值时结果是 `"undefined"`。脚本应显式等待需要完成的异步任务，关闭不会等待后台定时器。

默认不设求值时限，堆大小由系统引擎选择。需要时可通过 [SessionOptions](../runtime/src/main/java/android/jsruntime/SessionOptions.kt) 的 `timeoutMillis` 和 `heapBytes` 分别指定，显式设置堆大小需要提供程序支持。语法错误和 Promise 拒绝以异常返回。超时或主动取消当前求值会关闭该会话。宿主函数接收 `JsonArray`，返回 `JsonElement`，需配合协程取消。

## 导入 npm 项目

先在开发机安装依赖，将入口、`package.json` 和需要的 `node_modules` 一起放入应用私有目录 `projectDir`。也可以将整个项目放入 `src/main/assets/my-project/`，改用 `NodeProject.load(context.assets, "my-project")`。只导入要交给脚本的内容，项目中的 JSON 配置也可能被读取。

下文的 `runtime` 是已连接的 `JavaScriptRuntime`。使用 `runModule` 时请导入扩展函数 `android.jsruntime.runModule`。仅加载项目不会授予文件或网络访问权。

```kotlin
val options = SessionOptions(modules = NodeProject.load(projectDir))
runtime.openSession(options).use { session ->
    val result = session.runModule()
}
```

根入口按 `package.json` 的 `main` 或 `index.js` 解析，也可指定 `session.runModule("./app.mjs")`。支持 CommonJS、ES 模块、作用域包、子路径、条件 `exports`、包内 `imports` 和简单星号映射。没有顶层 `await` 的静态 ES 模块依赖树可用 `require` 加载，支持 `module-sync` 条件。存在顶层等待时请使用 `await import(...)`。ESM 加载 JSON 需声明 `with { type: 'json' }`，CommonJS 仍可直接使用 `require`。

使用 `execute` 也可以直接导入项目中已安装的依赖。

```js
import { add } from 'lodash-es'
const { default: ms } = await import('ms')
add(ms('1s'), 20)
```

默认 `process.release.name` 为 `android-javascript`，`process.version` 为空。依赖 Node.js 发行信息的 npm 包可用 `runtime.openSession(options.copy(useNodeReleaseMetadata = true))` 单独开启兼容模式。版本、LTS 代号和源码、头文件地址来自构建运行库时的 Node.js，仅用于兼容判断。设备平台、系统引擎与原生扩展支持保持不变。详见[发行信息](NODE_MODULES.md)。

将 [NodeProject.load](../runtime/src/main/java/android/jsruntime/NodeProject.kt) 的结果直接交给会话，保留按需加载的 WASM 资源和磁盘项目内的链接信息。工作区链接和文件别名按真实路径加载，共用模块缓存。项目外、失效和循环链接不会导入。默认不限制文件数量和总字节数。

大型项目、复杂 ESM 循环与需要转译的 TypeScript 可先在仓库根目录运行以下命令，将产物作为 CommonJS 模块导入。

```sh
node js/bundle.mjs /path/to/project/src/main.ts /path/to/output/main.cjs
```

打包时提取的许可注释随运行库各自的 `NOTICE.txt` 发布。独立打包命令将许可注释写入输出文件旁的 `main.cjs.LEGAL.txt`，分发时请一并保留。示例直接复制的 npm 文件保持原样。

## 授权宿主资源

按需导入下面的授权类型，并在打开会话时传入 `SessionOptions`。

| 能力 | Kotlin 包 | 常用类型 |
| --- | --- | --- |
| 本地目录和内存卷 | `android.jsruntime.storage` | `FileAccess`、`NodeStorage`、`NodeDirectory` |
| HTTP 与 HTTPS | `android.jsruntime.net.http` | `NetworkAccess` |
| DNS、TCP、UDP 与 TLS | `android.jsruntime.net` | `SocketAccess`、`SocketEndpoint`、`Transport`、`ListenEndpoint` |
| WebSocket | `android.jsruntime.net.websocket` | `WebSocketAccess` |
| 进程信息和命令 | `android.jsruntime.process` | `ProcessAccess`、`ChildProcessAccess`、`ScriptCommand`、`NodeCommands` |

下面的配置允许项目读取已有的应用私有目录 `dataDir`，并向一个 HTTPS 来源发起请求。

```kotlin
val options = SessionOptions(
    modules = NodeProject.load(projectDir),
    fileAccess = FileAccess(dataDir, writable = false),
    networkAccess = NetworkAccess(setOf("https://api.example.org")),
)
```

### 文件与存储

文件绝对路径以授权目录为根，写入需显式开启 `writable`。使用 `FileAccess` 时，可识别的同步调用会在脚本执行前自动转换。下例每次读取宿主授权目录中的真实文件，脚本可直接使用返回值或捕获读取错误。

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

消息端口等待期间，其他事件仍可执行。动态生成的代码、无法追踪的别名和要求即时返回的同步回调可能无法转换，详见[同步调用条件与逐项限制](NODE_API_144.md)。

要在会话内直接同步读写，可使用 `SessionOptions(modules = NodeProject.load(projectDir), memoryFileSystem = true)`。虚拟目录由项目内容初始化，写入默认只保留在当前会话。需要同时访问磁盘时，可用 `fileAccess` 和 `fileMount = "/work"` 将授权目录挂到空的 `/work`。多个目录可用 `fileMounts` 分别授权，详见[文件与 SQLite](NODE_MODULES.md)。

需要切换存储时，为 `SessionOptions` 或 `ScriptCommand` 传入 `fileAccess = storage.writableDirectory(dir)`。`storage` 默认可用 `NodeStorage.Disk`，改用 `NodeStorage(NodeStorage.Mode.Memory)` 并复用该实例即可在内存中连续打开同一目录。两种存储相互独立，切换请重新打开会话。

主分支与 `sqlite-wasm` 使用官方 SQLite WASM。`sqlite-native` 只使用原生 SQLite。`sqlite-native-wasm` 默认使用原生 SQLite。需要在动态脚本中同步访问时，先挂载目录，再用 `synchronousDatabases` 指定完整虚拟文件路径，例如 `SessionOptions(fileAccess = FileAccess(dataDir, writable = true), fileMount = "/data", synchronousDatabases = setOf("/data/search.db"))`。只有该文件首次打开时才加载 SQLite WASM，其他文件继续使用原生连接。选型、共享内存和同步调用限制见 [Worker 与 SQLite 双端对照](WORKER_SQLITE.md)。

### 进程与身份

进程相关权限默认关闭。通过 `ProcessAccess(identity = true)` 读取宿主应用自身的用户、组和补充组，或用 `ProcessAccess(resources = true)` 读取应用进程、主线程和 Java 堆统计。

仅向可信脚本单独授予变更权限，例如 `SessionOptions(processAccess = ProcessAccess(changePriority = true))`。`changePriority` 可修改应用主线程的 nice 值，`changeIdentity` 允许请求修改应用自身的用户或组。实际变更受 Android 权限约束，可能影响同一应用的其他会话，关闭后不会自动还原。普通应用不能借此获得额外系统权限。详见[逐项行为和数据来源](NODE_API_144.md)。

### 网络与流

脚本联网需要应用具有 `INTERNET` 权限，并遵守 Android 网络安全策略。`NetworkAccess` 按协议、主机和端口匹配 HTTP 来源，`fetch` 不自动跟随重定向。文件读写和 HTTP 正文不设固定字节配额。文件流、`fetch`、`node:http` 和 `node:https` 支持分段读写。

DNS 和出站套接字通过 `SessionOptions.socketAccess` 单独授权。域名查询与连接权限独立，授权 HTTP 来源不会允许任意套接字连接。

```kotlin
val sockets = SocketAccess(
    endpoints = setOf(SocketEndpoint("api.example.org", 443, Transport.TLS)),
    lookups = setOf("api.example.org"),
)
```

在宿主创建会话时传入 `SessionOptions(networkAccess = NetworkAccess(setOf("https://example.com")))`，即可用标准模块处理该来源的响应。用 `session.execute` 运行下列脚本。

```js
const { Readable } = require('node:stream')
const { text } = require('node:stream/consumers')
const response = await fetch('https://example.com/')
await text(Readable.fromWeb(response.body))
```

[独立网络用例](../app/src/androidTest/assets/node-client.cjs)可以在原生 Node.js 和系统引擎中直接运行。它在同一来源对照 `http.get()` 或 `https.get()` 与 `fetch()`，不需要第三方 npm 包。流式读写、错误与证书策略见[兼容清单](NODE_MODULES.md)。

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

需要让脚本切换和恢复 TLS 或 HTTPS 服务端会话时，可传入 `ListenEndpoint(port = 0, tlsContextFactory = { createServerContext() })`，由宿主的 `createServerContext()` 每次创建具有相同证书和信任策略的新 SSLContext。也可由脚本提供证书与私钥。`getTicketKeys()` 返回的 48 字节 Buffer 只在当前脚本会话内标识系统上下文，`setTicketKeys()` 只影响后续握手。系统票据密钥不会交给脚本。详见[监听与连接](NODE_MODULES.md)。

## WebView 页面

只需依赖 `webview`，导入 `android.jsruntime.webview.WebPage`。页面可直接打开 HTTP 或 HTTPS 网址，或加载本地 HTML。两种页面都可以加载网络资源、点击链接和跟随重定向。联网需要宿主声明 `INTERNET` 权限，HTTP 遵循应用的网络安全配置。页面不继承沙箱的宿主函数和授权。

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

单独为一个页面选用 Gecko 时，可以通过 `WebPage.openWith` 传入页面引擎，让系统沙箱继续处理无页面脚本。按应用切换内核会影响整个主进程。提供程序安装、签名校验、非 SDK 接口限制和还原方式见 [Gecko WebView 与内核切换](GECKO.md)。

参见[示例应用](../app/README.md)、[执行方式与页面能力](COMPATIBILITY.md)和 [Node.js 受限接口复核](NODE_FOLLOWUP.md)。
