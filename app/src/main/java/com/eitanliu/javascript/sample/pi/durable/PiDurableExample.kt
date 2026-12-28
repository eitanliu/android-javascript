package com.eitanliu.javascript.sample.pi.durable

import androidx.compose.runtime.Composable
import androidx.compose.ui.tooling.preview.Preview
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.editor.EditorState
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.ExampleSpec
import com.eitanliu.javascript.sample.pi.PiAiPage
import com.eitanliu.javascript.sample.theme.SampleTheme

val piDurableExample = ExampleSpec(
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
) {
    execute(durableOptions())
}

@Preview
@Composable
private fun PiDurablePreview() {
    SampleTheme {
        PiAiPage(EditorState("159", Example.PiDurable, output = "assistant · done\nEcho · Pi Durable"))
    }
}
