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
