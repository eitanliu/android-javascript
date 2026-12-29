package android.jsruntime.process

import android.jsruntime.net.http.NetworkAccess
import android.jsruntime.storage.FileAccess
import java.io.File
import java.io.IOException

/**
 * 供可信应用显式授权本机命令和工作目录内的 Node 脚本。命令以应用身份执行，工作目录不是权限边界。
 * mount 指向目录在调用方看到的位置，未指定工作目录的命令从该目录启动。系统程序使用实际路径，
 * node、nodejs 和 process.execPath 经 scriptProcesses 的授权回调在独立系统会话运行。
 * 系统程序不存在时报告 ENOENT。脚本只获得本目录和另行指定的网络授权，不继承宿主进程环境。
 */
class NodeCommands(
    directory: File,
    private val mount: String = "/",
    private val networkAccess: NetworkAccess? = null,
) : ChildProcessAccess {
    private val root = directory.canonicalFile
    private val path = System.getenv("PATH") ?: "/system/bin"

    init {
        require(root.isDirectory)
        require(mount.startsWith('/') && File(mount).normalize().path == mount)
    }

    private fun local(name: String): File {
        val selected = File(name)
        val file = when {
            name == "/" || name == mount -> root
            selected.startsWith(root) -> selected
            selected.startsWith(File(mount)) -> root.resolve(selected.relativeTo(File(mount)))
            !selected.isAbsolute -> root.resolve(selected)
            else -> throw SecurityException("Working directory not granted")
        }
        return granted(file)
    }

    private fun granted(file: File): File {
        val resolved = file.canonicalFile
        if (!resolved.startsWith(root)) throw SecurityException("Working directory not granted")
        return resolved
    }

    private fun cwd(request: ChildProcessRequest): File {
        val name = request.cwd
        if (name.isEmpty()) throw IOException("ENOENT")
        val directory = if (File(name).isAbsolute) {
            local(name)
        } else {
            // 先确认父目录在授权范围内，再由文件系统解析相对目标和软链接。
            val parent = local(request.parentCwd)
            granted(parent.resolve(name))
        }
        if (!directory.exists()) throw IOException("ENOENT")
        if (!directory.isDirectory) throw IOException("ENOTDIR")
        return directory
    }

    private fun isNode(file: String) = file == "node" || file == "nodejs" || file == "/android-javascript"

    override fun prepare(request: ChildProcessRequest): ProcessBuilder? {
        if (request.ipc || isNode(request.file)) return null
        val directory = cwd(request)
        val env = request.environment.toMutableMap()
        env.putIfAbsent("PATH", path)
        if (env["HOME"] == null || env["HOME"] == mount) env["HOME"] = root.path
        env["PWD"] = directory.path
        val file = request.file
        val executable = when {
            file == "/bin/sh" -> File("/system/bin/sh")
            file.startsWith('/') -> if (mount != "/" && File(file).startsWith(File(mount))) local(file) else File(file)
            '/' in file -> directory.resolve(file)
            else -> env.getValue("PATH").split(':').asSequence()
                .map { directory.resolve(it).resolve(file) }
                .firstOrNull { it.isFile && it.canExecute() } ?: throw IOException("ENOENT")
        }
        return ProcessBuilder(listOf(executable.path) + request.arguments).directory(directory).apply {
            environment().clear()
            environment().putAll(env)
        }
    }

    /** 交给 runtime.scriptProcesses 的脚本授权器。相对入口及参数由 Node 加载器按工作目录解析。 */
    fun script(request: ChildProcessRequest): ScriptCommand? {
        if (request.ipc || !isNode(request.file)) return null
        val directory = cwd(request)
        val args = request.arguments.toMutableList()
        var index = 0
        while (index < args.size) {
            val flag = args[index]
            if (flag == "--") {
                index++
                break
            }
            if (flag == "-e" || flag == "--eval" || !flag.startsWith('-')) break
            index += if (flag == "--import") 2 else 1
        }
        if (args.getOrNull(index)?.startsWith('/') == true) {
            args[index] = "/" + local(args[index]).relativeTo(root).invariantSeparatorsPath
        }
        val location = "/" + directory.relativeTo(root).invariantSeparatorsPath
        val env = request.environment.toMutableMap()
        if (env["HOME"] == null || env["HOME"] == mount) env["HOME"] = "/"
        env["PWD"] = location
        return ScriptCommand(
            arguments = args,
            cwd = location,
            environment = env,
            fileAccess = FileAccess(root, writable = true),
            projectDirectory = root,
            networkAccess = networkAccess,
        )
    }
}
