# Node.js 公开 API 差异清单

基线为 Node.js v24.24.0（darwin），对照端为 Android API 35、系统 WebView 159.0.8154.107 提供的 JavaScriptEngine。

29 个模块共 991 个顶层名称，默认模式未导出 71 个，内存卷模式未导出 25 个。两种模式独立统计，不将结果合并为覆盖率。

初始默认模式的 144 项和内存卷的 86 项见[逐项复核](NODE_API_144.md)，其中列出了新增导出的限制和仍然缺少的原因。

统计字符串属性名，排除下划线开头的内部名称、函数自身元数据和 Symbol。顶层按自有属性比较，成员包含构造器、原型链、部分子命名空间和解码器实例。成员按完整路径计数，同一个继承方法可出现多次。部分实例字段在构造后才存在，不能据此断言调用一定失败。

箭头左侧是 Node.js，右侧是对照端。getter 与字段的差异不一定影响调用。数值只比较两端公开的顶层数字常量，操作系统常量可能因平台而异。行为验证另见测试记录。

| 模块 | 顶层数 | 缺少 | 缺少的成员 | 描述符差异 | 数值差异 |
| --- | ---: | ---: | ---: | ---: | ---: |
| assert | 22 | 0 | 1 | 0 | 0 |
| buffer | 14 | 0 | 0 | 1 | 1 |
| console | 25 | 0 | 0 | 0 | 0 |
| constants | 235 | 2 | 0 | 0 | 67 |
| crypto | 77 | 1 | 22 | 12 | 0 |
| dgram | 2 | 0 | 12 | 1 | 0 |
| diagnostics_channel | 6 | 0 | 0 | 0 | 0 |
| dns | 50 | 0 | 1 | 0 | 0 |
| events | 17 | 0 | 0 | 3 | 0 |
| fs | 107 | 44 | 29 | 14 | 0 |
| http | 22 | 0 | 18 | 21 | 0 |
| https | 6 | 0 | 11 | 2 | 0 |
| net | 16 | 0 | 24 | 6 | 0 |
| os | 23 | 1 | 0 | 0 | 0 |
| path | 16 | 0 | 0 | 0 | 0 |
| perf_hooks | 15 | 0 | 22 | 1 | 0 |
| process | 67 | 22 | 0 | 6 | 0 |
| querystring | 7 | 0 | 0 | 0 | 0 |
| stream | 20 | 0 | 0 | 6 | 0 |
| stream/consumers | 6 | 0 | 0 | 0 | 0 |
| stream/promises | 2 | 0 | 0 | 0 | 0 |
| string_decoder | 1 | 0 | 0 | 3 | 0 |
| timers | 7 | 0 | 0 | 1 | 0 |
| timers/promises | 4 | 0 | 0 | 0 | 0 |
| tls | 19 | 0 | 32 | 2 | 0 |
| trace_events | 2 | 0 | 0 | 0 | 0 |
| url | 14 | 0 | 0 | 0 | 0 |
| util | 35 | 1 | 0 | 9 | 0 |
| zlib | 154 | 0 | 6 | 11 | 0 |
| fs (memory) | 107 | 0 | 178 | 6 | 0 |
| process (memory) | 67 | 20 | 0 | 6 | 0 |

## assert

- 缺少的成员（AssertionError） `prepareStackTrace`

## buffer

- 描述符差异 `INSPECT_MAX_BYTES (getter → number:50)`
- 数值差异 `kMaxLength (9007199254740991 → 2147483647)`

## console

本次扫描范围内未见名称或描述符差异。

## constants

- 缺少的顶层名称 `OPENSSL_VERSION_NUMBER`、`SIGINFO`
- 数值差异 `EADDRINUSE (48 → 98)`、`EADDRNOTAVAIL (49 → 99)`、`EAFNOSUPPORT (47 → 97)`、`EAGAIN (35 → 11)`、`EALREADY (37 → 114)`、`EBADMSG (94 → 74)`、`ECANCELED (89 → 125)`、`ECONNABORTED (53 → 103)`、`ECONNREFUSED (61 → 111)`、`ECONNRESET (54 → 104)`、`EDEADLK (11 → 35)`、`EDESTADDRREQ (39 → 89)`、`EDQUOT (69 → 122)`、`EHOSTUNREACH (65 → 113)`、`EIDRM (90 → 43)`、`EILSEQ (92 → 84)`、`EINPROGRESS (36 → 115)`、`EISCONN (56 → 106)`、`ELOOP (62 → 40)`、`EMSGSIZE (40 → 90)`、`EMULTIHOP (95 → 72)`、`ENAMETOOLONG (63 → 36)`、`ENETDOWN (50 → 100)`、`ENETRESET (52 → 102)`、`ENETUNREACH (51 → 101)`、`ENOBUFS (55 → 105)`、`ENODATA (96 → 61)`、`ENOLCK (77 → 37)`、`ENOLINK (97 → 67)`、`ENOMSG (91 → 42)`、`ENOPROTOOPT (42 → 92)`、`ENOSR (98 → 63)`、`ENOSTR (99 → 60)`、`ENOSYS (78 → 38)`、`ENOTCONN (57 → 107)`、`ENOTEMPTY (66 → 39)`、`ENOTSOCK (38 → 88)`、`ENOTSUP (45 → 95)`、`EOPNOTSUPP (102 → 95)`、`EOVERFLOW (84 → 75)`、`EPROTO (100 → 71)`、`EPROTONOSUPPORT (43 → 93)`、`EPROTOTYPE (41 → 91)`、`ESTALE (70 → 116)`、`ETIME (101 → 62)`、`ETIMEDOUT (60 → 110)`、`O_APPEND (8 → 1024)`、`O_CREAT (512 → 64)`、`O_DSYNC (4194304 → 4096)`、`O_EXCL (2048 → 128)`、`O_NOCTTY (131072 → 256)`、`O_NOFOLLOW (256 → 32768)`、`O_NONBLOCK (4 → 2048)`、`O_SYNC (128 → 1052672)`、`O_TRUNC (1024 → 512)`、`RTLD_GLOBAL (8 → 256)`、`RTLD_LOCAL (4 → 0)`、`SIGBUS (10 → 7)`、`SIGCHLD (20 → 17)`、`SIGCONT (19 → 18)`、`SIGIO (23 → 29)`、`SIGSTOP (17 → 19)`、`SIGSYS (12 → 31)`、`SIGTSTP (18 → 20)`、`SIGURG (16 → 23)`、`SIGUSR1 (30 → 10)`、`SIGUSR2 (31 → 12)`

## crypto

- 缺少的顶层名称 `setEngine`
- 缺少的成员（Cipheriv.prototype） `final`、`getAuthTag`、`setAAD`、`setAutoPadding`、`update`
- 缺少的成员（Decipheriv.prototype） `final`、`setAAD`、`setAuthTag`、`setAutoPadding`、`update`
- 缺少的成员（KeyObject） `from`
- 缺少的成员（KeyObject.prototype） `toCryptoKey`、`type`
- 缺少的成员（X509Certificate.prototype） `checkIssued`、`checkPrivateKey`、`infoAccess`、`issuerCertificate`、`keyUsage`、`publicKey`、`signatureAlgorithm`、`signatureAlgorithmOid`、`verify`
- 描述符差异（Cipheriv、Decipheriv、Hash、Hmac、Sign、Verify） `captureRejections (getter → boolean)`
- 描述符差异 `getRandomValues (getter → function)`、`prng (getter → function)`、`pseudoRandomBytes (getter → function)`、`rng (getter → function)`、`subtle (getter → object)`、`webcrypto (getter → object)`

## dgram

- 缺少的成员（Socket.prototype） `addMembership`、`addSourceSpecificMembership`、`bindSync`、`connectSync`、`dropMembership`、`dropSourceSpecificMembership`、`ref`、`setMulticastInterface`、`setMulticastLoopback`、`setMulticastTTL`、`setTTL`、`unref`
- 描述符差异（Socket） `captureRejections (getter → boolean)`

## diagnostics_channel

本次扫描范围内未见名称或描述符差异。

## dns

- 缺少的成员（Resolver.prototype） `setLocalAddress`

## events

- 描述符差异（EventEmitter、EventEmitterAsyncResource、顶层） `captureRejections (getter → boolean)`

## fs

- 缺少的顶层名称 `accessSync`、`appendFileSync`、`chmodSync`、`chownSync`、`closeSync`、`copyFileSync`、`cpSync`、`existsSync`、`fchmodSync`、`fchownSync`、`fdatasyncSync`、`fstatSync`、`fsyncSync`、`ftruncateSync`、`futimesSync`、`globSync`、`lchmodSync`、`lchownSync`、`linkSync`、`lstatSync`、`lutimesSync`、`mkdirSync`、`mkdtempDisposableSync`、`mkdtempSync`、`openSync`、`opendirSync`、`readFileSync`、`readSync`、`readdirSync`、`readlinkSync`、`readvSync`、`realpathSync`、`renameSync`、`rmSync`、`rmdirSync`、`statSync`、`statfsSync`、`symlinkSync`、`truncateSync`、`unlinkSync`、`utimesSync`、`writeFileSync`、`writeSync`、`writevSync`
- 缺少的成员（Dir.prototype） `path`、`processReadResult`、`readSyncRecursive`
- 缺少的成员（Dirent.prototype、Stats.prototype） `isBlockDevice`、`isCharacterDevice`、`isFIFO`、`isSocket`
- 缺少的成员（FileReadStream.prototype、ReadStream.prototype） `autoClose`、`close`、`open`、`pending`
- 缺少的成员（FileWriteStream.prototype、WriteStream.prototype） `autoClose`、`close`、`destroySoon`、`open`、`pending`
- 描述符差异 `F_OK (getter → number)`、`FileReadStream (getter → function)`、`FileWriteStream (getter → function)`、`R_OK (getter → number)`、`ReadStream (getter → function)`、`Utf8Stream (getter → function)`、`W_OK (getter → number)`、`WriteStream (getter → function)`、`X_OK (getter → number)`、`promises (getter → object)`
- 描述符差异（FileReadStream、FileWriteStream、ReadStream、WriteStream） `captureRejections (getter → boolean)`

## http

- 缺少的成员（Agent.prototype） `createConnection`、`createSocket`、`keepSocketAlive`、`removeSocket`、`reuseSocket`
- 缺少的成员（ClientRequest.prototype） `onSocket`、`path`、`setNoDelay`、`setSocketKeepAlive`、`addTrailers`、`flushHeaders`
- 缺少的成员（MessageEvent.prototype） `initMessageEvent`
- 缺少的成员（OutgoingMessage.prototype、ServerResponse.prototype） `addTrailers`、`flushHeaders`
- 缺少的成员（Server.prototype） `ref`、`unref`
- 描述符差异（Agent、ClientRequest、IncomingMessage、OutgoingMessage、Server、ServerResponse） `captureRejections (getter → boolean)`
- 描述符差异 `CloseEvent (getter → function)`、`MessageEvent (getter → function)`、`WebSocket (getter → function)`、`globalAgent (getter → object)`、`maxHeaderSize (getter → number:16384)`
- 描述符差异（CloseEvent、MessageEvent） `AT_TARGET (number → getter)`、`BUBBLING_PHASE (number → getter)`、`CAPTURING_PHASE (number → getter)`、`NONE (number → getter)`
- 描述符差异（ServerResponse.prototype） `statusCode (number → getter)`、`statusMessage (undefined → getter)`

## https

- 缺少的成员（Agent.prototype） `createConnection`、`keepSocketAlive`、`createSocket`、`removeSocket`、`reuseSocket`
- 缺少的成员（Server.prototype） `addContext`、`getTicketKeys`、`setSecureContext`、`setTicketKeys`、`ref`、`unref`
- 描述符差异（Agent、Server） `captureRejections (getter → boolean)`

## net

- 缺少的成员（Server.prototype） `ref`、`unref`
- 缺少的成员（Socket.prototype、Stream.prototype） `bytesRead`、`bytesWritten`、`localAddress`、`localFamily`、`localPort`、`ref`、`remoteAddress`、`remoteFamily`、`remotePort`、`resetAndDestroy`、`unref`
- 描述符差异 `BlockList (getter → function)`、`SocketAddress (getter → function)`
- 描述符差异（BlockList） `PRIVATE_RANGES (object → getter)`
- 描述符差异（Server、Socket、Stream） `captureRejections (getter → boolean)`

## os

- 缺少的顶层名称 `setPriority`

## path

本次扫描范围内未见名称或描述符差异。

## perf_hooks

- 缺少的成员（Performance.prototype、performance） `nodeTiming`、`onresourcetimingbufferfull`
- 缺少的成员（PerformanceEntry.prototype） `duration`、`entryType`、`name`、`startTime`
- 缺少的成员（PerformanceMark.prototype、PerformanceMeasure.prototype） `detail`、`duration`、`entryType`、`name`、`startTime`
- 缺少的成员（PerformanceResourceTiming.prototype） `duration`、`name`、`startTime`、`entryType`
- 描述符差异（PerformanceObserver） `supportedEntryTypes (getter → object)`

## process

- 缺少的顶层名称 `abort`、`availableMemory`、`chdir`、`cpuUsage`、`debugPort`、`dlopen`、`execve`、`getegid`、`geteuid`、`getgid`、`getgroups`、`getuid`、`initgroups`、`kill`、`loadEnvFile`、`resourceUsage`、`setegid`、`seteuid`、`setgid`、`setgroups`、`setuid`、`threadCpuUsage`
- 描述符差异 `allowedNodeEnvironmentFlags (getter → object)`、`mainModule (object → getter)`、`moduleLoadList (object → getter)`、`stderr (getter → object)`、`stdin (getter → object)`、`stdout (getter → object)`

## querystring

本次扫描范围内未见名称或描述符差异。

## stream

- 描述符差异（Duplex、PassThrough、Readable、Stream、Transform、Writable） `captureRejections (getter → boolean)`

## stream/consumers

本次扫描范围内未见名称或描述符差异。

## stream/promises

本次扫描范围内未见名称或描述符差异。

## string_decoder

- 描述符差异（StringDecoder.prototype） `lastChar (getter → object)`、`lastNeed (getter → number)`、`lastTotal (getter → number)`

## timers

- 描述符差异 `promises (getter → object)`

## timers/promises

本次扫描范围内未见名称或描述符差异。

## tls

- 缺少的成员（Server.prototype） `addContext`、`getTicketKeys`、`setSecureContext`、`setTicketKeys`、`ref`、`unref`
- 缺少的成员（TLSSocket.prototype） `disableRenegotiation`、`enableTrace`、`exportKeyingMaterial`、`getEphemeralKeyInfo`、`getFinished`、`getPeerFinished`、`getSession`、`getSharedSigalgs`、`getTLSTicket`、`isSessionReused`、`renegotiate`、`setKeyCert`、`setMaxSendFragment`、`setServername`、`setSession`、`bytesRead`、`bytesWritten`、`localAddress`、`localFamily`、`localPort`、`ref`、`remoteAddress`、`remoteFamily`、`remotePort`、`resetAndDestroy`、`unref`
- 描述符差异（Server、TLSSocket） `captureRejections (getter → boolean)`

## trace_events

本次扫描范围内未见名称或描述符差异。

## url

本次扫描范围内未见名称或描述符差异。

## util

- 缺少的顶层名称 `setTraceSigInt`
- 描述符差异（TextDecoder.prototype） `encoding (getter → string)`、`fatal (getter → boolean)`、`ignoreBOM (getter → boolean)`
- 描述符差异（TextEncoder.prototype） `encoding (getter → string)`
- 描述符差异 `aborted (getter → function)`、`debounce (getter → function)`、`throttle (getter → function)`、`transferableAbortController (getter → function)`、`transferableAbortSignal (getter → function)`

## zlib

- 缺少的成员（BrotliCompress.prototype、BrotliDecompress.prototype） `params`、`flush`
- 缺少的成员（ZstdCompress.prototype、ZstdDecompress.prototype） `flush`
- 描述符差异（BrotliCompress、BrotliDecompress、Deflate、DeflateRaw、Gunzip、Gzip、Inflate、InflateRaw、Unzip、ZstdCompress、ZstdDecompress） `captureRejections (getter → boolean)`

## fs (memory)

- 缺少的成员（Dir.prototype） `processReadResult`、`readSyncRecursive`
- 缺少的成员（FileReadStream、ReadStream） `ReadableState`、`from`、`fromWeb`、`toWeb`、`wrap`、`Duplex`、`PassThrough`、`Readable`、`Stream`、`Transform`、`Writable`、`addAbortSignal`、`compose`、`destroy`、`duplexPair`、`finished`、`getDefaultHighWaterMark`、`isDestroyed`、`isDisturbed`、`isErrored`、`isReadable`、`isWritable`、`pipeline`、`promises`、`setDefaultHighWaterMark`、`EventEmitter`、`EventEmitterAsyncResource`、`addAbortListener`、`captureRejectionSymbol`、`captureRejections`、`defaultMaxListeners`、`errorMonitor`、`getEventListeners`、`getMaxListeners`、`init`、`kMaxEventTargetListeners`、`kMaxEventTargetListenersWarned`、`listenerCount`、`on`、`once`、`setMaxListeners`、`usingDomains`
- 缺少的成员（FileReadStream.prototype、FileWriteStream.prototype、ReadStream.prototype、WriteStream.prototype） `autoClose`、`pending`
- 缺少的成员（FileWriteStream、WriteStream） `WritableState`、`fromWeb`、`toWeb`、`Duplex`、`PassThrough`、`Readable`、`Stream`、`Transform`、`Writable`、`addAbortSignal`、`compose`、`destroy`、`duplexPair`、`finished`、`getDefaultHighWaterMark`、`isDestroyed`、`isDisturbed`、`isErrored`、`isReadable`、`isWritable`、`pipeline`、`promises`、`setDefaultHighWaterMark`、`EventEmitter`、`EventEmitterAsyncResource`、`addAbortListener`、`captureRejectionSymbol`、`captureRejections`、`defaultMaxListeners`、`errorMonitor`、`getEventListeners`、`getMaxListeners`、`init`、`kMaxEventTargetListeners`、`kMaxEventTargetListenersWarned`、`listenerCount`、`on`、`once`、`setMaxListeners`、`usingDomains`
- 缺少的成员（Stats.prototype） `atime`、`birthtime`、`ctime`、`mtime`
- 描述符差异 `F_OK (getter → number)`、`R_OK (getter → number)`、`Utf8Stream (getter → function)`、`W_OK (getter → number)`、`X_OK (getter → number)`、`promises (getter → object)`

## process (memory)

- 缺少的顶层名称 `abort`、`availableMemory`、`cpuUsage`、`debugPort`、`dlopen`、`execve`、`getegid`、`geteuid`、`getgid`、`getgroups`、`getuid`、`initgroups`、`kill`、`resourceUsage`、`setegid`、`seteuid`、`setgid`、`setgroups`、`setuid`、`threadCpuUsage`
- 描述符差异 `allowedNodeEnvironmentFlags (getter → object)`、`mainModule (object → getter)`、`moduleLoadList (object → getter)`、`stderr (getter → object)`、`stdin (getter → object)`、`stdout (getter → object)`
