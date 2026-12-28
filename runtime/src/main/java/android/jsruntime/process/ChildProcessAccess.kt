package android.jsruntime.process

/**
 * 均为脚本请求的内容。cwd 是脚本路径，环境、参数、输入管道和程序本身均须由宿主核准。
 * cwd 为相对路径时，parentCwd 提供调用脚本的工作目录。两者都不代表已授权的宿主路径。
 * 第四项 ipc 仅支持脚本命令，serialization 为 json 或 advanced，clusterId 是可选的集群逻辑编号。
 */
data class ChildProcessRequest @JvmOverloads constructor(
    val file: String,
    val arguments: List<String>,
    val cwd: String,
    val environment: Map<String, String>,
    val detached: Boolean,
    val stdio: List<String>,
    val serialization: String = "json",
    val clusterId: Int? = null,
    val parentCwd: String = "/",
) {
    val ipc: Boolean get() = stdio.getOrNull(3) == "ipc"
}

/**
 * 默认没有子进程授权。每次启动前在 IO 线程调用，返回 null 拒绝，允许时提供独立的 ProcessBuilder。
 * 子进程使用应用身份，工作目录不能限制其文件和网络访问。宿主须指定可信的可执行文件绝对路径、参数和实际目录，
 * 并按需清空 ProcessBuilder 继承的应用环境。运行库接管三条标准流，调用方不应自行启动或复用该对象。
 * 会话关闭时终止仍存活的直接子进程，不保证终止其后代。Worker 不继承此授权。
 */
fun interface ChildProcessAccess {
    fun prepare(request: ChildProcessRequest): ProcessBuilder?

    /** Android 14 起允许本会话用已批准的直接子进程自报的正 PID 发信号。默认只识别逻辑编号。 */
    fun allowSystemPid(request: ChildProcessRequest): Boolean = false
}
