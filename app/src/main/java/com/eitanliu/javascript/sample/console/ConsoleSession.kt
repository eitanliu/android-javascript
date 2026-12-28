package com.eitanliu.javascript.sample.console

import android.content.Context
import android.jsruntime.platform.ShellTerminal
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.SessionOptions
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.workspace.Workspace
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive

enum class ConsoleKind(val title: Int, val hint: Int) {
    Repl(R.string.repl, R.string.repl_hint),
    Shell(R.string.shell, R.string.shell_hint),
}

/** 每次进入使用独立会话。Shell 和 REPL 只共享输入界面，脚本没有调用系统命令的通道。 */
class ConsoleSession(val kind: ConsoleKind) : AutoCloseable {
    private val input = Channel<String>(Channel.UNLIMITED)
    @Volatile
    private var terminal: ShellTerminal? = null
    private var closed = false

    fun submit(line: String) = input.trySend(line + "\n").isSuccess

    fun interrupt() {
        input.trySend(if (kind == ConsoleKind.Shell) "\u0003" else ".break\n")
    }

    fun end() {
        input.trySend(if (kind == ConsoleKind.Shell) "\u0004" else ".exit\n")
    }

    suspend fun run(context: Context, print: suspend (String) -> Unit): Int = when (kind) {
        ConsoleKind.Repl -> repl(context, print)
        ConsoleKind.Shell -> shell(context, print)
    }

    private suspend fun repl(context: Context, print: suspend (String) -> Unit): Int {
        val source = withContext(Dispatchers.IO) {
            context.assets.open("console/repl.cjs").bufferedReader().use { it.readText() }
        }
        val options = SessionOptions(
            modules = mapOf("repl.cjs" to source),
            fileAccess = Workspace.access(context),
            functions = mapOf(
                "read" to { JsonPrimitive(input.receiveCatching().getOrNull()) },
                "print" to { args ->
                    print(args.single().jsonPrimitive.content)
                    JsonNull
                },
            ),
        )
        JavaScriptRuntime.connect(context).use { runtime ->
            do {
                val reset = runtime.openSession(options).use { session ->
                    session.execute("await require('./repl.cjs')(host)") == "true"
                }
            } while (reset && !closed)
        }
        return 0
    }

    private suspend fun shell(context: Context, print: suspend (String) -> Unit): Int = withContext(Dispatchers.IO) {
        ShellTerminal(Workspace.directory(context)).use { shell ->
            synchronized(this@ConsoleSession) {
                check(!closed)
                terminal = shell
            }
            coroutineScope {
                val writer = launch {
                    for (line in input) shell.write(line)
                }
                try {
                    shell.read(print)
                } finally {
                    writer.cancel()
                }
            }
        }
    }

    @Synchronized
    override fun close() {
        closed = true
        input.close()
        terminal?.close()
        terminal = null
    }
}
