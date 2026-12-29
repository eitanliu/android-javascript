package android.jsruntime.bridge

import android.jsruntime.session.SessionContexts
import android.jsruntime.storage.WebStorageFile
import android.system.ErrnoException
import android.system.OsConstants
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonPrimitive
import java.io.EOFException
import java.io.IOException
import java.net.BindException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

/** 只把当前请求已有的错误信息转换成脚本可见的错误码。 */
fun hostErrorCode(method: String, args: JsonArray, error: Exception): String? = when {
    method == "memory" && error.message == "EBUSY" -> "EBUSY"
    error is SessionContexts.Failure -> error.code
    error is WebStorageFile.Failure -> "ERR_INVALID_STATE"
    error is SecurityException -> "EACCES"
    error is BindException -> "EADDRINUSE"
    method == "socket" && error.message == "ENOTFOUND" -> "ENOTFOUND"
    method == "socket" && error.message == "ERR_IP_BLOCKED" -> "ERR_IP_BLOCKED"
    method == "socket" && args.first().jsonPrimitive.content in listOf("lookup", "connect", "connectBound") ->
        error.message?.takeIf { it.startsWith("ERR_TLS_") } ?: socketError(error)
    method == "child" && error.message == "EPIPE" -> "EPIPE"
    else -> error.message?.takeIf { it.startsWith("ERR_TLS_") }
        ?: if (method == "fetchStream" || method == "fetchRead") networkError(error) else null
}

fun socketError(error: Exception): String? {
    if (error is SSLException || error is UnknownHostException) return networkError(error)
    val cause = error as? ErrnoException ?: error.cause as? ErrnoException
    return cause?.let { OsConstants.errnoName(it.errno) } ?: networkError(error)
}

private fun networkError(error: Exception) = when (error) {
    is UnknownHostException -> "ENOTFOUND"
    is NoRouteToHostException -> "EHOSTUNREACH"
    is SocketTimeoutException -> "ETIMEDOUT"
    is ConnectException -> "ECONNREFUSED"
    is SSLPeerUnverifiedException -> "ERR_TLS_CERT_ALTNAME_INVALID"
    is SSLHandshakeException -> if (error.cause is EOFException) "ECONNRESET" else "ERR_TLS_HANDSHAKE"
    is SSLException -> "ERR_SSL_PROTOCOL_ERROR"
    is SocketException -> "ECONNRESET"
    is EOFException -> "UND_ERR_SOCKET"
    is IOException -> if (error.cause is EOFException) "UND_ERR_SOCKET" else "ERR_NETWORK_IO"
    else -> null
}
