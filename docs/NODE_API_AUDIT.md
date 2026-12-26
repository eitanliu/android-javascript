# Node.js 公开 API 差异清单

基线为 Node.js v24.24.0（darwin），对照端为 Android API 35、系统 WebView 159.0.8154.107 提供的 JavaScriptEngine。

29 个模块共 991 个顶层名称，默认模式未导出 1 个，内存卷模式未导出 1 个。两种模式独立统计，不将结果合并为覆盖率。

初始默认模式的 144 项和内存卷的 86 项见[顶层复核](NODE_API_144.md)。成员路径、函数附加属性、子命名空间及平台差异的原因见[成员复核](NODE_MEMBER_REVIEW.md)。本轮缺项和受限项的验证入口见[剩余接口复核](NODE_FOLLOWUP.md)。

默认模式剩余 0 个成员缺项、1 个描述符差异和 69 个数值差异。内存卷模式分别为 0、1、69 个。补充扫描另列在文末。

统计字符串属性名，排除下划线开头的内部名称、函数自身元数据和 Symbol。顶层按自有属性比较，成员包含构造器、原型链、部分子命名空间和解码器实例。成员按完整路径计数，同一个继承方法可出现多次。部分实例字段在构造后才存在，不能据此断言调用一定失败。

TLS 的 `getFinished` 与 `getPeerFinished` 计入已导出成员。未握手返回 `undefined`，销毁后返回 `null`。握手完成后系统不公开验证数据，调用抛出 `ENOTSUP`，详见[回环对照](../js/compat/tls-finished.mjs)。

箭头左侧是 Node.js，右侧是对照端。getter 与字段的差异不一定影响调用。数值只比较两端公开的顶层数字常量，操作系统常量可能因平台而异。行为验证另见测试记录。

| 模块 | 顶层数 | 缺少 | 缺少的成员 | 描述符差异 | 数值差异 |
| --- | ---: | ---: | ---: | ---: | ---: |
| assert | 22 | 0 | 0 | 0 | 0 |
| buffer | 14 | 0 | 0 | 0 | 0 |
| console | 25 | 0 | 0 | 0 | 0 |
| constants | 235 | 1 | 0 | 0 | 69 |
| crypto | 77 | 0 | 0 | 0 | 0 |
| dgram | 2 | 0 | 0 | 0 | 0 |
| diagnostics_channel | 6 | 0 | 0 | 0 | 0 |
| dns | 50 | 0 | 0 | 0 | 0 |
| events | 17 | 0 | 0 | 0 | 0 |
| fs | 107 | 0 | 0 | 0 | 0 |
| http | 22 | 0 | 0 | 0 | 0 |
| https | 6 | 0 | 0 | 0 | 0 |
| net | 16 | 0 | 0 | 0 | 0 |
| os | 23 | 0 | 0 | 0 | 0 |
| path | 16 | 0 | 0 | 0 | 0 |
| perf_hooks | 15 | 0 | 0 | 0 | 0 |
| process | 67 | 0 | 0 | 1 | 0 |
| querystring | 7 | 0 | 0 | 0 | 0 |
| stream | 20 | 0 | 0 | 0 | 0 |
| stream/consumers | 6 | 0 | 0 | 0 | 0 |
| stream/promises | 2 | 0 | 0 | 0 | 0 |
| string_decoder | 1 | 0 | 0 | 0 | 0 |
| timers | 7 | 0 | 0 | 0 | 0 |
| timers/promises | 4 | 0 | 0 | 0 | 0 |
| tls | 19 | 0 | 0 | 0 | 0 |
| trace_events | 2 | 0 | 0 | 0 | 0 |
| url | 14 | 0 | 0 | 0 | 0 |
| util | 35 | 0 | 0 | 0 | 0 |
| zlib | 154 | 0 | 0 | 0 | 0 |
| fs (memory) | 107 | 0 | 0 | 0 | 0 |
| process (memory) | 67 | 0 | 0 | 1 | 0 |

## assert

本次扫描范围内未见名称或描述符差异。

## buffer

本次扫描范围内未见名称或描述符差异。

## console

本次扫描范围内未见名称或描述符差异。

## constants

- 缺少的顶层名称 `SIGINFO`
- 数值差异 `EADDRINUSE (48 → 98)`、`EADDRNOTAVAIL (49 → 99)`、`EAFNOSUPPORT (47 → 97)`、`EAGAIN (35 → 11)`、`EALREADY (37 → 114)`、`EBADMSG (94 → 74)`、`ECANCELED (89 → 125)`、`ECONNABORTED (53 → 103)`、`ECONNREFUSED (61 → 111)`、`ECONNRESET (54 → 104)`、`EDEADLK (11 → 35)`、`EDESTADDRREQ (39 → 89)`、`EDQUOT (69 → 122)`、`EHOSTUNREACH (65 → 113)`、`EIDRM (90 → 43)`、`EILSEQ (92 → 84)`、`EINPROGRESS (36 → 115)`、`EISCONN (56 → 106)`、`ELOOP (62 → 40)`、`EMSGSIZE (40 → 90)`、`EMULTIHOP (95 → 72)`、`ENAMETOOLONG (63 → 36)`、`ENETDOWN (50 → 100)`、`ENETRESET (52 → 102)`、`ENETUNREACH (51 → 101)`、`ENOBUFS (55 → 105)`、`ENODATA (96 → 61)`、`ENOLCK (77 → 37)`、`ENOLINK (97 → 67)`、`ENOMSG (91 → 42)`、`ENOPROTOOPT (42 → 92)`、`ENOSR (98 → 63)`、`ENOSTR (99 → 60)`、`ENOSYS (78 → 38)`、`ENOTCONN (57 → 107)`、`ENOTEMPTY (66 → 39)`、`ENOTSOCK (38 → 88)`、`ENOTSUP (45 → 95)`、`EOPNOTSUPP (102 → 95)`、`EOVERFLOW (84 → 75)`、`EPROTO (100 → 71)`、`EPROTONOSUPPORT (43 → 93)`、`EPROTOTYPE (41 → 91)`、`ESTALE (70 → 116)`、`ETIME (101 → 62)`、`ETIMEDOUT (60 → 110)`、`OPENSSL_VERSION_NUMBER (810549408 → 269488255)`、`O_APPEND (8 → 1024)`、`O_CREAT (512 → 64)`、`O_DIRECTORY (1048576 → 16384)`、`O_DSYNC (4194304 → 4096)`、`O_EXCL (2048 → 128)`、`O_NOCTTY (131072 → 256)`、`O_NOFOLLOW (256 → 32768)`、`O_NONBLOCK (4 → 2048)`、`O_SYNC (128 → 1052672)`、`O_TRUNC (1024 → 512)`、`RTLD_GLOBAL (8 → 256)`、`RTLD_LOCAL (4 → 0)`、`SIGBUS (10 → 7)`、`SIGCHLD (20 → 17)`、`SIGCONT (19 → 18)`、`SIGIO (23 → 29)`、`SIGSTOP (17 → 19)`、`SIGSYS (12 → 31)`、`SIGTSTP (18 → 20)`、`SIGURG (16 → 23)`、`SIGUSR1 (30 → 10)`、`SIGUSR2 (31 → 12)`

## crypto

本次扫描范围内未见名称或描述符差异。

## dgram

本次扫描范围内未见名称或描述符差异。

## diagnostics_channel

本次扫描范围内未见名称或描述符差异。

## dns

本次扫描范围内未见名称或描述符差异。

## events

本次扫描范围内未见名称或描述符差异。

## fs

本次扫描范围内未见名称或描述符差异。

## http

本次扫描范围内未见名称或描述符差异。

## https

本次扫描范围内未见名称或描述符差异。

## net

本次扫描范围内未见名称或描述符差异。

## os

本次扫描范围内未见名称或描述符差异。

## path

本次扫描范围内未见名称或描述符差异。

## perf_hooks

本次扫描范围内未见名称或描述符差异。

## process

- 描述符差异 `mainModule (object → undefined)`

## querystring

本次扫描范围内未见名称或描述符差异。

## stream

本次扫描范围内未见名称或描述符差异。

## stream/consumers

本次扫描范围内未见名称或描述符差异。

## stream/promises

本次扫描范围内未见名称或描述符差异。

## string_decoder

本次扫描范围内未见名称或描述符差异。

## timers

本次扫描范围内未见名称或描述符差异。

## timers/promises

本次扫描范围内未见名称或描述符差异。

## tls

本次扫描范围内未见名称或描述符差异。

## trace_events

本次扫描范围内未见名称或描述符差异。

## url

本次扫描范围内未见名称或描述符差异。

## util

本次扫描范围内未见名称或描述符差异。

## zlib

本次扫描范围内未见名称或描述符差异。

## fs (memory)

本次扫描范围内未见名称或描述符差异。

## process (memory)

- 描述符差异 `mainModule (object → undefined)`

## 补充扫描

单独对比 29 个模块中普通函数的自有属性，以及 19 个指定命名空间的直接成员和 WebCrypto 方法。此表不并入上面的顶层与构造器基线。数值和行为另行验证。

### 默认模式的普通函数属性

共 58 个名称，缺少 0 个，描述符差异 0 个。

### 默认模式的命名空间成员

共 517 个名称，缺少 4 个，描述符差异 0 个。

- 缺少 `os.constants.signals.SIGINFO`、`process.release.headersUrl`、`process.release.lts`、`process.release.sourceUrl`

### 内存卷模式的普通函数属性

共 58 个名称，缺少 0 个，描述符差异 0 个。

### 内存卷模式的命名空间成员

共 517 个名称，缺少 4 个，描述符差异 0 个。

- 缺少 `os.constants.signals.SIGINFO`、`process.release.headersUrl`、`process.release.lts`、`process.release.sourceUrl`

## Android 信号别名

两种文件模式均实测 `SIGIOT` 与 `SIGABRT` 共用编号 6，`SIGPOLL` 与 `SIGIO` 共用编号 29，`SIGUNUSED` 与 `SIGSYS` 共用编号 31。平台独有的别名不计入桌面基线，也不抵消 SIGINFO 缺项。

## 可选 Node.js 发行信息

使用 `SessionOptions(useNodeReleaseMetadata = true)` 后，已分别核对构建时 Node.js v24.24.0 的版本字段、发行信息和诊断报告。下列结果只统计启用选项的会话，默认统计保持 Android 身份。

发行字段为 `process.release.name`、`process.release.lts`、`process.release.sourceUrl`、`process.release.headersUrl`。

- 默认文件模式共核对 517 个命名空间成员，缺少 `os.constants.signals.SIGINFO`，描述符差异 0 个。
- 内存卷模式共核对 517 个命名空间成员，缺少 `os.constants.signals.SIGINFO`，描述符差异 0 个。
