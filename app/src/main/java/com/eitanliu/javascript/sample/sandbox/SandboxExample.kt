package com.eitanliu.javascript.sample.sandbox

import androidx.compose.runtime.Composable
import androidx.compose.ui.tooling.preview.Preview
import com.eitanliu.javascript.SessionOptions
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.editor.EditorActions
import com.eitanliu.javascript.sample.editor.EditorState
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.ExampleHint
import com.eitanliu.javascript.sample.editor.ExampleLayout
import com.eitanliu.javascript.sample.editor.ExampleSpec
import com.eitanliu.javascript.sample.editor.ExecutionOutput
import com.eitanliu.javascript.sample.editor.ScriptField
import com.eitanliu.javascript.sample.theme.SampleTheme

val sandboxExample = ExampleSpec(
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
) {
    execute(SessionOptions(functions = mapOf("echo" to { args -> args.first() })))
}

@Composable
fun SandboxPage(state: EditorState) {
    ExampleLayout(state) {
        ExampleHint(state.example)
        ScriptField(state)
        EditorActions(state)
        ExecutionOutput(state)
    }
}

@Preview
@Composable
private fun SandboxPreview() {
    SampleTheme {
        SandboxPage(EditorState("159", Example.Sandbox))
    }
}
