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

本次归档保留三份原始报告。763 项用于本轮回归，736 项用于复核历史错误和受限分支，611 项固定最初 599 条结构缺口。在归档根目录可运行以下命令离线复算 API 审计和错误分支报告。将 `PROJECT` 指向仓库根目录。

```sh
node "$PROJECT/js/compat/audit.mjs" --report reports/compatibility.json \
  --baseline previous763.json --gap-baseline previous611.json \
  --audit-baseline previous736.json --out recalculated
```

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
| `error-branches.json`、`error-branches.md` | 按路径、模式及子方法列出明确登记的错误样本、同模式与其他模式的成功证据、启动参数和未对齐原因。一个用例可能核验多条路径，一条路径也可能出现在不同模式中 |
| `api-boundaries.json`、`manifest/boundary-plan.json` | 记录原生和设备侧的能力、参数拒绝、终止状态及运行条件。边界观察独立保存，不计入行为用例和 JUnit 分母 |
| `structure-evidence.json` | 对照属性读取、描述符、签名与原型操作。结构证据独立计数，静态关联和签名一致不算行为通过 |
| `junit.xml` | 自动检查结果。平台受限以 skipped 表示，JSON 中保留实际执行值和原因 |

控制器通过 `js/compat/protocol.mjs` 校验唯一 ID、相对路径、脚本、附件、参数、环境和超时。适配器负责初始化、执行、重置和释放，批量传输仍须隔离每例并按顺序返回结果。比较返回类型和值、标准输出、错误输出、退出码和错误字段。其他平台可以复用协议，本次只验证原生 Node.js 和 Android。

Android 运行器每批最多发送 128 条记录，每批单独连接系统沙箱。设备明确报告超时、引擎退出或运行器错误时结束当前批次，保留当前失败，只向下一批发送尚未开始的用例。不同批次的设备和引擎信息须一致。分批不改变用例总数、单项时限和失败判定。

ADB 传输中断或输出不完整时，控制端会尽量读回已写入的完整行，在 `android/interrupted/` 单独保存已确认结果、最后一个开始但未确认结束的用例和其余待确认 ID。此时命令失败，状态不明的用例不会自动重跑或记成通过。

原生端按可用处理器和内存分配进程，每例另建临时工作目录。临时目录不限制进程权限，只有子进程拒绝用例启用 Node 权限模式。Android 每例新开会话，文件用例只授权当次临时目录，内存卷附件直接写入卷。网络专项只授权本次 127.0.0.1 回环端点。用例结束释放会话与临时文件。

`npm --prefix js run test:native` 的普通共享契约也按独立进程执行，防止计时器替身、异步钩子和资源时间线污染后续用例。报告将正向调用、取值或事件、仅错误分支和借用其他接收者的调用分开统计。TTY 的十条继承方法除在未连接的 Socket 上借用外，另在两端的独立伪终端上实际收发数据。

| 专项模式 | 实际验证范围 |
| --- | --- |
| Inspector 实验开关 | 网络与存储通知分别依赖 `--experimental-network-inspection` 和 `--experimental-storage-inspection`。脚本注册的内存资源另需 `--experimental-inspector-network-resource`。核对 UTF-8 字节位置、连续读取和关闭，默认仅收到警告。736 项与 763 项历史报告将此警告标为事件，不能作为 `NetworkResources.put` 成功的证据 |
| `worker-inspector` | 宿主使用 `allowWorkerInspector` 逐个批准根会话的直接子 Worker。回调与 Promise 两种会话都验证了在父环境中求值、收发事件、断开和重连。拒绝、跨根隔离、内部加载器及孙线程另做设备测试 |
| `inspector-loopback` | 宿主指定 `inspectorLoopbackPort`，脚本调用 `open` 后只在 127.0.0.1 监听，0 代表动态端口。通过 WebSocket 恢复等待中的脚本，验证对象检查和端点释放。能访问端点的本机客户端具有当前会话的求值权限，仅适用于可信调试环境 |
| `fork` | 只开放测试脚本的 `ScriptCommand(ipc = true)`。核对 JSON、高级序列化、子脚本收发消息、断开、退出前尾帧和集群状态。拒绝 IPC 后不能启动系统命令 |
| `no-warnings` | `SessionOptions(noProcessWarnings = true)` 关闭默认输出，保留警告事件。核对 Worker 默认继承及显式覆盖，公开的 `execArgv` 被修改后不影响已保存的启动参数 |
| `pty` | 两端各新建一对伪终端。Android 显式设置 `SessionOptions(pseudoTerminal = true)` 后，`node:tty` 使用逻辑编号 65536 和 65537 访问本会话的主从端，不接入宿主标准流，也不启动命令。验证双向收发、暂停、恢复、管道组合、结束与取消写入 |
| `script-command` | 分别核对 `spawn`、`ChildProcess.prototype.spawn` 以及 `exec`、`execFile` 的回调与 Promise 版本，检查输出、退出和关闭顺序。Android 按完整参数匹配固定测试脚本，`exec` 请求交给独立脚本会话，不向脚本授予通用 shell 执行权 |
| `app-process-cpu`、`app-main-thread-cpu` | `process.cpuUsage` 对应 Node.js 参考进程与 Android 宿主应用进程。`threadCpuUsage` 对应 Node.js 脚本线程与 Android 宿主应用主线程。检查各自以微秒计的快照和差值关系，不能用作系统沙箱线程计量 |
| `websocket-loopback` | 对照连接状态、协议、文本与二进制消息、待发送字节数和正常关闭。大帧和连续消息另在设备专项验证 |
| `http-upgrade-loopback` | 同时授权本次回环 HTTP 来源与 TCP 端点，实际验证 101 和 CONNECT 的 200、403 响应。对照事件顺序、套接字移交、首包字节及无监听时的关闭行为。每例只有一条本机连接 |
| `tls-loopback` | 通过 `https.Agent.createConnection` 连接仅信任本例证书的回环服务。TLS 1.2、1.3 各对照三组 `exportKeyingMaterial` 调用，仅在连接内验证一致性，Android API 31 以下跳过这项检查。另在两端实际握手后检查 Finished 返回类型，不记录数据内容 |

## Android 验证结果

参考端为 macOS arm64，目标为 Android API 35、arm64-v8a、系统引擎 159.0.8154.107。共执行 818 项，810 项一致，8 项平台受限。相较 763 项基线新增 55 项，包括 15 份官方测试、27 项行为契约和 13 项集成对照，全部通过。未删除原有用例，未发现回归。以下结果仅适用于所列样本。

| 维度 | 实测 |
| --- | --- |
| 公开模块和全局对象 | 58 个模块与 1 组全局对象，58 组入口匹配，`node:sqlite` 仅查注册状态，不加载数据库 |
| API 结构 | 原生 8,730 条，目标存在 8,700 条。其中 8,561 条结构一致、3 条部分一致、136 条平台常量受限。缺失 30 条，目标另有 624 条 |
| 官方测试 | 601 个文件通过双端对照。32 个文件另有子项计数，双方各通过 238 项、跳过 1 个 Windows 路径子项 |
| 其他行为 | 143 项契约、3 项差分一致。48 项集成中 46 项一致，2 项 TLS Finished 受限。11 项平台用例中 5 项一致，6 项受限 |
| npm | ms、semver、dayjs、lodash-es 各检查导入、基本调用和组合场景，12 项一致，未计入各包自身测试套件 |

扫描 `test/` 中符合测试命名的 JS、CJS、MJS 文件，排除辅助和夹具目录。发现 6,009 份，逐份核对纳入文件摘要，沿用原断言，适配公共辅助函数、异步收尾和子项登记。辅助登记不计作 `node:test` 实现证据，该模块另有契约验证。35 个文件含条件分支，涵盖 Windows、Intl、终端、加密模块、Inspector 与可用内存。Android 默认会话不报告宿主总内存，未进入超长字符串断言。Inspector 先用本地会话执行表达式确认可用。

其中 7 份 MJS 文件只读导入，控制器使用动态导入获取初始绑定，并在严格模式中等待顶层异步断言。它们不能证明实时绑定、循环链接、重导出、`import.meta` 或测试并发调度与原生等价。

其余 5,408 份按首个原因归类，涉及网络、端口或证书 1,696 份，待审阅 1,246 份，目录、进程或隔离权限 1,251 份，启动参数 398 份，引擎或独立环境 268 份，内部接口 293 份，原生扩展或嵌入 167 份，动态模块路径 52 份，平台或终端 37 份。文件通过率不能推导出整个 Node.js 的行为兼容率。

另以 `js/test/audit/http2-transport.cjs` 为原生对端，使用两条独占回环端口映射和 `Http2TransportTest.cleartextExchange` 的 `http2PeerPort`、`http2ServicePort` 参数双向请求。核对 131,089 字节正文、重复头、201 状态和尾部字段。独立的系统 TLS 测试验证 h2 协商和 OkHttp 客户端互通。这些网络专项不计入官方文件或上述行为分母。

本轮另通过 581 项 Android 仪器测试、436 项本机运行库测试、250 项原生回归和 98 项控制器测试。各套件有复用的脚本，结果不相加。本轮未运行数据库专项。

首次整批执行中，8 条用例连续超时，系统沙箱随后退出，剩余脚本复用失效连接。归档中的 `verification/interrupted-run.json` 保留当次结果。改为独立分批后，使用原单项时限重新执行完整清单，受影响的 184 条行为和边界记录全部得到双端结果，其中 149 条一致、35 条为已知平台差异。另用单独用例验证超时会留下失败记录，下一批可以正常执行。

## 差异与边界

起始报告中的 145 条缺失已有 115 条结构匹配，454 条部分匹配经 28 组独立操作验证，451 条一致。其余 3 条涉及 `constants.OPENSSL_VERSION_NUMBER`、`crypto.constants.OPENSSL_VERSION_NUMBER` 与直接求值时的 `process.mainModule`。系统 TLS 保留实际提供程序的兼容宏。Android 直接求值时该入口值为 `undefined`，CommonJS 文件入口登记主模块。

固定的 599 条路径中，566 条已匹配的路径各有明确的调用、取值或事件样本。另有 5 条进程字段只在对应启动条件下对齐。这 571 条包含特定模式和生命周期样本，不代表所有行为都已兼容。其余 28 条没有通过的正常行为样本。

全量分支复核单独按 8,730 条公开路径分类。具有明确正向操作证据的路径从 763 项基线中的 711 条增至 785 条。另有 59 条只核对值或身份，4 条仅验证错误，1 条验证错误和身份，7,881 条没有明确的操作证据。未核验不等同于缺失。

736 项基线中需复核的 78 条包括 38 条缺失、3 条部分匹配、19 条仅错误、5 条只验证了错误及取值、10 条仅借用和 3 条历史拒绝分支。此次另查出两条继承的只写 `pipe`，共复核 80 条。

其中 40 条新增了正向操作证据，包含 8 条补充导出的路径、原来仅错误的 18 条、错误及取值的 4 条和仅借用的 10 条。另从源码发现的 5 个分支单列复核，均有双端通过的专用样本，分别是 `child_process.fork`、`cluster.fork`、已连接的 `cluster.Worker.disconnect`、默认独立求值的 `repl.start` 与 `REPLServer` 构造器。

763 项基线中的 55 条错误路径全部保留。原来有 15 条在相同模式下验证了成功操作，本次增至 22 条。新增的 7 条均在链接授权目录中实际访问了文件，覆盖 `access`、`lstat`、`open`、`readdir`、`realpath`、`stat` 的 Promise 入口和 `statSync`。另有 31 条只在其他模式验证了成功操作，2 条没有正常调用，分别为直接构造 `fs.Dir` 和读取只写的 `OutgoingMessage`。

本次共有 64 个 API 明确登记错误分支，其中 59 个另有成功操作。其余 5 个是下表的三个只写入口、`fs.Dir` 和 `crypto.setEngine`。按模式和子方法分为 66 组，72 条错误样本记录全部通过。

27 组有同模式成功样本，其中 Inspector 的 4 组还需要实验开关。34 组只在其他模式验证了成功操作，包括 8 组文件操作、1 组包清单查找、9 组 WebSocket、8 组脚本命令和 IPC、2 组宿主计数、2 组 TLS 和 4 组 Inspector。

36 个边界用例分别观测了 30 条缺失、3 条部分匹配和 3 条历史拒绝分支。前 33 条结果存在差异，后 3 条在各自的拒绝条件下相同。原生端另以固定表达式验证 VM 编译缓存可在内存中往返，使用无效参数验证 `setFlagsFromString` 的类型错误。没有采集堆内容或修改启动标志。边界、结构与行为可以对应同一条路径，不能相加。

| 特殊路径 | 复核结果 |
| --- | --- |
| `http.OutgoingMessage.prototype.pipe` 及两条继承路径 | 输出消息、服务端响应 `ServerResponse` 和客户端请求 `ClientRequest` 都没有读取端。Node.js 也会发出 `ERR_STREAM_CANNOT_PIPE`，分别核对了有监听器时的事件与没有监听器时的抛错 |
| `fs.Dir` | 通过 `opendir`、`opendirSync` 和 `fs.promises.opendir` 创建并读取目录。底层构造器需要内部目录句柄，仅传路径不能得到可用目录 |
| `crypto.setEngine` | 只验证了不合法标识的拒绝。系统密码提供程序没有可切换的 OpenSSL ENGINE |
| `process.dlopen` | 只验证禁用扩展时的 `ERR_DLOPEN_DISABLED`。系统沙箱没有 Node-API 原生扩展装载环境 |
| `process.execve` | 只验证 Worker 的 `ERR_WORKER_UNSUPPORTED_OPERATION`。独立脚本会话没有可替换的系统进程映像 |

| 双端实测差异 | 原因 |
| --- | --- |
| `os.platform()` 与 `os.type()` | 原生返回 darwin、Darwin，目标返回 android、Linux |
| CPU 与内存可见性 | 默认会话未授权宿主数据，CPU 列表和系统内存计数不可见 |
| `process.release` 与版本 | 默认保留 Android 运行库身份，未开启 Node.js 发行信息兼容选项 |
| Worker 读取父目录 | 原生可读同一工作目录，独立会话没有继承父会话的文件授权，返回 EACCES |
| VM 端口的对象归属 | 原生父端直接持有目标上下文的对象和方法。Android 父端持有本会话的句柄，实际消息处理对象和方法在目标系统实例内构造，两端的 `instanceof` 结果不同 |
| TLS 1.2 和 1.3 的握手结果 | 两个版本的客户端和服务端都核对了 `getFinished()`、`getPeerFinished()`。未握手时均为 `undefined`，销毁后均为 `null`。已握手时 Node.js 返回 Buffer，Android 系统 TLS 不提供对应数据，调用报告 `ENOTSUP`。客户端的连接通知可能晚于系统握手回执 |
| REPL 历史文件 | 较短内容覆盖原记录时，Node.js 24.24.0 保留了文件尾部，样本写入一个汉字后仍有 22 字节。Android 按更新后的 UTF-8 字节数截为 3 字节，避免残留已删除记录 |

默认结构仍缺失的 30 条路径如下。报告中的 `api-gaps.md` 按完整路径列出各项原因和已验证的执行模式。

| 模块 | 条数 | 原因 |
| --- | ---: | --- |
| `v8` | 17 | [系统引擎](https://developer.android.com/reference/androidx/javascriptengine/JavaScriptIsolate)未公开堆统计、对象查询、堆快照、CPU 和 GC 采样、Promise 生命周期、启动标志、缓存版本及字符串内部表示。宿主堆上限与终止通知不能提供这些数据。仅包装 Promise 会遗漏隐式任务，还可能改变未处理拒绝及微任务顺序 |
| `worker_threads` | 5 | 单个 Worker 没有可用的 CPU 用量、堆统计、堆快照或 CPU、堆采样器 |
| `process` | 4 | `release.lts`、`release.sourceUrl`、`release.headersUrl` 仅在发行信息兼容模式提供。`noProcessWarnings` 随同名会话选项或脚本的 `--no-warnings` 启动参数提供 |
| `vm` | 2 | 无法导出 `Script.createCachedData` 所需的字节码，`measureMemory` 缺少按上下文归属的内存数据 |
| `constants`、`os` | 2 | Android 无 `SIGINFO`，信号 29 归属 `SIGIO` 和 `SIGPOLL` |

| 已实现的子集 | 适用边界 |
| --- | --- |
| `inspector`、`inspector/promises` | 默认只检查本地会话。授权后可连接父线程或开启回环服务，可识别的 `open`、`waitForDebugger`、`close` 调用通过脚本入口转换。Console 与 Runtime 独立启停，历史消息只在本连接内回放。Network、DOMStorage 在对应实验选项下支持手工事件。没有 V8 原生断点、单步、堆或性能采样能力 |
| `node:cluster`、`child_process.fork` | 在授权的独立脚本会话中支持双向 IPC、角色、事件与主动断开。没有独立系统 PID、跨进程套接字移交或共享监听句柄。子脚本不能从父会话继承宿主目录和命令授权 |
| HTTP 与 WebSocket | HTTP 协议升级需要可核验目标的显式套接字，CONNECT 请求目标须与已授权端点一致。默认 fetch 通道不交付底层套接字。WebSocket 验证构造参数、子协议、消息转换和关闭参数，不转交自定义 dispatcher、请求头或 URL 凭据 |
| `node:http2` | 支持明文与系统 TLS 的 h2 协商、双工流握手、帧、HPACK、并发流、窗口、取消和尾部字段。实际网络只使用已授权套接字。未覆盖 HTTP/1 自动回退、完整优先级调度、ORIGIN、ALTSVC 和文件响应 |
| `node:vm` | `createContext`、`isContext` 在当前会话登记与查询。可识别的 `runInContext`、`runInNewContext` 和 Script 同名方法在独立系统实例执行，脚本入口转换后按顺序返回值或抛错。保留词法绑定，数据属性、循环引用与二进制视图按执行边界同步。父端删除 `var` 属性后，子端写回完全相同的值可能无法识别。超时会销毁该上下文，父会话和其他实例仍可继续。动态生成的调用、同步回调、跨上下文函数与访问器、精确原型身份、代码生成开关、缓存字节码和动态导入钩子仍受限 |
| `vm.compileFunction` | 指定 `parsingContext` 时，可识别的调用在目标系统实例中编译和执行。支持重复调用、闭包、扩展作用域和接收者数据回写。父端只持有可调用句柄，不能传入任意父端函数，动态调用、原型和函数源码仍受限。异步结果按端口交付，无法保持原 Promise 的身份 |
| `node:repl` | 默认使用独立上下文，支持连续声明、上次结果与错误、清理重置和历史文件。终端模式支持调用方提供的流、行内编辑、回显和退出按键。可选择自定义求值器或显式 `useGlobal: true`。全局模式使用本会话的模块和文件授权，支持跨行变量、文件操作和直接 `await` 表达式。全局声明通过会话属性保留，重声明和复杂词法作用域与原生 REPL 仍有差异。独立上下文不注入父端宿主接口，不能直接返回函数或 Promise，遇到未结算 Promise 会明确报告不能传递并继续处理后续输入。不提供真实终端信号与完整顶层等待 |
| 路径与源码映射 | `matchesGlob` 分段处理路径、隐藏条目、递归目录和 Windows 盘符。复杂嵌套模式仍受通配符解析器影响。`SourceMap` 支持分区偏移和无源片段，直接构造保留源名称。调用栈中引擎未公开的脚本编号和精确位置仍可能缺失 |
| `node:v8` | 序列化子集按 Node.js 24 的格式版本 15 对照，覆盖循环引用、集合、基础类型和二进制视图。`startupSnapshot` 按普通启动状态查询和拒绝注册。未覆盖共享或可调整缓冲区、WebAssembly 模块、原生宿主对象和完整历史格式，不提供快照构建、堆快照与引擎计数 |
| 脚本覆盖率 | `coverageDirectory` 只接受内存卷或宿主可写授权目录。启用后为实际加载的 CommonJS 和 ES 模块记录顶层、函数和部分分支命中，`takeCoverage()` 写出增量，`stopCoverage()` 停止采集。未开启时按原生空闲状态调用。设备还验证了主动停止、退出落盘和写失败恢复。计数基于加载器改写后的可执行脚本，不包括 JIT、原生代码、动态求值或含 `with` 的动态作用域。强制关闭不保证最后一次落盘 |
| `node:wasi` | 使用实际 WebAssembly 命令和反应器验证 preview1 与 unstable。支持参数、环境、标准流、退出、实时时钟和单调时钟，输入未到达或系统随机池不足可返回 AGAIN。不提供宿主文件描述符、套接字、CPU 时钟、进程信号或阻塞轮询 |
| WASI 目录 | `preopens` 仅映射会话私有内存卷。支持文件读写与定位、扩容、目录枚举、创建、改名、删除、卷内硬链接和相对软链接、时间和权限缩减。描述符按 WASI 实例隔离，关闭不删除卷内文件。不映射已授权的宿主磁盘。通过普通 `node:fs` 删除仍在 WASI 中打开的文件时，底层内存卷可能提前重用 inode |
| WASI 持久化 | 内存卷没有内核文件缓存策略，`fd_advise` 无对应操作。没有可落盘的数据或元数据，`fd_datasync` 和 `fd_sync` 不能保证持久化。三项均不授予对应权限 |
| `node:zlib` | 按压缩格式共享 Transform 生命周期，校验构造选项并按需加载编解码器。部分字典、Brotli 和 Zstandard 参数及底层异步调用与原生绑定仍有差异 |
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

异步存储可恢复显式使用 `async_hooks` 或 `AsyncLocalStorage` 且直接读取 `getStore()` 的部分块体异步函数。涉及 `super`、`arguments`、`new.target`、`eval`、`var`、异步迭代等语义时保留原函数，跨等待点的上下文可能丢失。间接调用、任意 Promise 回调与微任务顺序仍有差异。性能观察器采用微任务调度，缺少引擎垃圾回收事件。默认会话没有终端，`sea` 遵循普通进程的资源访问错误语义。
