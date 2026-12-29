# Node.js 模块兼容清单

以 29 个共有模块为基线。每个模块可用普通名称或 `node:` 前缀加载。下表按行为说明适配范围与限制。[公开 API 差异清单](NODE_API_AUDIT.md) 保留初始基线的对照结果。包括后续扩展模块在内的公开路径、双端行为样本和当前缺口见 [Node.js 官方兼容性验证](NODE_OFFICIAL.md)。

[顶层逐项复核](NODE_API_144.md)列出初始默认模式 144 项和内存卷 86 项的用途、状态及限制。复核名单中缺少的 71 个名称现已导出 70 个，其中 3 个仅支持原生禁用或不可用时的错误分支。两种模式各缺 SIGINFO 一个顶层常量。成员与命名空间的导出状态见[成员复核](NODE_MEMBER_REVIEW.md)。

## 加载规则

- `runModule()` 从项目根入口启动，支持指定文件、package.json 的 main、目录 index、JSON、作用域包、嵌套 node_modules、包自引用、imports 与条件 exports。包条件按定义顺序匹配 node、module-sync、当前加载方式和 default，支持简单星号映射。
- `require` 执行 CommonJS，支持 require.main、resolve、resolve.paths、cache、extensions、module.parent、children 和循环引用。初始化失败移除缓存。另提供 module.createRequire、isBuiltin 和 builtinModules。
- 修改内置模块的 CommonJS 对象时，默认导出立即可见。`module.syncBuiltinESMExports()` 刷新已加载的具名绑定，删除的属性读为 undefined，不增加新的导出名。普通项目模块不参与同步。
- `NodeProject.load(context.assets, "node-demo")` 以 APK 的 `assets/node-demo/` 为根导入项目，保留包清单、依赖目录和源码映射。读取在 IO 调度器完成，不复制到磁盘。与磁盘导入一样默认不限制总字节数，传入正数 `maxBytes` 才检查总量。缺少目录、解码失败和取消均不会返回部分项目。
- `NodeProject.load` 只登记项目内 `.node` 路径，不加载原生二进制。存在的扩展可通过 require.resolve 查找，加载时与 Node.js 的 `--no-addons` 一致，抛出 `ERR_DLOPEN_DISABLED`。缺失模块仍为 `MODULE_NOT_FOUND`。包可以自行选择纯 JavaScript 实现。
- 项目内的 `.wasm` 仅登记路径，`require.resolve` 和 `import.meta.resolve` 不读取内容。使用 `fs.promises.readFile`、`fs.readFile` 或可转换的 `fs.readFileSync` 获取字节，ES 模块也可以直接导入实例导出。读取依赖命名 ArrayBuffer 传输，编译需要系统 WebAssembly。首次读取前不提供文件句柄、流或完整文件元数据。默认模式按登记路径只读，内存卷首次读取后可直接修改副本。动态代码和无法转换的同步回调仍受执行入口限制。
- `execute` 可直接使用静态 import、动态 import() 和顶层 await。加载 .mjs 或 type 为 module 的 .js 文件时，支持默认导出、具名导出、转导出、import.meta 与异步初始化。入口返回命名空间的 JSON 表示。普通 evaluate 使用引擎自己的脚本语义，发生同步调用转换时按 execute 的尾表达式规则返回。
- 默认模式可识别的同步文件方法、资源查询和部分套接字调用由执行入口自动等待。支持静态模块引用、别名、局部函数、部分模块导出和数组回调。动态代码、未知高阶函数和依赖同一调用栈的用法仍有差异。详见[转换条件](NODE_API_144.md)。
- `require` 可加载同步 ES 模块，按原生行为处理默认导出的 `__esModule` 标记与显式 `module.exports`。整个静态依赖图中存在顶层 await 时抛出 `ERR_REQUIRE_ASYNC_MODULE`。模块内部可转换的同步宿主方法仍会等待真实结果。ESM 的 JSON 导入需声明 `with { type: 'json' }`，动态导入使用 `import('./data.json', { with: { type: 'json' } })`。
- 额外项目资源用 `NodeProject.Sources.resourceFiles` 按相对路径登记读取器。首次读取时异步交付字节，不把图片、字体等内容拼入源码。并发读取共享一次加载，内存卷写入后以卷内数据为准。只有 `.wasm` 模块进入 WebAssembly 加载流程。
- 静态导入按词法作用域读取实时绑定。循环依赖可以提前调用函数声明，词法变量仍需等待初始化。星号转导出按来源绑定消歧，同一绑定经多个别名转出仍可读取，不同绑定即使当前值相同也会被排除。显式导出优先。动态自等待、混合 CommonJS 循环、自定义加载钩子及复杂跨模块星号转导出仍有限制。复杂项目或 TypeScript 可先预打包。没有设备端安装、生命周期脚本或原生插件。
- `v8.setFlagsFromString` 检查参数并返回 `undefined`。AndroidX 不提供更改 V8 运行标志的接口，非空标志会向标准错误输出诊断，不能用它启用 GC 或改变编译选项。
- `.js` 未声明明确的包类型时，先检查能否作为 CommonJS 函数体编译，再识别 ES 模块语法，包括静态导入导出、`import.meta`、顶层等待和与包装器参数同名的词法声明。动态 `import()` 可以单独用于 CommonJS。显式类型和 `.mjs`、`.cjs` 优先。
- CommonJS 的无后缀查找尝试 `.js`、`.json` 和 `.node`，其余后缀须写全。ESM 相对路径按完整文件名加载，目录导入报 `ERR_UNSUPPORTED_DIR_IMPORT`。`require.resolve` 对已登记的内置模块保留原始裸名或 `node:` 前缀，`import.meta.resolve` 只解析地址。

### 实验入口

在创建会话时用 [SessionOptions](../runtime/src/main/java/android/jsruntime/SessionOptions.kt) 分别启用以下选项，默认均关闭。修改公开的 `process.execArgv` 数组不能开启模块。普通 Worker 默认继承启动参数，显式传入空的 `execArgv` 可关闭对应入口。子会话仍按原有规则隔离文件、网络和进程授权。

| 选项 | 可用入口 | 适用范围 |
| --- | --- | --- |
| `experimentalStreamIter` | `node:stream/iter`、`node:zlib/iter`、`FileHandle.pull`、`pullSync`、`writer` | 处理批量字节、同步和异步管道、共享、广播、背压、取消与传统流转换。流式压缩参数和输出分块随编解码器而异 |
| `experimentalVmModules` | `vm.Module`、`vm.SourceTextModule`、`vm.SyntheticModule` | 当前会话中的内存模块图，支持显式链接、循环依赖、顶层等待和动态导入回调。基类不能直接构造 |
| `experimentalTestModuleMocks` | `node:test` 的 `mock.module` 与 `t.mock.module` | 为当前加载器后续的导入注册替身，测试结束或调用 `restore()` 时恢复。已有引用不变，未授予新的宿主能力 |
| `experimentalEventSource` | 全局 `EventSource` | 使用会话的 HTTP 来源授权，逐次检查重定向和重连目标。支持跨块解析、`Last-Event-ID`、自定义事件和主动关闭。未授权时关闭，不使用自定义 dispatcher |
| `experimentalWebStorage` | 全局 `Storage`、`sessionStorage`、`localStorage` | 会话存储相互隔离。持久化另需宿主指定 `localStorageFile`，缺少该选项时，读取 `localStorage` 报 `ERR_INVALID_ARG_VALUE` |

Web Storage 按锁定版 Node.js 的语义，以键和值的 UTF-16 字节数合计 10 MiB 为每个存储区的配额。超额写入报告 `QuotaExceededError`。与原型重名的键可由 `getItem` 访问。JS 代理在 `for…in` 混合枚举原型名以及显式定义不可配置属性时与原生存在差异。

`SessionOptions(experimentalWebStorage = true, localStorageFile = file)` 授权一个专用文件和系统 SQLite 的伴随文件。文件未加密，不授予所在目录的 `fs` 权限。每轮求值前刷新已提交的值，交付结果前按键提交变更。其他会话的更新在下一轮求值时可见。并发提交使总量超额时整批回滚，错误在交付结果时报告。强制关闭和异常中止不保证最后一次提交。旧系统 SQLite 无法读取新版文件格式或触发器时会报告错误。跨端交接应先关闭写入方，见[互读验证](../js/test/audit/web-storage-device.cjs)。

内存卷可直接同步迭代。授权目录使用实时异步读写，脚本入口能识别从 `fs.promises.open` 或 `fs/promises.open` 得到的句柄直接传给 `textSync`、`bytesSync`、`arraySync`、`arrayBufferSync` 的无变换 `pullSync` 调用。迭代器离开该表达式、动态生成的代码、含变换器的同步组合和一般的同步循环无法在宿主回包前取得数据，使用异步 `pull`。写入器无法同步接收时返回 `false`，异步管道可等待写入完成。

VM 模块与当前脚本共享全局对象，包括运行库提供的 `require`。标识符只用于标记模块，静态依赖由调用者的链接器提供，动态导入需要显式回调。跨独立上下文的模块身份、单模块 `timeout` 与 `breakOnSigint` 无法保持，求值前报告 `ERR_METHOD_NOT_IMPLEMENTED`。缓存只在原会话按源码匹配，不能和 V8 字节码交换。

### 子进程

`child_process` 默认按 [Node.js 权限模型](https://nodejs.org/docs/latest-v24.x/api/permissions.html) 校验参数后同步抛出 `ERR_ACCESS_DENIED`。可选的 [ChildProcessAccess](../runtime/src/main/java/android/jsruntime/process/ChildProcessAccess.kt) 只对当前会话生效。每条命令由宿主核对程序、完整参数、环境、工作目录和标准流，明确返回用于本次调用的 ProcessBuilder。返回 null 时向脚本异步发送 `EACCES`。子进程具有应用本身的权限，`FileAccess`、网络来源和当前目录不能约束子进程的系统访问。示例应用不开放此授权。

授权后支持 `spawn`、`ChildProcess.spawn`、`execFile`、`exec` 的异步调用、管道和忽略标准流。按 [Node.js 的退出与关闭事件](https://nodejs.org/api/child_process.html#event-close)区分进程退出和管道排空。输出流恢复时先交付已缓冲的数据，再运行下一轮定时器。会话关闭会终止仍存活的直接子进程。

`child.pid` 是当前会话的逻辑编号。Android 14 起可通过 `allowSystemPid(request)` 为某条已批准的命令额外接受其直接子进程自报的正 PID。[process.kill](https://nodejs.org/docs/latest-v24.x/api/process.html#processkillpid-signal) 根据本会话的存活句柄发信号，编号冲突时拒绝，进程退出后撤销系统 PID 别名。使用 `detached: true` 时，如果组长已退出而后代仍持有管道，`process.kill(-child.pid, signal)` 仍可终止该组，直至 `close` 释放逻辑编号。此时 `child.kill()` 返回 false，组长原退出码不变。系统进程组与信号退出状态均需要 Android 14。较早系统的 ProcessBuilder 只能请求终止直接子进程，不能保证实际信号或进程组行为。

使用 `runtime.scriptProcesses` 可由宿主检查请求并返回 [ScriptCommand](../runtime/src/main/java/android/jsruntime/process/ScriptCommand.kt)，在独立的系统 JavaScriptEngine 会话运行项目入口或 `-e` 脚本。仅注入核准的模块、参数、逻辑目录和环境，支持 `--import`、`--max-heap-size` 和标准流。父会话的目录、网络、宿主函数与命令授权不会传给子脚本。可单独为 `ScriptCommand` 设置 `memoryFileSystem` 创建临时卷，用 `fileAccess` 和 `fileMount` 或 `fileMounts` 挂载另行授权的目录。出站 HTTP 需要另外指定 `networkAccess`。`childProcessAccess` 可单独授权子脚本继续启动命令。普通脚本命令被拒绝后才检查可选的系统命令授权。

[NodeCommands](../runtime/src/main/java/android/jsruntime/process/NodeCommands.kt) 将挂载路径和子进程的初始工作目录对应到实际文件夹。可信宿主可用 `val commands = NodeCommands(directory, "/work")`，再显式传入 `childProcessAccess = runtime.scriptProcesses(commands, commands::script)`。普通命令交给 Android 系统执行，`node`、`nodejs` 和 `process.execPath` 的脚本入口在启动时从授权项目加载。脚本相对文件操作与 `process.cwd()` 和 `process.chdir()` 使用同一个逻辑目录。三条标准管道可分别调用 `ref()` 和 `unref()`，引用状态不影响读写。

`ChildProcessRequest.cwd` 保留请求的原始目录。相对目录依据 `parentCwd` 解析，父目录与解析链接后的目标都必须位于授权范围。传入空字符串报 `ENOENT`。根脚本和脚本子进程的标准输入、输出与错误流使用逻辑编号 0、1、2。编号 1 与 2 可通过 `fs.write`、`writev` 及同步入口写入当前脚本管道。编号 0 不提供同步阻塞读取。Worker 不共享进程级描述符。

系统命令拥有应用的文件和网络权限，指定工作目录只决定初始位置。此授权不会给设备安装桌面 Node、npm、GNU Bash 或其他外部程序。系统 Shell 内部查找的命令仍以设备实际安装为准。子脚本只获准执行宿主选定的代码，不能直接取得父进程的 IPC 或额外命令权限。

`child_process.fork` 和 `cluster.fork` 需要第四个标准流为 `ipc`，且宿主逐条核准入口、参数、环境、`serialization` 和 `clusterId`，明确返回 `ScriptCommand(ipc = true, ...)`。未获准的 IPC 不会回退为系统命令。父子会话支持 JSON 和 `advanced` 数据传递、双向消息、主动断开和退出清理。高级序列化受当前 V8 序列化子集限制。集群编号只在当前父会话内有效，不共享监听句柄。

脚本子会话没有独立系统 PID，不能传递操作系统句柄或继承宿主描述符。继承输出通过父会话的脚本流转发，继承输入按 EOF 处理。事件顺序和拒绝分支见[双端 IPC 契约](../js/compat/fork-modes.mjs)。

可识别的 `spawnSync`、`execFileSync` 和 `execSync` 调用等命令结束并读完管道，交付普通值或抛出错误。覆盖文本和二进制输入、编码、超时、maxBuffer、非零退出及宿主拒绝。等待期间事件循环仍可执行其他任务。调度器明确等待的已登记回调可调用这些接口，动态生成代码和必须立即取值的未知调用仍在启动前报 `ERR_SYNC_CALL_UNSUPPORTED`。详见[默认权限](../js/test/contracts/parity-child-process.js)、[管道及退出](../js/test/host-contracts/child-commands.js)和[设备授权检查](../runtime/src/androidTest/java/android/jsruntime/process/ChildProcessTest.kt)。

### Worker

Worker 默认没有父会话的目录权限。可以通过 `SessionOptions.workerFileAccess` 按 `WorkerFileRequest` 为直接子线程选择独立的只读或可写根目录。请求包含入口、是否为脚本文本、参数、名称和会话树内编号。名称和参数由脚本提供，授权时需核对实际入口。返回 `null` 保持默认隔离，回调异常会让该 Worker 启动失败。父子可分别获得同一真实目录，已完成的修改立即可读。内部加载器、孙线程和脚本子进程不继承该策略，关闭线程只释放其自身句柄。见[双向读写](../js/compat/worker-directory-cases.mjs)与[隔离检查](../runtime/src/androidTest/java/android/jsruntime/worker/WorkerFileAccessTest.kt)。

`SocketAddress` 在 Worker 间按值复制，保留标签、端口、地址族和对象引用关系。`BlockList` 在同一会话的克隆间共享规则。跨 Worker 的增删通过父子消息及正常退出同步，不保证消息之间的实时可见性、同一条规则的并发顺序或强制终止时提交。跨线程直接路由只传递本次快照。任何规则都不能替代宿主端点授权。

`worker_threads` 在 Android 系统引擎中使用独立 isolate，支持字符串、项目路径和文件 URL 入口、`workerData`、`parentPort`、环境数据、双向消息、异常、退出和 `terminate()`。主线程也能使用 `MessageChannel`、`MessagePort`、`receiveMessageOnPort`。普通对象、循环引用、Map、Set、BigInt、日期、正则和二进制视图按值传递。ArrayBuffer 和 WASM 编译输入通过二进制消息传输，引用表保留多个视图的偏移和别名。转移 ArrayBuffer 会分离发送方缓冲区，底层传输仍有复制。线程编号仅用于区分同一父会话的子任务。

`Buffer.from` 复制小块数据时与 `Buffer.allocUnsafe`、`Buffer.concat` 共用当前 isolate 的分配池。池大小取自构建时的 Node.js，达到半池大小的分配使用独立内存。池内后备区已标为不可转移，克隆时会复制整个池。可用 `markAsUntransferable` 标记其他对象，用 `isMarkedAsUntransferable` 检查。详见[分配与转移](../js/test/contracts/parity-buffer-pool.js)和[大消息往返](../js/test/host-contracts/parity-worker-binary.js)。

`WebAssembly.Module` 可通过 `workerData`、`postMessage` 和结构化克隆传递，但不能列入转移列表。引擎没有导出编译对象的接口，运行库随模块保留原始字节和编译选项，在接收端重新编译。同一条消息的重复引用指向同一模块。流式编译入口会先读取完整的响应体。未经过运行库记录的外部引擎对象无法重建。见[双端往返断言](../js/test/host-contracts/parity-wasm-worker.js)。

同一根会话的 `SharedArrayBuffer` 由宿主协调。每个 isolate 使用原生缓冲区维护本地镜像，创建 Worker、发送消息和正常退出时合并本地改动。禁止放入 `transferList`。可识别的 `Atomics` 读改写在宿主串行执行，支持整型和 BigInt 视图，`wait`、`waitAsync`、`notify` 可跨会话协调。见[双向更新与并发递增](../js/test/host-contracts/parity-shared-workers.js)、[等待与通知](../js/test/host-contracts/parity-shared-atomics.js)。

[AndroidX 消息端口](https://developer.android.com/reference/androidx/javascriptengine/Message)不能在 V8 实例之间映射同一块内存。[Node.js Worker](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html)的任意时刻可见性无法完全复现。普通数组访问可能读到同步点前的值，同时改写相同字节按宿主收到的顺序合并。无法转换的同步回调读取本地镜像，原子写入先返回本地结果，不能保证竞争时的旧值。此类回调中的阻塞等待报告 `ERR_SYNC_CALL_UNSUPPORTED`。强制终止可能丢弃还未发出的本地改动。

Worker 支持共享脚本环境变量、标准流重定向和同一根会话的跨线程锁。独立 Worker 之间不能直接转移本地 `MessagePort`。通过 `moveMessagePortToContext` 可将当前会话的端点移入指定的 VM 上下文，移交后的句柄、消息和作用域见[端口迁移契约](../js/test/host-contracts/parity-move-message-port.js)。桌面隔离测试上下文未连接系统沙箱，创建 Worker 按原生缺少 Worker 权限处理。见[共享断言](../js/test/host-contracts/parity-workers.js)与[系统会话测试](../runtime/src/androidTest/java/android/jsruntime/worker/WorkerTest.kt)。

`SessionOptions.allowWorkerInspector` 只对根会话直接创建的 Worker 生效。获准后，`Session.connectToMainThread()` 可在父环境中求值，代码将具有父会话权限。授权应核对实际脚本或入口，不能只凭 Worker 名称。详细验证见[主会话检查](../js/test/host-contracts/parity-inspector-worker.js)及[隔离测试](../runtime/src/androidTest/java/android/jsruntime/worker/WorkerInspectorAccessTest.kt)。系统仍不提供单个 Worker 的堆和 CPU 采样数据。

### SQLite 数据库

只通过 `node:sqlite` 导入，不占用 npm 包名 `sqlite`。首次打开数据库时加载运行库附带的官方 SQLite WASM 3.55.0。仅导入模块或使用 `open: false` 不初始化 WASM。可识别的首次构造和 `open()` 调用由脚本入口等待资源。初始化完成后，SQL、参数绑定、迭代器、事务及回调直接同步执行。

`DatabaseSync(':memory:')` 支持预编译语句、标签缓存、64 位整数、BLOB、列元数据、序列化和反序列化、标量函数、聚合及窗口函数、授权回调和变更集。运行库不加载本机 SQLite 扩展。见[核心断言](../js/test/contracts/parity-sqlite.js)、[函数和授权](../js/test/contracts/parity-sqlite-functions.js)及[会话变更集](../js/test/contracts/parity-sqlite-session.js)。

官方 WASM 使用 `OMIT_UTF16` 构建，只支持 UTF-8 数据库。运行库补齐 `PRAGMA encoding` 和只读表值查询 `pragma_encoding()`，均遵守授权回调。设置其他编码不能切换到 UTF-16。反序列化按传入的 Uint8Array 或 Buffer 视图范围读取。

文件数据库支持字符串、Buffer 和文件 URL。默认模式须先通过 `FileAccess` 授权目录，新建和写入需要 `writable = true`。独立内存卷的同名数据库只属于当前会话。挂载路径中的 SQLite 主库使用对应的真实目录，提交后开始异步写回，交付脚本结果、IPC 或套接字输出前等待当前写入。同一 isolate 中的连接共用 SQLite VFS、文件锁和 WAL 索引，支持快照读、写冲突和检查点。可使用异步 `backup()` 逐页备份。见[文件对照](../js/test/host-contracts/parity-sqlite-file.js)。

当前会话可通过 `node:fs` 列出和读取 SQLite VFS 创建的 `-wal`。默认模式提供只读视图，日志内容、长度和截断来自实际写入，时间与文件编号归虚拟文件系统。支持路径、只读句柄、读取流及对应的可转换同步调用。最后一个数据库连接关闭后移除路径。内存卷在提交和检查点更新卷内日志。授权目录只接收合并后的主库，宿主和其他会话不能凭这个虚拟路径访问活动 WAL，也不会产生跨进程的 `-shm` 锁。

WASM 方案只在宿主目录保存合并了已提交 WAL 帧的标准 SQLite 主文件。打开时读入文件，脚本交付结果前等待快照写回。宿主不持有 SQLite 的跨进程文件锁，不保证其他连接即时可见、运行中进程崩溃或断电后恢复最近提交。若检测到过期快照或活动外部日志，报告冲突。写入失败可能在脚本交付时才出现。请在写入期间保持目录由应用独占。

### SQLite 宿主原生分支

`sqlite-native` 使用官方 SQLite 3.55.0 的 C 实现，原生 Node.js 24.24.0 的内置 SQLite 为 3.54.1。只通过 `node:sqlite` 导入，保留同名 npm 包的解析。使用 `new DatabaseSync(':memory:')` 打开独立内存库，命名数据库在内存卷共用文件页，磁盘文件需要 `FileAccess` 授权。写入和建库要求 `writable = true`。

| 范围 | 已验证 | 边界 |
| --- | --- | --- |
| 连接与语句 | 普通 SQL、事务、预编译、参数、整型和 BLOB、列元数据、标签缓存、序列化、变更集与逐页备份 | 宿主调用经过异步端口。语法树能识别的构造、连接和语句调用会自动等待。动态生成代码、失去来源的别名、复杂封装和必须即时返回的回调无法保证同步语义 |
| 文件与并发 | 两个独立系统 isolate 对同一个真实 WAL 数据库读写。写锁冲突、事务快照、回滚和重新打开通过 | 文件由 SQLite 管理，读取 `location()` 得到授权根内的虚拟路径。禁止借助 `ATTACH` 或 `VACUUM INTO` 在授权检查之外打开其他文件。未验证其他应用进程和突然断电 |
| JS 回调 | 标量函数、窗口聚合、授权回调和变更集冲突。处理中关闭会话可中断等待、回滚并释放锁 | 回调要求同步值，不能等待同一连接的嵌套 SQL 调用。原生实现不加载外部扩展。迭代接口先在宿主读取结果集，再在脚本端按行迭代，大结果的内存使用与原生 Node.js 有别 |

复测见[核心语句](../js/test/contracts/parity-sqlite.js)、[文件和备份](../js/test/host-contracts/parity-sqlite-file.js)、[函数与授权](../js/test/contracts/parity-sqlite-functions.js)、[变更集](../js/test/contracts/parity-sqlite-session.js)及[原生连接测试](../runtime/src/androidTest/java/android/jsruntime/storage/NativeSqliteTest.kt)。

## 模块逐项对照

| 模块 | 功能及验证 | 差异与边界 |
| --- | --- | --- |
| assert | Assert 严格与宽松模式、部分深比较、CallTracker、异常和异步拒绝断言 | 对象原型选项、嵌套集合、跨引擎异常及错误文本仍有差异 |
| buffer | 小块分配池、Base64 和 Base64URL 长度估算、字节复制、编码转换、BigInt 别名、Blob、File、对象 URL、结构化克隆与消息端口传递 | `byteLength` 只扣除末尾填充，含空白或无效字符时可能大于实际解码长度。transcode 限 UTF-8、UTF-16LE、Latin-1 和 ASCII。对象 URL 只在当前会话内解析，普通文件对象可复制但不可转移 |
| console | 自定义 Console 输出流、格式化、分组、计数、计时、trace、dirxml 和断言 | 表格以文本呈现，clear 只作用于声明为 TTY 的输出流，无调试器录制 |
| constants | 兼容标志、优先级、协议常量、默认套件、Android 文件标志、动态加载标志和错误号 | 版本号为已识别的系统 Conscrypt 对应的 AOSP 兼容宏，不表示补丁级别。没有 SIGINFO，不提供动态库加载能力 |
| crypto | UUID、81 个摘要名称及别名、HMAC、PBKDF2、HKDF、scrypt、Argon2、AES-GCM、AES-KW、KeyObject、JWK、Ed25519、X25519、X448、ECDH、ECDSA、X.509、RSA、PKCS#12、SPKAC、MODP 和已校验的自定义参数、安全素数、DHKEM、RSA-SVE 和 ML-KEM | 大块同步随机数需可转换的调用点。GCM 可分块加密，解密在验证 16 字节标签后交付。算法、格式和用途组合有限。未提供 OpenSSL 引擎切换或 FIPS 提供程序，JS 比较不保证硬件级恒定时间 |
| dgram | UDP 绑定、连接、队列计数、TTL、组播接口及来源过滤 | 监听与出站端点分别授权。组播需要宿主授权目标组和监听接口。同步形式依赖调用点转换 |
| diagnostics_channel | 频道复用、订阅、发布、取消、store 绑定及同步、Promise 和回调跟踪，`fetch` 请求和收发分块事件 | 无订阅时返回 false。store 可由会话内的 AsyncLocalStorage 提供，不能观察系统引擎的全部 Promise |
| dns | 地址查询、结果排序、IPv4 映射、Resolver、服务器切换、来源路由、超时重试、取消、反向解析及 A、AAAA、MX、TXT、SRV、SOA 等记录 | 系统记录查询需 API 29+，也可使用明确配置的 DNS 服务器或宿主应答器。查询名及来源路由须获授权 |
| events | EventEmitter、EventTarget、once、异步迭代的暂停和恢复、取消监听、errorMonitor、异步拒绝和 EventEmitterAsyncResource | 资源编号、生命周期和计时器作用域在会话内管理。系统引擎没有 Promise 钩子，只枚举运行库事件目标登记的监听器 |
| fs | 两种模式均提供 44 个同步方法，支持文件编号、FileHandle、读写流、行迭代、Web 字节流、目录、链接、权限、时间、监听、statfs 和 Utf8Stream | 默认模式按可识别调用点等待宿主，可打开普通文件及只读目录。授权限制仍在宿主检查。内存卷直接同步操作，不回写项目 |
| http | Agent 排队、延迟交付、请求取消、严格正文长度、首部校验、代理和 WebSocket。服务端支持 HTTP/1.1 长连接、流水线请求、分块、尾部字段、HEAD 和空闲连接清理 | HTTP 与 WebSocket 分开授权。显式客户端连接需要来源和套接字双重授权，已传输数据的自建连接只处理一次交换，默认客户端不支持请求尾部字段 |
| https | 证书校验、分段请求和响应、协议和套件约束、独立 Agent 缓存及禁用缓存、服务端切换和恢复 TLS 上下文 | 已验证回环服务与一个真实 HTTPS 来源。不能扩大信任或注入真实票据密钥 |
| net | SocketAddress、BlockList、CIDR、地址选择、TCP 选项与超时、BoundSocket、监听和会话回收。内存卷支持按路径或抽象地址进行双向通信，路径可重命名 | 本地套接字只在同一会话内可见，不创建系统级文件或跨进程锁。预留端口仅限显式授权的明文 TCP。脚本编号不能作为原生描述符使用。地址回退为顺序尝试，BlockList 不能替代宿主权限 |
| os | 平台、架构、系统版本、字节序、并行度、优先级查询和设置及常量组。授权后 userInfo 可读取应用用户名、用户和组 | 调度设置仅作用于获授权的宿主应用主线程，系统可能拒绝提高优先级。不披露设备账号、网卡和详细 CPU 信息。内存按沙箱配置报告，空闲量和系统负载为占位值 |
| path | POSIX 与 Win32 路径拼接、格式化、命名空间和 matchesGlob | 默认根目录为 /。匹配使用 JS 实现，不保证全部扩展 glob 或驱动器工作目录语义 |
| perf_hooks | 标记、测量、观察器、资源和网络计时、timerify、滑动窗口、直方图互操作、指数加权统计、事件循环延迟和利用率 | 利用率按求值与宿主消息间隔估算。网络时间来自实际请求及协议事件，包含端口调度耗时。没有系统引擎的 GC 或 libuv 统计 |
| process | argv、cwd、chdir、loadEnvFile、兼容绑定、nextTick、hrtime、会话信号、退出、异常捕获、致命错误报告、源码映射和 umask。可分别授权用户与组查询、资源计数及身份变更 | env 隔离，pid 为逻辑会话编号，version 默认空，可按会话启用目标发行信息。普通应用请求切换身份受系统调用策略限制。资源统计按宿主应用、主线程或 Java 堆区分 |
| querystring | 重复键、最大字段数、分隔符、自定义编码、损坏 UTF-8 回退、转义与反转义 | 不把方括号键自动变成嵌套对象 |
| stream | Readable、Writable、Transform、duplexPair、流状态和可读、可写、双工流的 fromWeb 与 toWeb | Web 流支持状态查询、finished 和 addAbortSignal。验证字节与对象模式、跨块解码、自带缓冲区读取、写入背压、关闭和报错。未覆盖所有底层文件句柄与并发时序 |
| stream/consumers | text、json、buffer、bytes、arrayBuffer 和 blob，验证跨块 UTF-8 | 先汇总内存数据，不适合无限流 |
| stream/promises | pipeline、finished、结束通知 | 观察 Web 流结束不会获得读写锁。取消 finished 只取消本次等待，绑定到流的中止信号会终止流 |
| string_decoder | StringDecoder 分块解码，验证跨块中文字符 | 可用编码取决于兼容层的 Buffer |
| timers | 全局与模块共享 Timeout 和 Immediate，支持取消、刷新、活动引用与回调上下文 | Timeout 支持转换为数字后取消。ref 改变会话的活动资源列表，不影响 Android 进程生命周期 |
| timers/promises | 延迟值、立即值、间隔计数、scheduler、AbortSignal 取消原因和 ref 选项 | 计时由系统消息驱动，未模拟 libuv 的全部调度阶段 |
| tls | 系统 TLS、双向认证、SNI 与 ALPN 选证书、握手记录跟踪、协商组、TLS 1.2 与 1.3 会话复用和应用协议数据导出 | 应用协议协商需 API 29，应用协议数据导出需 API 31。会话引用仅在本脚本会话内使用。系统不公开 TLS 1.3 原始票据，TLS 1.2 和 1.3 均不公开 Finished，API 35 不支持发起二次握手 |
| trace_events | 多组类别启停、去重、状态与清空 | 仅管理会话内类别，不输出原生跟踪文件 |
| url | WHATWG URL、URLPattern、域名编码、文件 URL 字节、HTTP 选项和旧式解析 | resolve 返回普通字符串，文件转换按 POSIX 路径 |
| util | 自定义对象显示及默认选项、格式化、参数与环境解析、MIME、差异比较、防抖、限流、会话内取消信号转移、SIGINT 跟踪和错误查询 | MessageChannel 只在同一会话内传递。不能跨 Worker 或安装进程信号处理器，堆栈依赖引擎 |
| zlib | gzip、deflate、raw、unzip、Brotli、Zstandard、CRC32、同步、回调和流式刷新。支持 Brotli 与 Zstandard 原始字典、连续压缩帧和尾部检查 | Brotli、Zstandard 压缩与 Zstandard 字典解压依赖 WebAssembly 和命名 ArrayBuffer 传输。部分刷新使用字面块或多帧，输出字节和全部参数不保证与原生一致 |

## 发行信息

默认使用 Android 运行库身份，`process.release` 仅含 `name: 'android-javascript'`，`process.version` 为空字符串，`process.versions` 为空对象。依赖发行线或版本范围的 npm 包可单独使用 `SessionOptions(useNodeReleaseMetadata = true)`。该选项与文件模式、宿主权限相互独立。

启用后，构建 AAR 使用的 Node.js 提供 [process.release](https://nodejs.org/docs/latest-v24.x/api/process.html#processrelease) 的 `name`、`lts`、`sourceUrl`、`headersUrl` 以及 `process.version` 和 `process.versions.node`。仅保留目标版本实际提供的字段，非 LTS 版本不补写代号。诊断报告同步反映目标版本与发行信息。普通赋值不能替换这些字段，可按 Node.js 的属性描述符重定义，影响只在当前会话内。

本次对照版本为 v24.24.0，代号 Krypton。地址指向该版本的 Node.js 官方发布包。运行库不发起下载，Android 本身不因此具备 Node.js 原生扩展 ABI、N-API、OpenSSL 或桌面 V8 版本。脚本看到的 `process.platform` 仍为 `android`，系统版本继续由 `os.release()` 提供。

## 异步上下文

为核对 [EventEmitterAsyncResource 的上下文](https://nodejs.org/api/events.html#class-eventseventemitterasyncresource-extends-eventemitter)，额外提供 `node:async_hooks` 的 AsyncResource、AsyncLocalStorage、createHook 和当前资源查询。它是 29 个基线模块之外的配套接口。显式资源、计时器、queueMicrotask 和 nextTick 支持 init、before、after、destroy，手动销毁按调用通知，自动销毁受垃圾回收时机影响。

JavaScriptEngine 没有公开完整的 V8 Promise 生命周期。脚本入口会在可识别的 `await`、内建 Promise 回调和直接等待的 thenable 上恢复异步存储。动态代码、跨文件间接读取、异步生成器、`for await` 和组合器内部调度的 thenable 仍可能丢失上下文。跨边界时可用 `AsyncLocalStorage.bind` 或 `snapshot` 保存上下文。`nextTick` 与 `queueMicrotask` 共用系统微任务队列。

兼容旧包使用的 `domain` 在首次导入后启用。支持 `process.domain`、嵌套进入与退出、成员转移、绑定、回调拦截和计时器异常路由。与 `process.setUncaughtExceptionCaptureCallback` 互斥，影响仅限当前会话。

## 监听与连接

`net.createConnection`、`net.connect` 和 `tls.connect` 在工厂调用时接收取消信号和非零初始超时。已有 `Socket` 实例保留构造时的策略。连接前取消时，排队首笔写入回调收到 `ERR_SOCKET_CLOSED_BEFORE_CONNECTION`。自定义解析器同步返回时，连接尝试事件仍需等待授权回包。

TCP 的出站 `BlockList` 可跳过单个候选。多地址时被阻止项发出失败事件，不加入尝试列表。入站在连接数检查后、交付连接和 TLS 握手前检查名单，命中时直接关闭。地址过滤与同会话内的管道相互独立。

`net.connect` 和 `tls.connect` 可使用自定义 `lookup`。宿主先检查原主机，再核对返回的每个数字 IP，要求协议和端口相同。TLS 还需要地址端点允许实际使用的服务名，证书和会话仍按原主机及选定的 SNI 核对。任一候选未授权就拒绝本次连接，不回退到系统解析。使用系统解析时只需原端点授权，独立域名查询仍需 `SocketAccess.lookups`。

自动选择地址时按首个结果的地址族优先，去重后交替尝试。有多个候选时，`connectionAttempt` 监听器能看到之前的列表，当前地址随后加入 `autoSelectFamilyAttemptedAddresses`。全部失败时按顺序交付 `AggregateError.errors`。系统解析只报告本次尝试的地址，无法在第一条连接前列出全部解析结果。TLS 握手失败不重试其他地址。见[双栈回环对照](../js/compat/return-network.mjs)与[连接授权测试](../runtime/src/androidTest/java/android/jsruntime/net/SocketTest.kt)。

`tls.connect({ session })`、`new tls.TLSSocket(null, { session })` 与 `setSession()` 接受本会话内 `getSession()` 或 `session` 事件交付的 Buffer 副本。它引用 Android 系统缓存，不含可搬移的密钥，不能跨会话、跨进程或与桌面 Node.js 交换。TLS 1.3 的完整握手会先交付不可恢复的初始状态，应用应使用后续的 `session` 事件。系统可能合并多张票据，具体使用哪张由提供程序决定。

默认配置和仅提供 `tlsTrustManager` 时，没有匹配凭据的连接使用新的客户端上下文。显式传入同一个 `tlsContext` 会保留该宿主对象自身的缓存行为。凭据不能扩大端点、SNI 或证书授权。`isSessionReused()` 检查已成功握手的实际结果，既不比较公开会话编号，也不根据是否传入凭据推断。

服务端拒绝恢复并完成新握手后，客户端应保存新收到的凭据。Android 系统 Conscrypt 会按先后顺序选择同一目标的记录，运行库在自己的独立上下文收到新记录后淘汰被拒绝的旧记录，随后恢复原缓存设置。宿主显式传入的共享缓存不作调整，旧票据失效后可能再次完整握手。

`tls.Server` 和 `https.Server` 的 `getTicketKeys()` 每次返回 48 字节 Buffer 副本。`setTicketKeys(view)` 与构造选项 `ticketKeys` 接受正好 48 字节的 Buffer、TypedArray 或 DataView。该值只选择本脚本会话中同一授权端点、同一认证配置的系统 SSLContext。换新标识后需要完整握手，切回原标识时仍有效的票据可以恢复，已经建立的连接保持原状态。证书、会话有效期及系统缓存也会影响恢复结果。

服务须提供脚本证书与私钥，或由宿主传入 `ListenEndpoint(port = 0, tlsContextFactory = { createServerContext() })`，工厂每次返回具有相同服务身份的独立 SSLContext。仅有固定 `tlsContext` 时，监听前设置的轮换请求在绑定时报 `ERR_TLS_TICKET_KEYS_UNSUPPORTED`，监听成功后读写标识也会报此错误。工厂创建失败或重复返回旧对象时该次握手失败。Android 系统生成并管理真实密钥，与 [Node.js 票据密钥接口](https://nodejs.org/docs/latest-v24.x/api/tls.html#serversetticketkeyskeys) 的数据格式和可移植性不同，不能传入真实票据密钥以共享会话，也不能跨脚本会话、跨进程或与桌面 Node.js 交换此标识。

服务创建与端口绑定分开处理。默认拒绝监听，宿主可按本机 IPv4 或 IPv6 地址、端口和传输方式分别授权。未传主机时选用 IPv4 回环。端口 0 仅匹配临时分配请求。明文与 TLS 授权互不替代。通配地址需要单独列入授权，可能让其他设备访问服务。实际接口可用性和网络访问由 Android 决定。

调用 `close` 会停止接受新连接，既有连接退出后触发关闭回调。会话销毁时回收监听器和客户端。HTTP/1.1 服务按请求顺序发送响应，支持提前发头、分块、空闲超时、`maxRequestsPerSocket` 和超额请求事件。接收头部默认采用 Node.js 的 16 KiB，可通过 `maxHeaderSize` 调整。`HEAD` 保留显式长度，不依据传给 `end()` 的内容推算长度。支持 `upgrade`、`connect` 和 `shouldUpgradeCallback`。升级时由监听器接收套接字和头部后的首批字节，`closeAllConnections()` 不回收已升级连接。

HTTP 与 HTTPS 共用 `http.ClientRequest`。默认客户端连接由宿主传输层管理。对自定义连接，取消时尚未交付、没有在途读写和缓存数据且目标和策略相同的连接才可交回 Agent 复用。宿主端口不能同步查询内核待读数据，已提交宿主 I/O 的连接不进该池。

`node:http2` 支持授权套接字上的明文和系统 TLS 传输、ALTSVC、ORIGIN 和新会话设置。收到 421 响应时从当前连接移除相应来源。`respondWithFile` 在发送结束或取消后关闭自身打开的文件。`respondWithFD` 借用调用者的普通文件，持有 `FileHandle` 至传输结束，数字描述符由调用者保持有效。详见[文件响应对照](../js/compat/http2-files.mjs)、[HTTP 服务端测试](../runtime/src/androidTest/java/android/jsruntime/net/http/HttpServerTest.kt)和 [HTTP/2 互通测试](../runtime/src/androidTest/java/android/jsruntime/net/http/Http2TransportTest.kt)。

## 宿主授权与运行条件

- HTTP、WebSocket、DNS、出站套接字、TCP 监听和 UDP 绑定互相独立。仅授予脚本实际需要的能力。UDP 回环绑定通过 `SocketAccess(datagramListeners = setOf(ListenEndpoint(port = 0)))` 授权。发送时另行匹配 endpoints 中的 UDP 目标。
- UDP 省略绑定时，首次发送可复用已授权的同族回环临时端口或唯一的同族临时地址，之后可向多个授权目标发送。没有此类监听授权时只能连接单个出站目标，断开后不保留监听。显式绑定后可连接和断开，系统释放临时端口时会尝试重新绑定原端口，绑定失败通过 error 通知。
- `SocketAccess.multicastGroups` 接收 IPv4 或 IPv6 组地址。按 [IP 组播接口](https://www.rfc-editor.org/rfc/rfc3678.html)选择网卡和可选来源，非通配绑定使用已授权地址对应的网卡。回环验证了加入、退出和按源过滤的系统调用，未测试外部网络数据交付。
- `SessionOptions(webSocketAccess = WebSocketAccess(setOf("wss://api.example.org")))` 只开放指定 WebSocket 来源。连接和消息队列归当前会话，关闭时回收，不共享 WebView 的 Cookie。
- `NetworkAccess(origins, proxies)` 分别限定目标和 HTTP(S) 代理，授权列表只填来源。脚本可在代理 URL 中提供用户名和密码，在当前会话调用 `http.setGlobalProxyFromEnv(env)` 后用返回的函数恢复原配置。按 [Node.js 代理排除规则](https://nodejs.org/docs/latest-v24.x/api/http.html#no_proxy-format)处理主机、端口、域名后缀、通配符和 IPv4 范围。代理为 HTTP 时，代理收到的 Basic 凭据没有传输加密。
- 宿主用 `NetworkAccess.updateOrigins()` 整组替换额外的 HTTP(S) 来源。共用该对象的会话从下一次请求起应用新授权，已发出的请求不受影响。传入空集撤销额外来源，任一来源无效时保留此前的授权。初始目标和代理始终独立保留，见[设备测试](../runtime/src/androidTest/java/android/jsruntime/net/http/NetworkOriginsTest.kt)。
- HTTPS 代理与 HTTPS 目标分别通过系统 TLS 握手和主机名检查。宿主可用 `proxyTlsContext` 和 `tlsTrustManager` 分别指定代理和目标的信任链。代理认证在建立 HTTPS 隧道时交付，直连和隧道内请求不会自动携带代理凭据。显式套接字不代替代理连接。
- HTTP(S) 客户端接受有效方法名和与目标匹配的 Host，HTTP/1.1 保留原始响应头、重复字段及响应尾部。重复的 Set-Cookie 通过数组或 `Headers.getSetCookie()` 读取，不自动保存到下次请求。默认客户端与显式套接字均可在结束之前读写正文。默认客户端的连接仍由宿主管理，不向脚本暴露原始套接字。
- [`fs.openAsBlob()`](https://nodejs.org/download/release/v24.20.0/docs/api/fs.html#fsopenasblobpath-options) 在创建时记录文件属性，读取时按需打开对应会话内的文件。支持组合、切片和分块读取，读完、报错或取消时关闭句柄。检测到文件变化后读取会报告 `NotReadableError`，用 `structuredClone()` 直接复制该方法返回的对象会报告 `ERR_INVALID_STATE`。宿主目录的初始 stat 经过异步端口，文件不存在时通过 Promise 拒绝，内存卷可与原生端一样同步抛错。变更识别受文件系统的时间精度影响。
- `fs.promises.writeFile`、`appendFile` 及 FileHandle 对应方法支持字符串、二进制视图、同步与异步迭代器、Node 流和 Web 流。逐块等待写入完成，取消与输入错误会保留已写字节。路径写入关闭自有句柄，传入的句柄由调用方关闭。同步和回调入口只接受字符串或二进制视图。详见[共享写入断言](../js/test/host-contracts/parity-stream-write.js)。
- `fetch` 可在无网络权限时读取 `data:` 与本会话的 `blob:`。支持百分号编码、Base64、单一字节范围和 URL 撤销。撤销后已取得的响应仍然可读。文件来源仍需目录授权，不能用对象 URL 访问另一会话的数据。`Request.blob()`、`Response.blob()` 与表单解析从合并的 Content-Type 中提取有效类型，保留引号内的逗号。
- `fetch` 支持带 `duplex: 'half'` 的 Web 流和异步迭代器上传。请求结束前可分块写入，返回的正文也可通过 `Readable.fromWeb(response.body)` 交给 Node 流。表单解析支持 UTF-8 扩展文件名和 Base64 分段。请求和响应的 `text()`、`json()`、`arrayBuffer()`、`blob()` 与 `formData()` 仍需容纳完整内容。重定向受来源授权限制，不自动跟随。
- `fetch` 提供 [Undici 请求诊断频道](https://github.com/nodejs/undici/blob/main/docs/docs/api/DiagnosticsChannel.md) 中的 `undici:request:create`、`bodyChunkSent`、`bodySent`、`headers`、`bodyChunkReceived`、`trailers` 和 `error`，七个名称共用 `undici:request:` 前缀。一次请求的订阅者收到同一个请求对象。响应块按解压前的字节交付，接收可早于正文消费。订阅时可以看到请求头和原始数据，避免直接记录密钥。底层使用 Android 网络连接，未暴露 Undici 原生连接池和完整请求内部对象。见[双端断言](../js/test/audit/fetch-diagnostics.cjs)。
- HTTP 服务端在请求已读完、响应还未结束时收到对端 EOF，默认结束写端并回收未完成的响应。显式设置 `server.httpAllowHalfOpen = true` 时允许继续发送。升级后的连接由接管方处理。见[半关闭对照](../js/test/contracts/parity-memory-http-half-close.js)。
- `fetch` 自动协商 gzip、deflate，HTTPS 在可用时加入 br。按响应头逆序解码 gzip、x-gzip、deflate、br 和 zstd，保留原始 `Content-Encoding` 与 `Content-Length`。遇到未知编码时保留整条编码链的原始字节。`http.get` 和 `https.get` 不自动解压。不同实现对损坏数据的详细错误码及分块大小可能有差异。
- `node:stream/web` 的 18 个导出中有 17 个与全局共享。`ReadableStreamTee(stream, true)` 仅在模块中提供，可按需克隆第二支的对象，字节流保留 BYOB 读取。文本流支持跨块多字节解码与严格模式，已验证 UTF-8、UTF-16BE、GBK、GB18030、Big5、Shift_JIS 和 EUC-KR。
- `CompressionStream` 和 `DecompressionStream` 支持 gzip、deflate、deflate-raw 和 brotli。Web 解压流要求完整的单帧，普通 gunzip 默认支持多个 gzip 成员。Brotli 需要系统沙箱支持 WebAssembly 和命名二进制传输。
- 支持 `Response.json()`、`Response.error()`、`Response.redirect()`、请求克隆和 `DOMException`。连接拒绝、响应头前断开和固定长度正文不足在 `fetch` 中分别通过 `cause.code` 区分。证书链诊断、传输分块大小和底层异常文本依赖系统提供程序。
- `NetworkAccess` 的 `retryDefaultTlsSite` 默认关闭，适用于直连时中断首次握手的服务。启用后仅在发送请求头前重连一次，仍要求证书匹配原始域名。经过代理、指定协商组或显式客户端证书时不启用。见[系统 TLS 边界测试](../runtime/src/androidTest/java/android/jsruntime/net/http/HttpsHandshakeTest.kt)。
- `SocketAccess` 的 TLS 端点与监听授权仍由宿主确定。客户端可在连接时附带证书，使用自定义 tlsContext 时一并提供原有的 tlsTrustManager。服务端可使用 addContext、setSecureContext 或在 ALPNCallback 中调用 setKeyCert。系统验证证书链和主机名，脚本身份不会覆盖应用默认上下文。
- `tls.getCACertificates('default')` 可读取宿主为 SocketAccess 提供的 [信任管理器公开签发者](https://developer.android.com/reference/javax/net/ssl/X509TrustManager)。会话只配置 NetworkAccess 时读取该客户端提供的签发者。该列表不包含私钥，设置会话默认 CA 不改变宿主上下文。
- `ecdhCurve` 支持常用命名组和冒号分隔的列表。API 37 起使用 [SSLParameters.setNamedGroups](https://developer.android.com/reference/javax/net/ssl/SSLParameters) 传递优先顺序。提供程序可能忽略设置，旧版本没有设置接口。TLS 和 HTTPS 按公开的实际握手组核对，无法确认或不匹配时拒绝交付。系统不支持的组无法仅靠脚本开启。
- `SocketAccess.lookups` 控制查询名。默认使用系统地址解析，API 29 起可调用系统 DNS 记录接口，也可通过 `SocketAccess.records` 注入受控应答。`dnsServers` 把规范化的服务器地址映射到宿主解析器，脚本不能改变设备 DNS。
- `lookup` 指定 IPv6 和 `V4MAPPED` 时，缺少 IPv6 结果才映射已返回的 IPv4 地址。再指定 `ALL` 会保留两类地址。IP 字面量直接返回。地址族是否可用由 Android 系统解析器决定，不能独立切换系统的 `ADDRCONFIG` 策略。`lookupService` 反查实际主机名，并识别 20 个常见 TCP 服务，其余端口返回十进制字符串。
- 需要指定网络解析器时，宿主构造 `val server = DnsServer(address, port)`，用 `dnsServers = mapOf(server.name to server)` 授权。可选来源地址由宿主传入，并通过 `dnsRoutes` 显式映射。先发 UDP，响应截断时通过同一服务器的 TCP 取得完整结果。Resolver 支持 timeout、tries 和 maxTimeout，默认尝试次数 4，网络解析器的首次等待以本机 Node.js 实测的 2 秒为基准。具体重试间隔可能与系统解析器不同。
- `SocketAccess(boundSockets = listOf(ListenEndpoint(0)))` 在创建会话时绑定一个回环地址，等待脚本调用 `new net.BoundSocket({ host: '127.0.0.1', port: 0 })` 领取。服务器用 `server.listen(handle)` 或 `server.listen({ handle })` 接管。客户端用 `new net.Socket({ handle })` 接管，连接目标仍需 endpoints 授权。一次预留只能接管一次，关闭会话会释放未使用的预留。
- `FileAccess` 的 writable 允许写入和删除，links、changeMode、changeOwner 分别控制链接、文件权限位和文件归属。授权 links 后允许跟随根目录内的软链接。绝对目标以授权根为起点，循环链接和越界目标会报错。文件归属和硬链接结果由 Android 文件系统决定。
- `FileAccess(exposeRealPaths = true)` 允许脚本用 `fs.realpath` 取得授权目录内的实际绝对路径，和命令的工作目录对照，也可将路径传回文件接口。默认返回虚拟路径。此选项不改变逻辑工作目录、模块路径、宿主目录范围或子进程权限。
- `SessionOptions(fileAccess = access, fileMount = "/work")` 将一个宿主目录挂到空的卷内路径。多目录使用 `fileMounts = mapOf("/work" to work, "/state" to data)`，挂载点自动启用同步卷，不得重叠。异步路径操作和打开的句柄直接访问宿主文件，其他目录保留在内存。脚本入口支持可识别的同步调用。跨卷重命名与硬链接报 `EXDEV`，不提供跨卷 glob、同步模块搜索或系统进程间文件锁。Worker 和脚本子会话默认不继承挂载。
- 文件句柄使用会话内编号，改名或同名重建后仍指向原对象，关闭会话后失效。实时授权目录支持可转换的同步方法。单独使用 `SessionOptions(memoryFileSystem = true)` 时直接操作内存卷。两种模式的工作目录和环境变化均限当前会话。
- `NodeStorage(NodeStorage.Mode.Disk)` 与 `NodeStorage(NodeStorage.Mode.Memory)` 使用相同的 `writableDirectory(dir)` 授权接口，结果可作为 `SessionOptions` 或 `ScriptCommand` 的 `fileAccess` 或挂载目录。磁盘模式创建并访问真实目录。内存模式用路径标识卷内目录，不读取同名磁盘文件，也不会向它写入。
- 需要跨会话重开时复用同一个 `NodeStorage` 实例。内存目录在打开时读取已提交的节点，普通文件、目录、链接与 SQLite 文件的变动由运行库提交。交付结果、IPC 和网络输出前等待当前写入。已经打开的视图不会自动看到另一个会话的改写，同一文件的旧版本提交报 `EBUSY`。强制终止不保证最后一次写入完成。切换存储需重新打开会话，不迁移数据。见[存储测试](../runtime/src/androidTest/java/android/jsruntime/storage/NodeStorageTest.kt)。
- 动态代码需同步打开已加载的数据库时，可显式指定 `synchronousDatabases`。先在可等待的入口打开挂载路径内的数据库，保留该连接供动态代码建立自己的连接。同步文件操作看到的是该库及附属路径的会话视图，只有 SQL 提交经 SQLite 接口写回主库。外部编辑与直接改写视图不会双向同步。
- 授权目录的 `O_DIRECTORY` 使用当前 ABI 的系统标志，打开普通文件或命名管道报 `ENOTDIR`。命名管道只接受非阻塞打开，避免等待尚未连接的另一端。混合卷按当前设备 ABI 处理目录和不跟随链接的打开标志。
- `ProcessAccess(identity = true)` 允许访问应用自身的用户名、用户、组、补充组和应用所有文件的归属。`ProcessAccess(resources = true)` 允许按调用读取应用常驻内存、Java 堆、应用进程与应用主线程的资源计数。
- `ProcessAccess(changeIdentity = true)` 允许请求变更宿主应用用户和组。`ProcessAccess(changePriority = true)` 允许设置应用主线程的 nice 值。四项权限相互独立，默认均关闭。已生效的系统变更会影响宿主，不随会话关闭而撤销。
- `process.exit()`、`process.reallyExit()`、`process.abort()` 和未处理的终止信号只关闭当前会话。宿主通过 `JavaScriptExitException.exitCode` 和 `signal` 读取退出信息。超时、取消和直接关闭会话不会等待脚本的退出回调。
- 编解码资源随 AAR 分发，无需联网下载。导入模块不会读取 WASM，Brotli 和 Zstandard 编码以及 Zstandard 字典解码在会话内按需初始化。缺少对应平台特性时仍可用 gzip、deflate、CRC32 和普通 Zstandard 解压。原始字典不携带内容校验，双方须使用相同字典。
- 实验迭代器首次使用同步 Brotli、Zstandard 编码或 Zstandard 字典解码时，需要脚本入口能够识别初始化调用。动态创建且资源尚未加载时，消费阶段可能报告 `ERR_SYNC_CALL_UNSUPPORTED`。异步迭代器在实际遍历时初始化。Zstandard 编码会先收集一帧，分块输入不保证逐块输出。

## 验证入口

[共享脚本](../js/test/contracts/) 在本机构建产物与 Android 沙箱中各执行一遍。[项目加载](../runtime/src/androidTest/java/android/jsruntime/NodeTest.kt)、[HTTP](../runtime/src/androidTest/java/android/jsruntime/net/http/NetworkTest.kt) 和 [套接字](../runtime/src/androidTest/java/android/jsruntime/net/SocketTest.kt) 使用实际文件、临时回环服务和独立会话。当前结果与保留差异见 [验证记录](TESTING.md)。
