package com.eitanliu.javascript.sample.dom

import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextRange
import com.eitanliu.javascript.sample.EditorDrafts
import com.eitanliu.javascript.sample.Kernel
import com.eitanliu.javascript.sample.component.resetCode
import com.eitanliu.javascript.sample.editor.EditorNavigation
import com.eitanliu.javascript.sample.editor.Example
import com.eitanliu.javascript.sample.editor.rememberScriptExecution
import com.eitanliu.javascript.webview.WebPage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class DomDraft(val script: TextFieldState, location: MutableState<String>) {
    var url by location
    var flushCookies: suspend () -> Unit = {}
}

@Composable
fun rememberDomDraft(restored: EditorDrafts?): DomDraft {
    val script = rememberTextFieldState(restored?.webScript ?: WEB_SCRIPT, TextRange.Zero)
    val url = rememberSaveable { mutableStateOf(restored?.pageUrl.orEmpty()) }
    return remember(script) { DomDraft(script, url) }
}

@Composable
fun DomTab(navigation: EditorNavigation) {
    key(navigation.pageOnly) {
        DomEditor(navigation)
    }
}

@Composable
private fun DomEditor(navigation: EditorNavigation) {
    val context = LocalContext.current
    val colors = MaterialTheme.colorScheme
    val execution = rememberScriptExecution(navigation.gecko)
    val draft = navigation.dom
    val local = navigation.drafts.getValue(Example.Dom)
    val website = draft.url.isNotBlank()
    val script = if (website) draft.script else local
    var page by remember { mutableStateOf<WebPage?>(null) }
    var canGoBack by remember { mutableStateOf(false) }

    fun reset() {
        page?.close()
        page = null
        canGoBack = false
        execution.reset()
    }

    DisposableEffect(draft) {
        draft.flushCookies = {
            if (page?.isClosed == false && !navigation.gecko) {
                withContext(Dispatchers.IO) { CookieManager.getInstance().flush() }
            }
        }
        onDispose {
            draft.flushCookies = {}
            page?.close()
        }
    }

    suspend fun openPage(): WebPage {
        val current = if (navigation.pageOnly) Kernel.Page else Kernel.System
        val created = openExamplePage(context, colors, current.engine(), draft.url)
        page = created
        if (website) {
            fun updateLocation(view: WebView) {
                if (page !== created || created.isClosed) return
                view.url?.let { draft.url = it }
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
    BackHandler(enabled = canGoBack && !execution.running, onBack = ::pageBack)

    val editor = navigation.editor(
        example = Example.Dom,
        code = script,
        running = execution.running,
        output = execution.output,
        failed = execution.failed,
        onReset = {
            reset()
            draft.url = ""
            draft.script.resetCode(WEB_SCRIPT)
            local.resetCode(Example.Dom.code)
        },
        onRun = {
            execution.run(
                onFailure = { if (page?.isClosed == true || it is CancellationException) reset() },
            ) {
                if (!website || page?.isClosed == true) reset()
                val code = script.text.toString()
                val active = page ?: openPage()
                active.execute(code)
            }
        },
    )
    DomPage(
        state = editor,
        pageUrl = draft.url,
        onPageUrl = {
            reset()
            draft.url = it
        },
        page = page,
        canGoBack = canGoBack,
        onPageBack = ::pageBack,
    )
}
