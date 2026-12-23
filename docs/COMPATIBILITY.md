# 首版兼容范围

系统提供程序决定 ECMAScript 和 WebView 能力。运行库不自带 JavaScript 引擎，也不将缺失的沙箱能力转交给网页。版本以 [Gradle 目录](../gradle/libs.versions.toml) 与 [npm 锁文件](../js/package-lock.json) 为准。

## 执行方式

| 入口 | 用途 | 行为 |
| --- | --- | --- |
| execute | 示例默认入口 | 异步函数体，支持 await，省略 return 时取最后一条表达式语句的值 |
| evaluate | 普通脚本 | 按引擎脚本完成值求值，跨次共享 globalThis 上的状态 |
| runModule | 沙箱 CommonJS 项目 | 加载入口，等待导出的值或 Promise |
| WebPage.open | 可信本地 HTML | 原生 document、事件和 Web API，可选文档启动脚本，可挂载 view |

两个库共用语法解析代码，均只处理最外层末尾表达式，保留显式返回、注释和嵌套函数。结尾是变量声明、循环、条件语句时没有隐式结果。每次 execute 都有独立局部作用域。对象按 JSON 序列化，循环对象等无法序列化的结果会报错。

## 沙箱 API

| 类别 | 已接入 | 限制 |
| --- | --- | --- |
| 异步与日志 | Promise、queueMicrotask、setTimeout、setInterval、setImmediate 及对应清除函数、console | 日志回调要求提供程序支持 console messaging，定时器由宿主调度 |
| Web 基础对象 | self、URL、URLSearchParams、TextEncoder、TextDecoder、atob、btoa、AbortController | 常用 UTF-8 和 Base64 路径，无 window 或 document |
| 模块 | require、require.resolve、module.exports、exports、__filename、__dirname、JSON、循环缓存 | 只加载已导入的模块，ESM 和 TypeScript 需预打包，无原生插件或设备端 npm 安装 |
| Node.js 内置模块 | buffer、events、path、path/posix、process、timers、timers/promises、stream、string_decoder、url、util | 支持 node: 前缀，process 仅提供隔离的 env、platform、cwd、nextTick；url、util 只公开 URL 和文本编解码相关对象 |
| 文件 | fs 与 fs/promises 的 readFile、writeFile、appendFile、mkdir、readdir、stat、access、unlink | 异步回调和 Promise，授权目录默认只读，无同步文件 API、文件描述符或完整权限模型 |
| 网络 | fetch、Headers、Request、Response、http 与 https 的 get/request | 精确来源授权，内存缓冲响应，支持 text、json、arrayBuffer 和常用响应事件，无流式网络传输、自动重定向或共享 Cookie |
| 宿主 | host 下显式注册的函数，JSON 参数和结果 | 每会话最多 256 个待处理操作，计时器也占用名额。关闭会取消协程，已发生的外部操作不会自动回滚 |

## 页面与运行环境

- WebView 需要 WEB_MESSAGE_LISTENER，传入启动脚本时还需要 DOCUMENT_START_SCRIPT。结果仅接收当前主框架匹配来源与调用标识的消息。
- 页面处理可信内容，启用 JavaScript，默认阻止外部网络、文件与 content URI 读取，未注入运行库的文件、网络或宿主桥。页面仍处于系统 WebView 环境，不能据此推断拥有独立浏览器配置或操作系统级隔离。
- JavaScriptSandbox.isSupported() 只作初步探测。实际服务绑定、特性检查与脚本执行应分别处理失败，模拟器差异见 [排查记录](PITFALLS.md)。
