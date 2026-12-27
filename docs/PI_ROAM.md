# Pi Roam 双端验证

在示例的「Pi AI」页打开示例菜单，选择「Pi Roam」。服务启动后，系统 WebView 使用一次性链接登录。返回时结束服务，旋转时保留同一服务并重建网页。

「Node.js → 工作目录」选中的真实目录对应 Roam 的 `/home`。默认使用应用私有目录，选择手机共享目录需要用户授予存储访问权。官方环境可能在主目录内创建 `.local/share/pi` 工作子目录。

默认的磁盘模式下，服务数据单独保存在应用私有目录。服务端的 `store.sqlite`、搜索索引 `search.sqlite` 和各会话的 `workers/<会话编号>/store.sqlite` 都写入磁盘。退出页面会结束服务。重新进入后可从侧栏选择原会话，继续使用已有的偏好、会话记录和工作文件。

点击「磁盘」或「内存」直接切换共用的 [Node 存储](NODE_MODULES.md)。切换会重新启动服务，主服务和 Worker 使用同一存储实例下分别授权的目录。内存模式可在同一实例内重新打开会话，切回磁盘或进程退出后释放临时数据。两种模式都直接访问选定的工作目录。

在页面右上角的「连接设置」中管理与 [Pi AI 和 Durable](PI_AI.md) 共用的模型和密钥。保存时同步更新 Android 私有偏好和服务配置目录的 `models.json`。清除时同时移除对应的 `providers.android`，保留其他提供商、会话和工作文件。修改或清除连接会重启当前服务。

## 验证结果

按[官方文档](https://docs.earendil.com/pi/latest/roam)和 [1.12.0 源码](https://github.com/earendil-works/pi/tree/145f6b3a1f9239e82e587ad60a17290227ae1b55/apps/roam)核对。原生使用 Node.js 26.15.1，Android 使用 API 35 arm64 模拟器和系统 WebView 159.0.8154.107。

| 功能 | 实际结果 |
| --- | --- |
| 服务与登录 | [同版服务端](../js/examples/pi-roam/server.mjs)在两端监听 `127.0.0.1` 的临时端口。通过本地套接字取得一次性登录链接。原生和本机兼容层验证首次兑换成功、重复兑换不再发令牌。设备上由官方网页登录 |
| 插件 | 官方 `plugin-list` 列出 44 个插件。原生与本机兼容层逐项比较名称和状态。构建生成 39 份服务端、41 份网页、29 份 Worker 脚本。数量是插件入口覆盖，不能推断每个功能都经过测试 |
| 会话 Worker | 通过 `Things` 创建私有会话，持有 `SessionStart` 触发默认启动器。两端均启动发布包的 `dist/worker.js`，经高级序列化 IPC 返回就绪，重载同一组脚本无需更新。关闭服务后用同一磁盘目录重开，原会话编号可再次启动 Worker |
| 网页交互 | [设备测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/RoamUiTest.kt)检查登录后的主页高度并点击账户和偏好设置。手动选择简体中文，强制停止应用再打开后仍保留中文 |
| 文件 | [服务端测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/RoamTest.kt)用官方执行环境读写文件，宿主改写后按路径读到新内容。Files 插件通过「此设备」读取同一文件并创建子目录，宿主核对实际目录。私有目录与手机共享目录均通过 |
| 连接与对话 | Android 上用官方提供程序接口分别检查 Chat Completions、Responses、Anthropic Messages 的模型、地址和凭据。网页使用项目配置的 `deepseek-flash` 和 Anthropic Messages，发送问题后收到 `42`。强制停止后重新进入编程页，从侧栏打开原会话，能看到原问题、回复和模型 |
| 打包 | [准备脚本](../js/examples/pi-roam/prepare.mjs)在构建机调用官方插件和网页构建接口，保留原始模块与分开的插件产物。Debug 和 Release 示例的 `assets/pi-roam/` 均含 1171 个服务模块文件、216 个 Worker 文件、630 个资源文件及索引与许可。发布 AAR 不携带这些文件 |

## 真实流式对话与恢复

2026-12-27 使用项目配置和 `deepseek-flash`，在 Node.js 26.15.1 和 API 35 arm64 系统 JavaScriptEngine 运行[同一份会话测试](../js/examples/pi-roam/test/assets/roam-conversation.mjs)。测试通过 Roam 官方服务、会话 Worker 和网页使用的 `AgentConversation` 提交消息并订阅视图。表中是同一段长文本在完整答案到达前观察到的不同前缀数，不按网络分块或 Token 计数。

| 协议 | 原生磁盘 | Android 磁盘 | Android 内存 |
| --- | --- | --- | --- |
| Responses | 5 | 6 | 18 |
| Anthropic Messages | 5 | 5 | 4 |

六组都按顺序收到前缀，最终文本与原文一致。接着让模型通过 `read` 读取独立工作目录的 `proof.txt`。提示中没有文件内的随机八位数。每组恰好一次调用和一次成功的匹配回执，回复与文件一致。

删除文件后，用原会话编号和主对话编号重新打开。两种磁盘环境均更换进程，Android 仅在首轮导入配置，第二个进程使用已保存的偏好与模型文件。[Android 内存模式](../app/src/androidTest/java/com/eitanliu/javascript/sample/RoamLiveTest.kt)在同一进程复用存储实例，重建服务和 Worker。六组都读回 7 条历史消息，模型在没有再次调用工具的情况下复述了原数字。内存卷不能跨进程恢复，切回磁盘不会合并两份会话。

短回答可能看不到中间文本。首次短文对照中 Android Responses 只观察到完整结果。锁定版本的[生成进度](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/durable/src/harness/generation.ts)默认按 100 毫秒间隔提交，中间更新次数随响应速度和调度变化。另有一次原生启动在创建会话前超时，重新启动后通过。

## 平台差异

| 项目 | Android 行为 |
| --- | --- |
| 启动方式 | 使用发布包的 `startServer`，生命周期随示例页面管理。未启动桌面 CLI 监督进程、系统服务、后台自启或远程中继 |
| 进程和 IPC | 官方 `fork` 入口由宿主单独核准，Worker 使用独立的 JavaScriptEngine isolate 和逻辑 PID。进程间消息只传值，不转交系统句柄。Worker 单独获准读写工作目录、Worker 数据目录及访问所选模型来源 |
| 编译缓存 | 保留官方插件缓存调用。系统引擎不接受桌面 V8 启动参数，`vm.Script` 只在同一会话内复用解析结果。缓存不能与原生 Node.js 或其他会话互换，不能强制执行 V8 垃圾回收 |
| 设备文件 | `/home` 和 `/state` 分别映射工作目录和当前会话存储目录。`/pi` 只读挂载到 `no_backup/pi/config/`，不随会话存储切换。内存卷用于同步加载 npm 模块和临时本地套接字。未授予任意系统命令、SSH、原生扩展或常驻终端服务权限 |
| SQLite | 同步语句在 SQLite WASM 中执行。搜索插件从动态脚本同步开库，启动时预先打开当前存储中的数据库以供复用。磁盘模式下 SQL 提交后写回主库，交付 IPC 和网络数据前等待写入。没有跨进程事务锁，无法保证强制中断时尚未写完的修改 |
| 构建与扩展 | 设备直接使用固定版本的插件和网页产物。未验证在设备上安装第三方插件、重新编译插件源文件或更新发行包 |
| 模型与服务 | [兼容端点](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/apps/roam/plugins/providers/README.md)直接读取配置目录中的 `models.json`。文件与私有偏好均含明文密钥，不在工作目录复制，也不向页面传送密钥。Responses、Anthropic Messages 在官方会话接口上验证真实推理，Anthropic Messages 另测过网页交互。Chat Completions 验证了配置解析 |

## 复测

运行 `./gradlew :app:testPiRoam :app:assembleDebug :app:assembleDebugAndroidTest`。项目构建工具链使用 Node.js 24.24.0，安装时 npm 会提示上游要求 Node.js 26.15.1 或更高。基线复测只在启动 Worker 时去掉 Node.js 24 不识别的 `--managed-zone-memory`。用 Node.js 26.15.1 在 `js/examples/pi-roam` 执行 `npm test` 可保留上游全部默认启动参数。设备安装两个 APK 后运行 `RoamTest` 和 `RoamUiTest`。

在根目录用 Node.js 26.15.1 执行以下[真实测试](../js/examples/pi-roam/test/live.mjs)。使用[本项目配置](AI本地代理配置.md)，每条命令默认测试两种协议，会消耗服务额度。可追加 `--api openai-responses` 或 `--api anthropic-messages` 只测一种。原生测试使用独立临时目录中的提供程序配置，结束后删除。设备测试使用调试管道、独立偏好和测试目录，结束后清理，不改日常连接、工作目录或存储选择。

```sh
node js/examples/pi-roam/test/live.mjs --live
node js/examples/pi-roam/test/live.mjs --live --device "$ANDROID_SERIAL"
node js/examples/pi-roam/test/live.mjs --live --device "$ANDROID_SERIAL" --memory
```
