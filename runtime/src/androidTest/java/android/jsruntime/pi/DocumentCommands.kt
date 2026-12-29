package android.jsruntime.pi

import android.jsruntime.JavaScriptRuntime
import android.jsruntime.NodeProject
import android.jsruntime.process.ChildProcessAccess
import android.jsruntime.process.ChildProcessRequest
import android.jsruntime.process.ScriptCommand
import java.io.File
import java.security.MessageDigest

// 两个内联图像程序使用固定版本的已转译测试入口及项目路径。任何源码变化都要重新核对。
private fun digest(source: String) = MessageDigest.getInstance("SHA-256").digest(source.encodeToByteArray()).toHexString()

// 命令只在这一组测试的独立会话内生效。运行原始脚本，不向子会话提供父目录和命令执行权。
fun documentCommands(
    runtime: JavaScriptRuntime,
    project: NodeProject.Sources,
    suite: String?,
    directory: File,
    system: ChildProcessAccess,
): ChildProcessAccess {
    if (suite !in setOf("env-node", "env-truncate", "images-pi-images", "tools-images")) return system
    val commands = if (suite == "env-node") ExecutionTestShell(directory, system) else system
    return runtime.scriptProcesses(commands) { request ->
        if (request.environment.isNotEmpty() && !(suite == "env-node" && request.environment == shellPath)) {
            return@scriptProcesses null
        }
        val args = request.arguments
        if (suite == "env-node") {
            if (request.file !in setOf("sh", "/bin/bash") || request.stdio != listOf("ignore", "pipe", "pipe") ||
                args.size != 2 || args[0] != "-c"
            ) return@scriptProcesses null
            // 上游只通过 shell 调用这三个固定的 -e 程序。逐字匹配完整命令，不解析任意 shell 语法。
            val source = listOf(
                "const b=Buffer.from('😀');process.stdout.write(b.subarray(0,2));setTimeout(()=>process.stdout.write(b.subarray(2)),50)",
                "process.stdout.write(Buffer.from([102,128,0,111]))",
                "process.stdout.write('x'.repeat(500000))",
            ).firstOrNull { args[1] == "\"/android-javascript\" -e \"$it\"" } ?: return@scriptProcesses null
            return@scriptProcesses ScriptCommand(listOf("-e", source), cwd = request.cwd, environment = request.environment)
        }
        if (request.file != "/android-javascript" || request.detached || request.cwd != "/" ||
            request.stdio != listOf("pipe", "pipe", "pipe")
        ) return@scriptProcesses null
        val allowed = when (suite) {
            "env-truncate" -> args.size == 5 && args.take(4) == listOf(
                "--conditions=node", "--import", "file:///fixtures/delete-buffer.mjs",
                "/fixtures/utf8-byte-length-without-buffer.mjs",
            ) && digest(args.last()) == "74b2be8ec9c6147f30a0209162276c3b9dad0b2ae8c3e9b835e3c4ae4c6f3e8e"
            "images-pi-images" -> args.size == 4 &&
                args.take(3) == listOf("--conditions=node", "--input-type=module", "-e") &&
                digest(args.last()) == "fbeb9d736b86924693c903203c4260dff094f0a663f9434023686db54ccc68f8"
            "tools-images" -> args.size == 5 && args.take(4) == listOf(
                "--experimental-strip-types", "--max-heap-size=128", "--input-type=module", "-e",
            ) && digest(args.last()) == "88671e8840810d84ce634e2d4a647889e869ef248c8e2852c338acf3b150da15"
            else -> false
        }
        if (allowed) ScriptCommand(args, project) else null
    }
}

private val shellPath = mapOf("PATH" to "/system/bin")

// 上游在非 Windows 主机上用两个脚本转发到 /bin/bash。设备在临时目录中登记该路径，
// 校验转发脚本、传输参数和命令内容后由系统 sh 解释，不执行目录里的任意文件。
private class ExecutionTestShell(root: File, private val other: ChildProcessAccess) : ChildProcessAccess {
    private val base = root.canonicalFile
    private val shell = "/system/bin/sh"
    private val launchers = setOf(
        "C:\\Windows\\System32\\bash.exe",
        "D:\\WinNT\\System32\\bash.exe",
        "D:\\WinNT\\Sysnative\\bash.exe",
        "E:\\Windows\\System32\\bash.exe",
    )
    private val hello = "name='World'; echo \"Hello, \${name}!\""
    private val longCommand = "printf 'START\\n'; # " + "a ".repeat(10000) +
        "\ntrue\nprintf '%s\\n' \"\${PI_BASH_COMMAND-unset}\" DONE"
    private val runner = ": \"\${PI_BASH_COMMAND?pi: the command was not passed in PI_BASH_COMMAND}\"; " +
        "eval -- \"unset PI_BASH_COMMAND; \$PI_BASH_COMMAND\""
    private val environmentArgs = listOf("-c", runner)
    private val output = listOf("ignore", "pipe", "pipe")
    private val folder = Regex("/tmp/pi-durable-env-[0-9]+-[a-z0-9]+")

    init {
        base.resolve("bin").mkdir()
        base.resolve("bin/bash").writeText("#!/system/bin/sh\nexec /system/bin/sh \"\$@\"\n")
    }

    override fun allowSystemPid(request: ChildProcessRequest) =
        request.file == "/bin/bash" && request.arguments == environmentArgs

    override fun prepare(request: ChildProcessRequest): ProcessBuilder? {
        val file = request.file
        val args = request.arguments
        val env = if (request.environment["PATH"] == "/system/bin") request.environment - "PATH" else request.environment
        val ticker = "\"/android-javascript\" -e \"setInterval(() => console.log('tick'), 20)\" & sleep 0.2; exit 3"
        if (file == "/bin/bash" && args == listOf("-c", ticker) && request.stdio == output && env.isEmpty()) {
            // 桌面 Node 不在设备上。让真实后台子进程持有输出管道，前台 Shell 按原命令退出。
            val work = base.resolve(request.cwd.removePrefix("/")).canonicalFile
            if (!work.startsWith(base) || !work.isDirectory) return null
            return ProcessBuilder(shell, "-c", "while echo tick; do sleep 0.02; done & sleep 0.2; exit 3")
                .directory(work).apply {
                    environment().clear()
                    environment().putAll(shellPath)
                }
        }
        if (file == "/bin/bash" && args != environmentArgs) return other.prepare(request.copy(file = "sh", environment = env))
        if (file != "/bin/bash" && file !in launchers && file != request.cwd + "/bash.exe") {
            return other.prepare(request.copy(environment = env))
        }
        if (!request.cwd.matches(folder) || request.detached) return null
        val cwd = base.resolve(request.cwd.removePrefix("/")).canonicalFile
        if (!cwd.startsWith(base) || !cwd.isDirectory) return null
        fun process(command: List<String>, variable: String? = null) =
            ProcessBuilder(listOf(shell) + command).directory(cwd).apply {
                environment().clear()
                environment()["PATH"] = "/system/bin"
                if (variable != null) environment()["PI_BASH_COMMAND"] = variable
            }
        if (file == "/bin/bash") {
            val script = "echo \$\$ > '" + request.cwd + "/shell.pid'; exec sleep 60"
            if (request.stdio != output || env != mapOf(
                    "SystemRoot" to "/definitely/missing/windows",
                    "PI_BASH_COMMAND" to script,
                )
            ) return null
            return process(args, "echo \$\$ > 'shell.pid'; exec sleep 60")
        }
        val windows = file in launchers
        val helper = cwd.resolve(if (windows) file else "bash.exe")
        val argument = if (windows) "\$*" else "\$1"
        val wrapper = "#!/bin/sh\nprintf 'args:%s\\n' \"$argument\" >&2\nexec /bin/bash \"\$@\"\n"
        if (helper.canonicalFile != helper || !helper.isFile || helper.readText() != wrapper) return null
        val forward = wrapper.replace("/bin/bash", shell)
        if (windows) {
            if (env["PATH"] != request.cwd + ":/system/bin" || env["SystemRoot"] !in listOf(null, "", "D:\\WinNT")) return null
            if (args == listOf("-s") && request.stdio == listOf("pipe", "pipe", "pipe") &&
                env.keys.all { it == "PATH" || it == "SystemRoot" }
            ) {
                // 在送给解释器前检查整段标准输入。只允许该测试的固定问候语。
                val check = "input=\$(cat); [ \"\$input\" = \"\$1\" ] || exit 126; " +
                    "printf '%s' \"\$input\" | /system/bin/sh -c \"\$2\" test -s"
                return process(listOf("-c", check, "test", hello, forward))
            }
            if (env["PI_BASH_COMMAND"] != hello || env.keys.any { it !in setOf("PATH", "SystemRoot", "PI_BASH_COMMAND") }) return null
        } else if (env != mapOf("PI_BASH_COMMAND" to longCommand)) return null
        if (args != environmentArgs || request.stdio != output) return null
        return process(listOf("-c", forward, file) + args, env["PI_BASH_COMMAND"])
    }
}
