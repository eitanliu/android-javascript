# Pi Roam 双端验证

在「Pi AI」页打开示例菜单，选择「Pi Roam」。首次使用时，应用从本项目 GitHub 仓库的固定提交获取入口脚本、编译脚本和依赖锁，逐份校验 SHA-256，再从官方 npm 下载当前版本的依赖并在设备上编译。安装无需模型密钥。已有同版安装时直接启动，离线也能打开本机网页。

安装时可以查看下载和插件编译进度。返回会取消安装，重新进入可复用已校验的压缩包。安装失败可在原页面重试。旋转屏幕会保留安装任务或已启动的服务。服务启动后，系统 WebView 使用一次性链接登录，返回时结束服务。

「Node.js → 工作目录」选中的真实目录对应 Roam 的 `/home`。默认使用应用私有目录，选择手机共享目录需要用户授予存储访问权。官方环境可能在主目录内创建 `.local/share/pi` 工作子目录。

默认的磁盘模式下，服务数据单独保存在应用私有目录。服务端的 `store.sqlite` 和各会话的 `workers/<会话编号>/store.sqlite` 由原生 SQLite 直接写入磁盘。退出页面会结束服务。重新进入后可从侧栏选择原会话，继续使用已有的偏好、会话记录和工作文件。

纯原生分支使用 Roam 的 `plugins.deny` 策略关闭会话搜索 `pi.search` 和依赖它的上下文工具 `pi.context`。搜索插件需要在动态脚本中同步开库，宿主端口无法即时返回。策略只存在于当前会话的内存卷，即使用户在 `pi.json` 中启用这两个插件，也不会改写原文件。需要完整搜索和上下文工具时，使用 [`sqlite-native-wasm` 或 `sqlite-wasm`](WORKER_SQLITE.md)。

点击「磁盘」或「内存」直接切换共用的 [Node 存储](NODE_MODULES.md)。切换会重新启动服务，主服务和 Worker 使用同一存储实例下分别授权的目录。内存模式可在同一实例内重新打开会话，切回磁盘或进程退出后释放临时数据。两种模式都直接访问选定的工作目录。

在页面右上角的「连接设置」中管理与 [Pi AI 和 Durable](PI_AI.md) 共用的模型和密钥。三个入口读写同一个 `no_backup/pi/config/models.json`。清除时移除对应的 `providers.android`，保留其他提供商、会话和工作文件。修改或清除连接会重启当前服务。

## Shell 与 MCP

Roam 默认允许系统命令和已配置的 MCP。Shell 及其启动的程序以应用身份运行，可读写工作目录之外的应用私有文件，包括模型配置。只连接可信服务，执行前检查工作目录中的程序和配置。此授权限于 Roam，其他 Node 会话仍需宿主显式授权。

- 在官方网页相应位置的「设置 → 新建 → MCP 服务器」中填写 HTTP(S) 地址，或选择本机程序。工作目录内的 Node 服务可填写命令 `node server.mjs`，目录填 `/home`。程序通过标准输入输出交换 MCP 消息。
- 服务配置文件为 `no_backup/pi/config/mcp.json`，与 `models.json` 同级。按[官方插件的配置约定](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/apps/roam/plugins/mcp/README.md)使用 `mcpServers`。文件中的程序使用 `command`、`args` 和完整的 `cwd`，网络服务使用 `url`。
- 会话 Worker 另读工作目录下的 `.config/pi/mcp.json` 和当前项目下的 `.pi/mcp.json`。前者默认开启，后者默认关闭，可在网页的 `mcp.json` 设置中切换。宿主跟随官方服务的策略和 Worker 实际启用的服务更新 HTTP(S) 授权，撤销只影响后续请求。

## 验证结果

按[官方文档](https://docs.earendil.com/pi/latest/roam)和 [1.12.0 源码](https://github.com/earendil-works/pi/tree/145f6b3a1f9239e82e587ad60a17290227ae1b55/apps/roam)核对。以下为主分支的验证记录，纯原生分支的搜索限制见[平台差异](#平台差异)。原生使用 Node.js 26.15.1，Android 使用 API 35 arm64 模拟器和系统 WebView 159.0.8154.107。

| 功能 | 实际结果 |
| --- | --- |
| 服务与登录 | [同版服务端](../js/examples/pi-roam/server.mjs)在两端监听 `127.0.0.1` 的临时端口。通过本地套接字取得一次性登录链接。原生和本机兼容层验证首次兑换成功、重复兑换不再发令牌。设备上由官方网页登录 |
| 插件 | 官方 `plugin-list` 列出 44 个插件。原生与本机兼容层逐项比较名称和状态。构建生成 39 份服务端、41 份网页、29 份 Worker 脚本。数量是插件入口覆盖，不能推断每个功能都经过测试 |
| 会话 Worker | 通过 `Things` 创建私有会话，持有 `SessionStart` 触发默认启动器。两端均启动发布包的 `dist/worker.js`，经高级序列化 IPC 返回就绪，重载同一组脚本无需更新。关闭服务后用同一磁盘目录重开，原会话编号可再次启动 Worker |
| 网页交互 | [设备测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/RoamUiTest.kt)检查登录后的主页高度并点击账户和偏好设置。手动选择简体中文，强制停止应用再打开后仍保留中文 |
| 文件 | [服务端测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/RoamTest.kt)用官方执行环境读写文件，宿主改写后按路径读到新内容。Files 插件通过「此设备」读取同一文件并创建子目录，宿主核对实际目录。私有目录与手机共享目录均通过 |
| 连接与对话 | Android 上用官方提供程序接口分别检查 Chat Completions、Responses、Anthropic Messages 的模型、地址和凭据。网页使用项目配置的 `deepseek-flash` 和 Anthropic Messages，发送问题后收到 `42`。强制停止后重新进入编程页，从侧栏打开原会话，能看到原问题、回复和模型 |
| MCP 配置 | [双端用例](../js/examples/pi-roam/test/assets/mcp-files.mjs)用真实 Worker 检查机器和项目开关、工具发现及停止后的授权撤销。另测网页所用接口新增、修改和删除服务后的来源变化 |
| MCP 错误恢复 | [官方客户端](../js/examples/pi-roam/test/assets/mcp-clients.mjs)在两端先收到缺文件和缺参数的错误回执，补齐输入后通过原连接调用成功，两个服务都继续响应 `ping` |
| 安装 | Debug 和 Release APK 均不携带 Roam 安装脚本、依赖锁、服务模块、Worker、插件或网页。[设备编译器](../app/src/main/java/com/eitanliu/javascript/sample/pi/update/PiCompiler.kt)将验证通过的版本保存到 `no_backup/pi/versions/sqlite-native-wasm/<版本>/`。构建机上的[准备脚本](../js/examples/pi-roam/prepare.mjs)仅用于本机对照测试 |

2026-12-29 在 API 35 ARM64、系统 WebView 159.0.8154.58 上从空缓存安装 1.12.0。安装中重建页面后继续完成编译和登录。移开 npm 压缩包缓存并断网后，应用重启仍能打开原安装。另用不含原生编译器的测试 APK 验证按需下载 esbuild WASM。两种设备编译方式与 Node.js 24.24.0、26.15.1 生成的 109 份插件产物和 443 个网页文件逐字节一致。

在不含安装脚本和依赖锁的 Debug、Release APK 中，按路径和文件摘要复核均未发现 Roam 资源。设备上的完整安装约 104 MiB，依赖压缩包约 68 MiB，编译时还需要临时解包空间。

## 真实流式对话与恢复

2026-12-27 使用项目配置和 `deepseek-flash`，在 Node.js 26.15.1 和 API 35 arm64 系统 JavaScriptEngine 运行[同一份会话测试](../js/examples/pi-roam/test/assets/roam-conversation.mjs)。测试通过 Roam 官方服务、会话 Worker 和网页使用的 `AgentConversation` 提交消息并订阅视图。表中是同一段长文本在完整答案到达前观察到的不同前缀数，不按网络分块或 Token 计数。

| 协议 | 原生磁盘 | Android 磁盘 | Android 内存 |
| --- | --- | --- | --- |
| Responses | 5 | 6 | 18 |
| Anthropic Messages | 5 | 5 | 4 |

六组都按顺序收到前缀，最终文本与原文一致。接着让模型通过 `read` 读取独立工作目录的 `proof.txt`。提示中没有文件内的随机八位数。每组恰好一次调用和一次成功的匹配回执，回复与文件一致。

删除文件后，用原会话编号和主对话编号重新打开。两种磁盘环境均更换进程，Android 仅在首轮导入配置，第二个进程使用已保存的偏好与模型文件。[Android 内存模式](../app/src/androidTest/java/com/eitanliu/javascript/sample/RoamLiveTest.kt)在同一进程复用存储实例，重建服务和 Worker。六组都读回 7 条历史消息，模型在没有再次调用工具的情况下复述了原数字。内存卷不能跨进程恢复，切回磁盘不会合并两份会话。

短回答可能看不到中间文本。首次短文对照中 Android Responses 只观察到完整结果。锁定版本的[生成进度](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/durable/src/harness/generation.ts)默认按 100 毫秒间隔提交，中间更新次数随响应速度和调度变化。另有一次原生启动在创建会话前超时，重新启动后通过。

## 真实工作目录与七轮工具对话

2026-12-27 用同一份项目配置和 `deepseek-flash` 单独进行七轮验证。两种协议都经过官方服务、会话 Worker 和 `AgentConversation`。每组在真实工作目录中创建独立子目录，前六轮分别核对调用名称、调用编号、成功回执、模型回复和实际副作用。

| 轮次 | 调用 | 核对内容 |
| --- | --- | --- |
| 1 | `read` | 读取 `proof.txt` 内的随机八位数，提示不含答案 |
| 2 | `write` | 用上一轮的数字创建 `task.txt`，内容为带编号的草稿 |
| 3 | `edit` | 把 `stage=draft` 改为 `stage=ready`，其余字节不变 |
| 4 | `bash` | 执行 `cat task.txt > checked.txt && cat checked.txt`，比对标准输出和两个文件 |
| 5 | Code Mode → [stdio MCP](../js/examples/pi-roam/test/assets/workspace-mcp.mjs) | 独立 Node 子脚本读取 Shell 写出的 `checked.txt`，核对状态，返回编号加 3 |
| 6 | Code Mode → [Streamable HTTP MCP](../js/examples/pi-roam/test/assets/http-mcp.mjs) | 传入上一轮的回执，回环服务用 SSE 分段返回再加 17 的结果 |
| 7 | 继续原会话 | 删除三个工作文件，重建服务与 Worker，按原会话和主对话编号找回历史。模型不调用工具复述最终数字 |

| 协议 | 原生 Node.js 磁盘 | Android 磁盘 | Android 内存 |
| --- | --- | --- | --- |
| Responses | 7/7 通过 | 7/7 通过 | 7/7 通过 |
| Anthropic Messages | 7/7 通过 | 7/7 通过 | 7/7 通过 |

每组均收到 6 条匹配的工具回执。两种 MCP 服务分别核对初始化、初始化通知、列举工具和一次真实调用，同时核对 Code Mode 内部的调用结果。原生 Node.js 与 Android 磁盘模式均在新进程中恢复，Android 内存模式在同一进程内重建服务。六组都读回 25 条历史消息，第七轮没有工具调用。短回复未观察到中间文本，流式文本的依据见上面的长文测试。

## 平台差异

| 项目 | Android 行为 |
| --- | --- |
| 启动方式 | 使用发布包的 `startServer`，生命周期随示例页面管理。未启动桌面 CLI 监督进程、系统服务、后台自启或远程中继 |
| 进程和 IPC | 官方 `fork` 入口由宿主单独核准，Worker 使用独立的 JavaScriptEngine isolate 和逻辑 PID。进程间消息只传值，不转交系统句柄。Worker 单独获准读写工作目录、Worker 数据目录及访问所选模型来源 |
| 编译缓存 | 保留官方插件缓存调用。系统引擎不接受桌面 V8 启动参数，`vm.Script` 只在同一会话内复用解析结果。缓存不能与原生 Node.js 或其他会话互换，不能强制执行 V8 垃圾回收 |
| 设备文件 | `/home` 和 `/state` 分别映射工作目录和当前会话存储目录。`/pi` 只读挂载到 `no_backup/pi/config/`，不随会话存储切换。内存卷用于同步加载 npm 模块和临时本地套接字 |
| Shell | 原生测试机有 Bash，Android 测试设备上的官方 `bash` 工具按上游逻辑回退到 `/system/bin/sh`。相对路径从实际工作目录解析，Shell 不识别运行库的虚拟挂载点。未安装的命令及 GNU Bash 特有语法不能保证可用 |
| MCP | 已验证本机 stdio 和回环 HTTP 服务。直接启动 `node` 脚本使用系统 JavaScriptEngine，不会在 Android Shell 内安装 Node、npm 或 npx。未验证外部服务的 OAuth 登录、原生扩展或远程机器 |
| SQLite | 服务和 Worker 使用原生 SQLite，支持新建、重开和持久化。纯原生示例仍发现 44 个插件，`pi.search` 和 `pi.context` 状态为 `off`，Worker 脚本为 27 份。不会创建搜索索引或删除已有索引 |
| 构建与扩展 | 首次安装和手动[切换版本](PI_UPDATE.md)共用安装目录。安装 Roam 保留当前 SDK 选择，工作文件与会话独立保存。未验证用户另外安装的第三方插件 |
| 模型与服务 | [兼容端点](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/apps/roam/plugins/providers/README.md)直接读取配置目录中的 `models.json`。文件含明文密钥，不在工作目录复制，也不向页面传送密钥。Responses、Anthropic Messages 在官方会话接口上验证真实推理，Anthropic Messages 另测过网页交互。Chat Completions 验证了配置解析 |

## 复测

运行 `./gradlew :app:testPiRoam :app:assembleDebug :app:assembleDebugAndroidTest`。项目构建工具链使用 Node.js 24.24.0，安装时 npm 会提示上游要求 Node.js 26.15.1 或更高。基线复测只在启动 Worker 时去掉 Node.js 24 不识别的 `--managed-zone-memory`。用 Node.js 26.15.1 在 `js/examples/pi-roam` 执行 `npm test` 可保留上游全部默认启动参数。

设备安装两个 APK 后，首次联网运行 `RoamUiTest`，验证自动安装、页面重建和网页登录。安装完成后断网重开，运行 `RoamUiTest` 和 `RoamTest`，核对本地复用、工作文件、MCP 和 Worker。已有版本的设备可直接离线运行。

在根目录用 Node.js 26.15.1 执行以下[真实测试](../js/examples/pi-roam/test/live.mjs)。使用[本项目配置](AI本地代理配置.md)，每条命令默认测试两种协议，会消耗服务额度。可追加 `--api openai-responses` 或 `--api anthropic-messages` 只测一种。原生测试使用独立临时目录中的提供程序配置，结束后删除。设备测试使用调试管道、独立偏好和测试目录，结束后清理，不改日常连接、工作目录或存储选择。

```sh
node js/examples/pi-roam/test/live.mjs --live
node js/examples/pi-roam/test/live.mjs --live --device "$ANDROID_SERIAL"
node js/examples/pi-roam/test/live.mjs --live --device "$ANDROID_SERIAL" --memory
```

在上述命令后加 `--tools` 运行七轮工具对话，省略时运行长文流式测试。原生工具测试默认在 `build/roam-tools/work/` 下创建临时子目录，可用 `--workspace` 指定已有目录。设备使用示例选中的真实工作目录。测试结束仅清理本次创建的数据。两个 MCP 测试程序仅随测试资源提供，日常运行使用自己的配置。
