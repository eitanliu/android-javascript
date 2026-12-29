package android.jsruntime

import android.jsruntime.net.SocketAccess
import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.net.websocket.WebSocketAccess
import android.jsruntime.process.ChildProcessAccess
import android.jsruntime.process.ProcessAccess
import android.jsruntime.storage.FileAccess
import android.jsruntime.storage.NodeDirectory
import android.jsruntime.storage.NodeStorage
import java.io.File

/**
 * 选项按会话生效。timeoutMillis 为 0 时不设置执行时限，heapBytes 为 0 时由系统引擎选择堆大小。
 * 显式设置堆大小需要提供程序支持。处理器在后台协程执行，关闭会话时取消。
 * useNodeReleaseMetadata 仅供依赖 Node.js 发行信息的脚本使用。开启时读取随运行库打包的目标版本与发行字段。
 * 默认保留 Android 运行库身份。开关不改变系统平台、引擎、权限或原生扩展支持，不会下载文件。
 * allowWorkerInspector 默认拒绝。宿主在后台逐个检查直接 Worker 的入口，返回 true 允许它在父会话中调试求值，
 * 可执行拥有父会话权限的代码。子线程不会直接继承这些权限。内部模块加载器、孙线程和脚本命令不参与授权。
 * 宿主回调抛错会使本次启动失败，线程退出或会话关闭时断开全部相关检查连接。
 * workerFileAccess 在后台为根会话的直接 Worker 单独选择根目录，默认不继承父目录。返回 null 时保持原有隔离，
 * 返回目录时使用其读写策略和独立的文件句柄，回调抛错会使该 Worker 启动失败。内部加载器与孙线程不参与授权。
 * 终止 Worker 或关闭会话时回收其句柄。已经写入目录的数据会保留，不会向脚本暴露父会话的文件描述符。
 * noProcessWarnings 对应 Node 的 --no-warnings，只关闭警告的默认输出，仍交付 warning 事件。
 * experimentalStreamIter 默认关闭。开启后提供 stream/iter、zlib/iter 和文件句柄的批量流接口，文件权限与当前会话相同。
 * experimentalVmModules 默认关闭。开启后可用显式链接器在当前会话求值内存模块，不授予文件或网络访问。
 * 不能跨独立上下文传递模块。跨上下文和单模块中断请求会被拒绝，取消整个会话仍按普通脚本处理。
 * experimentalTestModuleMocks 默认关闭。开启后测试可以为当前会话中的模块注册替身，测试结束时恢复加载状态。
 * 替身只接管后续加载，已有引用不变。关闭会话会释放替身及模块缓存，不增加宿主访问权限。
 * experimentalEventSource 默认关闭。事件流及重连使用本会话的 networkAccess，未授权时触发错误后关闭。
 * 关闭连接或会话会取消在途读取和重连。Worker 不继承网络授权。
 * experimentalWebStorage 默认关闭。sessionStorage 仅存于当前会话，关闭后丢弃，Worker 有独立存储。
 * localStorageFile 仅在 experimentalWebStorage 开启时可指定。未指定时读取 localStorage 抛出 ERR_INVALID_ARG_VALUE。
 * 指定后授权该专用文件与其 SQLite 伴随文件，不授予目录访问。文件未加密，不传递给 Worker 或子脚本。
 * 每次求值前读取已提交状态，正常交付结果前提交变更。读写错误使本次求值失败，取消或强制关闭不保证最后一次写入完成。
 * pseudoTerminal 仅在显式开启时为当前会话创建一对伪终端。node:tty 使用逻辑编号 65536（主端）和 65537（从端）。
 * 不接入宿主标准流，不启动命令，Worker 不继承授权。创建失败时打开会话失败，关闭会话取消读写并释放两端。
 * inspectorLoopbackPort 默认不授权。非空时只允许当前脚本的 Inspector 在 127.0.0.1 上监听该端口，0 由系统分配。
 * 能连接该端点的本机客户端可以在脚本中求值并使用会话权限。只应在受信任的调试环境中启用。
 * 开启监听不授予普通网络权限。端口随 Inspector 或会话关闭释放，监听失败由脚本调用接收。
 * coverageDirectory 为当前会话的卷内目录，默认不采集。启用时要求内存卷或可写的授权目录。
 * 仅为经加载器执行的项目脚本记录源码覆盖计数，不能读取原生引擎内部计数。Worker 不继承。
 * 目录写入在交付结果前完成，错误由本轮求值报告。取消或强制关闭不能保证生成最后一份文件。
 * useProcessFileOwner 仅在内存卷和 processAccess.identity 同时开启时可用。
 * 启用后以应用的有效用户和组创建和访问内存文件。文件仍只属于当前会话，关闭后释放，不授予磁盘访问权。
 * fileMount 在内存卷的指定绝对路径挂载 fileAccess 目录。挂载目录必须为空，宿主权限仍由 fileAccess 决定。
 * 路径异步读写直接访问磁盘，Worker 不继承挂载。打开失败、取消或关闭会话时释放句柄，已完成的写入保留。
 * fileMounts 可分别授权多个不重叠的宿主目录。每个目录保留自己的权限，文件编号在本会话内统一分配。
 * fileAccess 和 fileMounts 接受 NodeStorage 授权的目录。使用内存目录或挂载点时自动启用同步卷，
 * 在求值交付前向该存储实例提交变更。真实工作目录可单独挂载，脚本子进程需要重新授权。
 * synchronousDatabases 只为已授权挂载内逐个指定的虚拟绝对路径启用 SQLite WASM。其余连接使用宿主原生 SQLite。
 * 指定文件首次打开必须在可等待的入口执行。磁盘挂载提交时写回映像，内存挂载只更新卷内视图，关闭会话后释放。
 * preserveMemoryFileCalls 使混合卷项目的同步文件函数保留同步返回值。仅对内存卷生效，默认仍自动转换。
 * 开启后用异步文件接口访问宿主目录、预读延迟资源，直接同步访问磁盘会报告不支持。
 * memoryFileLocks 为本会话内存卷提供 host.tryLockExclusive(fd)。重复锁定同一打开实例成功，
 * 其他打开实例竞争时报 EAGAIN，描述符关闭或会话释放后解锁。宿主磁盘和其他会话不在锁定范围内。
 */
data class SessionOptions(
    val modules: Map<String, String> = emptyMap(),
    val functions: Map<String, HostFunction> = emptyMap(),
    val fileAccess: NodeDirectory? = null,
    val networkAccess: NetworkAccess? = null,
    val onConsole: (String) -> Unit = {},
    val timeoutMillis: Long = 0,
    val heapBytes: Long = 0,
    val socketAccess: SocketAccess? = null,
    val memoryFileSystem: Boolean = false,
    val webSocketAccess: WebSocketAccess? = null,
    val processAccess: ProcessAccess = ProcessAccess(),
    val useNodeReleaseMetadata: Boolean = false,
    val childProcessAccess: ChildProcessAccess? = null,
    val allowWorkerInspector: ((WorkerInspectorRequest) -> Boolean)? = null,
    val noProcessWarnings: Boolean = false,
    val pseudoTerminal: Boolean = false,
    val inspectorLoopbackPort: Int? = null,
    val coverageDirectory: String? = null,
    val useProcessFileOwner: Boolean = false,
    val fileMount: String? = null,
    val fileMounts: Map<String, NodeDirectory> = emptyMap(),
    val synchronousDatabases: Set<String> = emptySet(),
    val experimentalStreamIter: Boolean = false,
    val experimentalVmModules: Boolean = false,
    val experimentalTestModuleMocks: Boolean = false,
    val experimentalEventSource: Boolean = false,
    val experimentalWebStorage: Boolean = false,
    val localStorageFile: File? = null,
    val workerFileAccess: ((WorkerFileRequest) -> NodeDirectory?)? = null,
    val preserveMemoryFileCalls: Boolean = false,
    val memoryFileLocks: Boolean = false,
) {
    val usesMemoryFiles get() = memoryFileSystem || fileAccess is NodeStorage.MemoryDirectory ||
        fileMount != null || fileMounts.isNotEmpty()

    init {
        if (memoryFileLocks) {
            require(usesMemoryFiles) { "Memory file locks require an in-memory volume" }
            require("tryLockExclusive" !in functions) { "Duplicate host function: tryLockExclusive" }
        }
        require(timeoutMillis >= 0 && heapBytes >= 0)
        require(localStorageFile == null || experimentalWebStorage) { "localStorageFile requires experimentalWebStorage" }
        require(inspectorLoopbackPort == null || inspectorLoopbackPort in 0..65535)
        if (coverageDirectory != null) {
            require(coverageDirectory.isNotEmpty()) { "Expected a coverage directory" }
            require(usesMemoryFiles || fileAccess?.writable == true) { "Coverage requires a writable volume" }
        }
        if (fileMount == null) {
            require(!usesMemoryFiles || fileAccess !is FileAccess) { "Mount the host directory at a separate path" }
        } else {
            require(fileAccess != null) { "A mount requires a directory" }
        }
        val points = fileMounts.keys.toList() + listOfNotNull(fileMount)
        for (database in synchronousDatabases) {
            require(points.any { database.startsWith("$it/") } &&
                database.drop(1).split('/').none { it.isEmpty() || it == "." || it == ".." }
            ) { "Expected a database in a mounted directory" }
        }
        for ((index, point) in points.withIndex()) {
            require(point.startsWith('/') && '\u0000' !in point &&
                point.drop(1).split('/').none { it.isEmpty() || it == "." || it == ".." }
            ) { "Invalid mount path" }
            require(points.take(index).none { it == point || it.startsWith("$point/") || point.startsWith("$it/") }) {
                "Overlapping mounts"
            }
        }
        require(!useProcessFileOwner || usesMemoryFiles && processAccess.identity) {
            "Process file ownership requires an in-memory volume and identity access"
        }
    }
}
