package android.jsruntime.net

import android.content.Context
import android.net.DnsResolver
import android.os.Build
import android.os.CancellationSignal
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.net.InetAddress
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** 宿主可以为已授权的域名提供 DNS 应答，返回完整的 IN 类响应报文。 */
fun interface DnsRecords {
    suspend fun query(name: String, type: Int): ByteArray
}

/** 按规范化来源 IP 和可选的 DNS 服务器地址选择宿主解析器。 */
data class DnsRoute(val localAddress: String, val server: String? = null)

suspend fun SocketAccess.queryRecord(
    name: String,
    type: Int,
    context: Context?,
    server: String? = null,
    localAddress: String? = null,
    timeoutMillis: Long = 2000L,
): JsonPrimitive {
    if (!allowsLookup(name)) throw SecurityException("DNS lookup denied")
    require(type in setOf(1, 2, 5, 6, 12, 15, 16, 28, 33, 35, 52, 255, 257)) { "EBADQUERY" }
    val selected = when {
        localAddress != null -> dnsRoutes[DnsRoute(localAddress, server)] ?: throw SecurityException("DNS route denied")
        server != null -> dnsServers[server] ?: throw SecurityException("DNS server denied")
        dnsServers.isNotEmpty() -> throw SecurityException("DNS server required")
        else -> records
    }
    val result = if (selected is DnsServer) {
        selected.query(name, type, timeoutMillis)
    } else if (selected != null) {
        selected.query(name, type)
    } else if (Build.VERSION.SDK_INT >= 29) {
        suspendCancellableCoroutine { continuation ->
            val cancel = CancellationSignal()
            continuation.invokeOnCancellation { cancel.cancel() }
            val resolver = if (Build.VERSION.SDK_INT >= 37 && context != null) {
                DnsResolver(context, null)
            } else {
                DnsResolver.getInstance()
            }
            resolver.rawQuery(
                null, name, DnsResolver.CLASS_IN, type, DnsResolver.FLAG_EMPTY,
                Dispatchers.IO.asExecutor(), cancel,
                object : DnsResolver.Callback<ByteArray> {
                    override fun onAnswer(answer: ByteArray, rcode: Int) {
                        if (rcode == 0) {
                            continuation.resume(answer)
                        } else {
                            val reason = when (rcode) {
                                2 -> "ESERVFAIL"
                                3 -> "ENOTFOUND"
                                5 -> "EREFUSED"
                                else -> "EBADRESP"
                            }
                            continuation.resumeWithException(IllegalStateException(reason))
                        }
                    }

                    override fun onError(error: DnsResolver.DnsException) {
                        continuation.resumeWithException(IllegalStateException("EBADRESP", error))
                    }
                },
            )
        }
    } else {
        error("ENOTSUP")
    }
    require(result.size in 12..65535) { "EBADRESP" }
    return JsonPrimitive(Base64.encodeToString(result, Base64.NO_WRAP))
}

fun resolveAddresses(host: String, family: Int): List<InetAddress> {
    require(family == 0 || family == 4 || family == 6)
    val addresses = InetAddress.getAllByName(host).filter {
        family == 0 || family == it.family
    }
    check(addresses.isNotEmpty()) { "ENOTFOUND" }
    return addresses
}

fun SocketAccess.lookup(host: String, family: Int): JsonArray {
    if (!allowsLookup(host)) throw SecurityException("DNS lookup denied")
    return JsonArray(resolveAddresses(host, family).map {
        buildJsonObject {
            put("address", it.hostAddress)
            put("family", it.family)
        }
    })
}

fun SocketAccess.reverseLookup(ip: String): JsonPrimitive {
    if (!allowsLookup(ip)) throw SecurityException("DNS lookup denied")
    require(ip.matches(Regex("[0-9a-fA-F:.]+"))) { "EINVAL" }
    val address = InetAddress.getByName(ip)
    val host = address.canonicalHostName
    if (host == address.hostAddress) error("ENOTFOUND")
    return JsonPrimitive(host)
}
