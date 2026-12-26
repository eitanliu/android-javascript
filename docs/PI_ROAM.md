# Pi Roam 双端验证

在示例的「Pi AI」页打开示例菜单，选择「Pi Roam」。服务启动后，系统 WebView 使用一次性链接登录。返回时结束服务，旋转时保留同一服务并重建网页。

「Node.js → 工作目录」选中的真实目录对应 Roam 的 `/home`。默认使用应用私有目录。选择手机共享目录需要用户授予存储访问权。工作文件保留在磁盘上，服务的数据库、插件开关和会话记录使用独立内存卷，退出后释放。官方环境可能在主目录内创建 `.local/share/pi` 工作子目录。

## 验证结果

按[官方文档](https://docs.earendil.com/pi/latest/roam)和 [1.12.0 源码](https://github.com/earendil-works/pi/tree/145f6b3a1f9239e82e587ad60a17290227ae1b55/apps/roam)核对。原生使用 Node.js 26.15.1，Android 使用 API 35 arm64 模拟器和系统 WebView 159.0.8154.107。

| 功能 | 实际结果 |
| --- | --- |
| 服务与登录 | [同版服务端](../js/examples/pi-roam/server.mjs)在两端监听 `127.0.0.1` 的临时端口。通过本地套接字取得一次性登录链接。原生和本机兼容层验证首次兑换成功、重复兑换不再发令牌。设备上由官方网页登录 |
| 插件 | 官方 `plugin-list` 列出 44 个插件。原生与本机兼容层逐项比较名称和状态。构建生成 39 份服务端、41 份网页、29 份 Worker 脚本。数量是插件入口覆盖，不能推断每个功能都经过测试 |
| 会话 Worker | 通过 `Things` 创建私有会话，持有 `SessionStart` 触发默认启动器。两端均启动发布包的 `dist/worker.js`，经高级序列化 IPC 返回就绪，重载同一组脚本无需更新，停止后会话退出 |
| 网页交互 | [设备测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/RoamUiTest.kt)检查登录后的主页高度并点击账户和偏好设置。另在设备上将语言从浏览器默认改为简体中文，返回后首页和模型选择面板显示中文 |
| 文件 | [服务端测试](../app/src/androidTest/java/com/eitanliu/javascript/sample/RoamTest.kt)用官方执行环境读写文件，宿主改写后按路径读到新内容。Files 插件通过「此设备」读取同一文件并创建子目录，宿主核对实际目录。私有目录与手机共享目录均通过 |
| 打包 | [准备脚本](../js/examples/pi-roam/prepare.mjs)在构建机调用官方插件和网页构建接口，保留原始模块与分开的插件产物。Debug 和 Release 示例的 `assets/pi-roam/` 均含 1153 个服务模块文件、216 个 Worker 文件、630 个资源文件及索引与许可。发布 AAR 不携带这些文件 |

## 平台差异

| 项目 | Android 行为 |
| --- | --- |
| 启动方式 | 使用发布包的 `startServer`，生命周期随示例页面管理。未启动桌面 CLI 监督进程、系统服务、后台自启或远程中继 |
| 进程和 IPC | 官方 `fork` 入口由宿主单独核准，Worker 使用独立的 JavaScriptEngine isolate 和逻辑 PID。进程间消息只传值，不转交系统句柄。独立的内存卷和本地套接字不提供跨进程文件锁 |
| 编译缓存 | 保留官方插件缓存调用。系统引擎不接受桌面 V8 启动参数，`vm.Script` 只在同一会话内复用解析结果。缓存不能与原生 Node.js 或其他会话互换，不能强制执行 V8 垃圾回收 |
| 设备文件 | `/home` 的文件读写交给宿主实时执行。其他卷内路径不映射手机根目录。未授予任意系统命令、SSH、原生扩展或常驻终端服务权限。独立的「终端」示例才会启动真实 Android Shell |
| 构建与扩展 | 设备直接使用固定版本的插件和网页产物。未验证在设备上安装第三方插件、重新编译插件源文件或更新发行包 |
| 模型与服务 | Roam 不继承 Pi AI 的密钥，也不自动接入外部模型。验证通过的是本机服务、页面、文件和会话生命周期。真实推理及工具调用由 [Pi AI 和 Durable](PI_AI.md) 分别测试 |

## 复测

运行 `./gradlew :app:testPiRoam :app:assembleDebug :app:assembleDebugAndroidTest`。项目构建工具链使用 Node.js 24.24.0，安装时 npm 会提示上游要求 Node.js 26.15.1 或更高。基线复测只在启动 Worker 时去掉 Node.js 24 不识别的 `--managed-zone-memory`。用 Node.js 26.15.1 在 `js/examples/pi-roam` 执行 `npm test` 可保留上游全部默认启动参数。设备安装两个 APK 后运行 `RoamTest` 和 `RoamUiTest`。
