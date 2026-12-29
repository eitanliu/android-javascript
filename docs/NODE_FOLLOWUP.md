# Node.js 剩余接口复核

## 本轮 18 个路径

按[本轮起始名单](../js/test/audit/platform-initial.json)复核。默认和内存卷两种文件模式的名称结果一致。顶层与子命名空间分别计数，同一系统差异可能出现两次。

| 分类 | 起点缺少 | 默认新增 | 默认仍缺 | 开启发行信息后另增 | 开启后仍缺 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 顶层名称 | 5 | 4 | 1 | 0 | 1 |
| 成员路径 | 8 | 8 | 0 | 0 | 0 |
| 子命名空间 | 5 | 1 | 4 | 3 | 1 |

默认新增中有 3 项仅支持平台禁用时的错误行为，另有 2 个 TLS Finished 方法只对齐未握手和销毁后的状态。握手成功后客户端与服务端均报告 ENOTSUP。客户端会话 Buffer 和服务端 48 字节标识只在当前脚本会话内生效，不能与桌面 Node.js 交换或跨进程使用。系统保管真实票据密钥。

发行字段只在 `SessionOptions(useNodeReleaseMetadata = true)` 时按目标版本提供。实测值、信号别名和两种配置的清点见[设备快照](NODE_API_AUDIT.md)，双向握手见[测试记录](TESTING.md)。

| API | 实际支持 | 支持条件或未对齐原因 | 主要用例 |
| --- | --- | --- | --- |
| `constants.OPENSSL_VERSION_NUMBER` | 平台兼容宏 | 已识别的 Android 系统 Conscrypt 使用对应 AOSP 发行版 BoringSSL 的 OpenSSL 兼容宏。API 35 实测为 0x1010107f。该常量不表示提供程序的更新版本，其他实现和未知版本不推断。 | [NodeApiTest](../runtime/src/androidTest/java/android/jsruntime/compat/NodeApiTest.kt) |
| `constants.SIGINFO` | 系统无此信号 | Node 按系统宏导出信号。macOS 的 SIGINFO 编号为 29，四种 Android ABI 的 29 均为 SIGIO 和 SIGPOLL。Android 不提供 SIGINFO，按名称发送时报告 ERR_UNKNOWN_SIGNAL。 | [parity-signals](../js/test/contracts/parity-signals.js)、[NodeApiTest](../runtime/src/androidTest/java/android/jsruntime/compat/NodeApiTest.kt) |
| `crypto.setEngine` | 仅错误分支 | 仅支持参数校验和未编入自定义引擎的分支。类型错误为 ERR_INVALID_ARG_TYPE，其他调用为 ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED。本机启用了 ENGINE 的 Node 对不存在的引擎报 ERR_CRYPTO_ENGINE_UNKNOWN，Android 没有可切换的 OpenSSL ENGINE。 | [parity-platform](../js/test/contracts/parity-platform.js)、[native](../js/test/audit/native.cjs) |
| `process.dlopen` | 仅错误分支 | 按 Node 禁用扩展的行为，在读取参数前抛出 ERR_DLOPEN_DISABLED。已验证 .node 路径解析、动态导入、失败缓存清理和包的脚本回退。系统引擎没有 Node-API 装载环境，不能执行原生扩展。 | [parity-platform](../js/test/contracts/parity-platform.js)、[addon](../js/test/audit/addon.cjs)、[NodeTest](../runtime/src/androidTest/java/android/jsruntime/NodeTest.kt) |
| `process.execve` | 仅错误分支 | 脚本 isolate 与其他会话共享进程，按原生 Worker 行为在参数校验前抛出 ERR_WORKER_UNSUPPORTED_OPERATION，并在首次调用时发出实验性警告。没有可独立替换的进程映像。 | [parity-platform](../js/test/contracts/parity-platform.js)、[native](../js/test/audit/native.cjs) |
| `https.Server.prototype.getTicketKeys` | 会话内轮换 | 继承 TLS 服务的行为。每次返回 48 字节 Buffer 副本，在当前脚本会话内标识服务端 TLS 上下文。Android 保管实际票据密钥，标识不能导出密钥或跨进程使用。 | [parity-ticket-keys](../js/test/contracts/parity-ticket-keys.js)、[ticket-rotation](../js/test/audit/ticket-rotation.cjs)、[TlsServerSessionTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsServerSessionTest.kt) |
| `https.Server.prototype.setTicketKeys` | 会话内轮换 | HTTPS 请求使用对应的 TLS 上下文。在同一授权监听端点和相同认证配置下，为后续握手切换或恢复上下文。需脚本证书和密钥或宿主工厂，仅有固定宿主上下文时报告 ERR_TLS_TICKET_KEYS_UNSUPPORTED。 | [parity-ticket-keys](../js/test/contracts/parity-ticket-keys.js)、[ticket-rotation](../js/test/audit/ticket-rotation.cjs)、[TlsServerSessionTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsServerSessionTest.kt) |
| `tls.Server.prototype.getTicketKeys` | 会话内轮换 | 每次返回 48 字节 Buffer 副本，在当前脚本会话内标识服务端 TLS 上下文。Android 保管实际票据密钥，标识不能导出密钥或跨进程使用。 | [parity-ticket-keys](../js/test/contracts/parity-ticket-keys.js)、[ticket-rotation](../js/test/audit/ticket-rotation.cjs)、[TlsServerSessionTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsServerSessionTest.kt) |
| `tls.Server.prototype.setTicketKeys` | 会话内轮换 | 在同一授权监听端点和相同认证配置下，为后续握手切换或恢复上下文。需脚本证书和密钥或宿主工厂，仅有固定宿主上下文时报告 ERR_TLS_TICKET_KEYS_UNSUPPORTED。 | [parity-ticket-keys](../js/test/contracts/parity-ticket-keys.js)、[ticket-rotation](../js/test/audit/ticket-rotation.cjs)、[TlsServerSessionTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsServerSessionTest.kt) |
| `tls.TLSSocket.prototype.getFinished` | 仅生命周期状态 | 未握手返回 undefined，销毁后返回 null。握手成功后 Node.js 返回本端 Finished 的 Buffer 副本，Android 系统不公开这些字节，调用抛出 ENOTSUP。 | [parity-tls-finished-state](../js/test/contracts/parity-tls-finished-state.js)、[native](../js/test/audit/native.cjs)、[NodeApiTest](../runtime/src/androidTest/java/android/jsruntime/compat/NodeApiTest.kt)、[tls-finished](../js/compat/tls-finished.mjs)、[NodeTlsLoopback](../runtime/src/androidTest/java/android/jsruntime/net/tls/NodeTlsLoopback.kt) |
| `tls.TLSSocket.prototype.getPeerFinished` | 仅生命周期状态 | 未握手返回 undefined，销毁后返回 null。握手成功后 Node.js 返回对端 Finished 的 Buffer 副本，Android 系统不公开这些字节，调用抛出 ENOTSUP。 | [parity-tls-finished-state](../js/test/contracts/parity-tls-finished-state.js)、[native](../js/test/audit/native.cjs)、[NodeApiTest](../runtime/src/androidTest/java/android/jsruntime/compat/NodeApiTest.kt)、[tls-finished](../js/compat/tls-finished.mjs)、[NodeTlsLoopback](../runtime/src/androidTest/java/android/jsruntime/net/tls/NodeTlsLoopback.kt) |
| `tls.TLSSocket.prototype.getSession` | 会话内复用 | 返回当前脚本会话持有的系统 TLS 上下文引用副本。握手前为 undefined，关闭后为 null。TLS 1.3 完整握手后须等系统接收票据。服务端引用只标识本连接。不能跨会话、跨进程或交给桌面 Node 解码。 | [tls-resume](../js/test/audit/tls-resume.cjs)、[TlsSessionTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsSessionTest.kt)、[tls-peer](../js/test/audit/tls-peer.cjs) |
| `tls.TLSSocket.prototype.setSession` | 会话内复用 | 握手前可传 Buffer、字节视图或 latin1 字符串，tls.connect 和 TLSSocket 的 session 选项也接受凭据。直接传 null 报 ERR_INVALID_ARG_TYPE。只复用同一脚本会话、目标、服务名和认证策略下的系统状态，最终以握手结果为准。 | [tls-resume](../js/test/audit/tls-resume.cjs)、[TlsSessionTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsSessionTest.kt)、[tls-peer](../js/test/audit/tls-peer.cjs) |
| `crypto.constants.OPENSSL_VERSION_NUMBER` | 平台兼容宏 | 与 constants.OPENSSL_VERSION_NUMBER 使用同一平台兼容宏。两个入口及 constants 绑定均为只读数值，不代表设备安全补丁版本。 | [NodeApiTest](../runtime/src/androidTest/java/android/jsruntime/compat/NodeApiTest.kt) |
| `os.constants.signals.SIGINFO` | 系统无此信号 | Android 系统未定义 SIGINFO。信号表只读，编号 29 对应 SIGIO 与 SIGPOLL。将 SIGINFO 用作退出码转换参数时报告 ERR_INVALID_ARG_VALUE，设置报告信号时报告 ERR_UNKNOWN_SIGNAL。 | [parity-signals](../js/test/contracts/parity-signals.js)、[NodeApiTest](../runtime/src/androidTest/java/android/jsruntime/compat/NodeApiTest.kt) |
| `process.release.headersUrl` | 可选发行信息 | 默认 Android 身份没有 Node 原生扩展头文件。启用 useNodeReleaseMetadata 时给出目标 Node.js 版本的官方头文件地址，不提供在 Android 加载原生扩展的能力。 | [release](../js/test/audit/release.cjs)、[NodeApiTest](../runtime/src/androidTest/java/android/jsruntime/compat/NodeApiTest.kt)、[NodeTest](../runtime/src/androidTest/java/android/jsruntime/NodeTest.kt) |
| `process.release.lts` | 可选发行信息 | Android 运行库没有 Node 的 LTS 代号。启用 useNodeReleaseMetadata 后，目标版本属于 LTS 时读取其真实代号。本次为 Krypton。 | [release](../js/test/audit/release.cjs)、[NodeApiTest](../runtime/src/androidTest/java/android/jsruntime/compat/NodeApiTest.kt)、[NodeTest](../runtime/src/androidTest/java/android/jsruntime/NodeTest.kt) |
| `process.release.sourceUrl` | 可选发行信息 | 默认 Android 身份没有对应的 Node 源码发行包。启用 useNodeReleaseMetadata 后指向构建运行库时目标 Node.js 版本的官方源码地址。 | [release](../js/test/audit/release.cjs)、[NodeApiTest](../runtime/src/androidTest/java/android/jsruntime/compat/NodeApiTest.kt)、[NodeTest](../runtime/src/androidTest/java/android/jsruntime/NodeTest.kt) |

## 原始 31 个缺项的累计结果

按[上轮起始名单](../js/test/audit/review-initial.json)累计核对，表中采用默认 Android 身份。上面的 18 个路径已在此表中计数，后面逐项列出其余 13 个路径。

| 分类 | 起点缺少 | 累计新增导出 | 默认仍缺 |
| --- | ---: | ---: | ---: |
| 顶层名称 | 12 | 11 | 1 |
| 成员路径 | 13 | 13 | 0 |
| 子命名空间 | 6 | 2 | 4 |

新增导出包含受限实现。身份与调度的验证见 [process-control](../js/test/audit/process-control.cjs)、[ProcessAccessTest](../runtime/src/androidTest/java/android/jsruntime/process/ProcessAccessTest.kt)，握手见 [TlsSocketTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsSocketTest.kt)、[TlsServerTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsServerTest.kt)、[TlsTransportTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsTransportTest.kt)，异常终止见 [TerminationReportTest](../runtime/src/androidTest/java/android/jsruntime/session/TerminationReportTest.kt)。

### 顶层名称

| API | 当前状态 | 支持条件或未对齐原因 |
| --- | --- | --- |
| `os.setPriority` | 受限 | 需 changePriority。单参数、PID 0 和当前逻辑 PID 作用于 Android 应用主线程。使用系统 setpriority 并回读，已验证 nice 值实际增加 1。其他 PID 不会传给系统，提高优先级仍受内核权限限制。 |
| `process.initgroups` | 受限 | 需 changeIdentity。按用户名或用户 ID 和附加组调用系统 initgroups。Android 的实现依赖 setgroups，普通应用策略禁止此调用，返回 EPERM。 |
| `process.setegid` | 受限 | 需 changeIdentity。支持组名和数字，设置当前有效组成功。普通应用的系统调用过滤生效时请求其他有效组返回 EPERM，原组保持不变。 |
| `process.seteuid` | 受限 | 需 changeIdentity。校验用户标识，设置当前有效用户成功。普通应用的系统调用过滤生效时请求其他有效用户返回 EPERM，原用户保持不变。 |
| `process.setgid` | 受限 | 需 changeIdentity。设置当前实际组成功。普通应用的系统调用过滤生效时请求其他实际组返回 EPERM，原组保持不变。 |
| `process.setgroups` | 受限 | 需 changeIdentity。校验数组、逐项解析组标识，系统允许时调用 setgroups。普通应用即使传入当前补充组仍收到 EPERM，已核对原生子进程与 Android。 |
| `process.setuid` | 受限 | 需 changeIdentity。按数字和当前 Android 应用用户名验证同值成功。切换实际用户需系统允许 setuid，API 35 普通应用返回 EPERM，原身份保持不变。 |

### 成员路径

| API | 当前状态 | 支持条件或未对齐原因 |
| --- | --- | --- |
| `tls.TLSSocket.prototype.enableTrace` | 已导出 | 对当前套接字启用记录跟踪。系统经过底层连接的记录会向 onConsole 交付方向、协议版本、类型与长度。不输出正文、私钥及完整的 OpenSSL 诊断文本。 |
| `tls.TLSSocket.prototype.getEphemeralKeyInfo` | 已导出 | 在客户端按系统连接公开的 ServerHello 或 ServerKeyExchange 读取协商组，已核对 TLS 1.2 和 1.3。服务端返回 null，未知组不推测参数。 |
| `tls.TLSSocket.prototype.getTLSTicket` | 已导出 | 返回已验证连接实际收到的 TLS 1.2 NewSessionTicket 内容副本。没有票据时为 undefined。系统未公开 TLS 1.3 加密握手后的票据。 |
| `tls.TLSSocket.prototype.renegotiate` | 已导出 | TLS 1.3 与原生一致，返回 false 并回调 ERR_SSL_WRONG_SSL_VERSION。TLS 1.2 提交系统握手请求，API 35 未产生二次握手，回调 ERR_TLS_RENEGOTIATION_UNSUPPORTED。 |
| `tls.TLSSocket.prototype.setKeyCert` | 已导出 | 在服务端 ALPNCallback 中为当前握手选择证书和密钥，已验证真实对端证书。客户端身份应在连接选项中提供，不能替换已完成握手的身份。 |

### 子命名空间

| API | 当前状态 | 支持条件或未对齐原因 |
| --- | --- | --- |
| `process.report.reportOnFatalError` | 已导出 | 默认关闭，开启后在求值和配置变化时同步报告快照。系统异常终止回调可向授权目录或指定标准流写出 FatalError。不能在已终止的 isolate 内重取栈，纯内存卷无法保留崩溃后的文件。 |

## 原有的 128 个受限顶层 API

每个名称只列一次。下表给出主要验证入口，逐项限制、数据归属和保留原因见[顶层复核](NODE_API_144.md)。具体运行结果见[测试记录](TESTING.md)。用例覆盖表中条件，不代表已验证全部参数、设备和系统版本。

| 模块 | 受限名称 | 复核内容 | 主要用例 |
| --- | --- | --- | --- |
| constants | `RTLD_GLOBAL`、`RTLD_LAZY`、`RTLD_LOCAL`、`RTLD_NOW` | 平台标志及别名 | [parity-namespaces](../js/test/contracts/parity-namespaces.js) |
| constants | `defaultCoreCipherList` | 默认套件来源 | [parity-tls](../js/test/contracts/parity-tls.js) |
| crypto | `Certificate`、`parsePKCS12` | 签名请求、公钥、口令及证书链 | [rsa](../js/test/audit/rsa.cjs)、[CertificateTest](../runtime/src/androidTest/java/android/jsruntime/compat/CertificateTest.kt) |
| crypto | `DiffieHellman`、`DiffieHellmanGroup`、`createDiffieHellman`、`createDiffieHellmanGroup`、`getDiffieHellman` | 命名组、自定义参数和双向结果 | [parity-dh](../js/test/contracts/parity-dh.js) |
| crypto | `checkPrime`、`checkPrimeSync`、`generatePrime`、`generatePrimeSync` | 大小、类型、余数与回调错误 | [parity-dh](../js/test/contracts/parity-dh.js) |
| crypto | `fips`、`secureHeapUsed`、`setFips` | 未启用状态、关闭请求及堆统计 | [parity-dh](../js/test/contracts/parity-dh.js) |
| crypto | `encapsulate`、`decapsulate` | 密文与共享结果跨端互验 | [parity-kem](../js/test/contracts/parity-kem.js)、[key-exchange](../js/test/audit/key-exchange.cjs)、[rsa](../js/test/audit/rsa.cjs) |
| crypto | `privateDecrypt`、`privateEncrypt`、`publicDecrypt`、`publicEncrypt` | 密钥格式、摘要、标签和往返 | [rsa.test](../js/test/rsa.test.cjs)、[CertificateTest](../runtime/src/androidTest/java/android/jsruntime/compat/CertificateTest.kt) |
| dns | `getServers`、`setServers` | 地址规范化、真实服务器、来源和重试 | [parity-dns-servers](../js/test/contracts/parity-dns-servers.js)、[dns-wire](../js/test/audit/dns-wire.cjs)、[DnsTest](../runtime/src/androidTest/java/android/jsruntime/net/DnsTest.kt) |
| events | `EventEmitterAsyncResource` | 资源编号、回调作用域与销毁 | [parity-async-resource](../js/test/contracts/parity-async-resource.js) |
| fs | `Utf8Stream` | 同步选项、缓冲、重新打开和结束 | [utf8-log](../js/test/host-contracts/utf8-log.js)、[indirect-files](../js/test/host-contracts/indirect-files.js) |
| fs | `accessSync`、`existsSync`、`readFileSync`、`writeFileSync`、`appendFileSync` | 实时文件、错误及变体调用 | [synchronous](../js/test/host-contracts/synchronous.js)、[indirect-files](../js/test/host-contracts/indirect-files.js)、[HostCallsTest](../runtime/src/androidTest/java/android/jsruntime/bridge/HostCallsTest.kt) |
| fs | `chmod`、`chmodSync`、`chown`、`chownSync`、`lchmod`、`lchmodSync`、`lchown`、`lchownSync` | 权限位、归属与链接自身 | [metadata](../js/test/host-contracts/metadata.js)、[synchronous](../js/test/host-contracts/synchronous.js)、[HostFilesTest](../runtime/src/androidTest/java/android/jsruntime/storage/HostFilesTest.kt) |
| fs | `fchmod`、`fchmodSync`、`fchown`、`fchownSync`、`fstatSync` | 改名和同名替换后的句柄归属 | [descriptor](../js/test/host-contracts/descriptor.js)、[metadata](../js/test/host-contracts/metadata.js) |
| fs | `closeSync`、`openSync`、`readSync`、`readvSync`、`writeSync`、`writevSync` | 定位读写、多缓冲区和关闭 | [synchronous](../js/test/host-contracts/synchronous.js)、[descriptor](../js/test/host-contracts/descriptor.js) |
| fs | `fdatasyncSync`、`fsyncSync`、`ftruncateSync`、`truncateSync` | 刷盘与长度变化 | [synchronous](../js/test/host-contracts/synchronous.js) |
| fs | `futimes`、`futimesSync`、`lutimes`、`lutimesSync`、`utimesSync` | 小数秒、句柄和链接时间 | [timestamps](../js/test/host-contracts/timestamps.js)、[metadata](../js/test/host-contracts/metadata.js) |
| fs | `copyFileSync`、`cpSync`、`renameSync` | 复制选项、冲突和目标替换 | [links-copy](../js/test/host-contracts/links-copy.js)、[synchronous](../js/test/host-contracts/synchronous.js) |
| fs | `globSync` | 目录排除、文件 URL、链接和循环 | [glob](../js/test/host-contracts/glob.js) |
| fs | `link`、`linkSync` | 硬链接或系统拒绝的错误号 | [synchronous](../js/test/host-contracts/synchronous.js)、[HostFilesTest](../runtime/src/androidTest/java/android/jsruntime/storage/HostFilesTest.kt) |
| fs | `lstatSync`、`statSync`、`readlink`、`readlinkSync`、`realpathSync`、`symlink`、`symlinkSync` | 链接解析、路径边界及元数据 | [links-copy](../js/test/host-contracts/links-copy.js)、[metadata](../js/test/host-contracts/metadata.js) |
| fs | `mkdirSync`、`mkdtempDisposableSync`、`mkdtempSync`、`rmSync`、`rmdirSync`、`unlinkSync` | 目录创建、自动清理和递归删除 | [synchronous](../js/test/host-contracts/synchronous.js)、[CapacityTest](../runtime/src/androidTest/java/android/jsruntime/CapacityTest.kt) |
| fs | `opendirSync`、`readdirSync` | 目录项、递归与关闭 | [file-streams](../js/test/host-contracts/file-streams.js)、[synchronous](../js/test/host-contracts/synchronous.js) |
| fs | `statfs`、`statfsSync` | 块数、inode 和整数类型 | [metadata](../js/test/host-contracts/metadata.js)、[synchronous](../js/test/host-contracts/synchronous.js) |
| fs | `unwatchFile`、`watch`、`watchFile` | 递归注册、变动、取消和关闭 | [watch](../js/test/host-contracts/watch.js)、[HostFilesTest](../runtime/src/androidTest/java/android/jsruntime/storage/HostFilesTest.kt) |
| http | `setGlobalProxyFromEnv` | 排除规则、认证、代理与目标双重验证 | [http-exchange](../js/test/audit/http-exchange.cjs)、[HttpProxyTest](../runtime/src/androidTest/java/android/jsruntime/net/http/HttpProxyTest.kt) |
| net | `BoundSocket` | 预留、接管、源端口和释放 | [bound-socket](../js/test/host-contracts/bound-socket.js)、[SocketTest](../runtime/src/androidTest/java/android/jsruntime/net/SocketTest.kt)、[ServerTest](../runtime/src/androidTest/java/android/jsruntime/net/ServerTest.kt) |
| perf_hooks | `eventLoopUtilization` | 累计与两次采样差值 | [parity-histogram](../js/test/contracts/parity-histogram.js) |
| perf_hooks | `importHistogram` | 64 位计数、加权状态与跨端导出 | [histograms](../js/test/audit/histograms.cjs)、[parity-histogram](../js/test/contracts/parity-histogram.js) |
| process | `abort` | 仅终止当前会话及退出码 | [RuntimeTest](../runtime/src/androidTest/java/android/jsruntime/RuntimeTest.kt) |
| process | `allowedNodeEnvironmentFlags`、`config` | 启动选项和构建信息 | [parity-process-state](../js/test/contracts/parity-process-state.js) |
| process | `domain` | 默认值、进入与退出、绑定和错误交付 | [parity-process-state](../js/test/contracts/parity-process-state.js)、[parity-domain](../js/test/contracts/parity-domain.js) |
| process | `availableMemory`、`cpuUsage`、`resourceUsage`、`threadCpuUsage` | 数据来源、计数及差值 | [process-query](../js/test/host-contracts/process-query.js)、[ProcessAccessTest](../runtime/src/androidTest/java/android/jsruntime/process/ProcessAccessTest.kt) |
| process | `binding` | 常量、类型、字节和错误表 | [parity-bindings](../js/test/contracts/parity-bindings.js) |
| process | `chdir`、`loadEnvFile` | 工作目录及环境隔离 | [synchronous](../js/test/host-contracts/synchronous.js)、[HostCallsTest](../runtime/src/androidTest/java/android/jsruntime/bridge/HostCallsTest.kt) |
| process | `debugPort` | 值域和赋值语义 | [parity-debug-port](../js/test/contracts/parity-debug-port.js) |
| process | `exit`、`reallyExit`、`finalization` | 退出事件、顺序及终止通知 | [exit-19](../js/test/process-exit/exit-19.js)、[immediate-11](../js/test/process-exit/immediate-11.js)、[finalization-17](../js/test/process-exit/finalization-17.js) |
| process | `getegid`、`geteuid`、`getgid`、`getgroups`、`getuid` | 宿主用户、组与应用归属 | [process-query](../js/test/host-contracts/process-query.js)、[ProcessAccessTest](../runtime/src/androidTest/java/android/jsruntime/process/ProcessAccessTest.kt) |
| process | `kill` | 信号 0、监听和默认动作 | [handled-33](../js/test/process-exit/handled-33.js)、[terminate-143](../js/test/process-exit/terminate-143.js)、[RuntimeTest](../runtime/src/androidTest/java/android/jsruntime/RuntimeTest.kt) |
| process | `report` | 标准流、授权卷、报告信号和异常终止 | [report-signal](../js/test/host-contracts/report-signal.js)、[parity-memory-report](../js/test/contracts/parity-memory-report.js)、[TerminationReportTest](../runtime/src/androidTest/java/android/jsruntime/session/TerminationReportTest.kt) |
| process | `setSourceMapsEnabled` | 映射开关和原文件栈位置 | [parity-memory-source-maps](../js/test/contracts/parity-memory-source-maps.js)、[workspace](../js/test/audit/workspace.cjs)、[NodeTest](../runtime/src/androidTest/java/android/jsruntime/NodeTest.kt) |
| process | `setUncaughtExceptionCaptureCallback` | 注册、冲突和错误交付 | [parity-process-state](../js/test/contracts/parity-process-state.js)、[capture-23](../js/test/process-exit/capture-23.js) |
| process | `umask` | 掩码与新建文件权限 | [metadata](../js/test/host-contracts/metadata.js) |
| tls | `CLIENT_RENEG_LIMIT`、`CLIENT_RENEG_WINDOW`、`DEFAULT_ECDH_CURVE` | 默认值和系统握手能力 | [parity-tls](../js/test/contracts/parity-tls.js)、[TlsSocketTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsSocketTest.kt) |
| tls | `SecureContext`、`createSecureContext` | 配置、身份和服务端握手 | [parity-tls](../js/test/contracts/parity-tls.js)、[TlsServerTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsServerTest.kt) |
| tls | `getCACertificates`、`getCertificateCompressionAlgorithms`、`setDefaultCACertificates` | 来源、能力、更新与错误 | [parity-tls](../js/test/contracts/parity-tls.js)、[TlsSocketTest](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsSocketTest.kt) |
| util | `setTraceSigInt` | 信号中断和堆栈 | [interrupt-130](../js/test/process-exit/interrupt-130.js)、[RuntimeTest](../runtime/src/androidTest/java/android/jsruntime/RuntimeTest.kt) |
| util | `transferableAbortController`、`transferableAbortSignal` | 信号转移、原因及多接收者 | [parity-transfer](../js/test/contracts/parity-transfer.js)、[parity-event-target](../js/test/contracts/parity-event-target.js) |
