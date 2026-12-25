# 踩坑记录

## AGP 生成资源目录

AGP 9.5.3 拒绝把任务 Provider 直接传给 Android SourceSet。使用 Variant API 的 addGeneratedSourceDirectory 将每个变体与生成任务的输出目录关联，保留任务依赖。

生成目录里有完整的 npm 包仍可能在打包时漏文件。默认忽略规则会跳过点文件和下划线开头的目录，本次实际漏掉一个 `.manifest.json` 和两个 `_vendor/` 解析器。只在需要 npm 项目的应用与仪器测试变体调整 `ignoreAssetsPatterns`，核对 APK 中的相对路径和原始字节，并用设备的 AssetManager 读取。

## Kotlin 与 WebView 排查

- KDoc 中的通配域名或路径可能构成嵌套注释边界，遇到注释未闭合时向前检查示例文字。
- WebView 在创建线程操作。设备测试不要在主线程阻塞等待 JavaScript 回调。依赖真实渲染的用例需将视图挂入可见窗口。
- Compose 释放旧宿主时先核对视图归属，避免暂停或销毁已被新宿主接管的实例。

## apksim 的不同执行方式

本机 Android CLI 1.1.17205650 的 apksim 在普通应用模式提供 Chromium WebView 145.0.7632.218，可渲染页面并回传 DOM 结果。系统沙箱基础探测可通过，但绑定外部 JsSandboxService0 返回 false。通过 apksim adbd 运行仪器测试时，测试进程报告 No WebView installed。遇到这两种情况分别记录提供程序、服务连接和页面结果，使用完整 AVD 补测系统能力。

## 模拟器与本机的 TLS 互测

本机 Platform Tools 37.0.3 在连续创建反向转发的测试中出现 ADB 进程退出，日志包含 `handle_packet disallowed connect`，仪器命令退出码为 255。命令中断不能计入握手结果。当前用例由模拟器通过[主机回环别名](https://developer.android.com/studio/run/emulator-networking-address)访问本机 Node.js，证书包含该 IP。反向角色由 Node.js 通过临时正向转发访问模拟器回环服务。完成后按设备和端口核对、移除本次创建的规则。

若客户端等待会话事件超时，先区分本机收到的 TCP 连接数、完成的 TLS 握手数和请求数。虚拟网卡重传时可能出现连接已到达但尚未完成握手的情况。系统 TLS 1.3 的票据在握手后到达，客户端应在写入应用数据之前开始读取。

## Durable 订阅完成早于显示回调

在原生 Node.js 给显示回调加入延迟后，`watch.stop()` 已返回，但当前回调仍在执行。依赖回调结束时的累计值会把 8 个 Token 记为 0。结束前等待已开始的显示任务，用本轮输入和最终助手条目限定的范围读取已提交用量与工具结果。回归见[分段请求](../js/examples/pi-ai/test/durable-exchange.mjs)。

## 本地 HTML 被拦截

加载本地 HTML 时对所有 shouldInterceptRequest 请求统一拒绝，会导致主文档加载失败。允许本地数据及本页基准地址，保留网络、文件和内容访问限制。用启动脚本、DOM 读写及外部请求拒绝用例共同回归。
