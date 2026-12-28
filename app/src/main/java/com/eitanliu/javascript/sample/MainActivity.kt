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
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.text.TextRange
import androidx.lifecycle.viewModelScope
import com.eitanliu.javascript.SandboxConnectionException
import com.eitanliu.javascript.gecko.GeckoProvider
import com.eitanliu.javascript.gecko.WebViewChannel
import com.eitanliu.javascript.gecko.WebViewChannels
import com.eitanliu.javascript.gecko.WebViewSelection
import com.eitanliu.javascript.sample.component.resetCode
import com.eitanliu.javascript.sample.console.ConsolePage
import com.eitanliu.javascript.sample.console.ConsoleViewModel
import com.eitanliu.javascript.sample.dom.DomPage
import com.eitanliu.javascript.sample.dom.WEB_SCRIPT
import com.eitanliu.javascript.sample.dom.openExamplePage
import com.eitanliu.javascript.sample.editor.EditorState
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.runExample
import com.eitanliu.javascript.sample.kernel.KernelDialog
import com.eitanliu.javascript.sample.kernel.RestartDialog
import com.eitanliu.javascript.sample.node.NodeAction
import com.eitanliu.javascript.sample.node.NodeExampleViewModel
import com.eitanliu.javascript.sample.node.NodePage
import com.eitanliu.javascript.sample.pi.PiAiPage
import com.eitanliu.javascript.sample.pi.PiChatPage
import com.eitanliu.javascript.sample.pi.PiChatViewModel
import com.eitanliu.javascript.sample.pi.PiFailure
import com.eitanliu.javascript.sample.pi.PiSettings
import com.eitanliu.javascript.sample.pi.PiSettingsDialog
import com.eitanliu.javascript.sample.pi.PiStorage
import com.eitanliu.javascript.sample.pi.keepPiDraft
import com.eitanliu.javascript.sample.pi.roam.RoamPage
import com.eitanliu.javascript.sample.pi.roam.RoamViewModel
import com.eitanliu.javascript.sample.pi.update.PiVersionsDialog
import com.eitanliu.javascript.sample.pi.update.PiVersionsViewModel
import com.eitanliu.javascript.sample.sandbox.SandboxPage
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
    val editor = EditorState(
        version = if (example == Example.Dom && pageOnly) installed else version,
        gecko = geckoActive || (example == Example.Dom && pageOnly),
        pending = kernel.needsRestart(),
        onKernel = { choosing = true },
        example = example,
        code = currentScript(),
        running = if (isNode) node.progress != null else task != null,
        output = if (isNode) node.output else output,
        failed = if (isNode) node.failed else failed,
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
    )
    when (example.tab) {
        Example.Sandbox -> SandboxPage(editor)
        Example.Node -> NodePage(
            state = editor,
            onConsole = console::start,
            node = node.workspace,
            onDirectory = { node.open(auto = true) },
            onEntry = node::select,
            onNodeAction = ::nodeAction,
            progress = node.progress,
        )
        Example.Dom -> DomPage(
            state = editor,
            pageUrl = pageUrl,
            onPageUrl = {
                reset()
                pageUrl = it
            },
            page = page,
            canGoBack = canGoBack,
            onPageBack = ::pageBack,
        )
        Example.PiAi -> PiAiPage(
            state = editor,
            piReady = piReady,
            piStorage = chat.storage,
            onStorage = ::selectStorage,
            onPiSettings = { editingPi = true },
            onVersions = versions::open,
            onRoam = { roam.start(chat.files) },
            onChat = {
                if (example == Example.CodeMode) chat.durable.useTool = true
                chatting = true
            },
        )
        else -> error("Unknown tab: ${example.tab}")
    }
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
