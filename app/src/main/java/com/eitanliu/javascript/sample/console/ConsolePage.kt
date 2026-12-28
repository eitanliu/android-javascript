package com.eitanliu.javascript.sample.console

import android.app.Application
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.eitanliu.javascript.SandboxConnectionException
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.ActionIconButton
import com.eitanliu.javascript.sample.theme.SampleTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class ConsoleState(val kind: ConsoleKind) {
    val lines = mutableStateListOf<String>()
    var prompt by mutableStateOf("")
    var command by mutableStateOf(TextFieldValue())
    var finished by mutableStateOf<String?>(null)
    private val history = mutableListOf<String>()
    private var draft = ""
    var index by mutableIntStateOf(0)
        private set
    val hasNext get() = index < history.size

    fun append(chunk: String) {
        val parts = chunk.replace("\r", "").split('\n')
        prompt += parts.first()
        for (part in parts.drop(1)) {
            lines.add(prompt)
            prompt = part
        }
    }

    fun recall(step: Int) {
        if (!hasNext) draft = command.text
        index = (index + step).coerceIn(0, history.size)
        val line = history.getOrNull(index) ?: draft
        command = TextFieldValue(line, TextRange(line.length))
    }

    fun submit(send: (String) -> Unit) {
        val line = command.text
        if (line.isNotBlank() && history.lastOrNull() != line) history.add(line)
        index = history.size
        command = TextFieldValue()
        send(line)
    }
}

/** 旋转只重建界面。离开或重启时先关闭输入和 PTY，等待上个系统会话释放再开始下一个。 */
class ConsoleViewModel(private val app: Application) : AndroidViewModel(app) {
    var state by mutableStateOf<ConsoleState?>(null)
        private set
    private var session: ConsoleSession? = null
    private var task: Job? = null

    fun start(kind: ConsoleKind) {
        val previous = task
        close()
        val screen = ConsoleState(kind)
        val next = ConsoleSession(kind)
        session = next
        state = screen
        task = viewModelScope.launch {
            try {
                previous?.join()
                val code = next.run(app) { text ->
                    withContext(Dispatchers.Main.immediate) { screen.append(text) }
                }
                screen.finished = app.getString(R.string.console_exited, code)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: SandboxConnectionException) {
                screen.finished = app.getString(R.string.unavailable)
            } catch (error: Exception) {
                screen.finished = app.getString(R.string.failure, error.message ?: error.javaClass.simpleName)
            } finally {
                next.close()
            }
        }
    }

    fun send(line: String) {
        session?.submit(line)
    }

    fun interrupt() {
        session?.interrupt()
    }

    fun end() {
        session?.end()
    }

    fun close() {
        task?.cancel()
        session?.close()
        session = null
        state = null
    }

    override fun onCleared() = close()
}

@Composable
fun ConsolePage(
    state: ConsoleState,
    onBack: () -> Unit = {},
    onRestart: () -> Unit = {},
    onSend: (String) -> Unit = {},
    onInterrupt: () -> Unit = {},
    onEnd: () -> Unit = {},
) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val mono = type.bodyMedium.copy(fontFamily = FontFamily.Monospace)
    val shell = state.kind == ConsoleKind.Shell
    val running = state.finished == null
    val density = LocalDensity.current
    val keyboard = WindowInsets.ime.getBottom(density) > 0
    val insets = WindowInsets.safeDrawing
    val available = LocalWindowInfo.current.containerSize.height - insets.getTop(density) - insets.getBottom(density)
    val compact = keyboard && with(density) { available.toDp() < 224.dp }
    val showHint = !keyboard || with(density) { available.toDp() >= 232.dp + type.bodySmall.lineHeight.toDp() * 2 }
    val spacing = if (compact) 2.dp else 8.dp
    val scroll = rememberLazyListState()
    BackHandler(onBack = onBack)
    LaunchedEffect(state.lines.size, state.prompt, state.finished) {
        scroll.scrollToItem(state.lines.size)
    }
    Surface(Modifier.fillMaxSize()) {
        Column(
            Modifier.safeDrawingPadding().padding(horizontal = 16.dp, vertical = spacing),
            verticalArrangement = Arrangement.spacedBy(spacing),
        ) {
            if (!compact) Row(verticalAlignment = Alignment.CenterVertically) {
                ActionIconButton(R.drawable.ic_arrow_back, R.string.console_back, onClick = onBack)
                Text(stringResource(state.kind.title), Modifier.weight(1f), style = type.titleLarge)
                ActionIconButton(R.drawable.ic_refresh, R.string.console_restart, onClick = onRestart)
            }
            if (showHint) Text(stringResource(state.kind.hint), style = type.bodySmall, color = colors.onSurfaceVariant)
            Surface(Modifier.fillMaxWidth().weight(1f), shape = RoundedCornerShape(16.dp), color = colors.surfaceContainer) {
                SelectionContainer {
                    LazyColumn(
                        modifier = Modifier
                            .padding(horizontal = 12.dp, vertical = if (compact) 2.dp else 12.dp)
                            .onSizeChanged { scroll.requestScrollToItem(state.lines.size) },
                        state = scroll,
                    ) {
                        items(state.lines) { line -> Text(line, style = mono) }
                        item {
                            if (state.prompt.isNotEmpty()) Text(state.prompt, style = mono, color = colors.primary)
                            state.finished?.let { Text(it, style = type.bodySmall, color = colors.onSurfaceVariant) }
                        }
                    }
                }
            }
            if (!compact) Row(verticalAlignment = Alignment.CenterVertically) {
                for (step in listOf(-1, 1)) {
                    val previous = step < 0
                    IconButton(
                        onClick = { state.recall(step) },
                        enabled = running && (if (previous) state.index > 0 else state.hasNext),
                    ) {
                        Icon(
                            painterResource(R.drawable.ic_arrow_back),
                            stringResource(if (previous) R.string.console_previous else R.string.console_next),
                            Modifier.rotate(if (previous) 90f else -90f),
                        )
                    }
                }
                TextButton(enabled = running, onClick = onInterrupt) {
                    Text(stringResource(if (shell) R.string.console_interrupt else R.string.console_break))
                }
                TextButton(enabled = running, onClick = onEnd) {
                    Text(stringResource(if (shell) R.string.console_end else R.string.console_exit))
                }
            }
            OutlinedTextField(
                value = state.command,
                onValueChange = { state.command = it },
                enabled = running,
                textStyle = mono,
                modifier = Modifier.fillMaxWidth().onPreviewKeyEvent { event ->
                    if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                    when (event.key) {
                        Key.DirectionUp -> state.recall(-1)
                        Key.DirectionDown -> state.recall(1)
                        else -> return@onPreviewKeyEvent false
                    }
                    true
                },
                singleLine = true,
                shape = RoundedCornerShape(16.dp),
                label = if (compact) null else ({ Text(stringResource(R.string.console_command)) }),
                placeholder = if (compact) ({ Text(stringResource(R.string.console_command)) }) else null,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send, autoCorrectEnabled = false),
                keyboardActions = KeyboardActions(onSend = { state.submit(onSend) }),
                trailingIcon = {
                    FilledIconButton(enabled = running, onClick = { state.submit(onSend) }) {
                        Icon(painterResource(R.drawable.ic_send), stringResource(R.string.console_submit))
                    }
                },
            )
        }
    }
}

@Preview
@Composable
private fun ReplPreview() {
    SampleTheme {
        ConsolePage(remember { ConsoleState(ConsoleKind.Repl).apply { append("> const n = 6\nundefined\n> n * 7\n42\n> ") } })
    }
}

@Preview
@Composable
private fun ShellPreview() {
    SampleTheme {
        ConsolePage(remember { ConsoleState(ConsoleKind.Shell).apply { append("$ tty\n/dev/pts/1\n$ ") } })
    }
}
