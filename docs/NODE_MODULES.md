# Node.js 模块兼容清单

以 29 个共有模块为基线。每个模块可用普通名称或 `node:` 前缀加载。下表按行为说明适配范围与限制。[公开 API 差异清单](NODE_API_AUDIT.md) 列出与 Node.js 24.24.0 对照时缺少的顶层名称、类成员、属性描述符及常量数值差异。行为用例和计数口径见 [测试记录](TESTING.md)。

[初始缺项逐项复核](NODE_API_144.md)列出默认模式 144 项和内存卷 86 项的实际用途、支持条件和剩余原因。最新 Android 快照分别剩余 71 项和 25 项，新增导出包含受限实现。

## 加载规则

- `runModule()` 从项目根入口启动，支持指定文件、package.json 的 main、目录 index、JSON、作用域包、嵌套 node_modules、包自引用、imports 与条件 exports。包条件按定义顺序匹配 node、当前加载方式和 default，支持简单星号映射。
- `require` 执行 CommonJS，支持 require.main、resolve、resolve.paths、cache、extensions、module.parent、children 和循环引用。初始化失败移除缓存。另提供 module.createRequire、isBuiltin 和 builtinModules。
- `execute` 可直接使用静态 import、动态 import() 和顶层 await。加载 .mjs 或 type 为 module 的 .js 文件时，支持默认导出、具名导出、转导出、import.meta 与异步初始化。入口返回命名空间的 JSON 表示。普通 evaluate 使用引擎自己的脚本语义。
- ESM 导入的局部变量按加载时取值，未实现完整的实时绑定、循环链接与自定义加载钩子。CommonJS 不能同步 require ES 模块。复杂循环、TypeScript 或需要转译的语法应先预打包。没有设备端安装、生命周期脚本、原生插件或 shell。

## 模块逐项对照

| 模块 | 功能及验证 | 差异与边界 |
| --- | --- | --- |
| assert | Assert 严格与宽松模式、部分深比较、CallTracker、异常和异步拒绝断言 | 对象原型选项、嵌套集合、跨引擎异常及错误文本仍有差异 |
| buffer | Base64URL、字节复制、编码转换、BigInt 别名、Blob、File、对象 URL | 不共享原生内存池。transcode 限 UTF-8、UTF-16LE、Latin-1 和 ASCII。对象 URL 只在当前会话内解析 |
| console | 自定义 Console 输出流、格式化、分组、计数、计时、trace、dirxml 和断言 | 表格以文本呈现，clear 只作用于声明为 TTY 的输出流，无调试器录制 |
| constants | 兼容标志、优先级、协议常量、默认套件、Android 文件标志、动态加载标志和错误号 | 数值按平台 ABI 取值。没有统一的 OpenSSL 版本或 SIGINFO，不提供动态库加载能力 |
| crypto | UUID、70 个摘要名称及别名、HMAC、PBKDF2、HKDF、scrypt、Argon2、AES-GCM、KeyObject、JWK、Ed25519、X25519、ECDH、ECDSA、X.509、RSA、PKCS#12、SPKAC、标准 MODP 组、普通素数和 ML-KEM | 同步随机池 64 KiB，GCM 在 final 返回数据且标签固定 16 字节。密钥格式、填充和组别见逐项表。无 OpenSSL 引擎切换、FIPS 提供程序或完整 WebCrypto，JS 比较不保证硬件级恒定时间 |
| dgram | 已连接 UDP、回环 bind、send、队列计数、端口和二进制往返 | UDP 监听与出站端点分别授权。无同步绑定、组播或网卡控制 |
| diagnostics_channel | 频道复用、订阅、发布、取消、store 绑定及同步、Promise 和回调跟踪 | 无订阅时返回 false。store 由调用方提供，未接入原生 async_hooks |
| dns | 地址查询、结果排序、Resolver、服务器切换、取消、反向解析及 A、AAAA、MX、TXT、SRV、SOA 等记录 | 查询名必须获授权。系统记录查询需 API 29+ 或宿主提供报文。只允许选择已授权的解析器，使用本地应答验证 |
| events | EventEmitter、once、异步迭代、取消监听、errorMonitor、异步拒绝和 EventEmitterAsyncResource | 资源编号与嵌套作用域在会话内管理，未接入原生 async_hooks。EventTarget 监听枚举有限 |
| fs | 授权目录提供异步句柄、批量读写、落盘、目录树、链接、权限、时间、监听、statfs 和 Utf8Stream。内存卷提供同步操作、链接自身设时、临时目录和模块重载 | 两种模式互斥。宿主句柄最多 32 个，仅当前会话可用。单文件限制 1 MiB，禁止越界和跟随链接。虚拟卷不回写项目，容量按会话上限估算 |
| http | Agent 排队、ClientRequest、请求头校验、POST、取消、会话代理和 WebSocket。回环服务支持分块输入、重复请求头、尾部字段、HEAD 和空闲连接清理 | HTTP 与 WebSocket 分开授权。代理不改变宿主全局设置。每条入站 HTTP 连接处理一个请求 |
| https | 安全 Agent、证书拒绝和带宿主证书的回环服务 | 信任策略由 Android 和宿主管理。未验证公网请求或完整 TLS 参数 |
| net | SocketAddress、BlockList、CIDR、地址选择、TCP 选项与超时、BoundSocket、回环服务和会话回收 | 预留端口仅限显式授权的明文回环 TCP。脚本编号不能作为原生描述符使用。地址回退为顺序尝试，BlockList 不能替代宿主权限 |
| os | 平台、架构、系统版本、字节序、并行度、当前优先级和兼容常量 | 不允许修改系统调度或读取其他 PID，不披露账号、网卡和详细 CPU 信息。内存按沙箱配置报告，空闲量和系统负载为占位值 |
| path | POSIX 与 Win32 路径拼接、格式化、命名空间和 matchesGlob | 默认根目录为 /。匹配使用 JS 实现，不保证全部扩展 glob 或驱动器工作目录语义 |
| perf_hooks | 标记、测量、观察器、资源计时、timerify、滑动窗口、直方图互操作、事件循环延迟和利用率 | 利用率按求值与宿主消息间隔估算。直方图限已验证的版本与精度，无完整网络阶段计时 |
| process | argv、cwd、模块与兼容绑定查询、nextTick、hrtime、退出、异常捕获、诊断报告、源码映射和 umask。内存卷支持 chdir 与 loadEnvFile | env 隔离，pid 为 0，version 为空。退出只关闭当前会话。无系统进程控制、原生绑定访问、用户身份切换或进程级资源计数 |
| querystring | 重复键、最大字段数、分隔符、自定义编码、损坏 UTF-8 回退、转义与反转义 | 不把方括号键自动变成嵌套对象 |
| stream | Readable、Writable、Transform、duplexPair、默认高水位、流状态和 Web 流转换 | 未覆盖所有背压、BYOB 与底层文件句柄行为 |
| stream/consumers | text、json、buffer、bytes、arrayBuffer 和 blob，验证跨块 UTF-8 | 先汇总内存数据，不适合无限流 |
| stream/promises | pipeline、finished、结束通知 | 依赖 JS 流实现，未覆盖所有原生流选项 |
| string_decoder | StringDecoder 分块解码，验证跨块中文字符 | 可用编码取决于兼容层的 Buffer |
| timers | 模块提供可 refresh、close、ref、unref 的句柄，支持取消和参数传递 | 全局计时器保留数字句柄。ref 记录引用状态，不影响 Android 进程生命周期 |
| timers/promises | 延迟值、立即值、异步迭代、scheduler、AbortSignal | interval 随消费者推进，未模拟事件循环的全部调度阶段 |
| tls | 出站握手、回环服务、SecureContext、协议与套件选择、公共根查询、附加信任限制、ALPN 编码和名称核对 | 先执行 Android 证书链及主机名校验，脚本不能扩大信任或替换宿主私钥。未开放证书压缩协商和会话密钥导出 |
| trace_events | 多组类别启停、去重、状态与清空 | 仅管理会话内类别，不输出原生跟踪文件 |
| url | WHATWG URL、URLPattern、域名编码、文件 URL 字节、HTTP 选项和旧式解析 | resolve 返回普通字符串，文件转换按 POSIX 路径 |
| util | 格式化、参数与环境解析、MIME 类型、差异比较、防抖、限流、会话内取消信号转移和系统错误查询 | 未实现跨线程信号转移或进程信号配置。堆栈依赖引擎，格式化与 CLI 选项只覆盖常用路径 |
| zlib | gzip、deflate、raw、unzip、Brotli、Zstandard、CRC32、同步、回调与流接口 | Brotli 与 Zstandard 压缩需要系统 WebAssembly 和 ArrayBuffer 传输。扩展编解码按完整帧缓冲，单次上限 8 MiB，未提供全部流式调参能力 |

## 回环服务边界

服务创建与端口绑定分开处理。默认拒绝监听，允许的地址为 127.0.0.1 和 ::1，未传主机时选用 IPv4 回环。端口 0 仅匹配临时分配请求。明文与 TLS 授权互不替代。监听器和已连接套接字共用每会话 16 个句柄的上限。

调用 close 会停止接受新连接，既有连接退出后触发关闭回调。会话销毁时同时回收监听器和客户端。HTTP 服务处理 HTTP/1.x，缓冲响应，输入与输出正文分别限制 1 MiB，头部限制 16 KiB。不支持长连接复用、协议升级或 HTTP/2。详见 [服务端测试](../runtime/src/androidTest/java/com/eitanliu/javascript/ServerTest.kt)。

## 宿主授权与运行条件

- HTTP、WebSocket、DNS、出站套接字、TCP 监听和 UDP 绑定互相独立。仅授予脚本实际需要的能力。UDP 回环绑定通过 `SocketAccess(datagramListeners = setOf(ListenEndpoint(port = 0)))` 授权。发送时另行匹配 endpoints 中的 UDP 目标。
- `SessionOptions(webSocketAccess = WebSocketAccess(setOf("wss://api.example.org")))` 只开放指定 WebSocket 来源。每会话最多 8 条连接，单条消息最多 1 MiB，接收队列最多 16 条。不共享 WebView 的 Cookie。
- `NetworkAccess(origins, proxies)` 分别限定目标和 HTTP 代理。只接受无凭据的 HTTP 代理来源。脚本在当前会话调用 `http.setGlobalProxyFromEnv(env)` 后可用返回的函数恢复原配置。
- `SocketAccess.lookups` 控制查询名。默认使用系统地址解析，API 29 起可调用系统 DNS 记录接口，也可通过 `SocketAccess.records` 注入受控应答。`dnsServers` 把规范化的服务器地址映射到宿主解析器，脚本不能改变设备 DNS。
- `SocketAccess(boundSockets = listOf(ListenEndpoint(0)))` 在创建会话时绑定一个回环地址，等待脚本调用 `new net.BoundSocket({ host: '127.0.0.1', port: 0 })` 领取。服务器用 `server.listen(handle)` 或 `server.listen({ handle })` 接管。客户端用 `new net.Socket({ handle })` 接管，连接目标仍需 endpoints 授权。一次预留只能接管一次，关闭会话会释放未使用的预留。
- `FileAccess` 的 writable 允许写入和删除，links、changeMode、changeOwner 分别控制链接管理、所有者权限和文件归属。读取或更改链接自身元数据需要 links，宿主永不跟随软链接。监听在会话关闭时停止。
- 文件句柄使用会话内编号，关闭会话后失效。需要同步操作时用 `SessionOptions(memoryFileSystem = true)`，不能与宿主目录并用。内存卷中的工作目录和环境文件不会更改 Android 宿主进程。
- `process.exit()` 和 `process.reallyExit()` 会关闭发起调用的会话。宿主通过 `JavaScriptExitException.exitCode` 获取退出码。超时、取消和直接关闭会话不会等待脚本的退出回调。
- Brotli 与 Zstandard 压缩需要系统 WebAssembly 编译及命名 ArrayBuffer 传输。扩展随 AAR 分发，无需联网下载。缺少特性时保留 gzip、deflate、CRC32 和 Zstandard 解压。实际可用接口以当前引擎检测为准。

## 验证入口

[共享脚本](../js/test/contracts/) 在本机构建产物与 Android 沙箱中各执行一遍。[项目加载](../runtime/src/androidTest/java/com/eitanliu/javascript/NodeTest.kt)、[HTTP](../runtime/src/androidTest/java/com/eitanliu/javascript/NetworkTest.kt) 和 [套接字](../runtime/src/androidTest/java/com/eitanliu/javascript/SocketTest.kt) 使用实际文件、临时回环服务和独立会话。当前结果与保留差异见 [验证记录](TESTING.md)。
