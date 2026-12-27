package com.eitanliu.javascript.sample

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import com.eitanliu.javascript.NodeStorage
import com.eitanliu.javascript.sample.theme.SampleTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonPrimitive

data class PiLine(val title: Int, val text: String, val failed: Boolean = false)

/** 连接配置由三个入口共享，对话记录和运行中的请求则按会话独立。 */
class PiChatViewModel : ViewModel() {
    var connection by mutableStateOf(PiConnection())
        private set
    val state = PiChatState { connection }
    val durable = PiChatState(durable = true) { connection }
    var files by mutableStateOf(NodeStorage.Disk)
        private set
    val storage get() = files.mode
    var ready by mutableStateOf(false)
        private set
    var switching by mutableStateOf(false)
        private set

    suspend fun restore(settings: PiSettings, onFailure: (PiFailure) -> Unit = {}) {
        if (ready) return
        files = NodeStorage(settings.storage())
        val saved = try {
            settings.synchronize()
        } catch (failure: PiFailure) {
            onFailure(failure)
            settings.read()
        }
        configure(saved)
        openChats(settings)
        ready = true
    }

    suspend fun select(settings: PiSettings, next: PiStorage) {
        if (!ready || switching || storage == next || state.task != null || durable.task != null) return
        switching = true
        try {
            settings.select(next)
            files = NodeStorage(next)
            openChats(settings)
        } finally {
            switching = false
        }
    }

    suspend fun save(settings: PiSettings, next: PiConnection?) {
        settings.save(next)
        if (next != null && connection.sameAs(next)) return
        configure(next ?: PiConnection())
        openChats(settings)
    }

    private suspend fun openChats(settings: PiSettings) {
        for (chat in listOf(state, durable)) {
            val records = if (connection.model.isEmpty()) null else settings.records(connection, chat.durable, files)
            try {
                chat.open(records)
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                chat.lines.add(PiLine(0, settings.historyError(), failed = true))
            }
        }
    }

    fun configure(next: PiConnection) {
        if (connection.sameAs(next)) return
        if (connection.model.isNotEmpty()) {
            state.clear()
            durable.clear()
        }
        connection = next
    }
}

class PiChatState(val durable: Boolean = false, private val current: () -> PiConnection = { PiConnection() }) {
    val title = if (durable) R.string.pi_durable else R.string.pi_ai
    val connection get() = current()
    var prompt by mutableStateOf("")
    var useTool by mutableStateOf(false)
    val lines = mutableStateListOf<PiLine>()
    var history = JsonArray(emptyList())
    var records: PiRecords? = null
        private set
    var task by mutableStateOf<Job?>(null)

    suspend fun open(store: PiRecords?) {
        records = store
        lines.clear()
        history = JsonArray(emptyList())
        useTool = false
        val saved = store?.load() ?: return
        lines.addAll(saved.lines)
        history = saved.history
        useTool = saved.useTool
    }

    suspend fun save() = records?.save(if (durable) JsonArray(emptyList()) else history, lines.toList(), useTool)

    fun clear() {
        lines.clear()
        history = JsonArray(emptyList())
        useTool = false
        prompt = ""
    }
}

@Composable
fun PiChatPage(
    state: PiChatState,
    scope: CoroutineScope = rememberCoroutineScope(),
    storage: PiStorage = PiStorage.Disk,
    available: Boolean = true,
    onStorage: (PiStorage) -> Unit = {},
    onSettings: () -> Unit = {},
    onBack: () -> Unit,
) {
    val context = LocalContext.current.applicationContext
    val resources = LocalResources.current
    val focus = LocalFocusManager.current
    val scroll = rememberLazyListState()
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val ready = state.connection.model.isNotBlank()
    val running = state.task != null
    val size = LocalWindowInfo.current.containerSize
    val wide = with(LocalDensity.current) { size.width.toDp() >= 560.dp && size.height.toDp() < 500.dp }
    fun back() {
        state.task?.cancel()
        onBack()
    }
    BackHandler(onBack = ::back)

    fun send() {
        val prompt = state.prompt.trim()
        if (!available || !ready || state.task != null || prompt.isEmpty()) return
        focus.clearFocus()
        state.prompt = ""
        state.lines.add(PiLine(R.string.pi_user, prompt))
        val task = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val reply = PiClient(context).send(
                    state.connection, state.history, prompt, state.useTool, state.durable, state.records,
                ) { event ->
                    fun field(key: String) = event.getValue(key).jsonPrimitive.content
                    when (field("type")) {
                        "text" -> {
                            val previous = state.lines.last()
                            val delta = field("text")
                            if (previous.title == state.title) {
                                state.lines[state.lines.lastIndex] = previous.copy(text = previous.text + delta)
                            } else {
                                state.lines.add(PiLine(state.title, delta))
                            }
                        }
                        "tool" -> {
                            val result = resources.getString(R.string.pi_tool_result, field("a"), field("b"), field("result"))
                            state.lines.add(PiLine(R.string.pi_tool_done, result))
                        }
                    }
                }
                state.history = reply.history
                val summary = if (state.durable && state.useTool) {
                    resources.getString(R.string.pi_durable_usage, reply.deltas, reply.codeCalls, reply.nested, reply.tokens)
                } else {
                    resources.getString(R.string.pi_usage, reply.deltas, reply.calls, reply.tokens)
                }
                state.lines.add(PiLine(0, summary))
                if (state.useTool && reply.calls == 0 && reply.codeCalls == 0) {
                    state.lines.add(PiLine(0, resources.getString(R.string.pi_no_tool)))
                }
                if (reply.stop == "length") state.lines.add(PiLine(0, resources.getString(R.string.pi_length)))
                try {
                    state.save()
                } catch (error: CancellationException) {
                    throw error
                } catch (_: Exception) {
                    state.lines.add(PiLine(0, resources.getString(R.string.pi_history_save_error), failed = true))
                }
            } catch (error: CancellationException) {
                state.lines.add(PiLine(0, resources.getString(R.string.stopped)))
                throw error
            } catch (error: Exception) {
                state.prompt = prompt
                state.lines.add(PiLine(0, resources.piMessage(error), failed = true))
            } finally {
                state.task = null
            }
        }
        state.task = task
        task.start()
    }

    LaunchedEffect(state.lines.size, state.lines.lastOrNull(), running) {
        val lastVisible = scroll.layoutInfo.visibleItemsInfo.lastOrNull()?.index
        val atEnd = lastVisible == null || lastVisible >= state.lines.lastIndex - 1
        if (state.lines.isNotEmpty() && !scroll.isScrollInProgress && (atEnd || state.lines.last().title == R.string.pi_user)) {
            scroll.scrollToItem(if (running) state.lines.size else state.lines.lastIndex)
        }
    }
    Surface(Modifier.fillMaxSize()) {
        Column(
            Modifier.safeDrawingPadding().imePadding().padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                ActionIconButton(R.drawable.ic_arrow_back, R.string.pi_back, onClick = ::back)
                Text(
                    if (wide && ready) state.connection.model else stringResource(state.title),
                    Modifier.weight(1f),
                    style = type.titleLarge,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                PiStorageMenu(storage, enabled = available && !running, onSelect = onStorage)
                if (ready) {
                    ActionIconButton(
                        R.drawable.ic_new_chat,
                        R.string.pi_new,
                        enabled = available && state.lines.isNotEmpty(),
                        running = running,
                        onClick = {
                            val task = scope.launch(start = CoroutineStart.LAZY) {
                                try {
                                    state.records?.startNew()
                                    state.clear()
                                } catch (error: CancellationException) {
                                    throw error
                                } catch (_: Exception) {
                                    state.lines.add(PiLine(0, resources.getString(R.string.pi_history_save_error), failed = true))
                                } finally {
                                    state.task = null
                                }
                            }
                            state.task = task
                            task.start()
                        },
                    )
                    ActionIconButton(R.drawable.ic_settings, R.string.pi_settings, enabled = available, running = running, onClick = onSettings)
                }
            }
            if (ready && !wide) {
                Surface(color = colors.surfaceContainer, shape = RoundedCornerShape(16.dp)) {
                    Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp)) {
                        Text(state.connection.model, style = type.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(stringResource(state.connection.protocol.title), style = type.bodySmall, color = colors.onSurfaceVariant)
                    }
                }
            }
            LazyColumn(
                modifier = Modifier.fillMaxWidth().weight(1f),
                state = scroll,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (state.lines.isEmpty()) {
                    item {
                        Column(Modifier.fillMaxWidth().padding(top = 24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            Text(stringResource(if (ready) R.string.pi_ready else R.string.pi_welcome), style = type.headlineSmall)
                            Text(
                                stringResource(
                                    when {
                                        !ready -> R.string.pi_setup_hint
                                        state.durable && storage == PiStorage.Memory -> R.string.pi_durable_temporary
                                        state.durable -> R.string.pi_durable_ready
                                        else -> R.string.pi_ready_hint
                                    },
                                ),
                                style = type.bodyLarge, color = colors.onSurfaceVariant,
                            )
                            if (!ready) {
                                Button(enabled = available, onClick = onSettings) { Text(stringResource(R.string.pi_setup)) }
                            }
                        }
                    }
                }
                items(state.lines) { line ->
                    if (line.title == 0) {
                        Text(line.text, style = type.bodySmall, color = if (line.failed) colors.error else colors.onSurfaceVariant)
                    } else {
                        val user = line.title == R.string.pi_user
                        Surface(
                            shape = RoundedCornerShape(16.dp),
                            color = if (user) colors.primaryContainer else colors.surfaceContainer,
                            contentColor = if (user) colors.onPrimaryContainer else colors.onSurface,
                        ) {
                            Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(stringResource(line.title), style = type.labelLarge)
                                SelectionContainer { Text(line.text, style = type.bodyLarge) }
                            }
                        }
                    }
                }
                if (running) {
                    item {
                        val receiving = state.lines.lastOrNull()?.title == state.title
                        Text(
                            stringResource(if (receiving) R.string.pi_receiving else R.string.pi_waiting),
                            style = type.bodySmall,
                            color = colors.primary,
                        )
                    }
                }
            }
            if (ready) {
                val prompt: @Composable (Modifier) -> Unit = { modifier ->
                    OutlinedTextField(
                        value = state.prompt,
                        onValueChange = { state.prompt = it },
                        modifier = modifier,
                        readOnly = running,
                        label = { Text(stringResource(R.string.pi_prompt)) },
                        maxLines = if (wide) 2 else 4,
                        shape = RoundedCornerShape(16.dp),
                    )
                }
                if (!wide) prompt(Modifier.fillMaxWidth())
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    if (wide) prompt(Modifier.weight(1f))
                    Row(
                        modifier = (if (wide) Modifier else Modifier.weight(1f))
                            .heightIn(min = 48.dp)
                            .toggleable(state.useTool, enabled = !running, role = Role.Checkbox) { state.useTool = it }
                            .padding(horizontal = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Checkbox(checked = state.useTool, onCheckedChange = null)
                        Text(stringResource(if (state.durable) R.string.pi_code_mode else R.string.pi_use_tool), style = type.labelLarge)
                    }
                    TextButton(
                        enabled = !running,
                        colors = ButtonDefaults.textButtonColors().let { it.copy(disabledContentColor = it.contentColor) },
                        onClick = {
                            state.useTool = true
                            state.prompt = resources.getString(if (state.durable) R.string.pi_code_prompt else R.string.pi_tool_prompt)
                        },
                    ) { Text(stringResource(R.string.pi_tool_example)) }
                    FilledIconButton(
                        enabled = running || available && state.prompt.isNotBlank(),
                        onClick = { if (running) state.task?.cancel() else send() },
                    ) {
                        Icon(
                            painterResource(if (running) R.drawable.ic_stop else R.drawable.ic_send),
                            contentDescription = stringResource(if (running) R.string.stop else R.string.pi_send),
                        )
                    }
                }
            }
        }
    }
}

@Preview
@Composable
private fun PiWelcomePreview() {
    SampleTheme {
        PiChatPage(remember { PiChatState() }) {}
    }
}

@Preview
@Composable
private fun PiChatPreview() {
    SampleTheme {
        PiChatPage(remember {
            PiChatState { PiConnection(model = "gpt-4o-mini") }.apply {
                useTool = true
                lines.add(PiLine(R.string.pi_user, "37 × 46"))
                lines.add(PiLine(R.string.pi_tool_done, "37 × 46 = 1702"))
                lines.add(PiLine(R.string.pi_ai, "1702"))
            }
        }) {}
    }
}

@Preview
@Composable
private fun DurableChatPreview() {
    SampleTheme {
        PiChatPage(remember {
            PiChatState(durable = true) { PiConnection(model = "deepseek-flash", protocol = PiProtocol.Responses) }.apply {
                useTool = true
                lines.add(PiLine(R.string.pi_user, "37 × 46"))
                lines.add(PiLine(R.string.pi_tool_done, "37 × 46 = 1702"))
                lines.add(PiLine(R.string.pi_durable, "1702"))
            }
        }) {}
    }
}
