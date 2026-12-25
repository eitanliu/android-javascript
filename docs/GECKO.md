# Gecko WebView 接入与切换

本项目用 Mozilla 官方稳定版 [GeckoView](https://source.firefox.dev/docs/mobile/android/geckoview/consumer/geckoview-quick-start.html) 实现 Android 原生 WebView 提供程序。当前依赖为 `org.mozilla.geckoview:geckoview:162.0.20261218144139`，版本来自 [Mozilla Maven](https://maven.mozilla.org/maven2/org/mozilla/geckoview/geckoview/maven-metadata.xml)，集中在[版本目录](../gradle/libs.versions.toml)。参考了[系统提供程序的工厂分层](https://github.com/Bemly/Sinytra)。构建无需本地参考源码或修改 Firefox。

## 选择入口

| 方式 | 页面创建 | 影响范围 | 生效与恢复 |
| --- | --- | --- | --- |
| 跟随系统 | `WebView(context)` | 当前设备已选的实现 | 默认路径 |
| 指定官方渠道 | `WebViewSelection.selectChannel` 与 `install` | 应用主进程和依赖该包的脚本服务 | Android 9 起，冷启动生效，选择跟随系统后重启恢复 |
| 显式创建 | `provider.create(context)` | 本次新建的页面 | 立即生效，下次创建普通 WebView 即可使用进程默认内核 |
| 应用冷启动 | `WebViewSelection.select` 与 `install` | 宿主主进程的原生构造器、静态接口与 AndroidX WebKit | 选择后冷启动。保存 null 后重启恢复系统选择 |
| 系统切换 | 开发者选项中的 WebView 实现 | 使用系统 WebView 的应用 | 仅适用于已配置候选的系统镜像。切回原提供程序并重新启动使用方 |

需要同时使用 DOM 和 AndroidX JavaScriptEngine 时，推荐显式创建。Gecko 提供网页 JavaScript 和 DOM，没有 AndroidX JavaScriptSandbox 服务。进程或系统选用 Gecko 后，依赖该服务的沙箱、Node.js 和 npm 示例会报告不支持。现有会话不会转到网页执行。

## 官方 WebView 渠道

示例每次打开「内核」都通过 `WebViewChannels.installed(context)` 读取本机渠道。Android 9 起可以指定包名，使用此功能无需安装 Gecko。菜单保留「跟随系统」，并列出当前用户已安装且启用的候选包及版本。保存选择和主进程启动时重新核对系统配置、包信息、WebViewLibrary 和签名。无固定发行证书的候选只接受系统预装包或其更新。

在工作线程调用 `WebViewSelection.selectChannel(context, channel.packageName)` 保存选择。只有应用下次冷启动才会切换，不改变系统或其他应用的内核。启动接入见下方「主进程冷启动」。每个指定包使用独立的网页数据目录和 Chromium 版本偏好，跟随系统时使用原目录。AndroidX JavaScriptEngine 能力取决于实际加载的包及其服务。

示例从已打开的 Chromium 网页立即重启时会先刷新 Cookie。网页的 `localStorage` 由浏览器异步写入，刚修改就结束进程可能来不及保存。四个渠道的冷启动、网页渲染、脚本执行和数据隔离结果见[测试记录](TESTING.md)。

## 构建与安装

宿主库最低 API 26，Gecko 接入入口要求 API 30 及以上，设备还需支持 WebView。提供程序使用 SDK 37.2，其他模块继续使用 37.1，目标 API 37。完整工程构建环境见 [README](../README.md)。

```sh
android sdk install platforms/android-37.2
./gradlew :gecko:assembleRelease :gecko-provider:assembleDebug :app:assembleDebug
adb -s "$ANDROID_SERIAL" install -r gecko-provider/build/outputs/apk/debug/gecko-provider-debug.apk
adb -s "$ANDROID_SERIAL" install -r app/build/outputs/apk/debug/app-debug.apk
android run --device="$ANDROID_SERIAL" --apks=app/build/outputs/apk/debug/app-debug.apk
```

`ANDROID_SERIAL` 需指向目标设备。默认包含官方 AAR 提供的 arm64-v8a、armeabi-v7a、x86_64。仅为单一 ABI 构建时可以加 `-PgeckoAbi=arm64-v8a` 等参数。系统若同时运行 32 位和 64 位应用，应保留对应架构。更新依赖后用 `./gradlew :gecko:dependencies :gecko-provider:dependencies --write-locks` 刷新两个模块的编译、运行依赖锁。提供程序版本码来自官方构建时间的 UTC 秒数。

| Gradle 任务 | 包名 | 用途 |
| --- | --- | --- |
| `:gecko-provider:assembleDebug` | `com.eitanliu.javascript.gecko.provider.debug` | 与 Debug 示例或测试宿主配合使用 |
| `:gecko-provider:assembleRelease` | `com.eitanliu.javascript.gecko.provider` | 正式接入，分发前使用自己的稳定证书签名 |
| `:gecko-provider:assembleAosp` | `com.android.webview` | 仅供预留该候选且没有同名安装的可调试系统镜像验证 |

独立提供程序没有桌面入口。打开示例顶部「内核」，选择「仅 DOM 使用 Gecko」后运行 DOM 示例。选择「整个应用使用 Gecko」会提示立即重启或稍后生效。立即重启通过非导出的独立进程接力，旧进程自行退出，恢复选中的示例和脚本草稿，结束旧页面与运行中的任务。选择「稍后」可继续使用当前内核，点「待重启」后重新选择可以再次确认。

分发前核对 APK 签名及第三方许可。GeckoView 使用 [MPL 2.0](https://www.mozilla.org/MPL/2.0/)，对应源码修订可从[官方 POM](https://maven.mozilla.org/maven2/org/mozilla/geckoview/geckoview/162.0.20261218144139/geckoview-162.0.20261218144139.pom)核对。编译期的平台声明依据 [AOSP WebView 接口](https://android.googlesource.com/platform/frameworks/base/+/android15-release/core/java/android/webkit/) 的 Apache 2.0 签名整理。

## 应用内接入

宿主依赖 `implementation(project(":gecko"))`。模块清单通过服务 Intent 声明包可见性。Gecko 原生库只放在提供程序 APK。宿主加载网络页面仍需自己声明 INTERNET，离线页面无需请求该权限。

### 确定可信提供程序

```kotlin
import com.eitanliu.javascript.gecko.GeckoProvider

val provider = GeckoProvider(GeckoProvider.DEBUG)
val installed = provider.available(context)
```

正式包可以用 `GeckoProvider()`。默认要求提供程序与宿主同签名。使用独立签名时，通过 `GeckoProvider(GeckoProvider.RELEASE, certificateSha256)` 指定受信任发布证书的 SHA-256 十六进制摘要。摘要应通过宿主构建配置分发，可以从受控签名产物的 `apksigner verify --print-certs` 输出核对。不要从待验证设备上的未知 APK、网页或外部 Intent 自动采信签名。

`available` 核对设备版本、安装与启用状态、单一当前签名、WebViewLibrary、协议版本及服务身份。未安装、不可见、签名错误或缺少服务时返回 null。应用内入口仅接入本项目协议的 Gecko 包，不负责替换其他 Chromium 渠道。系统候选名单和应用信任列表彼此独立。

### 方法一 · 显式创建页面

```kotlin
import android.os.Build
import android.webkit.WebView

val view = if (Build.VERSION.SDK_INT >= 30 && provider.available(context) != null) {
    provider.create(context)
} else {
    WebView(context)
}
view.settings.javaScriptEnabled = true
view.loadDataWithBaseURL(
    "https://example.invalid/",
    "<button>42</button>",
    "text/html",
    "utf-8",
    null,
)
```

在主线程创建，先设置 WebViewClient、WebChromeClient 和脚本，再加载。求值应等待 `onPageFinished`。不用时从父容器移除并 `destroy()`。显式选择的包失效时 `create` 抛出异常，由调用方决定是否重新创建系统页面。服务进程退出通过 `onRenderProcessGone` 通知，已退出的实例不可复用。

进程默认实现与目标不同的情况下，返回原生 WebView 子类，系统 WebView 仍负责创建容器。调用 `provider.create(context, profile = "work")` 可隔离同一宿主中的不同站点数据。创建后不能把现有 WebView 对象改成另一种内核。若进程已经使用目标包，默认调用直接创建原生 WebView，需分区时应在工厂初始化前调用 `WebView.setDataDirectorySuffix`。

显式创建不会改写 `WebView.getCurrentWebViewPackage()`、CookieManager 或 AndroidX 的全局能力查询。对 `GeckoWebView` 使用实例的 `scripts.addListener`、`scripts.addScript`。监听器只接收匹配规则的主框架字符串。支持精确 HTTP(S) 来源、通配子域和 `*`，敏感消息应限定精确来源。示例的 [GeckoEngine](../app/src/main/java/com/eitanliu/javascript/sample/SampleApplication.kt) 通过 [PageEngine](../webview/src/main/java/com/eitanliu/javascript/webview/PageEngine.kt) 接入 `WebPage.openWith`，沿用原有脚本求值、超时和释放行为。

### 方法二 · 主进程冷启动

```kotlin
import android.app.Application
import android.content.SharedPreferences
import android.webkit.WebSettings
import com.eitanliu.javascript.gecko.GeckoProvider
import com.eitanliu.javascript.gecko.WebViewSelection

class HostApplication : Application() {
    companion object {
        val target = GeckoProvider()
    }

    override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences =
        super.getSharedPreferences(WebViewSelection.preferencesName(name), mode)

    override fun onCreate() {
        super.onCreate()
        val state = WebViewSelection.install(this, target)
        if (state == WebViewSelection.State.GECKO || state == WebViewSelection.State.CHANNEL) {
            WebSettings.getDefaultUserAgent(this)
            WebViewSelection.ready(this)
        }
    }
}
```

在宿主清单注册 Application，或者把初始化逻辑合入现有 Application。只使用官方渠道时调用 `WebViewSelection.install(this)`。额外支持 Gecko 时传入宿主认可的提供程序，以上示例针对 Release，调试时传入对应的 Debug 包。

```kotlin
val saved = WebViewSelection.select(context, HostApplication.target)
val pending = WebViewSelection.selected(context)
val active = WebViewSelection.active
```

`saved` 表示选择写入成功，`pending` 是下一次启动要加载的包名，`active` 是当前已由应用安装的工厂包名。选择跟随系统时调用 `WebViewSelection.select(context, null)`。只有下一次冷启动才会改变主进程的工厂，重新创建 Activity 不足以切换。宿主应先完成自己的状态保存，重启动作见 [RestartActivity](../app/src/main/java/com/eitanliu/javascript/sample/RestartActivity.kt)。

该入口使用 Android [非 SDK 接口](https://developer.android.com/guide/app-compatibility/restrictions-non-sdk-interfaces)，具有系统版本和厂商限制。必须早于 WebView、CookieManager、WebSettings 和 AndroidX WebKit 的首次初始化，注意某些 ContentProvider 会早于 Application.onCreate 执行。初始化期间不要从其他线程并行创建 WebView。其他进程和低版本设备会跳过。若工厂已经初始化、访问受限、上一次装载中断或重新校验失败，保留现有系统路径并清除无效选择。启动标记由 `ready` 在工厂确认后清除。若 Chromium 数据目录已切换后发生初始化异常，当前启动可能失败，下次冷启动恢复跟随系统，避免在同一进程混用两个版本。

## 系统集成

系统会核对候选包名、签名或预装身份、版本下限、目标 SDK、各用户的启用状态和 WebViewLibrary。普通量产设备安装 APK 无法自行增加候选。具体规则见 [Android WebView Providers](https://chromium.googlesource.com/chromium/src/+/HEAD/android_webview/docs/webview-providers.md) 和 [AOSP 集成说明](https://chromium.googlesource.com/chromium/src/+/HEAD/android_webview/docs/aosp-system-integration.md)。

对于自有系统镜像，在产品的 `config_webview_packages.xml` 中保留原默认实现，并在 `webviewproviders` 下增加独立包。以下是新增节点，签名内容须替换为可信发布证书的完整 DER 的 Base64，和应用内校验使用的 SHA-256 摘要格式不同。

```xml
<webviewprovider
    description="Gecko WebView"
    packageName="com.eitanliu.javascript.gecko.provider"
    availableByDefault="false">
    <signature>BASE64_DER_CERTIFICATE</signature>
</webviewprovider>
```

部署签名后的 APK 和系统配置，核对 `dumpsys webviewupdate` 已把该包列为有效候选，再通过开发者选项切换。生产包保持自有包名。禁止用测试包覆盖已有的系统 WebView。

下面的示例仅用于独立的 userdebug 或 eng 镜像。先记录原来的当前包和首选包，确认系统已有 `com.android.webview` 候选且没有安装同名包，再执行安装。切换会终止依赖旧 WebView 的应用进程。

```sh
adb -s "$ANDROID_SERIAL" shell getprop ro.build.type
adb -s "$ANDROID_SERIAL" shell dumpsys webviewupdate
adb -s "$ANDROID_SERIAL" shell pm path com.android.webview
./gradlew :gecko-provider:assembleAosp
adb -s "$ANDROID_SERIAL" install gecko-provider/build/outputs/apk/aosp/gecko-provider-aosp.apk
adb -s "$ANDROID_SERIAL" shell dumpsys webviewupdate
adb -s "$ANDROID_SERIAL" shell cmd webviewupdate set-webview-implementation com.android.webview
adb -s "$ANDROID_SERIAL" shell dumpsys webviewupdate
```

确认当前包和首选包已变化，等待 RELRO 完成。在未引入客户端库的应用中冷启动原生 WebView，验证页面、事件、脚本执行和导航。恢复时将 `ORIGINAL_PROVIDER` 设为事先记录的包名，先切回并核对，再处理测试包。

```sh
adb -s "$ANDROID_SERIAL" shell cmd webviewupdate set-webview-implementation "$ORIGINAL_PROVIDER"
adb -s "$ANDROID_SERIAL" shell dumpsys webviewupdate
```

## 接口映射与差异

Android 保留原生 WebView 对象。系统工厂从 R、S、T 或 B 入口创建 [GeckoWebViewProvider](../gecko-provider/src/main/java/com/eitanliu/javascript/gecko/provider/GeckoWebViewProvider.java)。平台接口声明只用于编译。显式模式与系统模式共用 [GeckoPage](../gecko/src/main/java/com/eitanliu/javascript/gecko/GeckoPage.java)，由提供程序进程中的官方 GeckoView 绘制和处理输入。

| 能力 | 当前行为与限制 |
| --- | --- |
| 显示和输入 | Android 11 起用 SurfaceControlViewHost 嵌入窗口。API 35 起优先交接触摸手势，旧系统使用置顶 Surface，可能影响同窗口遮罩和裁剪。窗口重建保留 GeckoSession |
| 导航 | HTTP(S)、额外请求头、停止、刷新、前进后退、历史快照、标题和进度。保留网络栈管理的头。主文档内导航调用 shouldOverrideUrlLoading，多窗口请求默认拒绝 |
| 本地内容 | loadData、loadDataWithBaseURL、宿主 APK 的 android_asset、开启后的 content URI 和宿主主动加载时的顶层 shouldInterceptRequest。HTML 在 Gecko 内是 data 文档，通过 base 标签解析相对地址。原生回调使用逻辑网址，网页的 location 与安全来源仍由 Gecko 决定 |
| 表单与拦截 | postUrl 在宿主提交表单并加载响应，重定向报错。没有任意子资源响应替换、流式拦截或原生文件系统访问能力 |
| 脚本 | 默认禁用。evaluateJavascript 在页面环境中执行，返回 JSON 编码结果，失败、关闭或等待超时返回 `"null"`。Promise 的等待由 WebPage 提供。严格 CSP 或页面重写浏览器内置函数可能影响求值 |
| AndroidX WebKit | 支持主框架字符串消息、来源匹配与文档启动脚本。网络页通过内置扩展按会话和主文档匹配后运行，本地页在宿主脚本前安装。未实现跨框架执行世界、二进制消息和 Chromium 扩展功能 |
| JavaScript 接口 | 仅为可信页面注册。只映射公开对象的公开 @JavascriptInterface 实例方法，支持字符串、布尔和常用数字参数。对象保留在宿主，移除后新调用会被拒绝。避免重载及依赖成员名混淆 |
| 回调和工具 | 支持字符串 WebMessagePort、控制台、文内查找、焦点链接、长按目标、下载通知和证书信息。证书错误按失败处理。打印输出完整 PDF，支持取消。MHTML 归档包含当前主文档和内联资源，不重新抓取外部资源 |
| 状态恢复 | 普通网络页按调用 UID、数据分区、当前网址与随机标识恢复 Gecko 快照。渲染进程最多暂存 32 份，10 分钟后过期。进程退出或快照失效时回退到当前网址。私密页、本地合成内容不保存 |
| Cookie 与存储 | Gecko 网站自身的 Cookie、localStorage 按 contextId 分区。系统或进程模式的 CookieManager 另有宿主内存记录，仅向同主机网络文档同步非 HttpOnly 写入，加载时接收网页可见 Cookie。不能枚举或完整删除 Gecko 的 HttpOnly、第三方和分区 Cookie。不要用 removeAllCookies 作为完整退出登录的保证 |
| WebSettings | JavaScript、UA、主导航禁网、禁用缓存等映射到对应入口。文本缩放、视口与图片策略只部分作用于本地文档。部分字体、数据库、媒体和旧版开关只保留设置值，不承诺 Chromium 的执行语义 |
| 其他平台能力 | 未实现 Chromium DevTools、Tracing、ServiceWorker 请求替换、完整打印选页、原生渲染进程控制、弹窗及完整权限委托。部分过时接口返回空值或不操作。未做全量 CTS 等价性验证 |

### 数据与权限边界

- GeckoRuntime 由提供程序进程持有，不在第三方应用内加载 Gecko 的资源和私有子服务。每个页面有独立的 GeckoSession 和 Binder 句柄。宿主进入其他进程时不要传递 WebView 实例。
- 渲染服务面向不同签名的宿主开放，按 Binder 调用 UID 校验每次页面操作，按宿主 INTERNET 权限和页面设置限制网络。宿主自定义网络安全配置、代理和 Chromium 存储策略不会自动移植到提供程序的网络栈。敏感内容仍需由宿主限制来源。
- 同一数据分区的页面会共享站点数据。安装身份保存在宿主不参与备份的目录，清除宿主数据会产生新身份，提供程序旧分区不会因此自动删除。WebStorage.deleteAllData 会请求清理当前活跃普通页面的整个分区，可能同时影响该分区的 Cookie。其他活跃页面仍可重新写入数据。
- HTML、脚本和结果使用有界传输，大文本使用只读共享内存。单个文本载荷至多 8 MiB，Gecko 另有 2 MiB 的编码后 data URL 限制，包含 Base64 与注入脚本开销。网络资源由 Gecko 自身加载。关闭、取消或导航后不要重用旧文档的消息应答。

## 复测

需要独立的完整 Android 镜像。单应用模式的 `android apksim` 没有系统 WebView 更新服务，无法证明系统候选切换或跨包渲染。使用明确的设备序列号，应用内测试使用 Debug 包，系统测试使用上文的系统集成包。

触摸和键盘用例需要独占 UiAutomation。刚使用过 `android layout` 或 `android input` 时，先结束该测试设备上的 CLI 布局检查。若提示 `UiAutomationService already registered`，可在确认没有其他任务使用该设备后执行 `adb -s "$ANDROID_SERIAL" shell am force-stop com.android.cli.interact.instrumentation`，再重新运行仪器测试。

```sh
./gradlew :gecko:testDebugUnitTest :gecko:assembleDebugAndroidTest :webview:assembleDebugAndroidTest
adb -s "$ANDROID_SERIAL" install -t -r gecko/build/outputs/apk/androidTest/debug/gecko-debug-androidTest.apk
adb -s "$ANDROID_SERIAL" install -t -r webview/build/outputs/apk/androidTest/debug/webview-debug-androidTest.apk
```

测试参数 `PROVIDER_SHA256` 来自本地构建的可信 Debug APK。若测试宿主与提供程序同签名，可以去掉 `-e providerSha256` 及其值。将 `ORIGINAL_PROVIDER` 设为安装前记录的系统包名。以下命令只改仪器测试宿主自己的选择。

```sh
GECKO_TEST=com.eitanliu.javascript.gecko.GeckoTest
SELECTION_TEST=com.eitanliu.javascript.gecko.SelectionTest
RUNNER=com.eitanliu.javascript.gecko.test/androidx.test.runner.AndroidJUnitRunner
adb -s "$ANDROID_SERIAL" shell am instrument -w -e providerSha256 "$PROVIDER_SHA256" -e mode explicit -e expected "$ORIGINAL_PROVIDER" -e sitePort 37893 -e class "$GECKO_TEST" "$RUNNER"
adb -s "$ANDROID_SERIAL" shell am instrument -w -e providerSha256 "$PROVIDER_SHA256" -e select gecko -e class "$SELECTION_TEST#selectNextProcess" "$RUNNER"
adb -s "$ANDROID_SERIAL" shell am instrument -w -e providerSha256 "$PROVIDER_SHA256" -e mode process -e expected com.eitanliu.javascript.gecko.provider.debug -e sitePort 37895 -e class "$GECKO_TEST" "$RUNNER"
adb -s "$ANDROID_SERIAL" shell am instrument -w -e providerSha256 "$PROVIDER_SHA256" -e select system -e class "$SELECTION_TEST#selectNextProcess" "$RUNNER"
adb -s "$ANDROID_SERIAL" shell am instrument -w -e mode stock -e expected "$ORIGINAL_PROVIDER" -e class "$GECKO_TEST#renderAndEvaluate" "$RUNNER"
```

系统切换成功并确认测试宿主已清除进程选择后，以下命令分别验证原生 WebView 与原有独立 DOM 库。

```sh
adb -s "$ANDROID_SERIAL" shell am instrument -w -e mode system -e expected com.android.webview -e sitePort 37892 -e class "$GECKO_TEST" "$RUNNER"
adb -s "$ANDROID_SERIAL" shell am instrument -w com.eitanliu.javascript.webview.test/androidx.test.runner.AndroidJUnitRunner
```

核对运行器的 `OK`、失败与跳过记录，结合系统当前包、宿主进程日志、页面内核特征和实际输入结果判断。仅看到 APK 安装成功、类可加载或 UA 字符串均不足以验证切换。

### 分区和启动故障

在相同 `-e mode` 与 `-e expected` 下，使用上面的仪器命令，仅执行 `-e class "$GECKO_TEST#siteProfile"`。固定一个未占用的 `-e sitePort`，分四次启动，并按表添加参数。测试服务器只监听设备回环地址。

| 启动 | 追加参数 | 预期 |
| --- | --- | --- |
| 1 | `-e profile one -e saveData first` | 分区 one 初始为空，写入 first |
| 2 | `-e profile two -e saveData second` | 分区 two 初始为空，写入 second |
| 3 | `-e profile one -e expectData first` | Cookie 和 localStorage 均为 first，随后清理 |
| 4 | `-e profile two -e expectData second` | Cookie 和 localStorage 均为 second，随后清理 |

先用 `selectNextProcess` 保存 Gecko，下一次运行 `-e class "$SELECTION_TEST#verifyFallback" -e fallback "$ORIGINAL_PROVIDER"`。追加 `-e initializeFirst true` 可以模拟 WebView 已被其他组件初始化。使用不同的 `providerSha256` 可以模拟证书不匹配。验证上次启动中断时，在保存选择后先执行一次 `-e mode process -e skipReady true -e class "$GECKO_TEST#renderAndEvaluate"`，再执行 `verifyFallback`。每个场景结束都应确认失效选择已被清理。

### 已验证结果

| 环境 | 结论 |
| --- | --- |
| Android 15 API 35，arm64 Google APIs userdebug | 原系统包为 Chromium 124。AOSP 测试包被系统列为有效候选，实际切换后当前和首选均为 Gecko 162。独立宿主 14 项、原有 WebPage 5 项通过，包含真实触摸 42 → 43。恢复 Chromium 后原生构造与 5 项 DOM 回归通过 |
| Android 15 API 35，arm64 Google Play user | 未修改系统选项。显式页面和冷启动工厂各 18 项通过，两种模式分别完成四次分区启动测试。提前初始化、启动中断、错误证书和禁用包均回退成功。实际界面验证了推迟、双向立即重启、脚本草稿恢复和明暗主题。设备内置 Chromium 124 不支持本项目沙箱所需的消息端口 |
| Android 17 API 37.2，arm64 Google APIs userdebug | 显式、主进程、系统三条路径分别通过 18 项测试，包含真实输入和 PDF。额外完成系统路径的四次分区验证。系统切换后的独立 WebPage 5 项通过。原 Chromium 149 在切换前后均通过 7 项沙箱和 5 项 DOM 测试，当前包、首选包和候选状态已核对还原 |
| android apksim API 37 | 未安装提供程序时显示跟随系统，禁用两个 Gecko 选项并显示条件提示 |

Android 17 的示例选择「仅 DOM 使用 Gecko」后，同一主进程的沙箱返回 42，Node.js 返回 `{"file":"lib/sum.js","value":42}`，DOM 返回「计数 · 42」。系统改选 Gecko 后也实测了点击页面按钮由 42 变为 43，沙箱入口则明确提示需要支持该服务的提供程序。

测试使用独立镜像与本地测试签名，未改动用户真机。API 35 上官方 GeckoView 在无 Activity 的嵌入窗口中可能记录 WindowInsets 监听器错误，关闭页面也可能有延迟到达的会话日志。已验证实际显示、按键、输入框回读和销毁重建，未覆盖所有输入法、系统栏和厂商定制。正式分发前需另测目标镜像、签名与升级策略。
