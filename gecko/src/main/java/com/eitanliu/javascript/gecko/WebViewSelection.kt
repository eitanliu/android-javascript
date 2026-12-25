package com.eitanliu.javascript.gecko

import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.res.AssetManager
import android.content.res.Resources
import android.os.Build
import android.os.Looper
import android.util.AtomicFile
import android.util.Log
import android.webkit.WebView
import androidx.annotation.RequiresApi
import java.io.File

/** 保存当前应用的进程级内核选择。只在主进程冷启动时安装，不热替换已有 WebView。 */
object WebViewSelection {
    private const val TAG = "WebViewSelection"
    private const val ENTRY = "com.android.webview.chromium.WebViewChromiumFactoryProviderFor"
    private var attempted = false

    enum class State {
        SYSTEM, GECKO, FAILED, SKIPPED, CHANNEL,
    }

    @Volatile
    var active: String? = null
        private set
    @Volatile
    var state = State.SYSTEM
        private set

    /** 安装进程工厂前的系统版本，供设置界面区分跟随系统和指定渠道。 */
    var systemVersion: String? = null
        private set

    @Volatile
    private var dataSuffix: String? = null

    /** 供 Application.getSharedPreferences 调用，避免切换 Chromium 版本时对其他渠道触发降级清理。 */
    fun preferencesName(name: String?): String? {
        val suffix = dataSuffix
        return if (suffix != null && name == "WebViewChromiumPrefs") "${name}_$suffix" else name
    }

    private fun choice(context: Context) = AtomicFile(File(context.noBackupFilesDir, "gecko-choice"))
    private fun pending(context: Context) = File(context.noBackupFilesDir, "gecko-loading")

    /** 下次冷启动的选择，null 表示跟随系统。 */
    @Synchronized
    fun selected(context: Context): String? = runCatching {
        choice(context).readFully().decodeToString().takeIf { it.isNotBlank() }
    }.getOrNull()

    /** 保存成功后返回 true。传 null 恢复跟随系统，现有页面在进程结束前保持原内核。 */
    @Synchronized
    fun select(context: Context, provider: GeckoProvider?): Boolean {
        if (provider != null && provider.available(context) == null) return false
        return save(context, provider?.packageName)
    }

    /** 保存系统配置中当前可用的官方渠道。只影响本应用下次冷启动，校验或写入失败时返回 false。 */
    @Synchronized
    fun selectChannel(context: Context, packageName: String): Boolean {
        if (WebViewChannels.resolve(context, packageName) == null) return false
        return save(context, packageName)
    }

    private fun save(context: Context, name: String?): Boolean = runCatching {
        val file = choice(context)
        if (name == null) {
            file.delete()
            return !file.baseFile.exists()
        }
        val stream = file.startWrite()
        try {
            stream.write(name.encodeToByteArray())
            file.finishWrite(stream)
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
        selected(context) == name
    }.getOrDefault(false)

    /**
     * 实验性进程入口。须在 Application.onCreate 最前面、任何 WebView 静态调用之前执行。
     * Android 9 起支持系统认可的官方渠道，Android 11 起还支持宿主列出的 Gecko 包。
     * 工厂已初始化或上次启动中断时放弃接管。Chromium 开始修改进程资源后若初始化失败，下次冷启动恢复系统。
     */
    @Synchronized
    fun install(app: Application, vararg providers: GeckoProvider): State {
        if (Build.VERSION.SDK_INT < 28 || Application.getProcessName() != app.packageName) return State.SKIPPED
        check(Looper.myLooper() == Looper.getMainLooper())
        if (attempted) return state
        attempted = true
        val name = selected(app) ?: return State.SYSTEM
        state = try {
            check(!pending(app).exists()) { "Previous WebView initialization was interrupted" }
            val target = providers.singleOrNull { it.packageName == name }
            fun resolve() = if (target == null) WebViewChannels.resolve(app, name) else target.available(app)
            val info = checkNotNull(resolve()) { "Untrusted or missing provider" }
            systemVersion = WebView.getCurrentWebViewPackage()?.versionName
            check(pending(app).createNewFile())
            publish(app, info, target == null, ::resolve)
            active = name
            if (target == null) State.CHANNEL else State.GECKO
        } catch (error: Throwable) {
            if (error is VirtualMachineError || error is ThreadDeath) throw error
            // 已经切换数据目录时不能再把系统工厂装进同一进程。保留启动标记供下一次冷启动回退。
            if (dataSuffix != null) throw error
            Log.w(TAG, "Cannot initialize $name, keeping the system WebView", error)
            select(app, null)
            pending(app).delete()
            State.FAILED
        }
        return state
    }

    /** 进程初始化完成后调用。保留启动标记直到 WebView 静态入口确实可用。 */
    @Synchronized
    fun ready(app: Application) {
        if (active != null && WebView.getCurrentWebViewPackage()?.packageName == active) {
            pending(app).delete()
        }
    }

    @RequiresApi(28)
    private fun publish(app: Application, info: PackageInfo, channel: Boolean, resolve: () -> PackageInfo?) {
        val factory = Class.forName("android.webkit.WebViewFactory")
        val instance = factory.getDeclaredField("sProviderInstance").apply { isAccessible = true }
        val loaded = factory.getDeclaredField("sPackageInfo").apply { isAccessible = true }
        check(instance.get(null) == null && loaded.get(null) == null) { "WebView is already initialized" }
        val delegate = Class.forName("android.webkit.WebViewDelegate")
        val constructor = delegate.getDeclaredConstructor().apply { isAccessible = true }
        val context = app.createPackageContext(
            info.packageName,
            Context.CONTEXT_INCLUDE_CODE or Context.CONTEXT_IGNORE_SECURITY,
        )
        val source = checkNotNull(info.applicationInfo).sourceDir
        check(context.applicationInfo.sourceDir == source)
        check(resolve()?.applicationInfo?.sourceDir == source)
        val entry = context.classLoader.loadClass(ENTRY + checkNotNull(factorySuffix(Build.VERSION.SDK_INT)))
        val create = entry.getMethod("create", delegate)
        // Chromium 在工厂创建过程中读取包信息和资源，Gecko 的资源由独立渲染服务管理。
        if (channel) {
            val register = resourceRegistration(app, context.applicationInfo)
            WebView.setDataDirectorySuffix(info.packageName)
            dataSuffix = info.packageName
            register()
            loaded.set(null, info)
        }
        val provider = checkNotNull(create.invoke(null, constructor.newInstance()))
        check(instance.type.isInstance(provider))
        check(instance.get(null) == null) { "WebView initialized during startup" }
        if (!channel) {
            check(loaded.get(null) == null) { "WebView initialized during startup" }
            loaded.set(null, info)
        }
        try {
            instance.set(null, provider)
        } catch (error: Throwable) {
            loaded.set(null, null)
            throw error
        }
    }

    /** Android 9 以下没有独立的 WebView 数据目录，保留系统入口。 */
    fun factorySuffix(sdk: Int): String? = when {
        sdk < 28 -> null
        sdk == 28 -> "P"
        sdk == 29 -> "Q"
        sdk == 30 -> "R"
        sdk <= 32 -> "S"
        else -> "T"
    }

    private fun resourceRegistration(app: Application, info: ApplicationInfo): () -> Unit {
        if (Build.VERSION.SDK_INT >= 35) {
            return { Resources.registerResourcePaths(info.packageName, info) }
        }
        val addPath = AssetManager::class.java.getMethod("addAssetPathAsSharedLibrary", String::class.java)
        val paths = listOf(info.sourceDir) + info.splitSourceDirs.orEmpty() + info.sharedLibraryFiles.orEmpty()
        return {
            paths.forEach { path ->
                check(addPath.invoke(app.assets, path) != 0)
            }
        }
    }
}
