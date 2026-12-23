# Node.js 模块兼容清单

以 29 个共有模块为基线。每个模块可用普通名称或 `node:` 前缀加载。下表按行为说明适配范围与限制。[公开 API 差异清单](NODE_API_AUDIT.md) 列出与 Node.js 24.24.0 对照时缺少的顶层名称、类成员、属性描述符及常量数值差异。行为用例和计数口径见 [测试记录](TESTING.md)。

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
| constants | 兼容标志、优先级、协议常量、Android 公开的文件标志和错误号 | Android 与本机 macOS 的 errno 和标志位不同。未提供的系统常量不能作为设备 ABI 使用 |
| crypto | UUID、随机整数、70 个摘要名称及别名、HMAC、PBKDF2、HKDF、scrypt、Argon2、AES-GCM、KeyObject、JWK、Ed25519、X25519、ECDH、ECDSA、X.509 解析 | 同步随机池 64 KiB，GCM 在 final 返回数据且标签固定 16 字节。KeyObject 支持对称密钥及所列曲线，未提供通用 RSA、OpenSSL 引擎、FIPS 控制或完整 WebCrypto。JS 比较不保证硬件级恒定时间 |
| dgram | 已连接 UDP、回环 bind、send、队列计数、端口和二进制往返 | UDP 监听与出站端点分别授权。无同步绑定、组播或网卡控制 |
| diagnostics_channel | 频道复用、订阅、发布、取消、store 绑定及同步、Promise 和回调跟踪 | 无订阅时返回 false。store 由调用方提供，未接入原生 async_hooks |
| dns | 地址查询、结果排序、Resolver、取消、反向解析及 A、AAAA、MX、TXT、SRV、SOA 等记录 | 查询名必须获授权。系统记录查询需 API 29+ 或宿主提供报文；无自选 DNS 服务器。记录解码用本地报文验证，未测试公网解析 |
| events | EventEmitter、once、异步迭代、取消监听、监听数量、errorMonitor 和捕获异步拒绝 | 不提供原生 EventEmitterAsyncResource。EventTarget 的监听器枚举与跨上下文传播有限 |
| fs | 授权目录提供异步句柄、定位与批量读写、同步落盘、目录树、复制、截断、时间戳和缓冲流。内存卷提供同步操作、临时目录、Utf8Stream 和模块重载 | 两种模式互斥。宿主句柄最多 32 个，仅当前会话可用。单文件限制 1 MiB，禁止越界和跟随链接。虚拟卷不回写项目，无 statfs 或链接时间戳接口 |
| http | Agent 排队、ClientRequest、请求头校验、POST、取消、WebSocket。回环服务支持分块输入、重复请求头、尾部字段、HEAD 和空闲连接清理 | HTTP 与 WebSocket 分开授权。Agent 管理请求队列，不能控制宿主连接池和系统代理。每条入站 HTTP 连接处理一个请求 |
| https | 安全 Agent、证书拒绝和带宿主证书的回环服务 | 信任策略由 Android 和宿主管理。未验证公网请求或完整 TLS 参数 |
| net | SocketAddress、BlockList、CIDR、地址选择、TCP 选项与超时、回环服务和会话回收 | 不暴露 BoundSocket 或原生描述符。地址回退为顺序尝试。BlockList 是脚本数据结构，不能替代宿主权限 |
| os | 平台、架构、系统版本、字节序、并行度、当前优先级和兼容常量 | 不允许修改系统调度或读取其他 PID，不披露账号、网卡和详细 CPU 信息。内存按沙箱配置报告，空闲量和系统负载为占位值 |
| path | POSIX 与 Win32 路径拼接、格式化、命名空间和 matchesGlob | 默认根目录为 /。匹配使用 JS 实现，不保证全部扩展 glob 或驱动器工作目录语义 |
| perf_hooks | 标记、测量、观察器、资源计时、timerify、滑动窗口与事件循环延迟采样 | 延迟包含宿主计时器调度。无原生事件循环利用率、直方图二进制导入或完整网络阶段计时 |
| process | argv、cwd、模块查询、资源信息、nextTick、hrtime、标准输出。内存卷支持 chdir 与 loadEnvFile | env 隔离，pid 为 0，version 为空。无宿主进程控制、原生绑定、用户身份切换或完整资源统计 |
| querystring | 重复键、最大字段数、分隔符、自定义编码、损坏 UTF-8 回退、转义与反转义 | 不把方括号键自动变成嵌套对象 |
| stream | Readable、Writable、Transform、duplexPair、默认高水位、流状态和 Web 流转换 | 未覆盖所有背压、BYOB 与底层文件句柄行为 |
| stream/consumers | text、json、buffer、bytes、arrayBuffer 和 blob，验证跨块 UTF-8 | 先汇总内存数据，不适合无限流 |
| stream/promises | pipeline、finished、结束通知 | 依赖 JS 流实现，未覆盖所有原生流选项 |
| string_decoder | StringDecoder 分块解码，验证跨块中文字符 | 可用编码取决于兼容层的 Buffer |
| timers | 模块提供可 refresh、close、ref、unref 的句柄，支持取消和参数传递 | 全局计时器保留数字句柄。ref 记录引用状态，不影响 Android 进程生命周期 |
| timers/promises | 延迟值、立即值、异步迭代、scheduler、AbortSignal | interval 随消费者推进，未模拟事件循环的全部调度阶段 |
| tls | 出站握手、回环服务、协议与套件、证书读取、ALPN 编码、名称核对 | 独立名称核对支持常见 DNS 与 IP 形式，不替代 Android 原生验证。无脚本自定义信任根、协议引擎或会话密钥导出 |
| trace_events | 多组类别启停、去重、状态与清空 | 仅管理会话内类别，不输出原生跟踪文件 |
| url | WHATWG URL、URLPattern、域名编码、文件 URL 字节、HTTP 选项和旧式解析 | resolve 返回普通字符串，文件转换按 POSIX 路径 |
| util | 格式化、参数与环境解析、MIME 类型、差异比较、防抖、限流、取消和系统错误查询 | 未实现跨线程信号转移或进程信号配置。堆栈依赖引擎，格式化与 CLI 选项只覆盖常用路径 |
| zlib | gzip、deflate、raw、unzip、Brotli、Zstandard、CRC32、同步、回调与流接口 | Brotli 与 Zstandard 压缩需要系统 WebAssembly 和 ArrayBuffer 传输。扩展编解码按完整帧缓冲，单次上限 8 MiB，未提供全部流式调参能力 |

## 回环服务边界

服务创建与端口绑定分开处理。默认拒绝监听，允许的地址为 127.0.0.1 和 ::1，未传主机时选用 IPv4 回环。端口 0 仅匹配临时分配请求。明文与 TLS 授权互不替代。监听器和已连接套接字共用每会话 16 个句柄的上限。

调用 close 会停止接受新连接，既有连接退出后触发关闭回调。会话销毁时同时回收监听器和客户端。HTTP 服务处理 HTTP/1.x，缓冲响应，输入与输出正文分别限制 1 MiB，头部限制 16 KiB。不支持长连接复用、协议升级或 HTTP/2。详见 [服务端测试](../runtime/src/androidTest/java/com/eitanliu/javascript/ServerTest.kt)。

## 宿主授权与运行条件

- HTTP、WebSocket、DNS、出站套接字、TCP 监听和 UDP 绑定互相独立。仅授予脚本实际需要的能力。UDP 回环绑定通过 `SocketAccess(datagramListeners = setOf(ListenEndpoint(port = 0)))` 授权。发送时另行匹配 endpoints 中的 UDP 目标。
- `SessionOptions(webSocketAccess = WebSocketAccess(setOf("wss://api.example.org")))` 只开放指定 WebSocket 来源。每会话最多 8 条连接，单条消息最多 1 MiB，接收队列最多 16 条。不共享 WebView 的 Cookie。
- `SocketAccess.lookups` 控制查询名。默认使用系统地址解析，API 29 起可调用系统 DNS 记录接口，也可通过 `SocketAccess.records` 注入受控的 DNS 应答。脚本不能重新配置系统 DNS 服务器。
- 文件句柄使用会话内编号，关闭会话后失效。需要同步操作时用 `SessionOptions(memoryFileSystem = true)`，不能与宿主目录并用。内存卷中的工作目录和环境文件不会更改 Android 宿主进程。
- Brotli 与 Zstandard 压缩需要系统 WebAssembly 编译及命名 ArrayBuffer 传输。扩展随 AAR 分发，无需联网下载。缺少特性时保留 gzip、deflate、CRC32 和 Zstandard 解压。实际可用接口以当前引擎检测为准。

## 验证入口

[共享脚本](../js/test/contracts/) 在本机构建产物与 Android 沙箱中各执行一遍。[项目加载](../runtime/src/androidTest/java/com/eitanliu/javascript/NodeTest.kt)、[HTTP](../runtime/src/androidTest/java/com/eitanliu/javascript/NetworkTest.kt) 和 [套接字](../runtime/src/androidTest/java/com/eitanliu/javascript/SocketTest.kt) 使用实际文件、临时回环服务和独立会话。当前结果与保留差异见 [验证记录](TESTING.md)。
