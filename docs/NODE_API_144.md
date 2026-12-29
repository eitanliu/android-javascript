# Node.js 24 顶层 API 逐项复核

原生基线为 macOS 上的 Node.js 24.24.0。设备为 API 35，系统 WebView 159.0.8154.107 提供 JavaScriptEngine。起始清单中的 86 个内存卷缺项全部包含在默认模式的 144 个名称内，另有 58 个名称原本只在默认模式缺少。[初始名单](../js/test/audit/initial.json)保留了这一划分。

| 模式 | 起始缺项 | 累计新增导出，含受限实现 | 仍未导出 |
| --- | ---: | ---: | ---: |
| 默认 | 144 | 143 | 1 |
| 内存卷 | 86 | 85 | 1 |

[默认模式复核名单](../js/test/audit/default-initial.json)包括 71 个缺项和 69 个受限项。71 项中已导出 70 个受限名称，包含 44 个同步文件方法、2 个目录及环境方法、9 个应用查询、4 个会话控制接口、7 个身份及调度接口、1 个平台宏和 3 个只支持平台错误分支的接口。后 3 项不能执行底层操作。未导出的平台常量见第 6 项。

| 上轮默认状态 | 上轮数量 | 当前可用 | 当前受限 | 当前缺少 |
| --- | ---: | ---: | ---: | ---: |
| 缺少 | 71 | 0 | 70 | 1 |
| 受限 | 69 | 0 | 69 | 0 |
| 可用 | 4 | 4 | 0 | 0 |

“可用”表示表中描述的行为已验证。“受限”表示已导出，但需要显式授权、只支持部分调用方式或受平台约束。“已有”表示内存卷在起始清点时已有该名称。“缺少”表示未导出。测试覆盖的输入、错误和事件时序以脚本及设备记录为准。构造器、原型链、函数属性和子命名空间见[成员复核](NODE_MEMBER_REVIEW.md)与[设备快照](NODE_API_AUDIT.md)。

## 平台常量

| 序号 | API | 上轮默认 | 当前默认 | 当前内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- | --- |
| 1 | `constants.OPENSSL_VERSION_NUMBER` | 缺少 | 受限 | 受限 | 已识别的 Android 系统 Conscrypt 使用对应 AOSP 发行版 BoringSSL 的 OpenSSL 兼容宏。API 35 实测为 0x1010107f。该常量不表示提供程序的更新版本，其他实现和未知版本不推断。 |
| 2 | `constants.RTLD_GLOBAL` | 受限 | 受限 | 受限 | 表示全局符号可见性。按 Android NDK 的 ABI 提供 64 位的 256 和 32 位的 2，不开放动态加载。 |
| 3 | `constants.RTLD_LAZY` | 受限 | 受限 | 受限 | NDK 为兼容保留值 1。Android 实际执行立即解析，不能承诺延迟解析。 |
| 4 | `constants.RTLD_LOCAL` | 受限 | 受限 | 受限 | 符号局部可见的 Android 标志为 0，区别于 macOS 的值。 |
| 5 | `constants.RTLD_NOW` | 受限 | 受限 | 受限 | 立即解析标志在 64 位 Android 为 2，在 32 位 Android 为 0。本次仅在 64 位系统执行。 |
| 6 | `constants.SIGINFO` | 缺少 | 缺少 | 缺少 | Node 按系统宏导出信号。macOS 的 SIGINFO 编号为 29，四种 Android ABI 的 29 均为 SIGIO 和 SIGPOLL。Android 不提供 SIGINFO，按名称发送时报告 ERR_UNKNOWN_SIGNAL。 |
| 7 | `constants.defaultCoreCipherList` | 受限 | 受限 | 受限 | 与本会话的 `tls.DEFAULT_CIPHERS` 初值一致，内容来自 Android 默认启用的套件，名称及顺序由 TLS 提供程序决定。 |

## 密码、证书与密钥

按 [Node.js 24 的密码接口](https://nodejs.org/docs/latest-v24.x/api/crypto.html)核对素数生成选项、输入类型和封装格式。五种曲线的标签和套件编号遵循 [RFC 9180](https://www.rfc-editor.org/rfc/rfc9180.html)，X448 编码遵循 [RFC 8410](https://www.rfc-editor.org/rfc/rfc8410.html)。RSA 封装通过随包库提供 [RSA-SVE](https://docs.openssl.org/3.5/man7/EVP_KEM-RSA/) 的共享值，协议所需的后续派生由调用方完成。

密码运算通过随包分发的库执行。随机数据来自宿主系统。可识别的 randomBytes 和 randomFillSync 在预取数据不足时等待宿主返回，无法转换的同步回调仍需使用已预取的随机字节。WebCrypto 的 getRandomValues 遵循单次 65536 字节的原生规则。脚本回调异步交付，不具备 Node 原生线程池的并行特性。测试密钥只用于互操作验证。

| 序号 | API | 上轮默认 | 当前默认 | 当前内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- | --- |
| 8 | `crypto.Certificate` | 受限 | 受限 | 受限 | 静态和实例接口可验证 RSA、P-256、P-384、P-521 与 Ed25519 的 SPKAC，导出挑战和公钥。已验证正常输入和受损签名。其他公钥与签名算法组合未覆盖。 |
| 9 | `crypto.DiffieHellman` | 受限 | 受限 | 受限 | 构造器接受命名组的参数及通过提供程序完整校验的自定义安全素数和生成元。已验证生成元 4 的双向交换。按位数创建任意 DH 参数仍缺少可直接调用的系统实现。 |
| 10 | `crypto.DiffieHellmanGroup` | 受限 | 受限 | 受限 | 支持标准命名组、生成密钥和计算共享结果。没有启用依赖库显式禁用的旧组。 |
| 11 | `crypto.checkPrime` | 受限 | 受限 | 受限 | 支持字节视图、ArrayBuffer、BigInt 和回调。参数无效在调用时同步抛错，结果异步交付。计算占用当前 isolate。 |
| 12 | `crypto.checkPrimeSync` | 受限 | 受限 | 受限 | 返回布尔值，提供程序至少使用 64 次检查。可转换的调用点能在系统随机数据不足时补取，未转换的同步调用受当前可用数据量限制。 |
| 13 | `crypto.createDiffieHellman` | 受限 | 受限 | 受限 | 支持标准组、自定义安全素数参数、编码字符串和数字生成元重载。自定义参数须通过提供程序的长度、子群及素性验证。未实现按位数生成新 DH 组。 |
| 14 | `crypto.createDiffieHellmanGroup` | 受限 | 受限 | 受限 | 与 getDiffieHellman 共用函数，支持 modp14 至 modp18。其他名称报 ERR_CRYPTO_UNKNOWN_DH_GROUP。 |
| 15 | `crypto.decapsulate` | 受限 | 受限 | 受限 | 支持 RSA-SVE、五种 DHKEM 和三种 ML-KEM。曲线与 ML-KEM 密文由 Node 和 Android 双向核对，RSA 使用临时密钥做本机跨实现验证和设备往返。WebCrypto 密钥解封仅支持 ML-KEM。 |
| 16 | `crypto.encapsulate` | 受限 | 受限 | 受限 | 同步和回调形式支持 RSA、P-256、P-384、P-521、X25519、X448 及三种 ML-KEM。验证共享结果和密文长度，密钥格式受导入接口限制。WebCrypto 的实验性封装仅支持 ML-KEM。 |
| 17 | `crypto.fips` | 受限 | 受限 | 受限 | 通过属性读写访问本会话密码提供程序状态。只能表示未启用，不能切换到认证实现。 |
| 18 | `crypto.generatePrime` | 受限 | 受限 | 受限 | 支持安全素数、add 与 rem 组合、大端字节视图和 bigint。校验同步完成，结果通过回调交付。计算没有独立的原生线程池。 |
| 19 | `crypto.generatePrimeSync` | 受限 | 受限 | 受限 | 按请求的位数返回 ArrayBuffer 或 bigint。已核对普通及安全素数、默认余数和指定余数。明确无解的组合返回失败，不保证与原生长时间等待或底层错误文本一致。 |
| 20 | `crypto.getDiffieHellman` | 受限 | 受限 | 受限 | 大小写不敏感，检查五个标准组的参数长度和生成元，使用 modp14 验证双方交换及密钥恢复。 |
| 21 | `crypto.getFips` | 可用 | 可用 | 可用 | 返回 0，与未启用 FIPS 的原生测试环境相同。 |
| 22 | `crypto.parsePKCS12` | 受限 | 受限 | 受限 | 支持 RSA 和 EC 私钥、匹配证书和附加证书，验证正确口令、错误口令及嵌入零字节。其他密钥种类、密码保护和多身份选择受解析库限制。 |
| 23 | `crypto.privateDecrypt` | 受限 | 受限 | 受限 | 支持 RSA-OAEP、标签及已接入的定长摘要。已核对 SHA-224、SHA-256、SHA-512/256、SHA3-256、BLAKE2b 和 SM3 的密文。未提供其他私钥解密填充。 |
| 24 | `crypto.privateEncrypt` | 受限 | 受限 | 受限 | 使用既有 RSA 库处理 PKCS#1 签名块，原生端可恢复原始字节。不开放无填充运算。 |
| 25 | `crypto.publicDecrypt` | 受限 | 受限 | 受限 | 支持与 privateEncrypt 互操作的 PKCS#1 格式，其他填充选项拒绝。 |
| 26 | `crypto.publicEncrypt` | 受限 | 受限 | 受限 | 支持默认 OAEP、自选定长摘要和标签，随机种子来自系统。已验证原生 Node 与隔离环境双向交换，系统设备使用临时密钥验证。现有提供程序没有覆盖全部 OpenSSL 填充选项。 |
| 27 | `crypto.secureHeapUsed` | 受限 | 受限 | 受限 | 无独立安全堆，按未配置安全堆的 Node 默认状态报告 total、used、min 和 utilization。不能用来测量 JS 堆或 Android 内存。 |
| 28 | `crypto.setEngine` | 缺少 | 受限 | 受限 | 仅支持参数校验和未编入自定义引擎的分支。类型错误为 ERR_INVALID_ARG_TYPE，其他调用为 ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED。本机启用了 ENGINE 的 Node 对不存在的引擎报 ERR_CRYPTO_ENGINE_UNKNOWN，Android 没有可切换的 OpenSSL ENGINE。 |
| 29 | `crypto.setFips` | 受限 | 受限 | 受限 | 关闭请求可用，开启请求报 ERR_CRYPTO_FIPS_UNAVAILABLE。没有可切换的 FIPS 提供程序。 |

## 名称解析与事件

| 序号 | API | 上轮默认 | 当前默认 | 当前内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- | --- |
| 30 | `dns.getServers` | 受限 | 受限 | 受限 | 返回当前解析器的规范化地址副本，区分 IPv4、IPv6 和非默认端口。可列出显式配置的真实 DNS 服务器及宿主应答器，未授权时不枚举设备网络。 |
| 31 | `dns.setServers` | 受限 | 受限 | 受限 | 按模块加载顺序更新默认解析器。支持受控服务器切换、UDP、截断后的同端点 TCP、请求重试和取消。查询名及来源路由由宿主授权，超时调度按运行库消息交付，未更改系统 DNS。 |
| 32 | `events.EventEmitterAsyncResource` | 受限 | 受限 | 受限 | 资源创建时记录触发编号和上下文。嵌套 emit、显式绑定、计时器、微任务和 nextTick 可恢复作用域与异常现场。可观察生命周期事件。系统引擎没有 Promise 钩子，无法在任意 await 之后自动延续上下文。 |

## 文件系统

默认模式继续实时访问授权目录。未配置 FileAccess 时拒绝宿主文件操作。JavaScriptEngine 的消息端口异步返回结果，不能在同一调用栈阻塞等待。执行入口解析可识别的同步调用，暂停调用方并在宿主完成后继续执行。脚本看到普通值或可捕获的异常，调用期间其他事件仍可能运行。没有复制目录或缓存磁盘内容。

44 个同步文件方法均已在原生临时目录、Android 实时授权目录和内存卷执行。宿主写操作要求 writable，附加权限默认关闭。独立内存卷不写回设备。显式提供 `fileMount` 后，只有挂载路径受宿主目录授权和端口等待条件约束。以下所有默认模式的同步方法都受调用点转换条件限制。

- `evaluate`、`execute`、CommonJS 和 ESM 入口识别静态导入、直接 require、解构、别名、常量方法名、call、apply、bind、Reflect.apply、部分局部和导出函数、可判定的数组回调及断言。当前会话显式保存到全局数据属性的内置模块和操作也可识别。分析时不调用脚本的 getter。
- 发生转换的脚本用异步函数执行，尾表达式按 `execute` 的规则取值。跨次求值共享变量应写入 `globalThis`。可转换的数组操作按原顺序逐项等待，支持提前结束和稀疏位置。
- Array.from、数组遍历和稳定排序可按顺序等待能识别的同步回调。sort 和 toSorted 保留相同键的相对次序，但比较器的调用次数和顺序可能与特定 V8 版本不同。
- [先登记后执行的回调](../js/test/host-contracts/parity-deferred-callbacks.js)支持直接 `await`、Promise 链、`Promise.resolve` 以及 `Promise.all` 和 `Promise.race` 的数组字面量中的调用。等待点可在另一个项目模块。普通对象的同名 then 不会自动接收异步回调。必须立即取值的未知调用者、动态生成代码和生成器仍不能暂停。等待期间其他任务可能运行。
- 动态生成的代码、无法解析的计算属性、未知高阶函数、普通构造器、生成器及取值器等同步边界不能保证转换。未转换的宿主同步操作会在发起 I/O 前抛出 `ERR_SYNC_CALL_UNSUPPORTED`。取消或超时关闭会话，已完成的外部写入不会自动回滚。
- 文件编号仅在本会话有效，同一个打开对象可通过同步风格调用、回调和 FileHandle 操作。文件删除后仍可读写原句柄。读写流支持区间、分块和关闭通知，FileHandle 支持按行迭代和 Web 字节流。内存卷共用这些接口，不请求宿主文件端口。

| 序号 | API | 上轮默认 | 当前默认 | 当前内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- | --- |
| 33 | `fs.Utf8Stream` | 受限 | 受限 | 已有 | 可识别的构造和实例调用支持变量配置、同步与异步日志流及就绪后的 flushSync。已核对属性只读一次、缓冲写入、刷新与关闭时的真实文件内容。无法转换的同步调用仍会拒绝。 |
| 34 | `fs.accessSync` | 缺少 | 受限 | 已有 | 按实时目录权限检查可读、可写和可执行位。成功返回 undefined，越界或权限不足时抛出异常。 |
| 35 | `fs.appendFileSync` | 缺少 | 受限 | 已有 | 在宿主授权目录内追加并等待实际写入完成。文件大小和设备剩余空间由系统文件操作决定。 |
| 36 | `fs.chmod` | 受限 | 受限 | 已有 | 需要 changeMode。按系统文件权限调用 chmod，已在授权目录验证所有者、组和其他用户的权限位。 |
| 37 | `fs.chmodSync` | 缺少 | 受限 | 已有 | 等待权限更改完成，支持数字与八进制字符串。需要 changeMode，系统拒绝时使用实际错误号。 |
| 38 | `fs.chown` | 受限 | 受限 | 已有 | 需要 changeOwner。支持用户和组编号及保留值 -1，调用系统 chown，非法归属由 Android 判定。 |
| 39 | `fs.chownSync` | 缺少 | 受限 | 已有 | 需要 changeOwner，按文件系统实际权限设置 UID 与 GID。不改变进程身份。 |
| 40 | `fs.closeSync` | 缺少 | 受限 | 已有 | 在关闭会话句柄后才恢复脚本。重复关闭失效编号会报 EBADF。 |
| 41 | `fs.copyFileSync` | 缺少 | 受限 | 已有 | 核对来源和目标，支持同路径、独占复制及大文件。系统没有强制写时复制接口时报告 ENOTSUP。 |
| 42 | `fs.cpSync` | 缺少 | 受限 | 已有 | 递归复制支持 filter、force、errorOnExist、preserveTimestamps、dereference 和 verbatimSymlinks。已对照同源和子目录错误，链接跟随需 links。 |
| 43 | `fs.existsSync` | 缺少 | 受限 | 已有 | 实时查询宿主，路径不存在、无权限或参数无效时返回 false。 |
| 44 | `fs.fchmod` | 受限 | 受限 | 已有 | 需要 changeMode。在已打开文件上修改实际权限位，删除或重建原路径后仍作用于原对象。 |
| 45 | `fs.fchmodSync` | 缺少 | 受限 | 已有 | 需要 changeMode。等待句柄权限生效，已验证文件改名、同名替换和组权限位。 |
| 46 | `fs.fchown` | 受限 | 受限 | 已有 | 需要 changeOwner。在打开对象上执行 fchown，由系统检查用户和组，失败时使用实际 errno。 |
| 47 | `fs.fchownSync` | 缺少 | 受限 | 已有 | 需要 changeOwner。原路径删除或替换后仍操作原文件，输入 -1 表示保留相应归属。 |
| 48 | `fs.fdatasyncSync` | 缺少 | 受限 | 已有 | 等待系统 fdatasync 完成数据刷新。内存卷没有持久化介质。 |
| 49 | `fs.fstatSync` | 缺少 | 受限 | 已有 | 从活动句柄读取真实 inode、链接数、块数和精确时间。删除文件后仍可读到零链接数。用户和组还需 identity，创建时间取自打开时的文件属性。 |
| 50 | `fs.fsyncSync` | 缺少 | 受限 | 已有 | 等待系统 fsync 完成数据和元数据刷新。内存卷不写磁盘。 |
| 51 | `fs.ftruncateSync` | 缺少 | 受限 | 已有 | 对已打开的文件执行缩短或扩展并等待结果，使用系统文件偏移量，负长度按零处理。 |
| 52 | `fs.futimes` | 受限 | 受限 | 已有 | 支持日期和小数秒，已验证 FileHandle、回调形式和纳秒读回。按已打开对象更新，改名或删除不改变句柄指向。需 writable。 |
| 53 | `fs.futimesSync` | 缺少 | 受限 | 已有 | 按秒与纳秒更新已打开对象，已验证重命名、同名重建及小数秒实际写回。文件系统精度仍由设备决定。 |
| 54 | `fs.globSync` | 缺少 | 受限 | 已有 | 按目录读取并去重，已验证文件 URL、绝对模式、目录排除、隐藏文件、Dirent、followSymlinks 和循环引用。默认模式需可转换的调用点。按路径片段匹配，跨目录花括号展开和排除回调的次数可能与 Node 不同。 |
| 55 | `fs.lchmod` | 受限 | 受限 | 已有 | 普通对象使用 changeMode 改变权限位。Android 不支持更改软链接自身权限，链接返回 ENOTSUP。 |
| 56 | `fs.lchmodSync` | 缺少 | 受限 | 已有 | 等待普通对象的权限位更新。Android 文件系统不提供 macOS 软链接权限语义，链接本身仍报 ENOTSUP。 |
| 57 | `fs.lchown` | 受限 | 受限 | 已有 | 需要 changeOwner，链接另需 links。对末级链接本身执行系统 lchown，归属是否允许由文件系统判断。 |
| 58 | `fs.lchownSync` | 缺少 | 受限 | 已有 | 不跟随末级链接更改归属。需要 changeOwner，操作链接还需要 links。 |
| 59 | `fs.link` | 受限 | 受限 | 已有 | 需要 links。调用系统创建硬链接，API 35 的应用进程被 SELinux 拒绝，直接系统调用和沙箱均为 EACCES。没有用复制替代。 |
| 60 | `fs.linkSync` | 缺少 | 受限 | 已有 | 等待系统创建共享 inode 的目录项。需要 links，设备 SELinux 仍可拒绝，不能以复制替代。 |
| 61 | `fs.lstatSync` | 缺少 | 受限 | 已有 | 读取末级目录项自身的类型、大小、时间、inode、块数。授权后可以查询悬空链接，文件归属遵守 identity 权限。 |
| 62 | `fs.lutimes` | 受限 | 受限 | 可用 | 授权 links 后通过不跟随目标的描述符设置软链接时间。API 35 与内存卷均验证纳秒读回及目标时间不变，旧内核不支持空路径设时则报 ENOTSUP。 |
| 63 | `fs.lutimesSync` | 缺少 | 受限 | 可用 | 同步风格等待链接元数据写入，测试区分链接和真实目标的纳秒时间。旧内核和授权条件与 lutimes 相同。 |
| 64 | `fs.mkdirSync` | 缺少 | 受限 | 已有 | 等待实际创建目录。递归创建返回第一个新建路径，已存在时返回 undefined。 |
| 65 | `fs.mkdtempDisposableSync` | 缺少 | 受限 | 已有 | 创建唯一临时目录并返回 path、remove 和 Symbol.dispose。清理由可识别的对象调用点等待完成。 |
| 66 | `fs.mkdtempSync` | 缺少 | 受限 | 已有 | 在授权目录内原子创建带六位随机后缀的目录，保留相对或绝对前缀，并支持 Buffer 返回值。 |
| 67 | `fs.openSync` | 缺少 | 受限 | 已有 | 支持读写、创建、追加、同步和独占等字符串标志及数字组合。返回会话内编号，可打开只读目录并查询状态。 |
| 68 | `fs.opendirSync` | 缺少 | 受限 | 已有 | 等待授权目录项返回后构造 Dir，支持继续调用 readSync 和 closeSync。目录枚举仍由宿主负责。 |
| 69 | `fs.readFileSync` | 缺少 | 受限 | 已有 | 读取当前路径或已打开的文件，返回 Buffer 或指定编码的文本。句柄从当前偏移量分块读取，越界访问被拒绝。 |
| 70 | `fs.readSync` | 缺少 | 受限 | 已有 | 支持偏移、长度、选项对象、数字或 BigInt 读取位置，填入原缓冲区并返回实际字节数。大偏移可返回文件末尾的零字节。 |
| 71 | `fs.readdirSync` | 缺少 | 受限 | 已有 | 返回名称、Buffer 或 Dirent，保留调用方的父目录写法。递归时同步与回调按队列遍历，Promise 先访问最后收集的子目录。 |
| 72 | `fs.readlink` | 受限 | 受限 | 已有 | 需要 links。返回授权根内的相对或虚拟绝对目标，支持字符串和 Buffer，不披露宿主实际路径。 |
| 73 | `fs.readlinkSync` | 缺少 | 受限 | 已有 | 需要 links。支持目录内的上级相对引用，越出授权根时拒绝。 |
| 74 | `fs.readvSync` | 缺少 | 受限 | 已有 | 按顺序填充多个缓冲区并返回总读取量，包含短读和文件末尾。 |
| 75 | `fs.realpathSync` | 缺少 | 受限 | 已有 | 按授权根解析真实路径，提供 native 别名。启用 links 后可跟随目录内链接，循环引用报告 ELOOP。 |
| 76 | `fs.renameSync` | 缺少 | 受限 | 已有 | 等待系统移动或替换目录项。原句柄仍指向已打开对象，不依赖路径跟踪。两端必须同属授权目录。 |
| 77 | `fs.rmSync` | 缺少 | 受限 | 已有 | 支持 force 和 recursive。宿主验证授权目录并按子项在前的顺序删除，不再按路径总数截止。 |
| 78 | `fs.rmdirSync` | 缺少 | 受限 | 已有 | 等待删除空目录。目录非空时保留系统 ENOTEMPTY 错误。 |
| 79 | `fs.statSync` | 缺少 | 受限 | 已有 | 支持 bigint、throwIfNoEntry、设备号、块数和时间。API 27 起访问、修改及状态变更时间可读到纳秒，创建时间取自文件系统属性。仅获 identity 授权后返回应用所有文件的实际用户和组。 |
| 80 | `fs.statfs` | 受限 | 受限 | 受限 | 宿主使用同一描述符读取真实文件系统类型和 statvfs 计数。内存卷按 4096 字节块和独立 inode 统计，显式配置堆大小时估算容量，自动模式仅报告已使用的块。 |
| 81 | `fs.statfsSync` | 缺少 | 受限 | 受限 | 宿主查询实时块数、空闲量和 inode 计数，支持 bigint。内存卷统计按硬链接共享数据块。 |
| 82 | `fs.symlink` | 受限 | 受限 | 已有 | 需要 links。支持指向授权根内的相对与虚拟绝对目标。操作末级链接与跟随链接分别处理。 |
| 83 | `fs.symlinkSync` | 缺少 | 受限 | 已有 | 需要 links。允许在根目录内跨子目录引用，主机绝对路径不暴露给脚本。 |
| 84 | `fs.truncateSync` | 缺少 | 受限 | 已有 | 等待路径对应文件缩短或扩展，负长度按零处理，实际文件大小由系统决定。 |
| 85 | `fs.unlinkSync` | 缺少 | 受限 | 已有 | 删除文件或已授权的目录项，删除链接不删除目标。目录本身使用 rmdir 或 rm。 |
| 86 | `fs.unwatchFile` | 受限 | 受限 | 已有 | 可移除指定监听器或清空同路径监听。最后一个监听器移除后停止轮询，正在处理的结果不再投递。 |
| 87 | `fs.utimesSync` | 缺少 | 受限 | 已有 | 按原生秒数拆分规则传输整数秒与纳秒。系统不支持描述符空路径设时时普通文件回退到 Java 文件属性，最终精度取决于文件系统。 |
| 88 | `fs.watch` | 受限 | 受限 | 已有 | 使用 Android WatchService，支持递归、Buffer 文件名、取消和关闭。后续写入等待首次注册，注册错误异步通知，事件合并与监听资源由系统决定。 |
| 89 | `fs.watchFile` | 受限 | 受限 | 已有 | 按间隔查询状态，支持 bigint、同路径监听复用及移除。间隔受宿主调度影响，ref 状态不控制 Android 进程存活。 |
| 90 | `fs.writeFileSync` | 缺少 | 受限 | 已有 | 支持编码、常用标志、创建模式和 flush。写入完成后返回，独占冲突和底层文件错误在调用处抛出。 |
| 91 | `fs.writeSync` | 缺少 | 受限 | 已有 | 支持字符串、缓冲区和定位写入，返回实际写入量。未指定位置时由句柄维护当前位置。 |
| 92 | `fs.writevSync` | 缺少 | 受限 | 已有 | 合并缓冲区并等待写入，返回实际字节数。已验证超过原有单次传输阈值的文件。 |

## 网络、系统与性能

| 序号 | API | 上轮默认 | 当前默认 | 当前内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- | --- |
| 93 | `http.setGlobalProxyFromEnv` | 受限 | 受限 | 受限 | 同一会话按大小写优先级配置 HTTP(S) 代理并支持恢复。已核对 Basic 认证、CONNECT 隧道、根域和子域、通配符、端口与 IPv4 区间排除。目标和代理须分别授权。仅支持 HTTP(S) 代理，不接管应用进程的全局网络。 |
| 94 | `net.BoundSocket` | 受限 | 受限 | 受限 | 领取宿主已绑定的明文 TCP 本机地址和端口，支持交给服务器监听或由客户端保留源端口连接授权目标。fd 是会话编号，系统引擎没有文件管道、跨线程移交或原生描述符。 |
| 95 | `os.setPriority` | 缺少 | 受限 | 受限 | 需 changePriority。单参数、PID 0 和当前逻辑 PID 作用于 Android 应用主线程。使用系统 setpriority 并回读，已验证 nice 值实际增加 1。其他 PID 不会传给系统，提高优先级仍受内核权限限制。 |
| 96 | `perf_hooks.eventLoopUtilization` | 受限 | 受限 | 受限 | 支持累计、单快照差值与双快照差值，扣除会话启动阶段。空闲时间按交还执行权到端口回包或下一次求值估算。系统引擎不提供 libuv 的轮询空闲计数。 |
| 97 | `perf_hooks.importHistogram` | 受限 | 受限 | 受限 | 支持版本 1 的 64 位值与计数、桶偏移、比例、指数加权状态、差分、追加记录和重置。8 组导出数据双向核对。部分统计方法尚未覆盖，Number 类型的读取仍按 JavaScript 数字精度取整。 |

## 进程

一个会话是独立的 JavaScript isolate。同一 Android 应用可同时使用多个会话。对宿主进程、沙箱服务和调用线程的操作不能等价为对某个会话的操作。

默认 `ProcessAccess()` 关闭全部四项授权。受保护的调用缺少授权时抛出 `ERR_ACCESS_DENIED`。身份读取使用创建会话时的快照，获准的变更完成后更新当前会话快照。资源计数、身份变更和调度请求受调用点转换条件约束。

| 显式授权 | 数据和归属 |
| --- | --- |
| `identity = true` | 用户、组与补充组来自宿主应用。os.userInfo 同步使用应用真实用户和组。应用所有文件的 uid、gid 来自系统文件元数据，缓存目录的组可能与进程有效组不同。内存卷默认保留独立身份。同时设置 `memoryFileSystem = true`、`useProcessFileOwner = true` 时，文件创建与卷内访问检查使用已授权的应用有效用户和组。 |
| `resources = true` | cpuUsage、resourceUsage 和 memoryUsage.rss 来自宿主应用进程。threadCpuUsage 只读应用主线程。availableMemory、memoryUsage.heapTotal 和 heapUsed 为应用 Java 堆口径。无法取得 V8 的 external、arrayBuffers 和单个 isolate 实际占用。 |
| `changeIdentity = true` | 对当前应用请求变更用户、组和补充组。已满足的单项身份请求直接成功。Android 应用的系统调用过滤可能直接终止进程，过滤生效时对受阻的变更返回 EPERM。该选项不会授予系统特权。 |
| `changePriority = true` | 设置当前 Android 应用主线程的 nice 值并实际回读。传入的逻辑 PID 只能表示自身，不能控制其他系统进程。 |
| 不授权 | memoryUsage 保留会话堆配置中的 heapTotal，诊断报告不附加应用资源计数。pid 为会话编号，不能用于查询其他进程。 |

系统身份和调度的影响可能超出当前会话，退出、取消和关闭不会撤销已完成的系统变更。Android 的 [Os 接口](https://developer.android.com/reference/android/system/Os)标明普通应用不具备更改身份所需的权限。[系统应用进程调用策略](https://android.googlesource.com/platform/bionic/+/refs/heads/main/libc/SECCOMP_BLOCKLIST_APP.TXT)列出受限调用，[Android 的组管理实现](https://android.googlesource.com/platform/bionic/+/refs/heads/main/libc/bionic/grp_pwd.cpp)说明了 initgroups 的平台语义。

| 序号 | API | 上轮默认 | 当前默认 | 当前内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- | --- |
| 98 | `process.abort` | 缺少 | 受限 | 受限 | 立即终止当前脚本会话，跳过 exit 监听器。宿主收到 SIGABRT 和退出码 134。不会终止 Android 进程或写出核心转储。 |
| 99 | `process.allowedNodeEnvironmentFlags` | 受限 | 受限 | 受限 | 返回只读 Set。这里没有解析 NODE_OPTIONS 的 Node 启动器，实际允许集合为空，不照搬桌面端的标志表。 |
| 100 | `process.availableMemory` | 缺少 | 受限 | 受限 | 需 resources。读取 Android 宿主应用 Java 堆上限减去当前已用字节。与 Node 的系统及进程可用内存口径不同，不代表 isolate 剩余内存。 |
| 101 | `process.binding` | 受限 | 受限 | 受限 | constants 的 os、fs、crypto、zlib 表与模块共享，trace 和 internal 仅含目标版本的事件阶段与文件格式编号。另支持 util 类型、buffer 字节操作及 uv 错误表。无原生对象、模块源码或系统句柄，其他绑定报 No such module。 |
| 102 | `process.chdir` | 缺少 | 受限 | 已有 | 在授权目录中检查真实路径、目录类型和进入权限后才更新会话工作目录。失败保留旧目录，不能越过授权根。 |
| 103 | `process.config` | 受限 | 受限 | 受限 | 提供冻结配置及目标架构、国际化等可检测特性。另有 process.features 标明协议、调试和加载能力。缺少 Node 的完整构建变量、链接参数或扩展编译配置。 |
| 104 | `process.cpuUsage` | 缺少 | 受限 | 受限 | 需 resources。使用宿主应用进程的 getrusage 结果返回 user 和 system 微秒数，支持传入上次结果求差。不是单个脚本的 CPU 时间。 |
| 105 | `process.debugPort` | 缺少 | 受限 | 受限 | 提供会话内独立的调试端口配置，按 Node 校验 0 或 1024 至 65535。系统没有 Inspector 服务，设置数值不启动监听。 |
| 106 | `process.dlopen` | 缺少 | 受限 | 受限 | 按 Node 禁用扩展的行为，在读取参数前抛出 ERR_DLOPEN_DISABLED。已验证 .node 路径解析、动态导入、失败缓存清理和包的脚本回退。系统引擎没有 Node-API 装载环境，不能执行原生扩展。 |
| 107 | `process.domain` | 受限 | 受限 | 受限 | 初始为 null。按需加载 domain 后支持嵌套作用域、绑定、拦截、事件成员和计时器错误路由。与进程异常捕获器互斥。系统未提供所有原生异步回调或 Promise 的域传播。 |
| 108 | `process.execve` | 缺少 | 受限 | 受限 | 脚本 isolate 与其他会话共享进程，按原生 Worker 行为在参数校验前抛出 ERR_WORKER_UNSUPPORTED_OPERATION，并在首次调用时发出实验性警告。没有可独立替换的进程映像。 |
| 109 | `process.exit` | 受限 | 受限 | 受限 | 触发一次 exit，允许监听器更新退出码，随后销毁当前 isolate。宿主异常保留脚本退出事件可见的有符号整数，原生子进程的系统状态只保留低八位。关闭依赖异步消息，不保证同步指令立即停止。 |
| 110 | `process.finalization` | 受限 | 受限 | 受限 | 支持弱引用注册、注销及 exit、beforeExit 回调。需引擎支持 WeakRef 与 FinalizationRegistry。长驻会话不会因一次求值结束自动触发 beforeExit，强制终止不执行清理回调。 |
| 111 | `process.getegid` | 缺少 | 受限 | 受限 | 需 identity。读取创建会话时 Android 宿主应用的有效组 ID，未授权时拒绝。 |
| 112 | `process.geteuid` | 缺少 | 受限 | 受限 | 需 identity。读取创建会话时 Android 宿主应用的有效用户 ID，不暴露系统隔离服务的身份。 |
| 113 | `process.getgid` | 缺少 | 受限 | 受限 | 需 identity。返回宿主应用的真实组 ID，与内存卷文件的虚拟组独立。 |
| 114 | `process.getgroups` | 缺少 | 受限 | 受限 | 需 identity。通过 getgroups 读取宿主应用的补充组并确保包含有效组。每次返回独立数组。 |
| 115 | `process.getuid` | 缺少 | 受限 | 受限 | 需 identity。返回宿主应用的真实用户 ID，不使用内存卷虚拟所有者代替。 |
| 116 | `process.hasUncaughtExceptionCaptureCallback` | 可用 | 可用 | 可用 | 读取本会话当前是否注册了异常捕获器，验证设置、重复设置和清空后的状态。 |
| 117 | `process.initgroups` | 缺少 | 受限 | 受限 | 需 changeIdentity。按用户名或用户 ID 和附加组调用系统 initgroups。Android 的实现依赖 setgroups，普通应用策略禁止此调用，返回 EPERM。 |
| 118 | `process.kill` | 缺少 | 受限 | 受限 | 默认接受当前逻辑 PID 或会话自身的组 0。支持信号 0、数字和名称、同一编号的别名监听及无监听器时的会话终止。启用命令授权后可操作本会话的直接子进程。Android 14 起另可按命令启用 `allowSystemPid` 接受其自报的正 PID，进程退出即撤销，其他系统 PID 报 ESRCH。 |
| 119 | `process.loadEnvFile` | 缺少 | 受限 | 已有 | 从当前授权目录读取 .env 或指定文件，等待读取完成再合并到会话环境，保留已有值。不会读取宿主环境变量。 |
| 120 | `process.reallyExit` | 受限 | 受限 | 受限 | 跳过 exit 监听器直接关闭当前会话并保留退出码，不能结束宿主进程。 |
| 121 | `process.report` | 受限 | 受限 | 受限 | 支持可选环境与网络信息、标准流、内存文件和授权目录。可配置会话报告信号及异常终止报告。resources 控制应用计数。系统异常终止使用最后送达的快照，无法恢复原生栈或已经销毁的内存卷。 |
| 122 | `process.resourceUsage` | 缺少 | 受限 | 受限 | 需 resources。使用 RUSAGE_SELF 返回宿主应用进程的 16 个资源计数，包含峰值驻留内存、缺页和上下文切换。Linux 未统计的项目按系统结果返回。 |
| 123 | `process.setSourceMapsEnabled` | 受限 | 受限 | 受限 | 支持内联和项目导入的外部 .map 文件。已验证 npm 工作区链接指向同一模块时的原文件位置与切换。未读取远程映射，自定义栈格式化及复杂转译位置仍有差异。 |
| 124 | `process.setUncaughtExceptionCaptureCallback` | 受限 | 受限 | 受限 | 处理定时器、微任务等运行库调度入口的未捕获异常，支持监视事件和单一捕获器。显式求值失败仍返回调用方，不能拦截所有引擎原生异常。 |
| 125 | `process.setegid` | 缺少 | 受限 | 受限 | 需 changeIdentity。支持组名和数字，设置当前有效组成功。普通应用的系统调用过滤生效时请求其他有效组返回 EPERM，原组保持不变。 |
| 126 | `process.seteuid` | 缺少 | 受限 | 受限 | 需 changeIdentity。校验用户标识，设置当前有效用户成功。普通应用的系统调用过滤生效时请求其他有效用户返回 EPERM，原用户保持不变。 |
| 127 | `process.setgid` | 缺少 | 受限 | 受限 | 需 changeIdentity。设置当前实际组成功。普通应用的系统调用过滤生效时请求其他实际组返回 EPERM，原组保持不变。 |
| 128 | `process.setgroups` | 缺少 | 受限 | 受限 | 需 changeIdentity。校验数组、逐项解析组标识，系统允许时调用 setgroups。普通应用即使传入当前补充组仍收到 EPERM，已核对原生子进程与 Android。 |
| 129 | `process.setuid` | 缺少 | 受限 | 受限 | 需 changeIdentity。按数字和当前 Android 应用用户名验证同值成功。切换实际用户需系统允许 setuid，API 35 普通应用返回 EPERM，原身份保持不变。 |
| 130 | `process.sourceMapsEnabled` | 可用 | 可用 | 可用 | 只读 getter 反映本会话的实际开关，已验证开启时还原原文件位置和关闭后显示生成文件。 |
| 131 | `process.threadCpuUsage` | 缺少 | 受限 | 受限 | 需 resources。在 Android 应用主线程上读取 RUSAGE_THREAD，支持用户态、内核态微秒值及差值。没有获取 V8 工作线程计数的接口。 |
| 132 | `process.umask` | 受限 | 受限 | 受限 | 会话内读取或更新创建掩码，返回旧值，支持八进制字符串。创建时文件的最终权限还受 Android 进程掩码影响。 |

## TLS 与工具

| 序号 | API | 上轮默认 | 当前默认 | 当前内存卷 | 实测行为、条件或无法对齐的原因 |
| ---: | --- | --- | --- | --- | --- |
| 133 | `tls.CLIENT_RENEG_LIMIT` | 受限 | 受限 | 受限 | 默认 3，可为新建服务配置。按系统握手完成通知限制后续握手，不能强制提供程序支持重新协商。 |
| 134 | `tls.CLIENT_RENEG_WINDOW` | 受限 | 受限 | 受限 | 默认 600 秒，可为新建服务配置。使用 Android 单调时钟统计，未在设备上触发重复协商。 |
| 135 | `tls.DEFAULT_ECDH_CURVE` | 受限 | 受限 | 受限 | 默认 auto。支持常用曲线名、别名及冒号分隔的组列表。API 37 可设置系统命名组，实测 TLS 1.2 和 1.3 均选到指定的 P-256。API 35 没有设置接口，按实际协商组核对，不匹配时拒绝交付。 |
| 136 | `tls.SecureContext` | 受限 | 受限 | 受限 | 保存协议、套件、命名组、附加 CA 及脚本提供的身份。SNI 和 ALPN 回调可按连接选择证书，系统 TLS 完成握手。context 可查询版本范围，没有 OpenSSL 句柄。 |
| 137 | `tls.createSecureContext` | 受限 | 受限 | 受限 | 支持 PEM 密钥、证书链和已支持的 PKCS#12 格式。脚本身份在内存中装入新上下文，不读取宿主私钥。自定义客户端信任上下文需提供原信任管理器。 |
| 138 | `tls.getCACertificates` | 受限 | 受限 | 受限 | 区分 bundled、system、default 和 extra。系统列表是 Android 预装公共根，自定义信任管理器可返回其公开的签发者。单独传入的 SSLContext 没有枚举接口时默认列表为空。 |
| 139 | `tls.getCertificateCompressionAlgorithms` | 受限 | 受限 | 受限 | 每次返回独立数组。Android 的公开套接字接口没有供脚本选择的证书压缩算法，因此能力列表为空。通用 zlib 支持不能代表 TLS 支持。 |
| 140 | `tls.rootCertificates` | 可用 | 可用 | 可用 | 返回构建机 Node 随附的冻结公共根列表，与 bundled 查询一致。该列表不会替换 Android 信任库。 |
| 141 | `tls.setDefaultCACertificates` | 受限 | 受限 | 受限 | 设置当前会话后续 TLS 与 HTTPS 连接的附加证书检查。脚本能进一步限制信任，不能绕过宿主证书链或主机名校验。 |
| 142 | `util.setTraceSigInt` | 缺少 | 受限 | 受限 | 启用后，当前会话无处理器的 SIGINT 终止会向宿主日志回传中断栈。不会安装 Android 系统信号处理器，也不能中断其他执行线程。 |
| 143 | `util.transferableAbortController` | 受限 | 受限 | 受限 | 创建可转移的取消信号。本会话内可通过 structuredClone 和 MessageChannel 多次投递，各接收者独立复制原因和错误类型。系统引擎没有 Worker 传输通道。 |
| 144 | `util.transferableAbortSignal` | 受限 | 受限 | 受限 | 标记并返回原信号。保留重复引用、已取消状态和可复制的嵌套 cause，后续取消异步交付。普通转发监听与原生行为一致，可能被更早的 stopImmediatePropagation 阻止。 |

## 验证范围

- [原生对照](../js/test/audit/native.cjs)使用同一组[行为脚本](../js/test/contracts/)、[临时宿主目录和预留端口用例](../js/test/host-contracts/)与[独立退出脚本](../js/test/process-exit/)。Android 端对应[兼容用例](../runtime/src/androidTest/java/android/jsruntime/compat/CompatibilityTest.kt)及[退出与隔离验证](../runtime/src/androidTest/java/android/jsruntime/RuntimeTest.kt)。
- 授权变更单独检查[文件](../runtime/src/androidTest/java/android/jsruntime/storage/HostFilesTest.kt)、[调用点转换](../runtime/src/androidTest/java/android/jsruntime/bridge/HostCallsTest.kt)、[应用身份和资源](../runtime/src/androidTest/java/android/jsruntime/process/ProcessAccessTest.kt)、[DNS](../runtime/src/androidTest/java/android/jsruntime/net/DnsTest.kt)、[代理](../runtime/src/androidTest/java/android/jsruntime/net/http/HttpProxyTest.kt)、[握手缓存](../runtime/src/androidTest/java/android/jsruntime/net/http/HttpClientTest.kt)、[回环连接](../runtime/src/androidTest/java/android/jsruntime/net/SocketTest.kt)和 [TLS](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsSocketTest.kt)。设备拒绝硬链接的用例只验证了错误行为。
- 密钥、证书与直方图通过[原生互操作](../runtime/src/androidTest/java/android/jsruntime/compat/NodeApiTest.kt)、[Android 证书用例](../runtime/src/androidTest/java/android/jsruntime/compat/CertificateTest.kt)和[主机端复核](../js/test/audit/report.cjs)验证。涉及系统进程终止、真实用户切换、原生扩展和系统信号的缺项只核对原生接口与平台边界，不执行有副作用的系统操作。
