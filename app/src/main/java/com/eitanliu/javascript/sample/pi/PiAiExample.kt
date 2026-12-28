package com.eitanliu.javascript.sample.pi

import android.content.Context
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.eitanliu.javascript.SessionOptions
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.ActionIconButton
import com.eitanliu.javascript.sample.editor.EditorActions
import com.eitanliu.javascript.sample.editor.EditorState
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.ExampleHint
import com.eitanliu.javascript.sample.editor.ExampleLayout
import com.eitanliu.javascript.sample.editor.ExampleSpec
import com.eitanliu.javascript.sample.editor.ExecutionOutput
import com.eitanliu.javascript.sample.editor.ScriptField
import com.eitanliu.javascript.sample.pi.update.PiVersions
import com.eitanliu.javascript.sample.theme.SampleTheme
import com.eitanliu.javascript.sample.workspace.Workspace

val piAiExample = ExampleSpec(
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
) {
    execute(SessionOptions(modules = piModules(context), fileAccess = Workspace.access(context)))
}

suspend fun piModules(context: Context) = PiVersions(context).current().modules(context, "pi-ai")

@Composable
fun PiAiPage(
    state: EditorState,
    piReady: Boolean = true,
    piStorage: PiStorage = PiStorage.Disk,
    onStorage: (PiStorage) -> Unit = {},
    onPiSettings: () -> Unit = {},
    onVersions: () -> Unit = {},
    onRoam: () -> Unit = {},
    onChat: () -> Unit = {},
) {
    val focus = LocalFocusManager.current
    val example = state.example
    val running = state.running
    ExampleLayout(state) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PiExamples(example, !running && piReady, Modifier.weight(1f), onRoam, onVersions) {
                focus.clearFocus()
                state.onSelect(it)
            }
            OutlinedButton(
                enabled = !running && piReady,
                colors = ButtonDefaults.outlinedButtonColors().let { it.copy(disabledContentColor = it.contentColor) },
                border = ButtonDefaults.outlinedButtonBorder(enabled = true),
                onClick = {
                    focus.clearFocus()
                    onChat()
                },
            ) {
                Text(stringResource(if (example == Example.PiAi) R.string.pi_online else R.string.pi_durable_chat))
            }
            ActionIconButton(R.drawable.ic_settings, R.string.pi_settings, enabled = piReady, running = running) {
                focus.clearFocus()
                onPiSettings()
            }
        }
        ExampleHint(example)
        key(example) {
            ScriptField(state, label = if (example == Example.CodeMode) R.string.pi_code_mode else R.string.script)
        }
        EditorActions(
            state,
            ready = piReady,
            leading = {
                PiStorageMenu(piStorage, enabled = !running && piReady, onSelect = onStorage)
                Spacer(Modifier.weight(1f))
            },
        )
        ExecutionOutput(state, reveal = true)
    }
}

@Preview
@Composable
private fun PiAiPreview() {
    SampleTheme {
        PiAiPage(
            EditorState(
                version = "159",
                example = Example.PiAi,
                output = "Pi AI 1.12.0 · faux · stop\nlookup_model → gpt-4o-mini\nopenai-responses · 128000 tokens",
            ),
        )
    }
}
