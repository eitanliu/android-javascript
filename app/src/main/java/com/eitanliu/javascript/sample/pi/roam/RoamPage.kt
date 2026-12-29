package com.eitanliu.javascript.sample.pi.roam

import android.app.Application
import android.jsruntime.SandboxConnectionException
import android.jsruntime.storage.NodeStorage
import android.jsruntime.webview.WebPage
import android.view.ViewGroup.LayoutParams
import android.webkit.WebView
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.ActionIconButton
import com.eitanliu.javascript.sample.pi.PiStorage
import com.eitanliu.javascript.sample.pi.PiStorageMenu
import com.eitanliu.javascript.sample.pi.piMessage
import com.eitanliu.javascript.sample.pi.update.PiInstallProgress
import com.eitanliu.javascript.sample.pi.update.PiProgress
import com.eitanliu.javascript.sample.pi.update.PiStep
import com.eitanliu.javascript.sample.pi.update.title
import com.eitanliu.javascript.sample.theme.SampleTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch

/** 屏幕旋转只替换网页，离开页面时结束本地服务和它的全部连接。 */
class RoamViewModel(private val app: Application) : AndroidViewModel(app) {
    var visible by mutableStateOf(false)
        private set
    var server by mutableStateOf<RoamServer?>(null)
        private set
    var failure by mutableStateOf<String?>(null)
        private set
    var progress by mutableStateOf<PiProgress?>(null)
        private set
    private var task: Job? = null

    fun start(files: NodeStorage = NodeStorage.Disk) {
        val previous = task
        close()
        visible = true
        failure = null
        task = viewModelScope.launch {
            try {
                previous?.join()
                server = RoamServer.start(
                    app,
                    files = files,
                    onProgress = { value -> launch { progress = value } },
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: SandboxConnectionException) {
                failure = app.getString(R.string.unavailable)
            } catch (error: Exception) {
                failure = progress?.let { app.getString(R.string.roam_prepare_failed, app.getString(it.step.title)) }
                    ?: app.resources.piMessage(error)
            } finally {
                progress = null
            }
        }
    }

    fun close() {
        task?.cancel()
        server?.close()
        server = null
        visible = false
    }

    override fun onCleared() = close()
}

@Composable
fun RoamPage(
    model: RoamViewModel,
    files: NodeStorage,
    enabled: Boolean,
    onStorage: (PiStorage) -> Unit,
    onSettings: () -> Unit,
) {
    val context = LocalContext.current
    val service = model.server
    var web by remember(service) { mutableStateOf<WebView?>(null) }
    var failure by remember(service) { mutableStateOf<String?>(null) }
    LaunchedEffect(service) {
        if (service == null) return@LaunchedEffect
        try {
            WebPage.openUrl(context, service.ownerLink()).use { page ->
                web = page.view
                awaitCancellation()
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            failure = error.javaClass.simpleName
        }
    }
    BackHandler(onBack = model::close)
    val message = model.failure ?: failure?.let { stringResource(R.string.failure, it) }
    RoamContent(
        web, service != null, model.progress, message, model::close,
        { model.start(files) }, onSettings, files.mode, enabled, onStorage,
    )
}

@Composable
private fun RoamContent(
    web: WebView?,
    started: Boolean,
    progress: PiProgress?,
    failure: String?,
    onBack: () -> Unit,
    onRetry: () -> Unit,
    onSettings: () -> Unit,
    storage: PiStorage,
    enabled: Boolean,
    onStorage: (PiStorage) -> Unit,
) {
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.safeDrawingPadding()) {
            Row(Modifier.padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                ActionIconButton(R.drawable.ic_arrow_back, R.string.console_back, onClick = onBack)
                Text(stringResource(R.string.pi_roam), Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                val configurable = enabled && progress == null
                PiStorageMenu(storage, configurable, onSelect = onStorage)
                ActionIconButton(R.drawable.ic_settings, R.string.pi_settings, enabled = configurable, onClick = onSettings)
            }
            if (web != null) {
                AndroidView(
                    factory = {
                        // Compose 已分配好可用高度。按内容测量会让网页的百分比高度从零开始计算。
                        web.apply { layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT) }
                    },
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                Box(Modifier.fillMaxSize().padding(20.dp), contentAlignment = Alignment.Center) {
                    Column(
                        modifier = Modifier.widthIn(max = 360.dp).verticalScroll(rememberScrollState()),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        if (progress != null) {
                            Text(stringResource(R.string.roam_preparing), style = MaterialTheme.typography.titleMedium)
                            PiInstallProgress(progress)
                            Text(
                                stringResource(R.string.roam_prepare_hint),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                textAlign = TextAlign.Center,
                            )
                        } else if (failure == null) {
                            CircularProgressIndicator()
                            Text(stringResource(if (started) R.string.roam_opening else R.string.roam_starting))
                        } else {
                            Text(failure, color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center)
                            TextButton(onClick = onRetry) { Text(stringResource(R.string.roam_retry)) }
                        }
                    }
                }
            }
        }
    }
}

@Preview
@Composable
private fun RoamPreview() {
    SampleTheme { RoamContent(null, false, null, null, {}, {}, {}, PiStorage.Disk, true, {}) }
}

@Preview
@Composable
private fun RoamInstallPreview() {
    val progress = PiProgress(PiStep.Plugins, 56, 109)
    SampleTheme { RoamContent(null, false, progress, null, {}, {}, {}, PiStorage.Disk, true, {}) }
}

@Preview
@Composable
private fun RoamFailurePreview() {
    SampleTheme {
        val failure = stringResource(R.string.roam_prepare_failed, stringResource(R.string.pi_version_download))
        RoamContent(null, false, null, failure, {}, {}, {}, PiStorage.Disk, true, {})
    }
}
