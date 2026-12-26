# Node.js 24 成员逐项复核

原生基线为 macOS 上的 Node.js 24.24.0，设备为 API 35 和系统 WebView 159.0.8154.107。顶层名称见[144 项复核](NODE_API_144.md)，当前各模块的名称、类型和常量值见[设备快照](NODE_API_AUDIT.md)。

## 计数方法

[原始成员名单](../js/test/audit/default-initial.json)按完整访问路径保留默认模式缺少的 178 个成员，同一实现可能被多个原型或别名引用。另行检查普通函数的附加属性和 19 个子命名空间，保留[补充名单](../js/test/audit/supplement-initial.json)。下表三组分别统计，不与顶层名称相加。

| 清单 | 范围 | 原缺项 | 已补齐名称 | 仍缺少 |
| --- | --- | ---: | ---: | ---: |
| 原始成员 | 11 个模块的原缺失路径 | 178 | 178 | 0 |
| 函数属性 | 58 个普通函数属性 | 9 | 9 | 0 |
| 命名空间 | 517 个成员 | 39 | 35 | 4 |

表中按默认 Android 运行库身份计数。显式开启 `SessionOptions(useNodeReleaseMetadata = true)` 后，两种文件模式另有 3 个 Node.js 目标版本的发行字段。该配置单独清点，不并入默认导出。详见[发行信息](NODE_MODULES.md)。

“已导出”表示设备快照中有此名称，并在说明中列出实际支持范围。“缺少”表示没有足够的系统接口或对应数据。两种文件模式在以上清单中的名称状态一致。对行为的判断结合[通用脚本](../js/test/contracts/)、[授权目录及网络脚本](../js/test/host-contracts/)和[Android 测试](../runtime/src/androidTest/java/com/eitanliu/javascript/)，不会把名称存在当作全部参数、时间顺序和错误都已通过测试。

内存卷初始共有 327 条缺失成员路径，其中 178 条属于文件模块。复用读写流、时间属性和目录读取逻辑后，文件模块缺失成员降至 0。两种模式均导出两个 TLS Finished 方法，[生命周期契约](../js/test/contracts/parity-tls-finished-state.js)与[握手后的平台差异](../js/compat/tls-finished.mjs)分别核验。动态创建的 FileHandle 另测资源编号、按行读取、字节流和取消，这些实例方法不计入 178 条基线。

## 原始成员

### assert

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 1 | `assert.AssertionError.prepareStackTrace` | 已导出 | 继承当前会话的 Error 格式化入口，可结合源码映射还原位置。自定义 V8 格式化器仍依赖引擎。 |

### crypto

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 2 | `crypto.Cipheriv.prototype.final` | 已导出 | 结束 AES-GCM 编码并生成认证标签，第二次结束会失败。 |
| 3 | `crypto.Cipheriv.prototype.getAuthTag` | 已导出 | 只在加密完成后交付标签副本，当前为 16 字节。 |
| 4 | `crypto.Cipheriv.prototype.setAAD` | 已导出 | 支持分次设置附加认证数据，必须早于第一段正文。 |
| 5 | `crypto.Cipheriv.prototype.setAutoPadding` | 已导出 | GCM 不使用块填充。结束前可链式调用，结束后拒绝。 |
| 6 | `crypto.Cipheriv.prototype.update` | 已导出 | AES-GCM 分段输出密文并保留编码状态，已对照三种 AES 密钥长度。 |
| 7 | `crypto.Decipheriv.prototype.final` | 已导出 | 验证完整标签后返回解密结果。缺少标签或认证失败时不交付明文。 |
| 8 | `crypto.Decipheriv.prototype.setAAD` | 已导出 | 在数据处理前设置附加认证数据，按传入顺序拼接。 |
| 9 | `crypto.Decipheriv.prototype.setAuthTag` | 已导出 | 接收 16 字节认证标签。其他长度或重复设置仍受实现限制。 |
| 10 | `crypto.Decipheriv.prototype.setAutoPadding` | 已导出 | 沿用 GCM 无块填充语义，不能据此切换到分组填充模式。 |
| 11 | `crypto.Decipheriv.prototype.update` | 已导出 | 暂存密文，明文统一在 final 验证通过后返回，与原生的分段交付时机不同。 |
| 12 | `crypto.KeyObject.from` | 已导出 | 从本会话可导出的 CryptoKey 获取密钥对象。保留不可导出限制。 |
| 13 | `crypto.KeyObject.prototype.toCryptoKey` | 已导出 | 按已支持算法检查类型、曲线、用途和可导出标志，仅在当前会话有效。 |
| 14 | `crypto.KeyObject.prototype.type` | 已导出 | 返回 secret、public 或 private，覆盖生成、导入和格式转换。 |
| 15 | `crypto.X509Certificate.prototype.checkIssued` | 已导出 | 按证书发行者、主体和相关标识判断签发关系，独立的签名验证由 verify 完成。 |
| 16 | `crypto.X509Certificate.prototype.checkPrivateKey` | 已导出 | 比较证书公钥与输入私钥对应的公钥，受可解析的密钥种类限制。 |
| 17 | `crypto.X509Certificate.prototype.infoAccess` | 已导出 | 读取证书信息访问扩展，缺少该扩展时为 undefined，不访问其中的网址。 |
| 18 | `crypto.X509Certificate.prototype.issuerCertificate` | 已导出 | 从 TLS 对端实际发送的证书链关联签发者。单独加载证书不会自动寻找上级。 |
| 19 | `crypto.X509Certificate.prototype.keyUsage` | 已导出 | 读取扩展密钥用途 OID，未配置时返回 undefined。 |
| 20 | `crypto.X509Certificate.prototype.publicKey` | 已导出 | 从证书中的公钥信息构造 KeyObject。仅支持已接入的公钥格式。 |
| 21 | `crypto.X509Certificate.prototype.signatureAlgorithm` | 已导出 | 将已知算法标识转换为名称，未知标识保留 OID 供调用方判断。 |
| 22 | `crypto.X509Certificate.prototype.signatureAlgorithmOid` | 已导出 | 从证书 DER 读取签名算法的对象标识符。 |
| 23 | `crypto.X509Certificate.prototype.verify` | 已导出 | 支持已接入的 RSA、ECDSA 和 Ed25519 证书签名验证。证书信任链仍由宿主校验。 |

### dgram

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 24 | `dgram.Socket.prototype.addMembership` | 已导出 | 在绑定接口加入已授权的 IPv4 或 IPv6 组，需要可转换的调用点。 |
| 25 | `dgram.Socket.prototype.addSourceSpecificMembership` | 已导出 | 按系统网卡和指定来源加入已授权的 IPv4 或 IPv6 组，来源与目标须同一地址族。 |
| 26 | `dgram.Socket.prototype.bindSync` | 已导出 | 等待系统端口绑定后返回，地址立即可查，listening 事件稍后交付。只允许显式授权的绑定地址。 |
| 27 | `dgram.Socket.prototype.connectSync` | 已导出 | 等待真实 UDP 连接后返回，可在已绑定端口上连接、断开、再次连接。连接目标独立授权，只有出站权限时断开会释放连接。 |
| 28 | `dgram.Socket.prototype.dropMembership` | 已导出 | 在选定接口退出已授权组，系统失败以错误返回。 |
| 29 | `dgram.Socket.prototype.dropSourceSpecificMembership` | 已导出 | 按网卡、来源和组地址退出，IPv4 与 IPv6 均已执行。 |
| 30 | `dgram.Socket.prototype.ref` | 已导出 | 恢复 UDPWrap 在活动资源中的引用，不决定宿主应用寿命。 |
| 31 | `dgram.Socket.prototype.setMulticastInterface` | 已导出 | 按绑定地址或 IPv6 区域名选择实际系统网卡，失败经 error 事件通知。 |
| 32 | `dgram.Socket.prototype.setMulticastLoopback` | 已导出 | 设置真实组播回环选项并返回布尔值，系统失败经 error 事件通知。 |
| 33 | `dgram.Socket.prototype.setMulticastTTL` | 已导出 | 校验跳数并提交到系统组播选项，支持范围受系统套接字限制。 |
| 34 | `dgram.Socket.prototype.setTTL` | 已导出 | 校验并提交单播 TTL 或 IPv6 跳数，系统失败经 error 事件通知。 |
| 35 | `dgram.Socket.prototype.unref` | 已导出 | 从活动引用计数移除 UDPWrap，不关闭套接字。 |

### dns

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 36 | `dns.Resolver.prototype.setLocalAddress` | 已导出 | 选中已授权的本地来源与服务器组合。未配置对应 DnsRoute 时拒绝查询，不修改设备 DNS 或网卡。 |

### fs

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 37 | `fs.Dir.prototype.path` | 已导出 | 保留调用方打开目录时的路径。子目录另行拼接父路径。 |
| 38 | `fs.Dir.prototype.processReadResult` | 已导出 | 将名称和类型组成的目录项追加到当前目录的待读列表，供后续 read 或 readSync 读取。 |
| 39 | `fs.Dir.prototype.readSyncRecursive` | 已导出 | 追加指定子目录的条目。默认模式等待宿主读取，内存卷直接执行。 |
| 40 | `fs.Dirent.prototype.isBlockDevice` | 已导出 | 从文件类型位判断块设备。授权目录拒绝打开特殊设备。 |
| 41 | `fs.Dirent.prototype.isCharacterDevice` | 已导出 | 从类型位判断字符设备。不会授予设备节点访问权。 |
| 42 | `fs.Dirent.prototype.isFIFO` | 已导出 | 通过目录项文件类型位识别命名管道。不为普通文件读写隐式创建管道。 |
| 43 | `fs.Dirent.prototype.isSocket` | 已导出 | 识别套接字类型。文件授权不支持直接打开 Unix 套接字。 |
| 44 | `fs.FileReadStream.prototype.autoClose` | 已导出 | 接受流选项并反映自动关闭状态。传入句柄时需协调显式销毁和手动关闭。 |
| 45 | `fs.FileReadStream.prototype.close` | 已导出 | 完成当前读写后释放句柄并通知关闭。会话销毁也会回收宿主描述符。 |
| 46 | `fs.FileReadStream.prototype.open` | 已导出 | 按需异步打开一次，触发 open 和 ready，使用传入的句柄时不再打开路径。 |
| 47 | `fs.FileReadStream.prototype.pending` | 已导出 | 文件编号尚未就绪时为 true，传入已打开的句柄后为 false。 |
| 48 | `fs.FileWriteStream.prototype.autoClose` | 已导出 | 接受流选项并反映自动关闭状态。传入句柄时需协调显式销毁和手动关闭。 |
| 49 | `fs.FileWriteStream.prototype.close` | 已导出 | 完成当前读写后释放句柄并通知关闭。会话销毁也会回收宿主描述符。 |
| 50 | `fs.FileWriteStream.prototype.destroySoon` | 已导出 | 结束写入并等待未完成的数据块，后续关闭受 autoClose 控制。 |
| 51 | `fs.FileWriteStream.prototype.open` | 已导出 | 按需异步打开一次，触发 open 和 ready，使用传入的句柄时不再打开路径。 |
| 52 | `fs.FileWriteStream.prototype.pending` | 已导出 | 文件编号尚未就绪时为 true，传入已打开的句柄后为 false。 |
| 53 | `fs.ReadStream.prototype.autoClose` | 已导出 | 接受流选项并反映自动关闭状态。传入句柄时需协调显式销毁和手动关闭。 |
| 54 | `fs.ReadStream.prototype.close` | 已导出 | 完成当前读写后释放句柄并通知关闭。会话销毁也会回收宿主描述符。 |
| 55 | `fs.ReadStream.prototype.open` | 已导出 | 按需异步打开一次，触发 open 和 ready，使用传入的句柄时不再打开路径。 |
| 56 | `fs.ReadStream.prototype.pending` | 已导出 | 文件编号尚未就绪时为 true，传入已打开的句柄后为 false。 |
| 57 | `fs.Stats.prototype.isBlockDevice` | 已导出 | 从文件类型位判断块设备。授权目录拒绝打开特殊设备。 |
| 58 | `fs.Stats.prototype.isCharacterDevice` | 已导出 | 从类型位判断字符设备。不会授予设备节点访问权。 |
| 59 | `fs.Stats.prototype.isFIFO` | 已导出 | 根据文件状态中的类型位识别命名管道。 |
| 60 | `fs.Stats.prototype.isSocket` | 已导出 | 识别套接字类型。文件授权不支持直接打开 Unix 套接字。 |
| 61 | `fs.WriteStream.prototype.autoClose` | 已导出 | 接受流选项并反映自动关闭状态。传入句柄时需协调显式销毁和手动关闭。 |
| 62 | `fs.WriteStream.prototype.close` | 已导出 | 完成当前读写后释放句柄并通知关闭。会话销毁也会回收宿主描述符。 |
| 63 | `fs.WriteStream.prototype.destroySoon` | 已导出 | 结束写入并等待未完成的数据块，后续关闭受 autoClose 控制。 |
| 64 | `fs.WriteStream.prototype.open` | 已导出 | 按需异步打开一次，触发 open 和 ready，使用传入的句柄时不再打开路径。 |
| 65 | `fs.WriteStream.prototype.pending` | 已导出 | 文件编号尚未就绪时为 true，传入已打开的句柄后为 false。 |

### http

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 66 | `http.Agent.prototype.createConnection` | 已导出 | 调用授权的 TCP 或 TLS 出站接口。使用自建连接发送 HTTP 时还要通过目标来源校验。 |
| 67 | `http.Agent.prototype.createSocket` | 已导出 | 接收同步返回或异步回调的套接字，按连接目标登记，失败不会回退到默认请求。 |
| 68 | `http.Agent.prototype.keepSocketAlive` | 已导出 | 设置保活、取消活动引用并按服务器超时提示提前过期。实际连接池由宿主管理。 |
| 69 | `http.Agent.prototype.removeSocket` | 已导出 | 从对应目标的活动及空闲列表移除套接字，更新计数。 |
| 70 | `http.Agent.prototype.reuseSocket` | 已导出 | 标记复用并恢复引用。自建 HTTP/1.1 通道每条连接只处理一次交换。 |
| 71 | `http.ClientRequest.prototype.onSocket` | 已导出 | 在连接可用后应用请求选项并发出 socket，异步失败时不发送请求。 |
| 72 | `http.ClientRequest.prototype.path` | 已导出 | 支持重设路径和查询串，拒绝未转义的控制字符和空格。 |
| 73 | `http.ClientRequest.prototype.setNoDelay` | 已导出 | 为显式套接字或单次宿主 HTTP 请求设置 TCP_NODELAY。 |
| 74 | `http.ClientRequest.prototype.setSocketKeepAlive` | 已导出 | 可设置 TCP 保活开关。系统接口不保证采用脚本给出的初始延时。 |
| 75 | `http.ClientRequest.prototype.addTrailers` | 已导出 | 仅显式 HTTP/1.1 套接字支持请求尾部字段，需要来源与套接字双重授权。 |
| 76 | `http.ClientRequest.prototype.flushHeaders` | 已导出 | GET 和 HEAD 可在 end 前发起请求。其他请求体由宿主缓冲至 end。 |
| 77 | `http.MessageEvent.prototype.initMessageEvent` | 已导出 | 按参数构造新的消息事件并保留原对象，核对类型、数据、来源和事件编号。 |
| 78 | `http.OutgoingMessage.prototype.addTrailers` | 已导出 | 按 HTTP 头规则校验并记录尾部字段，最终发送取决于具体请求或响应。 |
| 79 | `http.OutgoingMessage.prototype.flushHeaders` | 已导出 | 通过具体消息实现发出头部，直接使用抽象类时报 ERR_METHOD_NOT_IMPLEMENTED。 |
| 80 | `http.Server.prototype.ref` | 已导出 | 恢复该服务或连接在会话活动资源中的引用，不延长 Android 进程寿命。 |
| 81 | `http.Server.prototype.unref` | 已导出 | 取消会话活动引用，连接仍保留到关闭或会话销毁。 |
| 82 | `http.ServerResponse.prototype.addTrailers` | 已导出 | 回环 HTTP/1.1 分块响应结束时写入尾部字段，已通过真实客户端验证。 |
| 83 | `http.ServerResponse.prototype.flushHeaders` | 已导出 | 在正文结束前向回环客户端发送响应头，后续数据支持分块交付。 |

### https

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 84 | `https.Agent.prototype.createConnection` | 已导出 | 调用授权的 TCP 或 TLS 出站接口。使用自建连接发送 HTTP 时还要通过目标来源校验。 |
| 85 | `https.Agent.prototype.keepSocketAlive` | 已导出 | 设置保活、取消活动引用并按服务器超时提示提前过期。实际连接池由宿主管理。 |
| 86 | `https.Agent.prototype.createSocket` | 已导出 | 接收同步返回或异步回调的套接字，按连接目标登记，失败不会回退到默认请求。 |
| 87 | `https.Agent.prototype.removeSocket` | 已导出 | 从对应目标的活动及空闲列表移除套接字，更新计数。 |
| 88 | `https.Agent.prototype.reuseSocket` | 已导出 | 标记复用并恢复引用。自建 HTTP/1.1 通道每条连接只处理一次交换。 |
| 89 | `https.Server.prototype.addContext` | 已导出 | 保存按主机名或通配后缀选择的证书，允许在系统握手前选择身份。握手后继续核对协议与套件限制。 |
| 90 | `https.Server.prototype.getTicketKeys` | 已导出 | 继承 TLS 服务的行为。每次返回 48 字节 Buffer 副本，在当前脚本会话内标识服务端 TLS 上下文。Android 保管实际票据密钥，标识不能导出密钥或跨进程使用。 |
| 91 | `https.Server.prototype.setSecureContext` | 已导出 | 更新后续 TLS 握手的身份、版本和套件策略，空配置恢复宿主身份。已有连接不变。 |
| 92 | `https.Server.prototype.setTicketKeys` | 已导出 | HTTPS 请求使用对应的 TLS 上下文。在同一授权监听端点和相同认证配置下，为后续握手切换或恢复上下文。需脚本证书和密钥或宿主工厂，仅有固定宿主上下文时报告 ERR_TLS_TICKET_KEYS_UNSUPPORTED。 |
| 93 | `https.Server.prototype.ref` | 已导出 | 恢复该服务或连接在会话活动资源中的引用，不延长 Android 进程寿命。 |
| 94 | `https.Server.prototype.unref` | 已导出 | 取消会话活动引用，连接仍保留到关闭或会话销毁。 |

### net

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 95 | `net.Server.prototype.ref` | 已导出 | 恢复该服务或连接在会话活动资源中的引用，不延长 Android 进程寿命。 |
| 96 | `net.Server.prototype.unref` | 已导出 | 取消会话活动引用，连接仍保留到关闭或会话销毁。 |
| 97 | `net.Socket.prototype.bytesRead` | 已导出 | 统计实际交付给脚本的接收字节数，TLS 计的是应用数据。 |
| 98 | `net.Socket.prototype.bytesWritten` | 已导出 | 统计已写入及排队的应用字节数，不能推断对端已收到。 |
| 99 | `net.Socket.prototype.localAddress` | 已导出 | 连接或预留成功后返回实际本地地址，尚未连接时为 undefined。 |
| 100 | `net.Socket.prototype.localFamily` | 已导出 | 返回本地 IPv4 或 IPv6 地址族，未就绪时为 undefined。 |
| 101 | `net.Socket.prototype.localPort` | 已导出 | 连接或领取预留地址后返回实际本地端口。 |
| 102 | `net.Socket.prototype.ref` | 已导出 | 恢复该服务或连接在会话活动资源中的引用，不延长 Android 进程寿命。 |
| 103 | `net.Socket.prototype.remoteAddress` | 已导出 | 连接成功后返回实际对端地址，未连接时为 undefined。 |
| 104 | `net.Socket.prototype.remoteFamily` | 已导出 | 连接成功后返回 IPv4 或 IPv6 地址族。 |
| 105 | `net.Socket.prototype.remotePort` | 已导出 | 返回已连接对端的端口，不允许据此改连未授权目标。 |
| 106 | `net.Socket.prototype.resetAndDestroy` | 已导出 | 对真实 TCP 连接设置立即复位并关闭，尚未连接时报告 ERR_SOCKET_CLOSED。TLS 关闭行为还受系统提供程序影响。 |
| 107 | `net.Socket.prototype.unref` | 已导出 | 取消会话活动引用，连接仍保留到关闭或会话销毁。 |
| 108 | `net.Stream.prototype.bytesRead` | 已导出 | 统计实际交付给脚本的接收字节数，TLS 计的是应用数据。 |
| 109 | `net.Stream.prototype.bytesWritten` | 已导出 | 统计已写入及排队的应用字节数，不能推断对端已收到。 |
| 110 | `net.Stream.prototype.localAddress` | 已导出 | 连接或预留成功后返回实际本地地址，尚未连接时为 undefined。 |
| 111 | `net.Stream.prototype.localFamily` | 已导出 | 返回本地 IPv4 或 IPv6 地址族，未就绪时为 undefined。 |
| 112 | `net.Stream.prototype.localPort` | 已导出 | 连接或领取预留地址后返回实际本地端口。 |
| 113 | `net.Stream.prototype.ref` | 已导出 | 恢复该服务或连接在会话活动资源中的引用，不延长 Android 进程寿命。 |
| 114 | `net.Stream.prototype.remoteAddress` | 已导出 | 连接成功后返回实际对端地址，未连接时为 undefined。 |
| 115 | `net.Stream.prototype.remoteFamily` | 已导出 | 连接成功后返回 IPv4 或 IPv6 地址族。 |
| 116 | `net.Stream.prototype.remotePort` | 已导出 | 返回已连接对端的端口，不允许据此改连未授权目标。 |
| 117 | `net.Stream.prototype.resetAndDestroy` | 已导出 | 对真实 TCP 连接设置立即复位并关闭，尚未连接时报告 ERR_SOCKET_CLOSED。TLS 关闭行为还受系统提供程序影响。 |
| 118 | `net.Stream.prototype.unref` | 已导出 | 取消会话活动引用，连接仍保留到关闭或会话销毁。 |

### perf_hooks

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 119 | `perf_hooks.Performance.prototype.nodeTiming` | 已导出 | 提供会话启动、初始化、事件循环和估算空闲时间，无法读取完整的 Node 进程启动阶段。 |
| 120 | `perf_hooks.Performance.prototype.onresourcetimingbufferfull` | 已导出 | 提供资源计时缓冲区满时的回调属性。可见记录来自当前会话的资源计时。 |
| 121 | `perf_hooks.PerformanceEntry.prototype.duration` | 已导出 | 通过原型访问持续毫秒数。网络资源仅按脚本可测的起止时间计算。 |
| 122 | `perf_hooks.PerformanceEntry.prototype.entryType` | 已导出 | 从相应条目读取 mark、measure 或 resource 等条目类型。 |
| 123 | `perf_hooks.PerformanceEntry.prototype.name` | 已导出 | 通过原型读取标记、测量或资源的名称。 |
| 124 | `perf_hooks.PerformanceEntry.prototype.startTime` | 已导出 | 相对当前会话时间原点的毫秒时间，精度由系统引擎决定。 |
| 125 | `perf_hooks.PerformanceMark.prototype.detail` | 已导出 | 创建条目时复制附加数据，后续修改原对象不影响已记录的数据。复制类型受会话结构化克隆限制。 |
| 126 | `perf_hooks.PerformanceMark.prototype.duration` | 已导出 | 通过原型访问持续毫秒数。网络资源仅按脚本可测的起止时间计算。 |
| 127 | `perf_hooks.PerformanceMark.prototype.entryType` | 已导出 | 从相应条目读取 mark、measure 或 resource 等条目类型。 |
| 128 | `perf_hooks.PerformanceMark.prototype.name` | 已导出 | 通过原型读取标记、测量或资源的名称。 |
| 129 | `perf_hooks.PerformanceMark.prototype.startTime` | 已导出 | 相对当前会话时间原点的毫秒时间，精度由系统引擎决定。 |
| 130 | `perf_hooks.PerformanceMeasure.prototype.detail` | 已导出 | 创建条目时复制附加数据，后续修改原对象不影响已记录的数据。复制类型受会话结构化克隆限制。 |
| 131 | `perf_hooks.PerformanceMeasure.prototype.duration` | 已导出 | 通过原型访问持续毫秒数。网络资源仅按脚本可测的起止时间计算。 |
| 132 | `perf_hooks.PerformanceMeasure.prototype.entryType` | 已导出 | 从相应条目读取 mark、measure 或 resource 等条目类型。 |
| 133 | `perf_hooks.PerformanceMeasure.prototype.name` | 已导出 | 通过原型读取标记、测量或资源的名称。 |
| 134 | `perf_hooks.PerformanceMeasure.prototype.startTime` | 已导出 | 相对当前会话时间原点的毫秒时间，精度由系统引擎决定。 |
| 135 | `perf_hooks.PerformanceResourceTiming.prototype.duration` | 已导出 | 通过原型访问持续毫秒数。网络资源仅按脚本可测的起止时间计算。 |
| 136 | `perf_hooks.PerformanceResourceTiming.prototype.name` | 已导出 | 通过原型读取标记、测量或资源的名称。 |
| 137 | `perf_hooks.PerformanceResourceTiming.prototype.startTime` | 已导出 | 相对当前会话时间原点的毫秒时间，精度由系统引擎决定。 |
| 138 | `perf_hooks.PerformanceResourceTiming.prototype.entryType` | 已导出 | 从相应条目读取 mark、measure 或 resource 等条目类型。 |
| 139 | `perf_hooks.performance.nodeTiming` | 已导出 | 提供会话启动、初始化、事件循环和估算空闲时间，无法读取完整的 Node 进程启动阶段。 |
| 140 | `perf_hooks.performance.onresourcetimingbufferfull` | 已导出 | 提供资源计时缓冲区满时的回调属性。可见记录来自当前会话的资源计时。 |

### tls

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 141 | `tls.Server.prototype.addContext` | 已导出 | 保存按主机名或通配后缀选择的证书，允许在系统握手前选择身份。握手后继续核对协议与套件限制。 |
| 142 | `tls.Server.prototype.getTicketKeys` | 已导出 | 每次返回 48 字节 Buffer 副本，在当前脚本会话内标识服务端 TLS 上下文。Android 保管实际票据密钥，标识不能导出密钥或跨进程使用。 |
| 143 | `tls.Server.prototype.setSecureContext` | 已导出 | 更新后续 TLS 握手的身份、版本和套件策略，空配置恢复宿主身份。已有连接不变。 |
| 144 | `tls.Server.prototype.setTicketKeys` | 已导出 | 在同一授权监听端点和相同认证配置下，为后续握手切换或恢复上下文。需脚本证书和密钥或宿主工厂，仅有固定宿主上下文时报告 ERR_TLS_TICKET_KEYS_UNSUPPORTED。 |
| 145 | `tls.Server.prototype.ref` | 已导出 | 恢复该服务或连接在会话活动资源中的引用，不延长 Android 进程寿命。 |
| 146 | `tls.Server.prototype.unref` | 已导出 | 取消会话活动引用，连接仍保留到关闭或会话销毁。 |
| 147 | `tls.TLSSocket.prototype.disableRenegotiation` | 已导出 | 在握手通知中检测再次握手并关闭连接。实际是否支持重新协商由 TLS 提供程序决定。 |
| 148 | `tls.TLSSocket.prototype.enableTrace` | 已导出 | 对当前套接字启用记录跟踪。系统经过底层连接的记录会向 onConsole 交付方向、协议版本、类型与长度。不输出正文、私钥及完整的 OpenSSL 诊断文本。 |
| 149 | `tls.TLSSocket.prototype.exportKeyingMaterial` | 已导出 | API 31 起通过系统接口按标签、长度和可选上下文导出应用协议数据。标签使用 ASCII，具体格式和支持范围由系统提供程序决定。已用 TLS 1.2 和 1.3 对照。 |
| 150 | `tls.TLSSocket.prototype.getEphemeralKeyInfo` | 已导出 | 在客户端按系统连接公开的 ServerHello 或 ServerKeyExchange 读取协商组，已核对 TLS 1.2 和 1.3。服务端返回 null，未知组不推测参数。 |
| 151 | `tls.TLSSocket.prototype.getFinished` | 已导出 | 未握手返回 undefined，销毁后返回 null。握手成功后 Node.js 返回本端 Finished 的 Buffer 副本，Android 系统不公开这些字节，调用抛出 ENOTSUP。 |
| 152 | `tls.TLSSocket.prototype.getPeerFinished` | 已导出 | 未握手返回 undefined，销毁后返回 null。握手成功后 Node.js 返回对端 Finished 的 Buffer 副本，Android 系统不公开这些字节，调用抛出 ENOTSUP。 |
| 153 | `tls.TLSSocket.prototype.getSession` | 已导出 | 返回当前脚本会话持有的系统 TLS 上下文引用副本。握手前为 undefined，关闭后为 null。TLS 1.3 完整握手后须等系统接收票据。服务端引用只标识本连接。不能跨会话、跨进程或交给桌面 Node 解码。 |
| 154 | `tls.TLSSocket.prototype.getSharedSigalgs` | 已导出 | 当 ExtendedSSLSession 公开双方签名算法时取交集，不能查询时返回空列表。名称和顺序受提供程序影响。 |
| 155 | `tls.TLSSocket.prototype.getTLSTicket` | 已导出 | 返回已验证连接实际收到的 TLS 1.2 NewSessionTicket 内容副本。没有票据时为 undefined。系统未公开 TLS 1.3 加密握手后的票据。 |
| 156 | `tls.TLSSocket.prototype.isSessionReused` | 已导出 | 在系统握手成功后判定。TLS 1.2 根据服务端是否执行简化握手，TLS 1.3 根据 ServerHello 是否选择 PSK。客户端和服务端均已核对，未把请求恢复当作实际恢复。 |
| 157 | `tls.TLSSocket.prototype.renegotiate` | 已导出 | TLS 1.3 与原生一致，返回 false 并回调 ERR_SSL_WRONG_SSL_VERSION。TLS 1.2 提交系统握手请求，API 35 未产生二次握手，回调 ERR_TLS_RENEGOTIATION_UNSUPPORTED。 |
| 158 | `tls.TLSSocket.prototype.setKeyCert` | 已导出 | 在服务端 ALPNCallback 中为当前握手选择证书和密钥，已验证真实对端证书。客户端身份应在连接选项中提供，不能替换已完成握手的身份。 |
| 159 | `tls.TLSSocket.prototype.setMaxSendFragment` | 已导出 | 按 512 至 16384 字节限制应用层写入分块。系统仍可重新分割或合并 TLS 记录。 |
| 160 | `tls.TLSSocket.prototype.setServername` | 已导出 | 仅在客户端开始连接前设置，实际 SNI 仍需通过目标端点的名称授权与主机名校验。 |
| 161 | `tls.TLSSocket.prototype.setSession` | 已导出 | 握手前可传 Buffer、字节视图或 latin1 字符串，tls.connect 和 TLSSocket 的 session 选项也接受凭据。直接传 null 报 ERR_INVALID_ARG_TYPE。只复用同一脚本会话、目标、服务名和认证策略下的系统状态，最终以握手结果为准。 |
| 162 | `tls.TLSSocket.prototype.bytesRead` | 已导出 | 统计实际交付给脚本的接收字节数，TLS 计的是应用数据。 |
| 163 | `tls.TLSSocket.prototype.bytesWritten` | 已导出 | 统计已写入及排队的应用字节数，不能推断对端已收到。 |
| 164 | `tls.TLSSocket.prototype.localAddress` | 已导出 | 连接或预留成功后返回实际本地地址，尚未连接时为 undefined。 |
| 165 | `tls.TLSSocket.prototype.localFamily` | 已导出 | 返回本地 IPv4 或 IPv6 地址族，未就绪时为 undefined。 |
| 166 | `tls.TLSSocket.prototype.localPort` | 已导出 | 连接或领取预留地址后返回实际本地端口。 |
| 167 | `tls.TLSSocket.prototype.ref` | 已导出 | 恢复该服务或连接在会话活动资源中的引用，不延长 Android 进程寿命。 |
| 168 | `tls.TLSSocket.prototype.remoteAddress` | 已导出 | 连接成功后返回实际对端地址，未连接时为 undefined。 |
| 169 | `tls.TLSSocket.prototype.remoteFamily` | 已导出 | 连接成功后返回 IPv4 或 IPv6 地址族。 |
| 170 | `tls.TLSSocket.prototype.remotePort` | 已导出 | 返回已连接对端的端口，不允许据此改连未授权目标。 |
| 171 | `tls.TLSSocket.prototype.resetAndDestroy` | 已导出 | 对真实 TCP 连接设置立即复位并关闭，尚未连接时报告 ERR_SOCKET_CLOSED。TLS 关闭行为还受系统提供程序影响。 |
| 172 | `tls.TLSSocket.prototype.unref` | 已导出 | 取消会话活动引用，连接仍保留到关闭或会话销毁。 |

### zlib

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 173 | `zlib.BrotliCompress.prototype.params` | 已导出 | 按原生继承接口核对级别和策略范围，触发结束式刷新。不能在原流内任意切换 Brotli 压缩参数。 |
| 174 | `zlib.BrotliCompress.prototype.flush` | 已导出 | 支持中途产出可解码块并继续写入。显式中途刷新使用字面数据块，压缩率及字节布局不同。 |
| 175 | `zlib.BrotliDecompress.prototype.params` | 已导出 | 复用参数范围校验并提交刷新。解码参数受所用 WebAssembly 库限制。 |
| 176 | `zlib.BrotliDecompress.prototype.flush` | 已导出 | 可在完整流结束前交付已解码内容，结束时再核对流完整性，需系统 WebAssembly。 |
| 177 | `zlib.ZstdCompress.prototype.flush` | 已导出 | 中途刷新产生独立标准帧，后续帧可连续解码。无法控制为同一帧内的底层刷新。 |
| 178 | `zlib.ZstdDecompress.prototype.flush` | 已导出 | 分段解码并交付可用内容，已验证多帧恢复。指定 maxOutputLength 时按调用方的设置检查输出。 |

## 补充扫描

### 普通函数属性

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 179 | `fs.realpath.native` | 已导出 | 回调形式可返回字符串或 Buffer。遵循虚拟根与路径授权，默认模式不跟随符号链接。 |
| 180 | `http.validateHeaderName.withoutStackTrace` | 已导出 | 校验请求头名，错误保留类型、错误码和信息，stack 只有首行。 |
| 181 | `http.validateHeaderValue.withoutStackTrace` | 已导出 | 拒绝未定义值或非法字符，区分错误码且不输出调用帧。 |
| 182 | `os.homedir.withoutStackTrace` | 已导出 | 返回会话虚拟根目录，不能披露应用私有路径。 |
| 183 | `os.hostname.withoutStackTrace` | 已导出 | 返回会话主机名 localhost，不读取设备标识。 |
| 184 | `os.uptime.withoutStackTrace` | 已导出 | 返回会话计时秒数，不代表 Android 设备开机时间。 |
| 185 | `process.memoryUsage.rss` | 已导出 | 需要 resources。读取 Android 应用当前常驻集字节数。API 35 优先使用 Debug.getRss，旧版读取当前应用自己的驻留页数。与峰值和 V8 堆用量分开。 |
| 186 | `util.inspect.custom` | 已导出 | 使用 Node 的全局自定义显示符号，支持嵌套对象与回调中的深度、样式和格式化函数。 |
| 187 | `util.inspect.defaultOptions` | 已导出 | 支持密封配置对象、部分赋值和非法类型校验。不同会话独立，代理和引擎内部对象的显示仍有差异。 |

### 子命名空间

| 序号 | 访问路径 | 当前状态 | 行为、条件或缺少原因 |
| ---: | --- | --- | --- |
| 188 | `crypto.constants.OPENSSL_VERSION_NUMBER` | 已导出 | 与 constants.OPENSSL_VERSION_NUMBER 使用同一平台兼容宏。两个入口及 constants 绑定均为只读数值，不代表设备安全补丁版本。 |
| 189 | `crypto.subtle.decapsulateBits` | 已导出 | 三种 ML-KEM 规格均可解封标准密文并返回 ArrayBuffer，错误长度报告 OperationError。 |
| 190 | `crypto.subtle.decapsulateKey` | 已导出 | 解封为指定用途的对称密钥，保留可导出标志。验证 AES-GCM 与用于解包的 AES-KW。 |
| 191 | `crypto.subtle.deriveKey` | 已导出 | 支持 ECDH、X25519、HKDF、PBKDF2 派生至已实现的 AES 或 HMAC 密钥。按用途校验，长度需字节对齐。 |
| 192 | `crypto.subtle.encapsulateBits` | 已导出 | 支持三种 ML-KEM 规格，返回 sharedKey 和 ciphertext 两个 ArrayBuffer。 |
| 193 | `crypto.subtle.encapsulateKey` | 已导出 | 从实际共享数据生成目标密钥。验证 AES-GCM 目标请求 128 位时，原生和设备均按实际 256 位返回。 |
| 194 | `crypto.subtle.getPublicKey` | 已导出 | 从受支持的私钥构造可导出的公钥，不要求私钥可导出。仍需合法的公钥用途。 |
| 195 | `crypto.subtle.unwrapKey` | 已导出 | 支持 AES-KW、AES-GCM 及已导入的 RSA-OAEP 密钥，按目标格式及用途导入。已双向验证 AES-KW 包装的 JWK。 |
| 196 | `crypto.subtle.wrapKey` | 已导出 | 只包装可导出的密钥并核对 wrapKey 权限。已验证 raw、JWK 和 AES-KW 对齐填充，不支持全部 WebCrypto 算法。 |
| 197 | `http.globalAgent.agentKeepAliveTimeoutBuffer` | 已导出 | 默认提前 1000 毫秒到期，按 Keep-Alive 的 timeout 提示决定能否保留，并缩短手动套接字的超时。默认池由 OkHttp 控制。 |
| 198 | `http.globalAgent.requests` | 已导出 | 按目标保存当前排队请求，重复读取返回同一对象，开始调度或销毁后移除。 |
| 199 | `http.globalAgent.totalSocketCount` | 已导出 | 统计活动请求和已登记显式连接，去除重复计数。宿主连接池的所有物理连接不可见。 |
| 200 | `https.globalAgent.agentKeepAliveTimeoutBuffer` | 已导出 | 默认提前 1000 毫秒到期，按 Keep-Alive 的 timeout 提示决定能否保留，并缩短手动套接字的超时。默认池由 OkHttp 控制。 |
| 201 | `https.globalAgent.maxCachedSessions` | 已导出 | 默认 100，正数限制独立的系统客户端会话缓存。设为 0 时每次新建上下文。各 Agent 独立，显式传入的连接仍归宿主管理。 |
| 202 | `https.globalAgent.requests` | 已导出 | 按目标保存当前排队请求，重复读取返回同一对象，开始调度或销毁后移除。 |
| 203 | `https.globalAgent.totalSocketCount` | 已导出 | 统计活动请求和已登记显式连接，去除重复计数。宿主连接池的所有物理连接不可见。 |
| 204 | `os.constants.UV_UDP_REUSEADDR` | 已导出 | 提供原生标志值 4。该常量不增加 UDP 监听权限。 |
| 205 | `os.constants.dlopen` | 已导出 | 按 Android ABI 分组公开动态链接标志，不开放扩展加载。 |
| 206 | `os.constants.dlopen.RTLD_GLOBAL` | 已导出 | 按 ABI 返回全局符号可见性标志，与顶层同名 Android 常量一致。 |
| 207 | `os.constants.dlopen.RTLD_LAZY` | 已导出 | 返回延迟绑定标志。Android 保留该值但不承诺延迟解析。 |
| 208 | `os.constants.dlopen.RTLD_LOCAL` | 已导出 | 公开 Android 的局部符号标志 0。 |
| 209 | `os.constants.dlopen.RTLD_NOW` | 已导出 | 按 ABI 返回立即解析的标志值，设备验证覆盖 64 位。 |
| 210 | `os.constants.signals.SIGINFO` | 缺少 | Android 系统未定义 SIGINFO。信号表只读，编号 29 对应 SIGIO 与 SIGPOLL。将 SIGINFO 用作退出码转换参数时报告 ERR_INVALID_ARG_VALUE，设置报告信号时报告 ERR_UNKNOWN_SIGNAL。 |
| 211 | `process.features.cached_builtins` | 已导出 | 返回 false。运行库没有 Node 启动快照中的内置模块代码缓存。 |
| 212 | `process.features.ipv6` | 已导出 | 表示运行库具备 IPv6 地址和回环能力。实际端点仍受授权与设备网络限制。 |
| 213 | `process.features.openssl_is_boringssl` | 已导出 | 已识别为系统 Conscrypt 且有对应 AOSP 宏时为 true，不以构建机 Node 的链接库代替设备提供程序。 |
| 214 | `process.features.quic` | 已导出 | 返回 false，未提供 QUIC 传输。 |
| 215 | `process.features.tls` | 已导出 | 返回 true，使用宿主授权的系统 TLS 套接字。 |
| 216 | `process.features.tls_alpn` | 已导出 | 根据 Android API 29 的协商接口报告能力。两端已核对选中的应用协议，实际协议名限 ASCII。 |
| 217 | `process.features.tls_ocsp` | 已导出 | 返回 false，未向脚本公开 Node 的 OCSP 请求与响应事件。 |
| 218 | `process.features.tls_sni` | 已导出 | 返回 true。仅对端点本身和宿主列出的附加 SNI 名称生效。 |
| 219 | `process.release.headersUrl` | 缺少 | 默认 Android 身份没有 Node 原生扩展头文件。启用 useNodeReleaseMetadata 时给出目标 Node.js 版本的官方头文件地址，不提供在 Android 加载原生扩展的能力。 |
| 220 | `process.release.lts` | 缺少 | Android 运行库没有 Node 的 LTS 代号。启用 useNodeReleaseMetadata 后，目标版本属于 LTS 时读取其真实代号。本次为 Krypton。 |
| 221 | `process.release.sourceUrl` | 缺少 | 默认 Android 身份没有对应的 Node 源码发行包。启用 useNodeReleaseMetadata 后指向构建运行库时目标 Node.js 版本的官方源码地址。 |
| 222 | `process.report.reportOnFatalError` | 已导出 | 默认关闭，开启后在求值和配置变化时同步报告快照。系统异常终止回调可向授权目录或指定标准流写出 FatalError。不能在已终止的 isolate 内重取栈，纯内存卷无法保留崩溃后的文件。 |
| 223 | `process.report.reportOnSignal` | 已导出 | 按开关注册或移除会话信号监听，核对 Signal 报告的事件、文件名和隐私过滤。目录写入仍需授权。 |
| 224 | `process.report.signal` | 已导出 | 默认 SIGUSR2，支持已知信号与监听器迁移。只处理当前会话可投递的信号。 |
| 225 | `zlib.codes.-4` | 已导出 | 将错误号 -4 映射为 Z_MEM_ERROR，正向与反向映射一致。 |
| 226 | `zlib.codes.-6` | 已导出 | 将错误号 -6 映射为 Z_VERSION_ERROR，正向与反向映射一致。 |

## 属性描述符

上轮默认模式有 99 条类型或描述符差异。下表按模块保留当时的路径，98 条已对齐。主扫描在脚本文件中启动 Node，process.mainModule 是入口模块对象。设备扫描由内联脚本启动，入口尚未建立时是 undefined。使用 runModule 启动 CommonJS 入口后，该属性指向实际入口对象，详见[加载测试](../runtime/src/androidTest/java/com/eitanliu/javascript/NodeTest.kt)。

| 模块 | 上轮数量 | 原差异路径，省略模块前缀 |
| --- | ---: | --- |
| buffer | 1 | `INSPECT_MAX_BYTES` |
| crypto | 12 | `Cipheriv.captureRejections`、`Decipheriv.captureRejections`、`Hash.captureRejections`、`Hmac.captureRejections`、`Sign.captureRejections`、`Verify.captureRejections`、`getRandomValues`、`prng`、`pseudoRandomBytes`、`rng`、`subtle`、`webcrypto` |
| dgram | 1 | `Socket.captureRejections` |
| events | 3 | `EventEmitter.captureRejections`、`EventEmitterAsyncResource.captureRejections`、`captureRejections` |
| fs | 14 | `F_OK`、`FileReadStream`、`FileReadStream.captureRejections`、`FileWriteStream`、`FileWriteStream.captureRejections`、`R_OK`、`ReadStream`、`ReadStream.captureRejections`、`Utf8Stream`、`W_OK`、`WriteStream`、`WriteStream.captureRejections`、`X_OK`、`promises` |
| http | 21 | `Agent.captureRejections`、`ClientRequest.captureRejections`、`CloseEvent`、`CloseEvent.AT_TARGET`、`CloseEvent.BUBBLING_PHASE`、`CloseEvent.CAPTURING_PHASE`、`CloseEvent.NONE`、`IncomingMessage.captureRejections`、`MessageEvent`、`MessageEvent.AT_TARGET`、`MessageEvent.BUBBLING_PHASE`、`MessageEvent.CAPTURING_PHASE`、`MessageEvent.NONE`、`OutgoingMessage.captureRejections`、`Server.captureRejections`、`ServerResponse.captureRejections`、`ServerResponse.prototype.statusCode`、`ServerResponse.prototype.statusMessage`、`WebSocket`、`globalAgent`、`maxHeaderSize` |
| https | 2 | `Agent.captureRejections`、`Server.captureRejections` |
| net | 6 | `BlockList`、`BlockList.PRIVATE_RANGES`、`Server.captureRejections`、`Socket.captureRejections`、`SocketAddress`、`Stream.captureRejections` |
| perf_hooks | 1 | `PerformanceObserver.supportedEntryTypes` |
| process | 6 | `allowedNodeEnvironmentFlags`、`mainModule`、`moduleLoadList`、`stderr`、`stdin`、`stdout` |
| stream | 6 | `Duplex.captureRejections`、`PassThrough.captureRejections`、`Readable.captureRejections`、`Stream.captureRejections`、`Transform.captureRejections`、`Writable.captureRejections` |
| string_decoder | 3 | `StringDecoder.prototype.lastChar`、`StringDecoder.prototype.lastNeed`、`StringDecoder.prototype.lastTotal` |
| timers | 1 | `promises` |
| tls | 2 | `Server.captureRejections`、`TLSSocket.captureRejections` |
| util | 9 | `TextDecoder.prototype.encoding`、`TextDecoder.prototype.fatal`、`TextDecoder.prototype.ignoreBOM`、`TextEncoder.prototype.encoding`、`aborted`、`debounce`、`throttle`、`transferableAbortController`、`transferableAbortSignal` |
| zlib | 11 | `BrotliCompress.captureRejections`、`BrotliDecompress.captureRejections`、`Deflate.captureRejections`、`DeflateRaw.captureRejections`、`Gunzip.captureRejections`、`Gzip.captureRejections`、`Inflate.captureRejections`、`InflateRaw.captureRejections`、`Unzip.captureRejections`、`ZstdCompress.captureRejections`、`ZstdDecompress.captureRejections` |

属性复核包括可写的流构造器和 globalAgent、只读的权限常量、按需创建的进程标准流、错误捕获选项和编码器状态。补充扫描的 6 条描述符差异也已对齐，涉及 crypto.constants.defaultCipherList、crypto.webcrypto.subtle、process.features.require_module、process.features.typescript，以及 zlib.codes 中的 Z_MEM_ERROR 与 Z_VERSION_ERROR。

[常量表测试](../js/test/contracts/parity-bindings.js)另查属性的可写性、可配置性和对象身份。顶层常量表与信号表冻结，模块的 constants 属性只读。文件、系统、密码和压缩模块与相应的常量绑定共享同一对象。trace 和 internal 只提供事件阶段、无扩展名文件格式的数字定义。

以 NDK 30 的四种 ABI 对照 signal.h，SIGPOLL 是 SIGIO 的别名，SIGUNUSED 与 SIGSYS 编号相同，SIGIOT 与 SIGABRT 编号相同。[信号测试](../js/test/contracts/parity-signals.js)核对名称校验、别名监听、退出码及不支持的信号。平台特有的别名单独记录，未增加桌面清单的总数。

## 数字常量

[设备快照](NODE_API_AUDIT.md)逐项给出 70 个数值在原生与 Android 的取值。平台常量保留 Android 实际语义。

| 项目 | 数量 | 仍有差异的原因 |
| --- | ---: | --- |
| buffer.kMaxLength | 1 | 原生为 9007199254740991，当前 Buffer 实现上限为 2147483647。可分配大小还受会话堆约束。 |
| constants.OPENSSL_VERSION_NUMBER | 1 | 原生使用构建时的版本宏，系统 Conscrypt 使用对应平台的 BoringSSL 兼容值。单独更新的系统组件或厂商分支可能与 AOSP 基线不同。 |
| constants 的 E 开头错误号 | 46 | Darwin 与 Android/Linux 的系统错误编号分配不同，脚本应按错误名称处理。 |
| constants 的 O_ 打开标志 | 10 | 路径与句柄操作传给 Android 系统，组合标志使用目标平台的位值。设备的 `O_DIRECTORY` 为 16384，已核对普通文件和命名管道均返回 `ENOTDIR`。 |
| constants.RTLD_GLOBAL 和 RTLD_LOCAL | 2 | 加载标志取决于目标 ABI。只公开常量，不提供装载任意原生代码的权限。 |
| constants 的 SIG 开头信号 | 10 | Android/Linux 的信号编号与 macOS 不同，会话信号和退出码按 Android 表解释。 |

## 系统接口依据

- [Node 的平台常量定义](https://github.com/nodejs/node/blob/v24.24.0/src/node_constants.cc)按编译时宏导出版本和信号。[Conscrypt 提供程序](https://android.googlesource.com/platform/external/conscrypt/+/refs/heads/main/common/src/main/java/org/conscrypt/OpenSSLProvider.java)使用 BoringSSL。按发行版核对 [Android 8](https://android.googlesource.com/platform/external/boringssl/+/android-8.0.0_r1/src/include/openssl/base.h) 至 8.1 的 0x100020af、[Android 9](https://android.googlesource.com/platform/external/boringssl/+/android-9.0.0_r1/src/include/openssl/base.h) 至 11 的 0x1010007f，以及 [Android 12](https://android.googlesource.com/platform/external/boringssl/+/android-12.0.0_r1/src/include/openssl/base.h) 至 [Android 17](https://android.googlesource.com/platform/external/boringssl/+/android-17.0.0_r1/src/include/openssl/base.h) 的 0x1010107f。API 35 的[头文件](https://android.googlesource.com/platform/external/boringssl/+/android-15.0.0_r1/src/include/openssl/base.h)与设备导出一致。

- [Android 系统 TLS 套接字](https://developer.android.com/reference/android/net/ssl/SSLSockets)提供已握手连接的应用数据导出接口。该接口不返回会话票据或握手报文。
- [Node.js TLS 接口](https://nodejs.org/docs/latest-v24.x/api/tls.html)的 Finished 数据通过原生双端比对验证。[系统客户端缓存](https://android.googlesource.com/platform/external/conscrypt/+/android-15.0.0_r1/common/src/main/java/org/conscrypt/ClientSessionContext.java)按目标选择会话，[缓存容量调整](https://android.googlesource.com/platform/external/conscrypt/+/android-15.0.0_r1/common/src/main/java/org/conscrypt/AbstractSessionContext.java)会先淘汰旧记录。轮换、恢复及作用域见[客户端](../runtime/src/androidTest/java/com/eitanliu/javascript/TlsSessionTest.kt)和[服务端](../runtime/src/androidTest/java/com/eitanliu/javascript/TlsServerSessionTest.kt)测试。
- [TLS 1.2 会话票据](https://www.rfc-editor.org/rfc/rfc5077.html)、[TLS 1.2 命名曲线](https://www.rfc-editor.org/rfc/rfc8422.html)和 [TLS 1.3 ServerHello](https://www.rfc-editor.org/rfc/rfc8446.html)定义了连接双方可见的握手字段。运行库只读取本连接的公开元数据和收到的票据，握手和证书验证由 Android 完成。
- [AndroidX 异常终止回调](https://developer.android.com/reference/androidx/javascriptengine/JavaScriptIsolate)区分显式关闭与服务异常。致命错误报告使用最后一次同步的会话数据和实际终止原因。
- [Android TLS 会话上下文](https://developer.android.com/reference/javax/net/ssl/SSLSessionContext)的缓存大小为 0 时没有数量上限。[Node.js HTTPS Agent](https://nodejs.org/api/https.html)的 0 表示禁用缓存，运行库为每次请求创建独立上下文。
- [Android 应用内存接口](https://developer.android.com/reference/android/os/Debug)与 [Node.js 的常驻集查询](https://nodejs.org/docs/latest-v24.x/api/process.html)用于核对进程归属和返回单位。
