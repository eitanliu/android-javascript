package com.eitanliu.javascript.sample

import android.os.Bundle
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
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
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.viewModelScope
import com.eitanliu.javascript.SandboxConnectionException
import com.eitanliu.javascript.gecko.GeckoProvider
import com.eitanliu.javascript.gecko.WebViewChannel
import com.eitanliu.javascript.gecko.WebViewChannels
import com.eitanliu.javascript.gecko.WebViewSelection
import com.eitanliu.javascript.sample.theme.SampleTheme
import com.eitanliu.javascript.webview.WebPage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

class MainActivity : ComponentActivity() {
    private val chat by viewModels<PiChatViewModel>()
    private val console by viewModels<ConsoleViewModel>()
    private val node by viewModels<NodeExampleViewModel>()
    private val roam by viewModels<RoamViewModel>()
    private val versions by viewModels<PiVersionsViewModel>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            SampleTheme {
                Playground(chat, console, node, roam, versions)
            }
        }
    }
}

@Composable
private fun Playground(
    chat: PiChatViewModel,
    console: ConsoleViewModel,
    node: NodeExampleViewModel,
    roam: RoamViewModel,
    versions: PiVersionsViewModel,
) {
    val context = LocalContext.current
    val colors = MaterialTheme.colorScheme
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    val version = remember { WebView.getCurrentWebViewPackage()?.versionName }
    val systemVersion = WebViewSelection.systemVersion ?: version
    val geckoActive = remember { GeckoProvider.isCurrent(context) }
    var installed by remember { mutableStateOf(sampleProvider.available(context)?.versionName) }
    val restored = remember { RestartActivity.consume(context) }
    var kernel by remember { mutableStateOf(Kernel.selected(context)) }
    var pageOnly by rememberSaveable { mutableStateOf(kernel == Kernel.Page) }
    var choosing by rememberSaveable { mutableStateOf(false) }
    var restarting by rememberSaveable { mutableStateOf(false) }
    var example by rememberSaveable {
        val initial = if (geckoActive) Example.Dom else Example.Sandbox
        mutableStateOf(restored?.example ?: initial)
    }
    val drafts = Example.entries.map { item ->
        rememberTextFieldState(restored?.scripts?.get(item.ordinal) ?: item.code, TextRange.Zero)
    }
    var pageUrl by rememberSaveable { mutableStateOf(restored?.pageUrl.orEmpty()) }
    val webScript = rememberTextFieldState(restored?.webScript ?: WEB_SCRIPT, TextRange.Zero)
    var piExample by rememberSaveable {
        mutableStateOf(example.takeIf { it.tab == Example.PiAi } ?: Example.PiAi)
    }
    var output by remember { mutableStateOf<String?>(null) }
    var failed by remember { mutableStateOf(false) }
    var task by remember { mutableStateOf<Job?>(null) }
    var page by remember { mutableStateOf<WebPage?>(null) }
    var canGoBack by remember { mutableStateOf(false) }
    var chatting by rememberSaveable { mutableStateOf(false) }
    val piSettings = remember { PiSettings(context.applicationContext) }
    var editingPi by remember { mutableStateOf(false) }
    LaunchedEffect(chat) {
        chat.restore(piSettings) { failure ->
            Toast.makeText(context.applicationContext, failure.messageId, Toast.LENGTH_LONG).show()
        }
    }
    val piDrafts = remember { File(context.noBackupFilesDir, "pi/drafts") }
    for (item in Example.piExamples) {
        val draft = drafts[item.ordinal]
        LaunchedEffect(draft) {
            keepPiDraft(piDrafts, item, draft, restore = restored == null) {
                if (example == item) {
                    failed = true
                    output = resources.getString(R.string.pi_draft_error)
                }
            }
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            task?.cancel()
            page?.close()
        }
    }

    fun reset() {
        page?.close()
        page = null
        canGoBack = false
        output = null
        failed = false
    }

    LaunchedEffect(versions.revision) {
        if (versions.revision > 0 && example.tab == Example.PiAi) reset()
    }

    fun isWebsite() = example == Example.Dom && pageUrl.isNotBlank()

    val isNode = example == Example.Node
    LaunchedEffect(isNode, console.state) {
        if (isNode && console.state == null) node.open()
    }

    fun currentScript() = when {
        isWebsite() -> webScript
        isNode -> node.preview ?: drafts[example.ordinal]
        else -> drafts[example.ordinal]
    }

    fun nodeAction(action: NodeAction) {
        val code = if (node.workspace.entry == null) drafts[Example.Node.ordinal].text.toString() else ""
        node.start(action, code)
    }

    suspend fun openPage(): WebPage {
        val current = if (pageOnly) Kernel.Page else Kernel.System
        val created = openExamplePage(context, colors, current.engine(), pageUrl)
        page = created
        if (isWebsite()) {
            fun updateLocation(view: WebView) {
                if (page !== created || created.isClosed) return
                view.url?.let { pageUrl = it }
                canGoBack = view.canGoBack()
            }
            updateLocation(created.view)
            created.view.webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(view: WebView, newProgress: Int) {
                    if (newProgress == 100) updateLocation(view)
                }
            }
        }
        return created
    }

    fun pageBack() {
        page?.takeUnless { it.isClosed }?.view?.goBack() ?: reset()
    }
    BackHandler(enabled = canGoBack && task == null, onBack = ::pageBack)

    fun run() {
        if (task != null) {
            task?.cancel()
            return
        }
        if (!isWebsite() || page?.isClosed == true) reset()
        val code = currentScript().text.toString()
        failed = false
        task = scope.launch {
            try {
                output = if (example == Example.Dom) {
                    val active = page ?: openPage()
                    active.execute(code)
                } else {
                    runExample(context, example, code, files = chat.files)
                }
            } catch (error: Exception) {
                if (page?.isClosed == true || error is CancellationException) reset()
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
        }.takeIf { it.isActive }
    }

    console.state?.let { screen ->
        key(screen) {
            ConsolePage(
                screen,
                onBack = console::close,
                onRestart = { console.start(screen.kind) },
                onSend = console::send,
                onInterrupt = console::interrupt,
                onEnd = console::end,
            )
        }
        return
    }
    val piReady = chat.ready && !chat.switching
    fun selectStorage(next: PiStorage) {
        if (!piReady || task != null || chat.storage == next) return
        chat.viewModelScope.launch {
            try {
                chat.select(piSettings, next)
                if (chat.storage == next) {
                    if (roam.visible) roam.start(chat.files)
                    if (example.tab == Example.PiAi) reset()
                }
            } catch (failure: PiFailure) {
                Toast.makeText(context.applicationContext, failure.messageId, Toast.LENGTH_SHORT).show()
            }
        }
    }
    if (versions.visible) {
        PiVersionsDialog(versions.state, versions::choose, versions::refresh, versions::apply, versions::dismiss)
    }
    if (editingPi) {
        PiSettingsDialog(chat.connection, onDismiss = { editingPi = false }, roam = roam.visible) { next ->
            val previous = chat.connection
            chat.save(piSettings, next)
            if (roam.visible && !previous.sameAs(chat.connection)) roam.start(chat.files)
        }
    }
    if (roam.visible) {
        RoamPage(roam, chat.files, piReady, ::selectStorage, onSettings = { editingPi = true })
        return
    }
    if (chatting) {
        PiChatPage(
            state = if (example == Example.PiAi) chat.state else chat.durable,
            scope = chat.viewModelScope,
            storage = chat.storage,
            available = piReady,
            onStorage = ::selectStorage,
            onSettings = { editingPi = true },
            onBack = { chatting = false },
        )
        return
    }
    Editor(
        version = if (example == Example.Dom && pageOnly) installed else version,
        gecko = geckoActive || (example == Example.Dom && pageOnly),
        pending = kernel.needsRestart(),
        onKernel = { choosing = true },
        onConsole = console::start,
        node = node.workspace,
        onDirectory = { node.open(auto = true) },
        onEntry = node::select,
        onNodeAction = ::nodeAction,
        nodeProgress = if (isNode) node.progress else null,
        piReady = piReady,
        piStorage = chat.storage,
        onStorage = ::selectStorage,
        onPiSettings = { editingPi = true },
        onVersions = versions::open,
        onRoam = { roam.start(chat.files) },
        example = example,
        code = currentScript(),
        pageUrl = pageUrl,
        onPageUrl = {
            reset()
            pageUrl = it
        },
        running = if (isNode) node.progress != null else task != null,
        output = if (isNode) node.output else output,
        failed = if (isNode) node.failed else failed,
        page = page,
        canGoBack = canGoBack,
        onPageBack = ::pageBack,
        onSelect = { selected ->
            val next = if (selected == Example.PiAi && example.tab != Example.PiAi) piExample else selected
            if (example != next) {
                reset()
                if (isNode) node.resetResult()
                example = next
                if (next.tab == Example.PiAi) piExample = next
            }
        },
        onReset = {
            reset()
            if (example == Example.Dom) {
                pageUrl = ""
                webScript.resetCode(WEB_SCRIPT)
            }
            if (isNode) node.resetResult()
            if (isNode && node.workspace.entry != null) node.select(null)
            else drafts[example.ordinal].resetCode(example.code)
        },
        onRun = {
            if (!isNode) run()
            else if (node.progress != null) node.stop()
            else nodeAction(NodeAction.Run)
        },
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
        var channels by remember { mutableStateOf<List<WebViewChannel>?>(null) }
        LaunchedEffect(Unit) {
            val options = withContext(Dispatchers.IO) {
                sampleProvider.available(context)?.versionName to WebViewChannels.installed(context)
            }
            installed = options.first
            channels = options.second
        }
        val available = channels ?: return
        KernelDialog(
            selected = kernel,
            installed = installed,
            channels = available,
            systemVersion = systemVersion,
            activePackage = WebViewSelection.active,
            onDismiss = { choosing = false },
            onSelect = { next ->
                choosing = false
                scope.launch {
                    if (withContext(Dispatchers.IO) { next.select(context) }) {
                        kernel = next
                        restarting = next.needsRestart()
                        if (!restarting && pageOnly != (next == Kernel.Page)) {
                            if (example == Example.Dom) reset()
                            pageOnly = next == Kernel.Page
                        }
                    } else reportFailure()
                }
            },
        )
    }
    if (restarting) {
        RestartDialog(
            onLater = { restarting = false },
            onRestart = {
                restarting = false
                val state = EditorDrafts(example, drafts.map { it.text.toString() }, pageUrl, webScript.text.toString())
                scope.launch {
                    if (page?.isClosed == false && !geckoActive && !pageOnly) {
                        withContext(Dispatchers.IO) { CookieManager.getInstance().flush() }
                    }
                    if (!RestartActivity.launch(context, state)) reportFailure()
                }
            },
        )
    }
}

@Composable
private fun Editor(
    version: String?,
    example: Example,
    code: TextFieldState = rememberTextFieldState(example.code, TextRange.Zero),
    gecko: Boolean = false,
    pending: Boolean = false,
    running: Boolean = false,
    output: String? = null,
    failed: Boolean = false,
    page: WebPage? = null,
    canGoBack: Boolean = false,
    onPageBack: () -> Unit = {},
    pageUrl: String = "",
    onPageUrl: (String) -> Unit = {},
    onKernel: () -> Unit = {},
    onConsole: (ConsoleKind) -> Unit = {},
    node: NodeWorkspace = NodeWorkspace(),
    onDirectory: () -> Unit = {},
    onEntry: (String?) -> Unit = {},
    onNodeAction: (NodeAction) -> Unit = {},
    nodeProgress: String? = null,
    piReady: Boolean = true,
    piStorage: PiStorage = PiStorage.Disk,
    onStorage: (PiStorage) -> Unit = {},
    onPiSettings: () -> Unit = {},
    onVersions: () -> Unit = {},
    onRoam: () -> Unit = {},
    onSelect: (Example) -> Unit = {},
    onReset: () -> Unit = {},
    onRun: () -> Unit = {},
    onChat: () -> Unit = {},
) {
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val shape = RoundedCornerShape(16.dp)
    val result = remember { BringIntoViewRequester() }
    val preview = remember { BringIntoViewRequester() }
    val website = example == Example.Dom && pageUrl.isNotBlank()
    // 执行中仍阻止重复操作，保持入口文字和边框的正常外观。
    val actionColors = ButtonDefaults.textButtonColors().let { it.copy(disabledContentColor = it.contentColor) }
    LaunchedEffect(output, running) {
        if ((example.tab == Example.PiAi || example == Example.Node) && !running && output != null) result.bringIntoView()
        if (website && !running && page != null) preview.bringIntoView()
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
                TextButton(enabled = !running, colors = actionColors, onClick = onKernel) {
                    Icon(
                        painterResource(if (pending) R.drawable.ic_refresh else R.drawable.ic_kernel),
                        contentDescription = null,
                        modifier = Modifier.padding(end = ButtonDefaults.IconSpacing).size(ButtonDefaults.IconSize),
                    )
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
            if (example == Example.Node) {
                NodeProjectTools(node, !running, onConsole, onDirectory, onEntry, onNodeAction)
            }
            if (example.tab == Example.PiAi) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    PiExamples(example, !running && piReady, Modifier.weight(1f), onRoam, onVersions) {
                        focus.clearFocus()
                        onSelect(it)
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
            }
            if (example != Example.Node) {
                Text(stringResource(example.hint), style = type.bodyMedium, color = colors.onSurfaceVariant)
            }
            if (example == Example.Dom) {
                OutlinedTextField(
                    value = pageUrl,
                    onValueChange = onPageUrl,
                    modifier = Modifier.fillMaxWidth(),
                    readOnly = running,
                    singleLine = true,
                    label = { Text(stringResource(R.string.dom_url)) },
                    placeholder = { Text(stringResource(R.string.dom_url_hint)) },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                    shape = shape,
                )
            }
            val file = example == Example.Node && node.entry != null
            key(example, website, if (file) node.entry else null) {
                CodeEditor(
                    state = code,
                    label = stringResource(when {
                        file -> R.string.node_entry_preview
                        example == Example.CodeMode -> R.string.pi_code_mode
                        else -> R.string.script
                    }),
                    readOnly = running || file,
                    minLines = if (example == Example.Dom) 4 else 8,
                    maxLines = 13,
                )
            }
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                if (example.tab == Example.PiAi) {
                    PiStorageMenu(piStorage, enabled = !running && piReady, onSelect = onStorage)
                    Spacer(Modifier.weight(1f))
                }
                TextButton(enabled = !running, colors = actionColors, onClick = onReset) {
                    Text(stringResource(if (file) R.string.node_editor_back else R.string.reset))
                }
                Button(enabled = example.tab != Example.PiAi || piReady, onClick = {
                    focus.clearFocus()
                    onRun()
                }) {
                    Icon(
                        painterResource(if (running) R.drawable.ic_stop else R.drawable.ic_play),
                        contentDescription = null,
                        modifier = Modifier.padding(end = ButtonDefaults.IconSpacing).size(ButtonDefaults.IconSize),
                    )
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
                            running -> nodeProgress ?: stringResource(R.string.running)
                            output == null -> stringResource(R.string.empty_output)
                            else -> output
                        },
                        modifier = Modifier.padding(16.dp),
                        style = type.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                    )
                }
            }
            if (page != null && !page.isClosed) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (website) {
                        ActionIconButton(
                            R.drawable.ic_arrow_back,
                            R.string.dom_back,
                            enabled = canGoBack && !running,
                            onClick = onPageBack,
                        )
                    }
                    Text(stringResource(R.string.page), style = type.titleMedium)
                }
                key(page) {
                    AndroidView(
                        factory = { page.view },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(if (website) 320.dp else 100.dp)
                            .clip(shape)
                            .bringIntoViewRequester(preview),
                    )
                }
            }
        }
    }
}

@Composable
private fun PiExamples(
    example: Example,
    enabled: Boolean,
    modifier: Modifier,
    onRoam: () -> Unit,
    onVersions: () -> Unit,
    onSelect: (Example) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    fun label(item: Example) = if (item == Example.PiAi) R.string.pi_lookup else item.title
    Box(modifier) {
        OutlinedButton(
            modifier = Modifier.fillMaxWidth(),
            enabled = enabled,
            colors = ButtonDefaults.outlinedButtonColors().let { it.copy(disabledContentColor = it.contentColor) },
            border = ButtonDefaults.outlinedButtonBorder(enabled = true),
            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
            onClick = { expanded = true },
        ) {
            Text(stringResource(label(example)), Modifier.weight(1f), maxLines = 1)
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
            DropdownMenuItem(
                text = { Text(stringResource(R.string.pi_roam)) },
                onClick = {
                    expanded = false
                    onRoam()
                },
            )
            HorizontalDivider(Modifier.padding(vertical = 8.dp))
            DropdownMenuItem(
                text = { Text(stringResource(R.string.pi_versions)) },
                onClick = {
                    expanded = false
                    onVersions()
                },
            )
        }
    }
}

@Preview
@Composable
private fun EditorPreview() {
    SampleTheme {
        Editor("159", Example.Sandbox)
    }
}

@Preview
@Composable
private fun RunningPreview() {
    SampleTheme {
        Editor(
            version = "159",
            example = Example.Node,
            running = true,
            node = NodeWorkspace(File("/storage/emulated/0/Documents")),
        )
    }
}

@Preview
@Composable
private fun NodeProjectPreview() {
    SampleTheme {
        val project = NodePackage("npm-demo", mapOf("ms" to "2.1.3"), "src/main.ts")
        Editor(
            version = "159",
            example = Example.Node,
            code = rememberTextFieldState("import ms from 'ms'\n\nconsole.log(ms('2m'))"),
            node = NodeWorkspace(File("/storage/emulated/0/Documents/npm-demo"), project, project.entry),
            output = "120000",
        )
    }
}

@Preview
@Composable
private fun PiAiPreview() {
    SampleTheme {
        Editor(
            version = "159",
            example = Example.PiAi,
            output = "Pi AI 1.12.0 · faux · stop\nlookup_model → gpt-4o-mini\nopenai-responses · 128000 tokens",
        )
    }
}

@Preview
@Composable
private fun PiDurablePreview() {
    SampleTheme {
        Editor("159", Example.PiDurable, output = "assistant · done\nEcho · Pi Durable")
    }
}

@Preview
@Composable
private fun PiRecoveryPreview() {
    SampleTheme {
        Editor("159", Example.PiRecovery, output = "42 + 1 = 43\n42 × 2 = 84")
    }
}

@Preview
@Composable
private fun PiSqlitePreview() {
    SampleTheme {
        Editor("159", Example.PiSqlite, output = "SQLite · done\n47 → 84")
    }
}

@Preview
@Composable
private fun CodeModePreview() {
    SampleTheme {
        Editor("159", Example.CodeMode, output = "multiply · ok\n42")
    }
}

@Preview
@Composable
private fun OutputPreview() {
    SampleTheme {
        Editor("159", Example.Dom, output = "42")
    }
}

@Preview
@Composable
private fun WebPagePreview() {
    SampleTheme {
        Editor("159", Example.Dom, rememberTextFieldState(WEB_SCRIPT), pageUrl = "https://example.org/", output = "Example Domain")
    }
}

@Preview
@Composable
private fun ErrorPreview() {
    SampleTheme {
        Editor(null, Example.Sandbox, output = "SyntaxError", failed = true)
    }
}
