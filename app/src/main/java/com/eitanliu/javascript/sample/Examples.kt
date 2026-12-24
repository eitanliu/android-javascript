package com.eitanliu.javascript.sample

import android.content.Context
import androidx.compose.material3.ColorScheme
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.SessionOptions
import com.eitanliu.javascript.webview.PageEngine
import com.eitanliu.javascript.webview.WebPage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json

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
}

suspend fun piModules(context: Context) = withContext(Dispatchers.IO) {
    val source = context.assets.open("pi-ai/project.json").bufferedReader().use { it.readText() }
    Json.decodeFromString<Map<String, String>>(source)
}

suspend fun runExample(context: Context, example: Example, code: String): String {
    val options = when (example) {
        Example.Sandbox -> SessionOptions(functions = mapOf("echo" to { args -> args.first() }))
        Example.Node -> SessionOptions(
            modules = mapOf(
                "node_modules/math-demo/package.json" to """{"main":"lib/sum.js"}""",
                "node_modules/math-demo/lib/sum.js" to "module.exports = (a, b) => a + b",
            ),
        )
        Example.PiAi -> SessionOptions(modules = piModules(context))
        Example.Dom -> error("DOM requires a page")
    }
    return JavaScriptRuntime.connect(context).use { runtime ->
        runtime.openSession(options).use { session ->
            session.execute(code)
        }
    }
}

private fun Color.css(): String = "#" + toArgb().toUInt().toString(16).padStart(8, '0').takeLast(6)

suspend fun openExamplePage(context: Context, colors: ColorScheme, engine: PageEngine): WebPage {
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
