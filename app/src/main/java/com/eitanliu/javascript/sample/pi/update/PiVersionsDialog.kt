package com.eitanliu.javascript.sample.pi.update

import android.app.Application
import android.widget.Toast
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.eitanliu.javascript.sample.R
import com.eitanliu.javascript.sample.component.SampleDialog
import com.eitanliu.javascript.sample.theme.SampleTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import java.io.File

data class PiChoice(val version: String, val installed: PiRelease? = null) {
    val hasRoam get() = installed?.directory != null
}

/** 同号 SDK 和本地 Roam 共用一行。切回默认 SDK 时即使没有 Roam 也能离线使用。 */
fun piChoices(
    current: PiRelease,
    sdk: PiRelease,
    local: List<PiRelease>,
    published: List<String> = emptyList(),
): List<PiChoice> {
    val installed = local.associateBy { it.version }
    return (listOf(current.version, sdk.version) + installed.keys + published).distinct().map { version ->
        val fallback = sdk.takeIf { version == sdk.version && version != current.version }
        PiChoice(version, installed[version] ?: fallback)
    }
}

data class PiVersionsState(
    val current: PiRelease? = null,
    val selected: PiChoice? = null,
    val choices: List<PiChoice> = emptyList(),
    val latest: String? = null,
    val progress: PiProgress? = null,
    val checking: Boolean = false,
    val error: String? = null,
) {
    val canApply get() = progress == null && selected != null &&
        (selected.installed == null || selected.version != current?.version)
}

val PiStep.title get() = when (this) {
    PiStep.Sources -> R.string.pi_version_sources
    PiStep.Resolve -> R.string.pi_version_resolve
    PiStep.Download -> R.string.pi_version_download
    PiStep.Compiler -> R.string.pi_version_compiler
    PiStep.Sdk -> R.string.pi_version_sdk
    PiStep.Server -> R.string.pi_version_server
    PiStep.Plugins -> R.string.pi_version_plugins
    PiStep.Web -> R.string.pi_version_web
    PiStep.Verify -> R.string.pi_version_verify
}

@Composable
fun PiInstallProgress(progress: PiProgress) {
    val step = stringResource(progress.step.title)
    val bar = Modifier.fillMaxWidth().padding(top = 8.dp)
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        if (progress.total > 0) {
            Text(stringResource(R.string.pi_version_progress, step, progress.completed, progress.total))
            LinearProgressIndicator(
                progress = { progress.completed.toFloat() / progress.total },
                modifier = bar,
            )
        } else {
            Text(step)
            LinearProgressIndicator(bar)
        }
    }
}

/** 任务由页面的 ViewModel 持有，旋转保留进度，取消只清理未交付的安装目录。 */
class PiVersionsViewModel(private val app: Application) : AndroidViewModel(app) {
    private val versions = PiVersions(app)
    private var task: Job? = null
    var visible by mutableStateOf(false)
        private set
    var revision by mutableIntStateOf(0)
        private set
    var state by mutableStateOf(PiVersionsState())
        private set

    fun open() {
        visible = true
        refresh()
    }

    fun refresh() {
        if (task?.isActive == true) return
        task = viewModelScope.launch {
            state = state.copy(checking = true, error = null)
            try {
                val current = versions.current()
                val sdk = versions.bundled()
                val local = versions.local()
                val choices = piChoices(current, sdk, local)
                state = PiVersionsState(current, choices.first(), choices, checking = true)
                val available = versions.published()
                state = state.copy(choices = piChoices(current, sdk, local, available), latest = available.firstOrNull())
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                state = state.copy(error = app.getString(R.string.pi_version_network_error))
            } finally {
                state = state.copy(checking = false)
            }
        }
    }

    fun choose(choice: PiChoice) {
        if (state.progress == null) state = state.copy(selected = choice, error = null)
    }

    fun apply() {
        val choice = state.selected ?: return
        if (!state.canApply) return
        task?.cancel()
        task = viewModelScope.launch {
            state = state.copy(progress = PiProgress(PiStep.Sources), error = null)
            try {
                val release = choice.installed ?: versions.install(choice.version) { value ->
                    launch { state = state.copy(progress = value) }
                }
                val sameVersion = release.version == state.current?.version
                if (!sameVersion) {
                    versions.select(release)
                    revision++
                }
                val active = PiChoice(release.version, release)
                state = state.copy(
                    current = if (sameVersion) state.current else release,
                    selected = active,
                    choices = state.choices.map { if (it.version == release.version) active else it },
                )
                val message = if (sameVersion) R.string.pi_roam_installed else R.string.pi_version_ready
                Toast.makeText(app, app.getString(message, release.version), Toast.LENGTH_SHORT).show()
                visible = false
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                val step = state.progress?.step ?: PiStep.Resolve
                state = state.copy(error = app.getString(R.string.pi_version_failure, app.getString(step.title)))
            } finally {
                state = state.copy(progress = null)
            }
        }
    }

    fun dismiss() {
        task?.cancel()
        visible = false
    }
}

@Composable
fun PiVersionsDialog(
    state: PiVersionsState,
    onChoose: (PiChoice) -> Unit,
    onRefresh: () -> Unit,
    onApply: () -> Unit,
    onDismiss: () -> Unit,
) {
    val type = MaterialTheme.typography
    val colors = MaterialTheme.colorScheme
    val installing = state.progress != null
    SampleDialog(
        onDismissRequest = { if (!installing) onDismiss() },
        title = { Text(stringResource(R.string.pi_versions)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(stringResource(R.string.pi_versions_hint), style = type.bodyMedium)
                Column(Modifier.selectableGroup().padding(vertical = 8.dp)) {
                    state.choices.forEach { choice ->
                        val selected = state.selected == choice
                        val title = when {
                            choice.hasRoam -> R.string.pi_version_installed
                            choice.installed != null || choice.version == state.current?.version -> R.string.pi_version_missing
                            else -> R.string.pi_version_npm
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth().selectable(
                                selected = selected, enabled = !installing, role = Role.RadioButton,
                                onClick = { onChoose(choice) },
                            ).padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            RadioButton(selected, onClick = null, enabled = !installing)
                            Column(Modifier.weight(1f)) {
                                Text(choice.version, style = type.titleMedium)
                                Text(stringResource(title), style = type.bodySmall, color = colors.onSurfaceVariant)
                            }
                            if (choice.version == state.current?.version) {
                                Text(stringResource(R.string.pi_version_current), style = type.labelLarge, color = colors.primary)
                            } else if (choice.version == state.latest) {
                                Text(stringResource(R.string.pi_version_latest), style = type.labelLarge, color = colors.primary)
                            }
                        }
                    }
                }
                val progress = state.progress
                if (progress != null) {
                    PiInstallProgress(progress)
                } else if (state.checking) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                } else {
                    if (state.selected?.installed == null && state.error == null) {
                        Text(stringResource(R.string.pi_version_install_note), style = type.bodySmall)
                    }
                    state.error?.let { Text(it, color = colors.error, style = type.bodySmall) }
                    TextButton(onClick = onRefresh) { Text(stringResource(R.string.pi_version_refresh)) }
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.pi_cancel)) }
        },
        confirmButton = {
            TextButton(
                enabled = state.canApply,
                onClick = onApply,
            ) {
                val action = if (state.selected?.installed == null) R.string.pi_version_install else R.string.pi_version_select
                Text(stringResource(action))
            }
        },
    )
}

@Preview
@Composable
private fun PiVersionsPreview() {
    SampleTheme {
        val active = PiRelease("1.11.0", File("versions/1.11.0"))
        val latest = PiChoice("1.12.0")
        val state = PiVersionsState(
            current = active,
            selected = latest,
            choices = listOf(PiChoice(active.version, active), latest),
            latest = latest.version,
        )
        PiVersionsDialog(state, {}, {}, {}, {})
    }
}
