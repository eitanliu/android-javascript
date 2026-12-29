package com.eitanliu.javascript.sample.editor

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.FlowRowScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.eitanliu.javascript.gecko.WebViewSelection
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.CodeEditor
import com.eitanliu.javascript.sample.theme.SampleTheme

class EditorState(
    val version: String?,
    val example: Example,
    val code: TextFieldState = TextFieldState(example.code, TextRange.Zero),
    val gecko: Boolean = false,
    val pending: Boolean = false,
    val running: Boolean = false,
    val output: String? = null,
    val failed: Boolean = false,
    val onKernel: () -> Unit = {},
    val onSelect: (Example) -> Unit = {},
    val onReset: () -> Unit = {},
    val onRun: () -> Unit = {},
    val onDsh: () -> Unit = {},
)

@Composable
fun ExampleLayout(state: EditorState, content: @Composable () -> Unit) {
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val actionColors = ButtonDefaults.textButtonColors().let { it.copy(disabledContentColor = it.contentColor) }
    Surface(Modifier.fillMaxSize()) {
        Column(
            Modifier.safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(stringResource(R.string.app_name), style = type.headlineSmall)
                    val label = if (state.gecko) R.string.kernel_gecko else R.string.provider
                    Text(
                        state.version?.let { stringResource(label, it) } ?: stringResource(R.string.missing_provider),
                        style = type.bodySmall,
                        color = colors.onSurfaceVariant,
                    )
                }
                TextButton(enabled = !state.running, colors = actionColors, onClick = state.onKernel) {
                    Icon(
                        painterResource(if (state.pending) R.drawable.ic_refresh else R.drawable.ic_kernel),
                        contentDescription = null,
                        modifier = Modifier.padding(end = ButtonDefaults.IconSpacing).size(ButtonDefaults.IconSize),
                    )
                    Text(stringResource(if (state.pending) R.string.kernel_pending else R.string.kernel))
                }
            }
            if (WebViewSelection.state == WebViewSelection.State.FAILED) {
                Text(stringResource(R.string.kernel_failed), style = type.bodySmall, color = colors.error)
            }
            PrimaryTabRow(selectedTabIndex = Example.tabs.indexOf(state.example.tab)) {
                Example.tabs.forEach { item ->
                    ExampleTab(item.title, item == state.example.tab, !state.running) {
                        focus.clearFocus()
                        if (state.example.tab != item) state.onSelect(item)
                    }
                }
                ExampleTab(R.string.dsh, selected = false, enabled = !state.running) {
                    focus.clearFocus()
                    state.onDsh()
                }
            }
            content()
        }
    }
}

@Composable
private fun ExampleTab(title: Int, selected: Boolean, enabled: Boolean, onClick: () -> Unit) {
    Tab(selected = selected, modifier = Modifier.heightIn(min = 48.dp), enabled = enabled, onClick = onClick) {
        Text(
            text = stringResource(title),
            modifier = Modifier.padding(horizontal = 4.dp, vertical = 12.dp),
            style = MaterialTheme.typography.titleSmall,
        )
    }
}

@Preview
@Composable
private fun ExampleLayoutPreview() {
    SampleTheme {
        ExampleLayout(EditorState(version = "159.0.8154.107", example = Example.Sandbox)) {}
    }
}

@Composable
fun ExampleHint(example: Example) {
    Text(
        stringResource(example.hint),
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
fun ScriptField(
    state: EditorState,
    label: Int = R.string.script,
    readOnly: Boolean = false,
    minLines: Int = 8,
) {
    CodeEditor(
        state = state.code,
        label = stringResource(label),
        readOnly = state.running || readOnly,
        minLines = minLines,
        maxLines = 13,
    )
}

@Composable
fun EditorActions(
    state: EditorState,
    ready: Boolean = true,
    resetLabel: Int = R.string.reset,
    compact: Boolean = false,
    leading: @Composable FlowRowScope.() -> Unit = {},
    beforeRun: @Composable () -> Unit = {},
) {
    val focus = LocalFocusManager.current
    // 执行中仍阻止重复操作，保持入口文字和边框的正常外观。
    val actionColors = ButtonDefaults.textButtonColors().let { it.copy(disabledContentColor = it.contentColor) }
    FlowRow(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(if (compact) 8.dp else 12.dp, Alignment.End),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        leading()
        TextButton(enabled = !state.running, colors = actionColors, onClick = state.onReset) {
            Text(stringResource(resetLabel))
        }
        beforeRun()
        Button(
            enabled = ready,
            contentPadding = if (compact) PaddingValues(horizontal = 14.dp, vertical = 8.dp)
            else ButtonDefaults.ContentPadding,
            onClick = {
                focus.clearFocus()
                state.onRun()
            },
        ) {
            Icon(
                painterResource(if (state.running) R.drawable.ic_stop else R.drawable.ic_play),
                contentDescription = null,
                modifier = Modifier.padding(end = ButtonDefaults.IconSpacing).size(ButtonDefaults.IconSize),
            )
            Text(stringResource(if (state.running) R.string.stop else R.string.run))
        }
    }
}

@Composable
fun ExecutionOutput(state: EditorState, progress: String? = null, reveal: Boolean = false) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val result = remember { BringIntoViewRequester() }
    if (reveal) {
        LaunchedEffect(state.output, state.running) {
            if (!state.running && state.output != null) result.bringIntoView()
        }
    }
    Text(stringResource(R.string.output), style = type.titleMedium)
    Surface(
        modifier = Modifier.fillMaxWidth().bringIntoViewRequester(result),
        shape = RoundedCornerShape(16.dp),
        color = if (state.failed) colors.errorContainer else colors.surfaceContainer,
    ) {
        SelectionContainer {
            Text(
                when {
                    state.running -> progress ?: stringResource(R.string.running)
                    state.output == null -> stringResource(R.string.empty_output)
                    else -> state.output
                },
                modifier = Modifier.padding(16.dp),
                style = type.bodyMedium.copy(fontFamily = FontFamily.Monospace),
            )
        }
    }
}
