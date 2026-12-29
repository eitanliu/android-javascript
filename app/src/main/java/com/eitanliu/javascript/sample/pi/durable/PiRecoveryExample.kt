package com.eitanliu.javascript.sample.pi.durable

import androidx.compose.runtime.Composable
import androidx.compose.ui.tooling.preview.Preview
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.editor.EditorState
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.ExampleSpec
import com.eitanliu.javascript.sample.pi.PiAiPage
import com.eitanliu.javascript.sample.theme.SampleTheme

val piRecoveryExample = ExampleSpec(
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
) {
    resumeDurable { id -> "park('/state', { requestId: '$id' })" }
}

@Preview
@Composable
private fun PiRecoveryPreview() {
    SampleTheme {
        PiAiPage(EditorState("159", Example.PiRecovery, output = "42 + 1 = 43\n42 × 2 = 84"))
    }
}
