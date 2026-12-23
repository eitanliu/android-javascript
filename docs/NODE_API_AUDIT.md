# Node.js 公开 API 差异清单

基线为 Node.js v24.24.0（darwin），对照端为 Android API 35、系统 WebView 159.0.8154.107 提供的 JavaScriptEngine。

29 个模块共 991 个顶层名称，默认模式未导出 144 个，内存卷模式未导出 86 个。两种模式独立统计，不将结果合并为覆盖率。

统计字符串属性名，排除下划线开头的内部名称、函数自身元数据和 Symbol。顶层按自有属性比较，成员包含构造器、原型链、部分子命名空间和解码器实例。成员按完整路径计数，同一个继承方法可出现多次。部分实例字段在构造后才存在，不能据此断言调用一定失败。

箭头左侧是 Node.js，右侧是对照端。getter 与字段的差异不一定影响调用。数值只比较两端公开的顶层数字常量，操作系统常量可能因平台而异。行为验证另见测试记录。

| 模块 | 顶层数 | 缺少 | 缺少的成员 | 描述符差异 | 数值差异 |
| --- | ---: | ---: | ---: | ---: | ---: |
| assert | 22 | 0 | 1 | 0 | 0 |
| buffer | 14 | 0 | 0 | 1 | 1 |
| console | 25 | 0 | 0 | 0 | 0 |
| constants | 235 | 7 | 0 | 0 | 65 |
| crypto | 77 | 22 | 48 | 12 | 0 |
| dgram | 2 | 0 | 13 | 1 | 0 |
| diagnostics_channel | 6 | 0 | 0 | 0 | 0 |
| dns | 50 | 2 | 5 | 1 | 0 |
| events | 17 | 1 | 37 | 2 | 0 |
| fs | 107 | 60 | 44 | 13 | 0 |
| http | 22 | 1 | 24 | 21 | 0 |
| https | 6 | 0 | 13 | 2 | 0 |
| net | 16 | 1 | 31 | 6 | 0 |
| os | 23 | 1 | 0 | 0 | 0 |
| path | 16 | 0 | 0 | 0 | 0 |
| perf_hooks | 15 | 2 | 24 | 1 | 0 |
| process | 67 | 35 | 0 | 6 | 0 |
| querystring | 7 | 0 | 0 | 0 | 0 |
| stream | 20 | 0 | 6 | 6 | 0 |
| stream/consumers | 6 | 0 | 0 | 0 | 0 |
| stream/promises | 2 | 0 | 0 | 0 | 0 |
| string_decoder | 1 | 0 | 0 | 3 | 0 |
| timers | 7 | 0 | 0 | 1 | 0 |
| timers/promises | 4 | 0 | 0 | 0 | 0 |
| tls | 19 | 9 | 34 | 2 | 0 |
| trace_events | 2 | 0 | 0 | 0 | 0 |
| url | 14 | 0 | 0 | 0 | 0 |
| util | 35 | 3 | 0 | 7 | 0 |
| zlib | 154 | 0 | 17 | 11 | 0 |
| fs (memory) | 107 | 4 | 241 | 10 | 0 |
| process (memory) | 67 | 33 | 0 | 6 | 0 |

## assert

- 缺少的成员（AssertionError） `prepareStackTrace`

## buffer

- 描述符差异 `INSPECT_MAX_BYTES (getter → number:50)`
- 数值差异 `kMaxLength (9007199254740991 → 2147483647)`

## console

本次扫描范围内未见名称或描述符差异。

## constants

- 缺少的顶层名称 `OPENSSL_VERSION_NUMBER`、`RTLD_GLOBAL`、`RTLD_LAZY`、`RTLD_LOCAL`、`RTLD_NOW`、`SIGINFO`、`defaultCoreCipherList`
- 数值差异 `EADDRINUSE (48 → 98)`、`EADDRNOTAVAIL (49 → 99)`、`EAFNOSUPPORT (47 → 97)`、`EAGAIN (35 → 11)`、`EALREADY (37 → 114)`、`EBADMSG (94 → 74)`、`ECANCELED (89 → 125)`、`ECONNABORTED (53 → 103)`、`ECONNREFUSED (61 → 111)`、`ECONNRESET (54 → 104)`、`EDEADLK (11 → 35)`、`EDESTADDRREQ (39 → 89)`、`EDQUOT (69 → 122)`、`EHOSTUNREACH (65 → 113)`、`EIDRM (90 → 43)`、`EILSEQ (92 → 84)`、`EINPROGRESS (36 → 115)`、`EISCONN (56 → 106)`、`ELOOP (62 → 40)`、`EMSGSIZE (40 → 90)`、`EMULTIHOP (95 → 72)`、`ENAMETOOLONG (63 → 36)`、`ENETDOWN (50 → 100)`、`ENETRESET (52 → 102)`、`ENETUNREACH (51 → 101)`、`ENOBUFS (55 → 105)`、`ENODATA (96 → 61)`、`ENOLCK (77 → 37)`、`ENOLINK (97 → 67)`、`ENOMSG (91 → 42)`、`ENOPROTOOPT (42 → 92)`、`ENOSR (98 → 63)`、`ENOSTR (99 → 60)`、`ENOSYS (78 → 38)`、`ENOTCONN (57 → 107)`、`ENOTEMPTY (66 → 39)`、`ENOTSOCK (38 → 88)`、`ENOTSUP (45 → 95)`、`EOPNOTSUPP (102 → 95)`、`EOVERFLOW (84 → 75)`、`EPROTO (100 → 71)`、`EPROTONOSUPPORT (43 → 93)`、`EPROTOTYPE (41 → 91)`、`ESTALE (70 → 116)`、`ETIME (101 → 62)`、`ETIMEDOUT (60 → 110)`、`O_APPEND (8 → 1024)`、`O_CREAT (512 → 64)`、`O_DSYNC (4194304 → 4096)`、`O_EXCL (2048 → 128)`、`O_NOCTTY (131072 → 256)`、`O_NOFOLLOW (256 → 32768)`、`O_NONBLOCK (4 → 2048)`、`O_SYNC (128 → 1052672)`、`O_TRUNC (1024 → 512)`、`SIGBUS (10 → 7)`、`SIGCHLD (20 → 17)`、`SIGCONT (19 → 18)`、`SIGIO (23 → 29)`、`SIGSTOP (17 → 19)`、`SIGSYS (12 → 31)`、`SIGTSTP (18 → 20)`、`SIGURG (16 → 23)`、`SIGUSR1 (30 → 10)`、`SIGUSR2 (31 → 12)`

## crypto

- 缺少的顶层名称 `Certificate`、`DiffieHellman`、`DiffieHellmanGroup`、`checkPrime`、`checkPrimeSync`、`createDiffieHellman`、`createDiffieHellmanGroup`、`decapsulate`、`encapsulate`、`fips`、`generatePrime`、`generatePrimeSync`、`getDiffieHellman`、`getFips`、`parsePKCS12`、`privateDecrypt`、`privateEncrypt`、`publicDecrypt`、`publicEncrypt`、`secureHeapUsed`、`setEngine`、`setFips`
- 缺少的成员（Certificate、Certificate.prototype） `exportChallenge`、`exportPublicKey`、`verifySpkac`
- 缺少的成员（Cipheriv、Decipheriv、Hash、Hmac、Sign、Verify） `EventEmitterAsyncResource`
- 缺少的成员（Cipheriv.prototype） `final`、`getAuthTag`、`setAAD`、`setAutoPadding`、`update`
- 缺少的成员（Decipheriv.prototype） `final`、`setAAD`、`setAuthTag`、`setAutoPadding`、`update`
- 缺少的成员（DiffieHellman.prototype） `computeSecret`、`generateKeys`、`getGenerator`、`getPrime`、`getPrivateKey`、`getPublicKey`、`setPrivateKey`、`setPublicKey`
- 缺少的成员（DiffieHellmanGroup.prototype） `computeSecret`、`generateKeys`、`getGenerator`、`getPrime`、`getPrivateKey`、`getPublicKey`
- 缺少的成员（KeyObject） `from`
- 缺少的成员（KeyObject.prototype） `toCryptoKey`、`type`
- 缺少的成员（X509Certificate.prototype） `checkIssued`、`checkPrivateKey`、`infoAccess`、`issuerCertificate`、`keyUsage`、`publicKey`、`signatureAlgorithm`、`signatureAlgorithmOid`、`verify`
- 描述符差异（Cipheriv、Decipheriv、Hash、Hmac、Sign、Verify） `captureRejections (getter → boolean)`
- 描述符差异 `getRandomValues (getter → function)`、`prng (getter → function)`、`pseudoRandomBytes (getter → function)`、`rng (getter → function)`、`subtle (getter → object)`、`webcrypto (getter → object)`

## dgram

- 缺少的成员（Socket） `EventEmitterAsyncResource`
- 缺少的成员（Socket.prototype） `addMembership`、`addSourceSpecificMembership`、`bindSync`、`connectSync`、`dropMembership`、`dropSourceSpecificMembership`、`ref`、`setMulticastInterface`、`setMulticastLoopback`、`setMulticastTTL`、`setTTL`、`unref`
- 描述符差异（Socket） `captureRejections (getter → boolean)`

## diagnostics_channel

本次扫描范围内未见名称或描述符差异。

## dns

- 缺少的顶层名称 `getServers`、`setServers`
- 缺少的成员（Resolver.prototype） `getServers`、`setLocalAddress`、`setServers`
- 缺少的成员（promises） `getServers`、`setServers`
- 描述符差异 `promises (getter → object)`

## events

- 缺少的顶层名称 `EventEmitterAsyncResource`
- 缺少的成员（EventEmitter） `EventEmitterAsyncResource`
- 缺少的成员（EventEmitterAsyncResource） `EventEmitter`、`EventEmitterAsyncResource`、`addAbortListener`、`captureRejectionSymbol`、`captureRejections`、`defaultMaxListeners`、`errorMonitor`、`getEventListeners`、`getMaxListeners`、`init`、`kMaxEventTargetListeners`、`kMaxEventTargetListenersWarned`、`listenerCount`、`on`、`once`、`setMaxListeners`、`usingDomains`
- 缺少的成员（EventEmitterAsyncResource.prototype） `asyncId`、`asyncResource`、`emit`、`emitDestroy`、`triggerAsyncId`、`addListener`、`eventNames`、`getMaxListeners`、`listenerCount`、`listeners`、`off`、`on`、`once`、`prependListener`、`prependOnceListener`、`rawListeners`、`removeAllListeners`、`removeListener`、`setMaxListeners`
- 描述符差异（EventEmitter、顶层） `captureRejections (getter → boolean)`

## fs

- 缺少的顶层名称 `Utf8Stream`、`accessSync`、`appendFileSync`、`chmod`、`chmodSync`、`chown`、`chownSync`、`closeSync`、`copyFileSync`、`cpSync`、`existsSync`、`fchmod`、`fchmodSync`、`fchown`、`fchownSync`、`fdatasyncSync`、`fstatSync`、`fsyncSync`、`ftruncateSync`、`futimes`、`futimesSync`、`globSync`、`lchmod`、`lchmodSync`、`lchown`、`lchownSync`、`link`、`linkSync`、`lstatSync`、`lutimes`、`lutimesSync`、`mkdirSync`、`mkdtempDisposableSync`、`mkdtempSync`、`openSync`、`opendirSync`、`readFileSync`、`readSync`、`readdirSync`、`readlink`、`readlinkSync`、`readvSync`、`realpathSync`、`renameSync`、`rmSync`、`rmdirSync`、`statSync`、`statfs`、`statfsSync`、`symlink`、`symlinkSync`、`truncateSync`、`unlinkSync`、`unwatchFile`、`utimesSync`、`watch`、`watchFile`、`writeFileSync`、`writeSync`、`writevSync`
- 缺少的成员（Dir.prototype） `path`、`processReadResult`、`readSyncRecursive`
- 缺少的成员（Dirent.prototype） `isBlockDevice`、`isCharacterDevice`、`isFIFO`、`isSocket`
- 缺少的成员（FileReadStream、FileWriteStream、ReadStream、WriteStream） `EventEmitterAsyncResource`
- 缺少的成员（FileReadStream.prototype、ReadStream.prototype） `autoClose`、`close`、`open`、`pending`
- 缺少的成员（FileWriteStream.prototype、WriteStream.prototype） `autoClose`、`close`、`destroySoon`、`open`、`pending`
- 缺少的成员（Stats.prototype） `ctime`、`isBlockDevice`、`isCharacterDevice`、`isFIFO`、`isSocket`
- 缺少的成员（promises） `chmod`、`chown`、`lchmod`、`lchown`、`link`、`lutimes`、`readlink`、`statfs`、`symlink`、`watch`
- 描述符差异 `F_OK (getter → number)`、`FileReadStream (getter → function)`、`FileWriteStream (getter → function)`、`R_OK (getter → number)`、`ReadStream (getter → function)`、`W_OK (getter → number)`、`WriteStream (getter → function)`、`X_OK (getter → number)`、`promises (getter → object)`
- 描述符差异（FileReadStream、FileWriteStream、ReadStream、WriteStream） `captureRejections (getter → boolean)`

## http

- 缺少的顶层名称 `setGlobalProxyFromEnv`
- 缺少的成员（Agent、ClientRequest、IncomingMessage、OutgoingMessage、Server、ServerResponse） `EventEmitterAsyncResource`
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

- 缺少的成员（Agent、Server） `EventEmitterAsyncResource`
- 缺少的成员（Agent.prototype） `createConnection`、`keepSocketAlive`、`createSocket`、`removeSocket`、`reuseSocket`
- 缺少的成员（Server.prototype） `addContext`、`getTicketKeys`、`setSecureContext`、`setTicketKeys`、`ref`、`unref`
- 描述符差异（Agent、Server） `captureRejections (getter → boolean)`

## net

- 缺少的顶层名称 `BoundSocket`
- 缺少的成员（BoundSocket.prototype） `address`、`close`、`fd`、`isPipe`
- 缺少的成员（Server、Socket、Stream） `EventEmitterAsyncResource`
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

- 缺少的顶层名称 `eventLoopUtilization`、`importHistogram`
- 缺少的成员（Performance.prototype、performance） `eventLoopUtilization`、`nodeTiming`、`onresourcetimingbufferfull`
- 缺少的成员（PerformanceEntry.prototype） `duration`、`entryType`、`name`、`startTime`
- 缺少的成员（PerformanceMark.prototype、PerformanceMeasure.prototype） `detail`、`duration`、`entryType`、`name`、`startTime`
- 缺少的成员（PerformanceResourceTiming.prototype） `duration`、`name`、`startTime`、`entryType`
- 描述符差异（PerformanceObserver） `supportedEntryTypes (getter → object)`

## process

- 缺少的顶层名称 `abort`、`allowedNodeEnvironmentFlags`、`availableMemory`、`binding`、`chdir`、`config`、`cpuUsage`、`debugPort`、`dlopen`、`domain`、`execve`、`exit`、`finalization`、`getegid`、`geteuid`、`getgid`、`getgroups`、`getuid`、`hasUncaughtExceptionCaptureCallback`、`initgroups`、`kill`、`loadEnvFile`、`reallyExit`、`report`、`resourceUsage`、`setSourceMapsEnabled`、`setUncaughtExceptionCaptureCallback`、`setegid`、`seteuid`、`setgid`、`setgroups`、`setuid`、`sourceMapsEnabled`、`threadCpuUsage`、`umask`
- 描述符差异 `exitCode (getter → undefined)`、`mainModule (object → getter)`、`moduleLoadList (object → getter)`、`stderr (getter → object)`、`stdin (getter → object)`、`stdout (getter → object)`

## querystring

本次扫描范围内未见名称或描述符差异。

## stream

- 缺少的成员（Duplex、PassThrough、Readable、Stream、Transform、Writable） `EventEmitterAsyncResource`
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

- 缺少的顶层名称 `CLIENT_RENEG_LIMIT`、`CLIENT_RENEG_WINDOW`、`DEFAULT_ECDH_CURVE`、`SecureContext`、`createSecureContext`、`getCACertificates`、`getCertificateCompressionAlgorithms`、`rootCertificates`、`setDefaultCACertificates`
- 缺少的成员（Server、TLSSocket） `EventEmitterAsyncResource`
- 缺少的成员（Server.prototype） `addContext`、`getTicketKeys`、`setSecureContext`、`setTicketKeys`、`ref`、`unref`
- 缺少的成员（TLSSocket.prototype） `disableRenegotiation`、`enableTrace`、`exportKeyingMaterial`、`getEphemeralKeyInfo`、`getFinished`、`getPeerFinished`、`getSession`、`getSharedSigalgs`、`getTLSTicket`、`isSessionReused`、`renegotiate`、`setKeyCert`、`setMaxSendFragment`、`setServername`、`setSession`、`bytesRead`、`bytesWritten`、`localAddress`、`localFamily`、`localPort`、`ref`、`remoteAddress`、`remoteFamily`、`remotePort`、`resetAndDestroy`、`unref`
- 描述符差异（Server、TLSSocket） `captureRejections (getter → boolean)`

## trace_events

本次扫描范围内未见名称或描述符差异。

## url

本次扫描范围内未见名称或描述符差异。

## util

- 缺少的顶层名称 `setTraceSigInt`、`transferableAbortController`、`transferableAbortSignal`
- 描述符差异（TextDecoder.prototype） `encoding (getter → string)`、`fatal (getter → boolean)`、`ignoreBOM (getter → boolean)`
- 描述符差异（TextEncoder.prototype） `encoding (getter → string)`
- 描述符差异 `aborted (getter → function)`、`debounce (getter → function)`、`throttle (getter → function)`

## zlib

- 缺少的成员（BrotliCompress、BrotliDecompress、Deflate、DeflateRaw、Gunzip、Gzip、Inflate、InflateRaw、Unzip、ZstdCompress、ZstdDecompress） `EventEmitterAsyncResource`
- 缺少的成员（BrotliCompress.prototype、BrotliDecompress.prototype） `params`、`flush`
- 缺少的成员（ZstdCompress.prototype、ZstdDecompress.prototype） `flush`
- 描述符差异（BrotliCompress、BrotliDecompress、Deflate、DeflateRaw、Gunzip、Gzip、Inflate、InflateRaw、Unzip、ZstdCompress、ZstdDecompress） `captureRejections (getter → boolean)`

## fs (memory)

- 缺少的顶层名称 `lutimes`、`lutimesSync`、`statfs`、`statfsSync`
- 缺少的成员（Dir.prototype） `path`、`processReadResult`、`readSyncRecursive`
- 缺少的成员（FileReadStream、ReadStream） `ReadableState`、`from`、`fromWeb`、`toWeb`、`wrap`、`Duplex`、`PassThrough`、`Readable`、`Stream`、`Transform`、`Writable`、`addAbortSignal`、`compose`、`destroy`、`duplexPair`、`finished`、`getDefaultHighWaterMark`、`isDestroyed`、`isDisturbed`、`isErrored`、`isReadable`、`isWritable`、`pipeline`、`promises`、`setDefaultHighWaterMark`、`EventEmitter`、`EventEmitterAsyncResource`、`addAbortListener`、`captureRejectionSymbol`、`captureRejections`、`defaultMaxListeners`、`errorMonitor`、`getEventListeners`、`getMaxListeners`、`init`、`kMaxEventTargetListeners`、`kMaxEventTargetListenersWarned`、`listenerCount`、`on`、`once`、`setMaxListeners`、`usingDomains`
- 缺少的成员（FileReadStream.prototype、ReadStream.prototype） `autoClose`、`pending`、`closed`、`compose`、`drop`、`errored`、`every`、`filter`、`find`、`flatMap`、`forEach`、`iterator`、`map`、`readable`、`readableAborted`、`readableDidRead`、`readableEncoding`、`readableEnded`、`readableObjectMode`、`reduce`、`some`、`take`、`toArray`
- 缺少的成员（FileWriteStream、WriteStream） `WritableState`、`fromWeb`、`toWeb`、`Duplex`、`PassThrough`、`Readable`、`Stream`、`Transform`、`Writable`、`addAbortSignal`、`compose`、`destroy`、`duplexPair`、`finished`、`getDefaultHighWaterMark`、`isDestroyed`、`isDisturbed`、`isErrored`、`isReadable`、`isWritable`、`pipeline`、`promises`、`setDefaultHighWaterMark`、`EventEmitter`、`EventEmitterAsyncResource`、`addAbortListener`、`captureRejectionSymbol`、`captureRejections`、`defaultMaxListeners`、`errorMonitor`、`getEventListeners`、`getMaxListeners`、`init`、`kMaxEventTargetListeners`、`kMaxEventTargetListenersWarned`、`listenerCount`、`on`、`once`、`setMaxListeners`、`usingDomains`
- 缺少的成员（FileWriteStream.prototype、WriteStream.prototype） `autoClose`、`pending`、`closed`、`errored`、`writable`、`writableAborted`、`writableCorked`、`writableEnded`、`writableFinished`、`writableNeedDrain`、`writableObjectMode`
- 缺少的成员（Stats.prototype） `atime`、`birthtime`、`ctime`、`mtime`
- 缺少的成员（promises） `lutimes`、`statfs`
- 描述符差异 `F_OK (getter → number)`、`FileReadStream (getter → function)`、`FileWriteStream (getter → function)`、`R_OK (getter → number)`、`ReadStream (getter → function)`、`Utf8Stream (getter → function)`、`W_OK (getter → number)`、`WriteStream (getter → function)`、`X_OK (getter → number)`、`promises (getter → object)`

## process (memory)

- 缺少的顶层名称 `abort`、`allowedNodeEnvironmentFlags`、`availableMemory`、`binding`、`config`、`cpuUsage`、`debugPort`、`dlopen`、`domain`、`execve`、`exit`、`finalization`、`getegid`、`geteuid`、`getgid`、`getgroups`、`getuid`、`hasUncaughtExceptionCaptureCallback`、`initgroups`、`kill`、`reallyExit`、`report`、`resourceUsage`、`setSourceMapsEnabled`、`setUncaughtExceptionCaptureCallback`、`setegid`、`seteuid`、`setgid`、`setgroups`、`setuid`、`sourceMapsEnabled`、`threadCpuUsage`、`umask`
- 描述符差异 `exitCode (getter → undefined)`、`mainModule (object → getter)`、`moduleLoadList (object → getter)`、`stderr (getter → object)`、`stdin (getter → object)`、`stdout (getter → object)`
