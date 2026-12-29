package android.jsruntime.session

import android.jsruntime.NodeProject
import android.jsruntime.SessionOptions
import android.jsruntime.bridge.HostBridge
import android.jsruntime.net.tls.boringSslCompatibilityVersion
import android.jsruntime.net.tls.systemRoots
import android.jsruntime.net.tls.trustedRoots
import android.jsruntime.platform.RuntimePlatform
import android.jsruntime.storage.FileAccess
import android.os.Build
import android.os.Process
import android.system.OsConstants
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import javax.net.ssl.SSLContext

/** 每个 isolate 独立生成启动参数。不会在其他会话间共享挂载、文件句柄或授权。 */
fun sessionEnvironment(
    options: SessionOptions,
    id: Int,
    worker: JsonObject?,
    testFileIsolation: Boolean,
    command: Boolean,
    bridge: HostBridge,
    boundSockets: JsonArray,
    wasmCodecs: Boolean,
) = buildJsonObject {
    val arch = when (Build.SUPPORTED_ABIS.firstOrNull()) {
        "arm64-v8a" -> "arm64"
        "armeabi-v7a" -> "arm"
        "x86_64" -> "x64"
        "x86" -> "ia32"
        else -> "unknown"
    }
    put("arch", arch)
    put("sessionId", id)
    put("workerThreads", true)
    put("testFileIsolation", testFileIsolation)
    worker?.let { put("worker", it) }
    put("identity", options.processAccess.identitySnapshot())
    put("resources", options.processAccess.resources)
    put("changeIdentity", options.processAccess.changeIdentity)
    put("changePriority", options.processAccess.changePriority)
    put("childProcesses", options.childProcessAccess != null)
    if (options.pseudoTerminal) put("pseudoTerminal", bridge.openTerminal())
    options.inspectorLoopbackPort?.let { port ->
        put("inspectorLoopback", buildJsonObject { put("port", port) })
    }
    put("scriptCommand", command)
    put("nativeChildSignals", Build.VERSION.SDK_INT >= 34)
    put("useNodeReleaseMetadata", options.useNodeReleaseMetadata)
    put("noProcessWarnings", options.noProcessWarnings)
    if (options.experimentalStreamIter) put("experimentalStreamIter", true)
    if (options.experimentalVmModules) put("experimentalVmModules", true)
    if (options.experimentalTestModuleMocks) put("experimentalTestModuleMocks", true)
    if (options.experimentalEventSource) put("experimentalEventSource", true)
    if (options.experimentalWebStorage) put("experimentalWebStorage", true)
    if (options.localStorageFile != null) put("localStorageFile", true)
    options.coverageDirectory?.let { put("coverageDirectory", it) }
    put("release", Build.VERSION.RELEASE)
    put("parallelism", Runtime.getRuntime().availableProcessors())
    put("heapBytes", options.heapBytes)
    put("priority", Process.getThreadPriority(Process.myPid()))
    put("constants", platformConstants)
    put("dnsServers", JsonArray(options.socketAccess?.dnsServers?.keys.orEmpty().map { JsonPrimitive(it) }))
    put("boundSockets", boundSockets)
    putProjectFiles(options, bridge)
    put("udp4", options.socketAccess?.datagramAddress(ipv4 = true))
    put("udp6", options.socketAccess?.datagramAddress(ipv4 = false))
    putTlsSettings(options)
    putFileAccess(options, bridge)
    put("wasmCodecs", wasmCodecs)
}

private fun JsonObjectBuilder.putTlsSettings(options: SessionOptions) {
    val ssl = options.socketAccess?.tlsContext ?: SSLContext.getDefault()
    boringSslCompatibilityVersion(ssl.provider, Build.VERSION.SDK_INT)?.let { put("tlsBoringSslVersion", it) }
    put("tlsAlpn", Build.VERSION.SDK_INT >= 29)
    put("tlsCiphers", JsonArray(ssl.supportedSSLParameters.cipherSuites.map { JsonPrimitive(it) }))
    put("tlsDefaultCiphers", JsonArray(ssl.defaultSSLParameters.cipherSuites.map { JsonPrimitive(it) }))
    put("tlsProtocols", JsonArray(ssl.defaultSSLParameters.protocols.map { JsonPrimitive(it) }))
    put("tlsSystemRoots", systemRoots)
    val manager = if (options.socketAccess != null) {
        options.socketAccess.tlsTrustManager
    } else options.networkAccess?.tlsTrustManager
    if (manager != null) put("tlsTrustedRoots", trustedRoots(manager))
    put("tlsCustomContext", ssl !== SSLContext.getDefault())
}

private fun JsonObjectBuilder.putProjectFiles(options: SessionOptions, bridge: HostBridge) {
    val project = options.modules as? NodeProject.Sources
    put("moduleLinks", JsonObject(project?.links.orEmpty().mapValues { JsonPrimitive(it.value) }))
    put("nativeAddons", JsonArray(project?.nativeAddons.orEmpty().map { JsonPrimitive(it) }))
    put("wasmFiles", JsonArray(bridge.resourcePaths.map { JsonPrimitive(it) }))
}

private fun JsonObjectBuilder.putFileAccess(options: SessionOptions, bridge: HostBridge) {
    put("memoryFileSystem", options.usesMemoryFiles)
    if (options.preserveMemoryFileCalls) put("preserveMemoryFileCalls", true)
    if (options.memoryFileLocks) put("memoryFileLocks", true)
    if (options.fileAccess is FileAccess) options.fileMount?.let { put("fileMount", it) }
    put("fileMounts", JsonArray(bridge.diskMounts.map { JsonPrimitive(it) }))
    put("memoryMounts", JsonArray(bridge.memoryMounts.map { JsonPrimitive(it) }))
    put("synchronousDatabases", JsonArray(options.synchronousDatabases.map { JsonPrimitive(it) }))
    put("useProcessFileOwner", options.useProcessFileOwner)
    put("testFileAccess", options.fileAccess is FileAccess)
    (options.fileAccess as? FileAccess)?.exposedRoot?.let { put("fileRoot", it) }
}

// 仅导出 Android 公共 API 的数字常量，不把反射对象或宿主进程暴露给脚本。
private val platformConstants by lazy {
    val names = Regex("^(E[A-Z0-9]+|SIG[A-Z0-9]+|O_[A-Z0-9_]+|S_I[A-Z0-9_]+|RTLD_[A-Z]+)$")
    buildJsonObject {
        put("O_DIRECTORY", RuntimePlatform.directoryFlag)
        // Android NDK dlfcn.h 在 32 位 ABI 上保留旧标志值。这里只公开数值，不提供加载入口。
        put("RTLD_LOCAL", 0)
        put("RTLD_LAZY", 1)
        put("RTLD_NOW", if (Process.is64Bit()) 2 else 0)
        put("RTLD_GLOBAL", if (Process.is64Bit()) 0x100 else 2)
        // bionic 的 signal.h 定义了这些别名，OsConstants 只公开主名称。
        put("SIGIOT", OsConstants.SIGABRT)
        put("SIGPOLL", OsConstants.SIGIO)
        put("SIGUNUSED", OsConstants.SIGSYS)
        for (field in OsConstants::class.java.fields) {
            if (field.type == Int::class.javaPrimitiveType && field.name.matches(names)) {
                put(field.name, field.getInt(null))
            }
        }
    }
}
