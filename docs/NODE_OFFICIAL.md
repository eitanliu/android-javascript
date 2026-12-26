# Node.js 官方兼容性验证

以项目锁定的 Node.js v24.24.0 为参考端。同一份用例在原生进程和 Android 系统 JavaScriptEngine 各执行一次。Node.js、官方源码和类型工具只用于开发与验证，不进入运行库。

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
| `api-boundaries.json`、`manifest/boundary-plan.json` | 记录原生和设备侧的能力、参数拒绝、终止状态及运行条件。边界观察独立保存，不计入行为用例和 JUnit 分母 |
| `structure-evidence.json` | 对照属性读取、描述符、签名与原型操作。结构证据独立计数，静态关联和签名一致不算行为通过 |
| `junit.xml` | 自动检查结果。平台受限以 skipped 表示，JSON 中保留实际执行值和原因 |

控制器通过 `js/compat/protocol.mjs` 校验唯一 ID、相对路径、脚本、附件、参数、环境和超时。适配器负责初始化、执行、重置和释放，批量传输仍须隔离每例并按顺序返回结果。比较返回类型和值、标准输出、错误输出、退出码和错误字段。其他平台可以复用协议，本次只验证原生 Node.js 和 Android。

原生端按可用处理器和内存分配进程，每例另建临时工作目录。临时目录不限制进程权限，只有子进程拒绝用例启用 Node 权限模式。Android 每例新开会话，文件用例只授权当次临时目录，内存卷附件直接写入卷。网络专项只授权本次 127.0.0.1 回环端点。用例结束释放会话与临时文件。

`npm --prefix js run test:native` 的普通共享契约也按独立进程执行，防止计时器替身、异步钩子和资源时间线污染后续用例。报告将正向调用、取值或事件、仅错误分支和借用其他接收者的调用分开统计。TTY 的十条继承方法除在未连接的 Socket 上借用外，另在两端的独立伪终端上实际收发数据。

| 专项模式 | 实际验证范围 |
| --- | --- |
| `pty` | 两端各新建一对伪终端。Android 显式设置 `SessionOptions(pseudoTerminal = true)` 后，`node:tty` 使用逻辑编号 65536 和 65537 访问本会话的主从端，不接入宿主标准流，也不启动命令。验证双向收发、暂停、恢复、管道组合、结束与取消写入 |
| `script-command` | 核对 `ChildProcess.spawn` 和 `exec`、`execFile` 的 Promise 版本，检查输出、退出和关闭顺序。Android 按完整参数匹配固定测试脚本，`exec` 请求交给独立脚本会话，不向脚本授予通用 shell 执行权 |
| `app-process-cpu`、`app-main-thread-cpu` | `process.cpuUsage` 对应 Node.js 参考进程与 Android 宿主应用进程。`threadCpuUsage` 对应 Node.js 脚本线程与 Android 宿主应用主线程。检查各自以微秒计的快照和差值关系，不能用作系统沙箱线程计量 |
| `websocket-loopback` | 对照连接状态、协议、文本与二进制消息、待发送字节数和正常关闭。大帧和连续消息另在设备专项验证 |
| `tls-loopback` | 通过 `https.Agent.createConnection` 连接仅信任本例证书的回环服务。TLS 1.2、1.3 各对照三组 `exportKeyingMaterial` 调用，仅在连接内验证一致性。Android API 31 以下明确跳过，不记录导出内容 |

## Android 验证结果

参考端为 macOS arm64，目标为 Android API 35、arm64-v8a、系统引擎 159.0.8154.107。共执行 736 项，731 项一致，5 项平台受限。相较前一轮 726 项新增 10 项，未删除用例，未发现回归。以下结果仅适用于所列样本。

| 维度 | 实测 |
| --- | --- |
| 公开模块和全局对象 | 58 个模块与 1 组全局对象，58 组入口匹配，`node:sqlite` 仅查注册状态，不加载数据库 |
| API 结构 | 原生 8,730 条，目标存在 8,692 条。其中 8,553 条结构一致、3 条部分一致、136 条平台常量受限。缺失 38 条，目标另有 624 条 |
| 官方测试 | 584 个文件通过双端对照。32 个文件另有子项计数，双方各通过 238 项、跳过 1 个 Windows 路径子项 |
| 其他行为 | 105 项契约、3 项差分、22 项集成全部一致。10 项平台用例中 5 项一致。回环测试对照 TCP、HTTP、UDP 的实际监听地址、重复释放结果与关闭次数 |
| npm | ms、semver、dayjs、lodash-es 各检查导入、基本调用和组合场景，12 项一致，未计入各包自身测试套件 |

扫描 `test/` 中符合测试命名的 JS、CJS、MJS 文件，排除辅助和夹具目录。发现 6,009 份，逐份核对纳入文件摘要，沿用原断言，适配公共辅助函数、异步收尾和子项登记。辅助登记不计作 `node:test` 实现证据，该模块另有契约验证。32 个文件含条件分支，涵盖 Windows、Intl、终端、加密模块、Inspector 与可用内存。Android 默认会话不报告宿主总内存，未进入超长字符串断言。Inspector 先用本地会话执行表达式确认可用。

其中 7 份 MJS 文件只读导入，控制器使用动态导入获取初始绑定，并在严格模式中等待顶层异步断言。它们不能证明实时绑定、循环链接、重导出、`import.meta` 或测试并发调度与原生等价。

其余 5,425 份按首个原因归类，涉及网络、端口或证书 1,698 份，待审阅 1,252 份，目录、进程或隔离权限 1,255 份，启动参数 398 份，引擎或独立环境 272 份，内部接口 293 份，原生扩展或嵌入 167 份，动态模块路径 53 份，平台或终端 37 份。文件通过率不能推导出整个 Node.js 的行为兼容率。

另以 `js/test/audit/http2-transport.cjs` 为原生对端，使用两条独占回环端口映射和 `Http2TransportTest.cleartextExchange` 的 `http2PeerPort`、`http2ServicePort` 参数双向请求。核对 131,089 字节正文、重复头、201 状态和尾部字段。独立的系统 TLS 测试验证 h2 协商和 OkHttp 客户端互通。这些网络专项不计入官方文件或上述行为分母。

## 差异与边界

起始报告中的 145 条缺失已有 107 条结构匹配，454 条部分匹配经 28 组独立操作验证，451 条一致。其余 3 条涉及两处 TLS 提供程序版本常量和直接求值时的 `process.mainModule`。599 条中有 563 条附带行为样本，同一路径可以同时具有结构和行为证据。

558 条新匹配的路径中，544 条通过了直接调用、取值或事件样本，10 条 TTY 方法只验证了借用调用。两种 Inspector 入口的 `waitForDebugger` 和 `Session.connectToMainThread` 共 4 条只对照了无调试服务或调用方不是 Worker 时的错误。另有 5 条进程字段只在对应启动条件下对齐，计入 563 条行为样本，但未计入默认结构匹配。剩余 36 条没有通过的行为样本。

| 双端实测差异 | 原因 |
| --- | --- |
| `os.platform()` 与 `os.type()` | 原生返回 darwin、Darwin，目标返回 android、Linux |
| CPU 与内存可见性 | 默认会话未授权宿主数据，CPU 列表和系统内存计数不可见 |
| `process.release` 与版本 | 默认保留 Android 运行库身份，未开启 Node.js 发行信息兼容选项 |
| Worker 读取父目录 | 原生可读同一工作目录，独立会话没有继承父会话的文件授权，返回 EACCES |
| VM 端口的对象归属 | 原生父端直接持有目标上下文的对象和方法。Android 父端持有本会话的句柄，实际消息处理对象和方法在目标系统实例内构造，两端的 `instanceof` 结果不同 |

默认结构仍缺失的 38 条路径如下。报告中的 `api-gaps.md` 按完整路径列出各项原因和已验证的执行模式。

| 模块 | 条数 | 原因 |
| --- | ---: | --- |
| `v8` | 19 | 未公开堆统计、对象查询、堆快照、CPU 和 GC 采样、覆盖率、Promise 生命周期、启动标志、缓存版本及字符串内部表示。宿主堆上限与终止通知不能提供这些数据 |
| `worker_threads` | 5 | 单个 Worker 没有可用的 CPU 用量、堆统计、堆快照或 CPU、堆采样器 |
| `inspector`、`inspector/promises` | 4 | 两种入口的 `open` 与 `close` 都要求原生调试服务，脚本内会话没有对应的服务或监听端口 |
| `process` | 4 | `release.lts`、`release.sourceUrl`、`release.headersUrl` 仅在发行信息兼容模式提供。`noProcessWarnings` 随独立脚本的 `--no-warnings` 启动参数提供 |
| `vm` | 2 | 无法导出 `Script.createCachedData` 所需的字节码，`measureMemory` 缺少按上下文归属的内存数据 |
| `tls` | 2 | 系统 TLS 没有公开 `getFinished`、`getPeerFinished` 所需的握手验证数据 |
| `constants`、`os` | 2 | Android 无 `SIGINFO`，信号 29 归属 `SIGIO` 和 `SIGPOLL` |

| 已实现的子集 | 适用边界 |
| --- | --- |
| `inspector`、`inspector/promises` | 回调和 Promise 会话可执行当前脚本、检查对象和订阅本地事件。Console 与 Runtime 独立启停，历史消息只在当前连接内回放。Network、DOMStorage 支持显式上报。没有远程调试服务、跨线程调试、断点、堆或性能采样，不提供对应的 `open`、`close`，不改变引擎特性标志 |
| `node:cluster` | 支持主进程设置、调度选项、事件与无工作进程时的断开。没有 Node 派生进程、IPC 与共享监听句柄，授权执行本地命令也不会开启这些能力 |
| `node:http2` | 支持明文与系统 TLS 的 h2 协商、双工流握手、帧、HPACK、并发流、窗口、取消和尾部字段。实际网络只使用已授权套接字。未覆盖 HTTP/1 自动回退、完整优先级调度、ORIGIN、ALTSVC 和文件响应 |
| `node:vm` | `createContext`、`isContext` 在当前会话登记与查询。可识别的 `runInContext`、`runInNewContext` 和 Script 同名方法在独立系统实例执行，脚本入口转换后按顺序返回值或抛错。保留词法绑定，数据属性、循环引用与二进制视图按执行边界同步。父端删除 `var` 属性后，子端写回完全相同的值可能无法识别。超时会销毁该上下文，父会话和其他实例仍可继续。动态生成的调用、同步回调、跨上下文函数与访问器、精确原型身份、代码生成开关、缓存字节码和动态导入钩子仍受限 |
| `node:repl` | 使用非终端流，支持自定义求值器或显式 `useGlobal: true`。没有独立上下文时拒绝默认求值，不提供终端信号、文件历史、顶层等待和完整跨行词法环境 |
| `node:v8` | 序列化子集按 Node.js 24 的格式版本 15 对照，覆盖循环引用、集合、基础类型和二进制视图。`startupSnapshot` 按普通启动状态查询和拒绝注册。未覆盖共享或可调整缓冲区、WebAssembly 模块、原生宿主对象和完整历史格式，不提供快照构建、堆快照与引擎计数 |
| `node:wasi` | 使用实际 WebAssembly 命令和反应器验证 preview1 与 unstable。支持参数、环境、标准流、退出、实时时钟和单调时钟，输入未到达或系统随机池不足可返回 AGAIN。没有目录预打开、宿主文件描述符、套接字、CPU 时钟、进程信号或阻塞轮询 |
| `node:zlib` | 按压缩格式共享 Transform 生命周期，校验构造选项并按需加载编解码器。部分字典、Brotli 和 Zstandard 参数及底层异步调用与原生绑定仍有差异 |
| `node:module` | 支持实例加载、父子关系、预加载、同步钩子和虚拟模块。`register()` 在独立 Worker 中初始化异步钩子，后续 `import()` 等待就绪并接收初始化错误。同步 `require()` 和 `import.meta.resolve()` 不等待异步钩子。内存卷的钩子依赖取登记时的快照，不跨 Worker 转移端口。全局安装目录、完整导入属性和部分缓存时序尚未覆盖 |
| 编译缓存 | 系统引擎没有公开字节码缓存接口。`enableCompileCache()` 返回禁用状态，`getCompileCacheDir()` 没有目录，`flushCompileCache()` 不落盘。按 Node.js 禁用缓存时的结果对照 |
| 二进制与类型 | `buffer.constants.MAX_LENGTH` 表示当前架构的长度校验上限，实际分配仍受引擎和设备内存影响。`util.types.isProxy` 只识别当前会话安装代理跟踪后创建的对象。Promise 和迭代器检测不触发 then 或 next，修改或借用内建原型仍可能影响识别 |
| TypeScript | 从 APK 资源或目录导入 `.ts`、`.cts`、`.mts`，加载时按语法树擦除类型，保留行列和字节位置。不推断后缀或重写 `.js`，按真实路径拒绝在 node_modules 内擦除。尚未提供 JSX、tsconfig、transform 模式、运行时代码生成和源映射生成 |
| 测试运行器 | `node:test.run` 支持显式 `files` 和 `isolation: 'none'`，可按名称、跳过规则及 only 筛选套件并统计。动态子测试不能预发现，同一会话重复加载受缓存影响。默认进程隔离、自动发现、并发、监视和覆盖率尚未实现 |
| `node:test` | 支持函数、方法、访问器、属性和计时器替身，按测试清理。部分替换全局定时器时，已解构的 Promise 计时器和间接调用仍可能使用模拟时钟。Symbol 方法恢复原始描述符，未复现参考版本遗留失效代理的行为 |
| 测试快照 | 支持内容与文件快照，按 `--test-update-snapshots` 生成。只解析字面量赋值。内存卷同步执行，授权目录的断言在测试结束前等待异步读写，无法保证同步捕获文件错误 |
| Worker 标准流 | 父子会话使用独立的二进制通道传递标准输入、输出和错误输出。子端写回调不代表父端已消费全部数据，高负载下的背压和回调时点可能不同 |
| `node:test/reporters` | dot、tap、junit、spec、lcov 使用同一组事件对照。覆盖无颜色输出、层级、失败、跳过和覆盖率样本，未覆盖终端宽度变化、颜色及所有异常格式 |
| 消息与广播 | 同一会话支持不可克隆标记、端口转移与排队消息交接。同一根会话的线程可通过 `postMessageToThread` 直接发送数据，独立 Worker 间没有共享广播通道或端口转移。引擎不提供 V8 分区上限，Worker 的资源限制对象为空 |
| VM 端口迁移 | `moveMessagePortToContext` 支持将当前会话 MessageChannel 的一端移入指定 VM，保留待收消息。验证显式启动、双向回包、嵌套端口、关闭和 Promise 等待期间继续收发。跨实例按值复制，不能直接共享函数、宿主对象或 SharedArrayBuffer |
| 控制台与进程 | 支持按流配置输出、警告排队和全局绑定。`console.table` 支持数组、对象、Map 和 Set，系统无法无损读取已有迭代器的位置，不消费迭代器进行预览。控制台仍接受只实现 write 的对象。异步资源类别编号来自构建时的 Node.js，不保证产生所有原生事件 |
| 进程启动条件 | `useNodeReleaseMetadata` 开启后对照 `release.lts`、`sourceUrl` 和 `headersUrl`。独立脚本命令验证 `--no-warnings` 下的 `noProcessWarnings`、警告事件和 CommonJS 文件入口的 `mainModule`。这些结果保留各自的模式，不改变直接求值的默认结构 |
| Web 接口 | 支持 Web Crypto 的构造器与接收者检查。流的检查输出由实际读写状态推导，无法同步读取任意 Promise 状态或还原引擎内部错误栈 |
| 流与文件 | 支持流、目录和日志的释放协议。批量迭代按 Node.js 默认启动方式返回缺少实验开关的错误。目录正向释放和带缓存日志销毁用内存卷复测 |
| 跨线程锁 | `navigator.locks` 与 `worker_threads.locks` 指向同一管理器，按根会话协调竞争，查询只返回当前线程的记录。同步回调抛错仍释放锁，不复现参考版本残留持锁的情况 |
| 共享环境变量 | `SHARE_ENV` 只共享脚本变量，普通 Worker 仍持有私有副本。宿主在消息和退出边界同步修改及删除，不读取 Android 进程环境。同步忙循环无法保证即时可见 |
| 系统信息 | `Navigator` 默认采用 Android 身份，语言来自引擎。文本解码器检查结果没有原生 ICU 句柄 |

异步存储可恢复显式使用 `async_hooks` 或 `AsyncLocalStorage` 且直接读取 `getStore()` 的部分块体异步函数。涉及 `super`、`arguments`、`new.target`、`eval`、`var`、异步迭代等语义时保留原函数，跨等待点的上下文可能丢失。间接调用、任意 Promise 回调与微任务顺序仍有差异。性能观察器采用微任务调度，缺少引擎垃圾回收事件。`tty` 对应无终端环境，`sea` 遵循普通进程的资源访问错误语义。
