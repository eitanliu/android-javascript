package com.eitanliu.javascript.sample.pi.durable

import androidx.compose.runtime.Composable
import androidx.compose.ui.tooling.preview.Preview
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.editor.EditorState
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.ExampleSpec
import com.eitanliu.javascript.sample.pi.PiAiPage
import com.eitanliu.javascript.sample.theme.SampleTheme

val piSqliteExample = ExampleSpec(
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
) {
    resumeDurable { id -> "park('/session.sqlite', { storage: 'sqlite', requestId: '$id' })" }
}

@Preview
@Composable
private fun PiSqlitePreview() {
    SampleTheme {
        PiAiPage(EditorState("159", Example.PiSqlite, output = "SQLite · done\n47 → 84"))
    }
}
