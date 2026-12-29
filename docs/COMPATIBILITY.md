# 首版兼容范围

系统提供程序决定 ECMAScript 和 WebView 能力。运行库不自带 JavaScript 引擎，也不将缺失的沙箱能力转交给网页。版本以 [Gradle 目录](../gradle/libs.versions.toml) 与 [npm 锁文件](../js/package-lock.json) 为准。

## 执行方式

| 入口 | 用途 | 行为 |
| --- | --- | --- |
| execute | 示例默认入口 | 异步函数体，支持 await，省略 return 时取最后一条表达式语句的值 |
| evaluate | 普通脚本 | 通常按引擎脚本完成值求值。触发宿主调用转换时按 execute 的尾表达式规则返回。跨次共享 globalThis 上的状态 |
| runModule | 沙箱 CommonJS 或 ES 模块项目 | CommonJS 等待导出的值或 Promise，ES 模块等待初始化并返回命名空间 |
| WebPage.open | 本地 HTML | 原生 document、事件和 Web API，可选文档启动脚本，可挂载 view |
| WebPage.openUrl | HTTP 或 HTTPS 网址 | 按网页实际地址加载资源，支持重定向、相对链接和跨站导航，可通过 engine 选择页面引擎 |
| WebPage.openWith | 显式页面引擎 | 由宿主创建独立页面并接入主框架消息，详见 [Gecko 支持范围](GECKO.md) |

两个库共用尾表达式解析逻辑，只为最外层的末尾表达式提供隐式返回，保留显式返回、注释和嵌套函数的返回规则。结尾是变量声明、循环、条件语句时没有隐式结果。每次 execute 都有独立局部作用域。对象按 JSON 序列化，循环对象等无法序列化的结果会报错。只有沙箱入口进行宿主同步调用转换。

## 沙箱 API

| 类别 | 已接入 | 限制 |
| --- | --- | --- |
| 异步与日志 | Promise、queueMicrotask、setTimeout、setInterval、setImmediate 及对应清除函数、console | 日志回调要求提供程序支持 console messaging，定时器由宿主调度 |
| Web 基础对象 | self、URL、URLSearchParams、文本编解码、Base64、AbortController、Blob、File、Web Streams、crypto | 无 window 或 document。只提供部分 WebCrypto 功能 |
| 模块 | CommonJS、ES 模块、JSON 导入属性、包导出与缓存，支持 require 加载同步 ES 模块 | 含顶层等待的依赖图使用异步 import。只加载已导入的代码和授权的内存卷，不在设备上安装 npm 包或加载原生插件 |
| Node.js 内置模块 | [29 个模块的能力和差异](NODE_MODULES.md) | 没有独立的 Node 进程，监听需按本机 IP 和端口授权 |
| 文件 | fs 与 fs/promises，支持宿主私有目录和会话内存卷 | 宿主目录需授权，默认只读。回调、Promise 及[可识别的同步调用](NODE_API_144.md)读写实时目录。内存卷直接同步执行 |
| 进程 | 会话环境、信号、诊断、身份与资源查询、身份和调度请求 | 读取与变更分别由 ProcessAccess 授权，作用于当前宿主应用。普通应用身份切换受系统限制，不能替换进程映像 |
| 网络 | fetch、Headers、Request、Response、HTTP(S)、代理、域名查询、出站套接字与监听 | HTTP 响应在内存缓冲，可读多条 Set-Cookie，不自动重定向或共享 Cookie。目标、代理、DNS 与监听独立授权 |
| 宿主 | host 下显式注册的函数，JSON 参数和结果 | 关闭会取消协程，已发生的外部操作不会自动回滚。脚本和页面默认不设置执行超时 |

## 页面与运行环境

- WebView 需要 WEB_MESSAGE_LISTENER，传入启动脚本时还需要 DOCUMENT_START_SCRIPT。启动脚本限定入口来源。跨站后使用与当前主文档来源匹配的消息端口回传脚本结果。
- 本地 HTML 和网址均支持网络资源和 HTTP(S) 导航，启用 JavaScript 和 DOM 存储。联网需宿主声明 INTERNET，明文 HTTP、混合内容、跨域请求与页面内容安全策略仍由应用和引擎处理。文件与 content URI 访问保持关闭，页面不继承沙箱的宿主函数。
- 新文档开始加载时，旧文档未结束的脚本调用以异常结束。后续调用等待新文档加载完成。超时、取消正在执行的调用或渲染进程退出会关闭页面。WebView 无法提供独立计算沙箱的强制终止保证。
- JavaScriptSandbox.isSupported() 只作初步探测。实际服务绑定、特性检查与脚本执行应分别处理失败，模拟器差异见 [排查记录](PITFALLS.md)。
