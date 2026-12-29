package com.eitanliu.javascript.sample.pi.durable

import androidx.compose.runtime.Composable
import androidx.compose.ui.tooling.preview.Preview
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.editor.EditorState
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.ExampleSpec
import com.eitanliu.javascript.sample.pi.PiAiPage
import com.eitanliu.javascript.sample.theme.SampleTheme
import kotlinx.serialization.json.JsonPrimitive

val codeModeExample = ExampleSpec(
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
) {
    val options = durableOptions().copy(functions = mapOf("script" to { JsonPrimitive(code) }))
    execute(options, codeModeScript)
}

// 编辑器源码只作为数据交付给本地 Worker 中的内置 QuickJS 沙箱，宿主脚本固定。
private val codeModeScript = """
    import { codeModeDemo } from './codemode.mjs'
    const result = await codeModeDemo(await host.script(), undefined, '/conversation')
    const calls = result.nested.map(([name, status]) => name + ' · ' + status)
    ;[...calls, result.answer].join('\n')
""".trimIndent()

@Preview
@Composable
private fun CodeModePreview() {
    SampleTheme {
        PiAiPage(EditorState("159", Example.CodeMode, output = "multiply · ok\n42"))
    }
}
