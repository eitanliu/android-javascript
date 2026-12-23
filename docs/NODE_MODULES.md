# Node.js 模块兼容清单

以 29 个共有模块为基线。每个模块可用普通名称或 `node:` 前缀加载。下表列出实现范围、实际检查过的行为及与桌面环境的差异。可导入不代表覆盖了该模块的全部 API。

## 加载规则

- `runModule()` 从项目根入口启动，支持指定文件、package.json 的 main、目录 index、JSON、作用域包、嵌套 node_modules、包自引用、imports 与条件 exports。包条件按定义顺序匹配 node、当前加载方式和 default，支持简单星号映射。
- `require` 执行 CommonJS，支持 require.main、resolve、resolve.paths、cache、extensions、module.parent、children 和循环引用。初始化失败移除缓存。另提供 module.createRequire、isBuiltin 和 builtinModules。
- `execute` 可直接使用静态 import、动态 import() 和顶层 await。加载 .mjs 或 type 为 module 的 .js 文件时，支持默认导出、具名导出、转导出、import.meta 与异步初始化。入口返回命名空间的 JSON 表示。普通 evaluate 使用引擎自己的脚本语义。
- ESM 导入的局部变量按加载时取值，未实现完整的实时绑定、循环链接与自定义加载钩子。CommonJS 不能同步 require ES 模块。复杂循环、TypeScript 或需要转译的语法应先预打包。没有设备端安装、生命周期脚本、原生插件或 shell。

## 模块逐项对照

| 模块 | 功能及验证 | 差异与边界 |
| --- | --- | --- |
| assert | 普通及 strict 断言、深比较、throws、rejects、match | 异常文本、堆栈与跨引擎对象判断可能不同 |
| buffer | 编解码、二进制拼接、字节视图、Base64、isAscii、isUtf8、Blob 和 File | 不共享原生内存池，实际可分配量受 isolate 限制 |
| console | 系统日志回调、自定义 Console 输出流、格式化、分组、计数、计时和断言 | 表格以文本呈现，无终端控制和调试器录制 |
| constants | 文件标志、错误号和信号常量，验证只读标志及 ENOENT | 兼容常量不代表设备内核 ABI，不用于直接调用系统接口 |
| crypto | 系统随机数、UUID、摘要、HMAC、PBKDF2、AES-GCM、Ed25519 和 subtle.digest | 同步随机池 64 KiB，余量不足时拒绝本次读取，异步按需请求。GCM 在 final 返回数据，标签固定 16 字节。签名接口使用原始密钥字节，未提供完整 KeyObject 或 WebCrypto。JS 比较不承诺硬件级恒定时间 |
| dgram | 已授权 UDP 目标的发送、接收、端口和原始字节往返 | 首次发送绑定远端，不支持监听服务、多播或切换远端 |
| diagnostics_channel | 频道复用、订阅、发布、取消和订阅状态 | 无订阅时返回 false。无进程级诊断或异步上下文存储 |
| dns | lookup、resolve4、resolve6、resolve 的 A 与 AAAA 查询及 Promise 入口，验证允许与拒绝 | 按主机单独授权，使用系统地址解析，不支持自选服务器、TTL 或完整记录类型 |
| events | EventEmitter、once、异步迭代、关闭事件、取消和错误传递 | 未覆盖所有 EventTarget 与捕获拒绝选项 |
| fs | 真实目录的异步读写、追加、列目录、建目录、访问、状态、删除。内存模式支持同步读写、流及改写后重新加载 | 两种模式互斥。宿主目录无同步 I/O，单文件限制 1 MiB。虚拟卷随会话销毁，不回写项目 |
| http | get、request、分次写入、响应事件、POST 与取消。createServer 支持请求头、分块请求体、状态和响应头、HEAD | 客户端按完整来源授权，不自动跳转或共享 Cookie。服务端限回环，每条连接处理一个请求 |
| https | 与 HTTP 共用客户端，已验证拒绝不受信任证书。createServer 已验证带服务端证书的回环请求与响应 | 证书上下文由宿主提供，不支持脚本传入密钥。未验证公网成功请求 |
| net | IP 判断、授权 TCP 连接、Server 与 createServer、listen、address、getConnections、close 和会话回收 | 仅可监听明确授权的回环端点，不提供 Unix 域套接字或底层描述符 |
| os | 平台、架构、系统版本、字节序、并行度及兼容常量 | 不披露真实账号、主机名、网卡和详细 CPU 信息。内存和运行时间按沙箱口径，空闲量、系统负载为占位值 |
| path | POSIX 与 Win32 的拼接、解析、格式化、正规化、相对路径和命名空间 | 默认根目录为 /，没有平台驱动器工作目录或完整 glob 匹配 |
| perf_hooks | mark、measure、Observer、timerify、直方图与清理 | 记录会话事件，无原生 GC、事件循环延迟或系统性能跟踪。缺少原生时钟时按毫秒采样 |
| process | argv、cwd、arch、platform、事件、nextTick、hrtime、标准输出 | env 与设备环境隔离，pid 为 0，version 为空，内存仅报告配置上限。无进程控制，nextTick 使用微任务队列 |
| querystring | 重复键、最大字段数、分隔符、自定义编码、损坏 UTF-8 回退、转义与反转义 | 不把方括号键自动变成嵌套对象 |
| stream | Readable、Writable、Transform、Duplex、管道、迭代器、Web 流转换 | 按块适配，未覆盖所有背压、BYOB 与底层文件句柄行为 |
| stream/consumers | text、json、buffer、arrayBuffer 和 blob，验证跨块 UTF-8 | 先汇总内存数据，不适合无限流 |
| stream/promises | pipeline、finished、结束通知 | 依赖 JS 流实现，未覆盖所有原生流选项 |
| string_decoder | StringDecoder 分块解码，验证跨块中文字符 | 可用编码取决于兼容层的 Buffer |
| timers | timeout、interval、immediate、参数传递及清除 | 使用数字句柄与宿主调度，无 ref 和 unref 语义 |
| timers/promises | 延迟值、立即值、异步迭代、scheduler、AbortSignal | interval 随消费者推进，未模拟事件循环的全部调度阶段 |
| tls | 出站连接、证书链与主机名校验、createServer、secureConnection、本地加密往返、错误主机名拒绝 | TLS 身份由宿主配置，不允许脚本关闭验证，不提供自定义 SNI 回调或客户端证书协商选项 |
| trace_events | 多组类别启停、去重、状态与清空 | 仅管理会话内类别，不输出原生跟踪文件 |
| url | WHATWG URL、搜索参数、旧式 parse、format、resolve、文件 URL 转换与错误码 | resolve 返回 URL 本身，不额外包裹引号。文件转换按 POSIX 路径 |
| util | format、inspect、inherits、promisify、callbackify、types、深比较、去控制字符 | 输出格式与原生类型覆盖有限，未实现全部系统诊断接口 |
| zlib | gzip、deflate、raw、unzip、同步及异步解压缩、空内容往返 | 未覆盖 Brotli、Zstd 及所有压缩参数 |

## 回环服务边界

服务创建与端口绑定分开处理。默认拒绝监听，允许的地址为 127.0.0.1 和 ::1，未传主机时选用 IPv4 回环。端口 0 仅匹配临时分配请求。明文与 TLS 授权互不替代。监听器和已连接套接字共用每会话 16 个句柄的上限。

调用 close 会停止接受新连接，既有连接退出后触发关闭回调。会话销毁时同时回收监听器和客户端。HTTP 服务处理 HTTP/1.x，缓冲响应，输入与输出正文分别限制 1 MiB，头部限制 16 KiB。不支持长连接复用、协议升级或 HTTP/2。详见 [服务端测试](../runtime/src/androidTest/java/com/eitanliu/javascript/ServerTest.kt)。

## 验证入口

[共享脚本](../js/test/contracts/) 在本机构建产物与 Android 沙箱中各执行一遍。[项目加载](../runtime/src/androidTest/java/com/eitanliu/javascript/NodeTest.kt)、[HTTP](../runtime/src/androidTest/java/com/eitanliu/javascript/NetworkTest.kt) 和 [套接字](../runtime/src/androidTest/java/com/eitanliu/javascript/SocketTest.kt) 使用实际文件、临时回环服务和独立会话。当前结果与保留差异见 [验证记录](TESTING.md)。
