# Pi AI 在 Android 系统引擎上的验证

## 运行示例

构建并安装示例，选择「Pi AI」。使用支持消息端口的系统 WebView。切换了整个应用的内核时先切回系统内核。

```sh
./gradlew :app:assembleDebug
android run --device="$ANDROID_SERIAL" --apks=app/build/outputs/apk/debug/app-debug.apk
```

### 在线对话

1. 进入「在线对话 → 配置连接」，选择协议，填写 Base URL 和 API Key。服务不需要认证时密钥留空。
2. 输入目标模型的完整标识，或点击「获取列表」选择服务实际返回的模型。列表不可用时仍可手动输入。切换服务、密钥、协议或模型会开始新对话。
3. 点击「应用」，输入消息并发送。回复按文本增量显示。后续请求携带此前成功的对话回合。点击「停止」会中断请求，保留已显示的文字，本轮不写入下一次请求。
4. 点击「工具示例」填入示例问题并启用乘法工具，再点击「发送」。也可以自行输入问题并勾选「乘法工具」。模型选择是否调用，实际调用时界面展示参数与计算结果。没有调用时会明确提示。

| 协议 | 示例 Base URL | SDK 请求路径 |
| --- | --- | --- |
| Chat Completions | `https://api.example.com/v1` | `/v1/chat/completions` |
| OpenAI Responses | `https://api.example.com/v1` | `/v1/responses` |
| Anthropic Messages | `https://api.example.com` | `/v1/messages` |

支持带前缀的网关路径和对应协议的完整请求地址。裸域名按 `/v1` 处理。远程服务使用 HTTPS，本机的 localhost、127.0.0.1、::1 和模拟器访问电脑的 10.0.2.2 可使用 HTTP。在线模式使用固定的[对话脚本](../js/examples/pi-ai/chat.mjs)，密钥不写入脚本、保存状态或 APK。当前会话在旋转时保留，进程结束后需重新配置。

### 开发机导入

推荐使用[设置脚本和命令说明](AI本地代理配置.md)自动完成设备选择、打开设置、传入配置和检查模型。下列命令用于单独运行每一步。

在本项目根目录执行命令，默认读取已被 Git 忽略的 `local.properties`。支持 `ai-domain` 和 `ai-domian`，密钥字段为 `ai-key`，模型可在 `ai-model`、命令参数或界面中指定。两种地址字段同时出现时需指向相同服务。普通构建不读取这些字段来生成应用资源。

```sh
node js/examples/pi-ai/live.mjs --list
```

在设备的连接设置里选择「从电脑导入」，然后在电脑上执行以下命令。将 `MODEL_ID` 设为列表中的模型标识。

```sh
node js/examples/pi-ai/live.mjs --model "$MODEL_ID" --device "$ANDROID_SERIAL"
```

默认使用 Chat Completions。可用 `--api openai-responses` 或 `--api anthropic-messages` 指定其他协议。电脑只通过标准输入向调试应用的私有命名管道发送所需字段，取消和完成后移除管道。点击「应用」后生效。发布版通过界面手动配置。

### 离线脚本

在编辑器直接点击「运行」仍使用离线示例。该会话不接收连接配置和网络授权。

[入口脚本](../app/src/main/java/com/eitanliu/javascript/sample/Examples.kt)导入官方 `fauxProvider()`。[本地工具](../js/examples/pi-ai/lookup.mjs)用 `complete()` 生成工具调用，用 `validateToolCall()` 校验参数，查出 `builtinModels()` 中的实际模型，再将工具结果提交给 `stream()` 并逐段拼接文本。默认结果如下。

```text
Pi AI 1.11.0 · faux · stop
lookup_model → gpt-4o-mini
openai-responses · 128000 tokens
```

将最后两个参数改为 `'anthropic', 'claude-haiku-4-5'` 可查到 `anthropic-messages` 和 200000。数字表示目录中的上下文窗口。回复来自[官方离线测试提供程序](https://docs.earendil.com/pi/latest/ai#faux-provider-for-tests)，不消耗云端令牌。换成不存在的模型会报告 `Unknown model`。点击「恢复示例」可还原默认查询。

## 包和加载

[依赖锁](../js/examples/pi-ai/package-lock.json)固定 `@earendil-works/pi-ai` 1.11.0。[准备脚本](../js/examples/pi-ai/prepare.mjs)跟踪构建时 Node.js 加载的文件，逐个复制到 APK 的 `assets/pi-ai/` 下。入口为 `chat.mjs` 和 `lookup.mjs`，依赖按原有 `node_modules/` 路径存放，包括包清单、`.manifest.json` 和 `_vendor/`。Android 使用 `NodeProject.load(context.assets, "pi-ai")` 读取目录，在运行时解析 `exports` 的 `import` 条件、子路径、重导出及带类型属性的 JSON。

Debug 和 Release 各有 630 个原始模块文件。运行库的测试 APK 另有八个测试脚本和七个分类、图像协议依赖，共 645 个模块文件。回环数据和二进制样本单独位于 `assets/pi-fixtures/`，不会作为项目模块加载。

应用声明联网权限，在线会话只授权用户选择的来源。示例包含 OpenAI 7.59.0、Anthropic SDK 0.129.0 及对应依赖。Android 直接运行原始 npm 文件，SDK 通过标准 `fetch` 读写请求。应用包与测试包分别生成 `assets/pi-ai/NOTICE.txt`，包含[对应版本的上游许可](https://github.com/earendil-works/pi/blob/v1.11.0/LICENSE)和实际所用的第三方声明。三个发布 AAR 不包含示例模块。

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
| 运行时标识 | 默认保留 Android 运行库身份，依赖未发现 `process.versions.node` 时使用 Web 客户端标识。设置 `SessionOptions(useNodeReleaseMetadata = true)` 后请求包含 Android、构建时 Node 版本和设备架构，执行引擎仍是系统沙箱 |
| [请求和响应](../js/test/contracts/parity-fetch.js) | 表单重复字段、文件名、二进制内容、空正文、克隆、流读取和取消。设备另测实际表单回显与读取中关闭会话 |

### 文件与分类的回环验证

2026-12-25 使用[同一份客户端脚本](../js/examples/pi-ai/test/operations.mjs)和[回环服务](../js/examples/pi-ai/test/service.mjs)对照原生 Node.js 与系统引擎。设备在两个独立的 JavaScriptEngine 会话中运行客户端和服务。服务只监听回环端口，客户端只可访问该来源，文件用例额外授权一个只读临时目录。测试使用固定字节和预设响应，不读取个人配置，不向外部服务上传文件或请求分类。

| 功能 | 结果 |
| --- | --- |
| 文件上传 | 两套 SDK 分别使用内嵌数据和临时目录中的文件。中文文件名、MIME 类型、NUL、非 UTF-8 字节及换行都能完整到达服务端。OpenAI 的流式上传在收到前 5 字节的回执后才读取剩余内容，Anthropic 的文件转换先收集异步迭代器 |
| 下载与分页 | 下载内容与上传的 16 字节一致，从对象 URL 读取第 1 至 3 字节得到 206 和 `ff0d0a`。两边都取得两个文件并对缺失资源返回 404。OpenAI 使用 `has_more` 和 `after`，Anthropic 使用 `next_page` 和 `page` |
| 分类 | 使用 `classify()` 发送选择、评分和布尔问题。回环服务先返回 429，按重试头重新发送后成功。从乱序回复中按名称还原答案，输入 10、输出 4、缓存读 6、缓存写 2，合计 22 个 Token |
| 失败与取消 | 缺少一个分类答案时返回 `error` 和空答案，保留响应中的用量。预先取消返回 `aborted`，服务端没有收到额外请求 |

两套文件客户端各发出 6 次请求，分类客户端发出 3 次。设备对比方法、路径、查询参数、鉴权方式、解析后的表单字段与文件字节、分类请求正文以及客户端结果。表单随机分隔符和运行环境标识不参与比较。分类结果只用于验证协议处理，不代表模型预测效果。

### 图片输入、图像生成与工具回传

[图像测试](../js/examples/pi-ai/test/images.test.mjs)调用原始 SDK 的 `stream()`、`complete()`、`classify()` 和 [`generateImages()`](https://docs.earendil.com/pi/latest/ai)。原生 Node.js 24.24.0 记录请求和结果，[Android 设备用例](../runtime/src/androidTest/java/com/eitanliu/javascript/PiImageTest.kt)在授权临时目录和内存卷中各运行一次。两端使用同一份[客户端](../js/examples/pi-ai/test/image-operations.mjs)和[回环服务](../js/examples/pi-ai/test/image-service.mjs)，每次发出 25 个 POST 和 1 个 GET。

回环服务提供固定图文响应，也能按请求比例现场编码渐变 PNG。测试使用 [PNG 圆形](../js/examples/pi-ai/test/images/circle.png)和 [JPEG 方形](../js/examples/pi-ai/test/images/square.jpg)，核对完整 Base64 内容后才在记录中缩写。识图回复、分类概率和用量来自测试样本。这里验证 SDK、文件和网络行为，未调用云端识图或生图模型。

| 入口 | 验证内容 |
| --- | --- |
| 图片输入 | Responses、Chat Completions 和 Anthropic Messages 各发送两张图片。验证原始顺序、MIME 类型、URL 或 Base64 表示、两段文字和结束原因。图片分类另验证不支持图片的模型在发送前拒绝 |
| `openrouter-images` | 纯文本和两张参考图分别请求 `/images`。核对 `input_references`、比例和分辨率，解析带媒体类型的裸 Base64 和数据 URL，缺少媒体类型时报错 |
| `openrouter-chat-images` | 请求 `/chat/completions`，核对 `modalities`、`image_config`、文本与图片块顺序、响应编号和内容过滤 |
| `pi-image` | 请求 `/image`，核对 `context.input`、会话标识、元数据、图文输出和无效图片块。按 16:9 请求动态生成的 384×216 PNG，Android 解码后与原生端逐像素相同 |
| 图片保存与复用 | 通过 `fetch(data:…)` 取得字节流，直接交给 `fs.promises.writeFile`。用 `fs.openAsBlob` 重新读取后再发送参考图。另验证 1,180,403 字节 PNG 往返、HTTP 下载、克隆响应、图片头解析和字节一致性 |
| 工具历史 | 逐项核对成功与失败的工具消息。Responses 在 `function_call_output` 中携带图片，Chat Completions 在工具结果后追加含图用户消息，Messages 将错误结果中的图片移到工具结果之后 |
| 失败与取消 | 生图用例禁用自动重试，核对 429、不支持的输入、缺少提示和错误模型类型。预先取消不会发送请求，中途取消返回 `aborted` 且无图片，服务端观察到连接关闭 |

### 同一模型的两种真实协议

2026-12-25 使用本项目的同一服务和 `deepseek-flash`，分别在 Node.js 24.24.0 和 API 35 的系统 JavaScriptEngine 上执行两次。每次从新对话开始，先要求只回复「Pi AI 流式对话验证成功。」，再携带这一轮历史请求 `multiply(37, 46)`。每组共三次请求，第二回合用量包含模型提出工具调用和收到结果后的两次推理。

| 协议 | 环境 | 初测 Token（首轮 / 工具回合） | 复测 Token（首轮 / 工具回合） | 复测文本增量（首轮 / 工具回合） |
| --- | --- | ---: | ---: | ---: |
| Responses | Node.js | 69 / 935 | 82 / 935 | 2 / 1 |
| Responses | Android | 69 / 923 | 66 / 903 | 3 / 1 |
| Anthropic Messages | Node.js | 83 / 929 | 102 / 1049 | 2 / 1 |
| Anthropic Messages | Android | 73 / 927 | 69 / 929 | 3 / 1 |

所有首轮回复均符合提示，每次只调用一次乘法工具，模型在回传后均回复 `1702`。同一环境同一协议重测也会出现不同的分段和用量。表中数字来自本次服务响应，不能据此推算固定开销、价格或性能。

| 对照项 | Responses | Anthropic Messages |
| --- | --- | --- |
| 请求 | `POST /v1/responses`，使用 Bearer 认证 | `POST /v1/messages?beta=true`，使用 `x-api-key` |
| 文本增量 | `response.output_text.delta` | `content_block_delta` 内的 `text_delta` |
| 参数增量 | `response.function_call_arguments.delta` | `content_block_delta` 内的 `input_json_delta` |
| 工具回传 | `input` 中用 `call_id` 关联 `function_call` 和 `function_call_output` | 助手消息的 `tool_use.id` 对应后一条用户消息的 `tool_result.tool_use_id` |

协议字段和统计逻辑另用[固定回放](../js/examples/pi-ai/test/record.mjs)验证。原生 Node.js 记录两组各三次回环请求，设备运行相同的原始 npm 文件。两端逐项比对请求方法、路径、完整 JSON 正文、增量文字、工具参数、结果和用量。两种协议在固定响应下的首轮均为 8 个 Token，工具回合均为 16 个 Token，包含拆在数字中间的参数片段。

### Chat Completions 验证记录

2026-12-24 以 Chat Completions 协议和服务返回的 `deepseek-flash` 模型验证。本文不记录实际地址、个人密钥或其他本机参数。

| 用例 | 原生 Node.js 24.24.0 | Android API 35 系统 JavaScriptEngine |
| --- | --- | --- |
| 仅使用内置模块的[独立脚本](../app/src/androidTest/assets/node-client.cjs) | `https.get` 和 `fetch` 各返回 200，均读完 38 个模型，两份标识列表一致 | 仅装入该脚本，未加载任何 npm 包。两条路径同为 200，38 个模型，标识列表一致 |
| [在线对话](../js/examples/pi-ai/chat.mjs) | 收到 3 个文本增量，完整回复符合测试提示 | 最后一次复测收到 3 个文本增量，文字相同。前一次收到 2 段，服务可以自行决定分段 |
| 后续工具调用 | 模型请求 `multiply(37, 46)`，提交工具结果后收到 `1702` | 界面显示一次真实工具调用和计算结果，模型随后回复 `1702` |

本次服务在 Android 的初次 TLS 握手中断开。宿主为这个授权来源显式开启了 `retryDefaultTlsSite`，在请求头发送前用服务端默认站点完成系统 TLS 握手，仍验证证书链与原域名。详见[通用网络能力与限制](NODE_MODULES.md)。未针对 SDK 或模型名称在运行库里选择网络行为。

真实推理仅覆盖上述协议与模型，未验证 OAuth 登录、实际费用或所有提供程序。示例和测试都不在 Android 安装 Node.js，也不运行 npm 安装脚本。

## 复测

在项目根目录使用 Node.js 24。以下命令分开执行本机脚本与设备测试。设备端先确认 `ANDROID_SERIAL` 对应测试模拟器。

```sh
./gradlew testPiAi :runtime:assembleDebugAndroidTest
adb -s "$ANDROID_SERIAL" install -r runtime/build/outputs/apk/androidTest/debug/runtime-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w \
  -e class com.eitanliu.javascript.PiAiTest,com.eitanliu.javascript.PiImageTest,com.eitanliu.javascript.NetworkTest,com.eitanliu.javascript.HttpStreamTest,com.eitanliu.javascript.HttpUploadTest,com.eitanliu.javascript.FetchEncodingTest,com.eitanliu.javascript.HttpsHandshakeTest \
  com.eitanliu.javascript.test/androidx.test.runner.AndroidJUnitRunner
```

### 独立 Node.js 网络脚本

从根目录安装调试版和配套测试包。默认只访问本机回环服务，不读取个人配置。

```sh
./gradlew :app:assembleDebug :app:assembleDebugAndroidTest
adb -s "$ANDROID_SERIAL" install -r app/build/outputs/apk/debug/app-debug.apk
adb -s "$ANDROID_SERIAL" install -r app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w \
  -e class com.eitanliu.javascript.sample.NodeClientTest \
  com.eitanliu.javascript.sample.test/androidx.test.runner.AndroidJUnitRunner
```

需要在真实的 OpenAI 兼容来源核对模型列表时，在上面的仪器命令中加入 `-e live true`。启动后 60 秒内，在另一个终端从项目根目录执行 `node js/examples/pi-ai/live.mjs --device "$ANDROID_SERIAL"`。测试仅接收地址和凭据用于模型列表请求，结果只记录状态、条数和比较结果。

### 真实推理

以下命令显式调用配置的模型，可能消耗服务额度。常规构建、`testPiAi` 和默认仪器测试都不会执行它。

```sh
node js/examples/pi-ai/live.mjs --live --model "$MODEL_ID"
```

在原生 Node.js 中对照两个协议，以下命令各自启动一次新对话并输出两轮的文本增量、用量和回复匹配结果。

```sh
node js/examples/pi-ai/live.mjs --live --model deepseek-flash --api openai-responses
node js/examples/pi-ai/live.mjs --live --model deepseek-flash --api anthropic-messages
```

设备端先设置其中一个协议，保持乘法工具未勾选，发送「请仅回复以下文字，不加其他内容：Pi AI 流式对话验证成功。」。收到完整回复后点击「工具示例」并发送。记录结果后切换协议，以空历史重复上述过程。

```sh
python3 scripts/save_ai_config.py --serial "$ANDROID_SERIAL" --model deepseek-flash --api openai-responses
python3 scripts/save_ai_config.py --serial "$ANDROID_SERIAL" --model deepseek-flash --api anthropic-messages
```
