# 测试规范

- 工程基线运行 `./gradlew :runtime:assembleDebug :webview:assembleDebug :app:assembleDebug`，版本变更核对实际解析结果。
- 设备选择与系统引擎验证条件见 [Android CLI 规范](ANDROID_CLI.md)。
- 兼容层运行 `./gradlew testJavaScript`，或在 js 中执行 `npm ci --ignore-scripts` 和 `npm test`。用不暴露 Node 宿主 API 的上下文验证打包后的脚本。
- Android 设备执行 `./gradlew :runtime:connectedDebugAndroidTest :webview:connectedDebugAndroidTest`，记录 Android API、WebView 版本、失败与跳过用例。仅运行某阶段时选择对应模块。
- 发布前执行 `./gradlew check assembleRelease`。单独记录代码检查、设备执行和示例交互结果。
- 权限测试同时包含允许与拒绝路径。只使用测试专有临时目录和受控网络端点，完成后清理资源。

## 阶段用例

| 场景 | 正常路径 | 异常或边界 |
| --- | --- | --- |
| 脚本 | 字符串、数字、对象、空值、Promise、跨次求值 | 语法错误、Promise 拒绝、取消、无限循环、关闭后调用 |
| 事件与宿主 | 日志、微任务、定时器参数与清除、并发宿主函数 | 未注册函数、处理器抛错、会话间隔离、关闭时回收任务 |
| 模块 | 相对路径、JSON、包入口、子路径、作用域包、缓存与循环 | 缺包、越界、未导出路径、初始化失败后重试 |
| 文件 | UTF-8 和二进制、目录操作、大文件和大项目 | 默认禁用、只读、上级目录、符号链接和显式导入预算 |
| 网络 | 指定来源的请求与响应、HTTP 状态、取消、大块正文 | 来源不匹配、重定向、报文格式和默认禁用 |
| 页面 | 启动脚本、选择器、事件、异步结果、网页资源、链接和后退 | 跨站重定向、旧文档中断、页面错误、超时、关闭、无宿主桥 |

## 测试与证据

- JVM 与设备测试方法统一使用英文驼峰或下划线命名，每个方法上一行中文说明。Compose 渲染测试类以 UiTest 结尾，逻辑测试类以 Test 结尾。
- 优先按稳定语义或 testTag 定位，文案断言从资源读取并传入格式参数。测试输入、网页夹具、模拟响应和诊断说明独立维护。
- 接口调整后除主代码和单元测试外，执行受影响模块的 compileDebugAndroidTestKotlin。高风险分支覆盖授权、异常、并发和回收，无法自动化的行为单列真机步骤。
- 先确认工具是否自动卸载或清理。保留已有安装、数据和设置，只清理本轮创建的临时记录。避免多任务同时操作设备。
- 报告区分源码检查、编译、自动化测试、设备行为和视觉结果。静态截图无法证明手势过程、异步完成或服务端收到请求。

## 2026-12-23 首版验证

| 环境 | 结果 |
| --- | --- |
| Gradle 9.9.4 | clean 后构建 Debug、Release、两个测试 APK，check 包含模块依赖与脚本检查。app、runtime 无 Lint 问题，webview 保留启用 JavaScript 的安全提示 |
| Node.js 23.11.0 | 8 个用例通过。覆盖隔离上下文、Promise 与计时器、隐式和显式返回、Web 基础对象、实际 ms 包、条件导出、循环依赖及 TypeScript/ESM 预打包 |
| API 35 完整 AVD，系统 WebView 159 | runtime 6 个、webview 3 个仪器测试通过。覆盖实际系统沙箱、关闭取消、宿主并发、超时、临时目录与本机 HTTP 服务、DOM 事件、页面隔离及错误恢复 |
| API 37 android apksim，WebView 145 | 应用模式验证明暗主题、本地 DOM 求值及按钮点击，结果从 42 变为 43 |
| 示例 APK | API 35 AVD 上沙箱示例返回 42，Node.js 示例返回文件路径和 42。未使用物理设备，未覆盖所有系统 WebView 版本 |

多设备连接时，本次使用以下命令限定目标，避免在其他设备执行测试。先构建 `:runtime:assembleDebugAndroidTest` 和 `:webview:assembleDebugAndroidTest`。

```sh
adb -s "$ANDROID_SERIAL" install -r runtime/build/outputs/apk/androidTest/debug/runtime-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w android.jsruntime.test/androidx.test.runner.AndroidJUnitRunner
adb -s "$ANDROID_SERIAL" install -r webview/build/outputs/apk/androidTest/debug/webview-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w android.jsruntime.webview.test/androidx.test.runner.AndroidJUnitRunner
```

## 2026-12-23 Node.js 与 npm 扩展验收

| 检查 | 结果 |
| --- | --- |
| 工程 | 使用 Node.js 24.24.0 清理后构建 Debug、Release 和设备测试 APK。check、模块依赖检查通过。WebView 保留启用 JavaScript 的一条 Lint 提示 |
| 本机 | 29 个脚本测试通过。涉及 29 个基线模块、包导出、内存卷、ES 模块和异步执行 |
| API 35 AVD，系统 WebView 159.0.8154.107 | 运行库 28 个、页面库 5 个仪器测试通过。覆盖域名授权、TCP 释放、UDP 往返、TLS 主机名、HTTPS 证书拒绝、导航拦截与页面取消 |
| npm 项目 | 同一组源码在本机隔离环境和 Android 系统沙箱运行，验证 ms、semver、dayjs、lodash-es 混合加载及 TypeScript 预打包 |
| 产物 | 两个 Release AAR 分别包含自身脚本和许可，示例 APK 无 INTERNET 权限，未打包测试项目或参考源码 |

### 参考行为复核

1. 通过临时测试适配器，将一组标准库测试中的 256 段表达式按原有 252 个用例分组，在本机隔离上下文和 Android 系统沙箱分别执行，沿用原有断言及 JSON 对象转换约定。首次两端均为 244 个通过、8 个差异。
2. 补充回环服务后，使用相同输入和原始断言复测，两端均为 250 个通过、2 个差异。下表记录八项原始差异的具体判断。
3. 从另一组测试选取路径、查询参数、断言、事件、Buffer 编码、文件 URL、流、计时器和模块别名共 16 段脚本，用 Node.js 23.11.0 生成对照输出，本机隔离上下文及 Android 系统沙箱逐段一致。这里只覆盖所选脚本，未运行整套桌面端测试。

参考用例不复制进仓库，临时对照未计入项目常规通过数。常规回归使用 [共享行为用例](../js/test/contracts/) 和 Android 仪器测试。模块级限制见 [兼容清单](NODE_MODULES.md)。

### 以 Node.js 实测复核八项差异

使用 Node.js 23.11.0 和 24.24.0 分别运行原始表达式，仅将参考环境的内置模块前缀换成 `node:`。两版输出一致。Android API 35、WebView 159.0.8154.107 的八项输出均与 Node.js 一致。

| 原始检查 | Node.js 实测 | 处理与验证 |
| --- | --- | --- |
| `diagnostics_channel.hasSubscribers('test')` | `false` | 未创建订阅时返回布尔值。原断言要求 `undefined`，保留现有行为并测试订阅和退订 |
| `typeof net.Server` | `'function'` | 补充可调用及可构造的 Server，验证实例关系、空闲状态和地址 |
| `typeof net.createServer` | `'function'` | 工厂注册 connection 回调，验证 TCP 二进制回显 |
| `typeof net.createServer().listen === 'function'` | `true` | 实际绑定回环端口，验证权限、端口占用、重复监听、取消、等待活动连接及重新监听 |
| `typeof tls.createServer` | `'function'` | 使用宿主提供的服务端证书上下文，验证 TLS 握手、secureConnection 回调和加密回显 |
| `typeof http.createServer` | `'function'` | 验证分块 POST、请求头、状态码、响应体、HEAD 和超限拒绝 |
| `typeof https.createServer` | `'function'` | 在受信任的本地 TLS 连接上验证分块 POST、请求路径、响应头和二进制数据 |
| `url.resolve('https://example.com/a', '/b')` | `https://example.com/b` | 返回普通字符串。原断言要求 URL 前多一个双引号，保留现有行为 |

[原生对照](../js/test/server.test.cjs) 和 [共享断言](../js/test/contracts/serverApi.js) 检查模块入口、类型和对象行为。[TCP](../runtime/src/androidTest/java/android/jsruntime/net/ServerTest.kt)、[TLS](../runtime/src/androidTest/java/android/jsruntime/net/tls/TlsServerTest.kt) 和 [HTTP 服务端测试](../runtime/src/androidTest/java/android/jsruntime/net/http/HttpServerTest.kt)在回环地址上建立实际连接，临时证书仅在测试进程中生成。未开放非回环监听。

本次干净构建通过 Debug、Release 和 check。常规测试通过 33 个脚本用例、36 个运行库仪器用例和 5 个页面仪器用例。WebView 仍保留启用 JavaScript 的 Lint 提示。

## 2026-12-23 Node.js 24 全模块复核

本轮使用 macOS 上的 Node.js 24.24.0 和 API 35 完整 AVD 上的系统 WebView 159.0.8154.107。逐项结果见 [接口差异清单](NODE_API_AUDIT.md) 和 [模块行为说明](NODE_MODULES.md)。此前各节为对应阶段的历史结果。

| 检查 | 实际结果 |
| --- | --- |
| 默认模式顶层清点 | 29 个模块、991 个基线名称。初始缺少 487 个，复测缺少 144 个，减少 343 个。17 个模块未发现缺少的顶层名称 |
| 内存卷模式 | 缺少 86 个顶层名称。相对默认模式，fs 多提供 56 个，process 多提供 2 个。不能将两组差异相加 |
| 属性和数值 | 公开构造器、原型链、子命名空间与字符串解码器实例单列。两端 66 项顶层数值差异，集中在 Android 和 macOS 系统常量、Buffer 长度边界 |
| 原生行为 | 15 组 parity 脚本由 Node.js 24、隔离上下文和 Android 系统引擎分别执行。覆盖所有 29 个模块，三端均通过。15 组已包含在后两端各自的用例数中 |
| 项目回归 | 本机 52 个脚本用例、运行库 60 个仪器用例、页面库 5 个仪器用例通过。Debug、Release 和 check 通过 |
| 文件与网络 | 临时目录、句柄隔离、UDP 绑定与授权、TLS 证书信息、WebSocket 文本及二进制回环均通过。DNS 记录由测试夹具提供，未验证公网或真实运营商解析结果 |
| 编解码与密码库 | Node.js 和隔离环境双向验证 Brotli、Zstandard 和 EC 签名。Android 解压原生数据并核对 70 个摘要名称的输出。原生生成的 16 份签名在 Android 通过验证，错误消息及损坏签名被拒绝 |
| 参考复测 | 252 个用例、256 段表达式在本机隔离环境和 Android 各通过 248 个用例，保留 4 个差异。另选的 16 段脚本与原生 Node.js 输出逐项一致 |

### 四项原始断言差异

| 项目 | 原断言 | Node.js 24.24.0 | Android |
| --- | --- | --- | --- |
| diagnostics_channel.hasSubscribers，无订阅 | undefined | false | false |
| url.resolve，根路径跳转 | URL 前包含双引号 | 直接返回 URL | 直接返回 URL |
| util.format，仅传入 `100%%` | `100%` | `100%%` | `100%%` |
| crypto.getHashes().length | 5 | 81 | 70 |

前三项以原生行为为准。最后一项仍有范围差异，未列入的 11 个名称为 RSA-SM3、keccak-kmac-128、keccak-kmac-256、keccak-kmac128、keccak-kmac256、md5-sha1、sha-256/192、sha2-256/192、sha256-192、sm3、sm3WithRSAEncryption。算法名称包括别名，数量不代表独立算法数。

## 2026-12-24 两种文件模式的初始缺项复核

使用 Node.js 24.24.0、API 35 完整 AVD 和系统 WebView 159.0.8154.107。未在物理设备上执行本轮测试。

| 检查 | 实际结果 |
| --- | --- |
| 初始名称核对 | [初始名单](../js/test/audit/initial.json)的 86 个共有缺项和 58 个默认模式独有缺项，与[逐项复核](NODE_API_144.md)和两份设备快照逐一比对，无重复或遗漏 |
| 默认模式 | 991 个顶层名称，未导出数从 144 降至 71。增加 73 个，其中 69 个有授权、平台或选项限制。23 个模块没有缺失的顶层名称 |
| 内存卷 | 未导出数从 86 降至 25。增加 61 个，其中 55 个为受限实现。24 个模块没有缺失的顶层名称。相比默认模式另有 44 个同步文件方法和两个进程目录相关方法 |
| 其他差异 | 默认模式缺少 178 个成员、99 个描述符不同。内存卷缺少 327 个成员、91 个描述符不同。两端各有 68 个数值差异。按原型链完整路径统计，详见[公开 API 快照](NODE_API_AUDIT.md) |
| 原生行为 | 39 组通过。其中 28 组通用或内存卷脚本、4 组临时目录和套接字脚本、7 个独立退出子进程。共有的 23 组通用脚本及退出脚本分别在两种文件模式执行 |
| 工程与设备 | 本机 104 项、运行库 114 项、页面库 5 项通过。运行库 Debug、Release、测试 APK、运行库与页面库 check 和示例调用方编译通过。运行库 lint 无问题，页面库保留启用 JavaScript 的提示 |
| 文件 | 原生临时目录及设备内存卷直接调用全部 44 个同步方法。授权目录另测句柄、时间和权限、文件替换、链接、容量、监听、取消和异步写入。设备 SELinux 拒绝硬链接，原生系统调用与桥接均为 EACCES |
| 网络 | 回环验证预留及接管、客户端实际源端口、代理请求与排除规则、HTTPS 和 TLS 校验。DNS 用宿主提供的应答验证指定服务器、失败切换和拒绝访问。没有使用公网 DNS 或外部代理 |
| 互操作 | 4 个直方图向量、3 种 ML-KEM 规格双向复核。RSA 使用本机临时密钥和 Android 测试进程生成的 PKCS#12 验证。只检查接口、格式与功能互通，不构成密码实现认证 |
| 参考回归 | 同一批 252 个用例、256 段表达式在本机和设备各通过 248 个，保留前述 4 个原始断言差异。另选 16 段脚本与 Node.js 24.24.0 逐项一致 |

## 2026-12-24 默认模式与受限接口复核

原生对照使用 macOS 上的 Node.js 24.24.0。Android 端使用 API 35 的 arm64 完整 AVD 和系统 WebView 159.0.8154.107。本轮没有在物理设备、其他 ABI 或较低 API 级别上执行脚本。

| 检查 | 实际结果 |
| --- | --- |
| 顶层名称 | 两种模式各有 979/991 个名称。上轮默认模式缺少的 71 项新增 59 个受限实现，内存卷原先缺少的 25 项新增 13 个受限实现。两种模式各缺 12 项。上轮 69 个受限项均有[逐项说明](NODE_API_144.md) |
| 成员和属性 | 默认模式成员缺项从 178 降至 13，内存卷从 327 降至 13。两种模式各剩 1 个描述符差异和 68 个数值差异。脚本内联执行和 ESM 入口的 mainModule 为 undefined，CommonJS 启动后指向 require.main |
| 补充清点 | 58 个普通函数属性均已导出，19 个指定命名空间的 517 个成员中 6 个仍缺少。226 条[成员复核](NODE_MEMBER_REVIEW.md)记录与两份快照逐条核对，包含 178 条原始路径、9 条函数属性和 39 条命名空间路径 |
| 原生与本机 | 65 组原生对照通过，包含 40 组通用或内存卷脚本、11 组宿主脚本、10 个独立退出脚本、1 组有符号退出码、1 组同步 ES 模块和 2 个 TLS 版本。打包脚本在本机隔离上下文通过 139 项。macOS 注册目录监听后留出订阅时间，Android 验证注册后立即写入 |
| Android | 运行库 170 项、页面库 5 项通过。覆盖实际 npm 包、预打包入口、权限拒绝、会话关闭和页面隔离。临时重放测试没有计入正式套件 |
| npm 加载 | [同一份测试项目](../js/test/audit/module-sync.cjs)验证 module-sync 条件、同步 require、异步依赖拒绝、默认导出与 module.exports、静态循环、实时绑定、星号导出冲突及 JSON 属性。Android 两种模式均已执行，另用实际 lodash-es 验证 require 和 import 共享模块结果 |
| 构建 | 根工程 `./gradlew check assembleRelease`、示例 Debug、两个库的测试 APK 及示例测试调用方编译通过。运行库 lint 无问题，页面库 1 个、示例 1 个、Gecko 组件 5 个、提供程序 2 个警告，均无错误。运行库 Release AAR 和测试 APK 包含四种 ABI，ELF 加载段按 16 KiB 对齐 |
| 文件 | 44 个同步方法在默认模式通过可识别调用访问实时授权目录，在内存卷直接执行。另测跨次求值、模块导出、同步异常、动态回调拒绝、旧句柄同名重建、归属与时间、目录顺序、流式读写、按行和自备缓冲区读取。硬链接仍按设备拒绝结果返回 |
| 进程 | 身份和计数分别授权，核对宿主真实用户与组、应用主线程和进程 CPU 时间、常驻集与 Java 堆。用会话信号验证报告和退出，原生信号用例在专用子进程运行，未向 Android 系统进程发送信号 |
| 网络 | 仅使用受控来源及回环。验证 DNS 来源路由、UDP 绑定与组播、预留地址、HTTP 异步建连及分块响应。TLS 1.2、1.3 两端核对应用协议与导出结果，5 次独立握手验证 HTTPS 会话缓存和禁用行为 |
| 数据互通 | 81 个摘要名称与输出、73 个可用的 HMAC 名称、118 张随 Node 分发的公开根证书、4 个直方图和 3 种 ML-KEM 规格通过对照。Node.js 与 Android 双向核对封装密文、AES-KW 包装的 JWK 及还原后的摘要。ML-KEM 的 WebCrypto 接口在该 Node 版本仍属实验性功能 |

### 参考行为重放

保留原断言和输入。两端各执行 252 个用例中的 256 段表达式，均通过 248 个用例。另选 16 段脚本，本机隔离上下文和 Android 端均与原生输出逐项一致。原断言中以下 4 项仍然失败，按 Node.js 24.24.0 实际行为判定均已对齐。

| 情形 | 原断言要求 | 原生 Node.js 与 Android 当前结果 |
| --- | --- | --- |
| crypto.getHashes().length | 5 | 81，含别名 |
| diagnostics_channel.hasSubscribers，未订阅 | undefined | false |
| url.resolve，根路径跳转 | URL 前有双引号 | 直接返回 https://example.com/b |
| util.format，仅传入 `100%%` | `100%` | `100%%` |

## 2026-12-24 剩余名称与受限行为复核

以本轮开始前的 Android 快照为起点。原生端为 macOS 上的 Node.js 24.24.0，脚本端为 arm64 API 35 完整 AVD 的系统 WebView 159.0.8154.107。未使用物理设备。API 37 的 apksim 另行验证系统 TLS。

| 检查 | 实测结果 |
| --- | --- |
| 接口 | [复核清单](NODE_FOLLOWUP.md)逐项核对 12 个顶层名称、13 个成员、6 个子命名空间成员，新增导出分别为 7、5、1。另对照原有 128 个受限顶层 API 的说明和用例。该阶段默认与内存卷各有 986/991 个顶层名称、8 个成员缺项和 5 个子命名空间缺项，另有 1 个描述符差异及 68 个数值差异 |
| 构建 | 根工程检查、Release 构建、示例 Debug、两个测试 APK 和示例调用方编译通过。独立目录关闭构建缓存与配置缓存，526 个任务全部执行通过。运行库 lint 无问题，页面库、示例、Gecko 组件和提供程序分别有 1、1、5、2 条警告，均无错误。运行库 Release AAR 和测试 APK 中的四种 ABI 加载段均按 16 KiB 对齐 |
| 正式测试 | 本机隔离上下文 151 项、原生 Node.js 78 项、Android 系统 JavaScriptEngine 运行库 206 项、WebView 页面库 5 项通过。原始用例重放和额外的 API 37 握手不计入这些数字 |
| 容量 | [容量测试](../runtime/src/androidTest/java/android/jsruntime/CapacityTest.kt)执行 10002 个模块的项目，最大模块正文超过 8 MiB，删除含 10001 个文件的目录。验证 300 个并发调用、5 MiB 以上消息、21 MiB 以上返回结果、10.2 秒求值、40 个打开文件、20 个监听器、20 个预留端口和 130 个目录。文件、HTTP 请求及响应和 WebSocket 均验证超过 4 MiB 的内容。Brotli、Zstandard 验证超过 8 MiB 的输出，随机字节超过 1 MiB。显式设置的限额另测失败路径 |
| 工作区与文件 | [工作区用例](../js/test/audit/workspace.cjs)验证项目内目录链接和文件别名共享真实模块缓存、嵌套依赖及外部源码映射。项目外、循环和失效链接不导入。两种文件模式均核对间接调用、日志流、通配查询和纳秒时间。实时目录继续按调用读写，硬链接按系统结果返回 |
| 应用身份与调度 | 同值设置用户、有效用户、组及有效组成功。API 35 应用的系统调用过滤生效，四项切换及 setgroups、initgroups 均收到 EPERM，未切换身份。专用测试进程中实际将应用主线程 nice 值增加 1，脚本和系统回读一致，主测试进程未改变。未向其他系统进程发出设置请求 |
| 异常与事件 | 使用小堆测试会话触发系统实际终止，核对授权目录中的致命错误报告，普通异常和关闭没有误报。另测域、异步资源编号与作用域、计时器取消、组合信号、事件迭代暂停及恢复、转移后的错误类型与原因 |
| 网络 | 使用本机回环服务对比代理排除、Basic 认证、HTTPS 代理、CONNECT 隧道、重复响应头与尾部字段，确认目标请求没有代理凭据。核对 TCP 预留、另一个回环 IP、UDP 切换对端和源端口复用，执行 IPv4 与 IPv6 组播及来源过滤。未对外部接口开放服务 |
| DNS | 同一组查询在原生与 Android 端均验证 UDP、截断后经相同端点 TCP 重查、TTL、查询错误及主动取消。无响应时按指定次数实际发送两次。仅使用回环网络，未测试公网解析服务 |
| TLS | 系统套接字执行 TLS 1.2、1.3，验证临时密钥组、记录跟踪、TLS 1.2 票据、双向证书和服务端 ALPN 证书选择。API 35 的 TLS 1.2 未产生第二次握手。单独指定 P-256 时，API 37 apksim 两个版本均实际选到 P-256，API 35 两个版本均选到 X25519，运行库在交付前识别不匹配。另测 HTTPS 直连在组不匹配时未发送请求 |
| 数据互通 | 8 份原生直方图由系统引擎导入、追加并重新导出，Node.js 读回统计值一致。三种 ML-KEM、五种曲线 DHKEM 的密文由 Node.js 与系统引擎双向交换。RSA-SVE 和多种 OAEP 摘要在本机原生与隔离上下文间双向验证，设备另用临时 RSA 身份验证往返。RSA、三种 EC 和 Ed25519 的签名请求验证通过 |

### 本轮参考行为重放

两端输入逐段相同，保留 252 个用例的全部 256 段表达式和原始断言。本机与设备各通过 247 项，另选 16 段脚本各有 16 项与原生输出一致。保留的 5 项原断言差异如下。

| 场景 | 原断言 | Node.js 24.24.0 与当前运行库 |
| --- | --- | --- |
| `crypto.getHashes().length` | 5 | 81，包含别名 |
| `diagnostics_channel.hasSubscribers` 查询无订阅频道 | undefined | false |
| 加载 `async_hooks` | 要求加载失败 | 均能加载。运行库已验证显式资源及受控回调，不提供引擎内部的 Promise 全量钩子 |
| `url.resolve` 解析根路径 | 结果前带双引号 | 返回普通字符串 `https://example.com/b` |
| `util.format('100%%')` | `100%` | `100%%` |

## 2026-12-24 最后 18 个路径复核

以[前一阶段设备清单](../js/test/audit/platform-initial.json)为起点，原生端为 macOS 上的 Node.js 24.24.0。脚本测试使用 API 35 arm64 完整 AVD、系统 WebView 159.0.8154.107 和 JavaScriptEngine，未使用物理设备。另用 API 37 的 android apksim 检查系统 TLS。两种环境分开计数。

| 检查 | 实测结果 |
| --- | --- |
| 构建 | 根工程 check、assembleRelease、示例 Debug、两个测试 APK 和示例调用方编译通过。独立目录关闭构建与配置缓存后 529 个任务全部执行通过。两次 Release AAR 的脚本和类文件相同，四种 ABI 的原生文件只有构建标识不同。AAR 与运行库测试 APK 的加载段均按 16 KiB 对齐，AAR 不含测试用例或参考源码 |
| 检查提示 | 运行库 lint 无问题。页面库、示例、Gecko 组件和提供程序分别有 1、1、5、2 条既有警告，无错误。构建仍提示 Gradle 弃用项和 DnsResolver.getInstance 弃用，原生用例提示旧版 URL API 和实验性 Web Crypto 算法 |
| 正式测试 | 本机隔离上下文 160 项、原生 Node.js 89 项、系统 JavaScriptEngine 运行库 224 项、WebView 页面库 5 项全部通过。双向握手、API 37 系统测试和参考重放分开记录 |
| 公开接口 | 5 个顶层、8 个成员、5 个命名空间路径在默认 Android 身份下分别新增 4、6、1 个。两种文件模式均有 990/991 个顶层名称。原 178 个成员还缺 2 个，普通函数附加属性无缺项，517 个命名空间成员还缺 4 个。启用目标发行信息后还缺 1 个命名空间成员。另有 1 个入口状态和 69 个平台数值差异。逐项见[复核表](NODE_FOLLOWUP.md)与[设备快照](NODE_API_AUDIT.md) |
| 错误分支 | 原生禁用扩展进程验证 process.dlopen 和已安装 .node 包的查找、回退与失败缓存清理。Worker 验证 process.execve 的警告次数和错误顺序。crypto.setEngine 只对齐参数检查和无自定义引擎时的错误，桌面构建的未知引擎错误另列。以上均未执行原生扩展、替换进程或切换引擎 |
| 发行信息 | 默认与内存卷分别开关 useNodeReleaseMetadata，四种组合检查版本字段、诊断报告、可写性与会话隔离。以真实 semver 包和 ES 模块导入核对目标版本 v24.24.0。兼容模式另有 headersUrl、lts 和 sourceUrl，平台仍为 android |
| 平台常量 | 实测 Android 系统兼容宏为 0x1010107f。用 NDK 30 对照四种 ABI 的信号定义，核对 Android 的 6、29、31 三组别名。脚本验证名称、编号、监听、退出码、无效信号和只读属性。SIGINFO 的两个访问路径均保留平台差异 |
| TLS 客户端 | TLS 1.2 和 1.3 都验证首次、过早、连接选项、setSession、损坏、无凭据和读后取值。服务端轮换后继续用新收到的凭据，四次握手两端均为完整、恢复、完整、恢复。另测目标端口、服务名、协议选项、宿主共享缓存、构造选项和跨脚本会话隔离 |
| TLS 和 HTTPS 服务端 | 各自以 TLS 1.2、1.3 验证轮换、切回与已有连接，分别使用脚本证书和宿主工厂。相同身份、端口及标识在同一脚本会话重启服务可恢复，另一个会话完整握手。固定上下文不能轮换，工厂失败可重试，重复返回相同对象时握手失败 |
| 双向互测 | 模拟器客户端先等 session 事件再发送请求，本机 Node.js 服务端核对 2 次 TLS 1.3 握手。另由原生 Node.js 客户端分别访问脚本 TLS 和 HTTPS 服务，每种服务和协议各 6 次，恢复标记均为 false、true、false、true、true、false。最终方案连续 5 轮共 130 次握手通过，另计于仪器测试之外，未遗留转发。排查期间的连接超时和 ADB 中断未计入成功轮次，见[排查记录](PITFALLS.md) |
| 系统接口边界 | 原生客户端和服务端分别比对 getFinished 与对端 getPeerFinished，另验未握手及关闭状态。API 35、37.1 和 37.2 的公开 SSLSession、套接字和引擎接口均未提供该数据。API 37 apksim 通过 3 项系统测试，两种 TLS 版本均协商 P-256，恢复结果与 API 35 一致 |
| 参考行为 | 本机和 Android 分别重放 252 组共 256 段表达式，各通过 247 条原断言。另 16 组各有 16 组与原生输出一致。余下 5 条与上一节相同，已重新核对 Node.js 实际返回值，保留原断言 |

### 重跑接口清点

选定一台具有可用系统沙箱的设备并设置 ANDROID_SERIAL。以下命令从工程根目录执行，复现本轮原生密钥、证书和直方图接口请使用 Node.js 24.24.0。先核对设备和安装签名，测试 APK 与示例包相互独立。

```sh
./gradlew :runtime:assembleDebugAndroidTest :runtime:check
npm --prefix js run test:native
adb -s "$ANDROID_SERIAL" install -r runtime/build/outputs/apk/androidTest/debug/runtime-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w android.jsruntime.test/androidx.test.runner.AndroidJUnitRunner
npm --prefix js run audit:node -- "$ANDROID_SERIAL"
```

确认仪器测试输出成功后读取 `build/node-audit/android.md` 和 `build/node-audit/android.json`。设备清点还会用原生 Node.js 导入设备回传的直方图与测试密文，校验逐项说明的名称、模式、前后状态和汇总数，并检查是否有未记录的新缺项。顶层和成员结果分别写入 `build/node-audit/remaining.json` 与 `build/node-audit/members.json`。原始 31 个缺项、128 个受限项和本轮 18 个路径另写入 `build/node-audit/followup.md` 和 `build/node-audit/followup.json`。不传序列号时只清点本机隔离上下文，结果写入 vm.md 和 vm.json。清点不采集环境变量、用户密钥或用户文件。

在已安装测试 APK 的完整 Android 模拟器上，另执行 `npm --prefix js run test:tls-device -- "$ANDROID_SERIAL"`。测试需要系统 JavaScriptEngine、TLS 1.2、TLS 1.3 和可用的主机回环别名。双端使用临时证书并核对对端身份，不向测试进程传递私钥。

## 2026-12-24 Pi AI 离线示例首轮验证

[Pi AI 的运行和复测方法](PI_AI.md)区分离线工具调用、实际 SDK 的回环请求与尚未验证的云端行为。使用 Node.js 24.24.0 和 API 35 arm64 完整模拟器的系统 WebView 159.0.8154.107。

| 检查 | 结果 |
| --- | --- |
| 构建 | 工程 check、assembleRelease、示例 Debug 和测试 APK 构建通过。独立目录关闭构建和配置缓存后 534 个任务执行通过。两次构建的示例模块表、许可、运行库脚本及三个发布 AAR 的 classes.jar 分别一致 |
| 正式测试 | 本机隔离上下文 164 项、原生 Node.js 90 项、Pi AI 专项 11 项、Android 运行库 231 项和 WebView 5 项通过。设备接口清单和逐项复核表与上阶段一致，双向 TLS 另验 26 次握手 |
| 加载 | 保留原始模块和 JSON 导入。普通模式和内存卷分别开关 Node.js 发行信息，四组模型目录、凭据查找、工具参数和流式结果与原生一致 |
| SDK | 3 种协议各验证正常结束、中途取消和 401。Node 端 9 组请求，设备端两种身份共 18 组请求。真实 SDK 只连接回环服务，未使用用户密钥 |
| 资源 | Debug 和 Release 示例包含相同的 247 个模块表条目，均无联网权限。运行库测试包使用 631 个条目，三个发布 AAR 不含 Pi AI 资源 |
| 界面 | 360 dp 宽度下检查明暗主题、切换模型、恢复示例和重复运行。Release 示例实测无效模型报错、慢速回复中途停止、恢复和四个页签运行。WebView 124 缺消息端口 |
| 检查提示 | 运行库无 Lint 问题，其他模块沿用上阶段的 9 条提示。安装 Pi AI 的间接依赖时 npm 提示 node-domexception 已弃用，发布的示例模块表不含该包 |

## 2026-12-24 Node.js 流、网络和在线示例

基线为 Node.js 24.24.0。设备为 API 35 arm64 完整模拟器、WebView 159.0.8154.107，使用系统 JavaScriptEngine。先用普通 Node 脚本验证通用行为，再用实际 npm 依赖验证完整流程。

| 检查 | 结果 |
| --- | --- |
| 回归 | 原生 Node.js 96 项、本机隔离环境 168 项、示例专项 17 项、Android 运行库 243 项、页面库 5 项通过。设备接口清单未新增差异，另行完成 26 次双向 TLS 握手 |
| [流转换](../js/test/contracts/parity-stream-web.js) | Readable、Writable、Duplex 分别验证 fromWeb 与 toWeb，核对 Buffer、Uint8Array、对象身份、UTF-8 解码、锁定、背压、取消和错误 |
| [请求与响应](../js/test/contracts/parity-fetch-types.js) | 静态 Response 构造、请求克隆、DOMException、无效地址与只读响应头。另对照端口拒绝、响应头前断开、正文长度不足和主动取消的[错误层级](../js/test/audit/fetch-failures.cjs) |
| [接收正文](../js/test/audit/http-stream.cjs) | HTTP、HTTPS 各以默认和显式套接字验证正常结束、截断、销毁与取消，共 16 组。对端收到首段回执后才继续发送，结束时校验重复尾部字段 |
| [发送正文](../js/test/audit/http-upload.cjs) | Web 流、异步迭代器、分次 write、显式连接、提前发头、已知长度和取消共 7 种模式。原生 HTTP 回环和 Android 的 HTTP、HTTPS 分别验证。第二段只有在对端读取首段后才产生 |
| [握手](../runtime/src/androidTest/java/android/jsruntime/net/http/HttpsHandshakeTest.kt) | 默认不重试。宿主显式开启后，首次握手被中断时可在发送头部前重连。证书不受信、主机名不符和发送 POST 后中断都不重放。验证在主线程关闭会话时释放空闲连接 |
| [独立客户端](../app/src/androidTest/assets/node-client.cjs) | 示例测试包单独执行 1 项。默认回环对照与显式选择的真实验证均通过。原生和 Android 两端均以 https.get 和 fetch 读取真实模型列表，各自两次请求返回 200，38 个标识一致 |
| [在线示例](PI_AI.md) | 同一真实模型完成多轮流式对话、乘法调用、结果回传和最终文字回复。发布版另用回环服务验证手动配置、获取模型、401、切换服务、旋转和恢复。主动停止后服务端观察到连接关闭，下一轮不带已取消的内容 |
| [设置脚本](AI本地代理配置.md) | 5 项脚本测试通过。实测查询模型、调试导入、设备验证、无缺省模型时保留选择界面及拒绝向发布版导入 |
| 构建 | 工程 check、assembleRelease、示例 Debug、三个测试 APK 编译通过。独立目录不带本机属性文件，关闭构建与配置缓存后重建，示例模块、许可、运行库脚本和三个发布 AAR 的类文件与工作区一致。运行库 Lint 无问题，其余模块保留 9 条既有提示 |
| 打包 | 两种示例 APK 均含 630 个模块文件，逐项核对 npm 原文件和许可。运行库测试包使用 632 个模块文件，发布 AAR 不含示例。地址与密钥未进入 APK，只有 Debug 包有配置管道 |

## 2026-12-25 npm 目录、流式网络和双协议对照

原生基线为 Node.js 24.24.0。系统 JavaScriptEngine 验证在 API 35 arm64 完整模拟器和 WebView 159.0.8154.107 上完成。

| 检查 | 结果 |
| --- | --- |
| [项目目录](../runtime/src/androidTest/java/android/jsruntime/NodeTest.kt) | APK 按路径导入 npm 项目，覆盖包清单、工作区、源码映射、同步模块、缺失目录和显式大小限制。示例从实际目录加载 `math-demo`，输出 `lib/sum.js` 和 42 |
| [Web 流](../js/test/contracts/parity-stream-completion.js) | 回调和 Promise 均能观察可读流、可写流的结束或错误。覆盖释放锁、已结束流、取消等待和中止流。请求和响应沿用传入的正文流，直接构造读者时消费状态同步更新 |
| [分流与编码](../js/test/contracts/parity-stream-web.js) | 对照 `node:stream/web` 的 18 个导出及其全局可见性，验证默认共享、第二支深拷贝、自带缓冲区读取和联合取消。七种文本编码按单字节分段，另验跨块代理对、无效输入和严格模式错误码 |
| [编解码](../js/test/contracts/parity-compression-web.js) | gzip、deflate、deflate-raw 和 Brotli 与原生字节互通，覆盖分段输入、截断和尾随数据。[zlib](../js/test/contracts/parity-compression.js) 另测二进制视图、异步回调、实际消耗字节数和调用方指定的输出上限 |
| [压缩响应](../js/test/audit/fetch-encoding.cjs) | 原生 Node.js 与 Android 各验证 HTTP、HTTPS 两种传输，每种 17 个场景。回环服务收到首段回执后才发送后续内容，分别核对中止信号和读者取消时的断开、原始头、链式编码、损坏输入及普通 HTTP 客户端的原始字节 |
| [协议对照](PI_AI.md) | Responses、Anthropic Messages 统一用 `deepseek-flash`。两个环境分别实测两次，均正常交付文字、执行一次乘法并在回传后得到 `1702`。固定回放逐项比对 6 次请求的路径、方法和 JSON 正文，结果、事件与用量一致 |
| 回归 | 本机隔离测试 172 项、原生 Node.js 99 项、示例 19 项、设置脚本 5 项通过。设备运行库 251 项、WebView 5 项、示例独立客户端 1 项通过。另验双向 TLS 握手 26 次。设备生成的公开 API 清单与剩余接口复核表无变化 |
| 构建 | check、assembleRelease、Debug 示例与三个测试 APK 通过。不带本机属性和已有构建产物的独立目录关闭构建及配置缓存后执行 558 个任务，模块、许可、启动脚本及三个 AAR 的 classes.jar 一致。运行库 Lint 无问题，其余模块保留 9 条提示 |
| 产物 | Debug 和 Release 的 `assets/pi-ai/` 各包含 630 个独立源码和数据文件以及许可，运行库测试 APK 为 632 个文件及许可。逐字节对照 npm 源文件，测试 APK 的其他 npm 项目资源共 1105 个文件。三个发布 AAR 没有示例资源，核查的 APK 和 AAR 均不含本机服务地址和密钥 |

## 2026-12-25 文件、对象 URL 与分类验证

原生端使用 Node.js 24.24.0。设备验证使用 API 35 arm64 完整模拟器和系统 WebView 159。

| 检查 | 结果 |
| --- | --- |
| [文件对象](../js/test/contracts/parity-file-objects.js) | 核对二进制视图、换行、文件名、修改时间、切片取整、读取副本、结构化克隆和消息端口中的重复引用。Blob 与 File 可复制，不可转移 |
| [本地 URL](../js/test/contracts/parity-local-urls.js) | 对照内嵌文本和任意字节、Base64、对象 URL、范围读取、撤销以及错误。设备额外验证无网络授权的两个独立会话不能相互读取或撤销对象 URL |
| [文件按需读取](../js/test/host-contracts/parity-file-blob.js) | 150000 字节文件分三段读出，覆盖跨块切片、文件改写、删除和空文件变化。允许预读的原有字节到达，禁止拼入新内容。内存卷另验首次读取前、取消、结束和失败后的活动句柄数均为 0 |
| [表单](../js/test/contracts/parity-fetch.js) | 核对未加引号的字段、分号、中文扩展文件名、分段 Base64、错误类型和 24.24.0 对非空语言标签的实际解析结果 |
| [文件与分类回环](PI_AI.md) | 两套文件客户端和分类客户端合计 15 次请求。两个系统沙箱分别运行回环服务和客户端，与原生端的请求记录和结果逐项一致。没有使用真实凭据或上传个人文件 |
| 构建与回归 | check、assembleRelease、示例和三个测试 APK 通过。本机隔离测试 183 项、原生 Node.js 102 项、示例 22 项、设置脚本 5 项通过。设备运行库 261 项、WebView 5 项、独立客户端 1 项通过，另验双向 TLS 握手 26 次。29 个基线模块的导出清单与剩余接口复核表无变化 |
| 产物 | 工作区和独立目录中的示例模块、许可、启动脚本、文件与分类回环数据及三个发布 AAR 的 classes.jar 一致。两个示例 APK 各含 630 个模块文件，运行库测试 APK 共 637 个。新增测试脚本和数据没有进入示例或发布 AAR |

## 2026-12-25 图片输入、图像生成与文件写入

原生端使用 Node.js 24.24.0。设备测试使用 API 35 arm64 完整模拟器和 WebView 159.0.8154.107。图像请求使用原始 SDK 和本地回环服务，未调用云端模型。

| 检查 | 结果 |
| --- | --- |
| [图像协议](PI_AI.md) | 原生端、系统引擎的授权目录和内存卷各发出 26 次请求。三种对话协议各验证双图输入、工具成功与失败时的图片回传。三种生图协议各验证纯文本、双参考图、无效结果、429 和预先取消。另验图片分类、生成中断、下载、大图和动态 PNG |
| [设备解码](../runtime/src/androidTest/java/android/jsruntime/pi/PiImageTest.kt) | 每种模式核对六张小图、下载文件和 1,180,403 字节 PNG 的原始字节。服务端动态编码 384×216 PNG，Android 解码后与原生参考图逐像素一致。内存卷模式未向宿主目录写入结果 |
| [写入语义](../js/test/host-contracts/parity-stream-write.js) | Web 流、Node 流、迭代器、DataView 和多字节视图均按字节保存。下一块输入可观察到前一块已经写入。覆盖追加、文件偏移、刷新、预先取消、部分写入后取消、源错误和句柄归属 |
| [二进制](../js/test/contracts/parity-buffer.js)与[响应类型](../js/test/contracts/parity-fetch.js) | 验证含空白或多余填充的 Base64 和 Base64URL 长度、无效输入，以及图片 MIME 参数、引号内逗号和多个 Content-Type 的选择 |
| 回归 | 本机隔离测试 185 项、原生 Node.js 103 项、示例 23 项、配置脚本 5 项通过。设备运行库 265 项、WebView 5 项、独立客户端 1 项通过。另验双向 TLS 握手 26 次，设备公开 API 与剩余接口复核表未变 |
| 产物 | check、assembleRelease、示例及测试 APK 通过。独立目录关闭配置和构建缓存后执行 559 个任务，模块、许可、运行库脚本、图像样本、请求记录和三个发布 AAR 的 classes.jar 与工作区一致。示例 APK 各保留 630 个模块文件，运行库测试 APK 共 645 个。发布 AAR 不含示例与测试资源 |

## 2026-12-25 Pi Durable、Code Mode 与 Worker

使用 Node.js 24.24.0 和 Android 系统 JavaScriptEngine。以下设备结果来自 API 35 arm64 完整模拟器，系统 WebView 159.0.8154.107。脚本、复测命令和两种真实协议的用量见 [Pi AI 与 Pi Durable](PI_AI.md)。

| 检查 | 结果 |
| --- | --- |
| [项目资源](../js/test/module-data.test.cjs) | 路径解析和普通工具运行不读取 WASM，内置加载器在同一会话只读一次。核对并发读取、同步调用、取消、失败重试、内存卷覆盖和导入后的换链拒绝 |
| [独立会话](../runtime/src/androidTest/java/android/jsruntime/worker/WorkerTest.kt) | 验证文件及字符串入口、父子双向传输、异常、退出码、计算中终止和父级关闭。子任务不能使用父级宿主函数或授权目录。共享内存和已编译引擎对象不能跨 AndroidX 端口传递 |
| [内置沙箱](../runtime/src/androidTest/java/android/jsruntime/pi/PiDurableTest.kt) | 原生默认 Worker、内联和独立沙箱通过。Android 内联和独立沙箱通过，默认 Worker 在传输编译对象时报错。并行乘法返回 42 与 72。固定时钟、种子和逆序交付的结果与原生一致 |
| 挂起恢复 | 原生四个进程、Android 四次磁盘会话以及单会话内存卷分别验证。原生日志在设备恢复得到 43，设备日志在原生恢复得到 47，下一轮均为 84。没有重做已完成的乘法，重复提交未增加模型调用 |
| [协议对照](../js/examples/pi-ai/test/durable-exchange.mjs) | 三种协议的首段回执、历史恢复、嵌套工具、结果回传和精确用量一致。验证慢回调、取消、401 和免密请求。另在原生和设备上以相同配置实测 Responses 和 Anthropic Messages，均返回 1702 |
| 示例与配置 | 在 720 × 1280 屏幕核对示例切换、结果滚入视野、Durable 对话和 Code Mode 工具执行。设置脚本从首页和普通对话进入 Durable 设置，设备查询、选择并核对指定模型，管道已移除 |
| 全量回归 | 原生 106 项、隔离脚本 196 项、Pi AI 专项 36 项、设置脚本 9 项通过。Android 运行库 283 项、应用 4 项、WebView 5 项通过。原有 29 个模块的两份复核表与设备生成结果完全一致。另验双向 TLS 握手 26 次 |
| 构建与产物 | `check` 和 `assembleRelease` 通过，独立目录无本机配置且关闭配置及构建缓存后执行 559 项任务。示例各 731 个文件，运行库测试包 749 个，不计许可。原始模块、WASM 和许可一致，三个发布 AAR 没有示例资源。未在核对的 APK 和 AAR 中发现本机服务地址或密钥 |
| 既有提示 | 运行库 Lint 无问题。其余模块共 9 条既有提示，独立构建另有 DNS 接口和构建工具弃用提示 |

## 2026-12-25 默认 Worker、共享区和 SQLite WASM

本轮继续使用原生 Node.js 24.24.0 和 API 35 arm64 完整模拟器，系统 WebView 159.0.8154.107。原生 SQLite 3.54.1 对照官方 WASM 3.55.0。

| 检查 | 结果 |
| --- | --- |
| Worker | 编译源改写、视图偏移、自定义段、重复引用、双向传递和无效转移列表通过。两线程各递增 16 次，旧值覆盖 0 至 31。另验阻塞和异步等待、通知、位操作、64 位回绕。可见性边界见[模块说明](NODE_MODULES.md) |
| Code Mode | Android 默认和内存卷各使用默认沙箱启动并释放 12 个 Worker，工具、分支、重放指纹、取消和重新执行结果与原生一致。两种真实协议均完成模型驱动的嵌套乘法，结果见[Pi AI 验证](PI_AI.md) |
| 数据库 | 测试首次打开、事务回滚、对象和数组行、64 位值、BLOB、预编译、授权、函数、窗口聚合、变更集、备份和只读重开。同一会话的 WAL 读者观察到 7、7、42，竞争写入被拒绝。外部更新冲突不覆盖原文件 |
| 持久化 | 官方存储使用两组表名前缀和默认 Worker。原生到设备得到 43、84；设备到原生传递 233472 字节的 SQLite 文件，得到 47、84。两端完整性检查为 ok，已完成乘法未重跑。手机界面实测「SQLite 恢复」显示 47 → 84，运行后没有临时目录 |
| 全量回归 | 原生 114 项、隔离脚本 206 项、Pi AI 示例 38 项、设备运行库 306 项、应用 4 项和 WebView 5 项通过。另验双向 TLS 26 次握手，两份基线复核表不变 |
| 构建产物 | `check` 和 `assembleRelease` 通过。Debug、Release 示例各有 743 个独立项目文件，运行库测试 APK 为 762 个，不计许可文件。SQLite 的脚本和 WASM 独立打包，发布 AAR 不含示例依赖。未在核对的 APK、AAR 中发现本机服务地址或密钥 |

## 2026-12-25 默认 Worker 和宿主原生 SQLite

以下为合并主分支前的验证记录。在 `sqlite-native` 上使用 Node.js 24.24.0 和 API 35 arm64 完整模拟器，系统 WebView 159.0.8154.107。原生 Node.js 的 SQLite 3.54.1 与 Android 宿主编译的 SQLite 3.55.0 执行相同 SQL。两套方案的边界见 [Worker 和 SQLite 双端对照](WORKER_SQLITE.md)。

| 检查 | 结果 |
| --- | --- |
| 默认沙箱 | 每种文件模式均完成 12 次 Worker 启动和退出。中断计算后再次执行返回 42，模块传递、并发计数、唤醒、工具、分支和重放一致 |
| 直接文件访问 | 两个独立系统会话观察同一数据库，实际生成 WAL 和 SHM 文件。读事务先后观察到 7、7、42。竞争写入返回 SQLITE_BUSY。最后一个连接关闭后清理 WAL |
| 回调和权限 | 验证整数、浮点数、文本、空字节、BLOB、标量函数、窗口聚合和冲突回调。在 JS 回调中关闭会话后，未提交写入回滚，另一连接成功获得写锁。授权回调不能放行外部 ATTACH 或 VACUUM INTO |
| 数据库备份和接续 | 授权目录和内存卷均完成备份、只读重开和完整性检查。SQLite 及 JSONL 的原生到设备方向得到 43、84，反向得到 47、84。默认沙箱没有重复执行已提交的乘法。实际界面显示 SQLite · done 和 47 → 84 |
| 完整回归 | 原生 Node.js 114 项、隔离脚本 198 项、示例 38 项、设备运行库 308 项、应用 4 项、WebView 5 项通过。原生存储依赖宿主，相关 SQL 不在桌面隔离脚本中模拟。双向 TLS 26 次握手通过，两份设备审计结果未变 |
| 构建和发布 | `check`、`assembleRelease` 及测试包构建通过，运行库 Lint 无问题。四种 ABI 均包含宿主 SQLite，没有打包 SQLite WASM。Debug 和 Release 各含 743 个独立项目文件，运行库测试 APK 为 762 个，不计许可文件。检查过的 APK 和 AAR 不含本机配置 |

## 2026-12-29 SQLite 分支验证

对照 Node.js 24.24.0，在 Android API 35 arm64、系统 WebView 159.0.8154.58 提供的 JavaScriptEngine 上验证。合并提交单独构建并通过 19 项专项测试。对齐主分支的 SQLite WASM 版本另通过 20 项专项测试。

### 混合方案 `sqlite-native-wasm`

通过 29 项 SQLite 专项测试。默认连接和打开失败均不触发 SQLite WASM，指定文件首次打开只编译一次。延迟连接按每次打开时的工作目录选取后端，保留子类字段。真实磁盘 WAL 和同步视图的会话内 WAL 分别检查。

- 跨引擎备份从原生 WAL 库复制到指定同步库，再复制回原生库。新会话只读重开三份数据，结果为 42、49、49。源库持有写事务时两个方向均拒绝备份，读事务可备份。
- 19 项应用测试通过。Roam 的搜索和上下文插件均为 `loaded`，Worker 脚本共 29 份。搜索使用指定同步库。对插件创建的全文索引执行动态同步查询，插入消息前、插入后和回滚后的命中数为 0、1、0。服务及会话 Worker 使用原生 SQLite。
- 运行库 702 项和单独执行的 Web Storage 双端交接通过。原生 Node.js 重开 Android 的 SQLite 数据库后获得 47、84，没有重复执行乘法。
- 原生 Node.js 267 项、隔离脚本 530 项、Pi AI 220 项、Roam 7 项通过。1,506 个行为样本全部执行，1,495 个一致，11 个属于已有平台差异，对照主分支没有新增回退。

### 纯原生方案 `sqlite-native`

| 检查 | 结果 |
| --- | --- |
| 原生连接 | 23 项专项测试通过。磁盘挂载共享真实 WAL 和 SHM，内存卷使用原生 VFS。检查双会话写锁、快照、回调取消、只读重开、切换挂载、拒绝目录路径及参数异常 |
| 设备回归 | 运行库 696 项和单独执行的 Web Storage 双端交接通过。Android 写出的 SQLite 文件由 Node.js 接续得到 47、84，已提交的乘法没有重做 |
| 脚本对照 | 原生 Node.js 267 项、隔离脚本 529 项、Pi AI 220 项、Roam 7 项通过。桌面隔离端口使用 Node.js 原生 SQLite，涉及 JNI 回调、命名绑定和变更集的契约直接在 Node.js 和 Android 上验证 |
| 应用示例 | 19 项应用测试通过。Roam 的官方插件开关只作用于当前会话。44 个插件中 `pi.search`、`pi.context` 为 `off`，Worker 脚本 27 份。原有配置即使指定开启两项也不被改写，服务启动无插件错误 |
| 兼容性 | 1,506 个行为样本全部执行，1,495 个一致，11 个属于已有平台差异。对照主分支的 8,730 条公开路径没有新增回退。SQLite 语句行为以专项测试为准 |
| 发行物 | 四种 ABI 的原生库均提供 18 个 SQLite JNI 入口。运行库 AAR、Debug 和 Release 示例 APK 及运行库测试 APK 均未打包 SQLite WASM 及其加载脚本 |

## 2026-12-27 Node 目录切换与 Roam 会话

Android API 35 arm64 完整模拟器使用系统 WebView 159.0.8154.107。运行库相关测试 121 项、应用测试 22 项通过。项目 `check` 和 Debug、Release 构建通过，通用脚本 461 项、Pi 专项 220 项、设置脚本 10 项通过。Roam 离线服务另在 Node.js 24.24.0 和 26.15.1 通过。

- [存储验证](../runtime/src/androidTest/java/android/jsruntime/storage/NodeStorageTest.kt)对照同一段脚本在两种存储中的文件、SQLite、工作目录和子进程授权。校验旧版本冲突、改名顺序、项目资源按需读取和子进程启动前完成写入。
- [网络诊断](../js/test/audit/fetch-diagnostics.cjs)等待发送和首个响应块的回执，再发后续数据。另测流式上传、取消、尾字段，以及读取完整请求后对端提前断开时的 HTTP 响应关闭。未调整 16 MiB 的测试堆大小，已能在小堆上完成初始化和异常终止报告。
- [真实 Roam 对照](PI_ROAM.md)两种协议均使用 `deepseek-flash`。两端经官方 Worker 接收中间文本，核对一次文件读取和回传。删除文件后用原编号续聊，磁盘模式跨进程，内存模式在同一进程重建服务。
- [配置同步](../app/src/androidTest/java/com/eitanliu/javascript/sample/PiModelsFileTest.kt)覆盖旧偏好补写、协议切换、免密、清除、保留其他提供商和拒绝覆盖无效内容。真实续聊的第二个 Android 进程不再导入密钥。

## 2026-12-27 Pi 配置与磁盘恢复

API 35 arm64 完整模拟器使用系统 WebView 159.0.8154.107。应用测试 16 项、运行库相关测试 76 项和选取的兼容契约 6 项通过。项目 `check`、Debug 和 Release 构建通过。通用脚本 450 项、Pi 专项 220 项和设置脚本 10 项通过，Roam 在 Node.js 24.24.0 与 26.15.1 分别通过对照。

- [Pi 示例](../app/src/androidTest/java/com/eitanliu/javascript/sample/PiExampleTest.kt)覆盖私有偏好恢复、切换连接与清除、普通和 Durable 对话隔离、五个脚本草稿、Code Mode 存储以及 JSONL 和 SQLite 任务恢复。展示脚本在结果提交后失败，再次执行会读取原结果。
- [SQLite](../runtime/src/androidTest/java/android/jsruntime/storage/SqliteTest.kt)验证不同授权目录的同名文件、独立句柄、后台提交和跨会话只读打开。外部写入使旧快照失效时报告冲突，其他挂载仍能继续使用。
- [真实对话](PI_AI.md)在回复完成后强制停止应用并重启。普通对话恢复消息，Durable 根据前一轮记录回复 `1702`，没有再次调用工具。[Roam](PI_ROAM.md) 保留网页偏好及返回 `42` 的会话，重新打开时可从侧栏选择。清除连接后核对偏好中无密钥。
- REPL 依次显示控制台输出、标准输出、错误输出和表达式结果。Debug、Release 及两个测试 APK 和三个发布 AAR 均未检出项目配置的地址或密钥。发布 AAR 不含 Pi 示例目录。

## 2026-12-26 交互示例和 Pi Roam

使用 API 35 arm64 完整模拟器，系统 WebView 159.0.8154.107。应用仪器测试 12 项、运行库相关测试 70 项、单独选取的 HTTP 响应头、协议升级、本地套接字、VM、V8 和 REPL 契约 6 项均通过。项目 `check`、Debug 和 Release 构建通过，通用脚本 450 项、Pi 专项 219 项和 Roam 对照均通过。与下方专项测试有重叠，不合并计算。

- 代码编辑器验证横向滚动和手动换行。REPL 验证多行、上一结果、错误恢复和清空。真实 PTY 返回终端路径，命令由应用身份执行。竖屏键盘上方保留提示，横屏空间较小时保留命令行。
- 使用慢脚本截取运行前、运行中和结束后三个画面。内核、REPL、终端、工作目录及恢复按钮的区域像素一致，运行按钮切换到停止后恢复，脚本返回 42。
- 私有目录和手动授权的手机目录均验证编辑器写入、Shell 追加、REPL 读取、宿主改写和 REPL 再写入。Roam 的 Files 插件另验实盘读文件和创建目录。完成共享目录检查后切回应用目录并撤销测试授权。
- [Pi Roam](PI_ROAM.md) 验证官方服务端、一次性登录、网页交互、插件状态、工作文件及独立会话 Worker。原生 Node.js 26.15.1 使用上游默认启动参数，Node.js 24 的构建基线与系统引擎差异单列。

## 2026-12-26 Pi 1.12.0 双端复测

Node.js 24.24.0 与 API 35 arm64 系统 JavaScriptEngine 使用同版 npm 包。项目脚本通过 219 项 Pi 专项检查，设备端通过运行库 24 项和应用 4 项。49 个[官方示例](PI_DURABLE.md)展开的 54 组全部通过，JSONL 和 SQLite 均完成双向恢复。上游 111 个文件全量执行后复测 2 个文件，按同名用例合并后共 2361 项，原生通过 2357 项、Android 通过 2339 项，双端均通过 2337 项。

[实际推理](PI_AI.md)沿用本项目配置与 `deepseek-flash`，两端分别以 Responses、Anthropic Messages 测试普通对话和 Durable 对话。8 组均完成流式回复、一次本地乘法和结果回传，Durable 另核对默认沙箱和嵌套调用记录。

## 2026-12-25 Pi Durable 官方示例与上游测试

使用 Node.js 24.24.0 和 API 35 arm64 完整模拟器，系统 WebView 159.0.8154.107。原始 npm 包为 1.11.0。示例、上游测试、平台专项检查和项目回归有重叠，各自计数。逐项结论、复测入口和失败原因见 [Pi Durable 双端对照](PI_DURABLE.md)。

| 检查 | 结果 |
| --- | --- |
| 示例和一致性 | 49 个官方文件展开为 54 组离线示例，双端均通过。四种存储各 32 项、两种监听方式各 24 项也通过。15 号另用项目 Responses 接口和 `deepseek-flash` 各做一次真实推理，两端均收到 HTTP 200 并完成流式输出 |
| 上游用例 | 111 个文件共 2348 项，原生通过 2344 项，Android 通过 2313 项，双端均通过 2311 项。两端均跳过 2 项 Windows 用例。原生 2 项因 SQLite 授权回调次数失败。Android 13 项因桌面命令、外壳和同步调用条件失败，另 20 项缺少引擎观测能力。未将独立补测计为上游用例通过 |
| 其他环境 | 原生 Vitest 直接运行 116 个文件，2358 项中 2354 项通过，失败和跳过同上。临时 Android WebView 页面的真实 IndexedDB 73 项通过，持久化请求返回 false。独立的本地 workerd 42 项通过 |
| 文件与命令 | 实测目录打开标志、命名管道、跨块读取、删除竞态、写入失败和背压。显式授权后在两种文件模式核对真实子进程输入输出、同步形式的返回与异常、超时和信号。未授权和 Worker 继承拒绝另验 |
| 存储与恢复 | 同一会话核对活动 WAL 页头、长度、截断和删除，宿主保留合并后的主库。进程中断后 JSONL 和 SQLite 均可接续。两端互换存储，Android 到原生的 233472 字节 SQLite 文件通过完整性检查，恢复得到 47、84，已完成的乘法未重跑 |
| 生命周期 | 保留关闭后的句柄并连续导入 24 次大项目通过。原生与隔离环境强制回收后，组合中止信号仍能送达监听器。修复后的设备对话取消专项连续 18 轮通过 |
| 项目回归 | 原生 120 项、隔离脚本 213 项、示例 219 项通过。设备运行库 332 项、示例应用 4 项、WebView 5 项通过。另验双向 TLS 握手 26 次。29 个模块的名称和成员缺项未变，平台数值差异增加了 `O_DIRECTORY` 一项 |
| 构建与产物 | 无本机属性的独立目录关闭构建与配置缓存，`check`、`assembleRelease`、Debug 示例和 3 个测试 APK 全部通过，共执行 556 个任务。两个示例 APK 各有 743 个项目文件，运行库测试 APK 有 1073 个，不计许可。三个发布 AAR 不含示例资产。5 个 APK 和 3 个 AAR 未检出本机服务地址或密钥。运行库 Lint 无问题，其他模块共 9 条既有提示 |

## 2026-12-25 同步回调和命令授权复测

沿用上一轮的 Node.js 和系统引擎版本。只复测与回调、命令及其输出有关的分组，数据库沿用原记录。逐项条件见 [Pi Durable 双端对照](PI_DURABLE.md)。

| 检查 | 结果 |
| --- | --- |
| 上游用例 | 8 个文件共 223 项，原生通过 221 项，Android 通过 218 项，两端均无失败。原先失败的 13 项在测试宿主明确授权后全部通过，其他 210 项状态不变。两端各跳过 2 项 Windows 用例，Android 另有 3 项需要 V8 强制回收 |
| 回调 | [已登记的回调](../js/test/host-contracts/parity-deferred-callbacks.js)验证接收者、实参、属性读取次数、异常和副作用。跨模块与跨次执行均按等待点选择实现，28 层队列每层只读取一次。两个清理钩子使用上游原始同步写法 |
| 权限 | [子进程检查](../runtime/src/androidTest/java/android/jsruntime/process/ChildProcessTest.kt)验证授权参数、额外参数拒绝、独立模块和环境、150000 字节二进制往返、忙循环超时和脚本退出。子进程自报的系统 PID 只在显式授权的所属会话中有效，退出后撤销 |
| 管道 | 有缓冲数据时恢复输出，两端各 16 次均先触发 resume，再收到数据，最后执行定时器。上游慢写入场景修正后连续 12 次通过 |
| 构建与回归 | 原生与本机隔离环境的 18 项检查通过，设备 43 项通过。运行库 Release、测试 APK、示例 Debug 和示例测试调用方编译通过，运行库 Lint 无问题 |

## 2026-12-26 WebView 页面与官方渠道

API 35 arm64 模拟器的系统当前包和首选包始终为 Stable。应用内切换只修改测试宿主自己的选择。设备配置共 6 个候选包，逐一对比来源、描述和签名。安装其他渠道后重新打开列表，显示 4 个通过验证的官方渠道。

| 渠道 | 实际页面版本 | 系统脚本服务 |
| --- | --- | --- |
| Stable | 159.0.8154.107 | 815410703，返回 42 |
| Beta | 161.0.8219.7 | 821900703，返回 42 |
| Dev | 162.0.8222.0 | 822200003，返回 42 |
| Canary | 162.0.8239.0 | 823900003，返回 42 |

- [页面测试](../webview/src/androidTest/java/android/jsruntime/webview/WebPageTest.kt)在系统 WebView 通过 10 项。本地 HTML 和网址均加载回环资源，验证相对链接、跳转、异步结果、旧调用中断和真实触摸后的原生后退。另用临时测试证书验证 HTTPS、跨站重定向、主文档证书不匹配和子资源证书失败。
- [Gecko](../gecko/src/androidTest/java/com/eitanliu/javascript/gecko/GeckoTest.kt) 的显式创建和进程模式分别通过 19 项。直接打开跨站重定向地址时，最终来源的文档启动脚本在页面脚本前执行，消息端口返回目标标题。
- 在相同回环来源分别写入 Cookie 和 localStorage，切换到其他渠道后数据相互隔离，切回后读回各自的值。测试进程退出前刷新 Cookie 并给 Chromium 留出异步写入时间，另验立即退出可能丢失未落盘的修改。
- [切换验证](../gecko/src/androidTest/java/com/eitanliu/javascript/gecko/SelectionTest.kt)覆盖稍后重启、指定渠道、恢复系统、已选包被禁用、上次初始化中断和工厂提前初始化。未覆盖所有 Android 版本及厂商系统。
