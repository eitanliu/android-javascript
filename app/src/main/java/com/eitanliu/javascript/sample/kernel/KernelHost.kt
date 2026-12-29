package com.eitanliu.javascript.sample.kernel

import android.webkit.WebView
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextRange
import com.eitanliu.javascript.gecko.GeckoProvider
import com.eitanliu.javascript.gecko.WebViewChannel
import com.eitanliu.javascript.gecko.WebViewChannels
import com.eitanliu.javascript.gecko.WebViewSelection
import com.eitanliu.javascript.sample.EditorDrafts
import com.eitanliu.javascript.sample.Kernel
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.RestartActivity
import com.eitanliu.javascript.sample.dom.rememberDomDraft
import com.eitanliu.javascript.sample.editor.EditorNavigation
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.sampleProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun KernelHost(
    restored: EditorDrafts?,
    tab: Example,
    onSelect: (Example) -> Unit,
    onDsh: () -> Unit,
    content: @Composable (EditorNavigation) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val version = remember { WebView.getCurrentWebViewPackage()?.versionName }
    val systemVersion = WebViewSelection.systemVersion ?: version
    val geckoActive = remember { GeckoProvider.isCurrent(context) }
    var installed by remember { mutableStateOf(sampleProvider.available(context)?.versionName) }
    var kernel by remember { mutableStateOf(Kernel.selected(context)) }
    var pageOnly by rememberSaveable { mutableStateOf(kernel == Kernel.Page) }
    var choosing by rememberSaveable { mutableStateOf(false) }
    var restarting by rememberSaveable { mutableStateOf(false) }
    var current by rememberSaveable { mutableStateOf(tab) }
    var saveFailed by remember { mutableStateOf(false) }
    val drafts = Example.entries.associateWith { item ->
        rememberTextFieldState(restored?.scripts?.get(item.ordinal) ?: item.code, TextRange.Zero)
    }
    val dom = rememberDomDraft(restored)
    val geckoPage = tab == Example.Dom && pageOnly
    content(
        EditorNavigation(
            version = if (geckoPage) installed else version,
            gecko = geckoActive || geckoPage,
            pending = kernel.needsRestart(),
            pageOnly = pageOnly,
            restored = restored != null,
            initial = restored?.example ?: tab,
            drafts = drafts,
            dom = dom,
            onKernel = {
                current = it
                choosing = true
            },
            kernelError = if (saveFailed) stringResource(R.string.kernel_save_error) else null,
            clearError = { saveFailed = false },
            onSelect = onSelect,
            onDsh = onDsh,
        ),
    )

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
                            pageOnly = next == Kernel.Page
                        }
                    } else {
                        saveFailed = true
                    }
                }
            },
        )
    }
    if (restarting) {
        RestartDialog(
            onLater = { restarting = false },
            onRestart = {
                restarting = false
                val state = EditorDrafts(
                    current,
                    Example.entries.map { drafts.getValue(it).text.toString() },
                    dom.url,
                    dom.script.text.toString(),
                )
                scope.launch {
                    dom.flushCookies()
                    if (!RestartActivity.launch(context, state)) {
                        saveFailed = true
                    }
                }
            },
        )
    }
}
