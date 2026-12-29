# Worker 和 SQLite 双端对照

原生基线为项目锁定的 Node.js 24.24.0，内置 SQLite 3.54.1。Android 使用系统 WebView 提供的 JavaScriptEngine，SQLite 为 3.55.0。各分支共用 Worker、脚本入口和 Pi Durable 1.12.0 的原始 npm 文件。

## 选择分支

| 条件 | `main`、`sqlite-wasm` | `sqlite-native` |
| --- | --- | --- |
| 引擎位置 | 运行库按需加载[官方 SQLite WASM](https://sqlite.org/wasm/doc/trunk/api-c-style.md)，在当前 isolate 执行 SQL | NDK 编译[官方 SQLite 合并源码](https://www.sqlite.org/download.html)，宿主 IO 线程直接操作连接 |
| 同步调用 | 首次初始化和打开磁盘文件要等待端口。打开后语句和回调在 JS 调用栈同步执行 | 数据库操作需要宿主回包。可识别的构造、方法和标签调用由入口转换，调用方获得值或异常 |
| 写入和提交 | 同一 isolate 内直接可见。文件模式导出已提交的一致映像，在脚本交付前检查版本并写回 | 每次提交直接作用于真实数据库文件。两个系统会话同时打开时遵守 SQLite 原生事务和文件锁 |
| WAL | 同一 isolate 的 VFS 维护页、日志和共享索引。可通过当前会话的 `node:fs` 读取活动 WAL。宿主收到合并提交帧后的主文件 | 磁盘连接实际生成 `-wal`、`-shm` 文件。内存卷使用独立的原生内存 VFS |
| 函数和聚合 | SQLite 在当前引擎调用 JS | 宿主等待原会话的回调结果，取消时唤醒等待者并中断连接 |
| 主要适用情况 | 依赖同步 API、单会话操作和可移植文件的脚本 | 需要多个会话在同一授权目录实时访问数据库的脚本 |

磁盘数据库由宿主显式提供 `FileAccess`。只读访问使用 `new DatabaseSync(path, { readOnly: true })`。写入或建库还需 `writable = true`。纯内存库使用 `:memory:`。命名内存卷不写入设备目录，复用同一 `NodeStorage` 实例可在新会话恢复已提交内容。

`sqlite-native-wasm` 默认使用原生 SQLite。`sqlite-native` 从该分支分出，移除了 SQLite WASM。混合方案的 `SessionOptions.synchronousDatabases` 只匹配已授权挂载内的完整虚拟路径。每次打开都按当前工作目录解析相对路径。首次打开指定文件时按需加载 WASM，保留连接后动态代码可直接重开该文件。导入模块、构造延迟连接、打开其他文件和原生打开失败均不会触发加载。不同挂载下的同名文件可使用不同引擎。

同一引擎的 `backup()` 直接按页复制。跨引擎时先由源端 SQLite 备份到临时内存库，再把完整映像交给目标引擎逐页备份。源连接持有写事务时备份失败，未提交数据不会写入目标。额外内存随数据库大小增长，目标始终遵守挂载权限。见[混合会话和双向备份测试](../runtime/src/androidTest/java/android/jsruntime/storage/HybridSqliteTest.kt)。

## Worker 与共享内存

| [Node.js 行为](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html) | Android 对齐范围 | 仍存在的差异及原因 |
| --- | --- | --- |
| 结构化克隆 `WebAssembly.Module` | 支持构造、编译、实例化、流式入口、启动参数和双向消息。同一消息内重复引用保持一致。列入转移列表时抛出 `DataCloneError` | AndroidX 不传引擎对象。接收端按编译输入重建模块，需要再次编译。没有可追踪输入的外部模块不能重建。流式入口先收全正文 |
| `SharedArrayBuffer` 普通读写 | 宿主协调同一根会话的共享区，创建、消息和正常退出时合并改写区间。保留有偏移的视图和同一后备区上的别名 | [系统消息端口](https://developer.android.com/reference/androidx/javascriptengine/Message)不能在不同 isolate 映射同一块内存。消息之间的普通读写不保证立即可见，重叠改写按宿主收到的顺序合并 |
| `Atomics` | 可等待的整型读改写在宿主串行执行。两个 Worker 竞争递增得到 0 至 31 的全部旧值。另验 BigInt、比较交换、读写、位操作、等待、超时和唤醒 | 不可暂停的同步回调读本地镜像，竞争时不能保证立即取得其他线程的最新值。无法转换的阻塞等待会报错。没有覆盖全部内存模型交错 |
| 默认 `CodemodeSandbox` | 未改动 npm 包。模块、中断标记由原包传给实际 Worker。两种文件模式分别验证 12 次启动和退出、工具去重、状态分支、确定性重放和取消后再执行 | 忙循环中的同步 WASM 回调无法在同一时刻接收远端写入。原包请求的 `terminate()` 会销毁子 isolate，未交付的本地写入可能丢失 |

## SQLite 差异与验收

各分支使用相同 SQL 对照[原生接口](https://nodejs.org/docs/latest-v24.x/api/sqlite.html)。覆盖 `DatabaseSync`、`StatementSync`、`Session`、标签缓存、变更集和备份。测试包含 64 位整数、BLOB、命名参数、列信息、约束错误、函数、窗口聚合、授权、事务快照和回滚。

| 边界 | 原因与处理 |
| --- | --- |
| 动态同步代码 | 端口不能同步等待宿主。动态生成代码、未知高阶回调和丢失来源的别名不一定能转换。原生分支中未转换的宿主方法可能返回 Promise，构造器会报告 `ERR_SYNC_CALL_UNSUPPORTED` |
| 迭代器 | WASM 按需取行。原生分支经端口取回一批结果后在 JS 端迭代，提前停止无法撤销已完成的行读取 |
| 并发与崩溃 | WASM 的宿主文件采用版本检查与原子替换，不持有跨进程 SQLite 锁。运行中进程异常退出可能丢失尚未写回的提交。原生分支验证了两个连接和两个 isolate 的锁与快照，未验证异常断电 |
| 扩展与外部路径 | 运行库不加载 SQLite 共享扩展。不能通过 SQL 附加任意宿主文件。脚本提供的授权回调不能扩大宿主权限 |
| JS 回调 | 原生分支的回调跨端口执行，需要同步返回值，无法在回调里等待同一连接的另一条 SQL。两端没有核对所有错误文本和 SQLite 构建选项 |
| 数据库只读与会话只读 | 官方存储打开时会写迁移表，已有库直接按只读连接打开也会报告错误 8。按文档正常打开存储，再向 Harness 传入 `readOnly: true` 可只读查看，运行任务被拒绝 |

## 复测

1. 在所选分支按 [Pi AI 说明](PI_AI.md) 构建并安装对应测试包，确认使用同一设备。原生分支首次构建需联网获取已校验的 SQLite 源码。
2. 运行下列命令，分别核对原生 Node.js、系统引擎和反向恢复。原生写出、Android 接续的数据库样本由构建任务生成，独立放在测试 APK 中。

```sh
./gradlew testPiAi :runtime:assembleDebugAndroidTest
npm --prefix js run test:native
adb -s "$ANDROID_SERIAL" install -r runtime/build/outputs/apk/androidTest/debug/runtime-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w \
  -e tests_regex '.*(parity-sqlite|worker[.]WorkerTest|storage[.](NativeSessionTest|[A-Za-z]*SqliteTest)|pi[.]PiDurableTest).*' \
  android.jsruntime.test/androidx.test.runner.AndroidJUnitRunner
npm --prefix js/examples/pi-ai run test:sqlite-device -- "$ANDROID_SERIAL"
```

3. 在应用进入「Pi AI → SQLite 恢复」，运行默认脚本，核对 `SQLite · done` 和 `47 → 84`。Android 接续 Node.js 样本时使用增量 1，反向接续时使用增量 5。两边的后续结果均为 84，且已成功的乘法没有重新执行。
