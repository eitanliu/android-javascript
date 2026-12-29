# Pi AI、Pi Durable 与 Pi Roam 在 Android 系统引擎上的验证

## 运行示例

构建并安装示例，选择「Pi AI」。使用提供 JavaScriptEngine 沙箱和消息端口的 WebView。若整个应用正在使用 Gecko，先切回「跟随系统」或已安装的官方渠道。

```sh
./gradlew :app:assembleDebug
android run --device="$ANDROID_SERIAL" --apks=app/build/outputs/apk/debug/app-debug.apk
```

### 在线对话

1. 在「Pi AI」示例页或对话页点击「连接设置」，选择协议，填写 Base URL 和 API Key。服务不需要认证时密钥留空。
2. 输入目标模型的完整标识，或点击模型栏右侧的刷新图标获取列表。列表不可用时仍可手动输入。
3. 点击「应用」后进入「在线对话」，输入消息并点击发送图标。回复按文本增量显示。普通对话只把成功回合写入下一次请求。点击停止图标可中断请求并保留当前屏幕上已有的文字。
4. 点击「工具示例」填入示例问题并启用乘法工具，再发送消息。也可以自行输入问题并勾选「乘法工具」。模型选择是否调用，实际调用时界面展示参数与计算结果。没有调用时会明确提示。

| 协议 | 示例 Base URL | SDK 请求路径 |
| --- | --- | --- |
| Chat Completions | `https://api.example.com/v1` | `/v1/chat/completions` |
| OpenAI Responses | `https://api.example.com/v1` | `/v1/responses` |
| Anthropic Messages | `https://api.example.com` | `/v1/messages` |

支持带前缀的网关路径和对应协议的完整请求地址。裸域名按 `/v1` 处理。远程服务使用 HTTPS，本机的 localhost、127.0.0.1、::1 和模拟器访问电脑的 10.0.2.2 可使用 HTTP。

Pi AI、Durable 和 Roam 共用一份[连接设置](../app/src/main/java/com/eitanliu/javascript/sample/pi/PiSettings.kt)。点击「应用」后，协议、地址、密钥和模型以明文写入应用私有的 `SharedPreferences`，并同步更新 Roam 配置目录下的 `models.json`。两处均在应用私有空间，重启时以 Android 偏好为准。配置不参与备份和设备迁移。应用身份的终端能读取密钥。点击「清除配置」会移除共用连接及其对应的提供商，保留磁盘上的历史和工作文件。

在 Pi 示例页、对话页或 Roam 页点击「磁盘」或「内存」可切换会话存储，三个入口共用同一选择。默认磁盘模式，重启后恢复原有数据。内存模式通过[通用 Node 目录授权](NODE_MODULES.md)重开临时记录，切回磁盘或进程退出后丢弃。应用会记住模式，重新启动内存模式时得到空卷。两种模式不互相复制数据，连接、脚本草稿和真实工作目录不随模式切换。

普通对话按连接保存模型消息、界面记录和工具开关。切换连接会载入对应的历史，切回原配置可以接续。点击「新对话」会归档当前会话并从空白开始。在线模式使用固定的[对话脚本](../js/examples/pi-ai/chat.mjs)，不会把连接参数注入可编辑示例。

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

在「Pi AI」页通过下拉菜单选择示例，每项的修改会单独保存到应用私有目录，重启后恢复。「恢复示例」只移除当前脚本的草稿。「运行」只执行离线示例。可编辑脚本不接收连接配置或网络授权。「模型查询」可通过 `node:fs` 访问「Node.js → 工作目录」中的真实文件。Durable 和 Code Mode 使用当前模式下的独立目录。

同一菜单的「Pi Roam」首次打开时自动下载并编译当前版本，此后可离线启动本机服务和官方网页。使用内置 Pi AI 和 Durable 无需安装 Roam。详见 [Pi Roam 双端验证](PI_ROAM.md)。

[入口脚本](../app/src/main/java/com/eitanliu/javascript/sample/pi/PiAiExample.kt)导入官方 `fauxProvider()`。[本地工具](../js/examples/pi-ai/lookup.mjs)用 `complete()` 生成工具调用，用 `validateToolCall()` 校验参数，查出 `builtinModels()` 中的实际模型，再将工具结果提交给 `stream()` 并逐段拼接文本。默认结果如下。

```text
Pi AI 1.12.0 · faux · stop
lookup_model → gpt-4o-mini
openai-responses · 128000 tokens
```

将最后两个参数改为 `'anthropic', 'claude-haiku-4-5'` 可查到 `anthropic-messages` 和 200000。数字表示目录中的上下文窗口。回复来自[官方离线测试提供程序](https://docs.earendil.com/pi/latest/ai#faux-provider-for-tests)，不消耗云端令牌。换成不存在的模型会报告 `Unknown model`。点击「恢复示例」可还原默认查询。

## Pi Durable

按 [Pi Durable 官方文档](https://docs.earendil.com/pi/latest/durable)接入。Durable 对话与普通对话按连接分别存储，离线示例各用独立目录，磁盘模式在应用重启后仍可读取已提交的数据。

[逐项对照](PI_DURABLE.md)收录官方 00–48 号示例、四种存储后端、执行环境、真实流式推理和平台差异。

### 快速开始

1. 选择「Pi AI → 模型查询 ▾ → Pi Durable」，点击「运行」。默认显示 `assistant · done` 和 `Echo · Pi Durable`。修改输入再运行，观察返回的助手消息。离线回显使用官方 `fauxProvider()`。
2. [快速开始脚本](../js/examples/pi-ai/quick-start.mjs)通过 `Harness.open` 打开支持 `fsync` 的 JSONL 存储，创建根会话，提交输入并等待结算。只在输入完成后通过 `root.commit` 读取对应的 `AssistantEntry`，最后关闭 Harness。
3. [提供程序对照](../js/examples/pi-ai/test/durable.mjs)使用文档中的 `openaiProvider()`、`gpt-6-sol` 和法国首都问题。原生 Node.js 与 Android 都经过官方 SDK 生成流式请求，传输层返回固定的两段文本，提交记录为 `Paris`。此用例不调用该模型的真实服务。

### 挂起与恢复

选择「挂起与恢复」并运行。[示例](../js/examples/pi-ai/recovery.mjs)在第一个系统会话里通过 Code Mode 执行 `6 × 7`，工具等待增量信号时保存检查点和 JSONL 日志。调度器报告没有活动任务后关闭会话。第二个系统会话只接收任务和提交编号，使用同一目录重新打开日志并调用 `resume()`。发送增量后，已完成的乘法不会再次执行。

默认显示 `42 + 1 = 43`、`42 × 2 = 84`。把 `amount` 改为 5 后，第一行变成 `42 + 5 = 47`，下一轮从 `load('product')` 读取的仍是 42。挂起后保留 `pending.json`，下次运行先恢复未完成的任务。结果已经提交但展示脚本失败时，再次运行读取原结果。成功后清除挂起标识，保留日志，新任务使用新的请求编号。

原生测试依次启动四个进程，Android 磁盘测试依次创建四个 isolate，分别挂起、只读查看、恢复和复查。只读打开跳过残缺尾行且不改动文件，可写打开修复残行。相同 `requestId` 命中原提交，不增加模型调用。内存卷在同一会话内重开日志。另用两端各自生成的挂起日志在另一端继续执行，验证双向兼容。日志存储采用官方 `openNodeJsonlStorage`，磁盘用例开启 `fsync`。

### SQLite 恢复

选择「SQLite 恢复」并运行。第一份系统会话调用 [`openNodeSqliteStorage`](https://docs.earendil.com/pi/latest/durable#persist-and-resume) 保存默认 Worker 沙箱中挂起的任务，第二份会话从原文件恢复。默认增量为 5，显示 `SQLite · done` 和 `47 → 84`。修改增量可以改变第一个结果，第二个结果取自仍为 42 的持久化值。数据库保存在示例自己的 `session.sqlite`，挂起标识与 JSONL 示例使用相同的恢复流程。

[SQLite 复测](../js/examples/pi-ai/test/sqlite-recovery.mjs)还验证同一文件中的两个表名前缀、WAL、完整性检查和只读查看。只读数据库能执行查询。当前 SDK 在存储初始化时还会执行迁移表的写操作，直接以 `mode: 'read-only'` 打开存储时两端都报告 `SQLITE_READONLY`。按文档正常打开 SQLite 存储并向 Harness 提供 `readOnly: true` 可以查看待处理提交，运行任务则报告 `ReadOnlySession`。

节点间接续时仅传递 SQLite 文件和任务标识。Android 读取原生文件，发送增量 1 后得到 43、84。原生 Node.js 读取 Android 文件，发送增量 5 后得到 47、84。两个方向都未重做乘法。SQLite 连接、文件同步和锁的边界见[模块清单](NODE_MODULES.md)。

### Code Mode

选择「Code Mode」后，编辑器接收 QuickJS 脚本。只能调用示例注册的乘法工具，不能访问宿主的 `process`、`require`、`host`、`android` 或 `fetch`。默认脚本成功后，下一次运行 `text(load('product'))` 仍能得到 42。可运行 `text(await api('multiply'))` 查询签名，也可以用下例验证两个并行工具。预期输出两条 `multiply · ok` 和 `42,72`。

```js
const products = await Promise.all([
  tools.multiply({ a: 6, b: 7 }),
  tools.multiply({ a: 8, b: 9 }),
])
text(products.join(','))
```

| 内置沙箱 | 原生 Node.js | Android 系统 JavaScriptEngine |
| --- | --- | --- |
| `CodemodeSandbox` | 默认 Worker 模式通过工具、状态、分支和重放对照 | [编辑器](../js/examples/pi-ai/codemode.mjs)和在线工具直接使用默认类。模块在子会话重新编译，宿主协调中断标志，持续计算由 `Worker.terminate()` 终止 |
| `InlineCodemodeSandbox` | 通过 | JSONL 恢复示例在当前 isolate 中运行独立 QuickJS VM。计算期间调用线程会被占用，内置中断预算可中止持续计算 |
| `RemoteCodemodeSandbox` | 通过 | [独立沙箱对照](../js/examples/pi-ai/isolated.mjs)用本地 Worker 连接[官方服务端入口](../js/examples/pi-ai/codemode-worker.mjs)。子会话自行按需编译 WASM，父会话执行工具。无需远程服务 |

默认沙箱的[双端场景](../js/examples/pi-ai/test/durable.mjs)包含 12 次实际 Worker 启动和退出，覆盖工具回合、状态分支、逆序回包、持续计算取消和取消后再运行。Android 默认文件模式与内存卷分别核对运行指纹和退出回执。共享区使用消息边界和宿主原子操作协调，无法保证运行中的 WASM 立即观察到另一线程的写入，详见[兼容边界](NODE_MODULES.md)。

三种实现都使用原包的 QuickJS VM。脚本失败不会提交本次写入。分支从分叉点继承状态，后续写入相互独立。确定性测试传入相同时钟与随机种子，把序号 2 的结果先交付，仍按 1、2 消费。只有虚拟机指纹一致的执行环境才能接续同一份脚本重放记录。

### Durable 对话

在「Pi Durable」「挂起与恢复」或「Code Mode」下进入「Durable 对话」。先配置连接，再发送普通问题。点击「工具示例」会开启 Code Mode 并填入乘法请求，发送后可核对工具输出、回复、成功次数和用量。模型决定是否调用工具。这里的代码由模型提供，离线编辑器里的草稿不会上传。

[在线入口](../js/examples/pi-ai/durable-chat.mjs)通过 `root.watch()` 读取生成中的文本，使用已提交的助手记录补齐尾段。每轮直接重开所选存储中的 `conversation/`，通过官方 JSONL 存储写入提交，启用 `fsync`。界面记录和工具开关在回合成功后另行保存。中断请求不会回滚已经提交的日志，正在生成的文本可能尚未保存。

## 包和加载

[依赖锁](../js/examples/pi-ai/package-lock.json)固定 `@earendil-works/pi-ai`、`pi-durable`、`pi-codemode` 和 `chord` 1.12.0。Code Mode 使用上游锁定的 `quickjs-wasi` 3.6.2。[准备脚本](../js/examples/pi-ai/prepare.mjs)跟踪构建时 Node.js 加载的文件，逐个复制到 APK 的 `assets/pi-ai/` 下。入口、依赖、包清单、`.manifest.json`、`_vendor/` 和 `quickjs.wasm` 均保留相对路径。Android 使用 `NodeProject.load(context.assets, "pi-ai")` 登记项目，在运行时解析 `exports` 的 `import` 条件、子路径、重导出及带类型属性的 JSON。WASM 通过官方 `loadQuickJSWasm()` 按需读取和编译。

Debug 和 Release 的 `assets/pi-ai/` 各有 744 个文件，运行库测试 APK 有 1074 个，均不计许可文件。回环数据、挂起日志、SQLite 样本和图片单独位于测试 APK 的 `assets/pi-fixtures/`，不会作为项目模块加载。

应用声明联网权限，在线会话只授权用户选择的来源。示例包含 OpenAI 7.59.0、Anthropic SDK 0.129.0 及对应依赖。Android 直接运行原始 npm 文件，SDK 通过标准 `fetch` 读写请求。应用包与测试包分别生成 `assets/pi-ai/NOTICE.txt`，包含[对应版本的上游许可](https://github.com/earendil-works/pi/blob/v1.12.0/LICENSE)和实际所用的第三方声明。三个发布 AAR 不包含示例模块。

## 已验证范围

2026-12-27 在 API 35 arm64 完整模拟器和系统 WebView 159.0.8154.107 上强制停止应用后重开。普通对话使用 Responses 完成乘法，重启后显示原消息。Durable 使用 Anthropic Messages 完成相同工具回合，重启后仅要求重复上一答案，收到 `1702`，没有再次调用工具。两次都使用项目配置的 `deepseek-flash`。另验证切换连接、清除设置、归档对话、Code Mode 状态和 JSONL、SQLite 的中断恢复。

2026-12-24 使用 Node.js 24.24.0、arm64 Android API 35 完整模拟器和系统 WebView 159.0.8154.107。进入示例后验证明暗主题、编辑模型、恢复示例和重复运行。API 35 初始 WebView 124 会报告缺少消息端口。

| 场景 | 结果 |
| --- | --- |
| [离线对照](../js/examples/pi-ai/test/offline.mjs) | 43 个提供程序、1747 个对话模型、90 个图像模型和 122 个分类模型。模型目录数量不代表已连接对应的服务 |
| 会话与工具 | 验证工具调用增量、字符串参数转整数、无效参数、空响应队列、预先取消和流式结束。默认文件模式和内存卷分别开关 Node.js 发行信息 |
| 凭据解析 | 供应商只读测试注入的环境值。为 OpenAI 工厂提供本地凭据时可列出 39 个对话模型，空配置下可用列表为空 |
| [本地协议对照](../js/examples/pi-ai/test/network.test.mjs) | 原生 Node.js 和 [Android 系统引擎](../runtime/src/androidTest/java/android/jsruntime/pi/PiAiTest.kt)使用实际 SDK 请求回环服务。覆盖 OpenAI Responses、OpenAI 兼容 Chat Completions 和 Anthropic Messages |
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

[图像测试](../js/examples/pi-ai/test/images.test.mjs)调用原始 SDK 的 `stream()`、`complete()`、`classify()` 和 [`generateImages()`](https://docs.earendil.com/pi/latest/ai)。原生 Node.js 24.24.0 记录请求和结果，[Android 设备用例](../runtime/src/androidTest/java/android/jsruntime/pi/PiImageTest.kt)在授权临时目录和内存卷中各运行一次。两端使用同一份[客户端](../js/examples/pi-ai/test/image-operations.mjs)和[回环服务](../js/examples/pi-ai/test/image-service.mjs)，每次发出 25 个 POST 和 1 个 GET。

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

### Pi Durable 协议与真实推理

2026-12-26 使用 Pi 1.12.0、Node.js 24.24.0、API 35 arm64 完整模拟器和系统 WebView 159.0.8154.107。以下两组结果分别来自固定响应和真实模型。

- [固定响应](../js/examples/pi-ai/test/durable-exchange.mjs)覆盖 Chat Completions、Responses、Anthropic Messages。回环服务收到首段 `Pi ` 的回执后才发出末段 `你好`。第二轮从上一轮快照恢复内容，第三次请求带有内置沙箱执行的乘法结果 `1702`。首轮用量 8 个 Token，工具回合 16 个。两端核对协议、请求路径和正文，单独检查 Responses 缓存标识在恢复前后一致，忽略工具输出中的实际耗时数值。另验 401、收到首段后取消、请求中断及免密请求没有认证头。
- [真实服务](../js/examples/pi-ai/test/live-durable.mjs)沿用本项目配置，两种协议使用同一模型 `deepseek-flash`。第一轮询问法国首都，第二轮要求模型通过 `codemode` 调用 `tools.multiply`。两端均匹配 `Paris` 和 `1702`，工具回合各有 1 次成功的 Code Mode 记录、1 次嵌套乘法和 1 次本地执行。最后一次复测每轮只观察到一次文本更新，分段到达由上面的回环用例验证。

| 协议 | Node.js 首轮 / 工具回合 Token | Android 首轮 / 工具回合 Token |
| --- | --- | --- |
| Responses | 54 / 1536 | 59 / 1692 |
| Anthropic Messages | 55 / 1568 | 61 / 1588 |

表中数字是最后一次独立请求返回的用量。模型每次生成可能不同，不能据此比较两端速度或费用。未对 Durable 的 Chat Completions 发起真实推理。

### 同一模型的两种真实协议

2026 年 12 月 25 日和 26 日使用本项目的同一服务和 `deepseek-flash`，分别在 Node.js 24.24.0 和 API 35 的系统 JavaScriptEngine 上验证 Pi 1.11.0 和 1.12.0。每次从新对话开始，先要求只回复「Pi AI 流式对话验证成功。」，再携带这一轮历史请求 `multiply(37, 46)`。每组共三次请求，第二回合用量包含模型提出工具调用和收到结果后的两次推理。

| 协议 | 环境 | 1.11.0 Token（首轮 / 工具回合） | 1.12.0 Token（首轮 / 工具回合） | 1.12.0 文本增量（首轮 / 工具回合） |
| --- | --- | ---: | ---: | ---: |
| Responses | Node.js | 82 / 935 | 95 / 971 | 2 / 1 |
| Responses | Android | 66 / 903 | 66 / 917 | 2 / 1 |
| Anthropic Messages | Node.js | 102 / 1049 | 84 / 953 | 2 / 1 |
| Anthropic Messages | Android | 69 / 929 | 71 / 927 | 2 / 1 |

所有首轮回复均符合提示，每次只调用一次乘法工具，模型在回传后均回复 `1702`。同一环境同一协议重测也会出现不同的分段和用量。表中数字来自本次服务响应，不能据此推算固定开销、价格或性能。

| 对照项 | Responses | Anthropic Messages |
| --- | --- | --- |
| 请求 | `POST /v1/responses`，使用 Bearer 认证 | `POST /v1/messages?beta=true`，使用 `x-api-key` |
| 文本增量 | `response.output_text.delta` | `content_block_delta` 内的 `text_delta` |
| 参数增量 | `response.function_call_arguments.delta` | `content_block_delta` 内的 `input_json_delta` |
| 工具回传 | `input` 中用 `call_id` 关联 `function_call` 和 `function_call_output` | 助手消息的 `tool_use.id` 对应后一条用户消息的 `tool_result.tool_use_id` |

协议字段和统计逻辑另用[固定回放](../js/examples/pi-ai/test/record.mjs)验证。原生 Node.js 记录两组各三次回环请求，设备运行相同的原始 npm 文件。两端逐项比对请求方法、路径、完整 JSON 正文、增量文字、工具参数、结果和用量。两种协议在固定响应下的首轮均为 8 个 Token，工具回合均为 16 个 Token，包含拆在数字中间的参数片段。

### 长文流式结果

2026-12-27 使用项目的 Node.js 24.24.0 和 Android API 35 arm64 系统 JavaScriptEngine，模型均为 `deepseek-flash`。每次只发送一个问题。下面统计完整答案交付之前的非空前缀数，八次回复都按顺序增长，最终 746 个字符与原文逐字一致，未调用工具。

| 协议 | Pi AI 原生 | Pi AI Android | Durable 原生 | Durable Android |
| --- | ---: | ---: | ---: | ---: |
| Responses | 35 | 33 | 7 | 2 |
| Anthropic Messages | 33 | 36 | 5 | 4 |

Pi AI 逐次接收文本增量，Durable 由会话订阅者观察已经提交的更新。分段数量随生成速度和调度变化。Roam 使用同一份原文，见 [Roam 流式结果](PI_ROAM.md)。

### 工作目录、工具调用和多轮恢复

2026-12-27 使用 Pi 1.12.0、独立的 Node.js 26.15.1 对照进程、Android API 35 arm64 系统 JavaScriptEngine 和项目配置的 `deepseek-flash`。Responses、Anthropic Messages 在两个入口和两端都完成普通对话与乘法调用，每个工具回合只执行一次并回复 `1702`。Pi AI 的首轮各收到 3 次文本增量，Durable 的短回复各观察到 1 次文本更新。

[工作目录测试](../js/examples/pi-roam/test/assets/sdk-workspace.mjs)使用与 [Roam](PI_ROAM.md) 相同的[七轮步骤和断言](../js/examples/pi-roam/test/assets/workspace-turns.mjs)，不启动 Roam 服务。前三轮分别读取随机编号、写入草稿、定点编辑状态。第四轮让 `bash` 工具在目录内执行命令并核对实际文件。第五轮通过 stdio MCP 读取命令输出文件，第六轮把结果交给 Streamable HTTP MCP，最后删除工作文件，重新打开历史，要求模型直接复述上一轮的数字。

| 入口 | 工具如何执行 | 重开后读到的消息 |
| --- | --- | --- |
| [Pi AI](https://docs.earendil.com/pi/latest/ai) | 调用方用 `validateToolCall` 校验参数，执行官方编码工具或调用 MCP 客户端，按原调用编号发送 `toolResult` | 测试宿主保存并重读 24 条消息，其中用户 6 条、助手 12 条、工具回执 6 条 |
| [Pi Durable](https://docs.earendil.com/pi/latest/durable) | `Harness` 安装 `CodingTools` 并使用 `NodeExecutionEnv`。两项 MCP 工具通过默认 Code Mode Worker 调用 | 直接重开原 JSONL，共 25 条消息，包含一条系统消息 |

两个入口各用两种协议，在原生磁盘、Android 磁盘与 Android 内存模式下共完成 12 组七轮对话。磁盘模式在新进程中恢复，内存模式在同一进程复用存储并重建系统会话。工作文件始终读写真实目录，内存模式未在磁盘状态目录创建会话文件。第七轮均没有调用工具。两端的 MCP 均使用官方 `@earendil-works/pi-mcp` 客户端和本地测试服务，核对实际握手、工具清单、参数和回执。Android 上的 Shell 使用系统 `sh`。这些程序和命令授权仅供 SDK 测试使用，普通 Pi AI 与 Durable 示例仍只提供原有工具。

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
  -e class android.jsruntime.pi.PiAiTest,android.jsruntime.pi.PiDurableTest,android.jsruntime.pi.PiImageTest,android.jsruntime.worker.WorkerTest,android.jsruntime.storage.SqliteTest,android.jsruntime.net.http.NetworkTest,android.jsruntime.net.http.HttpClientTest,android.jsruntime.net.http.HttpProxyTest,android.jsruntime.net.http.HttpStreamTest,android.jsruntime.net.http.HttpUploadTest,android.jsruntime.net.http.FetchEncodingTest,android.jsruntime.net.http.HttpsHandshakeTest \
  android.jsruntime.test/androidx.test.runner.AndroidJUnitRunner
```

运行库测试包含 Node.js 写出、Android 接续的样本。反向验证需保持上述测试 APK 已安装。下面的命令分别交换离线 JSONL 日志和 SQLite 文件，Android 挂起乘法任务，原生 Node.js 传入增量 5，检查返回 47、后续返回 84 且乘法未重跑。

```sh
npm --prefix js/examples/pi-ai run test:recovery-device -- "$ANDROID_SERIAL"
npm --prefix js/examples/pi-ai run test:sqlite-device -- "$ANDROID_SERIAL"
```

### 独立 Node.js 网络脚本

从根目录安装调试版和配套测试包。默认只访问本机回环服务，不读取个人配置。

```sh
./gradlew :app:assembleDebug :app:assembleDebugAndroidTest
adb -s "$ANDROID_SERIAL" install -r app/build/outputs/apk/debug/app-debug.apk
adb -s "$ANDROID_SERIAL" install -r app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w \
  -e class com.eitanliu.javascript.sample.NodeClientTest,com.eitanliu.javascript.sample.PiExampleTest \
  com.eitanliu.javascript.sample.test/androidx.test.runner.AndroidJUnitRunner
```

需要在真实的 OpenAI 兼容来源核对模型列表时，将上面的测试类限定为 `com.eitanliu.javascript.sample.NodeClientTest` 并加入 `-e live true`。启动后 60 秒内，在另一个终端从项目根目录执行 `node js/examples/pi-ai/live.mjs --device "$ANDROID_SERIAL"`。测试仅接收地址和凭据用于模型列表请求，结果只记录状态、条数和比较结果。

### Durable 真实推理

以下命令会实际向已配置的服务提交问题，可能消耗额度。每次验证包含一次普通输入和一次 Code Mode 工具输入。原生脚本和 Android 仪器测试各自使用测试专属的临时磁盘目录，结束后清理。仪器测试用独立的调试管道接收凭据，不写入应用偏好、命令行或测试输出。

```sh
node js/examples/pi-ai/live.mjs --live --durable --model deepseek-flash --api openai-responses
node js/examples/pi-ai/live.mjs --live --durable --model deepseek-flash --api anthropic-messages
```

Android 端先安装上面的调试应用及其配套测试 APK。在第一个终端运行指定方法。

```sh
adb -s "$ANDROID_SERIAL" shell am instrument -w \
  -e class 'com.eitanliu.javascript.sample.PiExampleTest#checkDurableChat' -e live true \
  com.eitanliu.javascript.sample.test/androidx.test.runner.AndroidJUnitRunner
```

60 秒内在另一个终端传入配置。第一轮完成后重新启动测试并将协议改为 `anthropic-messages`。

```sh
node js/examples/pi-ai/live.mjs --device "$ANDROID_SERIAL" --model deepseek-flash --api openai-responses
```

两条结果都应有 `match=true` 和 `stop=stop`。工具回合还要求 `code=1 nested=1 products=1`，分别表示成功的 Code Mode 调用、已提交的嵌套乘法和本地工具实际执行次数。只想配置应用并手动测试时使用[设置脚本](AI本地代理配置.md)的 `--durable` 选项。

验证普通 Pi AI 对话时，给同一仪器测试加 `-e ordinary true`，使用同一配置管道。工具回合应有 `code=0 nested=0 products=1`。两种模式都可将 `--api` 切换为 `anthropic-messages`。

### 长文流式进度

原生的 `--live` 命令追加 `--long`，设备的 `PiExampleTest#checkDurableChat` 追加 `-e long true`。使用同一配置管道选择协议。每次只发送一次长文请求，不发乘法问题。原生加 `--durable` 测 Durable，设备加 `-e ordinary true` 测 Pi AI。

三种入口共用[同一段原文](../js/examples/pi-roam/test/assets/stream-passage.txt)。`partial` 只计完整答案之前逐步增长的非空前缀，要求至少出现一次，最终文本必须逐字匹配，工具调用数为零。

### 两个 SDK 的工作目录对照

使用 Node.js 26.15.1 和已构建的调试应用、配套测试 APK。以下命令会消耗模型额度，默认分别测试 Responses 和 Anthropic Messages。将 `ai` 换为 `durable` 可改用 Durable。用 `--api openai-responses` 或 `--api anthropic-messages` 选择单个协议。

```sh
node js/examples/pi-roam/test/live.mjs --live --tools --sdk ai
node js/examples/pi-roam/test/live.mjs --live --tools --sdk ai --device "$ANDROID_SERIAL"
node js/examples/pi-roam/test/live.mjs --live --tools --sdk ai --device "$ANDROID_SERIAL" --memory
```

原生测试可追加 `--workspace` 指向已有目录。Android 使用示例当前选中的真实工作目录。每组只操作独立子目录并在结束后清理。无密钥回归由 [SDK 脚本测试](../js/examples/pi-roam/test/sdk.test.mjs)提供，随 `:app:testPiRoam` 运行，只有模型回复使用固定数据。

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
