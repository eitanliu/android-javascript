package com.eitanliu.javascript.gecko

import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import android.webkit.WebView
import androidx.annotation.RequiresApi
import java.security.MessageDigest

/**
 * 可受信任的 Gecko 提供程序。默认要求与宿主使用同一签名，也可在宿主构建时指定发布证书的 SHA-256。
 * 只使用来自应用自身配置的包名和证书，不接受页面或外部 Intent 提供的值。
 */
data class GeckoProvider(
    val packageName: String = RELEASE,
    val certificateSha256: String? = null,
) {
    companion object {
        const val RELEASE = "com.eitanliu.javascript.gecko"
        const val DEBUG = "$RELEASE.debug"
        const val SERVICE = "com.eitanliu.javascript.provider.GeckoRendererService"
        const val ACTION = "com.eitanliu.javascript.gecko.RENDER"

        /** 当前进程是否正在使用本项目提供程序。不会改变工厂或系统设置。 */
        fun isCurrent(context: Context): Boolean {
            if (Build.VERSION.SDK_INT < 30) return false
            val current = WebView.getCurrentWebViewPackage()?.packageName ?: return false
            return try {
                val info = context.packageManager.getApplicationInfo(current, PackageManager.GET_META_DATA)
                info.metaData?.getInt("com.eitanliu.javascript.gecko.PROTOCOL") == IGeckoRenderer.PROTOCOL
            } catch (_: PackageManager.NameNotFoundException) {
                false
            }
        }

        @JvmStatic
        fun digest(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256")
            .digest(bytes)
            .joinToString("") { "%02x".format(it) }
    }

    /** 每次选择和加载时重新检查安装状态、唯一签名、库元数据与服务。未通过返回 null。 */
    fun available(context: Context): PackageInfo? {
        if (Build.VERSION.SDK_INT < 30) return null
        return try {
            val pm = context.packageManager
            val info = pm.getPackageInfo(
                packageName,
                PackageManager.GET_META_DATA or PackageManager.GET_SIGNING_CERTIFICATES,
            )
            val app = info.applicationInfo ?: return null
            if (!app.enabled || app.metaData?.getString("com.android.webview.WebViewLibrary") != "libxul.so") {
                return null
            }
            if (app.metaData?.getInt("com.eitanliu.javascript.gecko.PROTOCOL") != IGeckoRenderer.PROTOCOL) return null
            val signer = info.signingInfo?.apkContentsSigners?.singleOrNull() ?: return null
            val trusted = if (certificateSha256 == null) {
                pm.checkSignatures(context.packageName, packageName) == PackageManager.SIGNATURE_MATCH
            } else {
                digest(signer.toByteArray()).equals(certificateSha256.replace(":", ""), ignoreCase = true)
            }
            if (!trusted) return null
            val service = pm.getServiceInfo(ComponentName(packageName, SERVICE), 0)
            info.takeIf { service.enabled && service.exported && service.applicationInfo.uid == app.uid }
        } catch (_: PackageManager.NameNotFoundException) {
            null
        } catch (_: SecurityException) {
            null
        }
    }

    /**
     * 在主线程显式创建 Gecko 页面，不接管进程工厂。profile 标识同一应用内的站点数据分区。
     * 调用者负责从父视图移除并 destroy。
     * 找不到可信提供程序时抛出 IllegalStateException，运行中断通过 WebViewClient 报告。
     */
    @RequiresApi(30)
    @JvmOverloads
    fun create(context: Context, profile: String = ""): WebView = GeckoWebView.create(context, this, profile)
}
