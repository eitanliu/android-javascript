# Node.js 24 初始缺项逐项复核

原生基线为 macOS 上的 Node.js 24.24.0。设备为 API 35，系统 WebView 159.0.8154.107 提供 JavaScriptEngine。起始清单中的 86 个内存卷缺项全部包含在默认模式的 144 个名称内，另有 58 个名称原本只在默认模式缺少。[初始名单](../js/test/audit/initial.json)保留了这一划分。

| 模式 | 起始缺项 | 本轮新增导出，含受限实现 | 仍未导出 |
| --- | ---: | ---: | ---: |
| 默认 | 144 | 73 | 71 |
| 内存卷 | 86 | 61 | 25 |

表中“新增”表示本轮提供了该接口并验证了所述行为，“受限”表示已导出但需要授权、只支持部分选项或与平台相关。“已有”不计入本轮新增。“缺少”表示该模式未导出。名称覆盖不能证明所有输入、错误、时序和性能均与原生相同。完整扫描口径和其他成员差异见[公开 API 差异清单](NODE_API_AUDIT.md)。

## 平台常量

| 序号 | API | 默认 | 内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- |
| 1 | `constants.OPENSSL_VERSION_NUMBER` | 缺少 | 缺少 | Node 返回链接的 OpenSSL 数字版本。脚本密码库与 Android TLS 提供程序没有同一个 OpenSSL 构建版本，不能套用构建机的值。 |
| 2 | `constants.RTLD_GLOBAL` | 受限 | 受限 | 表示全局符号可见性。按 Android NDK 的 ABI 提供 64 位的 256 和 32 位的 2，不开放动态加载。 |
| 3 | `constants.RTLD_LAZY` | 受限 | 受限 | NDK 为兼容保留值 1。Android 实际执行立即解析，不能承诺延迟解析。 |
| 4 | `constants.RTLD_LOCAL` | 受限 | 受限 | 符号局部可见的 Android 标志为 0，区别于 macOS 的值。 |
| 5 | `constants.RTLD_NOW` | 受限 | 受限 | 立即解析标志在 64 位 Android 为 2，在 32 位 Android 为 0。本次仅在 64 位系统执行。 |
| 6 | `constants.SIGINFO` | 缺少 | 缺少 | macOS 提供状态查询信号，Android/Linux 没有对应信号。复用同一数字会指向不同操作。 |
| 7 | `constants.defaultCoreCipherList` | 受限 | 受限 | 与本会话的 `tls.DEFAULT_CIPHERS` 初值一致，内容来自 Android 默认启用的套件，名称及顺序由 TLS 提供程序决定。 |

## 密码、证书与密钥

密码运算通过随包分发的库执行。同步随机数据来自宿主系统熵池，耗尽时拒绝请求。脚本回调异步交付，不具备 Node 原生线程池的并行特性。测试密钥只用于互操作验证。

| 序号 | API | 默认 | 内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- |
| 8 | `crypto.Certificate` | 受限 | 受限 | 解析 RSA SPKAC，支持静态和实例形式的挑战值、公钥导出与签名校验。验证 SHA-256 请求及非法输入，未覆盖其他公钥体系。 |
| 9 | `crypto.DiffieHellman` | 受限 | 受限 | 构造器接受匹配内置标准组的素数和生成元，支持设置密钥。没有任意参数校验或按位数生成新组的实现。 |
| 10 | `crypto.DiffieHellmanGroup` | 受限 | 受限 | 支持标准命名组、生成密钥和计算共享结果。没有启用依赖库显式禁用的旧组。 |
| 11 | `crypto.checkPrime` | 受限 | 受限 | 支持字节视图、ArrayBuffer、BigInt 和回调，校验负值及 checks 参数。执行仍占用当前 isolate。 |
| 12 | `crypto.checkPrimeSync` | 受限 | 受限 | 返回布尔值，检查次数至少 64，受同步熵池和会话超时限制。 |
| 13 | `crypto.createDiffieHellman` | 受限 | 受限 | 支持标准组参数的 Buffer、编码字符串及数字生成元重载。不将按位数创建随机组替换成固定组。 |
| 14 | `crypto.createDiffieHellmanGroup` | 受限 | 受限 | 与 getDiffieHellman 共用函数，支持 modp14 至 modp18。其他名称报 ERR_CRYPTO_UNKNOWN_DH_GROUP。 |
| 15 | `crypto.decapsulate` | 受限 | 受限 | ML-KEM 三种规格均可用私钥解封原生密文。拒绝公钥或错误长度，未接入 RSA 和曲线 KEM。 |
| 16 | `crypto.encapsulate` | 受限 | 受限 | ML-KEM-512、768、1024 的同步和回调形式返回 sharedKey 与 ciphertext。设备密文由原生 Node 反向验证。 |
| 17 | `crypto.fips` | 受限 | 受限 | 通过属性读写访问本会话密码提供程序状态。只能表示未启用，不能切换到认证实现。 |
| 18 | `crypto.generatePrime` | 受限 | 受限 | 异步回调返回普通素数，支持 bigint。底层库没有安全素数或同余约束生成接口，这些选项明确拒绝。 |
| 19 | `crypto.generatePrimeSync` | 受限 | 受限 | 生成 2 至 4096 位普通素数，默认返回 ArrayBuffer。大输入仍受会话资源限制，不支持 safe、add、rem。 |
| 20 | `crypto.getDiffieHellman` | 受限 | 受限 | 大小写不敏感，检查五个标准组的参数长度和生成元，使用 modp14 验证双方交换及密钥恢复。 |
| 21 | `crypto.getFips` | 新增 | 新增 | 返回 0，与未启用 FIPS 的原生测试环境相同。 |
| 22 | `crypto.parsePKCS12` | 受限 | 受限 | 支持 RSA 私钥、匹配的证书和附加证书，验证正确口令、错误口令和嵌入零字节。包内其他密钥种类或算法受解析库限制。 |
| 23 | `crypto.privateDecrypt` | 受限 | 受限 | 支持 RSA-OAEP 及标签，验证 SHA-256 和平台互通。不支持未填充或旧式私钥解密选项。 |
| 24 | `crypto.privateEncrypt` | 受限 | 受限 | 使用既有 RSA 库处理 PKCS#1 签名块，原生端可恢复原始字节。不开放无填充运算。 |
| 25 | `crypto.publicDecrypt` | 受限 | 受限 | 支持与 privateEncrypt 互操作的 PKCS#1 格式，其他填充选项拒绝。 |
| 26 | `crypto.publicEncrypt` | 受限 | 受限 | 支持默认 OAEP、SHA-1、SHA-256、SHA-384、SHA-512 和标签，未提供全部 OpenSSL 填充模式。 |
| 27 | `crypto.secureHeapUsed` | 受限 | 受限 | 无独立安全堆，按未配置安全堆的 Node 默认状态报告 total、used、min 和 utilization。不能用来测量 JS 堆或 Android 内存。 |
| 28 | `crypto.setEngine` | 缺少 | 缺少 | Node 调用进程里的 OpenSSL ENGINE 注册机制。隔离运行库没有该注册表或原生插件加载入口，不能选择外部引擎。 |
| 29 | `crypto.setFips` | 受限 | 受限 | 关闭请求可用，开启请求报 ERR_CRYPTO_FIPS_UNAVAILABLE。没有可切换的 FIPS 提供程序。 |

## 名称解析与事件

| 序号 | API | 默认 | 内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- |
| 30 | `dns.getServers` | 受限 | 受限 | 返回当前解析器的规范化地址副本，区分 IPv4、IPv6 和非默认端口。未注入解析器时不披露设备网络配置。 |
| 31 | `dns.setServers` | 受限 | 受限 | 按 Node 的模块加载顺序重绑解析器。查询时仅允许宿主提供的地址与域名，可按服务器错误重试，不改系统 DNS。 |
| 32 | `events.EventEmitterAsyncResource` | 受限 | 受限 | 支持异步资源编号、触发编号、嵌套 emit、绑定接收者和异常恢复。作用域限当前会话的同步调用链，没有原生 async_hooks 的跨异步传播和销毁通知。 |

## 文件系统

默认模式保留对授权目录的实时访问。未配置 FileAccess 时拒绝宿主文件操作。JavaScriptEngine 的消息端口异步返回结果，阻塞当前脚本无法在同一调用栈收到回包。下列缺项逐条标明必须在返回前得到的结果。未使用磁盘缓存、目录快照或 Promise 冒充同步结果。

内存卷与宿主文件权限互斥。44 个同步方法均在原生临时目录和 Android 内存卷执行过直接调用。虚拟卷内的权限、时间、句柄和数据不写回设备目录。表中涉及的宿主写操作均要求 writable，附加权限默认关闭。

| 序号 | API | 默认 | 内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- |
| 33 | `fs.Utf8Stream` | 受限 | 已有 | 宿主支持按序写入字符串与二进制、flush、reopen 和 end，已验证落盘内容和关闭事件。sync 和 flushSync 仅内存卷可用。 |
| 34 | `fs.accessSync` | 缺少 | 已有 | 必须在返回前检查实时存在性与读写执行权限，脚本无法同步取得 Android 的判定。 |
| 35 | `fs.appendFileSync` | 缺少 | 已有 | 必须锁定当前文件长度和配额、完成追加或抛出错误，宿主追加只能异步确认。 |
| 36 | `fs.chmod` | 受限 | 已有 | 需要 changeMode。只允许调整所有者位，拒绝向组或其他用户授予权限。 |
| 37 | `fs.chmodSync` | 缺少 | 已有 | 必须同步检查授权和路径并确认系统已设置权限位。 |
| 38 | `fs.chown` | 受限 | 已有 | 需要 changeOwner。仅接受保留值 -1 或应用自身的有效用户和组，系统调用失败时返回实际错误。 |
| 39 | `fs.chownSync` | 缺少 | 已有 | 所有者和组的更改必须在返回前通过宿主授权与系统身份校验。 |
| 40 | `fs.closeSync` | 缺少 | 已有 | 句柄由会话的宿主句柄表持有。同步删除 JS 编号无法确认底层通道已关闭或报告关闭错误。 |
| 41 | `fs.copyFileSync` | 缺少 | 已有 | 必须同步检查两个真实路径、独占标志和目标写入结果，无法在脚本内完成。 |
| 42 | `fs.cpSync` | 缺少 | 已有 | 递归复制需要在返回前完成真实目录遍历、过滤、建目录和各文件复制，并传播中途错误。 |
| 43 | `fs.existsSync` | 缺少 | 已有 | 返回值必须反映调用当时的磁盘状态。固定返回 false 会把尚未收到宿主结果误作文件不存在。 |
| 44 | `fs.fchmod` | 受限 | 已有 | 需要 changeMode。按句柄核对底层文件身份再更新权限，路径被替换时返回 ESTALE。 |
| 45 | `fs.fchmodSync` | 缺少 | 已有 | 脚本没有系统文件描述符，无法同步核对打开文件并修改权限。 |
| 46 | `fs.fchown` | 受限 | 已有 | 需要 changeOwner。句柄检查和用户、组限制同宿主文件归属变更，失效句柄不会改动替代文件。 |
| 47 | `fs.fchownSync` | 缺少 | 已有 | 必须同步定位活动句柄、校验目标身份并等待系统变更归属。 |
| 48 | `fs.fdatasyncSync` | 缺少 | 已有 | 要等待文件数据刷入存储介质。宿主仅能异步确认数据同步，内存卷不承诺持久化。 |
| 49 | `fs.fstatSync` | 缺少 | 已有 | 需要打开文件的实时大小和元信息，句柄及其当前位置在 Android 端。 |
| 50 | `fs.fsyncSync` | 缺少 | 已有 | 文件数据和相关元数据均需在调用返回前完成同步。脚本不能提前确认持久化成功。 |
| 51 | `fs.ftruncateSync` | 缺少 | 已有 | 需要同步检查句柄写权限和配额，并立即修改打开文件的长度。 |
| 52 | `fs.futimes` | 受限 | 已有 | 支持日期和秒数。跟踪授权内改名并核对文件身份，原文件已删除或被同名文件替换时拒绝更新。 |
| 53 | `fs.futimesSync` | 缺少 | 已有 | 句柄对应的文件身份与时间修改结果只在宿主操作完成后可知。 |
| 54 | `fs.globSync` | 缺少 | 已有 | 通配匹配必须同步遍历实际目录、判定类型并返回完整结果，脚本没有目录快照。 |
| 55 | `fs.lchmod` | 受限 | 已有 | 普通对象使用 changeMode。Android 不支持按 macOS 语义更改软链接自身的权限，已授权的软链接返回 ENOTSUP。 |
| 56 | `fs.lchmodSync` | 缺少 | 已有 | Android 缺少链接自身改权能力，普通对象也需要异步等待宿主改权。 |
| 57 | `fs.lchown` | 受限 | 已有 | 需要 changeOwner，软链接还需 links。对链接本身执行系统操作，不跟随到目标，用户和组仍受限。 |
| 58 | `fs.lchownSync` | 缺少 | 已有 | 必须同步确认末级路径为允许的对象并返回不跟随链接的归属变更结果。 |
| 59 | `fs.link` | 受限 | 已有 | 需要 links。调用系统创建硬链接，API 35 的应用进程被 SELinux 拒绝，直接系统调用和沙箱均为 EACCES。没有用复制替代。 |
| 60 | `fs.linkSync` | 缺少 | 已有 | 创建共享 inode 的新目录项要同步得到系统结果，本机 AVD 还会拒绝应用建立硬链接。 |
| 61 | `fs.lstatSync` | 缺少 | 已有 | 描述链接自身需要同步读取末级目录项，即便目标已删除也不能用目标 stat 替代。 |
| 62 | `fs.lutimes` | 受限 | 新增 | 内存卷可只改软链接自身时间，包括悬空链接。宿主支持普通文件，Android 公开文件属性接口无法可靠地给软链接本身设时，返回 ENOTSUP。 |
| 63 | `fs.lutimesSync` | 缺少 | 新增 | 内存卷同步更新链接 inode，验证目标时间保持不变。宿主既缺同步端口，也不能直接设置软链接时间。 |
| 64 | `fs.mkdirSync` | 缺少 | 已有 | 创建和递归创建需要立即确认实际存在的父目录、权限及首次新建路径。 |
| 65 | `fs.mkdtempDisposableSync` | 缺少 | 已有 | 要在返回对象前创建唯一目录，其 remove 和 Symbol.dispose 也必须同步删除目录树。 |
| 66 | `fs.mkdtempSync` | 缺少 | 已有 | 唯一目录名只有在宿主原子创建成功后才能确定，预生成字符串不能保证已创建。 |
| 67 | `fs.openSync` | 缺少 | 已有 | 返回的编号必须对应已成功打开的文件，授权、独占创建和句柄配额都由宿主裁决。 |
| 68 | `fs.opendirSync` | 缺少 | 已有 | 构造 Dir 时必须立即验证并打开真实目录，不能在第一次读取时才发现打开失败。 |
| 69 | `fs.readFileSync` | 缺少 | 已有 | 返回前必须取得最新字节、处理编码并报告读错误。导入模块的源码表不代表磁盘当前内容。 |
| 70 | `fs.readSync` | 缺少 | 已有 | 必须同步填充调用者缓冲区并返回实际字节数，包括短读和文件末尾。 |
| 71 | `fs.readdirSync` | 缺少 | 已有 | 文件名、类型及目录读取错误依赖当前宿主目录项，无法同步提供数组。 |
| 72 | `fs.readlink` | 受限 | 已有 | 需要 links。可返回目录内安全相对目标的字符串或 Buffer，拒绝绝对目标与包含上级跳转的目标。 |
| 73 | `fs.readlinkSync` | 缺少 | 已有 | 原始目标和越界检查都在宿主，返回前无法同步取得通过校验的目标文本。 |
| 74 | `fs.readvSync` | 缺少 | 已有 | 要将一次读取得到的实际数据依序写入多个缓冲并同步返回总字节数。 |
| 75 | `fs.realpathSync` | 缺少 | 已有 | 路径是否存在及中间项是否为链接必须查询磁盘，纯字符串规范化不能代替真实路径解析。 |
| 76 | `fs.renameSync` | 缺少 | 已有 | 原子移动、替换目标和更新已打开文件身份都需在返回前完成。 |
| 77 | `fs.rmSync` | 缺少 | 已有 | 必须同步遍历、检查越界和链接、完成删除并按 force 和 recursive 传播错误。 |
| 78 | `fs.rmdirSync` | 缺少 | 已有 | 必须即时判断目录是否为空，并同步返回实际删除结果或 ENOTEMPTY。 |
| 79 | `fs.statSync` | 缺少 | 已有 | 文件类型、大小、权限和时间戳必须反映调用时的磁盘状态，宿主查询只能异步返回。 |
| 80 | `fs.statfs` | 受限 | 受限 | 宿主读授权路径的 statvfs，类型不可识别时为 0。内存卷按会话堆上限、4096 字节块及独立 inode 统计，容量与脚本共享。两端支持 bigint。 |
| 81 | `fs.statfsSync` | 缺少 | 受限 | 内存卷可直接查询占用，按硬链接共享计数。宿主卷空闲量和块大小要在系统查询完成后才能返回。 |
| 82 | `fs.symlink` | 受限 | 已有 | 需要 links。仅创建相对目标且禁止上级跳转，宿主读写不跟随链接。 |
| 83 | `fs.symlinkSync` | 缺少 | 已有 | 必须在调用内确认目标规则和新链接路径安全，并等待系统创建目录项。 |
| 84 | `fs.truncateSync` | 缺少 | 已有 | 需同步检查路径、写权限和容量并确认文件已缩短或扩展。 |
| 85 | `fs.unlinkSync` | 缺少 | 已有 | 必须同步验证末级对象并确认目录项已移除，不能延后报告删除失败。 |
| 86 | `fs.unwatchFile` | 受限 | 已有 | 可移除指定监听器或清空同路径监听。最后一个监听器移除后停止轮询，正在处理的结果不再投递。 |
| 87 | `fs.utimesSync` | 缺少 | 已有 | 访问和修改时间的精度与写入结果由文件系统决定，脚本不能同步设置。 |
| 88 | `fs.watch` | 受限 | 已有 | 使用 Android WatchService，支持递归、Buffer 文件名、取消和关闭。每会话最多 16 个监听，每个最多 128 个目录。注册错误异步通知，事件合并取决于平台。 |
| 89 | `fs.watchFile` | 受限 | 已有 | 按间隔查询状态，支持 bigint、同路径监听复用及移除。间隔受宿主调度影响，ref 状态不控制 Android 进程存活。 |
| 90 | `fs.writeFileSync` | 缺少 | 已有 | 必须完成创建或覆盖、写入全部字节并同步暴露权限或空间错误。 |
| 91 | `fs.writeSync` | 缺少 | 已有 | 需要立即返回本次写入字节数，并更新宿主持有的文件位置。 |
| 92 | `fs.writevSync` | 缺少 | 已有 | 多缓冲写入必须按顺序处理短写并同步返回实际总量，不能用排队字节数替代。 |

## 网络、系统与性能

| 序号 | API | 默认 | 内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- |
| 93 | `http.setGlobalProxyFromEnv` | 受限 | 受限 | 处理大小写代理变量、NO_PROXY 与恢复函数，作用于当前会话的 fetch 和默认 Agent。目标和 HTTP 代理需分别授权，暂不接受凭证、HTTPS 代理地址或所有排除语法。 |
| 94 | `net.BoundSocket` | 受限 | 受限 | 只领取宿主显式预留的明文 TCP 回环端口。实际绑定早于构造，支持交给服务器监听或由客户端保留源端口连接授权目标。fd 返回会话编号，不支持文件管道、任意地址、跨线程移交或原生描述符。 |
| 95 | `os.setPriority` | 缺少 | 缺少 | Node 调整指定 PID 或当前进程的调度优先级。系统未提供当前 isolate 的独立调度句柄，修改 Android 应用或共享服务会影响其他任务。 |
| 96 | `perf_hooks.eventLoopUtilization` | 受限 | 受限 | 支持累计、单快照差值和双快照差值。空闲时间从脚本交还执行权到端口回包或下次求值估算，不能精确读取 libuv 的轮询空闲时间。 |
| 97 | `perf_hooks.importHistogram` | 受限 | 受限 | 可读写 Node 24 的版本 1 直方图，验证追加记录后双向互通。限安全整数、标准换算比例和未偏移桶，不覆盖所有高级统计选项。 |

## 进程

一个会话是独立的 JavaScript isolate。同一 Android 应用可同时使用多个会话。对宿主进程、沙箱服务和调用线程的操作不能等价为对某个会话的操作。

| 序号 | API | 默认 | 内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- |
| 98 | `process.abort` | 缺少 | 缺少 | Node 异常终止整个进程并可能产生核心转储。关闭单个 isolate 不会生成对应的进程信号或转储，不能终止共享服务。 |
| 99 | `process.allowedNodeEnvironmentFlags` | 受限 | 受限 | 返回只读 Set。这里没有解析 NODE_OPTIONS 的 Node 启动器，实际允许集合为空，不照搬桌面端的标志表。 |
| 100 | `process.availableMemory` | 缺少 | 缺少 | 需要当前进程仍能分配的字节数。系统只给出会话堆上限，没有该 isolate 的实时可用量。设备空闲内存也不代表这一数值。 |
| 101 | `process.binding` | 受限 | 受限 | 支持 constants 常量组、util 类型判定、buffer 字节方法和 uv 错误表。仅引用本地 JS 能力，不暴露 C++ 对象、文件系统内部句柄或模块源码，其他名称报 No such module。 |
| 102 | `process.chdir` | 缺少 | 已有 | 需同步确认路径为可进入的真实目录，失败时保留原目录。授权目录经异步端口访问，内存卷可在当前会话内切换。 |
| 103 | `process.config` | 受限 | 受限 | 提供冻结的运行环境配置子集，含目标架构和可检测的特性。没有 Node 的完整构建变量、库链接参数或扩展编译配置。 |
| 104 | `process.cpuUsage` | 缺少 | 缺少 | 原生按用户态和内核态的 CPU 微秒计数并支持差值。当前服务未公开 isolate CPU 计数，经过的墙钟时间不能替代。 |
| 105 | `process.debugPort` | 缺少 | 缺少 | 属性对应 Node Inspector 监听端口。JavaScriptEngine 不提供可配置的 Inspector 服务，写入端口不能实际启动或重定向调试器。 |
| 106 | `process.dlopen` | 缺少 | 缺少 | 需要在 Node 进程中装载有 ABI 约定的原生扩展。Android 沙箱没有 Node-API 注册环境或动态库授权。 |
| 107 | `process.domain` | 受限 | 受限 | 未激活 domain 时读取为 null。未提供过时的 domain 模块及其异步异常路由。 |
| 108 | `process.execve` | 缺少 | 缺少 | 需要用可执行文件、参数和环境替换当前进程映像。脚本会话没有可替换的独立操作系统进程。 |
| 109 | `process.exit` | 受限 | 受限 | 按 exitCode 触发一次 exit 事件，监听器可以更新退出码。宿主关闭本会话并向调用方抛出 JavaScriptExitException。销毁依赖消息回传，不保证像 Node 一样立即抢占当前同步指令。 |
| 110 | `process.finalization` | 受限 | 受限 | 支持弱引用注册、注销及 exit、beforeExit 回调。需引擎支持 WeakRef 与 FinalizationRegistry。长驻会话不会因一次求值结束自动触发 beforeExit，强制终止不执行清理回调。 |
| 111 | `process.getegid` | 缺少 | 缺少 | 需要执行脚本的进程有效组。端口回调中取得的是 Android 应用的有效组，不能作为 isolate 的组身份。 |
| 112 | `process.geteuid` | 缺少 | 缺少 | 需要脚本进程的有效用户 ID。Android 宿主校验文件权限用的有效身份不对脚本公开。 |
| 113 | `process.getgid` | 缺少 | 缺少 | 系统没有为会话分配独立的真实组 ID，内存卷文件的模拟组属性也不等价于进程组身份。 |
| 114 | `process.getgroups` | 缺少 | 缺少 | 需要进程的补充组列表。沙箱接口不提供，宿主的组列表会暴露与应用权限相关的信息。 |
| 115 | `process.getuid` | 缺少 | 缺少 | 需要当前进程真实用户 ID。应用 UID 和系统隔离服务身份均不属于某个独立会话。 |
| 116 | `process.hasUncaughtExceptionCaptureCallback` | 新增 | 新增 | 读取本会话当前是否注册了异常捕获器，验证设置、重复设置和清空后的状态。 |
| 117 | `process.initgroups` | 缺少 | 缺少 | 需要系统用户数据库并重建进程补充组。脚本无系统用户数据库访问权，也不能更改服务凭据。 |
| 118 | `process.kill` | 缺少 | 缺少 | Node 对真实 PID 发送信号或用信号 0 探测存在性。会话没有 PID 映射或发信号权限，尤其不能把会话占位 PID 0 传给系统。 |
| 119 | `process.loadEnvFile` | 缺少 | 已有 | 要同步读完文件再合并环境且保留已有值。宿主目录仅能异步读取，内存卷从当前目录读取并只修改本会话 env。 |
| 120 | `process.reallyExit` | 受限 | 受限 | 跳过 exit 监听器直接关闭当前会话并保留退出码，不能结束宿主进程。 |
| 121 | `process.report` | 受限 | 受限 | 生成会话头、脚本栈和可选环境信息。可写标准输出和错误流，文件写入仅内存卷支持。缺少原生栈、操作系统资源和信号触发报告。 |
| 122 | `process.resourceUsage` | 缺少 | 缺少 | 需要进程资源计数，包括驻留内存峰值、缺页和上下文切换次数。系统没有按会话拆分的这些计数。 |
| 123 | `process.setSourceMapsEnabled` | 受限 | 受限 | 开启后加载模块内联或同项目映射并转换 V8 错误栈。不会抓取远程映射或访问未授权磁盘，自定义栈格式化及转译后的复杂位置仍有差异。 |
| 124 | `process.setUncaughtExceptionCaptureCallback` | 受限 | 受限 | 处理定时器、微任务等运行库调度入口的未捕获异常，支持监视事件和单一捕获器。显式求值失败仍返回调用方，不能拦截所有引擎原生异常。 |
| 125 | `process.setegid` | 缺少 | 缺少 | 更改有效组会改变整个进程后续的权限检查，无法限定于当前脚本。 |
| 126 | `process.seteuid` | 缺少 | 缺少 | 更改有效用户涉及进程级系统凭据，宿主授权中没有切换身份的能力。 |
| 127 | `process.setgid` | 缺少 | 缺少 | 需要设置真实组 ID 并可能修改已保存组身份，内存卷的文件归属操作不能完成此行为。 |
| 128 | `process.setgroups` | 缺少 | 缺少 | 替换补充组需要特权并影响整个服务。会话既不拥有也不能重设系统组列表。 |
| 129 | `process.setuid` | 缺少 | 缺少 | 需要系统允许更改真实用户及进程凭据。脚本不得切换 Android 的应用身份。 |
| 130 | `process.sourceMapsEnabled` | 新增 | 新增 | 只读 getter 反映本会话的实际开关，已验证开启时还原原文件位置和关闭后显示生成文件。 |
| 131 | `process.threadCpuUsage` | 缺少 | 缺少 | 需要当前执行线程的用户态与内核态 CPU 计数。处理宿主消息的 Kotlin 调度线程并非运行脚本的 V8 线程。 |
| 132 | `process.umask` | 受限 | 受限 | 读取或设置会话创建掩码，返回旧值，支持八进制字符串。宿主创建仍受私有目录和系统权限限制，不更改 Android 全局掩码。 |

## TLS 与工具

| 序号 | API | 默认 | 内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- |
| 133 | `tls.CLIENT_RENEG_LIMIT` | 受限 | 受限 | 默认 3。服务端按握手完成通知限制后续握手，宿主不允许放宽上限。不能强制系统提供程序支持重新协商。 |
| 134 | `tls.CLIENT_RENEG_WINDOW` | 受限 | 受限 | 默认 600 秒。使用 Android 单调时钟统计，窗口不能短于默认保护值。未在设备上触发重复协商。 |
| 135 | `tls.DEFAULT_ECDH_CURVE` | 受限 | 受限 | 默认 auto，由 Android 提供程序协商曲线，不接受脚本指定任意曲线列表。 |
| 136 | `tls.SecureContext` | 受限 | 受限 | 保存当前会话的协议、套件和附加 CA 配置。context 可以读取协议上下限，不是 OpenSSL 原生句柄。 |
| 137 | `tls.createSecureContext` | 受限 | 受限 | 验证版本和可用套件，已通过真实连接确认 TLS 1.2 限定生效。宿主保管客户端及服务端身份，不接受脚本提供私钥。 |
| 138 | `tls.getCACertificates` | 受限 | 受限 | 区分 bundled、system、default、extra。只枚举 Android 预装公共根，不导出用户信任项。自定义宿主上下文没有可枚举的默认证书时返回空数组。 |
| 139 | `tls.getCertificateCompressionAlgorithms` | 受限 | 受限 | 每次返回独立数组。Android 的公开套接字接口没有供脚本选择的证书压缩算法，因此能力列表为空。通用 zlib 支持不能代表 TLS 支持。 |
| 140 | `tls.rootCertificates` | 新增 | 新增 | 返回构建机 Node 随附的冻结公共根列表，与 bundled 查询一致。该列表不会替换 Android 信任库。 |
| 141 | `tls.setDefaultCACertificates` | 受限 | 受限 | 设置当前会话后续 TLS 与 HTTPS 连接的附加证书检查。脚本能进一步限制信任，不能绕过宿主证书链或主机名校验。 |
| 142 | `util.setTraceSigInt` | 缺少 | 缺少 | 需要安装 SIGINT 原生处理器并在信号到达时输出当前栈。系统沙箱没有信号入口，JS 事件不能替代操作系统中断。 |
| 143 | `util.transferableAbortController` | 受限 | 受限 | 创建可转移信号的控制器，同一会话内可通过 structuredClone 转移。没有跨 Worker 或进程的消息通道。 |
| 144 | `util.transferableAbortSignal` | 受限 | 受限 | 标记并返回原信号，转移时保持引用关系，已取消原因立即复制，后续取消异步通知。仅支持当前会话及已实现的可复制值类型。 |

## 验证范围

- [原生对照](../js/test/audit/native.cjs)使用同一组[行为脚本](../js/test/contracts/)、[临时宿主目录和预留端口用例](../js/test/host-contracts/)与[独立退出脚本](../js/test/process-exit/)。Android 端对应[兼容用例](../runtime/src/androidTest/java/com/eitanliu/javascript/CompatibilityTest.kt)及[退出与隔离验证](../runtime/src/androidTest/java/com/eitanliu/javascript/RuntimeTest.kt)。
- 授权变更单独检查[文件](../runtime/src/androidTest/java/com/eitanliu/javascript/HostFilesTest.kt)、[DNS](../runtime/src/androidTest/java/com/eitanliu/javascript/DnsTest.kt)、[代理路由](../runtime/src/androidTest/java/com/eitanliu/javascript/NetworkTest.kt)、[回环连接和 TLS](../runtime/src/androidTest/java/com/eitanliu/javascript/SocketTest.kt)。不把设备拒绝硬链接算作已成功创建。
- 密钥、证书与直方图通过[原生互操作](../runtime/src/androidTest/java/com/eitanliu/javascript/NodeApiTest.kt)、[Android 证书用例](../runtime/src/androidTest/java/com/eitanliu/javascript/CertificateTest.kt)和[主机端复核](../js/test/audit/report.cjs)验证。涉及系统进程终止、真实用户切换、原生扩展和系统信号的缺项只核对原生接口与平台边界，不执行有副作用的系统操作。
