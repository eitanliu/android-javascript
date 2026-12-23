package com.eitanliu.javascript.gecko

import android.app.Application
import android.content.Context
import android.content.pm.PackageInfo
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
        SYSTEM, GECKO, FAILED, SKIPPED,
    }

    @Volatile
    var active: String? = null
        private set
    @Volatile
    var state = State.SYSTEM
        private set

    private fun choice(context: Context) = AtomicFile(File(context.noBackupFilesDir, "gecko-choice"))
    private fun pending(context: Context) = File(context.noBackupFilesDir, "gecko-loading")

    /** 下次冷启动的选择，null 表示跟随系统。 */
    @Synchronized
    fun selected(context: Context): String? = runCatching {
        choice(context).readFully().decodeToString().takeIf { it.isNotBlank() }
    }.getOrNull()

    /** 保存成功后返回 true。传 null 恢复跟随系统，现有页面在进程结束前保持原内核。 */
    @Synchronized
    fun select(context: Context, provider: GeckoProvider?): Boolean = runCatching {
        val file = choice(context)
        if (provider == null) {
            file.delete()
            return !file.baseFile.exists()
        }
        if (provider.available(context) == null) return false
        val stream = file.startWrite()
        try {
            stream.write(provider.packageName.encodeToByteArray())
            file.finishWrite(stream)
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
        selected(context) == provider.packageName
    }.getOrDefault(false)

    /**
     * 实验性进程入口。须在 Application.onCreate 最前面、任何 WebView 静态调用之前执行。
     * 只允许调用方列出的可信包。系统不允许访问工厂、已初始化或上次启动中断时放弃接管。
     */
    @Synchronized
    fun install(app: Application, vararg providers: GeckoProvider): State {
        if (Build.VERSION.SDK_INT < 30 || Application.getProcessName() != app.packageName) return State.SKIPPED
        check(Looper.myLooper() == Looper.getMainLooper())
        if (attempted) return state
        attempted = true
        val name = selected(app) ?: return State.SYSTEM
        state = try {
            check(!pending(app).exists()) { "Previous WebView initialization was interrupted" }
            val target = providers.single { it.packageName == name }
            val info = checkNotNull(target.available(app)) { "Untrusted or missing provider" }
            check(pending(app).createNewFile())
            publish(app, target, info)
            active = name
            State.GECKO
        } catch (error: Throwable) {
            if (error is VirtualMachineError || error is ThreadDeath) throw error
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
        if (state == State.GECKO && WebView.getCurrentWebViewPackage()?.packageName == active) {
            pending(app).delete()
        }
    }

    @RequiresApi(30)
    private fun publish(app: Application, target: GeckoProvider, info: PackageInfo) {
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
        check(target.available(app)?.applicationInfo?.sourceDir == source)
        val suffix = when (Build.VERSION.SDK_INT) {
            30 -> "R"
            31, 32 -> "S"
            else -> "T"
        }
        val entry = context.classLoader.loadClass(ENTRY + suffix)
        val create = entry.getMethod("create", delegate)
        // Gecko 的界面和资源都在提供程序进程，工厂创建时不需要修改宿主的资源表或 Chromium 目录。
        val provider = checkNotNull(create.invoke(null, constructor.newInstance()))
        check(instance.type.isInstance(provider))
        check(instance.get(null) == null && loaded.get(null) == null) { "WebView initialized during startup" }
        loaded.set(null, info)
        try {
            instance.set(null, provider)
        } catch (error: Throwable) {
            loaded.set(null, null)
            throw error
        }
    }
}
