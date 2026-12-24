# Pi AI 在 Android 系统引擎上的验证

## 运行示例

构建并安装示例，选择「Pi AI」和「运行」。使用支持消息端口的系统 WebView。切换了整个应用的内核时先切回系统内核。

```sh
./gradlew :app:assembleDebug
android run --device="$ANDROID_SERIAL" --apks=app/build/outputs/apk/debug/app-debug.apk
```

[入口脚本](../app/src/main/java/com/eitanliu/javascript/sample/Examples.kt)导入官方 `fauxProvider()`。[本地工具](../js/examples/pi-ai/lookup.mjs)用 `complete()` 生成工具调用，用 `validateToolCall()` 校验参数，查出 `builtinModels()` 中的实际模型，再将工具结果提交给 `stream()` 并逐段拼接文本。默认结果如下。

```text
Pi AI 1.11.0 · faux · stop
lookup_model → gpt-4o-mini
openai-responses · 128000 tokens
```

将最后两个参数改为 `'anthropic', 'claude-haiku-4-5'` 可查到 `anthropic-messages` 和 200000。数字表示目录中的上下文窗口。回复来自[官方离线测试提供程序](https://docs.earendil.com/pi/latest/ai#faux-provider-for-tests)，不消耗云端令牌。换成不存在的模型会报告 `Unknown model`。点击「恢复示例」可还原默认查询。

## 包和加载

[依赖锁](../js/examples/pi-ai/package-lock.json)固定 `@earendil-works/pi-ai` 1.11.0。[准备脚本](../js/examples/pi-ai/prepare.mjs)跟踪构建时 Node.js 加载的文件，原样保留 npm 的包清单、ES 模块和 JSON 目录。Android 在运行时解析 `exports` 的 `import` 条件、子路径、重导出及带类型属性的 JSON。示例只带离线所需的模块，未包含所有延迟加载入口。

应用没有联网权限，也不读取个人凭据。测试包额外包含 OpenAI 7.59.0、Anthropic SDK 0.129.0 及对应依赖，凭据测试只注入固定的本地样本。两种产物分别生成 `assets/pi-ai/NOTICE.txt`，包含[对应版本的上游许可](https://github.com/earendil-works/pi/blob/v1.11.0/LICENSE)和实际所用的第三方声明。

## 已验证范围

2026-12-24 使用 Node.js 24.24.0、arm64 Android API 35 完整模拟器和系统 WebView 159.0.8154.107。进入示例后验证明暗主题、编辑模型、恢复示例和重复运行。API 37 的 `android apksim` 能显示示例，但 WebView 145 未能绑定沙箱服务。API 35 初始 WebView 124 会报告缺少消息端口。

| 场景 | 结果 |
| --- | --- |
| [离线对照](../js/examples/pi-ai/test/offline.mjs) | 43 个提供程序、1747 个对话模型、90 个图像模型和 122 个分类模型。模型目录数量不代表已连接对应的服务 |
| 会话与工具 | 验证工具调用增量、字符串参数转整数、无效参数、空响应队列、预先取消和流式结束。默认文件模式和内存卷分别开关 Node.js 发行信息 |
| 凭据解析 | 供应商只读测试注入的环境值。为 OpenAI 工厂提供本地凭据时可列出 39 个对话模型，空配置下可用列表为空 |
| [本地协议对照](../js/examples/pi-ai/test/network.test.mjs) | 原生 Node.js 和 [Android 系统引擎](../runtime/src/androidTest/java/com/eitanliu/javascript/PiAiTest.kt)使用实际 SDK 请求回环服务。覆盖 OpenAI Responses、OpenAI 兼容 Chat Completions 和 Anthropic Messages |
| 增量交付 | 服务端等待脚本确认第一个 `text_delta` 才发送末段，中途拆开一个 UTF-8 汉字。三种协议都按顺序读出 `Pi ` 和 `你好`，结束状态为 `stop`，输入 5、输出 3、合计 8 来自测试响应 |
| 中断与错误 | 首段后取消得到 `aborted`，服务端确认连接关闭。Chat Completions 多一次 `text_end`，Anthropic 保留首段输入用量。401 按各提供程序实际格式交付错误 |
| 内存卷加载 | 复用共享依赖的分析结果，文件写入和重命名后清除分析缓存。[本机回归](../js/test/packages.test.cjs)覆盖改写、替换包入口、失败后重试和已有模块缓存 |
| 运行时标识 | 默认保留 Android 运行库身份，Pi AI 在未发现 `process.versions.node` 时将客户端标记为 `browser`。设置 `SessionOptions(useNodeReleaseMetadata = true)` 后请求包含 Android、构建时 Node 版本和设备架构，执行引擎仍是系统沙箱 |
| [请求和响应](../js/test/contracts/parity-fetch.js) | 表单重复字段、文件名、二进制内容、空正文、克隆、流读取和取消。设备另测实际表单回显与读取中关闭会话 |

未使用公网密钥，未验证真实推理、付费、OAuth 登录或全部供应商的请求协议。请求体仍按整包发送。示例与测试都没有在设备上安装 Node.js 或执行 npm 安装脚本。

## 复测

在项目根目录使用 Node.js 24。以下命令分开执行本机脚本与设备测试。设备端先确认 `ANDROID_SERIAL` 对应测试模拟器。

```sh
./gradlew testPiAi :runtime:assembleDebugAndroidTest
adb -s "$ANDROID_SERIAL" install -r runtime/build/outputs/apk/androidTest/debug/runtime-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w \
  -e class com.eitanliu.javascript.PiAiTest,com.eitanliu.javascript.NetworkTest \
  com.eitanliu.javascript.test/androidx.test.runner.AndroidJUnitRunner
```
