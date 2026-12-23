# 测试规范

- 工程基线运行 `./gradlew :runtime:assembleDebug :webview:assembleDebug :app:assembleDebug`，版本变更核对实际解析结果。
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
| 文件 | UTF-8 和二进制、目录操作 | 默认禁用、只读、上级目录、符号链接、超限 |
| 网络 | 指定来源的请求与响应、HTTP 状态、取消 | 来源不匹配、重定向、超限、默认禁用 |
| 页面 | 启动脚本、选择器、事件、异步结果 | 页面错误、外部请求、超时、关闭、无宿主桥 |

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
| API 37 android apksim，WebView 145 | 应用模式验证明暗主题、本地 DOM 求值及按钮点击，结果从 42 变为 43。无法绑定系统沙箱，adbd 仪器进程没有 WebView 提供程序，这部分未在 apksim 通过 |
| 示例 APK | API 35 AVD 上沙箱示例返回 42，Node.js 示例返回文件路径和 42。未使用物理设备，未覆盖所有系统 WebView 版本 |

多设备连接时，本次使用以下命令限定目标，避免在其他设备执行测试。先构建 `:runtime:assembleDebugAndroidTest` 和 `:webview:assembleDebugAndroidTest`。

```sh
adb -s "$ANDROID_SERIAL" install -r runtime/build/outputs/apk/androidTest/debug/runtime-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w com.eitanliu.javascript.test/androidx.test.runner.AndroidJUnitRunner
adb -s "$ANDROID_SERIAL" install -r webview/build/outputs/apk/androidTest/debug/webview-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w com.eitanliu.javascript.webview.test/androidx.test.runner.AndroidJUnitRunner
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

[原生对照](../js/test/server.test.cjs) 和 [共享断言](../js/test/contracts/serverApi.js) 检查模块入口、类型和对象行为。[服务端仪器测试](../runtime/src/androidTest/java/com/eitanliu/javascript/ServerTest.kt) 在回环地址上建立实际连接，临时证书仅在测试进程中生成。未开放非回环监听。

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

使用 Node.js 24.24.0、API 35 完整 AVD 和系统 WebView 159.0.8154.107。当前 Android CLI 1.1.17205650 的 apksim 不具备可绑定的系统沙箱服务，[已验证的限制](PITFALLS.md)仍适用。未在物理设备上执行本轮测试。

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

### 重跑接口清点

选定一台具有可用系统沙箱的设备并设置 ANDROID_SERIAL。以下命令从工程根目录执行，复现本轮原生密钥、证书和直方图接口请使用 Node.js 24.24.0。先核对设备和安装签名，测试 APK 与示例包相互独立。

```sh
./gradlew :runtime:assembleDebugAndroidTest :runtime:check
npm --prefix js run test:native
adb -s "$ANDROID_SERIAL" install -r runtime/build/outputs/apk/androidTest/debug/runtime-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w com.eitanliu.javascript.test/androidx.test.runner.AndroidJUnitRunner
npm --prefix js run audit:node -- "$ANDROID_SERIAL"
```

确认仪器测试输出成功后读取 `build/node-audit/android.md` 和 `build/node-audit/android.json`。设备清点还会用原生 Node.js 导入设备回传的直方图与密文，校验逐项说明的名称、模式、状态和汇总数，输出 `build/node-audit/remaining.json`。不传序列号时只清点本机隔离上下文，结果写入 vm.md 和 vm.json。清点不会把缺失项改写为已通过的断言，也不采集环境变量、密钥或用户数据。
