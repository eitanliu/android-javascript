# 工程结构

| 位置 | 职责 |
| --- | --- |
| app | Compose 示例，仅通过库的公开接口运行脚本 |
| runtime/src/main | AndroidX JavaScriptEngine 连接、会话生命周期、宿主授权与消息处理 |
| js | 共享表达式解析、沙箱兼容层、依赖锁、脚本测试和打包工具。WebView 只打包表达式解析入口 |
| webview | AndroidX WebKit 页面模式，独立管理 WebView 和页面生命周期 |
| gecko | 应用内选择、显式页面容器、原生回调与 Binder 客户端，不包含 Gecko 原生库 |
| provider | 独立提供程序 APK，系统工厂入口、Gecko 渲染服务、浏览器扩展与 AndroidX WebKit 适配 |
| gradle | Wrapper 与版本目录 |
| reference | 本地参考源码，不参与打包或发布 |

`:runtime`、`:webview` 和 `:gecko` 可以单独集成，互不依赖。示例依赖三个库，`:provider` 只依赖 `:gecko` 和官方 GeckoView。使用 AGP 内置 Kotlin、Java 17、minSdk 26、compileSdk 37.1、targetSdk 37。提供程序单独使用 minSdk 30 和 compileSdk 37.2。

## Gecko 提供程序

系统切换和应用冷启动选择共用 `WebViewFactoryProvider`，每个原生 WebView 由 `GeckoWebViewProvider` 接收调用。显式创建通过 `GeckoWebView` 覆盖页面方法，两条路径共用 `GeckoPage`。编译所需的平台声明只进入 compileOnly JAR。系统接口、启动时序与功能边界见 [Gecko WebView](GECKO.md)。

宿主保留 WebViewClient、WebChromeClient 和被授权的 JavaScript 对象。渲染服务进程只创建一个 GeckoRuntime，每个页面创建独立 GeckoSession。SurfaceControlViewHost 承载 GeckoView，窗口重建不重建文档。Binder 死亡和显式销毁都会关闭对应会话。用户目录、应用身份和页面边界分别限制站点存储、服务调用与脚本回传。

## 参考与取舍

- 运行库和示例只引入各自所需的依赖。
- 入口执行、模块解析与异步任务分层处理。沙箱内的微任务由引擎处理，计时与外部操作交给 Kotlin。
- 按会话注入能力，所有敏感操作在宿主侧重新校验。参考目录不编译进 Android 产物。
- JavaScript 兼容层独立编写并复用 npm 基础库，固定依赖并随产物保留许可。

## 执行与信任边界

同一进程由一个运行库实例持有系统沙箱，每个会话拥有独立 isolate、模块缓存和异步任务。单次调用等待脚本完成值或返回的 Promise，同一会话按序求值。超时或取消正在执行的脚本时销毁相应会话，避免未完成的计算继续影响后续请求。

宿主显式传入模块、函数、文件目录与网络来源。导入项目源码与授予运行期文件权限相互独立。消息通道只交换结构化数据，不传 Android 对象。脚本与宿主应按可信度分会话，不能在已授权会话中混跑不可信依赖。

脚本入口和模块加载器用语法树识别需要宿主回包的调用，沿可追踪的调用关系插入等待。脚本恢复时获得结果或异常。未知的同步边界保留原调用，不能转换的宿主同步方法在发送消息前报错。文件、资源查询和套接字权限仍在 Kotlin 端逐项检查。具体限制见[顶层 API 复核](NODE_API_144.md)。

ES 模块在执行静态依赖之前注册导出访问器，按词法引用读取具名导入，循环依赖共享正在初始化的命名空间。CommonJS 通过 require 加载 ES 模块时先检查整个静态依赖图。源码包含顶层等待时拒绝同步加载，编译器为授权操作插入的等待仍由调用点处理。已完成的模块供 require 和 import 复用。

默认文件模式将会话内编号映射到已经打开的系统文件。改名和同名重建不改变原句柄指向，关闭句柄或会话会释放资源。内存卷与授权目录互斥，模块和脚本文件操作共用同一份会话内数据。两种模式共用文件流、目录遍历与按行读取逻辑。

身份和资源查询、身份变更和调度变更各自授权。会话信号只作用于逻辑进程。原生接口只接受当前应用的操作，不从脚本接收目标系统 PID。真实身份与调度变化可能影响其他会话，不会在关闭后自动回滚。Android 系统禁用的身份切换返回权限错误。HTTPS 客户端按会话和 Agent 维护 TLS 缓存，沿用宿主信任管理器，显式套接字还要核对来源、协议与目标。

页面模式使用真实 WebView，所有页面操作在主线程调度，页面无法调用沙箱注册的宿主函数。页面超时与销毁不等价于系统 isolate 的强制终止。
