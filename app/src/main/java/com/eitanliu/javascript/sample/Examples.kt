package com.eitanliu.javascript.sample

import android.content.Context
import android.util.AtomicFile
import androidx.compose.material3.ColorScheme
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import com.eitanliu.javascript.FileAccess
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.NodeProject
import com.eitanliu.javascript.SessionOptions
import com.eitanliu.javascript.webview.PageEngine
import com.eitanliu.javascript.webview.WebPage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import java.io.File
import java.util.UUID

enum class Example(val title: Int, val hint: Int, val code: String) {
    Sandbox(
        R.string.sandbox,
        R.string.sandbox_hint,
        """
        const data = [6, 7]
        const [a, b] =
          await host.echo(data)
        await new Promise(resolve =>
          setTimeout(resolve, 100)
        )
        a * b
        """.trimIndent(),
    ),
    Node(
        R.string.node,
        R.string.node_hint,
        """
        const path = require('node:path')
        const sum = require('math-demo')
        const file =
          path.join('lib', 'sum.js')
        const value = sum(19, 23)
        const result = { file, value }
        result
        """.trimIndent(),
    ),
    Dom(
        R.string.dom,
        R.string.dom_hint,
        """
        const button =
          document.querySelector('button')
        button.click()
        button.textContent
        """.trimIndent(),
    ),
    PiAi(
        R.string.pi_ai,
        R.string.pi_ai_hint,
        """
        import { fauxProvider } from
          '@earendil-works/pi-ai'
        import { lookup } from
          './lookup.mjs'

        const local = fauxProvider()
        await lookup(local,
          'openai', 'gpt-4o-mini')
        """.trimIndent(),
    ),
    PiDurable(
        R.string.pi_durable,
        R.string.pi_durable_hint,
        """
        import { quickStart } from
          './quick-start.mjs'

        const { role, status, text } =
          await quickStart('Pi Durable',
            undefined, '/conversation')

        role + ' · ' + status +
          '\n' + text
        """.trimIndent(),
    ),
    PiRecovery(
        R.string.pi_recovery,
        R.string.pi_recovery_hint,
        """
        import { resume } from
          './recovery.mjs'
        const amount = 1
        const { product, answer, next,
          delivery } =
          await resume('/state',
            await host.ticket(), amount)

        const added = delivery === 'delivered'
          ? amount : Number(answer) - product
        product + ' + ' + added +
          ' = ' + answer + '\n' +
          product + ' × 2 = ' + next
        """.trimIndent(),
    ),
    CodeMode(
        R.string.pi_code_mode,
        R.string.pi_code_mode_hint,
        """
        const product =
          await tools.multiply({
            a: 6,
            b: 7
          })

        store('product', product)
        text(load('product'))
        """.trimIndent(),
    ),
    PiSqlite(
        R.string.pi_sqlite,
        R.string.pi_sqlite_hint,
        """
        import { resume } from
          './recovery.mjs'
        const amount = 5
        const result = await resume(
          '/session.sqlite',
          await host.ticket(), amount,
          { storage: 'sqlite' })

        const { answer, next } = result
        'SQLite · ' + result.status +
          '\n' + answer + ' → ' + next
        """.trimIndent(),
    );

    val tab: Example get() = when (this) {
        PiDurable, PiRecovery, CodeMode, PiSqlite -> PiAi
        else -> this
    }

    companion object {
        val tabs = entries.filter { it.tab == it }
        val piExamples = entries.filter { it.tab == PiAi }
    }
}

suspend fun piModules(context: Context) = NodeProject.load(context.assets, "pi-ai")

private suspend fun exampleDirectory(root: File, example: Example) = withContext(Dispatchers.IO) {
    val directory = root.resolve(example.name)
    check(directory.isDirectory || directory.mkdirs())
    directory
}

/** 挂起凭据与实际日志一起保留。前一次中断时优先恢复原任务，不再提交相同计算。 */
private suspend fun runDurable(context: Context, code: String, example: Example, root: File) = withContext(Dispatchers.IO) {
    val directory = exampleDirectory(root, example)
    val pending = AtomicFile(directory.resolve("pending.json"))
    val options = SessionOptions(
        modules = piModules(context),
        fileAccess = FileAccess(directory, writable = true),
    )
    JavaScriptRuntime.connect(context).use { runtime ->
        val ticket = if (pending.baseFile.isFile) {
            Json.parseToJsonElement(pending.readFully().decodeToString())
        } else runtime.openSession(options).use { session ->
            val id = UUID.randomUUID().toString()
            val input = if (example == Example.PiSqlite) {
                "park('/session.sqlite', { storage: 'sqlite', requestId: '$id' })"
            } else "park('/state', { requestId: '$id' })"
            val output = session.execute("import { park } from './recovery.mjs'; await $input")
            Json.parseToJsonElement(output).jsonObject.getValue("ticket").also { pending.writeText(it.toString()) }
        }
        val resumed = options.copy(functions = mapOf("ticket" to { ticket }))
        runtime.openSession(resumed).use { session -> session.execute(code) }.also { pending.delete() }
    }
}

// 编辑器源码只作为数据交付给本地 Worker 中的内置 QuickJS 沙箱，宿主脚本固定。
private val codeModeScript = """
    import { codeModeDemo } from './codemode.mjs'
    const result = await codeModeDemo(await host.script(), undefined, '/conversation')
    const calls = result.nested.map(([name, status]) => name + ' · ' + status)
    ;[...calls, result.answer].join('\n')
""".trimIndent()

suspend fun runExample(
    context: Context,
    example: Example,
    code: String,
    storage: File = File(context.noBackupFilesDir, "pi/examples"),
): String {
    val options = when (example) {
        Example.Sandbox -> SessionOptions(functions = mapOf("echo" to { args -> args.first() }))
        Example.Node -> SessionOptions(
            modules = NodeProject.load(context.assets, "node-demo"),
            fileAccess = Workspace.access(context),
        )
        Example.PiAi -> SessionOptions(modules = piModules(context), fileAccess = Workspace.access(context))
        Example.PiDurable -> SessionOptions(
            modules = piModules(context),
            fileAccess = FileAccess(exampleDirectory(storage, example), writable = true),
        )
        Example.PiRecovery, Example.PiSqlite -> return runDurable(context, code, example, storage)
        Example.CodeMode -> SessionOptions(
            modules = piModules(context),
            fileAccess = FileAccess(exampleDirectory(storage, example), writable = true),
            functions = mapOf("script" to { JsonPrimitive(code) }),
        )
        Example.Dom -> error("DOM requires a page")
    }
    return JavaScriptRuntime.connect(context).use { runtime ->
        runtime.openSession(options).use { session ->
            session.execute(if (example == Example.CodeMode) codeModeScript else code)
        }
    }
}

const val WEB_SCRIPT = "document.title || location.href"

private fun Color.css(): String = "#" + toArgb().toUInt().toString(16).padStart(8, '0').takeLast(6)

suspend fun openExamplePage(context: Context, colors: ColorScheme, engine: PageEngine, url: String): WebPage {
    if (url.isNotBlank()) return WebPage.openUrl(context, url, engine = engine)
    val label = context.getString(R.string.counter)
    return WebPage.openWith(
        context,
        engine,
        html = """
            <!doctype html>
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>
              body {
                margin: 0;
                background: ${colors.primaryContainer.css()};
                display: grid;
                place-items: center;
                height: 100vh;
              }
              button {
                color: ${colors.onPrimary.css()};
                background: ${colors.primary.css()};
                border: 0;
                border-radius: 24px;
                padding: 12px 24px;
                font-size: 16px;
              }
            </style>
            <button>$label · 41</button>
            <script>
              const counter = document.querySelector('button')
              counter.onclick = () => counter.textContent = '$label · ' + (++window.count)
            </script>
        """.trimIndent(),
        documentStart = "window.count = 41",
    )
}
