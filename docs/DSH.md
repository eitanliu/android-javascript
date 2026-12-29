# DeepSeek Harness

在示例应用中选择「DSH」。首次打开会按[官方 npm](https://www.npmjs.com/package/@deepseek-ai/dsh) 的 `latest` 标签解析版本，下载、校验并编译，在本机验证登录和首页后启动。安装不需要 API Key。返回会取消未完成的安装，重新进入可复用已校验的依赖包。

安装完成后可以断网重开网页、查看本地记录。要调用模型，在[官方 Web 界面](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/web-app/README.md)中添加 API Key 或打开模型设置。DSH 和 Pi 分别管理连接与凭据。

## 版本与文件

- 页面右上角的「版本」会检查更新。「官方推荐」对应 npm 的 `latest`，「预览版」对应不同的 `next`。可下载并切换，也可直接使用已安装版本。切换会重启服务。下载、编译或验证失败时保留原选择。
- 「Node.js → 工作目录」对应 `/workspace`。首次启动通过官方工作区接口注册这个目录。切换版本保留工作文件、设置和会话。旧版可能无法识别新版写入的数据，回退程序不会回滚文件。
- 在手机网页保存 API Key 时，[官方凭据服务](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/credentials/credentials-local/README.zh.md)直接读写应用私有的 `no_backup/dsh/config/.credentials.yaml`。模型设置按名称引用密钥，DeepSeek 默认使用 `DEEPSEEK_API_KEY`。文件未额外加密，应用身份的程序可以读取。
- 版本目录为 `no_backup/dsh/versions/<版本>/`，当前选择记录在 `no_backup/dsh/selected`。用户目录的快照 `no_backup/dsh/state.json` 保存界面设置和会话。旧版首次启动时先迁出原有凭据文件，服务启动成功后移除快照里的副本。若两份文件已存在且内容不同，启动会停止并保留两份文件。
- APK 仅包含设备安装所需的[宿主入口](../js/examples/dsh/host.mjs)、[编译脚本](../js/examples/dsh/compile.mjs)、[配置覆盖层](../js/examples/dsh/android.patch.yml)和依赖锁。官方服务、插件和网页从 npm 安装。本次 0.4.0-rc.2 在设备上安装后约占 148 MiB，依赖缓存和临时解包目录还需额外空间。

## Android 运行方式

[安装器](../app/src/main/java/com/eitanliu/javascript/sample/dsh/DshVersions.kt)使用应用的 npm 解析器和 esbuild，保留插件的包边界及官方前端分块，不执行 npm 安装脚本。ARM64 优先使用随应用提供的编译器，缺少同版原生程序时按需下载 esbuild WASM。

[本机服务](../app/src/main/java/com/eitanliu/javascript/sample/dsh/DshServer.kt)使用系统 JavaScriptEngine 运行 DSH 的 Web 配置和 Cordis 插件，监听 `127.0.0.1` 的临时端口。系统 WebView 通过官方登录地址取得会话 Cookie。模型网络授权覆盖官方 API 和用户在模型设置中配置的 HTTPS 来源，本地调试还支持回环 HTTP 地址。网页自身的联网行为由 WebView 管理。

- 按 Node 包规则解析已安装插件。需要桌面 Node 内部加载器的热重载关闭，程序更新通过重启会话生效。
- 文件锁由内存卷按打开实例处理，宿主另用文件锁独占用户快照。快照按批次整体保存，应用被强制终止时最后尚未提交的写入可能丢失。
- 工作目录通过宿主异步文件接口实时访问。同步回调可以读取已装入内存的包内数据。此示例没有授权 DSH 启动任意系统命令，也未提供桌面终端、电脑操作或原生扩展。依赖这些功能的工具不保证可用。

## 验证范围

2026-12-29 在 Android API 35 ARM64、系统 WebView 159.0.8154.58 上验证首次安装、断网重开、0.4.0-rc.1 升到 0.4.0-rc.2 及回退。另用不含原生编译器的测试包验证 WASM 编译、网页登录和会话恢复。

原生 Node.js 24.24.0、26.15.1 和 Android 系统引擎使用相同的本机 Messages 服务核对鉴权、请求内容、文本增量和结束事件。Android 网页测试还让官方 `read` 工具读取独立目录里的随机标记，核对回执后删除原文件，重开服务并从会话日志找回原问题、标记和回复。

### 真实模型对照

使用项目配置和 `deepseek-flash`，先通过官方服务保存连接、默认模型和凭据，关闭后重新启动。两端在发起请求前均确认凭据来自文件。使用网页同一套会话控制器发送消息，订阅 `agent/assistant-stream`，对照 `session/event` 中的正式消息和回执。

| 协议 | Node.js 24.24.0 文本增量 | Android API 35 文本增量 | 两端结果 |
| --- | ---: | ---: | --- |
| Anthropic Messages | 34 | 36 | 原文一致，读取工具回合通过 |
| OpenAI Responses | 32 | 35 | 原文一致，读取工具回合通过 |

首轮逐字核对 746 个字符。第二轮要求调用一次 `read`，读取临时工作目录的 `proof.txt`，提示中不提供文件里的 8 位随机数。核对模型发起的调用、调用编号、成功回执和后续模型回复。每组观察到 3 次推理 POST，均为 HTTP 200。增量数会随请求变化，统计的是本次会话的非空文本增量。

Android 初次直连时在发送请求体前收到 `ECONNRESET`。宿主为模型网络启用运行库的 [TLS 握手重连](NODE_MODULES.md)，只在初次握手被中断且请求头还未发出时重连一次。证书和原主机名校验保持开启，已发送的请求不会重放。

## 复测

`./gradlew testDsh` 单独安装原生 Node.js 的测试依赖并运行[官方 Web 服务对照](../js/examples/dsh/test/web.test.mjs)。仅构建应用不会运行该安装任务。

以下命令构建应用、安装测试包并执行设备测试。使用独立测试配置，`npmLive` 会访问 npm。模型响应来自回环测试服务，不发送到云端，也不读取日常模型凭据。

```sh
./gradlew :app:assembleDebug :app:assembleDebugAndroidTest
android install --device="$ANDROID_SERIAL" --apks=app/build/outputs/apk/debug/app-debug.apk
android install --device="$ANDROID_SERIAL" --apks=app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w \
  -e class com.eitanliu.javascript.sample.DshTest,com.eitanliu.javascript.sample.DshUiTest,com.eitanliu.javascript.sample.DshCredentialsTest \
  -e npmLive true -e dshFrom 0.4.0-rc.1 -e dshUpdate 0.4.0-rc.2 \
  com.eitanliu.javascript.sample.test/androidx.test.runner.AndroidJUnitRunner
```

[安装与升级测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/DshTest.kt)检查版本选择、取消、更新、回退和配置保留。省略 `dshFrom` 和 `dshUpdate` 可只验证默认版本。[网页测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/DshUiTest.kt)通过官方界面保存首次使用设置、发送消息，并在重开后从会话日志核对问题与回复。

[凭据测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/DshCredentialsTest.kt)覆盖旧快照迁出、保存、外部替换、重开和清除。手机端断网通过官方网页保存测试值后，强制停止并重新打开仍能识别模型。实际凭据文件权限为 `0600`。

### 真实接口

在项目根目录执行[真实测试](../js/examples/dsh/test/live.mjs)，使用 [local.properties](AI本地代理配置.md) 中的项目连接。仅显式传入 `--live` 才会调用推理服务并消耗额度。每条测试命令默认运行两种协议，可追加 `--api anthropic-messages` 或 `--api openai-responses`。原生会话需要官方平台文件锁扩展，使用锁文件安装可选依赖。设备使用上面安装的调试包和测试包，缺少指定版本时会从 npm 安装到临时目录。

```sh
npm --prefix js/examples/dsh ci --include=optional --ignore-scripts --no-audit --no-fund
node js/examples/dsh/test/live.mjs --live
node js/examples/dsh/test/live.mjs --live --device "$ANDROID_SERIAL"
```

测试配置和工作目录独立于日常使用的目录。设备通过调试版私有管道接收连接，推理时的新会话没有配置输入回调。结束时移除临时目录，只输出版本、协议、来源类型、计数和状态。
