package com.eitanliu.javascript.sample

import android.os.Bundle
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.viewModelScope
import com.eitanliu.javascript.SandboxConnectionException
import com.eitanliu.javascript.gecko.GeckoProvider
import com.eitanliu.javascript.gecko.WebViewSelection
import com.eitanliu.javascript.sample.theme.SampleTheme
import com.eitanliu.javascript.webview.WebPage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val chat by viewModels<PiChatViewModel>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            SampleTheme {
                Playground(chat)
            }
        }
    }
}

@Composable
private fun Playground(chat: PiChatViewModel) {
    val context = LocalContext.current
    val colors = MaterialTheme.colorScheme
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    val version = remember { WebView.getCurrentWebViewPackage()?.versionName }
    val geckoActive = remember { GeckoProvider.isCurrent(context) }
    var installed by remember { mutableStateOf(sampleProvider.available(context)?.versionName) }
    val restored = remember { RestartActivity.consume(context) }
    var kernel by remember { mutableStateOf(Kernel.selected(context)) }
    var current by rememberSaveable { mutableStateOf(kernel) }
    var choosing by rememberSaveable { mutableStateOf(false) }
    var restarting by rememberSaveable { mutableStateOf(false) }
    var example by rememberSaveable {
        val initial = if (geckoActive) Example.Dom else Example.Sandbox
        mutableStateOf(Example.entries.find { it.name == restored?.first() } ?: initial)
    }
    var drafts by rememberSaveable { mutableStateOf(restored?.drop(1) ?: Example.entries.map { it.code }) }
    var piExample by rememberSaveable {
        mutableStateOf(example.takeIf { it.tab == Example.PiAi } ?: Example.PiAi)
    }
    var output by remember { mutableStateOf<String?>(null) }
    var failed by remember { mutableStateOf(false) }
    var task by remember { mutableStateOf<Job?>(null) }
    var page by remember { mutableStateOf<WebPage?>(null) }
    var chatting by rememberSaveable { mutableStateOf(false) }

    DisposableEffect(Unit) {
        onDispose {
            task?.cancel()
            page?.close()
        }
    }

    fun reset() {
        page?.close()
        page = null
        output = null
        failed = false
    }

    fun run() {
        if (task != null) {
            task?.cancel()
            return
        }
        reset()
        val code = drafts[example.ordinal]
        task = scope.launch {
            try {
                output = if (example == Example.Dom) {
                    val created = openExamplePage(context, colors, current.engine())
                    page = created
                    created.execute(code)
                } else {
                    runExample(context, example, code)
                }
            } catch (error: Exception) {
                reset()
                if (error is CancellationException && error !is TimeoutCancellationException) {
                    output = resources.getString(R.string.stopped)
                    throw error
                }
                failed = true
                output = when (error) {
                    is SandboxConnectionException -> resources.getString(
                        if (geckoActive) R.string.gecko_sandbox_unavailable else R.string.unavailable,
                    )
                    is TimeoutCancellationException -> resources.getString(R.string.timed_out)
                    else -> resources.getString(R.string.failure, error.message ?: error.javaClass.simpleName)
                }
            } finally {
                task = null
            }
        }
    }

    if (chatting) {
        PiChatPage(
            state = if (example == Example.PiAi) chat.state else chat.durable,
            scope = chat.viewModelScope,
            onConfigure = chat::configure,
            onBack = { chatting = false },
        )
        return
    }
    Editor(
        version = if (example == Example.Dom && current == Kernel.Page) installed else version,
        gecko = geckoActive || (example == Example.Dom && current == Kernel.Page),
        pending = kernel.needsRestart(),
        onKernel = {
            installed = sampleProvider.available(context)?.versionName
            choosing = true
        },
        example = example,
        code = drafts[example.ordinal],
        running = task != null,
        output = output,
        failed = failed,
        page = page,
        onSelect = { selected ->
            val next = if (selected == Example.PiAi && example.tab != Example.PiAi) piExample else selected
            if (example != next) {
                reset()
                example = next
                if (next.tab == Example.PiAi) piExample = next
            }
        },
        onEdit = { text ->
            drafts = drafts.toMutableList().apply { set(example.ordinal, text) }
        },
        onReset = {
            reset()
            drafts = drafts.toMutableList().apply { set(example.ordinal, example.code) }
        },
        onRun = ::run,
        onChat = {
            if (example == Example.CodeMode) chat.durable.useTool = true
            chatting = true
        },
    )
    fun reportFailure() {
        failed = true
        output = resources.getString(R.string.kernel_save_error)
    }
    if (choosing) {
        KernelDialog(
            selected = kernel,
            installed = installed,
            onDismiss = { choosing = false },
            onSelect = { next ->
                choosing = false
                if (next.select(context)) {
                    kernel = next
                    restarting = next.needsRestart()
                    if (!restarting && current != next) {
                        if (example == Example.Dom) reset()
                        current = next
                    }
                } else reportFailure()
            },
        )
    }
    if (restarting) {
        RestartDialog(
            onLater = { restarting = false },
            onRestart = {
                restarting = false
                if (!RestartActivity.launch(context, example, drafts)) reportFailure()
            },
        )
    }
}

@Composable
private fun Editor(
    version: String?,
    example: Example,
    code: String,
    gecko: Boolean = false,
    pending: Boolean = false,
    running: Boolean = false,
    output: String? = null,
    failed: Boolean = false,
    page: WebPage? = null,
    onKernel: () -> Unit = {},
    onSelect: (Example) -> Unit = {},
    onEdit: (String) -> Unit = {},
    onReset: () -> Unit = {},
    onRun: () -> Unit = {},
    onChat: () -> Unit = {},
) {
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val shape = RoundedCornerShape(16.dp)
    val result = remember { BringIntoViewRequester() }
    LaunchedEffect(output, running) {
        if (example.tab == Example.PiAi && !running && output != null) result.bringIntoView()
    }
    Surface(Modifier.fillMaxSize()) {
        Column(
            Modifier.safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(stringResource(R.string.app_name), style = type.headlineSmall)
                    val label = if (gecko) R.string.kernel_gecko else R.string.provider
                    Text(
                        version?.let { stringResource(label, it) } ?: stringResource(R.string.missing_provider),
                        style = type.bodySmall,
                        color = colors.onSurfaceVariant,
                    )
                }
                TextButton(enabled = !running, onClick = onKernel) {
                    Text(stringResource(if (pending) R.string.kernel_pending else R.string.kernel))
                }
            }
            if (WebViewSelection.state == WebViewSelection.State.FAILED) {
                Text(stringResource(R.string.kernel_failed), style = type.bodySmall, color = colors.error)
            }
            PrimaryTabRow(selectedTabIndex = Example.tabs.indexOf(example.tab)) {
                Example.tabs.forEach { item ->
                    Tab(
                        selected = item == example.tab,
                        modifier = Modifier.heightIn(min = 48.dp),
                        enabled = !running,
                        onClick = {
                            focus.clearFocus()
                            if (example.tab != item) onSelect(item)
                        },
                    ) {
                        Text(
                            text = stringResource(item.title),
                            modifier = Modifier.padding(horizontal = 4.dp, vertical = 12.dp),
                            style = type.titleSmall,
                        )
                    }
                }
            }
            if (example.tab == Example.PiAi) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    PiExamples(example, !running, Modifier.weight(1f)) {
                        focus.clearFocus()
                        onSelect(it)
                    }
                    OutlinedButton(enabled = !running, onClick = {
                        focus.clearFocus()
                        onChat()
                    }) {
                        Text(stringResource(if (example == Example.PiAi) R.string.pi_online else R.string.pi_durable_chat))
                    }
                }
            }
            Text(stringResource(example.hint), style = type.bodyMedium, color = colors.onSurfaceVariant)
            OutlinedTextField(
                value = code,
                onValueChange = onEdit,
                modifier = Modifier.fillMaxWidth(),
                readOnly = running,
                label = { Text(stringResource(if (example == Example.CodeMode) R.string.pi_code_mode else R.string.script)) },
                textStyle = type.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
                minLines = 8,
                maxLines = 13,
                shape = shape,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End),
            ) {
                TextButton(enabled = !running, onClick = onReset) {
                    Text(stringResource(R.string.reset))
                }
                Button(onClick = {
                    focus.clearFocus()
                    onRun()
                }) {
                    Text(stringResource(if (running) R.string.stop else R.string.run))
                }
            }
            Text(stringResource(R.string.output), style = type.titleMedium)
            Surface(
                modifier = Modifier.fillMaxWidth().bringIntoViewRequester(result),
                shape = shape,
                color = if (failed) colors.errorContainer else colors.surfaceContainer,
            ) {
                SelectionContainer {
                    Text(
                        when {
                            running -> stringResource(R.string.running)
                            output == null -> stringResource(R.string.empty_output)
                            else -> output
                        },
                        modifier = Modifier.padding(16.dp),
                        style = type.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                    )
                }
            }
            if (page != null && !running) {
                Text(stringResource(R.string.page), style = type.titleMedium)
                key(page) {
                    AndroidView(
                        factory = { page.view },
                        modifier = Modifier.fillMaxWidth().height(100.dp).clip(shape),
                    )
                }
            }
        }
    }
}

@Composable
private fun PiExamples(example: Example, enabled: Boolean, modifier: Modifier, onSelect: (Example) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    fun label(item: Example) = if (item == Example.PiAi) R.string.pi_lookup else item.title
    Box(modifier) {
        OutlinedButton(
            modifier = Modifier.fillMaxWidth(),
            enabled = enabled,
            onClick = { expanded = true },
        ) {
            Text(stringResource(label(example)), Modifier.weight(1f))
            ExposedDropdownMenuDefaults.TrailingIcon(expanded)
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            Example.piExamples.forEach { item ->
                DropdownMenuItem(
                    text = {
                        val colors = MaterialTheme.colorScheme
                        Text(stringResource(label(item)), color = if (item == example) colors.primary else colors.onSurface)
                    },
                    onClick = {
                        expanded = false
                        onSelect(item)
                    },
                )
            }
        }
    }
}

@Preview
@Composable
private fun EditorPreview() {
    SampleTheme {
        Editor("159", Example.Sandbox, Example.Sandbox.code)
    }
}

@Preview
@Composable
private fun RunningPreview() {
    SampleTheme {
        Editor("159", Example.Node, Example.Node.code, running = true)
    }
}

@Preview
@Composable
private fun PiAiPreview() {
    SampleTheme {
        Editor(
            version = "159",
            example = Example.PiAi,
            code = Example.PiAi.code,
            output = "Pi AI 1.11.0 · faux · stop\nlookup_model → gpt-4o-mini\nopenai-responses · 128000 tokens",
        )
    }
}

@Preview
@Composable
private fun PiDurablePreview() {
    SampleTheme {
        Editor("159", Example.PiDurable, Example.PiDurable.code, output = "assistant · done\nEcho · Pi Durable")
    }
}

@Preview
@Composable
private fun PiRecoveryPreview() {
    SampleTheme {
        Editor("159", Example.PiRecovery, Example.PiRecovery.code, output = "42 + 1 = 43\n42 × 2 = 84")
    }
}

@Preview
@Composable
private fun PiSqlitePreview() {
    SampleTheme {
        Editor("159", Example.PiSqlite, Example.PiSqlite.code, output = "SQLite · done\n47 → 84")
    }
}

@Preview
@Composable
private fun CodeModePreview() {
    SampleTheme {
        Editor("159", Example.CodeMode, Example.CodeMode.code, output = "multiply · ok\n42")
    }
}

@Preview
@Composable
private fun OutputPreview() {
    SampleTheme {
        Editor("159", Example.Dom, Example.Dom.code, output = "42")
    }
}

@Preview
@Composable
private fun ErrorPreview() {
    SampleTheme {
        Editor(null, Example.Sandbox, Example.Sandbox.code, output = "SyntaxError", failed = true)
    }
}
