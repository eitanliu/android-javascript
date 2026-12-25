package com.eitanliu.javascript.gecko

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.content.res.Resources
import android.content.res.XmlResourceParser
import android.os.Build
import android.util.Base64
import org.xmlpull.v1.XmlPullParser

/** 设备配置中已经安装、启用且签名匹配的 WebView 渠道快照。选择和启动时会重新检查。 */
data class WebViewChannel(val packageName: String, val description: String, val version: String)

/** 渠道信息只来自系统。没有配置证书的候选项仅接受系统预装包及其更新。 */
object WebViewChannels {
    class Provider(val packageName: String, val description: String, val certificates: List<ByteArray>) {
        fun accepts(signer: ByteArray, system: Boolean): Boolean = when {
            certificates.isEmpty() -> system
            else -> signer.isNotEmpty() && certificates.any { it.contentEquals(signer) }
        }

        fun installed(context: Context): PackageInfo? {
            if (Build.VERSION.SDK_INT < 28) return null
            val info = try {
                context.packageManager.getPackageInfo(
                    packageName,
                    PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_META_DATA,
                )
            } catch (_: PackageManager.NameNotFoundException) {
                return null
            } catch (_: SecurityException) {
                return null
            }
            val app = info.applicationInfo ?: return null
            if (!app.enabled || app.flags and ApplicationInfo.FLAG_SUSPENDED != 0) return null
            if (app.metaData?.getString("com.android.webview.WebViewLibrary").isNullOrBlank()) return null
            if (app.metaData?.containsKey("com.eitanliu.javascript.gecko.PROTOCOL") == true) return null
            val signer = info.signingInfo?.apkContentsSigners?.singleOrNull() ?: return null
            val system = app.flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0
            return info.takeIf { accepts(signer.toByteArray(), system) }
        }
    }

    /** 在工作线程读取当前用户可见的渠道。Android 9 以下或系统配置不可读时返回空列表。 */
    fun installed(context: Context): List<WebViewChannel> {
        if (Build.VERSION.SDK_INT < 28) return emptyList()
        return configured().mapNotNull { provider ->
            val info = provider.installed(context) ?: return@mapNotNull null
            WebViewChannel(provider.packageName, provider.description, info.versionName ?: info.longVersionCode.toString())
        }
    }

    /** 每次按设备配置重新验证，不能通过传入自定义渠道快照加载任意包。 */
    fun resolve(context: Context, packageName: String): PackageInfo? =
        configured().singleOrNull { it.packageName == packageName }?.installed(context)

    /** 系统配置包含未安装或当前用户不可见的包，不能直接作为选择列表。 */
    fun configured(): List<Provider> =
        read { service("android.webkit.WebViewUpdateService", false) }
            ?: read { service("android.webkit.WebViewUpdateManager", true) }
            ?: read { resources() }
            ?: emptyList()

    private fun read(source: () -> List<Provider>): List<Provider>? = try {
        source().takeIf { list ->
            list.isNotEmpty() && list.distinctBy { it.packageName }.size == list.size &&
                list.all { it.packageName.isNotBlank() && it.certificates.all(ByteArray::isNotEmpty) }
        }
    } catch (_: Exception) {
        null
    } catch (_: LinkageError) {
        null
    }

    private fun service(name: String, manager: Boolean): List<Provider> {
        val api = Class.forName(name)
        val service = if (manager) api.getMethod("getInstance").invoke(null) else null
        val candidates = api.getMethod("getAllWebViewPackages").invoke(service) as Array<*>
        return candidates.map { candidate ->
            val info = checkNotNull(candidate)
            fun field(key: String) = info.javaClass.getField(key).get(info)
            val packageName = field("packageName") as String
            val description = (field("description") as? String).orEmpty().ifBlank { packageName }
            val certificates = (field("signatures") as Array<*>).map { (it as Signature).toByteArray() }
            Provider(packageName, description, certificates)
        }
    }

    /** 读取设备的提供程序 XML。配置缺失时返回空列表，内容不完整时交给上层放弃本次读取。 */
    fun resources(): List<Provider> {
        val system = Resources.getSystem()
        val id = system.getIdentifier("config_webview_packages", "xml", "android")
        if (id == 0) return emptyList()
        return system.getXml(id).use { xml ->
            var event = xml.next()
            while (event != XmlPullParser.START_TAG && event != XmlPullParser.END_DOCUMENT) {
                event = xml.next()
            }
            require(event == XmlPullParser.START_TAG && xml.name == "webviewproviders")
            buildList {
                while (xml.nextTag() == XmlPullParser.START_TAG) {
                    require(xml.name == "webviewprovider")
                    add(readProvider(xml, system))
                }
            }
        }
    }

    private fun readProvider(xml: XmlResourceParser, system: Resources): Provider {
        val name = requireNotNull(xml.getAttributeValue(null, "packageName"))
        val label = xml.getAttributeResourceValue(null, "description", 0)
        val description = if (label != 0) system.getString(label)
        else xml.getAttributeValue(null, "description").orEmpty().ifBlank { name }
        val certificates = buildList {
            while (xml.nextTag() == XmlPullParser.START_TAG) {
                require(xml.name == "signature")
                add(Base64.decode(xml.nextText(), Base64.DEFAULT))
            }
        }
        return Provider(name, description, certificates)
    }
}
