package com.eitanliu.javascript.sample.node

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.console.ConsoleKind
import com.eitanliu.javascript.sample.editor.EditorActions
import com.eitanliu.javascript.sample.editor.EditorState
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.ExampleLayout
import com.eitanliu.javascript.sample.editor.ExampleSpec
import com.eitanliu.javascript.sample.editor.ExecutionOutput
import com.eitanliu.javascript.sample.editor.ScriptField
import com.eitanliu.javascript.sample.theme.SampleTheme
import com.eitanliu.javascript.sample.workspace.Workspace
import java.io.File

val nodeExample = ExampleSpec(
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
) {
    NodeRunner(context).run(Workspace.directory(context), code = code)
}

@Composable
fun NodePage(
    state: EditorState,
    node: NodeWorkspace,
    progress: String? = null,
    onConsole: (ConsoleKind) -> Unit = {},
    onDirectory: () -> Unit = {},
    onEntry: (String?) -> Unit = {},
    onNodeAction: (NodeAction) -> Unit = {},
) {
    val focus = LocalFocusManager.current
    val file = node.entry != null
    ExampleLayout(state) {
        NodeProjectTools(node, !state.running, onConsole, onDirectory, onEntry, onNodeAction)
        key(node.entry) {
            ScriptField(
                state,
                label = if (file) R.string.node_entry_preview else R.string.script,
                readOnly = file,
            )
        }
        EditorActions(
            state,
            resetLabel = if (file) R.string.node_editor_back else R.string.reset,
            compact = true,
        ) {
            OutlinedButton(
                enabled = !state.running && node.directory != null,
                colors = ButtonDefaults.outlinedButtonColors().let { it.copy(disabledContentColor = it.contentColor) },
                border = ButtonDefaults.outlinedButtonBorder(enabled = true),
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 8.dp),
                onClick = {
                    focus.clearFocus()
                    onNodeAction(NodeAction.Compile)
                },
            ) { Text(stringResource(R.string.node_build)) }
        }
        ExecutionOutput(state, progress, reveal = true)
    }
}

@Preview
@Composable
private fun NodeProjectPreview() {
    SampleTheme {
        val project = NodePackage("npm-demo", mapOf("ms" to "2.1.3"), "src/main.ts")
        NodePage(
            state = EditorState(
                version = "159",
                example = Example.Node,
                code = rememberTextFieldState("import ms from 'ms'\n\nconsole.log(ms('2m'))"),
                output = "120000",
            ),
            node = NodeWorkspace(File("/storage/emulated/0/Documents/npm-demo"), project, project.entry),
        )
    }
}
