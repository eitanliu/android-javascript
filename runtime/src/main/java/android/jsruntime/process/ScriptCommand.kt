package android.jsruntime.process

import android.jsruntime.JavaScriptSession
import android.jsruntime.SessionOptions
import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.storage.NodeDirectory
import java.io.File

/**
 * 宿主核准的脚本参数不含可执行文件名。只装入传入的模块和环境，cwd 是项目内的逻辑路径。
 * 支持 -e、项目入口和 --import 预加载。--max-heap-size 按 MiB 配置系统引擎，需提供程序支持。
 * 子会话不继承真实目录、网络或再启动命令的授权。标准流的管道与忽略模式沿用原请求。
 * memoryFileSystem 为子会话创建独立内存卷，命令结束后释放。宿主可用 fileAccess 和 fileMount 或 fileMounts 另行授权目录。
 * networkAccess 单独指定子会话可请求的 HTTP 来源，请求随子会话结束释放。
 * projectDirectory 在启动时从实盘装入项目，取代 modules，导入失败以非零状态退出。
 * childProcessAccess 只授权本次脚本再启动命令，默认关闭。取消脚本会回收它启动的命令。
 * ipc 默认禁用。仅当宿主逐条批准含 ipc 的请求并显式设为 true，才开放本次父子会话间的消息通道。
 * 通道只承载编码后的字符串，不能移交系统句柄。断开时保留已入队消息，取消父会话时丢弃积压消息。
 */
data class ScriptCommand(
    val arguments: List<String>,
    val modules: Map<String, String> = emptyMap(),
    val environment: Map<String, String> = emptyMap(),
    val cwd: String = "/",
    val ipc: Boolean = false,
    val memoryFileSystem: Boolean = false,
    val fileAccess: NodeDirectory? = null,
    val fileMount: String? = null,
    val fileMounts: Map<String, NodeDirectory> = emptyMap(),
    val networkAccess: NetworkAccess? = null,
    val projectDirectory: File? = null,
    val childProcessAccess: ChildProcessAccess? = null,
)

/** 由 JavaScriptRuntime.scriptProcesses 绑定到当前运行库，系统命令仍需分别授权。 */
class ScriptProcessAccess(
    private val systemCommands: ChildProcessAccess?,
    val authorize: (ChildProcessRequest) -> ScriptCommand?,
    val open: suspend (SessionOptions) -> JavaScriptSession,
) : ChildProcessAccess {
    override fun prepare(request: ChildProcessRequest) = if (request.ipc) null else systemCommands?.prepare(request)

    override fun allowSystemPid(request: ChildProcessRequest) = !request.ipc && systemCommands?.allowSystemPid(request) == true
}
