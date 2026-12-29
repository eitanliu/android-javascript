package com.eitanliu.javascript.sample.dsh

import android.jsruntime.webview.WebPage
import android.view.ViewGroup.LayoutParams
import android.webkit.WebView
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.ActionIconButton
import com.eitanliu.javascript.sample.theme.SampleTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.awaitCancellation

val DshStep.title get() = when (this) {
    DshStep.Resolve -> R.string.dsh_resolve
    DshStep.Download -> R.string.dsh_download
    DshStep.Compile -> R.string.dsh_compile
    DshStep.Verify -> R.string.dsh_verify
    DshStep.Start -> R.string.dsh_start
}

@Composable
fun DshPage(model: DshViewModel) {
    val context = LocalContext.current
    val server = model.server
    var view by remember(server) { mutableStateOf<WebView?>(null) }
    var pageFailed by remember(server) { mutableStateOf(false) }
    LaunchedEffect(server) {
        if (server == null) return@LaunchedEffect
        try {
            WebPage.openUrl(context, server.ownerLink()).use { page ->
                view = page.view
                awaitCancellation()
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            pageFailed = true
        }
    }
    BackHandler(onBack = model::close)
    DshContent(
        model.version, view, model.progress,
        if (pageFailed) stringResource(R.string.dsh_page_failed) else model.failure,
        model::close, model::retry, model::checkVersions,
    )
    model.dialog?.let {
        DshVersionsDialog(it, model::choose, model::checkVersions, model::applyVersion, model::dismissVersions)
    }
}

@Composable
private fun DshContent(
    version: String?,
    view: WebView?,
    progress: DshProgress?,
    failure: String?,
    onClose: () -> Unit,
    onRetry: () -> Unit,
    onVersions: () -> Unit,
) {
    val type = MaterialTheme.typography
    val colors = MaterialTheme.colorScheme
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.safeDrawingPadding().imePadding()) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 8.dp, end = 12.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ActionIconButton(R.drawable.ic_arrow_back, R.string.console_back, onClick = onClose)
                Column(Modifier.weight(1f)) {
                    Text(stringResource(R.string.dsh_title), style = type.titleMedium)
                    if (version != null) Text(version, style = type.bodySmall, color = colors.onSurfaceVariant)
                }
                TextButton(onClick = onVersions, enabled = progress == null) {
                    Text(stringResource(R.string.dsh_manage))
                }
            }
            if (view != null) {
                AndroidView(
                    factory = { view.apply { layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT) } },
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                Box(Modifier.fillMaxSize().padding(20.dp), contentAlignment = Alignment.Center) {
                    Column(
                        modifier = Modifier.widthIn(max = 360.dp).verticalScroll(rememberScrollState()),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        if (failure != null) {
                            Text(failure, textAlign = TextAlign.Center, color = colors.error)
                            TextButton(onClick = onRetry) { Text(stringResource(R.string.dsh_retry)) }
                        } else if (progress == null || progress.step == DshStep.Start) {
                            CircularProgressIndicator()
                            Text(stringResource(progress?.step?.title ?: R.string.dsh_opening))
                        } else {
                            val step = stringResource(progress.step.title)
                            if (progress.total > 0) {
                                Text(stringResource(R.string.dsh_progress, step, progress.completed, progress.total))
                                LinearProgressIndicator(
                                    progress = { progress.completed.toFloat() / progress.total },
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            } else {
                                Text(step)
                                LinearProgressIndicator(Modifier.fillMaxWidth())
                            }
                            Text(
                                stringResource(R.string.dsh_install_note),
                                textAlign = TextAlign.Center,
                                color = colors.onSurfaceVariant,
                                style = type.bodyMedium,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Preview
@Composable
private fun DshInstallPreview() {
    SampleTheme { DshContent(null, null, DshProgress(DshStep.Download, 230, 656), null, {}, {}, {}) }
}

@Preview
@Composable
private fun DshStartupPreview() {
    SampleTheme { DshContent("0.4.0-rc.1", null, DshProgress(DshStep.Start), null, {}, {}, {}) }
}

@Preview
@Composable
private fun DshFailurePreview() {
    SampleTheme {
        val error = stringResource(R.string.dsh_failure, stringResource(R.string.dsh_download))
        DshContent(null, null, null, error, {}, {}, {})
    }
}
