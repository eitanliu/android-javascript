# Node.js 官方兼容性验证

以项目锁定的 Node.js v24.24.0 为参考端。同一份用例在原生进程和 Android 系统 JavaScriptEngine 各执行一次。Node.js 可执行文件、官方测试源码和类型清单工具仅用于开发与验证。

## 复测

在仓库根目录使用锁定版本的 Node.js、npm、支持 xz 的 tar、Android CLI 和 adb。原生伪终端用例另需提供 `openpty` 的 POSIX 系统和 Python 3。将 `ANDROID_SERIAL` 指向本次测试的设备，同一设备串行执行。

```sh
npm --prefix js ci --ignore-scripts
npm --prefix js/compat ci --ignore-scripts
npm --prefix js/compat test
./gradlew :runtime:assembleDebugAndroidTest
android install --device="$ANDROID_SERIAL" --apks="$PWD/runtime/build/outputs/apk/androidTest/debug/runtime-debug-androidTest.apk"
node js/compat/run.mjs --device "$ANDROID_SERIAL" --check-latest --strict
```

另可运行 `npm --prefix js run test:storage-device -- "$ANDROID_SERIAL"`，让两端先后打开同一份专用 Web Storage 文件，测试结束清理临时目录。完整模拟器上的独立 TLS 互通使用 `npm --prefix js run test:tls-device -- "$ANDROID_SERIAL"`。

首次同步从 [官方 API JSON](https://nodejs.org/docs/v24.24.0/api/all.json) 和 [对应源码包](https://nodejs.org/dist/v24.24.0/node-v24.24.0.tar.xz) 获取资料。校验[发布摘要](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt)、文档、解压目录与类型声明的 SHA-256。缓存位于 `build/node-compat/upstream`，可用 `--cache` 指定其他目录。离线模式缺文件或校验失败会终止。

| 目的 | 参数及效果 |
| --- | --- |
| 只建立原生基准 | 用 `--reference-only` 替代 `--device`，生成 `reference-run` |
| 选择用例 | `--only node:path,npm`，支持分类、模块、完整文件名和用例 ID，任一筛选词无匹配即报错。子集写入 `selected` 或 `reference-selected`，仍保留全部结构探测 |
| 复用缓存 | `--offline` 不联网。与 `--check-latest` 合用时读取已缓存的版本索引 |
| 追踪版本 | `--check-latest` 检查[版本索引](https://nodejs.org/dist/index.json)中的同系列 LTS 更新，继续执行锁定版本 |
| 检查回归 | 保留上一份完整双端报告，传入 `--baseline 路径/compatibility.json`，用 `--out 目录` 分开保存本次结果 |
| 跟踪原始缺口 | 用 `--gap-baseline 路径/compatibility.json` 固定首轮的缺失和部分匹配路径。省略时沿用回归基线，后续可独立更新 `--baseline` |
| 复核错误分支 | 用 `--audit-baseline 路径/compatibility.json` 固定待复核的结构和调用证据。省略时沿用回归基线，与原始缺口清单分开统计 |
| 单独观察平台边界 | `--only boundary` 只执行结构探测和边界用例。边界脚本执行失败也会使检查失败，符合预期的错误分支不计入正常调用 |

原生失败、执行器异常、超时、崩溃、结构探测异常以及基线退步会返回非零退出码。`--strict` 另将行为失败与部分通过视为失败。只有双方执行成功、仅返回值有差异且该项声明了平台原因时才记为平台受限。跳过、平台受限和已有结构缺口单列。升级基准时同步审阅锁定版本、摘要、类型依赖、官方文件清单及回归差异。

本次归档保留三份原始报告。818 项用于本轮回归，736 项用于复核历史错误和受限分支，611 项固定最初 599 条结构缺口。在归档根目录可运行以下命令，用同一版检查工具离线复算。将 `PROJECT` 指向仓库根目录，输出写入独立目录。

```sh
node "$PROJECT/js/compat/replay.mjs" --report reports \
  --baseline previous818.json --gap-baseline previous611.json \
  --audit-baseline previous736.json --out recalculated
```

离线复算校验原始结果、用例顺序、启动参数、返回对象路径与基线来源，再逐字节比较 17 份附表。它不会重新启动设备，也不能替代新版本的实机执行。

## 证据与计数

双端全量报告默认位于 `build/node-compat/reports/`。可离线打开 `dashboard.html`，按模块、API、状态或测试名检索，展开双端详情。重新运行会更新对应输出目录。

| 文件 | 内容 |
| --- | --- |
| `manifest/upstream.json`、`manifest/sources.json` | 来源、版本、摘要、文档与类型声明。使用 @types/node 24.19.5 和 TypeScript 7.1.2，共 9,655 个声明路径、255 个事件 |
| `manifest/api.json` | 按原生实际公开路径关联 CJS、ESM、属性描述符、参数个数、符号、继承深度及用例。静态关联仅表示该用例引用了名称 |
| `manifest/test-mapping.json`、`manifest/plan.json` | 扫描记录、分类、未纳入原因、选中用例和附件 |
| `reference/`、`android/` | 各端 `runtime.json` 结构快照和 `results.json` 原始执行结果 |
| `compatibility.json`、`missing-api.json`、`behavior-diff.json`、`regression.json` | 总表、缺失、行为差异、基线增删和退步 |
| `api-gaps.json`、`api-gaps.md` | 对照起始报告逐条列出状态、变化、未对齐原因、证据类型和新增缺口 |
| `api-audit.json`、`api-audit.md` | 扫描全部公开路径，复核缺失、部分匹配、仅错误、仅借用和特定运行条件。经源码检查另行发现的分支单列 |
| `api-review.html`、`api-review.csv`、`api-review.json`、`api-review.md` | 按参考端完整路径查找实际接收者、操作类型、运行模式、启动选项和双端结果。无成功操作的路径逐项说明原因 |
| `global-members.json`、`global-members.md` | 单列全局函数的静态和原型成员。与模块路径同名的成员只由从全局入口取得的接收者验证 |
| `returned-objects.json`、`returned-objects.md` | 比较工厂及回调实际交付的对象，分别列出类型、属性位置、成员访问和两端未观察到的声明 |
| `iter-report.json`、`iter-report.md` | 单列实验流模块、命名空间别名与工厂，验证启动开关、两种加载次序、实际调用和协议符号 |
| `declarations.json`、`declarations.csv`、`declarations.md` | 逐项关联官方文档、类型和反射清单，区分直接证据、回调、参数字典、接收者不同的相关路径、启动条件和仅注册的模块。两端均无某个类型字段的断言记为 `absent`，不计作成功调用 |
| `error-branches.json`、`error-branches.md` | 按路径、模式及子方法列出明确登记的错误样本、同模式与其他模式的成功证据、启动参数和未对齐原因。一个用例可能核验多条路径，一条路径也可能出现在不同模式中 |
| `api-boundaries.json`、`manifest/boundary-plan.json` | 记录原生和设备侧的能力、参数拒绝、终止状态及运行条件。边界观察独立保存，不计入行为用例和 JUnit 分母 |
| `structure-evidence.json` | 对照属性读取、描述符、签名与原型操作。结构证据独立计数，静态关联和签名一致不算行为通过 |
| `junit.xml` | 自动检查结果。平台受限以 skipped 表示，JSON 中保留实际执行值和原因 |

控制器通过 `js/compat/protocol.mjs` 校验唯一 ID、相对路径、脚本、附件、参数、环境和超时。适配器负责初始化、执行、重置和释放，批量传输仍须隔离每例并按顺序返回结果。比较返回类型和值、标准输出、错误输出、退出码和错误字段。其他平台可以复用协议，本次只验证原生 Node.js 和 Android。

Android 运行器每批最多发送 128 条记录，每批单独连接系统沙箱。设备明确报告超时、引擎退出或运行器错误时结束当前批次，保留当前失败，只向下一批发送尚未开始的用例。不同批次的设备和引擎信息须一致。分批不改变用例总数、单项时限和失败判定。

ADB 传输中断或输出不完整时，控制端会尽量读回已写入的完整行，在 `android/interrupted/` 单独保存已确认结果、最后一个开始但未确认结束的用例和其余待确认 ID。此时命令失败，状态不明的用例不会自动重跑或记成通过。

原生端按可用处理器和内存分配进程，每例另建临时工作目录。临时目录不限制进程权限，只有子进程拒绝用例启用 Node 权限模式。Android 每例新开会话，文件用例只授权当次临时目录，内存卷附件直接写入卷。网络专项只使用本次自建的本机回环端点，按测试指定协议和端口。用例结束释放会话与临时文件。

`npm --prefix js run test:native` 的普通共享契约也按独立进程执行，防止计时器替身、异步钩子和资源时间线污染后续用例。报告将正向调用、取值或事件、仅错误分支和借用其他接收者的调用分开统计。TTY 的十条继承方法除在未连接的 Socket 上借用外，另在两端的独立伪终端上实际收发数据。

| 专项模式 | 实际验证范围 |
| --- | --- |
| `--experimental-stream-iter` | 显式开启 `experimentalStreamIter`。核对两个模块的加载警告、同步和异步管道、转换和消费、背压、共享、广播、关闭和文件句柄。默认模式另验拒绝 |
| `--experimental-webstorage`、`web-storage` | 分别验证会话隔离、命名属性、配额、覆盖失败和 Worker 参数。持久化用例用四次独立启动读写同一专用文件，检查 UTF-16 键值、短值覆盖、删除与清空。文件从不进入默认会话 |
| `--experimental-eventsource`、`event-source-loopback` | 同一回环来源先分片发送中文和多个事件，再以 `Last-Event-ID` 恢复连接。脚本核对完整事件顺序和主动关闭状态，服务端在写完恢复事件后记录 EOF 或连接复位。提前断开或超时仍失败。另验默认关闭和构造错误 |
| `worker-files` | 宿主按实际入口、参数和名称为单个直接 Worker 显式提供本例临时目录。父子分别使用同步及 Promise 入口覆盖、追加和读取，结束后从宿主读回。默认拒绝仍用原平台用例检查 |
| `--experimental-vm-modules` | 显式开启 `experimentalVmModules`。在同一会话构造、链接和求值内存模块，验证实时绑定、循环、动态导入回调和缓存范围 |
| `--experimental-test-module-mocks` | 显式开启 `experimentalTestModuleMocks`。按测试注册模块替身，验证导入、缓存、嵌套测试、自动恢复和默认关闭 |
| `app-current-identity`、`app-current-priority` | 固定脚本只提交自身现值。Android 的身份原值直接匹配，优先级由独立测试服务对主线程调用系统接口。前后核对归属与状态，不能据此推断跨身份变更必定成功 |
| Inspector 实验开关 | 网络与存储通知分别依赖 `--experimental-network-inspection` 和 `--experimental-storage-inspection`。脚本注册的内存资源另需 `--experimental-inspector-network-resource`。核对 UTF-8 字节位置、连续读取和关闭，默认仅收到警告。736 项与 763 项历史报告将此警告标为事件，不能作为 `NetworkResources.put` 成功的证据 |
| `worker-inspector` | 宿主使用 `allowWorkerInspector` 逐个批准根会话的直接子 Worker。回调与 Promise 两种会话都验证了在父环境中求值、收发事件、断开和重连。拒绝、跨根隔离、内部加载器及孙线程另做设备测试 |
| `inspector-loopback` | 宿主指定 `inspectorLoopbackPort`，脚本调用 `open` 后只在 127.0.0.1 监听，0 代表动态端口。通过 WebSocket 恢复等待中的脚本，验证对象检查和端点释放。能访问端点的本机客户端具有当前会话的求值权限，仅适用于可信调试环境 |
| `fork` | 只开放测试脚本的 `ScriptCommand(ipc = true)`。核对 JSON、高级序列化、子脚本收发消息、断开、退出前尾帧和集群状态。拒绝 IPC 后不能启动系统命令 |
| `no-warnings` | `SessionOptions(noProcessWarnings = true)` 关闭默认输出，保留警告事件。核对 Worker 默认继承及显式覆盖，公开的 `execArgv` 被修改后不影响已保存的启动参数 |
| `pty` | 两端各新建一对伪终端。Android 显式设置 `SessionOptions(pseudoTerminal = true)` 后，`node:tty` 使用逻辑编号 65536 和 65537 访问本会话的主从端，不接入宿主标准流，也不启动命令。验证双向收发、暂停、恢复、管道组合、结束与取消写入 |
| `script-command` | 分别核对 `spawn`、`ChildProcess.prototype.spawn` 以及 `exec`、`execFile` 的回调与 Promise 版本，检查输出、退出和关闭顺序。Android 按完整参数匹配固定测试脚本，`exec` 请求交给独立脚本会话，不向脚本授予通用 shell 执行权 |
| `app-process-cpu`、`app-main-thread-cpu` | `process.cpuUsage` 对应 Node.js 参考进程与 Android 宿主应用进程。`threadCpuUsage` 对应 Node.js 脚本线程与 Android 宿主应用主线程。检查各自以微秒计的快照和差值关系，不能用作系统沙箱线程计量 |
| `websocket-loopback` | 对照连接状态、协议、文本与二进制消息、待发送字节数和正常关闭。大帧和连续消息另在设备专项验证 |
| `tcp-family-loopback` | 每例持有 IPv6、IPv4 两组回环端口。核对首次拒绝后回退成功、全部拒绝时的错误顺序、尝试列表及错误对象身份。另在 Android 核对未授权候选、SNI、连接前取消和握手后不再回退 |
| `http2-limit-loopback` | 仅在本例地址上监听，连接上限为零时在 TLS 握手前触发拒绝。恢复为一后完成证书校验、h2 协商、GET 与 204 响应。系统 ALPN 需要 API 29 及以上 |
| `secure-limit-loopback`、`tls-family-loopback` | 分别检查 TLS 与 HTTPS 服务端拒绝和恢复连接、客户端地址回退。各次握手只信任当前测试的临时证书，保留主机名校验 |
| `dns-review-loopback`、`dns-local-service` | 本机应答器按查询实际返回记录。对照回调和 Promise 的默认解析器、自建解析器、取消和成功计时。反查仅使用本机地址，核对主机名与服务名 |
| `http-lifecycle-loopback` | 自建 HTTP 服务在响应头、首块、完整响应或断开后记录实际事件。核对请求和响应的取消原因、错误对象、数据及关闭顺序。完整响应另验客户端性能条目 |
| `http-upgrade-loopback` | 同时授权本次回环 HTTP 来源与 TCP 端点，实际验证 101 和 CONNECT 的 200、403 响应。对照事件顺序、套接字移交、首包字节及无监听时的关闭行为。每例只有一条本机连接 |
| `tls-loopback` | 通过 `https.Agent.createConnection` 连接仅信任本例证书的回环服务。TLS 1.2、1.3 各对照三组 `exportKeyingMaterial` 调用，仅在连接内验证一致性，Android API 31 以下跳过这项检查。另在两端实际握手后检查 Finished 返回类型，不记录数据内容 |

## Android 验证结果

参考端为 macOS arm64 的 Node.js v24.24.0，目标为 Android API 35 模拟器、arm64-v8a、系统引擎 159.0.8154.107。本轮执行 1,506 项行为用例，1,495 项一致，11 项有平台或调度差异。818 项回归基线全部保留，新增 688 项，包括 114 份官方测试、535 项行为契约、35 项集成用例与 4 项平台观察。未发现基线退步、跳过整项、超时或崩溃。以下数字只适用于实际检查的条件。

| 维度 | 实测 |
| --- | --- |
| 公开模块和全局对象 | 58 个模块与 1 组全局对象，58 组入口匹配。`node:sqlite` 仅查注册状态，未加载模块或执行数据库专项 |
| API 结构 | 原生 8,730 条路径，目标存在 8,702 条。结构一致 8,563 条、部分一致 3 条、平台常量值不同 136 条、缺失 28 条。目标另有 85 条 |
| 官方测试 | 715 份文件结果一致。672 份只报告文件完成，43 份另有子项统计，两端各 282 项通过，跳过 1 项 Windows 路径检查 |
| 其他行为 | 678 项行为契约、3 项差分一致。83 项集成中 81 项一致，2 项 TLS Finished 受限。15 项平台观察中 6 项一致、9 项有差异 |
| npm | ms、semver、dayjs、lodash-es 各检查导入、基本调用和组合场景，12 项一致，未计入各包自身测试套件 |
| 全局成员 | 63 个函数或构造器的 729 个成员逐项匹配，其中 604 条有操作断言、125 条只取值。515 个成员有对应的模块路径，仍通过全局入口单独验证。Android 另有 `Buffer.TYPED_ARRAY_SUPPORT` |
| 返回对象 | 21 组探针共 1,079 条。1,058 条结构一致，包括 56 个工厂身份、1,000 个有实际操作的成员和 2 个启动时间访问器。另有 2 项 libuv 指标结构不同，19 项在两端当前对象上均未观察到 |
| 实验流 | 两个模块、别名和工厂共 86 项，其中 70 项有实际操作、16 项为取值或协议。另核对 22 条实例声明，其中 21 条有操作或取值，`SyncShare.bufferSize` 在两端均未提供 |

同一条测试可同时涉及多个 API，实例、全局成员与资料附表的数量不能直接相加。按成员去重后，返回对象上实际核验了 598 个方法、262 个访问器和 140 个值。`priority` 只验锁定版的弃用行为，`loopExit` 只验运行期间的值。

扫描 `test/` 中符合测试命名的 JS、CJS、MJS 文件，排除辅助和夹具目录。控制器为 6,009 份文件生成摘要，并在执行前复核入选的 715 份。复用原始断言，适配公共辅助函数、异步收尾和子项登记。辅助登记不算作 `node:test` 的独立操作证据。入选文件中有 39 份含平台、Intl、终端、加密支持、Inspector 或内存条件。Android 默认会话不报告宿主总内存，未执行超长字符串断言。文件级完成不能证明全部条件分支都执行过。

其中 7 份 MJS 文件只读导入，控制器使用动态导入获取初始绑定，并在严格模式中等待顶层异步断言。实时绑定、循环链接、重导出、`import.meta` 与测试调度另用独立契约验证。

其余 5,294 份按首个未纳入原因归类。网络、端口或证书 1,690 份，目录、进程或专用隔离 1,244 份，执行条件待审阅 1,205 份，额外启动参数 354 份，动态模块路径 52 份，内部接口 293 份，V8 或独立环境 252 份，原生扩展或嵌入 167 份，平台或终端 37 份。完整列表见 `manifest/test-mapping.json`。

另以 `js/test/audit/http2-transport.cjs` 为原生对端，使用两条独占回环端口映射和 `Http2TransportTest.cleartextExchange` 的 `http2PeerPort`、`http2ServicePort` 参数双向请求。核对 131,089 字节正文、重复头、201 状态和尾部字段。独立的系统 TLS 测试验证 h2 协商和 OkHttp 客户端互通。这些网络专项不计入官方文件或上述行为分母。

按当前源码重建测试资源后，独立套件通过 641 项 Android 仪器测试、524 项本机运行库测试、262 项原生回归和 190 项控制器测试。各套件复用了部分脚本，数量不相加。本轮沿用原有的 `node:sqlite` 行为，未运行该模块专项。Web Storage 另用系统存储验证两端各自建档、跨端更新和读回，包含 2,621,450 字节的单个值。

独立 TLS 对端连续三轮验证 TLS 1.3 的完整与恢复握手，每轮还对 TLS、HTTPS 服务的两个协议版本进行 24 次握手检查。关闭监听器时，尚未收到首条请求的连接仍能交付响应，已完成响应且等待复用的连接可以回收。

事件流的早期回环夹具只接受 EOF，曾把客户端主动关闭后的连接复位记为错误。修正后独立复测 48 轮，完整交付恢复消息后的 44 次 EOF 和 4 次复位均由服务端记录，客户端每次都核对两次打开、消息顺序、事件编号与关闭状态。提前断开和超时仍会失败。

四个解压用例在两端逐条比较 640 个输入组合，其中 Gzip 159 组、Deflate 123 组、Zstandard 251 组、Brotli 107 组。484 组输出字节一致，156 组预期错误一致。覆盖整帧、逐字节输入、双段拆分、拼接、原始字典、尾部数据和截断。子项已包含在所属用例中。

## 差异与边界

最初 145 条缺失中有 117 条结构匹配。454 条部分匹配经 28 组独立操作验证，451 条一致。保留的 3 条分别是 `constants.OPENSSL_VERSION_NUMBER`、`crypto.constants.OPENSSL_VERSION_NUMBER` 和 `process.mainModule`。系统 TLS 使用实际提供程序的兼容宏。直接求值时主模块为 `undefined`，CommonJS 文件入口另验实际主模块。

固定追踪的 599 条中，568 条结构一致，未新增缺口。另有 5 个进程字段在对应启动条件下有取值证据，2 个版本宏核对了各端取值。共 575 条有调用、取值或事件样本，其余 24 条只能观察系统能力边界。另有 136 条平台数值差异，来自 68 个常量在 `constants` 与 `os` 或 `fs` 的两处名称，含 46 个错误号、10 个信号、2 个动态加载标志和 10 个文件打开标志。

全量 8,730 条公开路径中，7,066 条有调用、构造、事件或访问器操作，比 818 项基线的 785 条增加 6,281 条，未丢失原有正向证据。其余 1,575 条只核对值或身份，47 条仅核验错误，15 条同时核验错误与值或身份，1 条仅核验警告，26 条只有边界观察。后一类包括 24 条默认缺失和 2 条结构一致的入口。所有路径均已归类，每项对应的操作、运行条件、原生拒绝或平台限制见 `api-review.html` 和 `api-review.csv`。

资料的 9,655 条声明中，6,844 条与默认路径同名。其余 2,811 条按真实接收者和启动条件单列，见 `declarations.md` 和 `declarations.csv`。下表仅统计声明原路径，关联到其他接收者的结果单独列示。

| 声明原路径的证据 | 条数 |
| --- | ---: |
| 实际操作或取值 | 1,450 条操作、408 条取值 |
| 取得工厂实例或触发脚本提供的回调 | 38 条实例、17 条回调 |
| 仅拒绝、平台取值不同或仅结构 | 5 条拒绝、11 条平台取值、2 条结构 |
| 当前接收者在两端均无该字段 | 192 |
| 环境模块名、参数字典和返回值结构 | 110 条模块声明、130 条数据结构 |
| 仅登记模块，未执行 `node:sqlite` 专项 | 95 |
| 仅有关联样本或待取得原路径证据 | 32 条仅关联、321 条待验证 |

321 条待验证中，18 条在返回对象上未观察到，另有 283 条在其他公开路径有对应关系。余下 20 条涉及 `global.gc`、两个 GC 条目字段、五个 Promise 生命周期回调、三项进程权限入口及九个 V8 采样句柄声明。不能从同名方法、其他接收者或类型继承推断这些入口可用。

返回对象的 19 个未观察成员中，6 个为 `asIndexedPairs`、5 个为 `writableAborted`、2 个为已移除的 `Server.connections`，4 个实际位于 `async_hooks` 模块入口。另有 1 个集群共享监听选项和 1 个需实验开关的模块替身方法。独立开关用例验证了 `mock.module`，不改变默认对象的检查结果。

736 项历史基线需复核 78 条。本次审计共复核 138 条，42 条新增正向操作，其中 10 条原来缺失、18 条原来只验证错误、4 条原来只验证错误及取值、10 条原来只借用其他接收者。另有 5 个源码分支各有独立双端样本，分别是 `child_process.fork`、`cluster.fork`、已连接的 `cluster.Worker.disconnect`、默认独立求值的 `repl.start` 与 `REPLServer` 构造器。

本次明确登记 190 条 API 错误路径，按模式及子方法分为 192 组，207 条错误样本记录全部通过。66 组同一模式另有正向操作，其中 32 组的正向样本带有启动参数。60 组在其他模式有正向操作，15 组只验证错误及取值，51 组只验证错误。历史清单中 4 个 Inspector 命名空间改按具体子方法分组，原错误记录仍可查阅。

36 个独立边界样本均实际执行。28 条缺失和 3 条部分匹配与参考端有差异，另外 5 条在对应条件下结果一致。边界样本不重复计入普通行为数，拒绝行为一致不能说明受限操作可以执行。

| 特殊路径 | 复核结果 |
| --- | --- |
| `http.OutgoingMessage.prototype.pipe` 及两条继承路径 | 输出消息、服务端响应 `ServerResponse` 和客户端请求 `ClientRequest` 都没有读取端。Node.js 也会发出 `ERR_STREAM_CANNOT_PIPE`，分别核对了有监听器时的事件与没有监听器时的抛错 |
| `fs.Dir` | 通过 `opendir`、`opendirSync` 和 `fs.promises.opendir` 创建并读取目录。底层构造器需要内部目录句柄，仅传路径不能得到可用目录 |
| `crypto.setEngine` | 只验证了不合法标识的拒绝。系统密码提供程序没有可切换的 OpenSSL ENGINE |
| `process.dlopen` | 只验证禁用扩展时的 `ERR_DLOPEN_DISABLED`。系统沙箱没有 Node-API 原生扩展装载环境 |
| `process.execve` | 只验证 Worker 的 `ERR_WORKER_UNSUPPORTED_OPERATION`。独立脚本会话没有可替换的系统进程映像 |

| 双端实测差异 | 原因 |
| --- | --- |
| 迭代结束时的流动状态 | 正常读完、提前关闭和保留流取消后，原生的 `readableFlowing` 暂为 `false`，Android 已为 `null`。系统会话用 Promise 微任务调度 `nextTick`，无法在同一时刻获知整个微任务队列何时排空。下一次 `process.nextTick` 时均为 `null`。默认销毁式取消后两端均为 `false`，保留流时剩余数据仍可读取 |
| `O_DIRECT` | macOS 参考进程不提供该文件打开标志，Android ARM64 的值为 65536。对照 `constants`、`fs.constants`、`fs/promises.constants` 三个实际位置，按同一平台差异计一次 |
| 引擎启动时间 | Node.js 的 `performance.nodeTiming` 记录 `nodeStart` 与 `v8Start`。Android 没有独立 Node 进程，系统未公开 V8 启动时刻，两者均为 -1，不以脚本开始时间代替 |
| `os.platform()` 与 `os.type()` | 原生返回 darwin、Darwin，目标返回 android、Linux |
| CPU 与内存可见性 | 默认会话未授权宿主数据，CPU 列表和系统内存计数不可见 |
| `process.release` 与版本 | 默认保留 Android 运行库身份。可选发行信息不伪造 `ares`、`modules`、`openssl`、`uv`、`v8`、`zlib` 六个组件或 ABI 版本 |
| Worker 读取父目录 | 原生可读同一工作目录，独立会话默认不继承父会话的文件授权，返回 EACCES。另有显式目录授权模式单独对照读写 |
| VM 端口的对象归属 | 原生父端直接持有目标上下文的对象和方法。Android 父端持有本会话的句柄，实际消息处理对象和方法在目标系统实例内构造，两端的 `instanceof` 结果不同 |
| TLS 1.2 和 1.3 的握手结果 | 两个版本的客户端和服务端都核对了 `getFinished()`、`getPeerFinished()`。未握手时均为 `undefined`，销毁后均为 `null`。已握手时 Node.js 返回 Buffer，Android 系统 TLS 不提供对应数据，调用报告 `ENOTSUP`。客户端的连接通知可能晚于系统握手回执 |
| REPL 历史文件 | 较短内容覆盖原记录时，Node.js 24.24.0 保留了文件尾部，样本写入一个汉字后仍有 22 字节。Android 按更新后的 UTF-8 字节数截为 3 字节，避免残留已删除记录 |

默认结构仍缺失的 28 条路径如下。报告中的 `api-gaps.md` 按完整路径列出各项原因和已验证的执行模式。

| 模块 | 条数 | 原因 |
| --- | ---: | --- |
| `v8` | 16 | [系统引擎](https://developer.android.com/reference/androidx/javascriptengine/JavaScriptIsolate)未公开堆统计、对象查询、堆快照、CPU 和 GC 采样、Promise 生命周期、缓存版本及字符串内部表示。宿主堆上限与终止通知不能提供这些数据。仅包装 Promise 会遗漏隐式任务，还可能改变未处理拒绝及微任务顺序 |
| `worker_threads` | 5 | 单个 Worker 没有可用的 CPU 用量、堆统计、堆快照或 CPU、堆采样器 |
| `process` | 4 | `release.lts`、`release.sourceUrl`、`release.headersUrl` 仅在发行信息兼容模式提供。`noProcessWarnings` 随同名会话选项或脚本的 `--no-warnings` 启动参数提供 |
| `vm` | 1 | `measureMemory` 缺少按上下文归属的内存数据 |
| `constants`、`os` | 2 | Android 无 `SIGINFO`，信号 29 归属 `SIGIO` 和 `SIGPOLL` |

| 已实现的子集 | 适用边界 |
| --- | --- |
| `inspector`、`inspector/promises` | 默认只检查本地会话。授权后可连接父线程或开启回环服务，可识别的 `open`、`waitForDebugger`、`close` 调用通过脚本入口转换。Console 与 Runtime 独立启停，历史消息只在本连接内回放。Network、DOMStorage 在对应实验选项下支持手工事件。没有 V8 原生断点、单步、堆或性能采样能力 |
| `node:cluster`、`child_process.fork` | 在授权的独立脚本会话中支持双向 IPC、角色、事件与主动断开。没有独立系统 PID、跨进程套接字移交或共享监听句柄。子脚本不能从父会话继承宿主目录和命令授权 |
| `process.permission` | 原生只在权限模式下提供查询和撤销。Android 按来源、目录、入口与命令逐次授权，无法用同步的全进程授权表表达。未提供 `has`、`drop`，也不以读写配置字段代替真实撤权 |
| 事件流和 Web Storage | 两项实验入口默认关闭。事件流使用会话的 HTTP 来源授权。会话存储按 isolate 隔离，持久化文件在求值边界同步，默认不传递给 Worker。代理对象的显式不可配置属性和部分混合枚举行为与 Node.js 不同 |
| `net.SocketAddress`、`net.BlockList` | Worker 间按值复制地址，保留循环和重复引用。地址规则在直接父子消息和正常退出时同步，强制终止、消息之间的可见性、同一规则并发改写及跨线程直接路由的持续共享未对齐 |
| `crypto.createMac` | 目前支持 HMAC。核对 `update`、`final`、转换流、编码及重复结束时的错误。底层使用打包的 HMAC 实现，`getMacs` 不列出未提供的算法 |
| HTTP 与 WebSocket | HTTP 协议升级需要可核验目标的显式套接字，CONNECT 请求目标须与已授权端点一致。默认 fetch 通道不交付底层套接字。WebSocket 验证构造参数、子协议、消息转换和关闭参数，不转交自定义 dispatcher、请求头或 URL 凭据 |
| `node:http2` | 支持明文与系统 TLS 的 h2 协商、帧、HPACK、窗口、取消、尾部字段、ALTSVC、ORIGIN 和普通文件响应。用同一安全连接核对 421 后移除来源。文件路径与调用者提供的描述符分别验证偏移、流控和取消。未提供 HTTP/1 自动回退，旧式 priority 调用按锁定版本发出弃用警告 |
| VM 模块与缓存 | 当前会话的内存模块图共享脚本全局对象，包含运行库的 `require`，不能作为新隔离边界。显式链接器不隐式加载项目文件。独立上下文、单模块中断选项及可跨引擎交换的编译缓存仍受限 |
| `node:vm` | `createContext`、`isContext` 在当前会话登记与查询。可识别的 `runInContext`、`runInNewContext` 和 Script 同名方法在独立系统实例执行，脚本入口转换后按顺序返回值或抛错。保留词法绑定，数据属性、循环引用与二进制视图按执行边界同步。父端删除 `var` 属性后，子端写回完全相同的值可能无法识别。超时会销毁该上下文，父会话和其他实例仍可继续。动态生成的调用、同步回调、跨上下文函数与访问器、精确原型身份、代码生成开关、缓存字节码和动态导入钩子仍受限 |
| `vm.compileFunction` | 指定 `parsingContext` 时，可识别的调用在目标系统实例中编译和执行。支持重复调用、闭包、扩展作用域和接收者数据回写。父端只持有可调用句柄，不能传入任意父端函数，动态调用、原型和函数源码仍受限。异步结果按端口交付，无法保持原 Promise 的身份 |
| `node:repl` | 默认使用独立上下文，支持连续声明、上次结果与错误、清理重置和历史文件。终端模式支持调用方提供的流、行内编辑、回显和退出按键。可选择自定义求值器或显式 `useGlobal: true`。全局模式使用本会话的模块和文件授权，支持跨行变量、文件操作和直接 `await` 表达式。全局声明通过会话属性保留，重声明和复杂词法作用域与原生 REPL 仍有差异。独立上下文不注入父端宿主接口，不能直接返回函数或 Promise，遇到未结算 Promise 会明确报告不能传递并继续处理后续输入。不提供真实终端信号与完整顶层等待 |
| 路径与源码映射 | `matchesGlob` 分段处理路径、隐藏条目、递归目录和 Windows 盘符。复杂嵌套模式仍受通配符解析器影响。`SourceMap` 支持分区偏移和无源片段，直接构造保留源名称。调用栈中引擎未公开的脚本编号和精确位置仍可能缺失 |
| `node:v8` | 序列化子集按 Node.js 24 的格式版本 15 对照，覆盖循环引用、集合、基础类型、二进制视图、覆写宿主对象回调与克隆错误。可由回调写入共享缓冲区编号，原生与 Android 在本次样本中都拒绝直接读回该引用。`startupSnapshot` 按普通启动状态查询和拒绝注册。未覆盖可调整缓冲区、WebAssembly 模块、任意宿主对象和完整历史格式，不提供快照构建、堆快照与引擎计数 |
| 脚本覆盖率 | `coverageDirectory` 只接受内存卷或宿主可写授权目录。启用后为实际加载的 CommonJS 和 ES 模块记录顶层、函数和部分分支命中，`takeCoverage()` 写出增量，`stopCoverage()` 停止采集。未开启时按原生空闲状态调用。设备还验证了主动停止、退出落盘和写失败恢复。计数基于加载器改写后的可执行脚本，不包括 JIT、原生代码、动态求值或含 `with` 的动态作用域。强制关闭不保证最后一次落盘 |
| `node:wasi` | 使用实际 WebAssembly 命令和反应器验证 preview1 与 unstable。支持参数、环境、标准流、退出、实时时钟和单调时钟，输入未到达或系统随机池不足可返回 AGAIN。不提供宿主文件描述符、套接字、CPU 时钟、进程信号或阻塞轮询 |
| WASI 目录 | `preopens` 仅映射会话私有内存卷。支持文件读写与定位、扩容、目录枚举、创建、改名、删除、卷内硬链接和相对软链接、时间和权限缩减。描述符按 WASI 实例隔离，关闭不删除卷内文件。不映射已授权的宿主磁盘。通过普通 `node:fs` 删除仍在 WASI 中打开的文件时，底层内存卷可能提前重用 inode |
| WASI 持久化 | 内存卷没有内核文件缓存策略，`fd_advise` 无对应操作。没有可落盘的数据或元数据，`fd_datasync` 和 `fd_sync` 不能保证持久化。三项均不授予对应权限 |
| `node:zlib` | 传统入口与迭代入口共用延迟加载的编解码器。Brotli 和 Zstandard 原始字典均验证正确解码、缺少字典与错误字典。Zstandard 字典解码按帧处理，未知长度按实际需要扩容。部分编码设置、刷新分块、压缩比和线程调度仍有差异 |
| `SubtleCrypto.supports` | 两端都校验静态入口和参数。返回值表示本运行库可用的操作，不保证算法集合、曲线、标签长度和导入格式与参考进程一致。用例分别核验支持查询和真实操作 |
| `perf_hooks` | 用合成采样核对直方图快照、分位数与密度估计。异步计算仍在当前实例执行。已订阅的 DNS、TCP、HTTP 和 HTTP/2 计时来自查询、连接与协议收发，时间包含宿主端口调度。未观察到的帧和首字节不补时间。按脚本求值与端口回包观察事件循环，系统不提供 GC、QUIC 和 `uvMetricsInfo`、`uvMetricsInfoBigInt` 原生计数 |
| 网络性能样本 | 回环验证 `resolve4` 的 `queryA`、主动明文 TCP 和收到 HTTP 响应头为止的客户端条目。服务端 HTTP 与 HTTP/2 以 `duplexPair` 承载真实协议数据。记录只交付给观察器，不进入可回放的全局时间线。未测量外网、UDP、TLS 握手或整段下载耗时 |
| `node:module` | 支持实例加载、父子关系、预加载、同步钩子和虚拟模块。`register()` 在独立 Worker 中初始化异步钩子，后续 `import()` 等待就绪并接收初始化错误。同步 `require()` 和 `import.meta.resolve()` 不等待异步钩子。内存卷的钩子依赖取登记时的快照，不跨 Worker 转移端口。全局安装目录、完整导入属性和部分缓存时序尚未覆盖 |
| 编译缓存 | `vm.Script.createCachedData()` 和 `produceCachedData` 返回当前会话的解析缓存标识。复用时按标识及源码查找已解析的语法树和声明，再由系统引擎执行。跨会话、修改标识或源码不符时回退重新解析并标记 `cachedDataRejected`。系统引擎没有公开 V8 字节码，格式不能和原生 Node.js 互换。`enableCompileCache()` 返回禁用状态，`getCompileCacheDir()` 没有目录，`flushCompileCache()` 不落盘。按 Node.js 禁用缓存时的结果对照 |
| 模块解析 | `findPackageJSON` 区分包名、目录 URL 和普通文件，验证包自引用、作用域包及清单缺失。带 `type: 'json'` 的 `data:` 模块支持静态和动态导入、重导出及加载钩子。相同 URL 和类型共享缓存，片段不同的地址分别求值 |
| 二进制与类型 | `buffer.constants.MAX_LENGTH` 表示当前架构的长度校验上限，实际分配仍受引擎和设备内存影响。`util.types.isProxy` 只识别当前会话安装代理跟踪后创建的对象。Promise 和迭代器检测不触发 then 或 next，修改或借用内建原型仍可能影响识别 |
| TypeScript 模块 | 从 APK 资源或目录导入 `.ts`、`.cts`、`.mts`，加载时按语法树擦除类型，保留行列和字节位置。不推断后缀或重写 `.js`，按真实路径拒绝在 node_modules 内擦除。不会自动转换枚举或读取 tsconfig，不支持 JSX |
| `module.stripTypeScriptTypes` | 默认 `strip` 不读取转换器。显式 `mode: 'transform'` 按需加载与 Node.js 24.24.0 同版本的 Amaro 1.1.11，支持枚举、命名空间、参数属性、`sourceUrl` 和内联 `sourceMap`。系统引擎需支持命名 ArrayBuffer 和 WASM 编译。首次转换需经可识别的调用点，动态代码或无法改写的同步回调若首次调用会收到 `ERR_SYNC_CALL_UNSUPPORTED`。初始化后可直接同步调用 |
| 测试运行器 | `node:test.run` 默认及 `isolation: 'process'` 按文件创建独立系统会话，支持并发、显式文件和自动发现。各文件的输出和用例结果在结束后按输入顺序交付，顶层异常或非零退出计作该文件失败。取消或关闭父会话会回收子会话。`isolation: 'none'` 使用当前会话串行执行 |
| 测试隔离范围 | 独立会话只获得私有内存卷和选取的源码快照。导入项目和内存卷会解析静态模块依赖，未导入项目的授权目录只取工作目录内的普通入口和静态相对依赖。子会话不继承宿主函数、文件、网络或命令权限，写入不回传。没有独立系统进程，动态拼接的依赖、实时事件传输、监视和测试运行器的原生覆盖率开关仍受限 |
| `node:test` | 支持函数、方法、访问器、属性和计时器替身，按测试清理。测试上下文区分宽松与严格断言，支持检查模拟函数的调用次数和指定次序的参数。部分替换全局定时器时，已解构的 Promise 计时器和间接调用仍可能使用模拟时钟。Symbol 方法恢复原始描述符，未复现参考版本遗留失效代理的行为 |
| 测试快照 | 支持内容与文件快照，按 `--test-update-snapshots` 生成。只解析字面量赋值。内存卷同步执行，授权目录的断言在测试结束前等待异步读写，无法保证同步捕获文件错误 |
| Worker 标准流 | 父子会话使用独立的二进制通道传递标准输入、输出和错误输出。子端写回调不代表父端已消费全部数据，高负载下的背压和回调时点可能不同 |
| Worker 性能 | `worker.performance.eventLoopUtilization()` 按子会话自己的求值和端口活动累计，父端在启动、消息及标准流通知时接收快照，支持区间差值。启动前和退出后归零，长时间没有通知或持续忙循环时读到上次快照。不能作为原生线程 CPU 计量 |
| Worker 入口与消息 | 支持以 JavaScript `data:` URL 对象加载 ES 模块、顶层等待和嵌套数据模块。按引用关系复制消息内的内存 Blob 和 File，保留内容、类型、文件名和修改时间。包含文件片段的 Blob 仍拒绝跨会话传递。系统会话的全局 `require` 与原生 ESM 的全局环境不同 |
| `node:test/reporters` | dot、tap、junit、spec、lcov 使用同一组事件对照。覆盖无颜色输出、层级、失败、跳过和覆盖率样本，未覆盖终端宽度变化、颜色及所有异常格式 |
| 消息与广播 | 同一会话支持不可克隆标记、端口转移与排队消息交接。同一根会话的线程可通过 `postMessageToThread` 直接发送数据，独立 Worker 间没有共享广播通道或端口转移。引擎不提供 V8 分区上限，Worker 的资源限制对象为空 |
| VM 端口迁移 | `moveMessagePortToContext` 支持将当前会话 MessageChannel 的一端移入指定 VM，保留待收消息。验证显式启动、双向回包、嵌套端口、关闭和 Promise 等待期间继续收发。跨实例按值复制，不能直接共享函数、宿主对象或 SharedArrayBuffer |
| 控制台与进程 | 支持按流配置输出、警告排队和全局绑定。`console.table` 支持数组、对象、Map 和 Set，系统无法无损读取已有迭代器的位置，不消费迭代器进行预览。控制台仍接受只实现 write 的对象。异步资源类别编号来自构建时的 Node.js，不保证产生所有原生事件 |
| 进程启动条件 | `useNodeReleaseMetadata` 开启后对照 `release.lts`、`sourceUrl` 和 `headersUrl`。独立脚本命令验证 `--no-warnings` 下的 `noProcessWarnings`、警告事件和 CommonJS 入口的 `mainModule`。Android 直接求值保留值为 `undefined` 的自有键，而 Node.js 的 `-e` 和 ESM 入口可没有这个键 |
| Web 接口 | 支持 Web Crypto 的构造器与接收者检查。流的检查输出由实际读写状态推导，无法同步读取任意 Promise 状态或还原引擎内部错误栈 |
| 流与文件 | 支持流、目录和日志的释放协议。批量迭代按 Node.js 默认启动方式返回缺少实验开关的错误。目录正向释放和带缓存日志销毁用内存卷复测 |
| 目录句柄 | 通过 `opendir`、`opendirSync` 或 Promise 入口获得 `Dir`，验证回调、分批读取、递归、迭代和关闭时的并发错误。内存卷使用卷内游标，授权目录在打开时取快照，后续并发更改的可见性不同。公开构造器无法直接把路径变成可用句柄 |
| 文件监听 | 内存卷和授权目录均验证异步迭代、过滤、`maxQueue`、`overflow`、取消和释放。`watchFile` 按路径共享轮询，引用计数由 `StatWatcher` 持有。宿主监听通过端口注册，打开失败由事件异步交付。同一写入可能合并或触发多次系统通知 |
| 文件回调 | 验证空路径、预先取消、访问模式、描述符读写和回调参数。`readFile` 支持调用方提供缓冲区或工厂，先取得本次读取的字节再复制到指定视图。使用部分读过的描述符时，工厂收到的长度由剩余数据决定 |
| 自定义文件流 | `options.fs` 支持调用方的打开、读写、向量写入、同步和关闭回调。仅提供 `writev` 时单块写入也交给该回调，短写重试位置按实际写入字节数推进。此处与 Node.js 24.24.0 单块报错及部分异步重试位置不同 |
| 跨线程锁 | `navigator.locks` 与 `worker_threads.locks` 指向同一管理器，按根会话协调竞争，查询只返回当前线程的记录。同步回调抛错仍释放锁，不复现参考版本残留持锁的情况 |
| 共享环境变量 | `SHARE_ENV` 只共享脚本变量，普通 Worker 仍持有私有副本。宿主在消息和退出边界同步修改及删除，不读取 Android 进程环境。同步忙循环无法保证即时可见 |
| 系统信息 | `Navigator` 默认采用 Android 身份，语言来自引擎。文本解码器检查结果没有原生 ICU 句柄 |

异步存储在可识别的 `await` 和内建 Promise 回调处保存与还原上下文。直接等待 thenable 时核对访问次数、接收者和抛错时序。跨文件间接调用、动态代码、异步迭代和 Promise 组合器内部调度仍有差异。性能观察器采用微任务调度，缺少引擎垃圾回收事件。默认会话没有终端，`sea` 遵循普通进程的资源访问错误语义。
