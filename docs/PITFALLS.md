# 踩坑记录

## AGP 生成资源目录

AGP 9.5.3 拒绝把任务 Provider 直接传给 Android SourceSet。使用 Variant API 的 addGeneratedSourceDirectory 将每个变体与生成任务的输出目录关联，保留任务依赖。

## Kotlin 与 WebView 排查

- KDoc 中的通配域名或路径可能构成嵌套注释边界，遇到注释未闭合时向前检查示例文字。
- WebView 在创建线程操作。设备测试不要在主线程阻塞等待 JavaScript 回调。依赖真实渲染的用例需将视图挂入可见窗口。
- Compose 释放旧宿主时先核对视图归属，避免暂停或销毁已被新宿主接管的实例。

## apksim 的不同执行方式

本机 Android CLI 1.1.17205650 的 apksim 在普通应用模式提供 Chromium WebView 145.0.7632.218，可渲染页面并回传 DOM 结果。系统沙箱基础探测可通过，但绑定外部 JsSandboxService0 返回 false。通过 apksim adbd 运行仪器测试时，测试进程报告 No WebView installed。遇到这两种情况分别记录提供程序、服务连接和页面结果，使用完整 AVD 补测系统能力。

## 本地 HTML 被拦截

加载本地 HTML 时对所有 shouldInterceptRequest 请求统一拒绝，会导致主文档加载失败。允许本地数据及本页基准地址，保留网络、文件和内容访问限制。用启动脚本、DOM 读写及外部请求拒绝用例共同回归。
