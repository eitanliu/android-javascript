package com.eitanliu.javascript.sample

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import com.eitanliu.javascript.JavaScriptRuntime
import com.eitanliu.javascript.SandboxConnectionException
import com.eitanliu.javascript.sample.theme.SampleTheme
import com.eitanliu.javascript.webview.WebPage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            SampleTheme {
                Playground()
            }
        }
    }
}

@Composable
private fun Playground() {
    val context = LocalContext.current
    val colors = MaterialTheme.colorScheme
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    val version = remember { JavaScriptRuntime.inspect(context).version }
    var example by rememberSaveable { mutableStateOf(Example.Sandbox) }
    var drafts by rememberSaveable { mutableStateOf(Example.entries.map { it.code }) }
    var output by remember { mutableStateOf<String?>(null) }
    var failed by remember { mutableStateOf(false) }
    var task by remember { mutableStateOf<Job?>(null) }
    var page by remember { mutableStateOf<WebPage?>(null) }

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
                    val created = openExamplePage(context, colors)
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
                    is SandboxConnectionException -> resources.getString(R.string.unavailable)
                    is TimeoutCancellationException -> resources.getString(R.string.timed_out)
                    else -> resources.getString(R.string.failure, error.message ?: error.javaClass.simpleName)
                }
            } finally {
                task = null
            }
        }
    }

    Editor(
        version = version,
        example = example,
        code = drafts[example.ordinal],
        running = task != null,
        output = output,
        failed = failed,
        page = page,
        onSelect = {
            if (example != it) {
                reset()
                example = it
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
    )
}

@Composable
private fun Editor(
    version: String?,
    example: Example,
    code: String,
    running: Boolean = false,
    output: String? = null,
    failed: Boolean = false,
    page: WebPage? = null,
    onSelect: (Example) -> Unit = {},
    onEdit: (String) -> Unit = {},
    onReset: () -> Unit = {},
    onRun: () -> Unit = {},
) {
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val shape = RoundedCornerShape(16.dp)
    Surface(Modifier.fillMaxSize()) {
        Column(
            Modifier.safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Column {
                Text(stringResource(R.string.app_name), style = type.headlineSmall)
                Text(
                    version?.let { stringResource(R.string.provider, it) } ?: stringResource(R.string.missing_provider),
                    style = type.bodySmall,
                    color = colors.onSurfaceVariant,
                )
            }
            PrimaryTabRow(selectedTabIndex = example.ordinal) {
                Example.entries.forEach { item ->
                    Tab(
                        selected = item == example,
                        enabled = !running,
                        onClick = {
                            focus.clearFocus()
                            onSelect(item)
                        },
                        text = { Text(stringResource(item.title)) },
                    )
                }
            }
            Text(stringResource(example.hint), style = type.bodyMedium, color = colors.onSurfaceVariant)
            OutlinedTextField(
                value = code,
                onValueChange = onEdit,
                modifier = Modifier.fillMaxWidth(),
                readOnly = running,
                label = { Text(stringResource(R.string.script)) },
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
                modifier = Modifier.fillMaxWidth(),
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
